// What Wingman collected can be read and searched over MCP (node test/test_mcp.js).
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

process.env.SCRIBE_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "scribe-mcp-"));
const store = require("../server/store");
const { HANDLERS } = require("../mcp/server");

const m = store.createMeeting("Garden plans");
store.saveMeta({ ...m, status: "done", durationSec: 600 });
store.writeText(m.id, "wingman.json", JSON.stringify({
  on: false, tldr: "They picked a shed.", coveredTo: 570, tokens: 5, mapped: ["zzhash"],
  topics: [{ title: "Shed roof", t: 65, gist: "Tin or tile.", outcome: "tin" }, { title: "Paint", t: 300, gist: null, outcome: null }],
  asks: [{ t: 90, text: "Pick a colour", more: "for the door" }],
  qa: [
    { t: 70, q: "How long does tin last?", a: "About 50 years.", more: "Longer if painted.", state: "checked", url: "https://example.com/tin" },
    { t: 80, q: "Lost one", a: "No answer: off", state: "failed" },
  ],
  todos: [{ id: "a", text: "Buy primer", state: "added" }, { id: "b", text: "Call Bo", state: "offered" }],
  defs: [{ key: "purlin", term: "purlin", text: "A roof beam.", state: "checked" }],
}));
const got = HANDLERS.get_meeting({ id: m.id });
for (const s of ["They picked a shed.", "[1:05] Shed roof: Tin or tile. => tin", "[5:00] Paint\n", "up to 9:30 of 10:00",
  "Pick a colour (for the door)", "About 50 years. Longer if painted. https://example.com/tin", "Buy primer (added", "Call Bo (not answered)", "purlin: A roof beam."])
  assert.ok(got.includes(s), s + "\n" + got);
assert.ok(!/zzhash|Lost one|null|undefined/.test(got), got);
assert.match(HANDLERS.search_meetings({ query: "purlin" }), /matched in wingman/);
console.log("ok: Wingman's notes are in get_meeting and in search");

const plain = store.createMeeting("No wingman");
assert.ok(!HANDLERS.get_meeting({ id: plain.id }).includes("Wingman"));
// saved by an older version, before to-dos and definitions
store.writeText(plain.id, "wingman.json", JSON.stringify({ topics: [{ title: "Old", t: 1 }], qa: [] }));
assert.ok(HANDLERS.get_meeting({ id: plain.id }).includes("[0:01] Old"));
store.writeText(plain.id, "wingman.json", "{broken");
assert.ok(!HANDLERS.get_meeting({ id: plain.id }).includes("Wingman"));
console.log("ok: never on, older and unreadable files are fine");

fs.rmSync(process.env.SCRIBE_DATA, { recursive: true, force: true });
