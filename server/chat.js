// Meeting chat: read the call's chat (Google Meet, Jitsi or Zoom) out of the user's REAL Chrome tab
// through the clawd-browser bridge (same bridge the calendar uses) while a
// recording runs, and keep it as chat.json in the meeting folder.
//
// Read-only, like the calendar reads: the extension's `select` only, so the
// call tab is never clicked, typed into, focused or debugger-attached. That
// also means Meet must have rendered the messages itself — it does once the
// chat panel has been opened in the call.
//
// Jitsi (meet.jit.si or self-hosted) is read the same way from its chat
// panel; see parseJitsi. Zoom's web client (a call joined in the browser,
// not the Zoom app) too; see parseZoom.
//
// Meet deletes the chat when the call ends ("Continuous chat is turned off"),
// and a Jitsi room's chat goes with the tab, so this polls during the recording and only ever ADDS: a message seen once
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
  const seen = new Map();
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
        sender = "Me"; // Meet puts no name over your own messages, only the time
        time = lines[0];
      }
      continue;
    }
    if (!text) continue;
    if (seen.has(id)) {
      // Seen twice: a pinned copy, or the pin button inside your own message,
      // which carries the same id. The button's label ("keep", then its
      // tooltip) trails the message's own text — cut it off.
      const cut = text.includes("\n") ? -1 : seen.get(id).text.lastIndexOf("\n" + text);
      if (cut > 0) seen.get(id).text = seen.get(id).text.slice(0, cut).trim();
      continue;
    }
    const m = { id, sender, time, at: sentAt(id), text };
    seen.set(id, m);
    out.push(m);
  }
  return out;
}

// --- Jitsi ---
// A Jitsi call is any host (people self-host it), so the tab is known by its
// title ("Room | Jitsi Meet"), a jitsi-looking host, or config chat.jitsiHosts.
const JITSI_HOST = /(^|\.)meet\.jit\.si$|jitsi/i;
const JITSI_TITLE = /\|\s*Jitsi Meet\s*$/i;
// One select, document order, per message group: the group, then for each
// message its wrapper (the id), the sender's display name (first message of
// a group only), the text, its screen-reader prefix ("Ann says:") and the
// clock time. These are Jitsi's own stable class names / ids, not the
// generated css-* ones.
const C = "#chatconversation";
const JITSI_SELECTOR = [
  `${C} .chat-message-group`,
  `${C} .chat-message-group > [id]`,
  `${C} .display-name`,
  `${C} .usermessage`,
  `${C} .usermessage .sr-only`,
  `${C} .timestamp`,
].join(", ");

// "13:47" / "1:47 PM" → ISO time on `now`'s date (Jitsi shows no date)
function clockToIso(clock, now = new Date()) {
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?\s*([AP]M)?$/i.exec(String(clock || "").trim());
  if (!m) return null;
  let h = Number(m[1]);
  if (m[3]) h = (h % 12) + (/p/i.test(m[3]) ? 12 : 0);
  const d = new Date(now);
  d.setHours(h, Number(m[2]), 0, 0);
  return d.toISOString();
}

function parseJitsi(items, now = new Date()) {
  const out = [];
  const seen = new Set();
  let sender = "";
  let cur = null;
  for (const it of items || []) {
    const a = it.attrs || {};
    const cls = ` ${a.class || ""} `;
    const text = String(it.text || "").replace(/\u202f/g, " ");
    if (cls.includes(" chat-message-group ")) {
      sender = ""; // a new group is a new sender
      cur = null;
    } else if (cls.includes(" display-name ")) {
      sender = text.trim();
      if (cur && sender) cur.sender = sender;
    } else if (cls.includes(" sr-only ")) {
      if (!cur) continue;
      const prefix = text.trim();
      if (prefix && cur.text.startsWith(prefix)) cur.text = cur.text.slice(prefix.length).trim();
      if (!cur.sender) {
        const who = prefix.replace(/:$/, "").replace(/\s+says$/i, "").trim();
        cur.sender = /^me$/i.test(who) ? "Me" : who;
      }
    } else if (cls.includes(" usermessage ")) {
      if (cur) cur.text = text.trim();
    } else if (cls.includes(" timestamp ")) {
      if (cur && !cur.time) {
        cur.time = text.trim();
        cur.at = clockToIso(cur.time, now);
        // the time sits inside the message element: take it off the text
        if (cur.time && cur.text.endsWith(cur.time)) cur.text = cur.text.slice(0, -cur.time.length).trim();
      }
    } else if (a.id && !seen.has(a.id)) {
      seen.add(a.id);
      cur = { id: a.id, sender, time: "", at: null, text: "" };
      out.push(cur);
    }
  }
  return out.filter((m) => m.text);
}

// --- Zoom (web client) ---
// Only a call joined in the browser (…zoom.us/wc/…): the Zoom app has no tab
// to read. The whole call sits in an iframe, so the select asks for frames.
const ZOOM_CALL = /^https:\/\/([a-z0-9-]+\.)*zoom(gov)?\.(us|com)\/wc\//;
// One select, document order, per message: the sender's name, who it was
// sent to, the clock time (those three only where Zoom shows a header — a
// follow-up message from the same person has none), the message row (its
// aria-label tells a Zoom notice from a person's message) and the text,
// whose id is the message's own.
const Z = ".chat-container__chat-list";
const ZOOM_SELECTOR = [
  `${Z} .chat-item__sender`,
  `${Z} .chat-item__receiver`,
  `${Z} .new-chat-item__chat-info-time-stamp`,
  `${Z} .new-chat-message__container`,
  `${Z} .new-chat-message__text-content`,
].join(", ");

function parseZoom(items, now = new Date()) {
  const out = [];
  const seen = new Set();
  let sender = "";
  let to = "";
  let time = "";
  let notice = false;
  for (const it of items || []) {
    const a = it.attrs || {};
    const cls = ` ${a.class || ""} `;
    const text = String(it.text || "").replace(/\u202f/g, " ").trim();
    if (cls.includes(" chat-item__sender ")) {
      sender = /^you$/i.test(text) ? "Me" : text;
      to = "";
    } else if (cls.includes(" chat-item__receiver ")) {
      to = /^everyone/i.test(text) ? "" : /^you$/i.test(text) ? "Me" : text; // a direct message names who
    } else if (cls.includes(" new-chat-item__chat-info-time-stamp ")) {
      time = text;
    } else if (cls.includes(" new-chat-message__container ")) {
      // Zoom's own notices ("Message sent before you joined…") have no sender
      notice = /^undefined to /.test(a["aria-label"] || "");
    } else if (cls.includes(" new-chat-message__text-content ")) {
      if (notice || !a.id || !text || seen.has(a.id)) continue;
      seen.add(a.id);
      out.push({ id: a.id, sender: to ? `${sender} → ${to}` : sender, time, at: clockToIso(time, now), text });
    }
  }
  return out;
}

const SOURCES = {
  meet: { name: "Meet", selector: SELECTOR, attrs: ["data-message-id"], parse: parseItems },
  jitsi: { name: "Jitsi", selector: JITSI_SELECTOR, attrs: ["id", "class"], parse: parseJitsi },
  zoom: { name: "Zoom", selector: ZOOM_SELECTOR, attrs: ["id", "class", "aria-label"], parse: parseZoom, frames: true },
};

// which kind of call a tab is: "meet" | "jitsi" | "zoom" | null
function sourceOf(tab, jitsiHosts = []) {
  const url = String(tab.url || "");
  if (MEET_CALL.test(url)) return "meet";
  if (ZOOM_CALL.test(url)) return "zoom";
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol) || u.pathname.length < 2) return null; // a room, not the landing page
  if (JITSI_TITLE.test(String(tab.title || "")) || JITSI_HOST.test(u.hostname) || jitsiHosts.includes(u.hostname)) return "jitsi";
  return null;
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
  // send order when every message carries its send time; page order otherwise
  if (changed && existing.every((m) => m.at)) existing.sort((a, b) => String(a.at || "").localeCompare(String(b.at || "")));
  return changed;
}

function tabList(result) {
  return Array.isArray(result) ? result : (result && result.tabs) || [];
}

// The call tab. With several call tabs open, the one whose title carries the
// meeting's title wins, then the focused one.
function pickTab(tabs, title, jitsiHosts = []) {
  const calls = tabs.filter((t) => sourceOf(t, jitsiHosts));
  if (calls.length < 2) return calls[0] || null;
  const want = String(title || "").trim().toLowerCase();
  return (
    (want && calls.find((t) => String(t.title || "").toLowerCase().includes(want))) ||
    calls.find((t) => t.active) ||
    calls[0]
  );
}

async function readChat(cmd, tabId, source = "meet") {
  const src = SOURCES[source];
  const args = { tab_id: tabId, selector: src.selector, attrs: src.attrs, max: 5000 };
  if (src.frames) args.frames = true; // needs clawd-browser extension ≥ 0.9.3
  const r = await cmd("select", args, 6000);
  return src.parse((r && r.items) || []);
}

class ChatWatcher extends EventEmitter {
  constructor(meeting, config, store, opts = {}) {
    super();
    this.meeting = meeting;
    this.store = store;
    const bridge = (config.calendar && config.calendar.bridge) || {};
    this.cmd = opts.cmd || makeClient(bridge);
    this.jitsiHosts = (config.chat && config.chat.jitsiHosts) || [];
    this.source = "meet";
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
      const tab = pickTab(tabList(await this.cmd("tabs", {}, 3000)), title, this.jitsiHosts);
      if (!tab) return; // no call tab open — nothing to read, not an error
      this.tabId = tab.tab_id;
      this.source = sourceOf(tab, this.jitsiHosts);
    }
    const got = await readChat(this.cmd, this.tabId, this.source);
    if (this.lastError) {
      this.lastError = null;
      this.emit("log", "reading again");
    }
    if (!got.length) return;
    const before = this.messages.length;
    if (!mergeChat(this.messages, got)) return;
    this.store.saveChat(this.meeting.id, this.messages);
    if (!before) this.emit("log", `found the ${SOURCES[this.source].name} chat (${this.messages.length} messages)`);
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

module.exports = { ChatWatcher, parseItems, parseJitsi, parseZoom, sourceOf, clockToIso, readChat, mergeChat, pickTab, sentAt, chatText, SELECTOR, JITSI_SELECTOR, ZOOM_SELECTOR, MEET_CALL };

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
