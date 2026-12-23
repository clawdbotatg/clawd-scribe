// "Set up OBS teleprompter": points the teleprompter scene's screen capture at
// the meeting window, mirrors it for the glass, puts the scene in OBS's
// preview (studio mode) and makes sure the Preview projector fills the
// teleprompter display. Talks to OBS over its built-in WebSocket server.
//
// Never touches the program scene: that is the camera people on the call see.
// Everything already right is left alone, so pressing it twice changes nothing.
const { execFile } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const WebSocket = require("ws");

const BIN = path.join(__dirname, "..", "native", "meetshot");
const OBS_CONFIG = path.join(os.homedir(), "Library/Application Support/obs-studio/plugin_config/obs-websocket/config.json");
const WINDOW_CAPTURE = 1; // OBS's macOS screen capture: 0 display, 1 window, 2 app
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// How the meeting sits in the teleprompter scene, copied from a setup that
// reads correctly in the glass (2026-12-22): mirrored left to right, fitted to
// the canvas, and up a little so less of the browser's address bar shows.
function layout(canvasW, canvasH) {
  return {
    scaleX: -1, scaleY: 1, rotation: 0, alignment: 5,
    positionX: 0, positionY: -Math.round(canvasH / 24),
    boundsType: "OBS_BOUNDS_SCALE_INNER", boundsAlignment: 0,
    boundsWidth: canvasW, boundsHeight: canvasH,
    cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0,
  };
}

function obsSettings(file = OBS_CONFIG) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}
const obsInstalled = () => fs.existsSync(OBS_CONFIG);

// The title says it is a call, not just an open app or a page with "meet" in it.
const isCall = (w) => /^meet\s*[-–—]\s|\|\s*jitsi meet\b|\bzoom (meeting|webinar)\b|^vdo\.ninja:\s/i.test(w.title);

// Which window is the call. A meeting app that is merely open (a Teams chat,
// Zoom's home window) must not beat a call running in the browser, so signs of
// a call count first: its title, then Chrome's 🔊, then the usual score.
function pickMeeting(candidates) {
  const rank = (c) => [
    isCall(c) ? 1 : 0,
    c.title.includes("🔊") ? 1 : 0,
    c.score, c.area,
  ];
  const cmp = (a, b) => { const i = a.findIndex((v, k) => v !== b[k]); return i < 0 ? 0 : b[i] - a[i]; };
  return [...candidates].sort((a, b) => cmp(rank(a), rank(b)))[0] || null;
}

// { meeting: {id,title,app} | null, windows: [{app,title,x,y,w,h}] front to back }
function lookAtWindows(patterns) {
  return new Promise((resolve, reject) => {
    execFile(BIN, [JSON.stringify({ patterns, find: true })], { timeout: 6000 }, (e, out, err) => {
      try {
        if (!e) {
          const { candidates, windows, byId } = JSON.parse(out);
          return resolve({ meeting: pickMeeting(candidates), candidates, windows, byId });
        }
      } catch {}
      console.error("[obs] window lookup failed:", String(err || (e && e.message) || out).trim().slice(0, 200));
      reject(new Error("couldn't look at the windows on this Mac"));
    });
  });
}

const sha = (s) => crypto.createHash("sha256").update(s).digest("base64");

// One connection; resolves to { call(type, data), close() }.
function connect({ url, password }) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { handshakeTimeout: 3000 });
    const waiting = new Map();
    let n = 0;
    const timer = setTimeout(() => fail(new Error("OBS didn't answer")), 5000);
    const fail = (e) => {
      clearTimeout(timer);
      reject(e);
      for (const w of waiting.values()) w.reject(e);
      waiting.clear();
      ws.terminate();
    };
    const call = (type, data = {}) => new Promise((res, rej) => {
      const id = String(++n);
      const t = setTimeout(() => { waiting.delete(id); rej(new Error(`OBS didn't answer ${type}`)); }, 5000);
      waiting.set(id, {
        resolve: (v) => { clearTimeout(t); res(v); },
        reject: (e) => { clearTimeout(t); rej(e); },
      });
      ws.send(JSON.stringify({ op: 6, d: { requestType: type, requestId: id, requestData: data } }));
    });
    ws.on("error", (e) => fail(e.code === "ECONNREFUSED"
      ? new Error("OBS isn't open (or its WebSocket server is off: OBS → Tools → WebSocket Server Settings)")
      : e));
    ws.on("close", (code) => fail(new Error(code === 4009 ? "OBS refused the WebSocket password" : "OBS closed the connection")));
    ws.on("message", (raw) => {
      let op, d;
      try {
        ({ op, d } = JSON.parse(raw));
        if (!d) throw new Error("no data");
      } catch {
        return fail(new Error("OBS sent something unreadable"));
      }
      if (op === 0) {
        const a = d.authentication;
        ws.send(JSON.stringify({ op: 1, d: {
          rpcVersion: 1, eventSubscriptions: 0,
          ...(a ? { authentication: sha(sha((password || "") + a.salt) + a.challenge) } : {}),
        } }));
      } else if (op === 2) {
        clearTimeout(timer);
        resolve({ call, close: () => ws.close() });
      } else if (op === 7) {
        const w = waiting.get(d.requestId);
        waiting.delete(d.requestId);
        if (!w) return;
        if (d.requestStatus && d.requestStatus.result) w.resolve(d.responseData || {});
        else w.reject(new Error(`OBS: ${(d.requestStatus && d.requestStatus.comment) || d.requestType + " failed"}`));
      }
    });
  });
}

const isPreview = (w) => /^OBS/.test(w.app) && /^Projector - Preview/.test(w.title);
// how much of the display this window covers, 0..1
function covers(w, m) {
  const x = Math.min(w.x + w.w, m.monitorPositionX + m.monitorWidth) - Math.max(w.x, m.monitorPositionX);
  const y = Math.min(w.y + w.h, m.monitorPositionY + m.monitorHeight) - Math.max(w.y, m.monitorPositionY);
  return x > 0 && y > 0 ? (x * y) / (m.monitorWidth * m.monitorHeight) : 0;
}
// The Preview projector fills the display and no big window is in front of it.
function projectorUp(windows, monitor) {
  const front = windows.find((w) => covers(w, monitor) > 0.5);
  return !!front && isPreview(front) && covers(front, monitor) > 0.95;
}

function connectTo(config) {
  const file = obsSettings() || {};
  return connect({
    url: config.obs.url || `ws://127.0.0.1:${file.server_port || 4455}`,
    password: config.obs.password || file.server_password,
  });
}

// The teleprompter scene's screen capture and its display; throws, before
// anything is changed, when one is missing or the scene is on air.
async function safeToChange(obs, config) {
  const { scene, display } = config.obs;
  const { scenes } = await obs.call("GetSceneList");
  if (!scenes.some((s) => s.sceneName === scene)) throw new Error(`OBS has no scene called “${scene}”`);
  const { sceneItems } = await obs.call("GetSceneItemList", { sceneName: scene });
  const item = sceneItems.find((i) => i.inputKind === "screen_capture");
  if (!item) throw new Error(`The “${scene}” scene in OBS has no macOS Screen Capture`);
  // on air = the call sees it: leave it alone. The capture is checked too, as
  // another scene (the live one) may use it.
  const { currentProgramSceneName } = await obs.call("GetSceneList");
  const onAir = async (sourceName) => (await obs.call("GetSourceActive", { sourceName })).videoActive;
  if (currentProgramSceneName === scene || (await onAir(scene)) || (await onAir(item.sourceName))) {
    throw new Error(`Nothing changed: the “${scene}” scene is live in OBS, so the call would see it. Put your camera live first, then press again.`);
  }
  // looked up by name every time: OBS renumbers displays
  const { monitors } = await obs.call("GetMonitorList");
  const monitor = monitors.find((m) => m.monitorName.toLowerCase().includes(display.toLowerCase()));
  if (!monitor) throw new Error(`The teleprompter display (${display}) isn't connected`);
  return { item, monitor };
}

// The teleprompter scene in studio mode's preview, and the Preview projector
// full screen on the teleprompter.
async function showPreview(obs, config, monitor, windows, { look, wait }) {
  const { scene, display } = config.obs;
  // studio mode, with the teleprompter as the preview
  const { studioModeEnabled } = await obs.call("GetStudioModeEnabled");
  if (!studioModeEnabled) {
    await obs.call("SetStudioModeEnabled", { studioModeEnabled: true });
    await wait(300);
  }
  const now = await obs.call("GetSceneList");
  if (now.currentPreviewSceneName !== scene) await obs.call("SetCurrentPreviewScene", { sceneName: scene });

  // the Preview projector fills the teleprompter. OBS stacks a new one on
  // top each time it's asked, so only ask when it isn't there.
  if (!projectorUp(windows, monitor)) {
    await obs.call("OpenVideoMixProjector", {
      videoMixType: "OBS_WEBSOCKET_VIDEO_MIX_TYPE_PREVIEW", monitorIndex: monitor.monitorIndex,
    });
    let up = false;
    for (let i = 0; i < 6 && !up; i++) {
      await wait(500);
      up = projectorUp((await look(config.watcher.patterns)).windows, monitor);
    }
    if (!up) throw Object.assign(new Error(`OBS didn't put the Preview projector on ${display}`), { asked: true });
  }
}

async function setup(config, { look = lookAtWindows, wait = sleep } = {}) {
  const { scene } = config.obs;
  const seen = await look(config.watcher.patterns);
  if (!seen.meeting) throw new Error("No meeting window in view. Open the call and keep its tab in front, then press again.");

  const obs = await connectTo(config);
  try {
    const { item, monitor } = await safeToChange(obs, config);

    // 1. the capture shows the meeting window
    const { inputSettings } = await obs.call("GetInputSettings", { inputName: item.sourceName });
    const inputName = item.sourceName;
    const point = async (extra) => {
      await obs.call("SetInputSettings", {
        inputName, overlay: true, inputSettings: { type: WINDOW_CAPTURE, window: seen.meeting.id, ...extra },
      });
      await wait(700); // until then it still reports the old window's size (step 5)
    };
    const refreshList = () =>
      // OBS refuses a window that opened after it last listed them (a new call,
      // or the call's tab dragged out). Asking for the list refreshes it.
      obs.call("GetInputPropertiesListPropertyItems", { inputName, propertyName: "window" });
    if (inputSettings.type !== WINDOW_CAPTURE || inputSettings.window !== seen.meeting.id) {
      await refreshList();
      await point();
    }
    const where = { sceneName: scene, sceneItemId: item.sceneItemId };
    if (!item.sceneItemEnabled) await obs.call("SetSceneItemEnabled", { ...where, sceneItemEnabled: true });

    // 2. mirrored and fitted
    const { baseWidth, baseHeight } = await obs.call("GetVideoSettings");
    const want = layout(baseWidth, baseHeight);
    // OBS's own scale numbers don't matter while it fits to bounds, only their sign
    const same = (k) => (k.startsWith("scale") ? Math.sign(item.sceneItemTransform[k]) === want[k] : item.sceneItemTransform[k] === want[k]);
    if (!Object.keys(want).every(same)) await obs.call("SetSceneItemTransform", { ...where, sceneItemTransform: want });

    // 3 + 4. studio mode and the projector
    await showPreview(obs, config, monitor, seen.windows, { look, wait });

    // 5. a picture is really arriving (an empty capture has no size)
    const picture = async () => {
      for (let i = 0; i < 6; i++) {
        const { sceneItemTransform: t } = await obs.call("GetSceneItemTransform", where);
        if (t.sourceWidth > 1 && t.sourceHeight > 1) return true;
        await wait(500);
      }
      return false;
    };
    if (!(await picture())) {
      // Right window on paper, but OBS had refused or lost it. Setting the same
      // window again does nothing; a change to "show cursor" makes OBS start the
      // capture over, so flick it and put it back.
      const cursor = inputSettings.show_cursor !== false;
      await refreshList();
      try {
        await point({ show_cursor: !cursor });
      } finally {
        await point({ show_cursor: cursor });
      }
      if (!(await picture())) throw new Error("OBS can't get a picture of the meeting window. Press again; if it keeps failing, restart OBS.");
    }

    return { title: seen.meeting.title };
  } finally {
    obs.close();
  }
}

// OBS can reopen its own projectors, but it remembers the display's number, and
// those change with a reboot: the teleprompter's picture came up on the TV.
// So we open it instead, on the display with the right name.
async function openProjector(config, { look = lookAtWindows, wait = sleep } = {}) {
  const obs = await connectTo(config);
  try {
    const { monitor } = await safeToChange(obs, config);
    await showPreview(obs, config, monitor, (await look(config.watcher.patterns)).windows, { look, wait });
  } finally {
    obs.close();
  }
}

let running = null; // two quick presses share one run
function setupTeleprompter(config) {
  running = running || setup(config).finally(() => { running = null; });
  return running;
}

// { pid, ageMs } of the running OBS, or null
function obsProcess() {
  return new Promise((resolve) => {
    execFile("/usr/bin/pgrep", ["-x", "OBS"], (e, out) => {
      const pid = e ? 0 : parseInt(out, 10);
      if (!pid) return resolve(null);
      execFile("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { env: { LC_ALL: "C" } }, (e2, t) => {
        const at = Date.parse(String(t).trim());
        resolve(e2 || !at ? null : { pid, ageMs: Date.now() - at });
      });
    });
  });
}

// Each time OBS starts, open the projector once. An OBS that has been up for a
// while when we start is left as it is: whatever is on screen was put there.
const JUST_STARTED = 2 * 60e3;
class ObsWatch {
  constructor(config, { find = obsProcess, open = openProjector, wait = sleep } = {}) {
    Object.assign(this, { config, find, open, wait, pid: 0, busy: false });
  }
  start(everyMs = 5000) {
    this.timer = setInterval(() => this.look(), everyMs);
    this.timer.unref();
    this.look();
  }
  async look() {
    if (this.busy) return;
    this.busy = true;
    try {
      const p = await this.find();
      const fresh = p && p.pid !== this.pid && p.ageMs < JUST_STARTED;
      this.pid = p ? p.pid : 0;
      if (fresh) await this.opened();
    } finally {
      this.busy = false;
    }
  }
  // its scenes take a few seconds to load; until then it refuses or is empty
  async opened() {
    let error;
    for (let i = 0; i < 6; i++) {
      await this.wait(5000);
      if (running) return; // the button is doing the same and more
      try {
        await this.open(this.config);
        return console.error(`[obs] OBS started: projector is on ${this.config.obs.display}`);
      } catch (e) {
        error = e;
        if (e.asked) break; // asking again would stack another one
      }
    }
    console.error("[obs] OBS started, projector not opened:", error.message);
  }
}

module.exports = { BIN, isCall, lookAtWindows, setupTeleprompter, setup, openProjector, ObsWatch, connect, pickMeeting, obsInstalled, projectorUp, layout };
