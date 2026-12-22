// Note generation via a local LLM: Ollama's /api/chat, or any
// OpenAI-compatible /v1/chat/completions server (llama-server, LM Studio…).
// The endpoint and model come from data/config.json.

const { chatText } = require("./chat");

const SYSTEM_PROMPT = `You are a meeting-notes assistant. You receive a raw, possibly
imperfect machine transcript of a meeting, and optionally the user's own rough notes
typed during the meeting. Produce clean, useful meeting notes in Markdown.

Rules:
- Transcript lines are labeled by speaker. "Me" (or the user's name) is the person
  whose notes these are; attribute commitments and action items to the right people.
- The user's own notes indicate what mattered to them — weave those points in and
  expand them with detail from the transcript.
- Structure: start with a 2-4 sentence "## Summary", then "## Key Points" as bullets,
  then "## Decisions" (omit if none), then "## Action Items" as a checklist with
  owners when identifiable (omit if none).
- Be specific: names, numbers, dates, and commitments from the transcript.
- A calendar invite (attendees, event description) may be included — use it for
  correct name spellings and context about who is who, but the transcript is what
  actually happened: don't assume every invitee attended or that agenda items
  from the description were discussed.
- The meeting's text chat may be included — what people typed during the call
  (links, questions, side comments), with the sender's real name. Treat it as part
  of what happened: fold relevant points and links into the notes. An indented
  "↳" line is a reply to the nearest unindented message above it (several
  ↳ lines in a row all answer that same message, not each other); emoji in [brackets] after a
  message are reactions (👍×6 = six people agreed) — a sign of what the room
  cared about, not content to quote.
- Do not invent content that is not supported by the transcript, chat or notes.
- The transcript may contain recognition errors; silently correct obvious ones.
- Output only the Markdown notes, no preamble.`;

function stripThinking(text) {
  return text.replace(/<think>[\s\S]*?<\/think>/g, "").trimStart();
}

function speakerLabel(seg, speakers) {
  if (seg.who === "me") return speakers.me || "Me";
  if (seg.speaker != null) return speakers[seg.speaker] || `Speaker ${seg.speaker}`;
  return seg.who ? "Them" : "";
}

// One readable line per invitee: "Jane Doe <jane@x.com> (declined)".
function attendeeLine(a) {
  let s = a.name && a.email ? `${a.name} <${a.email}>` : a.name || a.email || "?";
  if (a.me) s += " (me)";
  if (a.status === "declined" || a.status === "tentative") s += ` (${a.status})`;
  return s;
}

// The invite as prompt context. Google Meet descriptions are often HTML blobs
// full of join-info boilerplate — strip tags and cap the length.
function calendarBlock(cal) {
  if (!cal) return "";
  const lines = [`Calendar invite:`, `- Event: ${cal.title}`];
  if (cal.organizer) lines.push(`- Organizer: ${attendeeLine(cal.organizer)}`);
  const att = cal.attendees || [];
  if (att.length) lines.push(`- Invited: ${att.map(attendeeLine).join(", ")}`);
  const desc = (cal.description || "").replace(/<[^>]+>/g, " ").replace(/[ \t]+/g, " ").trim();
  if (desc) lines.push(`- Description: ${desc.slice(0, 1200)}`);
  return lines.join("\n") + "\n\n";
}

// One streamed line -> the text it carries. Handles both wire formats:
// Ollama NDJSON ({"message":{"content"}}) and OpenAI SSE
// (data: {"choices":[{"delta":{"content"}}]}). Thinking tokens ride in
// separate fields on both and are ignored.
function tokenFromLine(line) {
  let t = line.trim();
  if (t.startsWith("data:")) t = t.slice(5).trim();
  if (!t || t === "[DONE]" || t[0] !== "{") return "";
  let obj;
  try {
    obj = JSON.parse(t);
  } catch {
    return "";
  }
  if (obj.error) throw new Error(typeof obj.error === "string" ? obj.error : obj.error.message || JSON.stringify(obj.error));
  if (obj.message) return obj.message.content || "";
  const c = obj.choices && obj.choices[0];
  return (c && c.delta && c.delta.content) || "";
}

// Ollama sizes a model's memory by its context window, and its default window
// is huge on big machines (262k — a 4B model took 42 GB that way). Ask for
// just what this prompt needs: ~3 chars/token, plus room for thinking + notes.
function contextFor(messages) {
  const chars = messages.reduce((n, m) => n + m.content.length, 0);
  return Math.ceil((chars / 3 + 16384) / 8192) * 8192;
}

// Cap on thinking + notes tokens. A 9B model once thought for 40 minutes,
// filled its whole context and wrote nothing (2026-12-10); real notes with
// thinking have needed under 8k.
const MAX_OUT = 12288;

// POST the chat and return the streaming response. Ollama's own API first; a
// server without it (llama-server, LM Studio, mlx_lm.server…) answers 404, so
// fall back to the OpenAI-style route.
async function openStream(llm, messages) {
  const base = llm.url.replace(/\/$/, "").replace(/\/v1$/, "");
  const post = (route, extra) =>
    fetch(base + route, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: llm.model, stream: true, messages, ...extra }),
    });
  let res;
  try {
    // "think": false skips a thinking model's reasoning pass — on a small
    // machine that pass is most of the wait (8 of 9 minutes on an M4 mini).
    const think = typeof llm.think === "boolean";
    res = await post("/api/chat", {
      options: { num_ctx: llm.numCtx || contextFor(messages), num_predict: MAX_OUT },
      ...(think ? { think: llm.think } : {}),
    });
    if (res.status === 404) {
      const alt = await post("/v1/chat/completions",
        { max_tokens: MAX_OUT, ...(think ? { chat_template_kwargs: { enable_thinking: llm.think } } : {}) });
      if (alt.status !== 404) res = alt;
    }
  } catch (e) {
    throw new Error(`LLM endpoint ${llm.url} unreachable: ${(e.cause && e.cause.code) || e.message}`);
  }
  if (!res.ok) {
    throw new Error(`LLM endpoint ${llm.url} returned ${res.status}: ${await res.text()}`);
  }
  return res;
}

async function generateNotes({ transcript, userNotes, title, speakers = {}, calendar = null, chat = [] }, config, onToken) {
  const transcriptText = transcript
    .map((s) => {
      const label = speakerLabel(s, speakers);
      const t = Math.floor(s.t); // iPhone meetings carry fractions
      return `[${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}]${label ? " " + label + ":" : ""} ${s.text}`;
    })
    .join("\n");

  let user = `Meeting title: ${title}\n\n`;
  user += calendarBlock(calendar);
  if (userNotes && userNotes.trim()) {
    user += `My rough notes:\n${userNotes.trim()}\n\n`;
  }
  if (chat && chat.length) {
    user += `Meeting chat (typed during the call):\n${chatText(chat)}\n\n`;
  }
  user += `Transcript:\n${transcriptText}`;

  const messages = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: user },
  ];
  // One full attempt with one model: stream it, return the notes text.
  const ask = async (llm) => {
    const res = await openStream(llm, messages);
    let full = "";
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    for (let done = false; !done; ) {
      const r = await reader.read();
      done = r.done;
      pending += done ? decoder.decode() : decoder.decode(r.value, { stream: true });
      const lines = pending.split("\n");
      pending = done ? "" : lines.pop(); // at the end, a line with no newline still counts
      for (const line of lines) {
        const tok = tokenFromLine(line);
        if (tok) {
          full += tok;
          if (onToken) onToken(tok);
        }
      }
    }
    return stripThinking(full).trim();
  };

  let llm = config.llm;
  let notes;
  try {
    notes = await ask(llm);
  } catch (e) {
    // Main endpoint down or erroring: use the fallback model if one is set.
    if (!config.llm.fallback) throw e;
    console.error(`[notes] ${llm.model} failed (${e.message}) — using fallback ${config.llm.fallback.model}`);
    llm = config.llm.fallback;
    notes = await ask(llm);
  }
  // Nothing came out: the model spent its whole budget thinking. Once more
  // with thinking off; never save an empty page as the notes.
  if (!notes && llm.think !== false) {
    console.error(`[notes] ${llm.model} wrote nothing — retrying with thinking off`);
    notes = await ask({ ...llm, think: false });
  }
  if (!notes) throw new Error(`${llm.model} returned no notes`);
  return notes;
}

module.exports = { speakerLabel, generateNotes, tokenFromLine, contextFor };
