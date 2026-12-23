const fs = require("fs");
const path = require("path");
const os = require("os");

const CONFIG_PATH = path.join(__dirname, "..", "data", "config.json");

// large-v3-turbo first: on a real call small.en dropped whole phrases and
// mangled names that turbo got right, and turbo still runs ~7x real time on
// Apple Silicon (2026-12-10 audit). small.en stays as the low-RAM fallback.
const WHISPER_NAMES = ["ggml-large-v3-turbo.bin", "ggml-small.en.bin", "ggml-base.en.bin"];
const WHISPER_DIRS = [
  path.join(__dirname, "..", "data", "models"),
  path.join(os.homedir(), "whisper-models"),
];

function findWhisperModel() {
  const candidates = WHISPER_NAMES.flatMap((n) => WHISPER_DIRS.map((d) => path.join(d, n)));
  return candidates.find((p) => fs.existsSync(p)) || candidates[0];
}

// The optional second speech engine: transcribe.cpp running Qwen3-ASR
// (tools/install-stt.sh puts both under data/). Used only when both exist.
function findStt() {
  const bin = path.join(__dirname, "..", "data", "bin", "transcribe-cli");
  const model = path.join(__dirname, "..", "data", "models", "Qwen3-ASR-1.7B-Q8_0.gguf");
  return { bin: fs.existsSync(bin) ? bin : null, model: fs.existsSync(model) ? model : null };
}

// Resolve whisper-cli to an ABSOLUTE path. The daemon is often launched from the
// "Clawd Scribe.app" bundle, and apps launched from Finder do NOT inherit the
// shell's Homebrew PATH — so a bare "whisper-cli" spawn dies with ENOENT even
// though it runs fine from a terminal. Probe the known install locations first,
// and only fall back to the bare name (PATH lookup) for shell-launched setups.
function resolveWhisperBin() {
  const candidates = [
    "/opt/homebrew/bin/whisper-cli", // Apple Silicon Homebrew
    "/usr/local/bin/whisper-cli", // Intel Homebrew
  ];
  return candidates.find((p) => fs.existsSync(p)) || "whisper-cli";
}

const DEFAULTS = {
  port: 3123,
  // Bind address. "0.0.0.0" serves the LAN (any machine on your network can
  // read meetings — there is no auth); set "127.0.0.1" for this-machine-only.
  host: "0.0.0.0",
  whisperBin: null, // resolved below if absent (see resolveWhisperBin)
  whisperModel: null, // resolved below if absent
  whisperThreads: 4,
  // Better speech engine, when installed (tools/install-stt.sh): Qwen3-ASR via
  // transcribe.cpp. null = look in data/bin + data/models at every start.
  // Whisper stays as the fallback.
  stt: { bin: null, model: null },
  // Your words: names, projects, jargon. Qwen3-ASR spells these right; the
  // meeting's title, invitees and named speakers are added automatically.
  vocabulary: [],
  // Any Ollama or OpenAI-compatible endpoint (llama-server, LM Studio…) works
  // here. Local by default. Optional: "fallback": { url, model } is used when
  // this one is down; "numCtx" overrides the auto-sized Ollama context;
  // "think": false turns off a thinking model's reasoning (much faster on a
  // small machine).
  llm: {
    url: "http://localhost:11434",
    // Must fit in RAM alongside OBS + Chrome — a 35B model here wired all
    // 24 GB and swap-thrashed the whole machine (2026-08-05). qwen3.5:4b
    // wrote clearly better notes than qwen3:4b on a real call (2026-12-10).
    model: "qwen3.5:4b",
  },
  // HTTPS twin of the server (self-signed) so a phone can record: iPhone
  // Safari only gives the mic to https pages. LAN only — off when host is
  // 127.0.0.1.
  https: { enabled: true, port: 3124 },
  keepAudio: true,
  chunkSeconds: 12,
  diarization: {
    segModel: path.join(__dirname, "..", "data", "models",
      "sherpa-onnx-pyannote-segmentation-3-0", "model.onnx"),
    embModel: path.join(__dirname, "..", "data", "models", "nemo_en_titanet_small.onnx"),
    // agglomerative-clustering distance cutoff: higher merges more aggressively.
    // 0.5 shattered a real 5-person, 3-hour call into 34 clusters; 1.1 got it
    // exactly right. Lower this if distinct speakers get merged.
    threshold: 1.1,
    minDurationOn: 0.3,
    minDurationOff: 0.5,
    auto: true, // run automatically when a recording stops
    live: true, // number the voices during the call too (server/voices.js)
    // your own display name(s) on meeting tiles — never given to a remote
    // voice. Usually auto-detected (your tile lights up while you talk).
    selfNames: [],
  },
  calendar: {
    enabled: true, // title recordings after the calendar event happening now
    // "auto"/"bridge" = read calendar.google.com out of the user's real Chrome
    // via the clawd-browser bridge (server/calendar-bridge.js);
    // "gcal" = legacy headless profile clone (tools/gcal-peek.mjs), opt-in;
    // "eventkit" = macOS Calendar via native/calpeek, opt-in.
    source: "auto",
    lookbackMin: 240, // gcal/eventkit: how far back to look for a running event
    lookaheadMin: 10, // an event starting this soon is a candidate at Record
    timeoutSec: 25, // eventkit: first-ever peek blocks on the macOS permission dialog
    cacheSec: 10, // a burst of callers shares one read; Record always reads fresh
    bridge: {
      url: "http://127.0.0.1:8765", // the clawd-browser bridge next to Chrome
      token: null, // only when Chrome is on ANOTHER machine: its /k/<token>
      timeoutSec: 15, // whole read incl. retries; a background tab takes ~5s
    },
    gcal: {
      port: 9333, // CDP port for the headless profile clone
      profileDir: null, // default: data/gcal-profile
      binary: null, // default: /Applications/Google Chrome.app/...
      timeoutSec: 90, // first peek launches headless Chrome
    },
  },
  alerts: {
    enabled: true, // on-screen alarm (notification + dialog) when capture is dead
    dialog: true, // modal dialog too, not just a notification
    cooldownMin: 10, // minimum minutes between alarms
    preflight: true, // capture self-test at boot (no longer tied to the calendar)
    command: null, // optional shell hook on alarm; gets $SCRIBE_ALERT_REASON
  },
  chat: {
    enabled: true, // save the Google Meet / Jitsi / Zoom (web) chat with the meeting (server/chat.js)
    jitsiHosts: [], // self-hosted Jitsi hostnames whose tab title doesn't say "Jitsi Meet"
    pollSec: 5, // how often the call tab is read while recording
  },
  // Claude Wingman (server/wingman.js): live help from Claude during a call.
  // Off until its button is pressed, for that call only; while on, transcript
  // text leaves this machine. The button shows only when tokensFile (absolute
  // path) has CLAUDE_TOKEN_<NAME>=<`claude setup-token`> lines, one per plan.
  wingman: {
    tokensFile: null,
    allowLan: false, // true = other devices on the network may turn it on too
    claudeBin: null, // default: the installed `claude`
    fast: "claude-haiku-5-5", // spots questions, gives the quick answer
    smart: "claude-opus-5-6", // everything else
    // also show it full screen on another Mac (server/glance.js):
    // { "ssh": "user@that-mac.local", "name": "what to call it" }
    screen: null,
    // offer to-dos heard on the call (yes/no buttons). The command that puts one
    // on your list; the text is added as its last argument: ["/path/to/todo", "add"]
    todoCommand: null,
  },
  // "Set up OBS teleprompter" (server/obs.js). The button shows when OBS is
  // installed. Port and password come from OBS's own settings unless set here.
  obs: {
    scene: "teleprompter", // the scene holding the macOS Screen Capture
    display: "CF15T", // the teleprompter's display name, or part of it
    openOnStart: true, // when OBS starts, open the projector on that display
    url: null,
    password: null,
  },
  // Stop a recording nobody stopped (server/autostop.js). Minutes; 0 = rule off.
  autoStop: {
    quietMin: 10, // far side quiet this long, at any point
    overQuietMin: 3, // far side quiet this long once the call is running late:
    overMin: 15, //   this long past the calendar event's end, or
    longMin: 60, //   with no calendar event, this long into the recording
    maxMin: 180, // no matter what
  },
  watcher: {
    enabled: true, // watch the meeting window for names + active speaker
    patterns: ["meet", "zoom", "teams", "webex", "vdo.ninja"],
    // active-speaker tile border colors: Meet blues (classic + current
    // light-cornflower #a8c7fa frame), Zoom green. Sampled from a real
    // 2026-06 Meet call where the old blues matched zero pixels.
    colors: [[26, 115, 232], [66, 133, 244], [168, 199, 250], [35, 217, 89]],
    tolerance: 90,
  },
};

// load() persists every default into config.json, so a changed default never
// reaches an existing install. Values still equal to an OLD default are
// treated as never-edited and moved to the new one.
function migrate(cfg) {
  // the pre-meeting self-test no longer reads the calendar
  if (cfg.alerts) delete cfg.alerts.preflightLookaheadMin;
  // 2026-12-10: large-v3-turbo is the default speech model. A config still on
  // small.en moves up once a turbo file is sitting next to it.
  if (cfg.whisperModel && path.basename(cfg.whisperModel) === "ggml-small.en.bin" &&
      fs.existsSync(path.join(path.dirname(cfg.whisperModel), WHISPER_NAMES[0]))) {
    cfg.whisperModel = path.join(path.dirname(cfg.whisperModel), WHISPER_NAMES[0]);
  }
  // 2026-12-16: auto-stop no longer waits for the meeting window to go away
  // and has its own section. An install that had turned it off stays off.
  if (cfg.watcher && "autoStopMin" in cfg.watcher) {
    if (cfg.watcher.autoStopMin === 0 && !cfg.autoStop) cfg.autoStop = { quietMin: 0, overQuietMin: 0, maxMin: 0 };
    delete cfg.watcher.autoStopMin;
  }
  // 2026-12-23: VDO.Ninja calls count as meetings too
  if (cfg.watcher && String(cfg.watcher.patterns) === "meet,zoom,teams,webex") cfg.watcher.patterns = [...DEFAULTS.watcher.patterns];
  const cal = cfg.calendar;
  if (!cal) return;
  // 2026-09-23: titles come from the calendar again, read at Record. The old
  // 20-min lookahead named a recording after a meeting 20 minutes out; the
  // 45 s cache existed for a once-a-minute UI poll that no longer exists.
  if (cal.lookaheadMin === 20) cal.lookaheadMin = 10;
  if (cal.cacheSec === 45) cal.cacheSec = 10;
}

function load() {
  let cfg = {};
  let broken = false;
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    } catch (e) {
      broken = true;
      console.error("config.json is invalid, using defaults until it's fixed:", e.message);
    }
  }
  migrate(cfg);
  const merged = {
    ...DEFAULTS,
    ...cfg,
    llm: { ...DEFAULTS.llm, ...(cfg.llm || {}) },
    diarization: { ...DEFAULTS.diarization, ...(cfg.diarization || {}) },
    calendar: {
      ...DEFAULTS.calendar,
      ...(cfg.calendar || {}),
      bridge: { ...DEFAULTS.calendar.bridge, ...((cfg.calendar || {}).bridge || {}) },
      gcal: { ...DEFAULTS.calendar.gcal, ...((cfg.calendar || {}).gcal || {}) },
    },
    alerts: { ...DEFAULTS.alerts, ...(cfg.alerts || {}) },
    watcher: { ...DEFAULTS.watcher, ...(cfg.watcher || {}) },
    autoStop: { ...DEFAULTS.autoStop, ...(cfg.autoStop || {}) },
    chat: { ...DEFAULTS.chat, ...(cfg.chat || {}) },
    wingman: { ...DEFAULTS.wingman, ...(cfg.wingman || {}) },
    obs: { ...DEFAULTS.obs, ...(cfg.obs || {}) },
    https: { ...DEFAULTS.https, ...(cfg.https || {}) },
  };
  merged.stt = { ...DEFAULTS.stt, ...(cfg.stt || {}) };
  if (!merged.whisperModel) merged.whisperModel = findWhisperModel();
  if (!merged.whisperBin) merged.whisperBin = resolveWhisperBin();
  // Persist so the user has a file to edit — but never over one that failed to
  // parse: a missing comma must not cost them their settings.
  if (!broken) {
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(merged, null, 2));
  }
  // Everything below is for this run only, never saved: the speech engine is
  // looked up at every start (so installing it later just works), and PORT /
  // HOST are temporary overrides.
  const found = findStt();
  merged.stt = { bin: merged.stt.bin || found.bin, model: merged.stt.model || found.model };
  if (process.env.PORT) merged.port = Number(process.env.PORT);
  if (process.env.HOST) merged.host = process.env.HOST;
  return merged;
}

module.exports = { load, migrate, CONFIG_PATH };
