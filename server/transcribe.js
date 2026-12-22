// Speech to text for one PCM chunk: writes a temp WAV, transcribes it,
// returns cleaned text. Runs are serialized by the caller (recorder.js).
//
// Two engines. transcribe.cpp (config.stt, e.g. Qwen3-ASR) is used when its
// binary and model are installed: it takes a glossary, so names and jargon
// come out right ("ECDSA", not "DCDSA"). whisper-cli is the default and the
// fallback for any chunk the first engine fails on.
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const TMP_DIR = path.join(__dirname, "..", "data", "tmp");

// Whisper hallucinates filler on near-silent audio; drop the known offenders.
// Lines that are entirely a (parenthetical) or [bracketed] sound description
// are never real speech.
const JUNK = [
  /^[([][^)\]]{0,80}[)\]]$/,
  /^\*[^*]{0,80}\*$/,
  /^(thank you\.?|thanks for watching!?|you|okay\.?)$/i, // "Okay." = Qwen3-ASR on silence
];

function wavHeader(numSamples, sampleRate = 16000, channels = 1) {
  const dataSize = numSamples * 2 * channels;
  const b = Buffer.alloc(44);
  b.write("RIFF", 0);
  b.writeUInt32LE(36 + dataSize, 4);
  b.write("WAVE", 8);
  b.write("fmt ", 12);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); // PCM
  b.writeUInt16LE(channels, 22);
  b.writeUInt32LE(sampleRate, 24);
  b.writeUInt32LE(sampleRate * 2 * channels, 28);
  b.writeUInt16LE(2 * channels, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(dataSize, 40);
  return b;
}

function cleanLine(line) {
  const t = line.trim();
  if (!t) return null;
  if (JUNK.some((re) => re.test(t))) return null;
  return t;
}

function run(bin, args, signal) {
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, args, { signal, killSignal: "SIGKILL" });
    let out = "";
    let err = "";
    proc.stdout.setEncoding("utf8"); // a letter can straddle two reads
    proc.stdout.on("data", (d) => (out += d));
    proc.stderr.on("data", (d) => (err += d));
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code !== 0) reject(new Error(`${path.basename(bin)} exit ${code}: ${(err || out).slice(-400)}`));
      else resolve(out);
    });
  });
}

function sttInstalled(config) {
  const s = config.stt || {};
  return !!(s.bin && s.model && fs.existsSync(s.bin) && fs.existsSync(s.model));
}

// The glossary for one meeting: the user's own terms (config.vocabulary),
// then what this meeting already knows — its title, the invite's people, the
// names put on speakers. Earlier terms win when the list is capped.
function vocabularyFor(meta, config) {
  const terms = [...(config.vocabulary || [])];
  if (meta) {
    if (meta.titleSource && meta.titleSource !== "default") terms.push(meta.title);
    const cal = meta.calendar;
    if (cal) for (const a of [cal.organizer, ...(cal.attendees || [])]) if (a && a.name) terms.push(a.name);
    for (const name of Object.values(meta.speakers || {})) if (!/^Speaker \d+$/.test(name)) terms.push(name);
  }
  const seen = new Set();
  const out = [];
  for (const t of terms) {
    const clean = String(t || "").replace(/[,\s]+/g, " ").trim();
    if (!clean || clean.length > 60 || seen.has(clean.toLowerCase())) continue;
    seen.add(clean.toLowerCase());
    out.push(clean);
  }
  return out.slice(0, 80);
}

// Qwen3-ASR on silence (or on speech it can't make out) recites the glossary
// it was handed instead of saying nothing — a whole meeting's transcript
// filled with the same term list (2026-12-14). Four or more glossary terms
// back to back with nothing between them is that echo, never speech: cut it.
function stripGlossaryEcho(text, terms) {
  if (!terms || terms.length < 4) return text;
  const alt = [...terms]
    .sort((a, b) => b.length - a.length)
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "[\\s,]+"))
    .join("|");
  const echo = new RegExp(`(?:(?<![\\w-])(?:${alt})(?![\\w-])[\\s,.;:]*){4,}`, "gi");
  return text.replace(echo, " ").replace(/\s+/g, " ").trim();
}

let warnedStt = 0;
let chunkNo = 0;
// signal: aborting it kills the transcription and rejects.
async function transcribeChunk(pcm, config, terms = [], { signal } = {}) {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  const base = path.join(TMP_DIR, `chunk-${Date.now()}-${process.pid}-${++chunkNo}`);
  const wavPath = base + ".wav";
  const outPath = base + ".txt";
  fs.writeFileSync(wavPath, Buffer.concat([wavHeader(pcm.length / 2), pcm]));

  try {
    let text = null;
    if (sttInstalled(config)) {
      try {
        const args = ["-q", "-l", "en", "-m", config.stt.model, "-o", outPath];
        if (terms.length) args.push("--vocabulary", terms.join(","));
        await run(config.stt.bin, [...args, wavPath], signal);
        text = stripGlossaryEcho(fs.readFileSync(outPath, "utf8"), terms);
      } catch (e) {
        if (signal && signal.aborted) throw e;
        // never lose a chunk to the new engine: whisper takes it
        if (Date.now() - warnedStt > 60000) {
          warnedStt = Date.now();
          console.error(`[stt] ${e.message} — using whisper`);
        }
      }
    }
    if (text === null) {
      text = await run(config.whisperBin, [
        "-m", config.whisperModel,
        "-f", wavPath,
        "-nt",            // no timestamps; we track chunk offsets ourselves
        "--no-prints",
        "-t", String(config.whisperThreads),
      ], signal);
    }
    return text
      .split("\n")
      .map(cleanLine)
      .filter(Boolean)
      .join(" ")
      .trim();
  } finally {
    fs.rmSync(wavPath, { force: true });
    fs.rmSync(outPath, { force: true });
  }
}

module.exports = { transcribeChunk, wavHeader, vocabularyFor, sttInstalled, stripGlossaryEcho };
