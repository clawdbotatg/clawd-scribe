// clawd-scribe web UI — vanilla JS, talks to the local daemon over REST + WebSocket.
const $ = (id) => document.getElementById(id);

let state = {
  meetings: [],
  current: null, // full meeting object {meta, transcript, notes, summary, chat}
  recording: false,
  recordingMeetingId: null,
  recStart: null,
  generating: new Set(), // meeting ids whose notes are being written right now
  streamBuf: "",
  search: "",        // current search query ("" = show full list)
  searchResults: [], // results from /api/search when search is active
};

// --- tiny markdown renderer (headers, bullets, bold/italic/code, checkboxes) ---
function esc(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function inline(s) {
  return esc(s)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
    .replace(/\*([^*]+)\*/g, "<i>$1</i>");
}
function renderMd(md) {
  const lines = md.split("\n");
  let html = "";
  let inList = false;
  const closeList = () => { if (inList) { html += "</ul>"; inList = false; } };
  for (const line of lines) {
    const h = line.match(/^(#{1,4})\s+(.*)/);
    const li = line.match(/^\s*[-*]\s+(?:\[([ xX])\]\s+)?(.*)/);
    if (h) {
      closeList();
      const lvl = Math.min(h[1].length + 1, 4);
      html += `<h${lvl}>${inline(h[2])}</h${lvl}>`;
    } else if (li) {
      if (!inList) { html += "<ul>"; inList = true; }
      const box = li[1] !== undefined ? (li[1].trim() ? "☑ " : "☐ ") : "";
      html += `<li>${box}${inline(li[2])}</li>`;
    } else if (line.trim() === "") {
      closeList();
    } else {
      closeList();
      html += `<p>${inline(line)}</p>`;
    }
  }
  closeList();
  return html;
}

function fmtTime(sec) {
  sec = Math.floor(sec); // meetings from the iPhone app carry fractions
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}
function fmtDate(iso) {
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) +
    " · " + d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

// action: optional { label, fn } — a button in the toast (e.g. Undo)
function toast(msg, info, action) {
  const t = $("toast");
  t.textContent = msg;
  t.className = info ? "info" : "";
  if (action) {
    const b = document.createElement("button");
    b.className = "toast-act";
    b.textContent = action.label;
    b.onclick = () => {
      t.classList.add("hidden");
      action.fn();
    };
    t.appendChild(b);
  }
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add("hidden"), action ? 8000 : 5000);
}

// --- API ---
async function api(method, path, body) {
  const res = await fetch("/api/" + path, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

// --- rendering ---
function renderMeetingList() {
  const el = $("meetings");
  el.innerHTML = "";
  const searching = !!state.search;
  const items = searching ? state.searchResults : state.meetings;
  if (searching && !items.length) {
    el.innerHTML = `<div class="no-results">No meetings match “${esc(state.search)}”.</div>`;
    return;
  }
  for (const m of items) {
    const div = document.createElement("div");
    div.className =
      "meeting-item" +
      (state.current && state.current.meta.id === m.id ? " active" : "");
    const hit = searching && m.snippet
      ? `<span class="snip"><span class="where">${esc(m.matchIn)}</span> ${esc(m.snippet)}</span>`
      : "";
    div.innerHTML = `
      <span class="t">${esc(m.title)}</span>
      <span class="d">${fmtDate(m.startedAt)}${m.durationSec ? " · " + fmtTime(m.durationSec) : ""}${m.status === "recording" ? " · ● rec" : ""}</span>
      ${hit}
      <button class="del" title="delete">✕</button>`;
    div.onclick = () => openMeeting(m.id);
    div.querySelector(".del").onclick = async (e) => {
      e.stopPropagation();
      if (!confirm(`Delete "${m.title}"?`)) return;
      await api("DELETE", "meetings/" + m.id);
      notesPending.delete(m.id); // nowhere left to save them
      if (state.current && state.current.meta.id === m.id) showEmpty();
      if (searching) await runSearch(state.search);
      await refreshMeetings();
    };
    el.appendChild(div);
  }
}

// --- search ---
let searchTimer = null;
async function runSearch(q) {
  state.search = q.trim();
  if (!state.search) {
    state.searchResults = [];
    renderMeetingList();
    return;
  }
  try {
    state.searchResults = await api("GET", "search?q=" + encodeURIComponent(state.search));
  } catch (e) {
    state.searchResults = [];
    toast("Search failed: " + e.message);
  }
  renderMeetingList();
}

// stable colors: "me" is always green; remote speakers get a palette color
const SPK_COLORS = ["#2c6cb0", "#c05a1f", "#7c4dab", "#b03a52", "#2e7d44", "#8f7415"];
function speakerKey(s) {
  if (s.who === "me") return "me";
  if (s.speaker != null) return String(s.speaker);
  return s.who ? "them" : null;
}
function speakerColor(key) {
  if (key === "me") return "var(--green)";
  if (key === "them" || key === null) return "var(--dim)";
  return SPK_COLORS[(parseInt(key, 10) - 1) % SPK_COLORS.length];
}
function speakerName(key) {
  const speakers = (state.current && state.current.meta.speakers) || {};
  if (key === "me") return speakers.me || "Me";
  if (key === "them") return "Them";
  return speakers[key] || "Speaker " + key;
}

// keepScroll: stay where the reader is (deleting lines near the top);
// otherwise follow the newest line, as live transcription always has.
function scrolledBack() {
  const el = $("transcript");
  return el.scrollHeight - el.scrollTop - el.clientHeight > 120;
}
function renderTranscript({ keepScroll = false } = {}) {
  const el = $("transcript");
  const top = el.scrollTop;
  el.innerHTML = "";
  for (const s of state.current.transcript) {
    const div = document.createElement("div");
    div.className = "seg";
    div.dataset.t = s.t;
    const key = speakerKey(s);
    const spk = key
      ? `<span class="spk" style="color:${speakerColor(key)}">${esc(speakerName(key))}</span>`
      : "";
    div.innerHTML = `<span class="ts">${fmtTime(s.t)}</span>${spk}${esc(s.text)}`;
    const x = document.createElement("button");
    x.className = "seg-x";
    x.textContent = "✕";
    x.title = "Delete this line";
    x.onclick = () => deleteSegment(s);
    div.appendChild(x);
    el.appendChild(div);
  }
  el.scrollTop = keepScroll ? top : el.scrollHeight;
}

// The ✕ on a transcript line: gone at once, with an Undo in the toast.
// The server finds the line by content (t + who + speaker + text), so lines
// arriving mid-recording can't make it delete the wrong one.
async function deleteSegment(seg) {
  const meetingId = state.current.meta.id;
  const key = { t: seg.t, who: seg.who, speaker: seg.speaker, text: seg.text };
  state.current.transcript = state.current.transcript.filter((s) => s !== seg);
  renderTranscript({ keepScroll: true });
  renderSpeakers();
  try {
    const r = await api("POST", `meetings/${meetingId}/transcript/delete`, key);
    toast("Line deleted", true, {
      label: "Undo",
      fn: async () => {
        try {
          await api("POST", `meetings/${meetingId}/transcript/restore`, r);
          await reloadTranscript(meetingId);
        } catch (e) {
          toast("Undo failed: " + e.message);
        }
      },
    });
  } catch (e) {
    toast("Delete failed: " + e.message);
    await reloadTranscript(meetingId);
  }
}

// re-read the transcript from the daemon (after an edit here or elsewhere)
async function reloadTranscript(meetingId) {
  if (!state.current || state.current.meta.id !== meetingId) return;
  const m = await api("GET", "meetings/" + meetingId);
  if (!state.current || state.current.meta.id !== meetingId) return;
  state.current.transcript = m.transcript;
  renderTranscript({ keepScroll: true });
  renderSpeakers();
}

function renderSpeakers() {
  const el = $("speakers");
  el.innerHTML = "";
  if (!state.current) return;
  // talk time per speaker key, from segment durations
  const time = new Map();
  for (const s of state.current.transcript) {
    const key = speakerKey(s);
    if (!key) continue;
    const dur = (s.end != null ? s.end : s.t + 12) - s.t;
    time.set(key, (time.get(key) || 0) + dur);
  }
  const keys = [...time.keys()].sort((a, b) => {
    if (a === "me") return -1;
    if (b === "me") return 1;
    return a.localeCompare(b, undefined, { numeric: true });
  });
  for (const key of keys) {
    if (key === "them") continue; // unclustered remote audio gets no chip
    const chip = document.createElement("div");
    chip.className = "speaker-chip";
    const face = rosterFace(speakerName(key));
    chip.innerHTML = face
      ? `<img class="face" src="${face}" alt="" />`
      : `<span class="dot" style="background:${speakerColor(key)}"></span>`;
    const input = document.createElement("input");
    input.value = speakerName(key);
    input.title = "Click to rename";
    input.onchange = async () => {
      const speakers = { ...(state.current.meta.speakers || {}) };
      speakers[key] = input.value.trim() || speakerName(key);
      state.current.meta.speakers = speakers;
      await api("PUT", `meetings/${state.current.meta.id}/speakers`, { speakers });
      renderTranscript();
      renderSpeakers(); // a rename can match a rostered face
    };
    chip.appendChild(input);
    const t = document.createElement("span");
    t.className = "time";
    t.textContent = fmtTime(Math.round(time.get(key)));
    chip.appendChild(t);
    el.appendChild(chip);
  }
}

// Threads together: each message that isn't a reply, in order, followed by
// its replies (the daemon's `threaded`, server/chat.js). → [{ m, depth }]
function threadedChat(list) {
  const ids = new Set(list.map((m) => m.id));
  const kids = new Map();
  for (const m of list) {
    if (!m.replyTo || !ids.has(m.replyTo)) continue;
    if (!kids.has(m.replyTo)) kids.set(m.replyTo, []);
    kids.get(m.replyTo).push(m);
  }
  const out = [];
  const done = new Set();
  const put = (m, depth) => {
    if (done.has(m.id)) return;
    done.add(m.id);
    out.push({ m, depth });
    for (const k of kids.get(m.id) || []) put(k, Math.min(depth + 1, 1));
  };
  for (const m of list) if (!m.replyTo || !ids.has(m.replyTo)) put(m, 0);
  for (const m of list) put(m, 0);
  return out;
}

function chatReactions(m) {
  return (m.reactions || []).map((r) => (r.count > 1 ? `${r.emoji}×${r.count}` : r.emoji)).join(" ");
}

function chatLine({ m, depth }) {
  const rx = chatReactions(m);
  const orphan = m.replyTo && !depth ? " (in reply to an earlier message)" : "";
  return `${depth ? "    ↳ " : ""}[${m.time || "?"}] ${m.sender || "Someone"}${orphan}: ${m.text}${m.edited ? " (edited)" : ""}${rx ? `  [${rx}]` : ""}`;
}

// Take a chat list from the daemon (a push or a fetch) into the page. A list
// holding every message we show replaces ours. One that lacks some came from a
// reader that knows less: ours stay as they are and only its new messages are
// added. → true if it was such a poorer list.
function takeChat(incoming) {
  const cur = state.current.chat || [];
  const got = new Set(incoming.map((m) => m.id));
  if (cur.every((m) => got.has(m.id))) {
    state.current.chat = incoming;
    return false;
  }
  const have = new Set(cur.map((m) => m.id));
  const all = cur.concat(incoming.filter((m) => !have.has(m.id)));
  if (all.every((m) => m.at)) all.sort((a, b) => a.at.localeCompare(b.at));
  state.current.chat = all;
  return true;
}

// The call's chat (read from the call's tab by the daemon). Read-only. Rows
// are added and moved into place, never rebuilt, so a new message can't reset
// the scroll position or a text selection; only a reader already at the
// bottom is followed down. Replies sit indented under the message they answer.
function renderChat() {
  const el = $("chat");
  const list = (state.current && state.current.chat) || [];
  const mid = state.current ? state.current.meta.id : "";
  if (el.dataset.mid !== mid) {
    el.dataset.mid = mid;
    el.textContent = "";
  }
  $("chatWrap").classList.toggle("hidden", !list.length);
  $("chatCount").textContent = list.length ? String(list.length) : "";
  const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 30;
  const rows = new Map([...el.children].map((n) => [n.dataset.id, n]));
  let added = false;
  let at = el.firstChild; // where the next row belongs
  for (const { m, depth } of threadedChat(list)) {
    let row = rows.get(m.id);
    if (!row) {
      row = document.createElement("div");
      row.dataset.id = m.id;
      added = true;
    }
    if (row === at) at = at.nextSibling;
    else el.insertBefore(row, at);
    const orphan = !!m.replyTo && !depth;
    const sig = JSON.stringify([m.text, m.sender, depth, orphan, !!m.edited, m.reactions || [], m.at || m.time]);
    if (row.dataset.sig === sig) continue;
    row.dataset.sig = sig;
    row.className = depth ? "chat-msg reply" : "chat-msg";
    row.textContent = "";
    const ts = document.createElement("span");
    ts.className = "ts";
    ts.textContent = m.at ? new Date(m.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : m.time || "";
    const who = document.createElement("span");
    who.className = "who";
    who.textContent = m.sender || "Someone";
    row.append(ts, who);
    if (orphan) {
      const o = document.createElement("span");
      o.className = "note";
      o.textContent = "↳ reply to an earlier message ";
      row.append(o);
    }
    // text with links made clickable
    for (const part of m.text.split(/(https?:\/\/[^\s]+)/)) {
      if (/^https?:\/\//.test(part)) {
        // a ")" that closes nothing inside the link belongs to the sentence
        let url = part;
        while (url.endsWith(")") && url.split(")").length > url.split("(").length) url = url.slice(0, -1);
        const a = document.createElement("a");
        a.href = url;
        a.target = "_blank";
        a.rel = "noopener";
        a.textContent = url;
        row.append(a, part.slice(url.length));
      } else if (part) row.append(part);
    }
    if (m.edited) {
      const e = document.createElement("span");
      e.className = "note";
      e.textContent = " (edited)";
      row.append(e);
    }
    for (const r of m.reactions || []) {
      const chip = document.createElement("span");
      chip.className = "rx";
      chip.textContent = r.count > 1 ? `${r.emoji} ${r.count}` : r.emoji;
      if ((r.by || []).length) chip.title = r.by.join(", ");
      row.append(chip);
    }
  }
  if (added && atBottom) el.scrollTop = el.scrollHeight;
}

function renderSummary() {
  $("summary").innerHTML = state.current.summary
    ? renderMd(state.current.summary)
    : '<p style="color:var(--dim)">No notes yet — record or type notes, then hit Generate.</p>';
}

function renderShots() {
  const el = $("shots");
  const v = state.current && state.current.vision;
  const shots = (v && v.shots) || [];
  el.classList.toggle("hidden", !shots.length);
  el.innerHTML = shots
    .map((s) => {
      const src = `/api/meetings/${state.current.meta.id}/${s.file}`;
      return `<a class="shot" href="${src}" target="_blank"><img src="${src}" alt="" loading="lazy" /><span>${s.manual ? "📸 " : ""}${fmtTime(s.t)}</span></a>`;
    })
    .join("");
}

function rosterFace(name) {
  const v = state.current && state.current.vision;
  const entry = v && (v.roster || []).find((r) => r.face && r.name === name);
  return entry ? `/api/meetings/${state.current.meta.id}/${entry.face}` : null;
}

function renderVision() {
  const el = $("visionInfo");
  const v = state.current && state.current.vision;
  el.classList.toggle("hidden", !v);
  if (!v) return;
  if (!v.windowTitle) {
    el.textContent = "👁 no meeting window found — names weren't read";
    return;
  }
  const roster = v.roster || [];
  const hl = (v.speaking || []).length
    ? `${v.speaking.length} active-speaker intervals`
    : "no active-speaker highlights";
  let html = `<div class="vision-line">👁 watched “${esc(v.windowTitle)}”${
    v.windowApp ? ` (${esc(v.windowApp)})` : ""
  } — ${roster.length ? `saw ${roster.length} participant${roster.length === 1 ? "" : "s"}` : "no participant names recognized"} · ${hl}</div>`;
  if (roster.length) {
    html += `<div class="vision-roster">` + roster.slice(0, 12).map((r) => {
      const img = r.face
        ? `<img src="/api/meetings/${state.current.meta.id}/${r.face}" alt="" />`
        : `<span class="noface">👤</span>`;
      return `<span class="vision-person">${img}${esc(r.name)}</span>`;
    }).join("") + `</div>`;
  }
  el.innerHTML = html;
}

// --- calendar ---
function fmtClock(iso) {
  return new Date(iso).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

// the calendar event the open meeting was titled after (set at Record by the
// daemon — see server/titles.js)
function renderCalInfo() {
  const el = $("calInfo");
  const cal = state.current && state.current.meta.calendar;
  el.classList.toggle("hidden", !cal);
  if (!cal) return;
  const who = (a) => a.name || a.email || "?";
  const att = (cal.attendees || []).filter((a) => !a.me);
  let html = `🗓 <b>${esc(cal.title)}</b>`;
  // a meeting from the iPhone app has the invite but not its times
  if (cal.startsAt && cal.endsAt) html += ` · ${fmtClock(cal.startsAt)}–${fmtClock(cal.endsAt)}`;
  if (att.length) {
    html += ` · invited: ` + att.map((a) =>
      `<span class="cal-att${a.status === "declined" ? " declined" : ""}" title="${esc(a.email || "")}${a.status ? " · " + a.status : ""}">${esc(who(a))}</span>`
    ).join(", ");
  }
  const desc = (cal.description || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  if (desc) {
    html += ` <details class="cal-desc"><summary>description</summary><div>${esc(desc.slice(0, 1200))}</div></details>`;
  }
  el.innerHTML = html;
}

// "also on now": the other events that overlapped when Record was hit. One
// tap makes one of them the title (and the invite context). Shown only while
// the title is a calendar title, so it never nags about a typed one.
function renderCalAlso() {
  const el = $("calAlso");
  const meta = state.current && state.current.meta;
  const others = (meta && meta.calendarOthers) || [];
  const isCalTitle = meta && meta.calendar && meta.title === meta.calendar.title;
  el.classList.toggle("hidden", !(others.length && isCalTitle));
  if (el.classList.contains("hidden")) return;
  el.innerHTML = `<span class="lbl">also on now:</span>`;
  others.forEach((o, i) => {
    const b = document.createElement("button");
    b.className = "cal-alt";
    b.textContent = o.title;
    b.title = `${fmtClock(o.startsAt)}–${fmtClock(o.endsAt)} · use this as the title`;
    b.onclick = async () => {
      try {
        const m = await api("PUT", `meetings/${meta.id}/title`, { calendarIndex: i });
        if (!state.current || state.current.meta.id !== m.id) return;
        state.current.meta = { ...state.current.meta, ...m };
        $("title").value = m.title;
        renderCalInfo();
        renderCalAlso();
        await refreshMeetings();
      } catch (e) {
        toast(e.message);
      }
    };
    el.appendChild(b);
  });
}

// Busy only for the meeting whose notes are being written: another meeting
// generating must not lock this one.
function renderGenerateBtn() {
  const busy = !!state.current && state.generating.has(state.current.meta.id);
  $("generateBtn").disabled = busy;
  $("generateBtn").textContent = busy ? "generating…" : "✨ Generate";
}

function showEmpty() {
  state.current = null;
  $("meeting").classList.add("hidden");
  $("empty").classList.remove("hidden");
  renderMeetingList();
}

async function openMeeting(id) {
  // Also called to refresh the meeting already on screen (recording stopped,
  // speakers identified): what's being typed there stays put.
  const refresh = !!state.current && state.current.meta.id === id;
  if (!refresh) await saveNotesNow();
  const m = await api("GET", "meetings/" + id);
  const typingNotes = refresh && (notesPending.has(id) || document.activeElement === $("notes"));
  const typingTitle = refresh && document.activeElement === $("title");
  state.current = m;
  state.streamBuf = "";
  $("empty").classList.add("hidden");
  $("meeting").classList.remove("hidden");
  if (!typingTitle) $("title").value = state.current.meta.title;
  const meta = state.current.meta;
  $("meetingMeta").textContent =
    fmtDate(meta.startedAt) + (meta.durationSec ? " · " + fmtTime(meta.durationSec) : "");
  // notes that couldn't be saved yet are newer than the server's
  if (!typingNotes) $("notes").value = notesPending.has(id) ? notesPending.get(id) : state.current.notes;
  $("liveBadge").classList.toggle("hidden", meta.id !== state.recordingMeetingId);
  renderTranscript();
  renderSpeakers();
  renderVision();
  renderCalInfo();
  renderCalAlso();
  renderSummary();
  renderGenerateBtn();
  renderChat();
  if (!refresh) wingSaid(null);
  renderWingman();
  renderShots();
  renderMeetingList();
}

async function refreshMeetings() {
  state.meetings = await api("GET", "meetings");
  if (state.search) await runSearch(state.search);
  else renderMeetingList();
}

// --- capture permission (the big orange button) ---
// Shown whenever the daemon says capture is dead. Click = the daemon opens
// the exact Settings pane on the Mac and re-probes (macOS shows its own
// permission prompt if the grant is missing entirely). The daemon keeps
// retesting every minute; the button flips green the moment audio flows.
function renderPermBtn() {
  const btn = $("permBtn");
  if (state.captureHealed) {
    btn.classList.remove("hidden", "waiting");
    btn.classList.add("healed");
    btn.textContent = "✅ Audio capture OK";
    clearTimeout(renderPermBtn._t);
    renderPermBtn._t = setTimeout(() => {
      state.captureHealed = false;
      renderPermBtn();
    }, 5000);
    return;
  }
  btn.classList.remove("healed");
  btn.classList.toggle("hidden", !state.captureDead);
  if (!state.captureDead) return;
  btn.title = state.captureDead.reason || "";
  // kind "display" = every screen on the Mac is off (macOS gives no system
  // audio without one) — never call that a permission problem
  const display = state.captureDead.kind === "display";
  btn.classList.toggle("waiting", !!state.permFixing);
  if (state.permFixing) {
    btn.textContent = display
      ? "⏳ Waking the Mac's screen and retesting…"
      : "⏳ Settings opened on the Mac — toggle Clawd Scribe OFF, then ON. Retesting…";
  } else {
    btn.textContent = display
      ? "⚠️ MAC SCREENS ARE OFF — NO AUDIO. CLICK TO WAKE + RETEST"
      : "⚠️ NO RECORDING PERMISSION — CLICK TO FIX";
  }
}

$("permBtn").onclick = async () => {
  if (state.permFixing || state.captureHealed) return;
  state.permFixing = true;
  renderPermBtn();
  try {
    const r = await api("POST", "capture/fix");
    if (r.ok) {
      state.captureDead = null;
      state.captureHealed = true;
    } else if (r.kind === "display") {
      if (state.captureDead) state.captureDead.kind = "display";
      toast("Still no audio — every screen on the Mac is off. Switch one on; this is not a permission problem. I retest every minute.");
    } else {
      toast("Still no audio — in the Settings window on the Mac, toggle Clawd Scribe OFF and back ON. I retest every minute.");
    }
  } catch (e) {
    toast(e.message);
  }
  state.permFixing = false;
  renderPermBtn();
};

// --- OBS teleprompter (server/obs.js) ---
$("obsBtn").onclick = async () => {
  const btn = $("obsBtn");
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Setting up…";
  try {
    const r = await api("POST", "teleprompter");
    toast(`On the teleprompter: ${r.title}`, true);
  } catch (e) {
    toast(e.message);
  }
  btn.disabled = false;
  btn.textContent = label;
};

// --- recording controls ---
$("recordBtn").onclick = async () => {
  try {
    const meeting = await api("POST", "record/start", {});
    state.recording = true;
    state.recordingMeetingId = meeting.id;
    state.recStart = Date.now();
    updateRecUI();
    await refreshMeetings();
    await openMeeting(meeting.id);
  } catch (e) {
    toast(e.message);
  }
};

// Clipboard that works off a secure origin too: navigator.clipboard is
// undefined on plain-http LAN URLs (http://192.168.x.x:3123), which is how
// this page is usually opened from another machine — fall back to the
// selection-based copy (2026-09-21).
async function copyText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    try { await navigator.clipboard.writeText(text); return; } catch {}
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.cssText = "position:fixed;top:0;left:0;opacity:0;pointer-events:none";
  document.body.appendChild(ta);
  ta.select();
  ta.setSelectionRange(0, text.length);
  const ok = document.execCommand("copy");
  ta.remove();
  if (!ok) throw new Error("clipboard unavailable — open the page at http://localhost:3123 or over https");
}

$("copyBtn").onclick = async () => {
  if (!state.current) return;
  const m = { ...state.current, notes: $("notes").value }; // as typed, saved or not
  const lines = [`# ${m.meta.title}`, fmtDate(m.meta.startedAt), ""];
  for (const s of m.transcript) {
    const key = speakerKey(s);
    lines.push(`[${fmtTime(s.t)}] ${key ? speakerName(key) : "?"}: ${s.text.trim()}`);
  }
  if (m.chat && m.chat.length) {
    lines.push("", "## Chat");
    for (const c of threadedChat(m.chat)) lines.push(chatLine(c));
  }
  if (m.notes && m.notes.trim()) lines.push("", "## My notes", m.notes.trim());
  if (m.summary && m.summary.trim()) lines.push("", "## Generated notes", m.summary.trim());
  try {
    await copyText(lines.join("\n"));
    toast(`Copied ${m.transcript.length} segments — paste away`, true);
  } catch (e) {
    toast("Copy failed: " + e.message);
  }
};

$("stopBtn").onclick = async () => {
  $("stopBtn").disabled = true;
  try {
    await api("POST", "record/stop");
  } catch (e) {
    toast(e.message);
  }
  $("stopBtn").disabled = false;
};

function updateRecUI() {
  renderWingman();
  $("recordBtn").classList.toggle("hidden", state.recording);
  $("recState").classList.toggle("hidden", !state.recording);
  $("shotBtn").classList.toggle("hidden", !state.recording);
  if (state.current) {
    $("liveBadge").classList.toggle(
      "hidden",
      !state.recording || state.current.meta.id !== state.recordingMeetingId
    );
  }
}

// --- manual snapshot (📸 button, visible while recording) ---
$("shotBtn").onclick = async () => {
  const btn = $("shotBtn");
  try {
    const shot = await api("POST", "watcher/shot");
    btn.classList.remove("snap");
    void btn.offsetWidth; // restart the animation on rapid clicks
    btn.classList.add("snap");
    toast(`📸 snapshot saved at ${fmtTime(shot.t)} — shows up under the notes after you stop`, true);
  } catch (e) {
    toast("Snapshot failed: " + e.message);
  }
};

setInterval(() => {
  if (state.recording && state.recStart) {
    $("recTimer").textContent = fmtTime(Math.round((Date.now() - state.recStart) / 1000));
  }
}, 500);

// --- notes autosave ---
let saveTimer = null;
const notesPending = new Map(); // meeting id -> notes typed but not saved yet
let notesSaving = null;
$("notes").addEventListener("input", () => {
  if (!state.current) return;
  $("saveState").textContent = "…";
  notesPending.set(state.current.meta.id, $("notes").value);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNotesNow, 600);
});
// One save at a time, so an older one can't land on top of a newer one.
function saveNotesNow() {
  clearTimeout(saveTimer);
  notesSaving = (notesSaving || Promise.resolve()).then(savePendingNotes);
  return notesSaving;
}
async function savePendingNotes() {
  let saved = false;
  let failed = false;
  for (const [id, notes] of [...notesPending]) {
    try {
      await api("PUT", `meetings/${id}/notes`, { notes });
      if (notesPending.get(id) === notes) notesPending.delete(id); // else more was typed meanwhile
      saved = true;
    } catch {
      failed = true;
    }
  }
  if (failed) {
    $("saveState").textContent = "not saved";
    // the daemon may be restarting: keep trying until it takes them
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNotesNow, 3000);
  } else if (saved && !notesPending.size) {
    $("saveState").textContent = "saved";
    setTimeout(() => { if (!notesPending.size) $("saveState").textContent = ""; }, 1500);
  }
}

// --- title edit ---
$("title").addEventListener("change", async () => {
  if (!state.current) return;
  const m = await api("PUT", `meetings/${state.current.meta.id}/title`, { title: $("title").value });
  if (state.current && state.current.meta.id === m.id) {
    state.current.meta = { ...state.current.meta, ...m };
    renderCalAlso();
  }
  await refreshMeetings();
});

// --- search box ---
$("search").addEventListener("input", () => {
  clearTimeout(searchTimer);
  const q = $("search").value;
  searchTimer = setTimeout(() => runSearch(q), 200);
});

// --- generate notes ---
$("generateBtn").onclick = async () => {
  if (!state.current) return;
  try {
    await saveNotesNow(); // the last words typed count too
    await api("POST", `meetings/${state.current.meta.id}/generate`);
  } catch (e) {
    toast(e.message);
  }
};

// --- identify speakers ---
$("diarizeBtn").onclick = async () => {
  if (!state.current) return;
  try {
    await api("POST", `meetings/${state.current.meta.id}/diarize`);
  } catch (e) {
    toast(e.message);
  }
};

// --- connect Claude: one paste that says where the server is and how to use it ---
function connectPaste() {
  // Prefer the server's LAN address: a pasted snippet then works from ANY
  // machine on the network, not just wherever location.origin says localhost.
  const url = (state.lanUrl || location.origin) + "/mcp";
  return [
    "My recorded calls/meetings live in a local MCP server (clawd-scribe) at " + url,
    "",
    "Connect to it (once): claude mcp add --scope user --transport http clawd-scribe " + url,
    "",
    "Then use its tools whenever I ask about a past call, meeting, or conversation:",
    "- search_meetings(query) — full-text search over titles, people, notes, summaries, transcripts. Start here.",
    "- list_meetings(limit, offset) — recent calls, newest first.",
    "- get_meeting(id) — one call's participants, my notes, and the generated summary.",
    "- get_transcript(id, offset) — the word-for-word transcript (paged; only when exact wording matters).",
    '"Me" in transcripts is always me; other speakers are named when identified.',
  ].join("\n");
}

$("connectClaudeBtn").onclick = () => {
  const wrap = $("connectBlocks");
  const text = connectPaste();
  wrap.innerHTML = `<div class="connect-block"><div class="connect-head">
    <span class="hint">paste this into any Claude agent — it has everything: where the server is and how to use it</span>
    <button class="copy-snippet">⧉ Copy</button></div><pre></pre></div>`;
  wrap.querySelector("pre").textContent = text;
  wrap.querySelector(".copy-snippet").onclick = async (e) => {
    try { await copyText(text); } catch (err) { toast("Copy failed: " + err.message); return; }
    e.target.textContent = "✓ copied";
    setTimeout(() => (e.target.textContent = "⧉ Copy"), 1500);
  };
  $("connectModal").classList.remove("hidden");
};
$("connectClose").onclick = () => $("connectModal").classList.add("hidden");
$("connectModal").onclick = (e) => {
  if (e.target === $("connectModal")) $("connectModal").classList.add("hidden");
};

// --- Claude Wingman: live help above the notes (server/wingman.js) ---
// Each part is replaced only when it changed, so a selection or a click in one
// survives updates to the others.
function setHtml(id, html) {
  const el = $(id);
  if (el._html === html) return;
  el._html = html;
  el.innerHTML = html;
}

// live = the server's word on what is on now ({ meetingId, data } or null)
function syncWingman(live) {
  state.wingScreen = live ? live.screen : null; // can arrive before the meeting is open
  if (!state.current) return;
  if (live && live.meetingId === state.current.meta.id) state.current.wingman = live.data;
  else if (state.current.wingman) state.current.wingman.on = false;
  renderWingman();
}

// the bar that runs down on anything that goes away by itself
function runTimes(id) {
  for (const i of $(id).querySelectorAll(".wing-time")) {
    if (!i.style.animationDuration) i.style.animationDuration = Math.max(0, i.dataset.until - Date.now()) + "ms";
  }
}

// to-dos heard on the call, each offered until its time is up
function renderWingTodos(on) {
  const w = state.current && state.current.wingman;
  const live = on && w ? (w.todos || []).filter((x) => x.state === "offered" && x.until > Date.now()) : [];
  setHtml("wingTodos", live.map((x) => `<div class="wing-todo"><span>Add to your to-dos? <b>${esc(x.text)}</b></span>` +
    `<button data-id="${esc(x.id)}" data-yes="1">Yes</button><button data-id="${esc(x.id)}">No</button><i class="wing-time" data-until="${Number(x.until)}"></i></div>`).join(""));
  runTimes("wingTodos");
}
setInterval(() => renderWingTodos($("wingBtn").classList.contains("on")), 1000);
$("wingNow").onclick = (ev) => {
  if (ev.target.id === "wingAskHide") api("POST", "wingman/hideask", { id: ev.target.dataset.id }).catch((e) => toast(e.message));
};
$("wingTodos").onclick = async (ev) => {
  const b = ev.target.closest("button");
  if (!b) return;
  try {
    await api("POST", "wingman/todo", { id: b.dataset.id, yes: !!b.dataset.yes });
    if (b.dataset.yes) toast("Added to your to-dos");
  } catch (e) {
    toast(e.message);
  }
};

// the second screen, if one is set up: where it stands, and a way to flip it
function renderWingScreen(on) {
  const s = on ? state.wingScreen : null;
  $("wingScreen").classList.toggle("hidden", !s);
  if (!s) return;
  $("wingScreen").textContent = s.status === "on" ? `On ${s.name} · hide`
    : s.status === "opening" ? `Opening on ${s.name}…`
    : s.status === "failed" ? `Can't reach ${s.name}, retrying · stop` : `Show on ${s.name}`;
  $("wingScreen").title = s.error || "";
}
$("wingScreen").onclick = async () => {
  try {
    state.wingScreen = (await api("POST", "wingman/screen", { on: state.wingScreen.status === "off" })).screen;
    renderWingman();
  } catch (e) {
    toast(e.message);
  }
};

function renderWingman() {
  if (!state.current) return;
  const live = state.recording && state.current.meta.id === state.recordingMeetingId;
  const w = state.current.wingman;
  const on = live && !!w && w.on;
  const has = !!w && (w.tldr || w.topics.length || w.qa.length || w.now);
  $("wing").classList.toggle("hidden", !(live && state.wingmanReady) && !has);
  $("wingBtn").classList.toggle("hidden", !(live && state.wingmanReady));
  $("wingBtn").classList.toggle("on", on);
  $("wingBtn").textContent = on ? "Turn Wingman off" : "Claude Wingman";
  $("wingBtn").title = on ? "" : "Live summary and answers for this call. Sends the transcript text, including the call so far, to Claude.";
  $("wingLabel").textContent = on ? "● Sending transcript to Claude" : live ? "" : "Claude Wingman";
  $("wingLabel").classList.toggle("on", on);
  $("wingBody").classList.toggle("hidden", !on && !has);
  $("wingActs").classList.toggle("hidden", !on);
  renderWingScreen(on);
  renderWingTodos(on);
  if (!w) return;
  $("wingError").classList.toggle("hidden", !w.error);
  $("wingError").textContent = w.error ? "Claude: " + w.error : "";
  const n = w.now;
  const ask = w.ask && !w.ask.hidden && w.ask.until > Date.now() ? w.ask : null;
  // hard words can be clicked while Wingman is on
  const te = (text) => !on ? esc(text) : splitTerms(text, w.terms).map((p) => (p.term ? `<span class="term">${esc(p.text)}</span>` : esc(p.text))).join("");
  renderWingPop(on);
  setHtml("wingNow", !on ? "" : !n ? '<p class="wing-dim">Listening…</p>'
    : `<div class="wing-h">Now${n.topic ? " · " + esc(n.topic) : ""}<span id="wingAge"></span></div>` +
      `<p>${te(n.text || "")}</p>` +
      (ask ? `<p class="wing-ask"><button id="wingAskHide" data-id="${esc(ask.id)}">Hide</button><b>${ask.settled ? "They asked" : "Ask"}:</b> ${te(ask.text)}</p>${ask.more ? `<p>${te(ask.more)}</p>` : ""}<i class="wing-time" data-until="${Number(ask.until)}"></i>` : '<p class="wing-dim">Nobody is asking you for anything.</p>') +
      ((n.recent || []).length ? `<div class="wing-h">Recent</div><ul class="wing-recent">${n.recent.map((x) => `<li>${te(x)}</li>`).join("")}</ul>` : ""));
  runTimes("wingNow");
  wingAge();
  // turned off or ended before the last lines were summarized: say so
  const end = state.current.transcript.reduce((m, s) => Math.max(m, s.end || s.t), 0);
  const part = !on && w.coveredTo != null && end - w.coveredTo > 5
    ? `<p class="wing-dim">Covers up to ${fmtTime(w.coveredTo)} of ${fmtTime(end)}.</p>` : "";
  setHtml("wingTldr", w.tldr ? `<div class="wing-h">TLDR</div><p>${te(w.tldr)}</p>${part}` : "");
  setHtml("wingTopics", w.topics.map((t, i) => {
    const cur = on && i === w.topics.length - 1;
    return `<button class="wing-topic${cur ? " cur" : ""}" data-t="${Number(t.t) || 0}"><span class="ts">${fmtTime(Number(t.t) || 0)}</span>` +
      `<b>${te(t.title)}</b> ${te(t.gist || "")}${t.outcome ? ` <i>→ ${te(t.outcome)}</i>` : ""}</button>`;
  }).join(""));
  const open = new Set([...$("wingQa").querySelectorAll("details[open]")].map((d) => d.dataset.q));
  setHtml("wingQa", w.qa.length ? '<div class="wing-h">Questions</div>' + w.qa.slice().reverse().map((x) => {
    const note = x.mine ? (x.state === "asking" ? (x.look ? "looking…" : "thinking…") : "you asked" + (x.look ? " · looked at the screen" : "") + (x.searched ? " · searched the web" : ""))
      : x.state === "checking" ? "quick answer, checking…"
      : x.state === "checked" ? (x.wrong ? "corrected: the quick answer was wrong" : "✓ second look agrees") + (x.searched ? " · searched the web" : " · no web search") : "quick answer, not checked";
    const link = /^https?:\/\//i.test(x.url || "") ? ` · <a href="${esc(x.url)}" target="_blank" rel="noopener noreferrer">source</a>` : "";
    return `<div class="wing-qa"><span class="ts">${fmtTime(x.t)}</span><b>${te(x.q)}</b><p>${te(x.a || "…")}</p>` +
      (x.more ? `<details data-q="${esc(x.q)}"${open.has(x.q) ? " open" : ""}><summary>more</summary>${te(x.more)}</details>` : "") +
      `<span class="wing-note${x.wrong ? " wrong" : ""}">${note}${link}</span></div>`;
  }).join("") : "");
}

// what a clicked word means
let wingWord = null;
let wingAround = "";
let wingMore = false;
function renderWingPop(on) {
  if (!on) wingWord = null;
  $("wingPop").classList.toggle("hidden", !wingWord);
  if (!wingWord) return;
  const d = (state.current.wingman.defs || []).find((x) => x.key === wingWord.toLowerCase().replace(/\s+/g, " "));
  const link = d && /^https?:\/\//i.test(d.url || "") ? ` · <a href="${esc(d.url)}" target="_blank" rel="noopener noreferrer">source</a>` : "";
  setHtml("wingPop", `<button id="wingPopClose">✕</button><b>${esc(wingWord)}</b><p>${esc((d && d.text) || (d && d.state === "failed" ? "Couldn't look it up. Click the word to try again." : "Looking it up…"))}</p>` +
    (wingMore && d ? `<p>${esc(d.more || (d.moreState === "failed" ? "Couldn't get more. Click again." : "…"))}</p>` : "") +
    (d && d.text && (!wingMore || d.moreState === "failed") ? '<button id="wingPopSay">Say more…</button> ' : "") +
    (d && d.text ? `<span class="wing-note">${d.state === "checked" ? (d.searched ? "✓ checked on the web" : "✓ second look") : d.state === "checking" ? "quick answer, checking…" : "quick answer, not checked"}${link}</span>` : ""));
}
$("wingPop").onclick = (ev) => {
  if (ev.target.id === "wingPopClose") {
    wingWord = null;
    renderWingPop(true);
  }
  if (ev.target.id === "wingPopSay") {
    wingMore = true;
    ev.target.disabled = true;
    wingDefine(true);
  }
};
function wingDefine(more) {
  api("POST", "wingman/define", { word: wingWord, around: wingAround, more }).catch((e) => toast(e.message));
}
$("wingBody").addEventListener("click", (ev) => {
  const el = ev.target.closest(".term");
  if (!el) return;
  ev.stopPropagation(); // a topic around it would jump
  ev.preventDefault();
  wingWord = el.textContent;
  wingMore = false;
  wingAround = el.closest("li, .wing-qa, .wing-topic, p").textContent.slice(0, 500);
  renderWingPop(true);
  wingDefine(false);
}, true);

function wingAge() {
  const w = state.current && state.current.wingman;
  if (!$("wingAge") || !w || !w.now) return;
  const s = Math.max(0, Math.round((Date.now() - w.now.at) / 1000));
  $("wingAge").textContent = s < 60 ? `${s}s ago` : `${Math.floor(s / 60)} min ago`;
}
setInterval(wingAge, 1000);

function wingSaid(html) {
  $("wingSaidOut").classList.toggle("hidden", !html);
  $("wingSaidOut").innerHTML = html || "";
}

$("wingBtn").onclick = async () => {
  const on = !$("wingBtn").classList.contains("on");
  $("wingBtn").disabled = true;
  try {
    syncWingman((await api("POST", "wingman", { on, meetingId: state.current.meta.id })).wingman);
    if (!on) wingSaid(null);
  } catch (e) {
    toast(e.message);
  }
  $("wingBtn").disabled = false;
};

// Your own question, or a look at the meeting window (with the question if one is typed).
async function wingAskOwn(look) {
  const box = $("wingAsk");
  const q = box.value.trim();
  if (!q && !look) return;
  box.value = "";
  $("wingLook").disabled = look;
  try {
    await api("POST", "wingman/ask", { q, look });
  } catch (e) {
    toast(e.message);
    if (!box.value) box.value = q;
  }
  $("wingLook").disabled = false;
}
$("wingLook").onclick = () => wingAskOwn(true);
$("wingAsk").onkeydown = (ev) => {
  if (ev.key === "Enter" && !ev.isComposing) wingAskOwn(false);
};

// Their last lines show at once; Claude's version replaces the wait below them.
$("wingSaid").onclick = async () => {
  const id = state.current.meta.id;
  const raw = state.current.transcript.slice(-3)
    .map((s) => `<p class="wing-dim">${esc(speakerName(speakerKey(s) || "them"))}: ${esc(s.text)}</p>`).join("");
  wingSaid(raw + "<p>…</p>");
  $("wingSaid").disabled = true;
  let text;
  try {
    text = (await api("POST", "wingman/said")).text;
  } catch (e) {
    text = "Couldn't tell: " + e.message;
  }
  $("wingSaid").disabled = false;
  if (state.current && state.current.meta.id === id) wingSaid(`<p>${esc(text)}</p>`);
};

$("wingTopics").onclick = (ev) => {
  const b = ev.target.closest(".wing-topic");
  if (!b) return;
  const segs = [...$("transcript").children];
  const seg = segs.find((d) => Number(d.dataset.t) >= Number(b.dataset.t)) || segs[segs.length - 1];
  if (seg) $("transcript").scrollTop += seg.getBoundingClientRect().top - $("transcript").getBoundingClientRect().top;
};

// --- websocket ---
function connectWS() {
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
  const tellVisible = () => ws.readyState === 1 && ws.send(document.hidden ? "hidden" : "visible");
  ws.onopen = tellVisible;
  document.addEventListener("visibilitychange", tellVisible);
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    handleWS(msg);
  };
  ws.onclose = () => {
    document.removeEventListener("visibilitychange", tellVisible);
    setTimeout(connectWS, 1500);
  };
}

function handleWS(msg) {
  switch (msg.type) {
    case "status":
      state.recording = msg.recording;
      state.recordingMeetingId = msg.meeting ? msg.meeting.id : null;
      if (msg.recording && msg.meeting) {
        state.recStart = new Date(msg.meeting.startedAt).getTime();
      }
      updateRecUI();
      if (msg.watcher) handleWS({ type: "watcher", ...msg.watcher });
      if ("wingman" in msg) syncWingman(msg.wingman);
      if ("captureDead" in msg) {
        state.captureDead = msg.captureDead;
        renderPermBtn();
      }
      break;
    case "captureDead":
      if (msg.healed) {
        state.captureDead = null;
        state.captureHealed = true;
      } else {
        state.captureDead = { since: msg.since, reason: msg.reason, kind: msg.kind };
        state.captureHealed = false;
      }
      renderPermBtn();
      break;
    case "level":
      $("levelBar").style.width = Math.min(100, msg.rms * 350) + "%";
      break;
    case "segment":
      if (state.current && state.current.meta.id === msg.meetingId) {
        state.current.transcript.push(msg.segment);
        renderTranscript({ keepScroll: scrolledBack() });
        // a rebuild would eat a name being typed into a chip
        if (!$("speakers").contains(document.activeElement)) renderSpeakers();
      }
      break;
    case "wingman":
      if (state.current && state.current.meta.id === msg.meetingId) {
        state.current.wingman = msg.data;
        renderWingman();
      }
      break;
    case "wingScreen":
      state.wingScreen = msg.screen;
      renderWingman();
      break;
    case "meetingImported": // a recording arrived from the iPhone app
      refreshMeetings();
      break;
    case "meetingDiscarded": // an empty recording that never got audio was deleted
      notesPending.delete(msg.meetingId);
      if (state.current && state.current.meta.id === msg.meetingId) showEmpty();
      refreshMeetings();
      break;
    case "diarizeStart":
      if (state.current && state.current.meta.id === msg.meetingId) {
        $("diarizeBtn").disabled = true;
        $("diarizeBtn").textContent = "identifying…";
      }
      break;
    case "diarizeDone":
      $("diarizeBtn").disabled = false;
      $("diarizeBtn").textContent = "👥 Identify speakers";
      if (state.current && state.current.meta.id === msg.meetingId) {
        openMeeting(msg.meetingId);
        const auto = Object.values(msg.autoNames || {});
        toast(
          auto.length
            ? `Found ${msg.speakerCount} speaker${msg.speakerCount === 1 ? "" : "s"} — auto-named: ${auto.join(", ")}`
            : `Found ${msg.speakerCount} remote speaker${msg.speakerCount === 1 ? "" : "s"} — click a chip to name them.`,
          true
        );
      }
      break;
    case "watcher":
      $("watchBadge").classList.toggle("hidden", !msg.watching);
      if (msg.watching)
        $("watchBadge").textContent =
          "👁 " + (msg.title || "meeting window") + (msg.app ? ` (${msg.app})` : "");
      break;
    case "diarizeError":
      $("diarizeBtn").disabled = false;
      $("diarizeBtn").textContent = "👥 Identify speakers";
      toast("Speaker identification failed: " + msg.message);
      break;
    case "speakersUpdated":
      if (state.current && state.current.meta.id === msg.meetingId) {
        state.current.meta.speakers = msg.speakers;
        renderTranscript({ keepScroll: scrolledBack() });
        renderSpeakers();
      }
      break;
    case "meetingDone":
      state.recording = false;
      state.recordingMeetingId = null;
      updateRecUI();
      refreshMeetings();
      if (state.current && state.current.meta.id === msg.meeting.id) {
        openMeeting(msg.meeting.id);
        toast("Recording saved. Hit ✨ Generate for notes.", true);
      }
      break;
    case "recError":
      toast(msg.message);
      break;
    case "transcriptEdited":
      reloadTranscript(msg.meetingId).catch(() => {});
      break;
    case "titleUpdated":
      // the calendar titled (or, for a typed title, just annotated) a meeting
      if (state.current && state.current.meta.id === msg.meetingId) {
        Object.assign(state.current.meta, {
          title: msg.title,
          titleSource: msg.titleSource,
          calendar: msg.calendar,
          calendarOthers: msg.calendarOthers,
        });
        // never clobber the box while the user is typing in it: their edit
        // commits on blur and wins on the server
        if (document.activeElement !== $("title")) $("title").value = msg.title;
        renderCalInfo();
        renderCalAlso();
      }
      if (msg.titled) toast(`🗓 From your calendar: “${msg.title}”`, true);
      refreshMeetings();
      break;
    case "calendarResult":
      toast(msg.error ? `Couldn't read your calendar: ${msg.error}` : "No calendar event right now — title it by hand", !msg.error);
      break;
    case "chat":
      if (state.current && state.current.meta.id === msg.meetingId) {
        const poorer = takeChat(msg.messages);
        renderChat();
        // The pusher knew less than we show (an older daemon next to a
        // hand-run server/chat.js): the disk has it all. Also look now and
        // then regardless, for a page that loaded mid-write.
        const now = Date.now();
        if (!poorer && now - (state.chatFetchedAt || 0) < 30000) break;
        clearTimeout(state.chatRefetch);
        state.chatRefetch = setTimeout(async () => {
          try {
            state.chatFetchedAt = Date.now();
            const m = await api("GET", "meetings/" + msg.meetingId);
            if (state.current && state.current.meta.id === m.meta.id) {
              takeChat(m.chat || []);
              renderChat();
            }
          } catch {}
        }, 1500);
      }
      break;
    case "notesStart":
      state.generating.add(msg.meetingId);
      renderGenerateBtn();
      if (state.current && state.current.meta.id === msg.meetingId) {
        state.streamBuf = "";
        $("summary").innerHTML = "";
      }
      break;
    case "notesToken":
      if (state.current && state.current.meta.id === msg.meetingId) {
        state.streamBuf += msg.token;
        $("summary").innerHTML = renderMd(state.streamBuf.replace(/<think>[\s\S]*?(<\/think>|$)/, ""));
        $("summary").scrollTop = $("summary").scrollHeight;
      }
      break;
    case "notesDone":
      state.generating.delete(msg.meetingId);
      renderGenerateBtn();
      if (state.current && state.current.meta.id === msg.meetingId) {
        state.current.summary = msg.summary;
        renderSummary();
      }
      break;
    case "notesError":
      state.generating.delete(msg.meetingId);
      renderGenerateBtn();
      toast("Notes generation failed: " + msg.message);
      break;
  }
}

// --- init ---
(async () => {
  connectWS();
  await refreshMeetings();
  const status = await api("GET", "status");
  state.lanUrl = status.lanUrl || null;
  state.wingmanReady = !!status.wingman;
  state.generating = new Set(status.generating || []);
  $("obsBtn").classList.toggle("hidden", !status.obs);
  if (status.phoneUrl) {
    $("phoneLink").href = status.phoneUrl;
    $("phoneLink").textContent = "📱 Record from phone: " + status.phoneUrl.replace(/^https:\/\//, "");
    $("phoneLink").classList.remove("hidden");
  }
  state.recording = status.recording;
  state.captureDead = status.captureDead || null;
  renderPermBtn();
  state.recordingMeetingId = status.meeting ? status.meeting.id : null;
  if (status.meeting) {
    state.recStart = new Date(status.meeting.startedAt).getTime();
    await openMeeting(status.meeting.id);
  } else if (state.meetings.length) {
    await openMeeting(state.meetings[0].id);
  }
  updateRecUI();
})();
