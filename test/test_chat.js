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
  block("Dana Reyes\n9:05 AM\nhttps://notes.example.org/x"),
  msg("1796313941364607", "https://notes.example.org/x"),
  block("Sam Okoye\n9:17 AM\nSounds good to me\nThe name is Acme, one word"),
  msg("1796314649295759", "Sounds good to me"),
  msg("1796314676634143", "The name is Acme, one word"),
  msg("1796314649295759", "Sounds good to me"), // pinned copy
];

let got = parseItems(page);
assert.deepStrictEqual(got.map((m) => [m.sender, m.time, m.text]), [
  ["Dana Reyes", "9:05 AM", "https://notes.example.org/x"],
  ["Sam Okoye", "9:17 AM", "Sounds good to me"],
  ["Sam Okoye", "9:17 AM", "The name is Acme, one word"],
]);
assert.strictEqual(got[0].at, "2026-12-03T16:05:41.364Z");
console.log("ok: sender blocks name the messages under them; duplicates drop; send time comes from the id");

assert.strictEqual(sentAt("spaces/x/messages/nope"), null);
// no sender blocks matched (Meet changed its markup): messages still land
got = parseItems([msg("1796313941364607", "hi")]);
assert.deepStrictEqual([got.length, got[0].sender, got[0].text], [1, "", "hi"]);
console.log("ok: messages survive without sender blocks");

// your own messages: a block with the time and no name, and a pin button
// inside the message that repeats its id
got = parseItems([
  block("Dana Reyes\n9:05 AM\nhello"),
  msg("1796313941364607", "hello"),
  block("9:06 AM\nhi all\nkeep\nPin message"),
  msg("1796314000000000", "hi all\nkeep\nPin message"),
  msg("1796314000000000", "keep"),
  msg("1796314010000000", "two\nlines"),
]);
assert.deepStrictEqual(got.map((m) => [m.sender, m.text]), [
  ["Dana Reyes", "hello"],
  ["Me", "hi all"],
  ["Me", "two\nlines"],
]);
console.log("ok: your own messages are from Me, without the pin button's label");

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
  { tab_id: 4, url: "https://meet.google.com/xyz-abcd-efg?authuser=0", title: "Meet - Team sync 🔊" },
];
assert.strictEqual(pickTab(tabs, "Team sync").tab_id, 4);
assert.strictEqual(pickTab(tabs.slice(0, 3), "Team sync").tab_id, 3);
assert.strictEqual(pickTab(tabs.slice(0, 2), "Team sync"), null);
console.log("ok: picks the call tab, by title when there are several");

// Jitsi: what one select returns from a real room (2026-12-03), plus a remote group
const { parseJitsi, sourceOf } = require("../server/chat");
const j = (id, cls, text) => ({ attrs: { id, class: cls }, text });
const jitsi = [
  j(null, "css-1 chat-message-group local", "me says:\ntest \n\n13:47"),
  j("KsGn_1", "css-2 local", "me says:\ntest \n\n13:47"),
  j(null, "display-name css-3", "Pat"),
  j(null, "usermessage css-4", "me says:\ntest \n\n13:47"),
  j(null, "sr-only", "me says:"),
  j(null, "timestamp css-5", "13:47"),
  j(null, "css-1 chat-message-group remote", ""),
  j("m2", "css-2 remote", ""),
  j(null, "display-name css-3", "Ann Lee"),
  j(null, "usermessage css-4", "Ann Lee says:\nhello https://x.example/a \n\n13:48"),
  j(null, "sr-only", "Ann Lee says:"),
  j(null, "timestamp css-5", "13:48"),
  j("m3", "css-2 remote", ""), // same group: no display name of its own
  j(null, "usermessage css-4", "Ann Lee says:\nsecond one"),
  j(null, "sr-only", "Ann Lee says:"),
  j(null, "css-1 chat-message-group remote", ""),
  j("m4", "css-2 remote", ""), // name element missing: the prefix names the sender
  j(null, "usermessage css-4", "Bo says:\nhi"),
  j(null, "sr-only", "Bo says:"),
];
const jm = parseJitsi(jitsi, new Date(2026, 11, 3, 14, 0));
assert.deepStrictEqual(jm.map((m) => [m.id, m.sender, m.time, m.text]), [
  ["KsGn_1", "Pat", "13:47", "test"],
  ["m2", "Ann Lee", "13:48", "hello https://x.example/a"],
  ["m3", "Ann Lee", "", "second one"],
  ["m4", "Bo", "", "hi"],
]);
assert.strictEqual(new Date(jm[0].at).getHours(), 13);
// not every message has a time: merge keeps page order
const jh = [];
mergeChat(jh, jm);
assert.deepStrictEqual(jh.map((m) => m.id), ["KsGn_1", "m2", "m3", "m4"]);
assert.strictEqual(sourceOf({ url: "https://meet.example.org/some-room", title: "Some Room | Jitsi Meet" }), "jitsi");
assert.strictEqual(sourceOf({ url: "https://meet.jit.si/room", title: "x" }), "jitsi");
assert.strictEqual(sourceOf({ url: "https://meet.jit.si/", title: "Jitsi Meet" }), null);
assert.strictEqual(sourceOf({ url: "https://calls.example.org/room", title: "Room" }), null);
assert.strictEqual(sourceOf({ url: "https://calls.example.org/room", title: "Room" }, ["calls.example.org"]), "jitsi");
assert.strictEqual(sourceOf({ url: "https://meet.google.com/abc-defg-hij" }), "meet");
console.log("ok: Jitsi messages parse (sender, time, text) and Jitsi tabs are recognized");

// --- Zoom web client ---
const { parseZoom } = require("../server/chat");
const z = (cls, text, id = null, aria = null) => ({ attrs: { id, class: cls, "aria-label": aria }, text });
const ROW = "new-chat-message__container";
const TXT = "new-chat-message__text-box new-chat-message__text-content";
const zoom = [
  z(ROW, "Message sent before you joined the meeting", "chat-message-content-0", "undefined to null, undefined, Message sent before you joined the meeting"),
  z(TXT, "Message sent before you joined the meeting", "14-AAAA"),
  z("chat-item__sender x", "Ann Lee"),
  z("new-chat-item__chat-info-time-stamp", "9:05 AM"),
  z(ROW, "first", "chat-message-content-1", "Ann Lee to Everyone, 9:05 AM, first"),
  z(TXT, "first", "9-{BBBB}"),
  z(ROW, "follow-up, no header", "chat-message-content-2", "Ann Lee to Everyone, 9:05 AM, follow-up, no header"),
  z(TXT, "follow-up, no header", "9-{CCCC}"),
  z("chat-item__sender x", "Bo"),
  z("chat-item__receiver x", "Everyone"),
  z("new-chat-item__chat-info-time-stamp", "9:06 AM"),
  z(ROW, "hi all", "chat-message-content-3", "Bo to Everyone, 9:06 AM, hi all"),
  z(TXT, "hi all", "8-DDDD"),
  z("chat-item__sender x", "You"),
  z("chat-item__receiver x", "Bo"),
  z("new-chat-item__chat-info-time-stamp", "9:07 AM"),
  z(ROW, "just you", "chat-message-content-4", "You to Bo, 9:07 AM, just you"),
  z(TXT, "just you", "8-EEEE"),
  z(TXT, "just you", "8-EEEE"), // seen twice: kept once
];
const zm = parseZoom(zoom, new Date(2026, 11, 9, 10, 0));
assert.deepStrictEqual(zm.map((m) => [m.id, m.sender, m.time, m.text]), [
  ["9-{BBBB}", "Ann Lee", "9:05 AM", "first"],
  ["9-{CCCC}", "Ann Lee", "9:05 AM", "follow-up, no header"],
  ["8-DDDD", "Bo", "9:06 AM", "hi all"],
  ["8-EEEE", "Me → Bo", "9:07 AM", "just you"],
]);
assert.strictEqual(new Date(zm[2].at).getMinutes(), 6);
// same-minute messages keep page order through the merge's sort
const zh = [];
mergeChat(zh, zm);
assert.deepStrictEqual(zh.map((m) => m.id), ["9-{BBBB}", "9-{CCCC}", "8-DDDD", "8-EEEE"]);
assert.strictEqual(sourceOf({ url: "https://app.zoom.us/wc/123/join?x=1", title: "Zoom" }), "zoom");
assert.strictEqual(sourceOf({ url: "https://acme.zoom.us/wc/join/123" }), "zoom");
assert.strictEqual(sourceOf({ url: "https://acme.zoom.us/j/123" }), null); // the "open the app" page
console.log("ok: Zoom web chat parses (sender, direct messages, notices skipped) and Zoom tabs are recognized");

assert.strictEqual(chatText(have.slice(0, 1)), "[9:05 AM] Dana Reyes: https://notes.example.org/x");

(async () => {
  const meeting = store.createMeeting("Team sync");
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

  assert.strictEqual(store.searchMeetings("acme")[0].matchIn, "chat");
  console.log("ok: search finds chat");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
