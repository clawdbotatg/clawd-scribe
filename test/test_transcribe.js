// Speech engines: the glossary, engine choice, and the whisper fallback.
// Stub binaries only — no model is loaded. Run: node test/test_transcribe.js
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { transcribeChunk, vocabularyFor, sttInstalled, stripGlossaryEcho } = require("../server/transcribe");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "scribe-stt-"));
function stub(name, script) {
  const p = path.join(tmp, name);
  fs.writeFileSync(p, "#!/bin/bash\n" + script);
  fs.chmodSync(p, 0o755);
  return p;
}
const ARGS = path.join(tmp, "args");
// transcribe-cli stand-in: logs its args, writes the text to the -o file
const STT = stub("stt", `echo "$@" > ${ARGS}; while [ $# -gt 0 ]; do [ "$1" = "-o" ] && echo "new engine text" > "$2"; shift; done`);
const STT_BAD = stub("stt-bad", "echo boom >&2; exit 3");
const WHISPER = stub("whisper", 'echo " whisper text"; echo "(silence)"');
const MODEL = path.join(tmp, "model.gguf");
fs.writeFileSync(MODEL, "x");
const pcm = Buffer.alloc(3200);
const base = { whisperBin: WHISPER, whisperModel: "w.bin", whisperThreads: 1 };

(async () => {
  // glossary: user terms first, then title / invitees / named speakers; deduped
  const meta = {
    title: "Clear Signing Sync", titleSource: "calendar",
    calendar: { organizer: { name: "Ana Ruiz" }, attendees: [{ name: "Bo Chen" }, { email: "x@y.z" }, { name: "ana ruiz" }] },
    speakers: { 1: "Speaker 1", 2: "Cy Okafor" },
  };
  assert.deepStrictEqual(vocabularyFor(meta, { vocabulary: ["ECDSA", "a, b"] }),
    ["ECDSA", "a b", "Clear Signing Sync", "Ana Ruiz", "Bo Chen", "Cy Okafor"]);
  assert.deepStrictEqual(vocabularyFor({ title: "Meeting 12/10", titleSource: "default" }, {}), []);
  assert.deepStrictEqual(vocabularyFor(null, { vocabulary: ["x"] }), ["x"]);

  // not installed -> whisper, junk lines dropped
  assert.strictEqual(sttInstalled(base), false);
  assert.strictEqual(await transcribeChunk(pcm, base), "whisper text");

  // installed -> new engine, glossary passed
  const cfg = { ...base, stt: { bin: STT, model: MODEL } };
  assert.strictEqual(sttInstalled(cfg), true);
  assert.strictEqual(await transcribeChunk(pcm, cfg, ["ECDSA", "Bo Chen"]), "new engine text");
  assert.match(fs.readFileSync(ARGS, "utf8"), /--vocabulary ECDSA,Bo Chen/);
  await transcribeChunk(pcm, cfg);
  assert.doesNotMatch(fs.readFileSync(ARGS, "utf8"), /--vocabulary/);

  // the engine reciting its glossary on silence is cut; real speech that
  // happens to use a few terms is kept
  const g = ["ECDSA", "Bo Chen", "clear signing", "Zama", "Devcon"];
  assert.strictEqual(stripGlossaryEcho("ECDSA Bo Chen clear signing Zama Devcon", g), "");
  assert.strictEqual(stripGlossaryEcho("Right. ECDSA, Bo Chen, clear signing, Zama.\nNext item.", g), "Right. Next item.");
  assert.strictEqual(stripGlossaryEcho("Bo Chen showed clear signing with ECDSA at Devcon.", g), "Bo Chen showed clear signing with ECDSA at Devcon.");
  assert.strictEqual(stripGlossaryEcho("ECDSA Zama Devcon", g), "ECDSA Zama Devcon");

  // new engine fails -> whisper takes the chunk
  assert.strictEqual(await transcribeChunk(pcm, { ...base, stt: { bin: STT_BAD, model: MODEL } }), "whisper text");

  // no temp files left behind
  const left = fs.readdirSync(path.join(__dirname, "..", "data", "tmp")).filter((f) => f.includes(`-${process.pid}.`));
  assert.deepStrictEqual(left, []);
  console.log("test_transcribe: ok");
})().catch((e) => { console.error(e); process.exit(1); });
