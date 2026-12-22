// The OBS teleprompter button, against a fake OBS: what it changes, what it
// leaves alone, and that the live scene is never touched.
// Run: node test/test_obs.js
const assert = require("assert");
const { WebSocketServer } = require("ws");
const { setup, projectorUp, layout } = require("../server/obs");

const MONITORS = [
  { monitorIndex: 0, monitorName: "Main(0)", monitorPositionX: 0, monitorPositionY: 0, monitorWidth: 2560, monitorHeight: 1440 },
  { monitorIndex: 1, monitorName: "CF15T(1)", monitorPositionX: 2560, monitorPositionY: 360, monitorWidth: 1920, monitorHeight: 1080 },
];
const PROJ = { app: "OBS Studio", title: "Projector - Preview", x: 2560, y: 360, w: 1920, h: 1080 };
const CALL = { app: "Google Chrome", title: "Meet - demo", x: 100, y: 100, w: 1500, h: 1000 };

function fakeObs(over = {}) {
  const s = {
    studio: true, preview: "teleprompter", program: "camera", windows: [CALL, PROJ], picture: true,
    settings: { type: 1, window: 7, application: "com.google.Chrome" },
    transform: { ...layout(1920, 1080), sourceWidth: 1500, sourceHeight: 1000 }, changes: [], ...over,
  };
  const answers = {
    GetSceneList: () => ({ currentPreviewSceneName: s.preview, currentProgramSceneName: s.program, scenes: [{ sceneName: "camera" }, { sceneName: "teleprompter" }] }),
    GetSceneItemList: () => ({ sceneItems: [{ inputKind: "screen_capture", sceneItemId: 1, sceneItemEnabled: true, sourceName: "cap", sceneItemTransform: s.transform }] }),
    GetMonitorList: () => ({ monitors: s.monitors || MONITORS }),
    GetInputSettings: () => ({ inputSettings: s.settings }),
    GetVideoSettings: () => ({ baseWidth: 1920, baseHeight: 1080 }),
    GetStudioModeEnabled: () => ({ studioModeEnabled: s.studio }),
    GetSceneItemTransform: () => ({ sceneItemTransform: { ...s.transform, sourceWidth: s.picture ? 1500 : 0, sourceHeight: 1000 } }),
    // like the real one: a window opened since the last listing is refused, and
    // the capture only starts over when the window or "show cursor" changes
    GetInputPropertiesListPropertyItems: () => { s.listed = true; return { propertyItems: [] }; },
    SetInputSettings: (d) => {
      const old = { show_cursor: true, ...s.settings };
      Object.assign(s.settings, d.inputSettings);
      const now = { show_cursor: true, ...s.settings };
      if (now.window !== old.window || now.show_cursor !== old.show_cursor) s.picture = !!s.listed && now.window === 7;
    },
    SetSceneItemTransform: (d) => { Object.assign(s.transform, d.sceneItemTransform); },
    SetStudioModeEnabled: () => { s.studio = true; s.preview = s.program; },
    SetCurrentPreviewScene: (d) => { s.preview = d.sceneName; },
    OpenVideoMixProjector: (d) => {
      const m = MONITORS[d.monitorIndex];
      s.windows = [{ ...PROJ, x: m.monitorPositionX, y: m.monitorPositionY }, ...s.windows];
    },
  };
  const wss = new WebSocketServer({ port: 0 });
  wss.on("connection", (ws) => {
    ws.send(JSON.stringify({ op: 0, d: { rpcVersion: 1 } }));
    ws.on("message", (raw) => {
      const { op, d } = JSON.parse(raw);
      if (op === 1) return ws.send(JSON.stringify({ op: 2, d: {} }));
      if (!d.requestType.startsWith("Get")) s.changes.push(d.requestType);
      const responseData = answers[d.requestType](d.requestData) || {};
      ws.send(JSON.stringify({ op: 7, d: { requestType: d.requestType, requestId: d.requestId, requestStatus: { result: true }, responseData } }));
    });
  });
  return { s, wss };
}

async function run(over, meeting = { id: 7, title: "Meet - demo" }) {
  const { s, wss } = fakeObs(over);
  await new Promise((r) => (wss.address() ? r() : wss.once("listening", r)));
  const config = { obs: { scene: "teleprompter", display: "CF15T", url: `ws://127.0.0.1:${wss.address().port}` }, watcher: { patterns: ["meet"] } };
  try {
    const out = await setup(config, { look: async () => ({ meeting, windows: s.windows }), wait: async () => {} });
    return { s, out };
  } catch (error) {
    return { s, error };
  } finally {
    wss.close();
  }
}

(async () => {
  // all right already: nothing changes
  let r = await run({});
  assert.ifError(r.error);
  assert.deepStrictEqual(r.s.changes, []);
  assert.strictEqual(r.out.warning, null);

  // everything wrong: old window, not mirrored, studio mode off, no projector
  r = await run({
    studio: false, preview: null, windows: [CALL], picture: false, settings: { type: 0, window: 3 },
    transform: { ...layout(1920, 1080), scaleX: 1, positionY: 0 },
  });
  assert.ifError(r.error);
  assert.deepStrictEqual(r.s.settings, { type: 1, window: 7 });
  assert.strictEqual(r.s.transform.scaleX, -1);
  assert.strictEqual(r.s.transform.positionY, -45);
  assert.strictEqual(r.s.preview, "teleprompter");
  assert.strictEqual(r.s.program, "camera");
  assert.ok(projectorUp(r.s.windows, MONITORS[1]));
  assert.ok(!r.s.changes.includes("SetCurrentProgramScene"));

  // the call's tab was dragged out to a new window; and the same window, but
  // OBS had refused it earlier so there is no picture
  for (const over of [{ settings: { type: 1, window: 3 } }, { picture: false }]) {
    r = await run(over);
    assert.ifError(r.error);
    assert.ok(r.s.picture);
    assert.strictEqual(r.s.settings.window, 7);
    assert.notStrictEqual(r.s.settings.show_cursor, false); // put back
  }

  // the teleprompter scene is the live one: say so
  assert.match((await run({ program: "teleprompter" })).out.warning, /live scene/);

  // no meeting, or no teleprompter display: nothing in OBS is changed
  r = await run({ settings: { type: 1, window: 3 } }, null);
  assert.match(r.error.message, /No meeting window/);
  assert.deepStrictEqual(r.s.changes, []);
  r = await run({ settings: { type: 1, window: 3 }, monitors: [MONITORS[0]] });
  assert.match(r.error.message, /isn't connected/);
  assert.deepStrictEqual(r.s.changes, []);

  // projector: buried under a big window, on another display, or too small
  const big = { ...PROJ, app: "Google Chrome", title: "x" };
  assert.ok(!projectorUp([big, PROJ], MONITORS[1]));
  assert.ok(projectorUp([{ ...big, w: 300, h: 300 }, PROJ], MONITORS[1]));
  assert.ok(!projectorUp([{ ...PROJ, x: 0, y: 0 }], MONITORS[1]));
  assert.ok(!projectorUp([{ ...PROJ, w: 1200 }], MONITORS[1]));
  console.log("obs: ok");
})().catch((e) => { console.error(e); process.exit(1); });
