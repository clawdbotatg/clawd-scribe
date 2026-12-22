// Meetings sent over by the iPhone app (node test/test_import.js).
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Readable } = require("stream");

process.env.SCRIBE_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "scribe-imp-"));
const store = require("../server/store");
const imp = require("../server/import");

const PHONE_ID = "2026-12-17T11-26-13-w9w";
const body = {
  meta: { id: PHONE_ID, title: "Pocket test", startedAt: "2026-12-17T18:26:13Z", durationSec: 57.36, attendees: ["Tom"], invite: "agenda" },
  transcript: [
    { id: "x", t: 0, end: 4.2, text: " This is a test. " },
    { id: "y", t: 5, end: 9, text: "" },
    { id: "z", t: 9, end: 12, text: "Second line." },
  ],
  notes: "my notes",
  summary: "## Summary\nA test.",
};

let r = imp.importText(store, PHONE_ID, body);
assert.strictEqual(r.id, "2026-12-17t11-26-13-w9w");
assert.strictEqual(r.hasAudio, false);
let m = store.getMeeting(r.id);
assert.strictEqual(m.meta.status, "done");
assert.strictEqual(m.meta.source, "iphone");
assert.strictEqual(m.meta.durationSec, 57);
assert.strictEqual(m.meta.endedAt, "2026-12-17T18:27:10.360Z");
assert.deepStrictEqual(m.meta.calendar.attendees, [{ name: "Tom" }]);
assert.deepStrictEqual(m.transcript, [
  { t: 0, end: 4.2, who: "them", text: "This is a test." },
  { t: 9, end: 12, who: "them", text: "Second line." },
]);
assert.strictEqual(m.notes, "my notes");
assert.ok(m.summary.includes("A test."));
assert.ok(store.listMeetings().some((x) => x.id === r.id));
console.log("ok: a phone meeting lands in the Mac's shape");

// the Mac names speakers; the phone resends with new notes: labels survive
const meta = store.getMeta(r.id);
meta.speakers = { 1: "Tom" };
meta.diarizedAt = "2026-12-17T19:00:00.000Z";
store.saveMeta(meta);
const labeled = store.getTranscript(r.id).map((s) => ({ ...s, speaker: 1 }));
fs.writeFileSync(path.join(store.meetingDir(r.id), "transcript.json"), JSON.stringify(labeled));
r = imp.importText(store, PHONE_ID, { ...body, notes: "new notes" });
assert.strictEqual(r.changed, false);
m = store.getMeeting(r.id);
assert.strictEqual(m.notes, "new notes");
assert.strictEqual(m.transcript[0].speaker, 1);
assert.deepStrictEqual(m.meta.speakers, { 1: "Tom" });
console.log("ok: a resend keeps the Mac's speaker labels");

// edits made on the Mac survive a resend; an edit on the phone still arrives
const mine = store.getMeta(r.id);
mine.title = "Named on the Mac";
store.saveMeta(mine);
store.writeText(r.id, "summary.md", "better summary");
store.deleteSegment(r.id, { t: 9, who: "them", speaker: 1, text: "Second line." });
r = imp.importText(store, PHONE_ID, { ...body, notes: "newer notes" });
m = store.getMeeting(r.id);
assert.deepStrictEqual([m.meta.title, m.notes, m.summary, m.transcript.length], ["Named on the Mac", "newer notes", "better summary", 1]);
assert.deepStrictEqual(m.meta.speakers, { 1: "Tom" });
r = imp.importText(store, PHONE_ID, { ...body, notes: "newer notes", meta: { ...body.meta, title: "Named on the phone" } });
assert.strictEqual(store.getMeta(r.id).title, "Named on the phone");
console.log("ok: a resend keeps what was edited on the Mac");

// a changed transcript replaces the old one and drops the stale labels
r = imp.importText(store, PHONE_ID, { ...body, transcript: [...body.transcript, { t: 13, end: 15, text: "More." }] });
assert.strictEqual(r.changed, true);
m = store.getMeeting(r.id);
assert.strictEqual(m.transcript.length, 3);
assert.strictEqual(m.meta.speakers, undefined);
console.log("ok: a changed transcript replaces the old one");

// never over a Mac recording, never outside the meetings folder
const mac = store.createMeeting("mac call");
assert.throws(() => imp.importText(store, mac.id, body), /Mac recording/);
assert.throws(() => imp.importText(store, "../../etc/passwd", body), /bad meeting id/);
assert.throws(() => imp.importText(store, PHONE_ID, { ...body, meta: { ...body.meta, startedAt: "nope" } }), /bad startedAt/);
console.log("ok: refuses Mac ids, path-like ids and bad dates");

(async () => {
  // audio: saved as audio.m4a, converted to audio.wav (fake converter here)
  const fakeBin = path.join(process.env.SCRIBE_DATA, "fakeconvert");
  fs.writeFileSync(fakeBin, '#!/bin/sh\nfor a; do last="$a"; done\necho RIFF > "$last"\n', { mode: 0o755 });
  const m4a = path.join(store.meetingDir(r.id), "audio.m4a");
  await imp.toWav(__filename, path.join(store.meetingDir(r.id), "audio.wav"), fakeBin);
  assert.ok(fs.existsSync(path.join(store.meetingDir(r.id), "audio.wav")));
  await assert.rejects(imp.toWav(__filename, path.join(store.meetingDir(r.id), "x.wav"), "/usr/bin/false"), /could not convert/);
  assert.ok(!fs.existsSync(path.join(store.meetingDir(r.id), "x.wav.part")));
  console.log("ok: converts, and a failed convert leaves nothing behind");

  await assert.rejects(imp.importAudio(store, PHONE_ID, Readable.from([])), /empty audio/);
  assert.ok(!fs.existsSync(m4a + ".part"));
  assert.throws(() => imp.importAudio(store, "2026-01-01t00-00-00-none", Readable.from([Buffer.from("x")])), /text first/);
  await assert.rejects(imp.importAudio(store, PHONE_ID, Readable.from([Buffer.alloc(50)]), 10), /too large/);
  console.log("ok: refuses empty, oversized and orphan audio");

  if (fs.existsSync("/usr/bin/afconvert") && process.env.SCRIBE_TEST_M4A) {
    const out = await imp.importAudio(store, PHONE_ID, fs.createReadStream(process.env.SCRIBE_TEST_M4A));
    const wav = fs.readFileSync(path.join(store.meetingDir(out.id), "audio.wav"));
    assert.strictEqual(wav.readUInt16LE(22), 2);
    assert.strictEqual(wav.readUInt32LE(24), 16000);
    console.log("ok: a real m4a becomes 16 kHz stereo wav");
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
