// Meet chat capture (node test/test_chat.js).
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

process.env.SCRIBE_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "scribe-chat-"));
const store = require("../server/store");
const { ChatWatcher, parseItems, mergeChat, pickTab, sentAt, chatText } = require("../server/chat");

const msg = (n, text) => ({ attrs: { "data-message-id": `spaces/abc/messages/${n}` }, text });
const block = (text) => ({ attrs: { "data-message-id": null }, text });
// what one `select` returns from a real call (2026-12-03): sender block, then its messages
const page = [
  block("Hester Bruikman\n9:05 AM\nhttps://notes.example.org/x"),
  msg("1796313941364607", "https://notes.example.org/x"),
  block("Julian Ma\n9:17 AM\nYep sounds great thanks Jason\nIt's Ethlabs not EthLabs btw :P"),
  msg("1796314649295759", "Yep sounds great thanks Jason"),
  msg("1796314676634143", "It's Ethlabs not EthLabs btw :P"),
  msg("1796314649295759", "Yep sounds great thanks Jason"), // pinned copy
];

let got = parseItems(page);
assert.deepStrictEqual(got.map((m) => [m.sender, m.time, m.text]), [
  ["Hester Bruikman", "9:05 AM", "https://notes.example.org/x"],
  ["Julian Ma", "9:17 AM", "Yep sounds great thanks Jason"],
  ["Julian Ma", "9:17 AM", "It's Ethlabs not EthLabs btw :P"],
]);
assert.strictEqual(got[0].at, "2026-12-03T16:05:41.364Z");
console.log("ok: sender blocks name the messages under them; duplicates drop; send time comes from the id");

assert.strictEqual(sentAt("spaces/x/messages/nope"), null);
// no sender blocks matched (Meet changed its markup): messages still land
got = parseItems([msg("1796313941364607", "hi")]);
assert.deepStrictEqual([got.length, got[0].sender, got[0].text], [1, "", "hi"]);
console.log("ok: messages survive without sender blocks");

// merge only adds: a message the page dropped stays; an edit updates in place
const have = parseItems(page);
assert.strictEqual(mergeChat(have, parseItems(page)), false);
assert.strictEqual(mergeChat(have, parseItems([block("Ann\n9:30 AM\nlate"), msg("1796315000000000", "late")])), true);
assert.strictEqual(have.length, 4);
assert.strictEqual(mergeChat(have, parseItems([block("Ann\n9:30 AM\nlater"), msg("1796315000000000", "later")])), true);
assert.deepStrictEqual([have.length, have[3].text], [4, "later"]);
console.log("ok: merge adds and edits, never drops");

const tabs = [
  { tab_id: 1, url: "https://mail.google.com/" },
  { tab_id: 2, url: "https://meet.google.com/landing" },
  { tab_id: 3, url: "https://meet.google.com/abc-defg-hij", title: "Meet - Other" },
  { tab_id: 4, url: "https://meet.google.com/njs-rcqq-nor?authuser=0", title: "Meet - PQ sync 🔊" },
];
assert.strictEqual(pickTab(tabs, "PQ sync").tab_id, 4);
assert.strictEqual(pickTab(tabs.slice(0, 3), "PQ sync").tab_id, 3);
assert.strictEqual(pickTab(tabs.slice(0, 2), "PQ sync"), null);
console.log("ok: picks the call tab, by title when there are several");

assert.strictEqual(chatText(have.slice(0, 1)), "[9:05 AM] Hester Bruikman: https://notes.example.org/x");

(async () => {
  const meeting = store.createMeeting("PQ sync");
  let items = page;
  let fail = false;
  const calls = [];
  const cmd = async (name, args) => {
    calls.push(name);
    if (fail) throw new Error("browser: extension not connected");
    if (name === "tabs") return { tabs };
    assert.strictEqual(name, "select"); // read-only: nothing else ever reaches the call tab
    assert.strictEqual(args.tab_id, 4);
    return { items };
  };
  const w = new ChatWatcher(meeting, { chat: { pollSec: 5 } }, store, { cmd });
  const seen = [];
  w.on("chat", (list) => seen.push(list.length));
  await w.poll();
  assert.deepStrictEqual(seen, [3]);
  assert.strictEqual(store.getMeeting(meeting.id).chat.length, 3);
  await w.poll(); // nothing new: no write, no event
  assert.deepStrictEqual(seen, [3]);

  fail = true; // the extension naps: keep what we have, look the tab up again after
  await w.poll();
  fail = false;
  items = []; // the panel got torn down / the call ended: nothing is lost
  await w.poll();
  assert.strictEqual(store.getChat(meeting.id).length, 3);
  items = [...page, block("Ann\n9:30 AM\nbye"), msg("1796315000000000", "bye")];
  await w.stop();
  assert.deepStrictEqual(seen, [3, 4]);
  assert.strictEqual(store.getChat(meeting.id)[3].sender, "Ann");
  console.log("ok: watcher saves new messages, survives a napping bridge, reads once more at stop");

  assert.strictEqual(store.searchMeetings("ethlabs")[0].matchIn, "chat");
  console.log("ok: search finds chat");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
