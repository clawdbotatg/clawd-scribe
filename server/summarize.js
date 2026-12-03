// Note generation via a local LLM (Ollama's /api/chat, streaming NDJSON).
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
  of what happened: fold relevant points and links into the notes.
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

async function generateNotes({ transcript, userNotes, title, speakers = {}, calendar = null, chat = [] }, config, onToken) {
  const transcriptText = transcript
    .map((s) => {
      const label = speakerLabel(s, speakers);
      return `[${Math.floor(s.t / 60)}:${String(s.t % 60).padStart(2, "0")}]${label ? " " + label + ":" : ""} ${s.text}`;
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

  const res = await fetch(config.llm.url.replace(/\/$/, "") + "/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: config.llm.model,
      stream: true,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: user },
      ],
    }),
  });
  if (!res.ok) {
    throw new Error(`LLM endpoint ${config.llm.url} returned ${res.status}: ${await res.text()}`);
  }

  let full = "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    pending += decoder.decode(value, { stream: true });
    const lines = pending.split("\n");
    pending = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      const tok = obj.message && obj.message.content;
      if (tok) {
        full += tok;
        if (onToken) onToken(tok);
      }
      if (obj.error) throw new Error(obj.error);
    }
  }
  return stripThinking(full).trim();
}

module.exports = { generateNotes };
