// Live voices: numbers, "not sure", the user's own voice, and names that follow
// a voice when the pass after the call numbers it anew. Made-up voice prints.
// Run: node test/test_voices.js
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { LiveVoices, Voices, mainVoice, myVoice } = require("../server/voices");
const { carryNames } = require("../server/diarize");

// a voice = its own axis, plus a little of another
const DIM = 8;
const say = (axis, n, noise = 0.2) => Array.from({ length: n }, (_, i) => {
  const v = new Array(DIM).fill(0);
  v[axis] = 1;
  v[5 + (i % 3)] += noise;
  const l = Math.hypot(...v);
  return v.map((x) => x / l);
});

(async () => {
  assert.strictEqual(mainVoice(say(0, 2)), null, "too short");
  assert.strictEqual(mainVoice([...say(0, 3), ...say(1, 3)]), null, "two people, half each");
  assert.strictEqual(mainVoice([...say(0, 6), ...say(1, 2)]).n, 6);

  const v = new Voices();
  const num = (p) => { const r = v.place(p); return r && r.speaker; };
  assert.deepStrictEqual([num(say(0, 8)), num(say(1, 8)), num(say(0, 4)), num(say(1, 3))], [1, 2, 1, 2]);
  assert.strictEqual(num(say(2, 4)), null, "a new voice needs a longer line");
  assert.strictEqual(num(say(2, 6)), 3);
  const between = say(0, 6).map((x) => { const y = x.slice(); y[1] = y[0]; const l = Math.hypot(...y); return y.map((z) => z / l); });
  assert.strictEqual(num(between), null, "like two of them: not sure");

  // the user's voice: the odd call out is ignored, one call is not enough
  const print = (axis) => ({ v: say(axis, 1)[0] });
  assert.strictEqual(myVoice([print(3)]), null);
  const mine = myVoice([print(3), print(3), print(4)]);
  const phone = new Voices(mine);
  assert.deepStrictEqual(phone.place(say(1, 9)), { speaker: 1, self: false });
  assert.deepStrictEqual(phone.place(say(3, 9)), { speaker: 2, self: true });

  // a dead or missing voice process: no speakers, nothing thrown, no waiting
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "voices-"));
  const file = path.join(dir, "my-voice.json");
  const live = new LiveVoices({ model: path.join(dir, "none.onnx"), file });
  assert.strictEqual(await live.listen(Buffer.alloc(64000)), null);
  assert.deepStrictEqual(live.place(null, "them"), {});
  // the mic's voice is remembered after 10 lines or more
  for (let i = 0; i < 9; i++) assert.deepStrictEqual(live.place(say(3, 6), "me"), {});
  live.stop();
  assert.ok(!fs.existsSync(file));
  live.place(say(3, 6), "me");
  live.stop();
  assert.strictEqual(JSON.parse(fs.readFileSync(file, "utf8")).prints.length, 1);
  fs.rmSync(dir, { recursive: true, force: true });

  // numbered anew: 1 and 2 swapped, 3 fell apart, 4 was named from the screen
  const before = [1, 1, 1, 2, 2, 3, 3, 4, undefined];
  const after = [2, 2, 2, 1, 1, 3, 4, 5, 6].map((speaker) => ({ speaker }));
  const meta = { speakers: { me: "Sam", 1: "Ann", 2: "Bo", 3: "Cy", 4: "Di" }, autoNamed: { 4: "Di" } };
  carryNames(meta, before, after);
  assert.deepStrictEqual(meta, { speakers: { me: "Sam", 2: "Ann", 1: "Bo" }, autoNamed: {} });
  // run again with the same result: names stay where they are
  carryNames(meta, after.map((s) => s.speaker), after);
  assert.deepStrictEqual(meta.speakers, { me: "Sam", 2: "Ann", 1: "Bo" });
  console.log("voices: ok");
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
