// Quick pass: rough text at each pause while Claude Wingman is on, without
// changing the saved transcript. A fake whisper reports the clip's length.
// Run: node test/test_quick.js
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quick-"));
process.env.SCRIBE_DATA = dir;
const store = require("../server/store");
const { Recorder } = require("../server/recorder");
const bin = path.join(dir, "whisper");
fs.writeFileSync(bin, `#!${process.execPath}
const f = process.argv[process.argv.indexOf("-f") + 1];
const sec = (require("fs").statSync(f).size - 44) / 32000;
setTimeout(() => console.log("clip " + sec.toFixed(1)), 60);
`, { mode: 0o755 });

const tone = (sec, amp) => {
  const b = Buffer.alloc(Math.round(sec * 16000) * 2);
  for (let i = 0; i < b.length / 2; i++) b.writeInt16LE(Math.round(amp * Math.sin(i / 6)), i * 2);
  return b;
};
const call = [tone(2, 6000), tone(0.6, 5), tone(7, 6000), tone(0.6, 5), tone(6, 6000), tone(1, 5)];

async function record(quick) {
  const m = store.createMeeting("T");
  const rec = new Recorder(m, { keepAudio: false, chunkSeconds: 12, whisperBin: bin, whisperModel: "m", whisperThreads: 1 }, store, { source: "phone" });
  const got = [];
  rec.on("quick", (q) => got.push(q));
  rec.on("error", (e) => assert.fail(e.message));
  rec.quick = quick;
  const pcm = Buffer.concat(call);
  for (let i = 0; i < pcm.length; i += 3200) {
    rec.sys.push(pcm.subarray(i, i + 3200)); // 0.1 s of sound every 15 ms
    await new Promise((r) => setTimeout(r, 15));
  }
  await rec.stop();
  return { got, transcript: store.getTranscript(m.id), rec };
}

(async () => {
  const [off, on] = await Promise.all([record(false), record(true)]);
  assert.strictEqual(off.got.length, 0, "off: no quick passes at all");
  assert.ok(off.transcript.length >= 1);
  assert.deepStrictEqual(on.transcript, off.transcript, "the saved transcript is the same with it on");
  const first = parseFloat(on.got[0].text.split(" ")[1]);
  assert.ok(first >= 2.2 && first <= 2.7, `first pass comes at the first pause, got ${first}`);
  assert.ok(on.got.some((q) => parseFloat(q.text.split(" ")[1]) > 5), "nonstop talk is covered too");
  assert.strictEqual(on.rec.finalBusy, 0);
  assert.strictEqual(on.rec.quickBusy, null);
  fs.rmSync(dir, { recursive: true, force: true });
  console.log("test_quick: ok");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
