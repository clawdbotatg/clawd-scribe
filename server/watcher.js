// Meeting-window watcher: drives the native meetwatch helper (ScreenCaptureKit
// frame capture + local Vision OCR + highlight detection) and turns its raw
// per-frame events into:
//   - a participant roster (names seen on tiles)
//   - a "who was visually speaking when" timeline (name inside the
//     highlighted-tile rect)
// Saved as vision.json in the meeting folder; diarize.js fuses it with the
// voice clusters to auto-name speakers.
const { spawn } = require("child_process");
const { EventEmitter } = require("events");
const fs = require("fs");
const path = require("path");

// Tile labels that are UI chrome, not people.
const UI_WORDS = new Set([
  "you", "mute", "unmute", "chat", "more", "caption", "captions", "present",
  "presenting", "share", "leave", "camera", "microphone", "mic", "settings",
  "participants", "people", "message", "messages", "call", "record",
  "recording", "live", "host", "cohost", "join", "audio", "video", "speaker",
  "view", "pin", "unpin", "raise", "hand", "react", "reactions", "meeting",
  "details", "info", "activities", "controls", "fullscreen", "minimize",
  "close", "end", "stop", "back", "menu", "apps", "now", "stop sharing",
  "leave call", "end call", "meeting details", "turn on captions",
  "you're presenting",
  // Meet/Zoom panels, feedback dialogs, browser chrome
  "ask gemini", "audio settings", "video settings", "call transcript",
  "add comment", "feedback", "inbox", "older", "work", "very good",
  "very bad", "reducing noise", "return to home screen", "share v",
  "send a message", "in this call", "everyone", "no one",
  // Meet's people-panel copy
  "in the meeting", "meeting host", "contributors", "search for people",
  "let participants send messages", "everyone invited has joined",
  // generic browser/site chrome (seen when the meeting tab shares a window
  // with other pages)
  "home", "post", "profile", "view profile", "explore", "articles",
  "bookmarks", "following", "followers", "notifications", "today",
  "q search", "money", "news",
  // file/dialog chrome and slide text that got auto-named before (10-07)
  "file", "cancel", "decision", "meeting time", "open", "save", "edit",
]);

// Two roster keys are the same person when one is an OCR fragment or a
// near-misread of the other ("ustin griffith", "christopher kocurel",
// "marco del" for "marco de rossi").
function isNameVariant(a, b) {
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  if (shorter.length < 6) return false;
  if (longer.includes(shorter)) return true;
  let p = 0;
  while (p < shorter.length && shorter[p] === longer[p]) p++;
  if (p >= Math.ceil(shorter.length * 0.8)) return true;
  return levenshtein(a, b) <= (shorter.length >= 12 ? 2 : 1);
}

function levenshtein(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 3; // caller only cares about ≤2
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

// OCR reads the same display name slightly differently frame to frame
// ("Sov", "SOV -", "Sov-"). Reduce each variant to a canonical key so the
// roster counts them as one person.
function normalizeName(s) {
  return s
    .trim()
    .replace(/\s*\(you\)\s*$/i, "") // "Austin Griffith (You)" is the same person
    .replace(/[\s\-–—.,;:!?]+$/u, "") // trailing dashes/punct from tile edges
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function looksLikeName(s) {
  // OCR fragments often carry trailing punctuation ("tiles.") — strip it first.
  const t = s.trim().replace(/[.,;:!?]+$/, "");
  if (t.length < 2 || t.length > 40) return false;
  // display names on tiles are capitalized; all-lowercase text is UI/page copy
  if (!/\p{Lu}/u.test(t)) return false;
  if (UI_WORDS.has(t.toLowerCase())) return false;
  // Meet/Zoom display names can include parens, digits, dots, @ — e.g.
  // "Coltron (Coltron.eth)" — but never slashes, pipes, or long word runs.
  if (!/^[\p{L}][\p{L}\p{N}'’.()@\- ]*$/u.test(t)) return false;
  if ((t.match(/\p{L}/gu) || []).length < 2) return false;
  const words = t.split(/\s+/);
  if (words.length > 4) return false;
  // sentence-case strings ("Let participants send messages") are UI copy —
  // display names capitalize their later words too
  if (words.length >= 3 && words.slice(1).every((w) => !/\p{Lu}/u.test(w))) return false;
  return true;
}

function inside(text, rect, margin = 0.02) {
  const cx = text.x + text.w / 2;
  const cy = text.y + text.h / 2;
  return (
    cx >= rect.x - margin &&
    cx <= rect.x + rect.w + margin &&
    cy >= rect.y - margin &&
    cy <= rect.y + rect.h + margin
  );
}

class Watcher extends EventEmitter {
  constructor(meeting, config, store, startTime) {
    super();
    this.meeting = meeting;
    this.config = config;
    this.store = store;
    this.startTime = startTime; // ms epoch, equals Recorder.startTime
    this.helper = null;
    this.roster = new Map(); // canonical key -> frame count
    this.nameForms = new Map(); // canonical key -> Map(display form -> count)
    this.samples = []; // {t (sec rel), name (canonical key)}
    this.faces = new Map(); // canonical key -> {votes, area, jpg (Buffer)}
    this.windowTitle = null; // last meeting window seen; kept after it goes away
    this.windowApp = null;
    this.watching = false; // is it showing right now
    this.lineBuf = "";
    // debug instrumentation: per-frame counters + a short ring buffer of
    // compact frame summaries, surfaced by snapshot() and the "frame" event
    this.stats = { frames: 0, namedFrames: 0, rectFrames: 0, faceFrames: 0, lastFrameAt: 0 };
    this.recent = [];
    this.lastFrameJpg = null; // latest full-frame capture, served at /api/watcher/frame.jpg
    // Evenly-spread full-frame snapshots, written as shots/<n>.jpg on stop()
    // and shown under the generated notes. Bounded reservoir: when it fills,
    // drop every other shot and double the interval, so a 20-minute call and
    // a 3-hour call both end with a handful of well-spaced frames.
    this.shots = []; // {t (sec rel), jpg (Buffer)}
    this.shotInterval = 45; // also the wait before the first shot — skips the join screen
    this.lastShotT = 0;
  }

  static binPath() {
    return path.join(__dirname, "..", "native", "meetwatch");
  }

  start() {
    this.helper = spawn(Watcher.binPath(), [JSON.stringify(this.config.watcher)], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.helper.stdout.setEncoding("utf8"); // a name can straddle two reads
    this.helper.stdout.on("data", (d) => {
      this.lineBuf += d;
      const lines = this.lineBuf.split("\n");
      this.lineBuf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          this.onEvent(JSON.parse(line));
        } catch {}
      }
    });
    this.helper.stderr.on("data", () => {});
    this.helper.on("error", (e) => this.lost(`helper failed: ${e.message}`));
    this.helper.on("exit", (code, sig) => {
      if (this.helper) this.lost(`helper died (${sig || "code " + code}) — no more names this recording`);
    });
  }

  lost(why) {
    this.watching = false;
    if (why) this.emit("log", why);
    this.emit("status", { watching: false });
  }

  onEvent(msg) {
    if (msg.event === "watching") {
      this.windowTitle = msg.title;
      this.windowApp = msg.app || null;
      this.watching = true;
      this.emit("status", { watching: true, title: msg.title, app: msg.app });
    } else if (msg.event === "lost") {
      this.lost();
    } else if (msg.event === "error") {
      this.emit("log", msg.detail);
    } else if (msg.event === "frame") {
      this.onFrame(msg);
    }
  }

  onFrame(msg) {
    const t = (Date.now() - this.startTime) / 1000;
    if (msg.img) {
      this.lastFrameJpg = Buffer.from(msg.img, "base64");
      if (t - this.lastShotT >= this.shotInterval) {
        this.shots.push({ t, jpg: this.lastFrameJpg });
        this.lastShotT = t;
        // thin only the automatic shots — manual 📸 shots are pinned
        const auto = this.shots.filter((s) => !s.manual);
        if (auto.length > 12) {
          const drop = new Set(auto.filter((_, i) => i % 2 === 0));
          this.shots = this.shots.filter((s) => !drop.has(s));
          this.shotInterval *= 2;
        }
      }
    }
    // In a browser window the top strip is tabs + URL bar + bookmarks, OCR'd
    // every single frame ("Ethere", "Co" — truncated bookmark names outframe
    // the actual participants). Tile name labels never live that high.
    const topCut = /chrome|safari|firefox|arc|brave|edge/i.test(this.windowApp || "") ? 0.12 : 0.035;
    const names = (msg.texts || []).filter((x) => x.y + x.h / 2 > topCut && looksLikeName(x.s));
    for (const n of names) {
      const key = normalizeName(n.s);
      this.roster.set(key, (this.roster.get(key) || 0) + 1);
      if (!this.nameForms.has(key)) this.nameForms.set(key, new Map());
      const forms = this.nameForms.get(key);
      forms.set(n.s, (forms.get(n.s) || 0) + 1);
    }
    // active speaker: name inside the smallest highlight rect that contains one
    let best = null;
    for (const rect of msg.rects || []) {
      const contained = names.filter((n) => inside(n, rect));
      if (contained.length === 1) {
        const area = rect.w * rect.h;
        if (!best || area < best.area) best = { name: normalizeName(contained[0].s), area, rect };
      }
    }
    if (best) this.samples.push({ t, name: best.name });

    // Pair detected faces with the name label on the same tile. Meet, Zoom
    // and Teams put the label at the tile's bottom-LEFT, so a face's label
    // starts left of the face's center and is the nearest such label; the
    // neighbor tile's label starts right of it. (Pairing on vertical gap
    // alone tied between side-by-side tiles and handed Rae's face to
    // Phil's name, 2026-10-06.) A face with two near-equal labels is
    // skipped — no pairing beats a wrong one.
    const cands = [];
    for (const f of msg.faces || []) {
      if (!f.jpg) continue;
      const fcx = f.x + f.w / 2;
      const fBottom = f.y + f.h;
      const opts = [];
      for (const n of names) {
        const gap = n.y + n.h / 2 - fBottom;
        if (gap < -0.02 || gap > Math.max(f.h, 0.08)) continue;
        const lead = fcx - n.x; // how far left of the face center the label starts
        if (lead < -0.01 || lead > Math.max(f.w * 2.5, 0.2)) continue;
        opts.push({ f, name: normalizeName(n.s), cost: Math.max(0, lead) + Math.max(0, gap) });
      }
      opts.sort((p, q) => p.cost - q.cost);
      if (opts.length > 1 && opts[1].cost < opts[0].cost * 1.5 + 0.02) continue;
      if (opts.length) cands.push(opts[0]);
    }
    cands.sort((a, b) => a.cost - b.cost);
    const usedNames = new Set();
    const paired = [];
    for (const c of cands) {
      if (usedNames.has(c.name)) continue;
      usedNames.add(c.name);
      paired.push(this.displayForm(c.name));
      this.addFace(c.name, c.f);
    }

    // compact frame summary for the debug UI (no jpg payloads)
    this.stats.frames++;
    if (names.length) this.stats.namedFrames++;
    if ((msg.rects || []).length) this.stats.rectFrames++;
    if ((msg.faces || []).length) this.stats.faceFrames++;
    this.stats.lastFrameAt = Date.now();
    const nameSet = new Set(names);
    const entry = {
      t: Math.round(t * 10) / 10,
      texts: (msg.texts || []).map((x) => ({
        s: x.s, x: x.x, y: x.y, w: x.w, h: x.h, name: nameSet.has(x),
      })),
      rects: (msg.rects || []).map(({ x, y, w, h }) => ({ x, y, w, h })),
      faces: (msg.faces || []).map(({ x, y, w, h }) => ({ x, y, w, h })),
      active: best ? this.displayForm(best.name) : null,
      activeRect: best ? { x: best.rect.x, y: best.rect.y, w: best.rect.w, h: best.rect.h } : null,
      paired,
    };
    this.recent.push(entry);
    if (this.recent.length > 20) this.recent.shift();
    this.emit("frame", entry);
  }

  // Faces are tallied per name AND per tile position: a name's photo comes
  // from the spot it was most often paired at, and only if no other name
  // was paired there more often — so one stray mispairing can't swap in
  // someone else's (bigger) face, which is how pictures went wrong before.
  addFace(name, f) {
    const pos = `${Math.round((f.x + f.w / 2) * 10)},${Math.round((f.y + f.h / 2) * 10)}`;
    if (!this.faces.has(name)) this.faces.set(name, new Map());
    const m = this.faces.get(name);
    const area = f.w * f.h;
    const prev = m.get(pos);
    if (!prev) m.set(pos, { votes: 1, area, jpg: Buffer.from(f.jpg, "base64") });
    else {
      prev.votes++;
      if (area >= prev.area) {
        prev.area = area;
        prev.jpg = Buffer.from(f.jpg, "base64");
      }
    }
  }

  // {votes, jpg} for a confident photo of this name, else null.
  bestFace(name, minVotes = 3) {
    const m = this.faces.get(name);
    if (!m) return null;
    let total = 0;
    let best = null;
    let bestPos = null;
    for (const [pos, b] of m) {
      total += b.votes;
      if (!best || b.votes > best.votes) [best, bestPos] = [b, pos];
    }
    if (best.votes < minVotes || best.votes < total * 0.6) return null;
    for (const [other, om] of this.faces) {
      if (other === name) continue;
      const ob = om.get(bestPos);
      if (ob && ob.votes >= best.votes) return null;
    }
    return { votes: total, jpg: best.jpg };
  }

  faceVotes(name) {
    let n = 0;
    for (const b of (this.faces.get(name) || new Map()).values()) n += b.votes;
    return n;
  }

  // Manual snapshot (the 📸 button): pin the latest captured frame. Pinned
  // shots survive reservoir thinning and are all written on stop(), on top of
  // the evenly-spread automatic picks. Returns null before the first frame.
  takeShot() {
    if (!this.lastFrameJpg) return null;
    const t = (Date.now() - this.startTime) / 1000;
    this.shots.push({ t, jpg: this.lastFrameJpg, manual: true });
    this.lastShotT = t; // this moment is covered — push the next auto shot out
    return { t: Math.round(t) };
  }

  // Fold near-duplicate roster keys (OCR fragments and misreads) into the
  // most-seen key for each person, merging counts, spellings, faces, and
  // speaking samples. Idempotent; run before reading roster state.
  dedupe() {
    const keys = [...this.roster.keys()].sort((a, b) => this.roster.get(b) - this.roster.get(a));
    const alias = new Map();
    for (let i = 0; i < keys.length; i++) {
      if (alias.has(keys[i])) continue;
      for (let j = i + 1; j < keys.length; j++) {
        if (!alias.has(keys[j]) && isNameVariant(keys[i], keys[j])) alias.set(keys[j], keys[i]);
      }
    }
    for (const [from, to] of alias) {
      this.roster.set(to, this.roster.get(to) + this.roster.get(from));
      this.roster.delete(from);
      const fromForms = this.nameForms.get(from);
      if (fromForms) {
        const toForms = this.nameForms.get(to) || new Map();
        for (const [form, n] of fromForms) toForms.set(form, (toForms.get(form) || 0) + n);
        this.nameForms.set(to, toForms);
        this.nameForms.delete(from);
      }
      const face = this.faces.get(from);
      if (face) {
        const cur = this.faces.get(to);
        if (!cur) this.faces.set(to, face);
        else {
          for (const [pos, b] of face) {
            const c = cur.get(pos);
            if (!c) cur.set(pos, b);
            else {
              c.votes += b.votes;
              if (b.area > c.area) {
                c.area = b.area;
                c.jpg = b.jpg;
              }
            }
          }
        }
        this.faces.delete(from);
      }
    }
    if (alias.size) {
      for (const s of this.samples) if (alias.has(s.name)) s.name = alias.get(s.name);
    }
  }

  // Most-seen OCR spelling of a canonical roster key.
  displayForm(key) {
    const forms = [...(this.nameForms.get(key) || new Map()).entries()];
    forms.sort((a, b) => b[1] - a[1]);
    return forms.length ? forms[0][0].trim().replace(/[\s\-–—.,;:!?]+$/u, "") : key;
  }

  // Live state for the debug UI — everything stop() would eventually write,
  // plus raw counters, without touching disk.
  snapshot() {
    this.dedupe();
    const roster = [...this.roster.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 40)
      .map(([key, frames]) => {
        const f = this.bestFace(key, 1);
        return {
          name: this.displayForm(key),
          frames,
          faceVotes: this.faceVotes(key),
          face: f ? `data:image/jpeg;base64,${f.jpg.toString("base64")}` : null,
        };
      });
    return {
      active: true,
      watching: this.watching,
      windowTitle: this.windowTitle,
      windowApp: this.windowApp,
      startTime: this.startTime,
      stats: this.stats,
      sampleCount: this.samples.length,
      roster,
      timeline: this.buildTimeline()
        .slice(-100)
        .map((iv) => ({ ...iv, name: this.displayForm(iv.name) })),
      recent: this.recent,
    };
  }

  // What stop() will write to vision.json, as far as naming voices needs it.
  names() {
    this.dedupe();
    return {
      roster: [...this.roster.keys()].map((key) => ({ name: this.displayForm(key), face: !!this.bestFace(key) })),
      speaking: this.buildTimeline().map((iv) => ({ ...iv, name: this.displayForm(iv.name) })),
    };
  }

  // Merge per-second samples into speaking intervals.
  buildTimeline() {
    const out = [];
    for (const s of this.samples) {
      const last = out[out.length - 1];
      if (last && last.name === s.name && s.t - last.end <= 2.5) {
        last.end = s.t + 0.5;
      } else {
        out.push({ start: Math.max(0, s.t - 0.5), end: s.t + 0.5, name: s.name });
      }
    }
    return out.filter((iv) => iv.end - iv.start >= 1);
  }

  async stop() {
    if (this.helper) {
      const helper = this.helper;
      this.helper = null; // first: its exit is expected now
      helper.kill("SIGTERM");
    }
    this.dedupe();
    // a real participant's tile is on screen for a sustained stretch; OCR
    // misreads and transient popups only rack up a handful of frames
    const maxFrames = Math.max(0, ...this.roster.values());
    const minFrames = Math.max(2, Math.min(30, Math.round(maxFrames * 0.02)));
    const spoke = new Set(this.samples.map((s) => s.name));
    const roster = [...this.roster.entries()]
      .filter(([, frames]) => frames >= minFrames)
      // the meeting title is painted on screen too ("SPP3 Interview (JustaLab)")
      // and racks up frames like a participant — drop keys the window title
      // contains, UNLESS the key showed tile evidence (a paired face or a
      // speaking highlight): 1:1 call titles name the actual participants
      .filter(
        ([key]) =>
          spoke.has(key) ||
          this.faceVotes(key) >= 3 ||
          !(key.length >= 4 && this.windowTitle && normalizeName(this.windowTitle).includes(key))
      )
      .sort((a, b) => b[1] - a[1])
      .map(([key, frames]) => ({ key, name: this.displayForm(key), frames }));
    // save a face crop only for a consistent, uncontested pairing (bestFace)
    const dir = this.store.meetingDir(this.meeting.id);
    let faceIdx = 0;
    for (const entry of roster) {
      const f = this.bestFace(entry.key);
      if (!f) continue;
      if (faceIdx === 0) fs.mkdirSync(path.join(dir, "faces"), { recursive: true });
      const file = `faces/${faceIdx++}.jpg`;
      fs.writeFileSync(path.join(dir, file), f.jpg);
      entry.face = file;
    }
    for (const entry of roster) delete entry.key;
    // every manual 📸 shot, plus up to 5 automatic snapshots evenly spread
    // across what the reservoir kept
    const shots = [];
    const auto = this.shots.filter((s) => !s.manual);
    const keep = this.shots.filter((s) => s.manual);
    if (auto.length) {
      const want = Math.min(5, auto.length);
      const picked = new Set();
      for (let i = 0; i < want; i++) {
        picked.add(Math.round((i * (auto.length - 1)) / Math.max(1, want - 1)));
      }
      for (const idx of picked) keep.push(auto[idx]);
    }
    keep.sort((a, b) => a.t - b.t);
    if (keep.length) {
      fs.mkdirSync(path.join(dir, "shots"), { recursive: true });
      let n = 0;
      for (const s of keep) {
        const file = `shots/${n++}.jpg`;
        fs.writeFileSync(path.join(dir, file), s.jpg);
        shots.push({ t: Math.round(s.t), file, ...(s.manual ? { manual: true } : {}) });
      }
    }
    const vision = {
      windowTitle: this.windowTitle,
      windowApp: this.windowApp,
      roster,
      shots,
      speaking: this.buildTimeline().map((iv) => ({ ...iv, name: this.displayForm(iv.name) })),
    };
    fs.writeFileSync(
      path.join(this.store.meetingDir(this.meeting.id), "vision.json"),
      JSON.stringify(vision, null, 1)
    );
    return vision;
  }
}

module.exports = { Watcher, looksLikeName, normalizeName, isNameVariant };
