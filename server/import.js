// Meetings recorded by the iPhone app (ios/) arrive here over the LAN and are
// saved next to the Mac's own, so the web UI and the MCP server can read them.
// The phone sends the text first (PUT /api/import/:id), then the audio
// (PUT /api/import/:id/audio).
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

// phone ids carry an uppercase "T"; the store only takes [a-z0-9-]
function macId(phoneId) {
  const id = String(phoneId || "").toLowerCase();
  if (!/^[a-z0-9-]{8,60}$/.test(id)) throw new Error("bad meeting id");
  return id;
}

// phone meta { id, title, startedAt, durationSec, attendees, invite } → ours.
// Anything the Mac added since (speaker names, diarizedAt) is kept.
function toMeta(id, phone, existing) {
  const p = phone || {};
  const started = new Date(p.startedAt);
  if (isNaN(started)) throw new Error("bad startedAt");
  const dur = Math.max(0, Number(p.durationSec) || 0);
  const meta = {
    ...(existing || {}),
    id,
    title: String(p.title || "").slice(0, 300) || "Phone recording",
    titleSource: "user",
    startedAt: started.toISOString(),
    endedAt: new Date(started.getTime() + dur * 1000).toISOString(),
    durationSec: Math.round(dur),
    status: "done",
    source: "iphone",
  };
  const names = (Array.isArray(p.attendees) ? p.attendees : []).map((a) => String(a).slice(0, 120)).filter(Boolean);
  // same shape the Mac's calendar lookup saves, so the UI and MCP show it
  if (names.length || p.invite) {
    meta.calendar = {
      title: meta.title,
      attendees: names.slice(0, 100).map((name) => ({ name })),
      description: p.invite ? String(p.invite).slice(0, 20000) : "",
    };
  }
  return meta;
}

// phone segments { t, end, text } → ours. One mic hears the whole room, so
// every line is "them" until speaker ID splits it up.
function toTranscript(segs) {
  return (Array.isArray(segs) ? segs : [])
    .filter((s) => s && typeof s.text === "string" && s.text.trim())
    .map((s) => {
      const t = Math.max(0, Number(s.t) || 0);
      return { t, end: Math.max(t, Number(s.end) || t), who: "them", text: s.text.trim() };
    });
}

// A resend (the phone's notes changed) must not wipe the speaker labels the
// Mac has put on the same lines since.
function sameLines(a, b) {
  return a.length === b.length && a.every((s, i) => s.t === b[i].t && s.text === b[i].text);
}

// What the phone sent last time, so a resend only carries over what changed ON
// THE PHONE: a title, notes, summary or transcript line edited on the Mac since
// then stays. Meetings imported before this file existed: the phone wins once.
const SENT = "phone.json";
function lastSent(store, id) {
  try {
    return JSON.parse(store.readText(id, SENT) || "{}");
  } catch {
    return {};
  }
}

function importText(store, phoneId, body) {
  const id = macId(phoneId);
  store.ensureDirs();
  const dir = store.meetingDir(id);
  let existing = null;
  if (fs.existsSync(path.join(dir, "meta.json"))) {
    existing = store.getMeta(id);
    if (existing.source !== "iphone") throw new Error("that id is a Mac recording");
  }
  const sent = existing ? lastSent(store, id) : {};
  const meta = toMeta(id, body.meta, existing);
  const title = meta.title;
  if (title === sent.title) meta.title = existing.title;
  fs.mkdirSync(dir, { recursive: true });
  const segs = toTranscript(body.transcript);
  const old = existing ? sent.transcript || store.getTranscript(id) : [];
  const changed = !existing || !sameLines(old, segs);
  if (changed) {
    delete meta.diarizedAt;
    delete meta.speakers;
    fs.writeFileSync(path.join(dir, "transcript.json"), JSON.stringify(segs, null, 1));
  }
  store.saveMeta(meta);
  const { notes, summary } = body;
  if (typeof notes === "string" && notes !== sent.notes) store.writeText(id, "notes.md", notes);
  if (typeof summary === "string" && summary.trim() && summary !== sent.summary) store.writeText(id, "summary.md", summary);
  store.writeText(id, SENT, JSON.stringify({ title, notes, summary, transcript: segs }, null, 1));
  return { id, meta, changed, hasAudio: fs.existsSync(path.join(dir, "audio.wav")) };
}

// Stream the phone's audio.m4a to disk, then make the audio.wav the player and
// speaker ID expect (16 kHz stereo; both sides carry the room).
function importAudio(store, phoneId, req, limit = 1e9) {
  const id = macId(phoneId);
  const dir = store.meetingDir(id);
  if (!fs.existsSync(path.join(dir, "meta.json"))) throw new Error("send the meeting text first");
  if (store.getMeta(id).source !== "iphone") throw new Error("that id is a Mac recording");
  const m4a = path.join(dir, "audio.m4a");
  const part = m4a + ".part";
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(part);
    let n = 0;
    const fail = (e) => {
      out.destroy();
      fs.rmSync(part, { force: true });
      reject(e);
    };
    req.on("data", (d) => {
      n += d.length;
      if (n > limit) {
        req.destroy();
        fail(new Error("audio too large"));
      }
    });
    req.on("error", fail);
    req.on("aborted", () => fail(new Error("upload cut off")));
    out.on("error", fail);
    out.on("finish", () => {
      if (!n) return fail(new Error("empty audio"));
      fs.renameSync(part, m4a);
      toWav(m4a, path.join(dir, "audio.wav")).then(() => resolve({ id, bytes: n }), reject);
    });
    req.pipe(out);
  });
}

function toWav(src, dest, bin = "/usr/bin/afconvert") {
  return new Promise((resolve, reject) => {
    const tmp = dest + ".part";
    const p = spawn(bin, ["-f", "WAVE", "-d", "LEI16@16000", "-c", "2", src, tmp]);
    let err = "";
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => {
      if (code !== 0) {
        fs.rmSync(tmp, { force: true });
        return reject(new Error("could not convert the audio: " + err.trim().slice(0, 200)));
      }
      fs.renameSync(tmp, dest);
      resolve();
    });
  });
}

module.exports = { macId, toMeta, toTranscript, importText, importAudio, toWav };
