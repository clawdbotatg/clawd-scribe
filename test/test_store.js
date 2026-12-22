// Meeting storage after a crash (node test/test_store.js).
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

process.env.SCRIBE_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "scribe-store-"));
const store = require("../server/store");
const { wavHeader } = require("../server/transcribe");

// killed mid-recording: still "recording", WAV header still at zero
const cut = store.createMeeting("cut off");
store.appendTranscript(cut.id, { t: 0, end: 2, who: "me", text: "hi" });
const wav = path.join(store.meetingDir(cut.id), "audio.wav");
fs.writeFileSync(wav, Buffer.concat([wavHeader(0, 16000, 2), Buffer.alloc(64000 * 5)]));
// same, from when audio wasn't kept: the transcript says how long it ran
const mute = store.createMeeting("no audio");
store.appendTranscript(mute.id, { t: 60, end: 72, who: "them", text: "bye" });
const fine = store.createMeeting("finished");
store.saveMeta({ ...fine, status: "done", durationSec: 9 });

assert.deepStrictEqual(store.closeInterrupted().sort(), [cut.id, mute.id].sort());
let m = store.getMeta(cut.id);
assert.deepStrictEqual([m.status, m.durationSec], ["done", 5]);
assert.strictEqual(Date.parse(m.endedAt) - Date.parse(m.startedAt), 5000);
const head = fs.readFileSync(wav);
assert.deepStrictEqual([head.readUInt32LE(4), head.readUInt32LE(40)], [36 + 320000, 320000]);
assert.strictEqual(store.getMeta(mute.id).durationSec, 72);
assert.strictEqual(store.getMeta(fine.id).durationSec, 9);
assert.deepStrictEqual(store.closeInterrupted(), []);
console.log("ok: recordings cut off by a crash are closed, finished ones untouched");

const log = console.error;
console.error = () => {};
fs.writeFileSync(path.join(store.meetingDir(mute.id), "meta.json"), '{"id":');
assert.strictEqual(store.listMeetings().length, 2);
console.error = log;
console.log("ok: one unreadable meeting doesn't hide the others");

fs.rmSync(process.env.SCRIBE_DATA, { recursive: true, force: true });
