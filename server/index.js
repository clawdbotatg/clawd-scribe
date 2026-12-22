// clawd-scribe daemon — HTTP API + WebSocket + static web UI. Serves the LAN by
// default (config.host), with no auth.
const http = require("http");
const https = require("https");
const os = require("os");
const fs = require("fs");
const path = require("path");
const { execFile, spawn } = require("child_process");
const { WebSocketServer } = require("ws");

const store = require("./store");
const mcp = require("../mcp/server");
const configMod = require("./config");
const { Recorder } = require("./recorder");
const { generateNotes } = require("./summarize");
const { ClaudePool, readTokens } = require("./claude");
const { Wingman } = require("./wingman");
const { LiveVoices } = require("./voices");
const { Glance, checkScreen } = require("./glance");
const { meetingPicture } = require("./screen");
const { setupTeleprompter, obsInstalled } = require("./obs");
const { sttInstalled } = require("./transcribe");
const { diarizeMeeting, modelsAvailable, autoNameSpeakers } = require("./diarize");
const phoneImport = require("./import");
const { Watcher } = require("./watcher");
const { shouldAutoStop } = require("./autostop");
const { ChatWatcher } = require("./chat");
const calendar = require("./calendar");
const titles = require("./titles");
const preflight = require("./preflight");
const tls = require("./tls");

// Timestamp every log line: the log is the only record of WHEN capture died,
// and that is what ties a failure to its cause (screen off, session reset, …).
for (const k of ["log", "error"]) {
  const orig = console[k].bind(console);
  const pad = (n) => String(n).padStart(2, "0");
  console[k] = (...a) => {
    const d = new Date();
    orig(`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`, ...a);
  };
}

const config = configMod.load();
const WEB_DIR = path.join(__dirname, "..", "web");

let recorder = null; // active Recorder or null
let watcher = null; // active Watcher or null
let watcherStatus = null; // last watcher status, so reloads can re-show the badge
let chatWatcher = null; // active ChatWatcher (the call's Meet chat) or null
let activeMeeting = null;
let wingman = null; // Claude Wingman while it is on for this recording, else null
let glance = null; // Wingman's second screen (config.wingman.screen), else null
let autoStop = { farSide: false, heardThem: false, lastThemAt: 0 }; // see server/autostop.js
let autoStopTimer = null;
let captureDead = null; // { since, reason, kind: "permission"|"display" } while capture is known broken
let healTimer = null;

// --- WebSocket broadcast ---
const wssList = []; // one per listener (http + https)
function broadcast(obj) {
  const msg = JSON.stringify(obj);
  for (const wss of wssList) {
    for (const client of wss.clients) {
      if (client.readyState === 1) client.send(msg);
    }
  }
}

// --- recording control ---
// resumed: { titleSource, calendar, calendarOthers } carried across a
// watchdog restart, so a resumed recording keeps where its title came from.
// source: "mac" (this machine's mic + system audio) or "phone" (a phone
// browser streams room audio to /api/phone/audio)
function startRecording(title, resumed = null, source = "mac") {
  if (recorder) throw new Error("already recording");
  const meeting = store.createMeeting(title, resumed && resumed.titleSource);
  if (resumed && resumed.calendar) {
    meeting.calendar = resumed.calendar;
    meeting.calendarOthers = resumed.calendarOthers || [];
  }
  if (source === "phone") meeting.source = "phone";
  if ((resumed && resumed.calendar) || source === "phone") {
    store.saveMeta(meeting);
  }
  activeMeeting = meeting;
  const voices = config.diarization.live && fs.existsSync(config.diarization.embModel)
    ? new LiveVoices({ model: config.diarization.embModel, file: path.join(store.DATA_DIR, "my-voice.json"), phone: source === "phone" })
    : null;
  recorder = new Recorder(meeting, config, store, { source, voices });

  // a phone recording's far side is the whole room; a Mac one has a far side
  // once a meeting window shows or system audio speaks
  autoStop = { farSide: source === "phone", heardThem: false, lastThemAt: Date.now() };
  recorder.on("segment", (segment) => {
    if (segment.who !== "me") { autoStop.farSide = autoStop.heardThem = true; autoStop.lastThemAt = Date.now(); }
    if (segment.speaker) nameVoices(meeting.id, segment);
    broadcast({ type: "segment", meetingId: meeting.id, segment });
    if (wingman) wingman.onSegment(segment);
  });
  recorder.on("quick", (q) => wingman && wingman.onQuick(q));
  recorder.on("level", (rms) => {
    // real Mac PCM flowing is the ground-truth heal signal (phone audio says
    // nothing about this Mac's capture grant)
    if (source !== "phone") markCaptureAlive();
    broadcast({ type: "level", rms });
  });
  recorder.on("error", (e) => {
    console.error("[recorder]", e.message);
    broadcast({ type: "recError", message: e.message });
  });
  recorder.on("helperLog", (msg) => {
    console.error(source === "phone" ? "[phone]" : "[audiocap]", msg.event, msg.detail || "");
    if (msg.event === "warn") broadcast({ type: "recError", message: `capture warning: ${msg.detail}` });
    if (msg.event === "retry") broadcast({ type: "recError", message: `audio capture hiccup — retrying automatically (${msg.detail})` });
  });
  recorder.on("dead", () =>
    handleCaptureDead(meeting).catch((e) => console.error("[watchdog]", e.message))
  );

  recorder.start();

  // the call ended and nobody pressed stop (server/autostop.js)
  autoStopTimer = setInterval(() => {
    if (activeMeeting !== meeting) return;
    const ends = meeting.calendar && Date.parse(meeting.calendar.endsAt);
    const why = shouldAutoStop({
      now: Date.now(), startedAt: recorder.startTime, scheduledEnd: ends || 0, ...autoStop, cfg: config.autoStop,
    });
    if (!why) return;
    console.error(`[autostop] ${why} — stopping "${meeting.title}"`);
    stopRecording(why).catch((e) => console.error("[autostop]", e.message));
  }, 30e3);

  if (source !== "phone" && config.watcher.enabled && fs.existsSync(Watcher.binPath())) {
    watcher = new Watcher(meeting, config, store, recorder.startTime);
    watcher.on("status", (s) => {
      console.error("[meetwatch]", s.watching ? `watching: ${s.title}` : "no meeting window");
      watcherStatus = s;
      if (s.watching) autoStop.farSide = true;
      broadcast({ type: "watcher", ...s });
    });
    watcher.on("log", (m) => console.error("[meetwatch]", m));
    watcher.on("frame", (frame) => broadcast({ type: "watcherFrame", frame }));
    watcher.start();
  }

  // The call's chat, read out of the Meet tab (read-only) for as long as we
  // record — Meet throws it away when the call ends.
  if (source !== "phone" && config.chat.enabled) {
    chatWatcher = new ChatWatcher(meeting, config, store);
    chatWatcher.on("log", (m) => console.error("[chat]", m));
    chatWatcher.on("chat", (messages) => broadcast({ type: "chat", meetingId: meeting.id, messages }));
    chatWatcher.start();
  }

  broadcast({ type: "status", recording: true, meeting });
  // An untitled recording asks the calendar what meeting this is. Async: the
  // read (~20 ms from an open calendar tab, ~5 s via a background one) never
  // delays capture; the title lands through the titleUpdated broadcast.
  if (meeting.titleSource === "default") {
    applyCalendarEvent(meeting.id).catch((e) => console.error("[calendar]", e.message));
  }
  return meeting;
}

// Names for the voices heard so far: the user's own on a phone recording, the
// others from whose tile lights up, by the same strict rules as after the call.
let namedAt = 0;
function nameVoices(id, segment) {
  try {
    const meta = store.getMeta(id);
    meta.speakers = meta.speakers || {};
    const was = JSON.stringify(meta.speakers);
    if (segment.self && !meta.speakers[segment.speaker]) {
      meta.speakers[segment.speaker] = (config.diarization.selfNames || [])[0] || "Me";
    } else if (watcher && Date.now() - namedAt > 20e3) {
      namedAt = Date.now();
      const segments = store.getTranscript(id);
      const turns = segments.filter((s) => s.speaker).map((s) => ({ start: s.t, end: s.end, speaker: s.speaker - 1 }));
      autoNameSpeakers(meta, turns, watcher.names(), segments, config);
    }
    if (JSON.stringify(meta.speakers) === was) return;
    store.saveMeta(meta);
    broadcast({ type: "speakersUpdated", meetingId: id, speakers: meta.speakers });
  } catch (e) {
    console.error("[voices] names:", e.message);
  }
}

// Title a just-started meeting after the calendar event happening now, and
// keep the invite context (+ the runners-up, offered as one-tap swaps).
// titles.applyCalendarPick only replaces a title that is still the default,
// and the meta read + write below run in one tick, so a title the user typed
// during the calendar read always wins.
async function applyCalendarEvent(meetingId) {
  let pick = null;
  let error = null;
  try {
    pick = await calendar.currentPick(config, { fresh: true });
  } catch (e) {
    error = e.message;
  }
  let meta;
  try {
    meta = store.getMeta(meetingId);
  } catch {
    return; // meeting was deleted while we read
  }
  if (error || !pick) {
    console.error(error ? `[calendar] no title: ${error}` : "[calendar] no calendar event now");
    broadcast({ type: "calendarResult", meetingId, event: null, error });
    return;
  }
  const titled = titles.applyCalendarPick(meta, pick);
  store.saveMeta(meta);
  if (activeMeeting && activeMeeting.id === meetingId) {
    activeMeeting.title = meta.title;
    activeMeeting.titleSource = meta.titleSource;
    activeMeeting.calendar = meta.calendar;
    activeMeeting.calendarOthers = meta.calendarOthers;
  }
  const also = meta.calendarOthers.map((o) => `"${o.title}"`).join(", ");
  console.error(`[calendar] picked "${pick.event.title}"${also ? ` over ${also}` : ""}${titled ? "" : " (kept the user's title)"}`);
  broadcast({
    type: "titleUpdated",
    meetingId,
    title: meta.title,
    titleSource: meta.titleSource,
    calendar: meta.calendar,
    calendarOthers: meta.calendarOthers,
    titled,
  });
}

// Stops still finishing (last chunks being transcribed, meta not yet written).
// The daemon must not exit under one: see shutdown().
const finalizing = new Set();
function stopRecording(autoStopped = null, opts = {}) {
  const p = finishRecording(autoStopped, opts);
  finalizing.add(p);
  const done = () => finalizing.delete(p);
  p.then(done, done);
  return p;
}

// autoStopped: why the recording ended by itself (server/autostop.js), if it did
// diarize: false when the caller decides later (dead capture may discard it)
async function finishRecording(autoStopped, { diarize = true } = {}) {
  if (!recorder) return null;
  stopWingman(); // before anything slow: nothing is sent once the call is over
  const rec = recorder;
  const meeting = activeMeeting;
  recorder = null;
  activeMeeting = null;
  broadcast({ type: "status", recording: false, meeting: null, finalizing: meeting.id });
  clearInterval(autoStopTimer);
  autoStopTimer = null;
  if (watcher) {
    try {
      await watcher.stop(); // writes vision.json before diarization fuses it
    } catch (e) {
      console.error("[meetwatch]", e.message);
    }
    watcher = null;
    watcherStatus = null;
    broadcast({ type: "watcher", watching: false });
  }
  if (chatWatcher) {
    const cw = chatWatcher;
    chatWatcher = null;
    await cw.stop().catch(() => {}); // one last read while the call tab is still there
  }
  await rec.stop();
  const meta = store.getMeta(meeting.id);
  meta.endedAt = new Date(rec.endTime).toISOString();
  meta.durationSec = Math.round((rec.endTime - rec.startTime) / 1000);
  meta.status = "done";
  if (autoStopped) meta.autoStopped = autoStopped;
  store.saveMeta(meta);
  broadcast({ type: "meetingDone", meeting: meta });
  if (diarize) autoDiarize(meta.id);
  // No title work after stop: the calendar titled it at start (if it was
  // untitled), and nothing generates or overwrites titles (server/titles.js).
  return meta;
}

function autoDiarize(id) {
  if (!config.diarization.auto || !config.keepAudio) return;
  if (modelsAvailable(config)) {
    runDiarize(id).catch((e) => console.error("[diarize]", e.message));
  } else {
    console.error("[diarize] skipped — models not found at configured paths (see data/config.json)");
  }
}

// --- capture watchdog: dead audio → relaunch the whole daemon ---
// macOS can silently revoke the daemon's mic/system-audio grant while it runs
// for days (System Settings still shows the toggles ON); respawning audiocap
// doesn't help because TCC attributes the grant to the daemon, so the only
// cure is a fresh launch of the app. The daemon restarts itself and resumes
// the recording on boot, capped so a genuinely revoked permission can't loop.
const RESUME_PATH = path.join(__dirname, "..", "data", "tmp", "resume.json");
const MAX_CAPTURE_RESTARTS = 2;

function readResumeMarker() {
  try {
    const m = JSON.parse(fs.readFileSync(RESUME_PATH, "utf8"));
    if (Date.now() - new Date(m.at).getTime() < 3 * 60 * 1000) return m;
  } catch {}
  return null;
}

// --- dead-capture state: alarm loudly, retest every minute until healed ---
// Only a human can un-wedge the TCC grant, so the daemon's job is (1) make
// sure they find out NOW — on-screen dialog + notification + the exact
// Settings pane opened — and (2) confirm the fix the moment it lands.
function enterDeadState(reason, opts = {}) {
  if (!captureDead) captureDead = { since: new Date().toISOString(), reason, kind: opts.kind || "permission" };
  const fix = opts.fix || preflight.FIX_STEPS;
  broadcast({ type: "recError", message: `AUDIO CAPTURE IS DEAD — ${reason} Fix: ${fix}` });
  broadcast({ type: "captureDead", ...captureDead });
  preflight.raiseAlarm(config, reason, undefined, opts);
  if (!healTimer) {
    healTimer = setInterval(async () => {
      if (recorder) return; // never run a probe under a live recording
      const r = await preflight.probeCapture();
      if (r.ok) markCaptureAlive();
    }, 60e3);
  }
}

function markCaptureAlive() {
  if (healTimer) {
    clearInterval(healTimer);
    healTimer = null;
  }
  if (!captureDead) return;
  captureDead = null;
  preflight.clearAlarm();
  preflight.notifyHealed();
  console.error("[preflight] capture healed — audio is flowing again");
  broadcast({ type: "captureDead", healed: true });
  broadcast({ type: "recError", message: "audio capture healed — recordings work again" });
}

// A recording killed by dead capture holds nothing (44-byte WAV header, empty
// transcript, no user notes) — delete it so a wedged grant can't litter the
// meeting list with dozens of empty folders like the 2026-08-17 loop did.
function discardIfEmpty(meetingId) {
  try {
    const m = store.getMeeting(meetingId);
    if ((m.transcript || []).length) return false;
    if ((m.notes || "").trim()) return false;
    if ((m.chat || []).length) return false;
    const wav = path.join(store.meetingDir(meetingId), "audio.wav");
    if (fs.existsSync(wav) && fs.statSync(wav).size > 20000) return false; // >~0.3s of audio
    store.deleteMeeting(meetingId);
    console.error(`[watchdog] discarded empty dead recording ${meetingId}`);
    broadcast({ type: "meetingDiscarded", meetingId });
    return true;
  } catch {
    return false;
  }
}

async function handleCaptureDead(meeting) {
  const attempts = (readResumeMarker() || {}).attempts || 0;
  console.error(`[watchdog] audio capture dead, restart attempt ${attempts + 1}`);
  // carry the title AND where it came from across the restart (the in-memory
  // meeting object may predate the calendar title landing)
  let carried = { title: meeting.title, titleSource: meeting.titleSource || "user" };
  try {
    const m = store.getMeta(meeting.id);
    carried = { title: m.title, titleSource: titles.titleSourceOf(m), calendar: m.calendar, calendarOthers: m.calendarOthers };
  } catch {}
  const title = carried.title;
  const noDisplay = !!(recorder && recorder.noDisplay);
  await stopRecording(null, { diarize: false });
  const discarded = discardIfEmpty(meeting.id);
  if (attempts >= MAX_CAPTURE_RESTARTS) {
    if (!discarded) autoDiarize(meeting.id);
    try { fs.unlinkSync(RESUME_PATH); } catch {}
    if (noDisplay) {
      // not a permission problem — say so, and don't send anyone to Settings
      enterDeadState(
        `Recording "${title}" got no audio: every screen on the Mac is off and would not wake. macOS only hands out system audio while a display is on.`,
        { fix: "wake or switch on a screen, then hit Record again.", settings: false, kind: "display" }
      );
      return;
    }
    enterDeadState(
      `Recording "${title}" got no audio even after retrying and restarting — macOS has likely wedged the screen-recording permission.`
    );
    return;
  }
  broadcast({
    type: "recError",
    message: "no audio coming in (stale macOS permission?) — restarting Clawd Scribe, recording resumes in ~15s",
  });
  fs.mkdirSync(path.dirname(RESUME_PATH), { recursive: true });
  fs.writeFileSync(RESUME_PATH, JSON.stringify({ ...carried, at: new Date().toISOString(), attempts: attempts + 1 }));
  // free the port so the launcher starts a fresh daemon instead of just
  // opening the UI, then relaunch through launchd for clean TCC attribution
  server.close();
  if (httpsServer) httpsServer.close();
  spawn("open", ["-a", "Clawd Scribe"], { detached: true, stdio: "ignore" }).unref();
  setTimeout(() => process.exit(0), 500);
}

function resumeAfterRestart() {
  const m = readResumeMarker();
  if (!m) {
    try { fs.unlinkSync(RESUME_PATH); } catch {} // stale marker, if any
    return;
  }
  console.error(`[watchdog] daemon restarted — resuming recording (attempt ${m.attempts})`);
  try {
    // a still-default title is re-made (and the calendar asked again); older
    // markers without a source were always treated as typed
    const src = m.titleSource || "user";
    if (src === "default") startRecording();
    else startRecording(m.title, { titleSource: src, calendar: m.calendar, calendarOthers: m.calendarOthers });
  } catch (e) {
    return console.error("[watchdog]", e.message);
  }
  // only a healthy stream clears the marker, so a still-dead capture keeps
  // its attempt count and handleCaptureDead can give up at the cap
  setTimeout(() => {
    if (recorder && recorder.pcmBytes > 0) {
      try { fs.unlinkSync(RESUME_PATH); } catch {}
      broadcast({ type: "recError", message: "recording resumed — audio is flowing again" });
    }
  }, 15000);
}

// --- diarization ---
const diarizing = new Set();
async function runDiarize(id) {
  if (diarizing.has(id)) throw new Error("already identifying speakers");
  diarizing.add(id);
  broadcast({ type: "diarizeStart", meetingId: id });
  try {
    const result = await diarizeMeeting(id, store, config);
    broadcast({
      type: "diarizeDone",
      meetingId: id,
      speakerCount: result.speakerCount,
      autoNames: result.autoNames || {},
    });
  } catch (e) {
    broadcast({ type: "diarizeError", meetingId: id, message: e.message });
    throw e;
  } finally {
    diarizing.delete(id);
  }
}

// --- notes generation ---
const generating = new Set();
async function runGenerate(id) {
  if (generating.has(id)) throw new Error("already generating notes for this meeting");
  const m = store.getMeeting(id);
  if (!m.transcript.length && !m.notes.trim() && !m.chat.length) throw new Error("nothing to summarize yet");
  generating.add(id);
  broadcast({ type: "notesStart", meetingId: id });
  try {
    const md = await generateNotes(
      {
        transcript: m.transcript,
        userNotes: m.notes,
        chat: m.chat,
        title: m.meta.title,
        speakers: m.meta.speakers || {},
        calendar: m.meta.calendar || null,
      },
      config,
      (tok) => broadcast({ type: "notesToken", meetingId: id, token: tok })
    );
    store.writeText(id, "summary.md", md);
    broadcast({ type: "notesDone", meetingId: id, summary: md });
  } catch (e) {
    broadcast({ type: "notesError", meetingId: id, message: e.message });
    throw e;
  } finally {
    generating.delete(id);
  }
}

// --- Claude Wingman (server/wingman.js): only ever turned on by its button ---
// meetingId: the call the page was showing, so a late click can't reach the next one
function startWingman(meetingId) {
  if (!recorder || !activeMeeting || activeMeeting.id !== meetingId) throw new Error("that call is not being recorded any more");
  if (wingman && wingman.on_) return;
  const pool = new ClaudePool(config.wingman, store.DATA_DIR);
  if (!pool.accounts.length) throw new Error("no Claude tokens: set wingman.tokensFile in data/config.json");
  pool.refresh(); // so the first question doesn't wait for it
  const id = activeMeeting.id;
  const rec = recorder;
  const w = new Wingman(id, config, {
    store,
    pool,
    // a transcription backlog must not hang the button
    flush: () => Promise.race([rec.flushNow(), new Promise((r) => setTimeout(r, 8000))]),
    look: () => {
      if (!watcher || !watcher.watching) throw new Error("no meeting window in view (is the call's tab in front?)");
      return meetingPicture(config.watcher.patterns);
    },
    addTodo: Array.isArray(config.wingman.todoCommand) && config.wingman.todoCommand.length ? addTodo : null,
    live: () => (wingman && wingman.on_ ? wingman : null),
    watched: () => (glance && glance.watching()) || wssList.some((wss) => [...wss.clients].some((c) => c.readyState === 1 && !c.pageHidden)),
  });
  w.on("update", (data) => {
    broadcast({ type: "wingman", meetingId: id, data });
    if (glance) glance.push();
  });
  w.on("off", () => { if (wingman === w) stopWingman(); }); // the token limit
  w.start();
  wingman = w;
  startGlance(w);
  rec.quick = true;
  console.error("[wingman] on");
}

function addTodo(text) {
  const [cmd, ...args] = config.wingman.todoCommand;
  return new Promise((resolve, reject) => {
    execFile(cmd, [...args, text], { timeout: 20e3, env: { ...process.env, TODO_VIA: "clawd-scribe" } }, (e, out, err) => {
      if (!e) {
        if (String(err).trim()) console.error("[wingman] to-do added, but:", String(err).trim().slice(0, 200));
        return resolve();
      }
      console.error("[wingman] to-do:", String(err || e.message).trim().slice(0, 200));
      reject(new Error("couldn't add the to-do, try again"));
    });
  });
}

// The same panel, full screen on another Mac. Never in the way: if that Mac
// can't be reached, the panel in the page is all there is.
function startGlance(w) {
  const { screen } = config.wingman;
  if (!screen || !screen.ssh) return;
  glance = new Glance(screen, {
    state: () => ({ ...w.data, title: store.getMeta(w.id).title, sent: Date.now() }),
    act: { said: () => w.said(), look: () => w.askOwn("", true), todo: (id, yes) => w.answerTodo(id, yes), hideAsk: (id) => w.hideAsk(id), define: (word, around, more) => (more ? w.defineMore(word, around) : w.define(word, around)) },
  });
  glance.on("status", (info) => broadcast({ type: "wingScreen", screen: info }));
  glance.show();
}

// Turning it on sends the call to Claude on the owner's plan. The server is
// open to the LAN without a login, so by default only this Mac may do that.
function fromThisMac(req) {
  const ip = (req.socket.remoteAddress || "").replace(/^::ffff:/, "");
  if (ip === "::1" || ip.startsWith("127.")) return true;
  return Object.values(os.networkInterfaces()).flat().some((n) => n && n.address === ip);
}

// What a page needs to show the right thing after a reload or a lost connection.
function wingmanState() {
  return wingman && wingman.on_ ? { meetingId: wingman.id, data: wingman.data, screen: glance && glance.info() } : null;
}

function stopWingman() {
  if (!wingman) return;
  const w = wingman;
  wingman = null;
  w.stop();
  if (glance) glance.hide();
  glance = null;
  if (recorder) {
    recorder.quick = false;
    recorder.stopQuick();
  }
  console.error("[wingman] off");
}

// --- HTTP helpers ---
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "content-type": "application/json" });
  res.end(body);
}

function readRaw(req, limit = 2e6) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let n = 0;
    req.on("data", (d) => {
      n += d.length;
      if (n > limit) return reject(new Error("body too large"));
      parts.push(d);
    });
    req.on("end", () => resolve(Buffer.concat(parts)));
    req.on("error", reject);
  });
}

// Decoded whole, not chunk by chunk: a chunk can end inside an accented letter
// or an emoji.
async function readBody(req) {
  const data = (await readRaw(req, 5e6)).toString("utf8");
  return data ? JSON.parse(data) : {};
}

// Any website open in a browser on this Mac can reach localhost. Browsers say
// which site is asking (Origin): only our own pages may read the live feed or
// change anything. Clients that aren't browsers (curl, MCP, the iPhone app)
// send no Origin and are unaffected.
function ownOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false; // "null": a sandboxed frame or a file
  }
}

const MIME = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".wav": "audio/wav",
};

function serveStatic(res, filePath) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    res.writeHead(404);
    return res.end("not found");
  }
  res.writeHead(200, { "content-type": MIME[path.extname(filePath)] || "application/octet-stream" });
  fs.createReadStream(filePath).pipe(res);
}

// --- server ---
async function handle(req, res) {
  const url = new URL(req.url, "http://localhost");
  const parts = url.pathname.split("/").filter(Boolean);

  try {
    if (!["GET", "HEAD"].includes(req.method) && !ownOrigin(req)) {
      return json(res, 403, { error: "request from another website refused" });
    }
    // /mcp — MCP over Streamable HTTP (stateless): each POST carries JSON-RPC,
    // answered as plain JSON. Lets any local MCP client connect by URL
    // (`claude mcp add --transport http clawd-scribe http://localhost:3123/mcp`)
    // instead of spawning mcp/server.js over stdio.
    if (parts[0] === "mcp" && !parts[1]) {
      if (req.method === "POST") {
        const body = await readBody(req);
        const responses = (Array.isArray(body) ? body : [body]).map(mcp.handleRpc).filter(Boolean);
        if (!responses.length) {
          res.writeHead(202);
          return res.end();
        }
        return json(res, 200, Array.isArray(body) ? responses : responses[0]);
      }
      // no server-initiated stream (GET) or session state (DELETE) — spec allows both
      if (req.method === "GET") {
        res.writeHead(405, { allow: "POST" });
        return res.end();
      }
      if (req.method === "DELETE") {
        res.writeHead(200);
        return res.end();
      }
    }
    if (parts[0] === "api") {
      // GET /api/status
      if (req.method === "GET" && parts[1] === "status") {
        const lan = config.host !== "127.0.0.1" ? lanAddresses()[0] : null;
        return json(res, 200, {
          recording: !!recorder,
          meeting: activeMeeting,
          watcher: watcherStatus,
          captureDead,
          wingman: readTokens(config.wingman.tokensFile).length > 0, // can it be turned on
          obs: obsInstalled(), // show the teleprompter button
          generating: [...generating],
          // Where OTHER machines reach this server — the connect-Claude snippet
          // uses it so a pasted MCP URL works off-box (location.origin may say
          // localhost). Null when bound loopback-only.
          lanUrl: lan ? `http://${lan}:${config.port}` : null,
          // the phone recorder page (https — iPhone needs it for the mic)
          phoneUrl: lan && httpsServer && httpsServer.listening ? `https://${lan}:${config.https.port}/phone` : null,
          config: { llm: config.llm, whisperModel: config.whisperModel, sttModel: sttInstalled(config) ? config.stt.model : null },
        });
      }
      // GET /api/watcher/debug — live vision-pipeline state for the debug UI
      if (req.method === "GET" && parts[1] === "watcher" && parts[2] === "debug") {
        return json(res, 200, watcher ? watcher.snapshot() : { active: false, recording: !!recorder });
      }
      // GET /api/watcher/frame.jpg — latest captured frame, drawn under the debug overlays
      if (req.method === "GET" && parts[1] === "watcher" && parts[2] === "frame.jpg") {
        if (!watcher || !watcher.lastFrameJpg) return json(res, 404, { error: "no frame" });
        res.writeHead(200, { "content-type": "image/jpeg", "cache-control": "no-store" });
        return res.end(watcher.lastFrameJpg);
      }
      // POST /api/watcher/shot — manual snapshot (the 📸 button): pin the
      // latest captured frame so it's always saved with the meeting's shots
      if (req.method === "POST" && parts[1] === "watcher" && parts[2] === "shot") {
        if (!watcher) return json(res, 409, { error: "not watching a meeting window" });
        const shot = watcher.takeShot();
        if (!shot) return json(res, 409, { error: "no frame captured yet — is a meeting window visible?" });
        return json(res, 200, shot);
      }
      // GET /api/calendar/now — the calendar event happening (or about to),
      // so the UI can show what a new recording would be named after.
      if (req.method === "GET" && parts[1] === "calendar" && parts[2] === "now") {
        if (!calendar.available(config)) return json(res, 200, { available: false, event: null });
        try {
          const pick = await calendar.currentPick(config);
          return json(res, 200, { available: true, event: pick ? pick.event : null, others: pick ? pick.others : [] });
        } catch (e) {
          return json(res, 200, { available: true, event: null, error: e.message });
        }
      }
      // POST /api/capture/fix — the big orange button. Opens the Screen &
      // System Audio Recording pane on the Mac and runs a capture probe
      // (which also makes macOS show its own permission prompt when the
      // grant is missing entirely, not just wedged). Granting itself is
      // human-only — Apple allows no programmatic path — so this does
      // everything short of the toggle and reports the truth.
      if (req.method === "POST" && parts[1] === "capture" && parts[2] === "fix") {
        if (recorder) return json(res, 200, { ok: true, recording: true });
        if (captureDead && captureDead.kind === "display") {
          // screens off, not a permission: poke the display awake, don't open Settings
          spawn("caffeinate", ["-u", "-t", "5"], { stdio: "ignore" }).on("error", () => {});
          await new Promise((r) => setTimeout(r, 2500));
        } else {
          spawn("open", ["x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"], {
            detached: true,
            stdio: "ignore",
          }).unref();
        }
        const r = await preflight.probeCapture();
        if (r.ok) markCaptureAlive();
        else if (preflight.isNoDisplay(r)) {
          // the retest found the real cause — the stored kind follows it, so
          // the next click wakes the screen instead of opening Settings
          if (captureDead && captureDead.kind !== "display") {
            captureDead.kind = "display";
            broadcast({ type: "captureDead", ...captureDead });
          }
          return json(res, 200, { ok: false, bytes: 0, kind: "display", error: "every screen on the Mac is off — wake one and test again (not a permission problem)" });
        } else if (!captureDead) enterDeadState(`Capture test failed (${r.error || "no bytes"}).`);
        else if (captureDead.kind === "display") {
          // screen is on now and it still fails: it is a permission after all,
          // and this click skipped the Settings pane — open it now
          captureDead.kind = "permission";
          broadcast({ type: "captureDead", ...captureDead });
          spawn("open", ["x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"], {
            detached: true,
            stdio: "ignore",
          }).unref();
        }
        return json(res, 200, { ok: r.ok, bytes: r.bytes, error: r.error, kind: "permission" });
      }
      // POST /api/record/start  { title }
      if (req.method === "POST" && parts[1] === "record" && parts[2] === "start") {
        const body = await readBody(req);
        return json(res, 200, startRecording(body.title, null, body.source === "phone" ? "phone" : "mac"));
      }
      // POST /api/record/stop
      if (req.method === "POST" && parts[1] === "record" && parts[2] === "stop") {
        return json(res, 200, (await stopRecording()) || {});
      }
      // POST /api/teleprompter — put the meeting on the OBS teleprompter
      if (req.method === "POST" && parts[1] === "teleprompter") {
        return json(res, 200, await setupTeleprompter(config));
      }
      // POST /api/wingman  { on, meetingId }  turn it on/off for this recording
      // POST /api/wingman/ask   { q, look }  the user's own question; look = with
      //                                  a picture of the meeting window
      // POST /api/wingman/said           "what did they just say?"
      // POST /api/wingman/todo { id, yes }  put an offered to-do on the list, or not
      // POST /api/wingman/define { word, around, more }  look a word up (more = say more);
      //                                  the answer comes over the feed
      // POST /api/wingman/hideask { id }    take down what is being asked of the user
      // POST /api/wingman/screen { on }  show/hide it on the second screen
      if (req.method === "POST" && parts[1] === "wingman") {
        const allowed = config.wingman.allowLan || fromThisMac(req);
        const refuse = () => json(res, 403, { error: "Wingman can only be used from the Mac that is recording (wingman.allowLan in data/config.json)" });
        if (parts[2] === "said") {
          if (!allowed) return refuse();
          if (!wingman || !wingman.on_) return json(res, 409, { error: "Wingman is off" });
          return json(res, 200, { text: await wingman.said() });
        }
        const body = await readBody(req);
        if (parts[2] === "ask") {
          if (!allowed) return refuse();
          if (!wingman || !wingman.on_) return json(res, 409, { error: "Wingman is off" });
          await wingman.askOwn(body.q, body.look === true);
          return json(res, 200, { ok: true });
        }
        if (parts[2] === "define") {
          if (!allowed) return refuse();
          if (!wingman || !wingman.on_) return json(res, 409, { error: "Wingman is off" });
          (body.more === true ? wingman.defineMore(body.word, body.around) : wingman.define(body.word, body.around)).catch((e) => console.error("[wingman] define:", e.message));
          return json(res, 200, { ok: true });
        }
        if (parts[2] === "hideask") {
          if (!allowed) return refuse();
          if (wingman) wingman.hideAsk(body.id);
          return json(res, 200, { ok: true });
        }
        if (parts[2] === "todo") {
          if (!allowed) return refuse();
          if (!wingman || !wingman.on_) return json(res, 409, { error: "Wingman is off" });
          await wingman.answerTodo(body.id, body.yes === true);
          return json(res, 200, { ok: true });
        }
        if (parts[2] === "screen") {
          if (!allowed) return refuse();
          if (!glance) return json(res, 409, { error: "Wingman is off" });
          if (body.on === true) glance.show();
          else glance.hide();
          return json(res, 200, { screen: glance.info() });
        }
        if (body.on === true) {
          if (!allowed) return refuse();
          startWingman(body.meetingId);
        } else stopWingman(); // anyone may turn it off
        return json(res, 200, { wingman: wingmanState() });
      }
      // POST /api/phone/audio?meeting=<id> — raw 16 kHz mono s16le from the
      // phone page. 409 tells the phone its recording is over.
      if (req.method === "POST" && parts[1] === "phone" && parts[2] === "audio") {
        const pcm = await readRaw(req);
        const id = url.searchParams.get("meeting");
        if (!recorder || recorder.source !== "phone" || !activeMeeting || activeMeeting.id !== id) {
          return json(res, 409, { error: "not recording from this phone" });
        }
        recorder.pushPhone(pcm);
        return json(res, 200, { ok: true });
      }
      // PUT /api/import/:id        { meta, transcript, notes, summary }
      // PUT /api/import/:id/audio  raw audio.m4a
      // A meeting recorded by the iPhone app (server/import.js).
      if (req.method === "PUT" && parts[1] === "import" && parts[2]) {
        if (parts[3] === "audio") {
          const r = await phoneImport.importAudio(store, parts[2], req);
          console.log(`[import] ${r.id} audio ${r.bytes} bytes`);
          broadcast({ type: "meetingImported", meetingId: r.id });
          if (config.diarization.auto && modelsAvailable(config)) {
            runDiarize(r.id).catch((e) => console.error("[diarize]", e.message));
          }
          return json(res, 200, { ok: true, id: r.id });
        }
        const r = phoneImport.importText(store, parts[2], await readBody(req));
        console.log(`[import] ${r.id} "${r.meta.title}" from the phone`);
        broadcast({ type: "meetingImported", meetingId: r.id });
        return json(res, 200, { ok: true, id: r.id, hasAudio: r.hasAudio });
      }
      // GET /api/meetings
      if (req.method === "GET" && parts[1] === "meetings" && !parts[2]) {
        return json(res, 200, store.listMeetings());
      }
      // GET /api/search?q=...
      if (req.method === "GET" && parts[1] === "search") {
        return json(res, 200, store.searchMeetings(url.searchParams.get("q") || ""));
      }
      // GET /api/mcp — absolute paths the "Connect Claude" panel needs to build
      // copy-pasteable install snippets (node path matters: GUI apps like Claude
      // Desktop don't have homebrew on PATH).
      if (req.method === "GET" && parts[1] === "mcp") {
        return json(res, 200, {
          serverPath: path.join(__dirname, "..", "mcp", "server.js"),
          nodePath: process.execPath,
        });
      }
      if (parts[1] === "meetings" && parts[2]) {
        const id = parts[2];
        // GET /api/meetings/:id
        if (req.method === "GET" && !parts[3]) {
          const m = store.getMeeting(id);
          try {
            m.wingman = JSON.parse(store.readText(id, "wingman.json") || "null");
          } catch {}
          if (m.wingman) delete m.wingman.mapped; // bookkeeping
          if (m.wingman) m.wingman.on = !!wingman && wingman.on_ && wingman.id === id;
          return json(res, 200, m);
        }
        // GET /api/meetings/:id/audio
        if (req.method === "GET" && parts[3] === "audio") {
          return serveStatic(res, path.join(store.meetingDir(id), "audio.wav"));
        }
        // GET /api/meetings/:id/faces/<n>.jpg
        if (req.method === "GET" && parts[3] === "faces" && /^\d+\.jpg$/.test(parts[4] || "")) {
          return serveStatic(res, path.join(store.meetingDir(id), "faces", parts[4]));
        }
        // GET /api/meetings/:id/shots/<n>.jpg
        if (req.method === "GET" && parts[3] === "shots" && /^\d+\.jpg$/.test(parts[4] || "")) {
          return serveStatic(res, path.join(store.meetingDir(id), "shots", parts[4]));
        }
        // PUT /api/meetings/:id/notes  { notes }
        if (req.method === "PUT" && parts[3] === "notes") {
          const body = await readBody(req);
          store.writeText(id, "notes.md", body.notes || "");
          return json(res, 200, { ok: true });
        }
        // PUT /api/meetings/:id/title  { title } | { calendarIndex }
        // Either way the title becomes the user's: the calendar never touches
        // it again. calendarIndex picks one of meta.calendarOthers (the
        // "also on now" buttons).
        if (req.method === "PUT" && parts[3] === "title") {
          const body = await readBody(req);
          const meta = store.getMeta(id);
          if (body.calendarIndex != null) titles.swapCalendarPick(meta, Number(body.calendarIndex));
          else titles.setUserTitle(meta, body.title);
          store.saveMeta(meta);
          if (activeMeeting && activeMeeting.id === id) {
            Object.assign(activeMeeting, { title: meta.title, titleSource: meta.titleSource, calendar: meta.calendar, calendarOthers: meta.calendarOthers });
          }
          return json(res, 200, meta);
        }
        // POST /api/meetings/:id/generate
        if (req.method === "POST" && parts[3] === "generate") {
          runGenerate(id).catch((e) => console.error("[generate]", e.message));
          return json(res, 202, { ok: true });
        }
        // POST /api/meetings/:id/diarize
        if (req.method === "POST" && parts[3] === "diarize") {
          runDiarize(id).catch((e) => console.error("[diarize]", e.message));
          return json(res, 202, { ok: true });
        }
        // PUT /api/meetings/:id/speakers  { speakers: {"1": "Tom", "me": "Alice"} }
        if (req.method === "PUT" && parts[3] === "speakers") {
          const body = await readBody(req);
          const meta = store.getMeta(id);
          meta.speakers = { ...(meta.speakers || {}) };
          for (const [k, v] of Object.entries(body.speakers || {})) {
            if (!/^(me|\d+)$/.test(k)) continue;
            meta.speakers[k] = String(v).slice(0, 80);
          }
          store.saveMeta(meta);
          broadcast({ type: "speakersUpdated", meetingId: id, speakers: meta.speakers });
          return json(res, 200, meta);
        }
        // POST /api/meetings/:id/transcript/delete  { t, who, speaker, text }
        // Remove one transcript line (the ✕). Works while recording too.
        if (req.method === "POST" && parts[3] === "transcript" && parts[4] === "delete") {
          const body = await readBody(req);
          if (typeof body.text !== "string" || typeof body.t !== "number") throw new Error("need t and text");
          const r = store.deleteSegment(id, { t: body.t, who: body.who, text: body.text, speaker: body.speaker });
          if (!r) return json(res, 404, { error: "that line is already gone" });
          broadcast({ type: "transcriptEdited", meetingId: id });
          return json(res, 200, r);
        }
        // POST /api/meetings/:id/transcript/restore  { index, segment } — undo
        if (req.method === "POST" && parts[3] === "transcript" && parts[4] === "restore") {
          const body = await readBody(req);
          const seg = body.segment;
          if (!seg || typeof seg.text !== "string" || typeof seg.t !== "number") throw new Error("need a segment");
          store.restoreSegment(id, body.index, seg);
          broadcast({ type: "transcriptEdited", meetingId: id });
          return json(res, 200, { ok: true });
        }
        // DELETE /api/meetings/:id
        if (req.method === "DELETE" && !parts[3]) {
          if (activeMeeting && activeMeeting.id === id) throw new Error("meeting is recording");
          store.deleteMeeting(id);
          return json(res, 200, { ok: true });
        }
      }
      return json(res, 404, { error: "not found" });
    }

    // static UI
    const file = url.pathname === "/" ? "index.html" : url.pathname === "/phone" ? "phone.html" : url.pathname.slice(1);
    const resolved = path.normalize(path.join(WEB_DIR, file));
    if (!resolved.startsWith(WEB_DIR + path.sep)) {
      res.writeHead(403);
      return res.end();
    }
    return serveStatic(res, resolved);
  } catch (e) {
    return json(res, 400, { error: e.message });
  }
}

const server = http.createServer(handle);
// HTTPS twin on the LAN for the phone recorder (self-signed, see tls.js)
let httpsServer = null;
if (config.https.enabled && config.host !== "127.0.0.1") {
  try {
    httpsServer = https.createServer(tls.ensureCert(lanAddresses()), handle);
  } catch (e) {
    console.error("[https] disabled — could not make a cert:", e.message);
  }
}

function attachWs(srv) {
  const wss = new WebSocketServer({ server: srv, path: "/ws", verifyClient: ({ req }) => ownOrigin(req) });
  wss.on("connection", (sock) => {
    // a page says when it is hidden: Wingman's "now" line rests meanwhile
    sock.on("message", (m) => {
      if (m.length < 100) sock.pageHidden = String(m) === "hidden";
    });
    sock.send(
      JSON.stringify({
        type: "status",
        recording: !!recorder,
        meeting: activeMeeting,
        watcher: watcherStatus,
        captureDead,
        wingman: wingmanState(),
      })
    );
  });
  wssList.push(wss);
}
attachWs(server);
if (httpsServer) {
  attachWs(httpsServer);
  // a busy https port only disables the phone page, never the daemon
  wssList[1].on("error", (e) => console.error("[https] phone recorder off:", e.message));
}

// Ctrl-C, a plain `kill`, or logout: finish the recording (and any stop still
// transcribing its tail) before exiting. A second signal exits at once.
let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) process.exit(0);
  shuttingDown = true;
  stopWingman();
  if (recorder) stopRecording(null, { diarize: false }); // we won't be here to save its result
  await Promise.allSettled([...finalizing]);
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

store.ensureDirs();
function lanAddresses() {
  const nets = os.networkInterfaces();
  const out = [];
  for (const ifaces of Object.values(nets)) {
    for (const net of ifaces || []) {
      if (net.family === "IPv4" && !net.internal) out.push(net.address);
    }
  }
  return out;
}

server.listen(config.port, config.host, () => {
  console.log(`clawd-scribe listening on http://localhost:${config.port}`);
  if (config.host !== "127.0.0.1") {
    for (const addr of lanAddresses()) {
      console.log(`             on the LAN at http://${addr}:${config.port}`);
    }
  }
  if (sttInstalled(config)) console.log(`speech model: ${config.stt.model} (whisper is the fallback)`);
  console.log(`whisper model: ${config.whisperModel}`);
  console.log(`llm: ${config.llm.model} @ ${config.llm.url}`);
  // we own the port, so nothing else is recording: close what a crash left open
  for (const id of store.closeInterrupted()) console.error(`[store] ${id} was cut off mid-recording — closed it`);
  resumeAfterRestart();
  if (config.wingman.screen && config.wingman.screen.ssh) checkScreen(config.wingman.screen);

  // Boot self-test: the 2026-08-17 incident started with a reboot that wedged
  // the grant overnight — catch that hours before the first meeting, not
  // 6 seconds into it. Skipped when a resume is in flight (the resumed
  // recording's own watchdog is the test).
  setTimeout(async () => {
    if (config.alerts.preflight === false) return;
    if (recorder || readResumeMarker()) return;
    const r = await preflight.probeCapture();
    if (r.ok) {
      console.error(`[preflight] boot capture self-test OK (${r.bytes} bytes)`);
      markCaptureAlive();
    } else if (preflight.isNoDisplay(r)) {
      // screens are off (a restart overnight): not a fault — a recording wakes them itself
      console.error("[preflight] boot capture self-test skipped — every screen is off");
    } else {
      enterDeadState(
        `Startup self-test got no audio from the capture helper (${r.error || "no bytes"}). Recordings will NOT work until this is fixed.`
      );
    }
  }, 3000);

  // (The pre-meeting self-test that read the calendar every 5 minutes is
  // gone: it launched a headless Chrome profile clone each time, and nothing
  // reads the calendar on a timer any more. Boot test + in-recording
  // watchdog + the minute-by-minute heal loop remain.)
});
if (httpsServer) {
  httpsServer.on("error", (e) => console.error("[https]", e.message));
  httpsServer.listen(config.https.port, config.host, () => {
    for (const addr of lanAddresses()) {
      console.log(`  phone recorder: https://${addr}:${config.https.port}/phone`);
    }
  });
}
