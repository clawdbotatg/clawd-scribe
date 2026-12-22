// Recording session: spawns the native audiocap helper, which emits 16k STEREO
// s16le PCM (L = mic/you, R = system audio/them). The two channels are split
// and transcribed independently, so every segment is attributed to "me" or
// "them" with certainty. Chunks are cut at quiet points; whisper runs are
// serialized across both streams.
// Emits: level, segment, error, dead, helperLog.
const { spawn } = require("child_process");
const { EventEmitter } = require("events");
const fs = require("fs");
const path = require("path");
const { transcribeChunk, wavHeader, vocabularyFor } = require("./transcribe");

const RATE = 16000;
const BYTES_PER_SEC = RATE * 2; // per mono channel
const ENV_FRAME = 160; // 10ms loudness-envelope frames for echo detection
// SCStream.startCapture flakes transiently (device churn — e.g. AirPods
// switching profiles right as a meeting starts), so a helper that dies is
// respawned with backoff (~75s total) before capture is declared dead.
const MAX_SPAWN_FAILS = 8;

function envelopeOf(buf) {
  const frames = Math.floor(buf.length / 2 / ENV_FRAME);
  const env = new Float64Array(frames);
  for (let f = 0; f < frames; f++) {
    let acc = 0;
    const base = f * ENV_FRAME * 2;
    for (let i = 0; i < ENV_FRAME; i++) {
      const s = buf.readInt16LE(base + i * 2);
      acc += s * s;
    }
    env[f] = Math.sqrt(acc / ENV_FRAME);
  }
  return env;
}

// Pearson correlation of a against b shifted by lag.
function corrAtLag(a, b, lag) {
  const n = a.length;
  let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i];
    const y = i + lag < b.length ? b[i + lag] : 0;
    sa += x; sb += y; saa += x * x; sbb += y * y; sab += x * y;
  }
  const num = n * sab - sa * sb;
  const den = Math.sqrt((n * saa - sa * sa) * (n * sbb - sb * sb)) + 1e-9;
  return num / den;
}

// Buffers and cuts one mono channel into transcription chunks.
class Chunker {
  constructor(who, recorder) {
    this.who = who;
    this.rec = recorder;
    this.buf = Buffer.alloc(0);
    this.consumedSec = 0;
    this.quickAt = 0; // bytes of buf the last quick pass covered
  }

  push(data) {
    this.buf = Buffer.concat([this.buf, data]);
    this.maybeCut();
    if (this.rec.quick) this.maybeQuick();
  }

  // Quick pass (Claude Wingman only): once someone pauses, or after 3 s of
  // nonstop talk, transcribe everything since the last cut without cutting.
  // The text goes out as a "quick" event and is never saved: the transcript
  // still comes from full chunks alone.
  maybeQuick() {
    const fresh = this.buf.length - this.quickAt;
    if (fresh < BYTES_PER_SEC || this.rec.quickBusy || this.rec.finalBusy) return;
    const step = BYTES_PER_SEC / 10;
    const level = [];
    for (let at = this.buf.length - Math.floor(fresh / step) * step; at + step <= this.buf.length; at += step) {
      let e = 0;
      for (let i = 0; i < step; i += 16) e += Math.abs(this.buf.readInt16LE(at + i));
      level.push(e / (step / 16));
    }
    const loud = Math.max(...level);
    if (loud < 200) return; // nobody spoke
    const paused = Math.max(...level.slice(-4)) < Math.max(60, loud * 0.12); // 0.4 s
    if (!paused && fresh < 3 * BYTES_PER_SEC) return;
    this.quickAt = this.buf.length;
    const pcm = Buffer.from(this.buf);
    if (this.who === "me" && this.rec.isEcho(pcm, this.consumedSec, true)) return;
    this.rec.quickPass(pcm, this.who, this.consumedSec);
  }

  maybeCut() {
    const minBytes = this.rec.config.chunkSeconds * BYTES_PER_SEC;
    const maxBytes = minBytes * 2;
    if (this.buf.length < minBytes) return;
    let cutByte;
    if (this.buf.length >= maxBytes) {
      cutByte = this.buf.length;
    } else {
      cutByte = this.findQuietCut(Math.floor(this.buf.length * 0.66), this.buf.length);
    }
    cutByte -= cutByte % 2;
    this.cut(cutByte);
  }

  findQuietCut(fromByte, toByte) {
    const win = Math.floor(0.3 * BYTES_PER_SEC); // 300ms
    const step = Math.floor(0.05 * BYTES_PER_SEC);
    let best = toByte;
    let bestEnergy = Infinity;
    for (let start = fromByte; start + win <= toByte; start += step) {
      let e = 0;
      for (let i = start; i < start + win; i += 16) e += Math.abs(this.buf.readInt16LE(i - (i % 2)));
      if (e < bestEnergy) {
        bestEnergy = e;
        best = start + Math.floor(win / 2);
      }
    }
    return best;
  }

  cut(cutByte) {
    if (cutByte <= 0) return;
    const chunk = this.buf.subarray(0, cutByte);
    this.buf = this.buf.subarray(cutByte);
    this.quickAt = Math.max(0, this.quickAt - cutByte);
    const startSec = this.consumedSec;
    const durSec = chunk.length / BYTES_PER_SEC;
    this.consumedSec += durSec;

    // Skip whisper on effectively-silent chunks (e.g. mic while you listen)
    let energy = 0;
    for (let i = 0; i + 1 < chunk.length; i += 64) energy += Math.abs(chunk.readInt16LE(i));
    const meanAbs = energy / (chunk.length / 64);
    if (meanAbs < 60) return;

    // Drop mic chunks that are just the laptop speakers leaking the meeting
    // audio back in (no-headphones echo).
    if (this.who === "me" && this.rec.isEcho(chunk, startSec)) return;

    this.rec.enqueue(Buffer.from(chunk), this.who, startSec, durSec);
  }

  flush() {
    if (this.buf.length > BYTES_PER_SEC / 2) this.cut(this.buf.length - (this.buf.length % 2));
  }
}

class Recorder extends EventEmitter {
  // opts.source: "mac" (native helper: mic + system audio) or "phone" (a phone
  // browser streams mono mic audio over HTTP — see pushPhone).
  constructor(meeting, config, store, opts = {}) {
    super();
    this.source = opts.source || "mac";
    this.voices = opts.voices || null; // who is speaking, live (server/voices.js)
    this.phoneBytes = 0;
    this.phoneLastAt = 0;
    this.phoneWarned = false;
    this.meeting = meeting;
    this.config = config;
    this.store = store;
    this.helper = null;
    this.queue = Promise.resolve();
    this.stopped = false;
    this.quick = false; // emit "quick" events (Claude Wingman)
    this.quickBusy = null; // AbortController of the quick pass running
    this.finalBusy = 0; // full chunks waiting or running
    this.pcmBytes = 0;
    this.watchdog = null;
    this.respawned = false;
    this.spawnFails = 0;
    this.retryTimer = null;
    this.awake = null; // caffeinate holding the display on while we record
    this.noDisplay = false; // last helper failure was "no display", not a permission
    this.startTime = Date.now();
    this.endTime = null; // set by stop()
    this.wavStream = null;
    this.wavBytes = 0;
    this.levelAcc = { sum: 0, n: 0 };
    this.mic = new Chunker("me", this);
    this.sys = new Chunker("them", this);
    this.leftover = Buffer.alloc(0);
    // rolling 10ms loudness envelope of the system stream, global timeline
    // (100 frames/sec — a one-hour meeting is ~3MB, fine to keep whole)
    this.sysEnv = [];
    this.sysEnvPartial = Buffer.alloc(0);
  }

  start() {
    if (this.config.keepAudio) {
      const wavPath = path.join(this.store.meetingDir(this.meeting.id), "audio.wav");
      this.wavStream = fs.createWriteStream(wavPath);
      this.wavStream.write(wavHeader(0, RATE, 2)); // sizes patched in finalizeWav()
    }

    if (this.source === "phone") return this.armPhoneWatch();
    this.holdDisplay();
    this.spawnHelper();
    this.armWatchdog();
  }

  // Phone audio is mono and holds everyone in the room, so it goes in the
  // "them" (right) channel: the whole room gets diarized into Speaker 1/2/3,
  // and the empty mic channel is skipped as silence.
  pushPhone(mono) {
    if (this.stopped) return;
    if (mono.length % 2) mono = mono.subarray(0, mono.length - 1);
    // a locked screen or wifi drop pauses the stream — pad the gap with
    // silence so transcript times stay on the wall clock
    const wallBytes = Math.floor(((Date.now() - this.startTime) / 1000) * BYTES_PER_SEC);
    const gap = wallBytes - this.phoneBytes - mono.length;
    if (gap > 3 * BYTES_PER_SEC) {
      const pad = Math.floor((gap - BYTES_PER_SEC / 2) / 2) * 2;
      this.phoneBytes += pad;
      this.onPCM(Buffer.alloc(pad * 2));
    }
    this.phoneBytes += mono.length;
    this.phoneLastAt = Date.now();
    this.phoneWarned = false;
    const stereo = Buffer.alloc(mono.length * 2);
    for (let i = 0; i < mono.length / 2; i++) stereo.writeInt16LE(mono.readInt16LE(i * 2), i * 4 + 2);
    this.onPCM(stereo);
  }

  // No helper to respawn: just warn when the phone goes quiet.
  armPhoneWatch() {
    this.watchdog = setInterval(() => {
      if (this.stopped || this.phoneWarned) return;
      const since = Date.now() - (this.phoneLastAt || this.startTime);
      if (since > 10000) {
        this.phoneWarned = true;
        this.emit("helperLog", { event: "warn", detail: "no audio from the phone for 10s — keep the phone page open and the screen on" });
      }
    }, 2000);
  }

  // macOS hands out system audio through a display: with every screen off or
  // asleep ScreenCaptureKit reports "no displays" and nothing can be captured
  // (2026-12-02: a recording started 77s after the screens went dark died, and
  // was misreported as a lost permission). So a recording keeps the display
  // awake for as long as it runs, and every helper start pokes it awake first.
  holdDisplay() {
    if (process.env.SCRIBE_NO_CAFFEINATE) return;
    try {
      this.awake = spawn("caffeinate", ["-d", "-i", "-w", String(process.pid)], { stdio: "ignore" });
      this.awake.on("error", () => {});
    } catch {}
  }

  wakeDisplay() {
    if (process.env.SCRIBE_NO_CAFFEINATE) return;
    try {
      spawn("caffeinate", ["-u", "-t", "5"], { stdio: "ignore" }).on("error", () => {});
    } catch {}
  }

  spawnHelper() {
    this.noDisplay = false; // the cause belongs to this attempt only
    this.wakeDisplay();
    const bin = process.env.AUDIOCAP_BIN || path.join(__dirname, "..", "native", "audiocap");
    this.helper = spawn(bin, [], { stdio: ["ignore", "pipe", "pipe"] });

    this.helper.stdout.on("data", (data) => this.onPCM(data));
    this.helper.stderr.on("data", (d) => {
      for (const line of d.toString().split("\n").filter(Boolean)) {
        try {
          const msg = JSON.parse(line);
          if (msg.event === "error") {
            if (/no display|find any displays/i.test(msg.detail || "")) this.noDisplay = true;
            this.emit("error", new Error(msg.detail));
          }
          else this.emit("helperLog", msg);
        } catch {
          this.emit("helperLog", { event: "raw", detail: line });
        }
      }
    });
    this.helper.on("error", (e) => this.emit("error", e));
    const bytesAtSpawn = this.pcmBytes;
    this.helper.on("close", (code) => {
      if (this.stopped) return;
      // A helper that captured audio and then died is a crash, not a start
      // failure — reset the streak so mid-meeting respawns get fresh retries.
      if (this.pcmBytes > bytesAtSpawn) this.spawnFails = 0;
      this.spawnFails++;
      clearTimeout(this.watchdog); // before "dead": it must not fire a second one
      if (this.spawnFails > MAX_SPAWN_FAILS) return this.emit("dead");
      const delay = Math.min(1000 * 2 ** (this.spawnFails - 1), 15000);
      this.emit("helperLog", {
        event: "retry",
        detail: `audiocap exited (code ${code}) — respawning in ${delay / 1000}s (${this.spawnFails}/${MAX_SPAWN_FAILS})`,
      });
      this.retryTimer = setTimeout(() => {
        if (this.stopped) return;
        this.spawnHelper();
        this.armWatchdog();
      }, delay);
    });
  }

  // The helper streams PCM continuously (silence is still bytes), so a stalled
  // stdout means capture is broken — e.g. macOS silently revoked the audio
  // grant from the long-running daemon. One respawn covers a crashed helper;
  // a stale grant needs the whole daemon relaunched, which "dead" asks for.
  armWatchdog() {
    clearTimeout(this.watchdog);
    const seen = this.pcmBytes;
    this.watchdog = setTimeout(() => {
      if (this.stopped) return;
      if (this.pcmBytes > seen) {
        this.respawned = false;
        return this.armWatchdog();
      }
      if (!this.respawned) {
        this.respawned = true;
        this.emit("helperLog", { event: "watchdog", detail: "no audio for 6s — respawning capture helper" });
        if (this.helper) {
          this.helper.removeAllListeners("close");
          this.helper.kill("SIGKILL");
        }
        this.spawnHelper();
        this.armWatchdog();
      } else {
        this.emit("dead");
      }
    }, 6000);
  }

  onPCM(data) {
    // keep frames (4 bytes: L int16 + R int16) intact across packets
    let buf = this.leftover.length ? Buffer.concat([this.leftover, data]) : data;
    const rem = buf.length % 4;
    if (rem) {
      this.leftover = buf.subarray(buf.length - rem);
      buf = buf.subarray(0, buf.length - rem);
    } else {
      this.leftover = Buffer.alloc(0);
    }
    if (!buf.length) return;
    this.pcmBytes += buf.length;
    this.noDisplay = false;

    if (this.wavStream) {
      this.wavStream.write(Buffer.from(buf));
      this.wavBytes += buf.length;
    }

    const frames = buf.length / 4;
    const micBuf = Buffer.alloc(frames * 2);
    const sysBuf = Buffer.alloc(frames * 2);
    for (let i = 0; i < frames; i++) {
      const l = buf.readInt16LE(i * 4);
      const r = buf.readInt16LE(i * 4 + 2);
      micBuf.writeInt16LE(l, i * 2);
      sysBuf.writeInt16LE(r, i * 2);
      const m = Math.max(Math.abs(l), Math.abs(r));
      this.levelAcc.sum += m * m;
      this.levelAcc.n++;
    }

    if (this.levelAcc.n >= 3200) {
      const rms = Math.sqrt(this.levelAcc.sum / this.levelAcc.n) / 32768;
      this.levelAcc = { sum: 0, n: 0 };
      this.emit("level", rms);
    }

    // extend the system-stream envelope (used by the mic echo gate)
    let envBuf = this.sysEnvPartial.length
      ? Buffer.concat([this.sysEnvPartial, sysBuf])
      : sysBuf;
    const wholeFrames = Math.floor(envBuf.length / 2 / ENV_FRAME);
    if (wholeFrames > 0) {
      const used = wholeFrames * ENV_FRAME * 2;
      for (const v of envelopeOf(envBuf.subarray(0, used))) this.sysEnv.push(v);
      this.sysEnvPartial = Buffer.from(envBuf.subarray(used));
    } else {
      this.sysEnvPartial = Buffer.from(envBuf);
    }

    this.mic.push(micBuf);
    this.sys.push(sysBuf);
  }

  // True when a mic chunk's loudness contour matches the system audio at the
  // same time (within 0–300ms lag) — i.e. the mic is hearing the speakers.
  isEcho(chunk, startSec, quiet = false) {
    const micEnv = envelopeOf(chunk);
    if (micEnv.length < 50) return false; // < 0.5s, not enough signal
    const startFrame = Math.round(startSec * 100);
    const maxLag = 30;
    const slice = this.sysEnv.slice(startFrame, startFrame + micEnv.length + maxLag);
    if (slice.length < micEnv.length * 0.8) return false;
    // system side must actually contain audio
    const sysMean = slice.reduce((a, b) => a + b, 0) / slice.length;
    if (sysMean < 100) return false;
    let best = 0;
    for (let lag = 0; lag <= Math.min(maxLag, slice.length - micEnv.length); lag++) {
      const c = corrAtLag(micEnv, slice, lag);
      if (c > best) best = c;
    }
    if (best > 0.65) {
      if (!quiet) this.emit("helperLog", { event: "echoDropped", detail: `t=${Math.round(startSec)}s corr=${best.toFixed(2)}` });
      return true;
    }
    return false;
  }

  // read fresh each time: names arrive during the call
  terms() {
    try {
      return vocabularyFor(this.store.getMeta(this.meeting.id), this.config);
    } catch {
      return [];
    }
  }

  async quickPass(pcm, who, startSec) {
    const job = (this.quickBusy = new AbortController());
    try {
      const text = await transcribeChunk(pcm, this.config, this.terms(), { signal: job.signal });
      if (text && !job.signal.aborted) this.emit("quick", { t: Math.round(startSec), who, text });
    } catch (e) {
      if (!job.signal.aborted) console.error("[quick]", e.message);
    } finally {
      if (this.quickBusy === job) this.quickBusy = null;
    }
  }

  stopQuick() {
    if (this.quickBusy) this.quickBusy.abort();
    this.quickBusy = null;
  }

  enqueue(pcm, who, startSec, durSec) {
    this.stopQuick(); // the real transcript always goes first
    this.finalBusy++;
    this.queue = this.queue
      .then(async () => {
        const terms = this.terms();
        const prints = this.voices ? this.voices.listen(pcm) : null;
        const text = await transcribeChunk(pcm, this.config, terms);
        if (text) {
          const segment = {
            ...(prints ? this.voices.place(await prints, who) : {}),
            t: Math.round(startSec),
            end: Math.round(startSec + durSec),
            who,
            text,
          };
          this.store.appendTranscript(this.meeting.id, segment);
          this.emit("segment", segment);
        }
      })
      .catch((e) => this.emit("error", e))
      .finally(() => this.finalBusy--);
  }

  // Transcribe what is still buffered instead of waiting for a full chunk.
  async flushNow() {
    for (const c of [this.mic, this.sys]) {
      if (c.buf.length < 2 * BYTES_PER_SEC) continue;
      // cut in a pause in the last 1.5 s, not through a word
      const at = c.findQuietCut(c.buf.length - 1.5 * BYTES_PER_SEC, c.buf.length);
      c.cut(at - (at % 2));
    }
    await this.queue;
  }

  async stop() {
    this.stopped = true;
    this.quick = false;
    this.stopQuick();
    // now, not when the transcription queue drains — that can take minutes
    this.endTime = Date.now();
    clearTimeout(this.watchdog);
    clearInterval(this.watchdog);
    clearTimeout(this.retryTimer);
    if (this.awake) {
      this.awake.kill("SIGTERM");
      this.awake = null;
    }
    if (this.helper) {
      this.helper.kill("SIGTERM");
      this.helper = null;
    }
    // small grace period for in-flight stdout data
    await new Promise((r) => setTimeout(r, 400));
    this.mic.flush();
    this.sys.flush();
    // Audio first: the transcription queue can run for a long time, and a
    // daemon killed while waiting on it must not leave a WAV with an empty header.
    await this.finalizeWav();
    await this.queue;
    if (this.voices) this.voices.stop();
  }

  finalizeWav() {
    return new Promise((resolve) => {
      if (!this.wavStream) return resolve();
      const ws = this.wavStream;
      const wavPath = ws.path;
      const bytes = this.wavBytes;
      this.wavStream = null; // a late PCM packet must not write to a closed file
      ws.end(() => {
        try {
          const fd = fs.openSync(wavPath, "r+");
          const riff = Buffer.alloc(4);
          riff.writeUInt32LE(36 + bytes);
          fs.writeSync(fd, riff, 0, 4, 4);
          const dataSz = Buffer.alloc(4);
          dataSz.writeUInt32LE(bytes);
          fs.writeSync(fd, dataSz, 0, 4, 40);
          fs.closeSync(fd);
        } catch (e) {
          this.emit("error", e);
        }
        resolve();
      });
    });
  }
}

module.exports = { Recorder };
