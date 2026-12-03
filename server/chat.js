// Meeting chat: read the Google Meet chat out of the user's REAL Chrome tab
// through the clawd-browser bridge (same bridge the calendar uses) while a
// recording runs, and keep it as chat.json in the meeting folder.
//
// Read-only, like the calendar reads: the extension's `select` only, so the
// call tab is never clicked, typed into, focused or debugger-attached. That
// also means Meet must have rendered the messages itself — it does once the
// chat panel has been opened in the call.
//
// Meet deletes the chat when the call ends ("Continuous chat is turned off"),
// so this polls during the recording and only ever ADDS: a message seen once
// stays in chat.json even if the page later drops it.
const { EventEmitter } = require("events");
const { makeClient } = require("./calendar-bridge");

const MEET_CALL = /^https:\/\/meet\.google\.com\/[a-z]{3,4}-[a-z]{4}-[a-z]{3,4}/;
// One select, document order: each sender block (text = "name\ntime\n…")
// followed by the messages inside it. The block is found structurally — the
// chat's live region and the message ids are accessibility/data hooks, not
// Meet's obfuscated class names, which change.
const SELECTOR = "[aria-live] > *:has([data-message-id]), [data-message-id]";
const TIME_RE = /^\d{1,2}:\d{2}(\s?[AP]M)?$/i;

// Meet message ids end in the send time as epoch microseconds
// ("spaces/…/messages/1796314940301247").
function sentAt(id) {
  const m = /(\d{13,19})$/.exec(String(id || ""));
  if (!m) return null;
  let n = Number(m[1]);
  while (n > 1e14) n /= 1000; // µs / ns → ms
  const d = new Date(n);
  const y = d.getFullYear();
  return y > 2015 && y < 2100 ? d.toISOString() : null;
}

// select items → [{ id, sender, time, at, text }]
function parseItems(items) {
  const out = [];
  const seen = new Set();
  let sender = "";
  let time = "";
  for (const it of items || []) {
    const id = it.attrs && it.attrs["data-message-id"];
    const text = String(it.text || "").replace(/ /g, " ").trim();
    if (!id) {
      // a sender block: first line is the name, the next one the clock time
      const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
      if (lines.length >= 2 && TIME_RE.test(lines[1])) {
        sender = lines[0];
        time = lines[1];
      } else if (lines.length && TIME_RE.test(lines[0])) {
        sender = "";
        time = lines[0];
      }
      continue;
    }
    if (seen.has(id) || !text) continue; // a pinned message shows twice
    seen.add(id);
    out.push({ id, sender, time, at: sentAt(id), text });
  }
  return out;
}

// Add what's new; never drop. A message whose text changed (an edit) or that
// was first seen without its sender is updated in place. → true if changed.
function mergeChat(existing, incoming) {
  const byId = new Map(existing.map((m) => [m.id, m]));
  let changed = false;
  for (const m of incoming) {
    const old = byId.get(m.id);
    if (!old) {
      existing.push(m);
      byId.set(m.id, m);
      changed = true;
    } else if (old.text !== m.text || (!old.sender && m.sender)) {
      old.text = m.text;
      if (m.sender) old.sender = m.sender;
      if (m.time) old.time = m.time;
      changed = true;
    }
  }
  if (changed) existing.sort((a, b) => String(a.at || "").localeCompare(String(b.at || "")));
  return changed;
}

function tabList(result) {
  return Array.isArray(result) ? result : (result && result.tabs) || [];
}

// The call tab. With several Meet tabs open, the one whose title carries the
// meeting's title wins, then the focused one.
function pickTab(tabs, title) {
  const calls = tabs.filter((t) => MEET_CALL.test(String(t.url || "")));
  if (calls.length < 2) return calls[0] || null;
  const want = String(title || "").trim().toLowerCase();
  return (
    (want && calls.find((t) => String(t.title || "").toLowerCase().includes(want))) ||
    calls.find((t) => t.active) ||
    calls[0]
  );
}

async function readChat(cmd, tabId) {
  const r = await cmd("select", { tab_id: tabId, selector: SELECTOR, attrs: ["data-message-id"], max: 5000 }, 6000);
  return parseItems((r && r.items) || []);
}

class ChatWatcher extends EventEmitter {
  constructor(meeting, config, store, opts = {}) {
    super();
    this.meeting = meeting;
    this.store = store;
    const bridge = (config.calendar && config.calendar.bridge) || {};
    this.cmd = opts.cmd || makeClient(bridge);
    this.pollMs = Math.max(2, (config.chat && config.chat.pollSec) || 5) * 1000;
    this.messages = store.getChat(meeting.id);
    this.tabId = null;
    this.timer = null;
    this.busy = null;
    this.lastError = null;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.poll(), this.pollMs);
    this.poll();
  }

  // one read; overlapping calls share it
  poll() {
    if (!this.busy) {
      this.busy = this.pollOnce()
        .catch((e) => {
          // a napping extension or a closed tab is routine — say it once
          this.tabId = null;
          if (e.message !== this.lastError) {
            this.lastError = e.message;
            this.emit("log", `not reading: ${e.message}`);
          }
        })
        .finally(() => {
          this.busy = null;
        });
    }
    return this.busy;
  }

  async pollOnce() {
    if (this.tabId == null) {
      let title = this.meeting.title;
      try {
        title = this.store.getMeta(this.meeting.id).title; // the calendar may have titled it since
      } catch {}
      const tab = pickTab(tabList(await this.cmd("tabs", {}, 3000)), title);
      if (!tab) return; // no Meet call open — nothing to read, not an error
      this.tabId = tab.tab_id;
    }
    const got = await readChat(this.cmd, this.tabId);
    if (this.lastError) {
      this.lastError = null;
      this.emit("log", "reading again");
    }
    if (!got.length) return;
    const before = this.messages.length;
    if (!mergeChat(this.messages, got)) return;
    this.store.saveChat(this.meeting.id, this.messages);
    if (!before) this.emit("log", `found the Meet chat (${this.messages.length} messages)`);
    this.emit("chat", this.messages);
  }

  // last look before the call tab goes away
  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.poll();
  }
}

// Chat as prompt/plain text: "[9:05 AM] Name: text".
function chatText(messages) {
  return (messages || [])
    .map((m) => `[${m.time || "?"}] ${m.sender || "Someone"}: ${m.text}`)
    .join("\n");
}

module.exports = { ChatWatcher, parseItems, mergeChat, pickTab, sentAt, chatText, SELECTOR, MEET_CALL };

// CLI: node server/chat.js <meetingId> — capture into an existing meeting
// from outside the daemon (e.g. a daemon started before this feature existed
// is mid-recording). Stops when the meeting stops recording.
if (require.main === module) {
  const store = require("./store");
  const config = require("./config").load();
  const id = process.argv[2];
  if (!id) {
    console.error("usage: node server/chat.js <meetingId>");
    process.exit(2);
  }
  const w = new ChatWatcher(store.getMeta(id), config, store);
  w.on("log", (m) => console.error("[chat]", m));
  w.on("chat", (list) => console.error("[chat]", list.length, "messages"));
  w.start();
  const done = setInterval(async () => {
    let status = "gone";
    try {
      status = store.getMeta(id).status;
    } catch {}
    if (status === "recording") return;
    clearInterval(done);
    await w.stop();
    process.exit(0);
  }, 3000);
}
