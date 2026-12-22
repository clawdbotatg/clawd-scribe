// Who is speaking, while the call runs: each line's voice is compared with the
// ones heard so far and gets a number. The pass after the call (diarize.js) has
// the whole recording to go on and still has the last word.
//
// "Not sure" is a normal answer: the line then stays "Them". Measured on 20
// real recordings (Dec 2026) against that later pass: 72% of lines get a voice, 0.7%
// of those the wrong one.
//
// The voice model runs in its own process (native code: a crash there must
// never reach a recording). Not sherpa's diarizer, only its voice prints: on
// clips this short the diarizer crashes. All of it stays on this Mac.
const { fork } = require("child_process");
const fs = require("fs");

const RATE = 16000;
const WIN = 2; // seconds of voice per print
const HOP = 1;

const AGREE = 0.4; // prints within a line this alike are one voice
const MIN_WINS = 3; // fewer say too little
const MIN_SHARE = 0.6; // of the line: several people in it = nobody's line
const SAME = 0.5; // like a known voice
const CLEAR = 0.1; // and by this much more than like any other
const NEW = 0.35; // unlike every known voice
const NEW_WINS = 5;
const MINE = 0.6; // the user's own voice (others reach 0.5, the user 0.68 up)
const MINE_WINS = 8;
const KEEP_PRINTS = 10;

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}
function unit(v) {
  const n = Math.sqrt(dot(v, v)) || 1;
  return Array.from(v, (x) => x / n);
}
function sum(vs) {
  const out = new Array(vs[0].length).fill(0);
  for (const v of vs) for (let i = 0; i < out.length; i++) out[i] += v[i];
  return out;
}

// The voice most of a line belongs to: { v, n } or null.
function mainVoice(prints) {
  if (prints.length < MIN_WINS) return null;
  const like = prints.map((a) => prints.map((b) => dot(a, b)));
  const groups = prints.map((_, i) => [i]);
  while (groups.length > 1) {
    let best = null;
    for (let i = 0; i < groups.length; i++) {
      for (let j = i + 1; j < groups.length; j++) {
        let s = 0;
        for (const a of groups[i]) for (const b of groups[j]) s += like[a][b];
        s /= groups[i].length * groups[j].length;
        if (!best || s > best.s) best = { s, i, j };
      }
    }
    if (best.s < AGREE) break;
    groups[best.i].push(...groups.splice(best.j, 1)[0]);
  }
  const g = groups.reduce((a, b) => (b.length > a.length ? b : a));
  if (g.length < MIN_WINS || g.length / prints.length < MIN_SHARE) return null;
  return { v: unit(sum(g.map((i) => prints[i]))), n: g.length };
}

// The user's voice from what past calls' mics heard. A call where somebody else
// used the mic is unlike the others and is left out.
function myVoice(prints) {
  let best = [];
  for (const a of prints) {
    const like = prints.filter((b) => dot(a.v, b.v) >= MINE);
    if (like.length > best.length) best = like;
  }
  return best.length >= 2 ? unit(sum(best.map((x) => x.v))) : null;
}

class Voices {
  constructor(mine = null) {
    this.mine = mine; // look for the user among the voices (phone recordings)
    this.known = []; // { sum, n, self }, number = place + 1
  }

  // -> { speaker, self } or null when unsure
  place(prints) {
    const line = mainVoice(prints);
    if (!line) return null;
    const ranked = this.known.map((k) => ({ k, s: dot(unit(k.sum), line.v) })).sort((a, b) => b.s - a.s);
    const [first, second] = ranked;
    let k = null;
    if (first && first.s >= SAME && (!second || first.s - second.s >= CLEAR)) {
      k = first.k;
      k.sum = k.sum.map((x, i) => x + line.v[i] * line.n);
      k.n += line.n;
    } else if ((!first || first.s < NEW) && line.n >= NEW_WINS) {
      k = { sum: line.v.map((x) => x * line.n), n: line.n, self: false };
      this.known.push(k);
    }
    if (!k) return null;
    if (this.mine && !k.self && k.n >= MINE_WINS && !this.known.some((x) => x.self)) {
      k.self = dot(unit(k.sum), this.mine) >= MINE;
    }
    return { speaker: this.known.indexOf(k) + 1, self: k.self };
  }
}

function readPrints(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")).prints || [];
  } catch {
    return [];
  }
}

// One recording. file: where the user's own voice is remembered.
class LiveVoices {
  constructor({ model, file, phone = false, timeoutMs = 3000 }) {
    this.file = file;
    this.phone = phone;
    this.timeoutMs = timeoutMs;
    this.voices = new Voices(phone ? myVoice(readPrints(file)) : null);
    this.own = null; // the mic's voice in this call
    this.waiting = new Map();
    this.next = 1;
    this.proc = fork(__filename, [model], { serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"], execArgv: [] });
    this.proc.on("message", ({ id, prints }) => this.answer(id, prints));
    this.proc.on("error", (e) => this.gone(e.message));
    this.proc.on("exit", (code, sig) => this.gone(sig || "code " + code));
  }

  gone(why) {
    if (!this.proc) return;
    this.proc = null;
    console.error(`[voices] stopped (${why}): no live speakers for the rest of this recording`);
    for (const id of [...this.waiting.keys()]) this.answer(id, null);
  }

  answer(id, prints) {
    const done = this.waiting.get(id);
    this.waiting.delete(id);
    if (done) done(prints);
  }

  // Start on a line's audio. The result goes to place() once it has text.
  // Never throws and never waits long: null then.
  listen(pcm) {
    if (!this.proc) return Promise.resolve(null);
    const id = this.next++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.answer(id, null), this.timeoutMs);
      this.waiting.set(id, (prints) => {
        clearTimeout(timer);
        resolve(prints);
      });
      try {
        this.proc.send({ id, pcm }, () => {});
      } catch {
        this.answer(id, null);
      }
    });
  }

  // -> what to add to the line: { speaker, self } or {}
  place(prints, who) {
    if (!prints) return {};
    if (who === "me") {
      const m = mainVoice(prints);
      if (m) this.own = this.own ? { sum: this.own.sum.map((x, i) => x + m.v[i] * m.n), n: this.own.n + m.n, lines: this.own.lines + 1 } : { sum: m.v.map((x) => x * m.n), n: m.n, lines: 1 };
      return {};
    }
    const p = this.voices.place(prints);
    return p ? { speaker: p.speaker, ...(p.self ? { self: true } : {}) } : {};
  }

  stop() {
    const p = this.proc;
    this.proc = null;
    if (p) p.kill();
    for (const id of [...this.waiting.keys()]) this.answer(id, null);
    if (this.phone || !this.own || this.own.lines < 10) return;
    const v = unit(this.own.sum).map((x) => Number(x.toFixed(5)));
    const prints = [...readPrints(this.file), { at: new Date().toISOString(), v }].slice(-KEEP_PRINTS);
    try {
      fs.writeFileSync(this.file + ".tmp", JSON.stringify({ prints }), { mode: 0o600 });
      fs.renameSync(this.file + ".tmp", this.file);
    } catch (e) {
      console.error("[voices] save:", e.message);
    }
  }
}

// --- the other process ---

// Starts (in samples) of the pieces with enough voice in them: clearly louder
// than the quiet parts of the same line.
function voiced(samples) {
  const f = RATE / 50;
  const loud = [];
  for (let i = 0; i + f <= samples.length; i += f) {
    let e = 0;
    for (let k = i; k < i + f; k++) e += samples[k] * samples[k];
    loud.push(Math.sqrt(e / f));
  }
  const top = [...loud].sort((a, b) => a - b)[Math.floor(loud.length * 0.95)] || 0;
  const bar = Math.max(0.003, top * 0.08);
  const out = [];
  for (let t = 0; (t + WIN) * RATE <= samples.length; t += HOP) {
    const n = loud.slice(t * 50, (t + WIN) * 50).filter((x) => x > bar).length;
    if (n >= WIN * 25) out.push(t * RATE);
  }
  return out;
}

function work(model) {
  const sherpa = require("sherpa-onnx-node");
  const ex = new sherpa.SpeakerEmbeddingExtractor({ model, numThreads: 1 });
  process.on("disconnect", () => process.exit(0));
  process.on("message", ({ id, pcm }) => {
    const b = Buffer.from(pcm); // aligned copy
    const samples = new Float32Array(b.length >> 1);
    for (let i = 0; i < samples.length; i++) samples[i] = b.readInt16LE(i * 2) / 32768;
    const prints = [];
    for (const at of voiced(samples)) {
      const stream = ex.createStream();
      stream.acceptWaveform({ sampleRate: RATE, samples: samples.slice(at, at + WIN * RATE) });
      stream.inputFinished();
      if (ex.isReady(stream)) prints.push(unit(ex.compute(stream, false)));
    }
    process.send({ id, prints });
  });
}

if (require.main === module) work(process.argv[2]);

module.exports = { LiveVoices, Voices, mainVoice, myVoice };
