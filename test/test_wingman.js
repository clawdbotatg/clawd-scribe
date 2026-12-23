// Claude Wingman: which plan pays, moving to the next when one runs out, and
// what is sent, shown and stopped. No network: a fake `claude` and fake usage.
// Run: node test/test_wingman.js
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wingman-"));
process.env.SCRIBE_DATA = dir;
const { ClaudePool, pickAccount, readTokens } = require("../server/claude");
const { Wingman, calledRe, partialQuestions, parseClock, parseJson } = require("../server/wingman");
const store = require("../server/store");
const { splitTerms } = require("../web/terms");

const now = Date.now();
const H = 3600;
const at = (h) => Math.round(now / 1000) + h * H;
const acct = (name, used5, used7, resetH, extra = {}) => ({
  name, windows: { "5h": { used: used5, reset: at(2) }, "7d": { used: used7, reset: at(resetH) } }, ...extra,
});
const pick = (list, cur) => (pickAccount(list, cur, now) || {}).name;
const until = async (fn, what) => {
  for (let i = 0; i < 200; i++) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail("never happened: " + what);
};

(async () => {
  // soonest weekly reset wins, not the emptiest plan
  assert.strictEqual(pick([acct("a", 0, 0.1, 100), acct("b", 0, 0.8, 10)]), "b");
  // under 3% left on either window: not picked fresh…
  assert.strictEqual(pick([acct("a", 0, 0.1, 100), acct("b", 0, 0.98, 10)]), "a");
  assert.strictEqual(pick([acct("a", 0, 0.1, 100), acct("b", 0.98, 0.1, 10)]), "a");
  // …but the one in use is kept down to its last 1%, then left
  assert.strictEqual(pick([acct("a", 0, 0.1, 100), acct("b", 0, 0.98, 10)], "b"), "b");
  assert.strictEqual(pick([acct("a", 0, 0.1, 100), acct("b", 0, 0.99, 10)], "b"), "a");
  // signed out or refused plans are skipped; a window past its reset is empty
  assert.strictEqual(pick([acct("a", 0, 0.1, 100), acct("b", 0, 0, 10, { dead: true })]), "a");
  assert.strictEqual(pick([acct("a", 0, 0.1, 100), acct("b", 0, 0, 10, { walledUntil: now + 1e6 })]), "a");
  assert.strictEqual(pick([acct("a", 0, 1, -1), acct("b", 0, 1, 5)]), "a");
  // all nearly full: the least full. All full: none.
  assert.strictEqual(pick([acct("a", 0, 0.985, 5), acct("b", 0, 0.975, 50)]), "b");
  assert.strictEqual(pick([acct("a", 0, 1, 5), acct("b", 1, 0.5, 5)]), undefined);

  // the last 1% is never spent, even with nothing else left
  assert.strictEqual(pick([acct("a", 0, 0.995, 5), acct("b", 0, 0.999, 50)]), undefined);

  // a fake `claude`: plan "one" is used up, "two" is signed out, "three" works
  const tokens = path.join(dir, "tokens.env");
  fs.writeFileSync(tokens, "OTHER=x\nCLAUDE_TOKEN_ONE=t1\nCLAUDE_TOKEN_TWO='t2'\nCLAUDE_WATCH_NO=t9\nCLAUDE_TOKEN_THREE_B=t3\n");
  assert.deepStrictEqual(readTokens(tokens).map((t) => t.name), ["one", "two", "three-b"]);
  assert.deepStrictEqual(readTokens(null), []);
  const bin = path.join(dir, "claude");
  const log = path.join(dir, "log");
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require("fs");
const t = process.env.CLAUDE_CODE_OAUTH_TOKEN;
const input = fs.readFileSync(0, "utf8");
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ t, argv: process.argv.slice(2), input, key: process.env.ANTHROPIC_API_KEY || null }) + "\\n");
const out = (o) => console.log(JSON.stringify(o));
if (t === "t1") { out({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: ${at(3)} } }); out({ type: "result", is_error: true, result: "You've hit your weekly limit" }); process.exit(1); }
if (t === "t2") { out({ type: "result", is_error: true, result: "Not logged in · Please run /login" }); process.exit(1); }
out({ type: "rate_limit_event", rate_limit_info: { status: "allowed", unifiedWindows: { seven_day: { utilization: 0.4, resetsAt: ${at(9)} } } } });
out({ type: "result", is_error: false, result: "hello", usage: { input_tokens: 5, output_tokens: 7 } });
`, { mode: 0o755 });
  process.env.ANTHROPIC_API_KEY = "would-bill-the-api";
  const quota = { t1: 1, t2: 2, t3: 3 };
  const pool = new ClaudePool({ tokensFile: tokens, claudeBin: bin }, dir, {
    usage: async (t) => ({ dead: false, windows: { "7d": { used: 0.1, reset: at(quota[t]) } } }),
  });
  const r = await pool.ask({ model: "m", system: "s", prompt: "secret words" });
  assert.strictEqual(r.text, "hello");
  assert.strictEqual(r.tokens, 12);
  const calls = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepStrictEqual(calls.map((c) => c.t), ["t1", "t2", "t3"], "each full/signed-out plan is tried once, then the next");
  for (const c of calls) {
    assert.ok(!c.argv.join(" ").includes("secret words") && !c.argv.join(" ").includes(c.t), "no transcript or token on the command line");
    assert.strictEqual(c.key, null);
  }
  assert.strictEqual(pool.accounts[2].windows["7d"].used, 0.4, "each reply updates how full the plan is");
  await pool.ask({ model: "m", system: "s", prompt: "x" });
  assert.strictEqual(fs.readFileSync(log, "utf8").trim().split("\n").length, 4, "later questions go straight to the working plan");

  // questions asked together at the start all wait for the usage check
  const early = new ClaudePool({ tokensFile: tokens, claudeBin: bin }, dir, {
    usage: async (t) => {
      await new Promise((r) => setTimeout(r, 30));
      return { dead: false, windows: { "7d": { used: 0.1, reset: at(t === "t3" ? 1 : 50) } } };
    },
  });
  await Promise.all([early.ask({ model: "m", system: "s", prompt: "x" }), early.ask({ model: "m", system: "s", prompt: "y" })]);
  assert.deepStrictEqual(fs.readFileSync(log, "utf8").trim().split("\n").slice(4).map((l) => JSON.parse(l).t), ["t3", "t3"]);

  // turned off while the first usage check is still running: nothing launches
  let usageDone;
  const late = new ClaudePool({ tokensFile: tokens, claudeBin: bin }, dir, {
    usage: () => new Promise((r) => (usageDone = () => r({ dead: false, windows: null }), setTimeout(usageDone, 40))),
  });
  const before = fs.readFileSync(log, "utf8").length;
  const pending = late.ask({ model: "m", system: "s", prompt: "must not leave" });
  late.stop();
  await assert.rejects(pending, /stopped/);
  assert.strictEqual(fs.readFileSync(log, "utf8").length, before);

  // `claude` gone for a moment (it updates itself): waited out, not an error
  const away = new ClaudePool({ tokensFile: tokens, claudeBin: path.join(dir, "claude-new") }, dir, {
    usage: async (t) => ({ dead: false, windows: { "7d": { used: 0.1, reset: at(t === "t3" ? 1 : 50) } } }),
  });
  away.missingWait = 60;
  setTimeout(() => fs.symlinkSync(bin, path.join(dir, "claude-new")), 90);
  assert.strictEqual((await away.ask({ model: "m", system: "s", prompt: "x" })).text, "hello");

  // web use is read from what it did, not from what it says
  const used = (name) => JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name }] } }) + "\n" +
    JSON.stringify({ type: "result", result: "ok" });
  assert.strictEqual(pool.read({}, used("WebSearch"), "", null).searched, true);
  assert.strictEqual(pool.read({}, JSON.stringify({ type: "result", result: "I searched" }), "", null).searched, false);

  assert.strictEqual(parseClock("1:02:03", 0), 3723);
  assert.strictEqual(parseClock("soon", 7), 7);
  assert.deepStrictEqual(parseJson('```json\n{"a":1}\n```'), { a: 1 });

  // questions are read out of a reply that is still being written
  const reply = '{"questions":[{"q":"What is \\"X\\"?","a":"It is a \\u00e9 thing."}]}';
  assert.deepStrictEqual(partialQuestions(reply.slice(0, 25)), []);
  assert.deepStrictEqual(partialQuestions(reply.slice(0, reply.indexOf(" is a"))), [{ q: 'What is "X"?', a: "It" }]);
  assert.deepStrictEqual(partialQuestions(reply), [{ q: 'What is "X"?', a: "It is a \u00e9 thing." }]);

  // the wingman itself, on scripted replies
  const m = store.createMeeting("Test call");
  const seg = (t, text, who = "them") => {
    const s = { t, end: t + 10, who, text };
    store.appendTranscript(m.id, s);
    return s;
  };
  seg(0, "We start with the budget.");
  const gone = seg(10, "A line the user deletes.");
  store.deleteSegment(m.id, gone);
  const sent = [];
  let topics = [{ title: "Budget", t: "0:00", gist: "g1", outcome: null }];
  let hold = null;
  const fake = {
    stopped: 0,
    stop() { this.stopped++; },
    async ask(o) {
      sent.push(o);
      let j;
      if (/running outline/.test(o.system)) j = { tldr: "tl", topics };
      else if (/glance at a panel/.test(o.system)) j = { topic: "Budget", now: "n", ask: "null", changed: false };
      else if (/listen to a live call/.test(o.system)) j = { questions: /1271/.test(o.prompt.split("NEW lines:")[1]) ? [{ q: "What is EIP-1271?", a: "quick" }] : [] };
      else if (/^Answer a factual/.test(o.system)) { if (hold) await hold; return { text: "careful https://example.org/x", tokens: 1 }; }
      else if (/^Settle/.test(o.system)) j = { wrong: true, a: "final", url: "javascript:alert(1)" };
      else return { text: "they said hi", tokens: 1 };
      return { text: JSON.stringify(j), tokens: 1 };
    },
  };
  const w = new Wingman(m.id, { wingman: { fast: "F", smart: "S" } }, { store, pool: fake, flush: async () => {}, watched: () => true, look: async () => Buffer.from("jpeg") });
  w.start();
  await until(() => w.data.topics.length && w.data.now, "first passes");
  assert.ok(sent.some((o) => o.prompt.includes("We start with the budget")), "turned on mid-call: the earlier part is covered");
  assert.ok(!sent.some((o) => o.prompt.includes("user deletes")), "deleted lines are never sent");
  assert.strictEqual(w.data.ask, null);

  // finished topics are frozen; the open one can change
  topics = [{ title: "Budget cuts", t: "9:99", gist: "g2", outcome: "cut it" }, { title: "Hiring", t: "0:30", gist: "h" }];
  w.toMap.push(seg(30, "Now hiring."));
  await w.passTopics();
  topics = [{ title: "Hiring", t: "0:30", gist: "h2" }];
  w.toMap.push(seg(50, "Two roles."));
  await w.passTopics();
  assert.deepStrictEqual(w.data.topics.map((t) => [t.title, t.t, t.gist]), [["Budget cuts", 0, "g2"], ["Hiring", 30, "h2"]]);
  // a failed pass keeps its lines for the next one
  const ask = fake.ask;
  fake.ask = async () => ({ text: "not json" });
  w.toMap.push(seg(60, "Kept."));
  await assert.rejects(w.passTopics());
  assert.strictEqual(w.toMap.length, 1);
  // same for lines waiting to be checked for questions
  w.toSpot.push(seg(65, "Asked during an outage?"));
  await assert.rejects(w.spot());
  assert.strictEqual(w.toSpot.length, 1);
  assert.ok(w.spotAfter > Date.now(), "retried after a pause, not in a loop");
  w.spotAfter = 0;
  fake.ask = ask;

  // a question: quick answer at once, the checked one replaces it
  let release;
  hold = new Promise((r) => (release = r));
  w.onSegment(seg(70, "What is EIP 1271 again?"));
  await until(() => w.data.qa.length, "question spotted");
  assert.deepStrictEqual([w.data.qa[0].a, w.data.qa[0].state], ["quick", "checking"]);
  release();
  await until(() => w.data.qa[0].state === "checked", "answer checked");
  assert.deepStrictEqual([w.data.qa[0].a, w.data.qa[0].wrong, w.data.qa[0].url], ["final", true, null], "only a real web link is kept");
  const settle = sent.find((o) => /^Settle/.test(o.system));
  assert.ok(settle.prompt.includes("quick") && settle.prompt.includes("careful"));
  const search = sent.find((o) => o.web);
  assert.ok(search.prompt.includes("Hiring") && !search.prompt.includes("We start with the budget"), "the web agent gets the topic and last lines, not the whole call");
  assert.strictEqual(sent.filter((o) => o.web).length, 1);
  w.onSegment(seg(80, "Yes, 1271."));
  await until(() => !w.busy.spot && !w.toSpot.length, "second look");
  assert.strictEqual(w.data.qa.length, 1, "the same question is listed once");
  assert.strictEqual(await w.said(), "they said hi");

  // rough text: only looked at when what is new in it may be a question, never
  // kept as a line, and dropped once the full line is in
  const spots = () => sent.filter((o) => /listen to a live call/.test(o.system)).length;
  let n0 = spots();
  w.onQuick({ t: 82, who: "them", text: "We ship on Monday." });
  assert.strictEqual(spots(), n0);
  w.onQuick({ t: 82, who: "them", text: "We ship on Monday. What is a nonce?" });
  await until(() => spots() === n0 + 1 && !w.busy.spot, "rough question looked at");
  w.onQuick({ t: 82, who: "them", text: "We ship on Monday. What is a nonce? Fine." });
  assert.strictEqual(spots(), n0 + 1, "the same question is not looked at twice");
  assert.ok(!w.toMap.some((s) => /nonce/.test(s.text)));
  assert.ok(!store.getTranscript(m.id).some((s) => /nonce/.test(s.text)));

  // somebody asks the user something: the "now" line doesn't wait its 25 s
  const nows = () => sent.filter((o) => /glance at a panel/.test(o.system));
  const n1 = nows().length;
  w.lastNow = Date.now() - 9000;
  w.newForNow = false;
  w.onQuick({ t: 85, who: "them", text: "Can you send the login by Friday" });
  await until(() => nows().length === n1 + 1 && !w.busy.now, "ask picked up early");
  assert.ok(nows().pop().prompt.includes("login by Friday"));

  // an ask goes when hidden, replaced or its time is up; settled only dims it
  w.setAsk("Pick a venue", "Two options.");
  const ask1 = w.data.ask;
  w.setAsk(null, null);
  assert.ok(w.data.ask === ask1 && ask1.settled && ask1.until > Date.now() + 80e3);
  const up1 = ask1.until;
  w.setAsk("Pick a venue", null);
  assert.deepStrictEqual([ask1.until, ask1.settled, ask1.more], [up1, false, "Two options."], "asked again: open again, same time left");
  w.hideAsk("someotherid");
  assert.strictEqual(ask1.hidden, false);
  w.hideAsk(ask1.id);
  w.setAsk("Pick a venue", "Two options.");
  assert.strictEqual(w.data.ask.hidden, true, "a hidden ask doesn't come back");
  w.setAsk("Sign the form", null);
  assert.deepStrictEqual([w.data.ask.text, w.data.ask.hidden], ["Sign the form", false]);
  assert.deepStrictEqual(w.data.asks.map((x) => x.text), ["Pick a venue", "Sign the form"], "every ask is kept once");
  w.data.ask.until = Date.now() - 1;
  w.tick();
  w.setAsk("Sign the form", null);
  assert.strictEqual(w.data.ask.hidden, true, "gone when its time is up, and stays gone");

  const plain2 = fake.ask;
  // called by name: looked at right away; talking about Austinites isn't that
  w.names = ["Austin Example"];
  w.called = calledRe(w.names);
  for (const t of ["Austin, thoughts?", "So AUSTIN what now", "what do you think"]) assert.ok(w.called.test(t), t);
  for (const t of ["Austinites agree", "I think so", "Example park"]) assert.ok(!w.called.test(t), t);
  assert.ok(calledRe([]).test("your take?") && !calledRe([]).test("hello"));
  const n2 = nows().length;
  w.lastNow = Date.now() - 3000;
  w.newForNow = w.nowSoon = false;
  w.onQuick({ t: 87, who: "them", text: "Okay. Austin what do you think" });
  await until(() => nows().length === n2 + 1 && !w.busy.now, "called by name");
  assert.ok(nows().pop().prompt.includes("called Austin Example"));

  // a tapped word: quick, then checked; a second tap costs nothing
  let slow;
  fake.ask = async (o) => {
    if (!/taps a word/.test(o.system)) return plain2.call(fake, o);
    sent.push(o);
    if (!o.web) { o.onText("Quick"); return { text: "Quick meaning.", tokens: 1 }; }
    await new Promise((r) => (slow = r));
    return { text: "Right meaning.\nhttps://example.org/sfi", tokens: 1, searched: true };
  };
  const looking = w.define("SFI", "They will SFI it");
  await until(() => slow && w.data.defs[0].text === "Quick meaning.", "quick definition");
  slow();
  await looking;
  assert.deepStrictEqual(w.data.defs, [{ key: "sfi", term: "SFI", text: "Right meaning.", state: "checked", url: "https://example.org/sfi", searched: true }]);
  let n3 = sent.length;
  await w.define("sfi", "");
  assert.strictEqual(sent.length, n3);
  // say more: only when asked for, and once
  fake.ask = async (o) => { sent.push(o); return { text: "Longer.\nhttps://example.org/more", tokens: 1 }; };
  await w.defineMore("nope", "");
  assert.strictEqual(sent.length, n3);
  await w.defineMore("SFI", "");
  await w.defineMore("SFI", "");
  assert.strictEqual(sent.length, n3 + 1);
  assert.ok(sent.pop().prompt.includes("they read: Right meaning."));
  assert.deepStrictEqual([w.data.defs[0].more, w.data.defs[0].moreState, w.data.defs[0].text], ["Longer.", "done", "Right meaning."]);
  fake.ask = async () => { throw new Error("down"); };
  await w.define("CFI", "");
  assert.strictEqual(w.data.defs[1].state, "failed");
  fake.ask = plain2;
  w.addTerms(["blob", "Blob", "", 4]);
  assert.deepStrictEqual(w.data.terms, ["blob"]);
  const marked = (t, l) => splitTerms(t, l).filter((p) => p.term).map((p) => p.text);
  assert.deepStrictEqual(marked("We SFI EIP-7702 and ERC 4337, OK? MetaMask says two EOAs fit.", []), ["SFI", "EIP-7702", "ERC 4337", "MetaMask", "EOA"]);
  assert.deepStrictEqual(marked("Finality and state growth (C++).", ["state", "state growth", "c++"]), ["state growth", "C++"]);
  assert.strictEqual(splitTerms("A <b> SFI", []).map((p) => p.text).join(""), "A <b> SFI");

  // the user's own question, with and without a picture
  await w.askOwn("What is slide 2 about?", true);
  const own = w.data.qa[w.data.qa.length - 1];
  assert.deepStrictEqual([own.q, own.a, own.state, own.look], ["What is slide 2 about?", "they said hi", "asked", true]);
  assert.strictEqual(String(sent[sent.length - 1].image), "jpeg");
  await w.askOwn("And the budget?", false);
  assert.strictEqual(sent[sent.length - 1].image, null);
  await assert.rejects(w.askOwn("  ", false), /type a question/);

  // to-dos: offered from rough text at once, added only on a yes
  const added = [];
  let broken = false;
  w.addTodo = async (t) => { if (broken) throw new Error("no net"); added.push(t); };
  const plain = fake.ask;
  let offer = ["post reply to Jack"];
  fake.ask = async (o) => /to-do list/.test(o.system) ? (sent.push(o), { text: JSON.stringify({ todos: offer }), tokens: 1 }) : plain.call(fake, o);
  w.onQuick({ t: 86, who: "me", text: "I will post a reply to Jack" });
  await until(() => w.data.todos.length === 1 && !w.busy.todos, "to-do offered");
  assert.ok(sent.filter((o) => /to-do list/.test(o.system)).pop().prompt.split("NEW lines:")[1].includes("Me: I will post"));
  assert.deepStrictEqual(added, []);
  offer = ["Post reply to Jack", "-send Ann the deck", { x: 1 }];
  await w.passTodos();
  assert.deepStrictEqual(w.data.todos.map((x) => x.text), ["post reply to Jack", "send Ann the deck"]);
  const [jack, ann] = w.data.todos;
  await Promise.all([w.answerTodo(jack.id, true), w.answerTodo(jack.id, true)]);
  assert.deepStrictEqual([added, jack.state], [["post reply to Jack"], "added"], "two taps add it once");
  broken = true;
  await assert.rejects(w.answerTodo(ann.id, true), /no net/);
  assert.strictEqual(ann.state, "offered", "a failed add can be tried again");
  await w.answerTodo(ann.id, false);
  assert.deepStrictEqual([ann.state, added.length], ["no", 1]);
  await assert.rejects(w.answerTodo("nope", true), /gone/);
  fake.ask = plain;

  // a renamed user is still "Me" to the prompts
  store.saveMeta({ ...store.getMeta(m.id), speakers: { me: "Sam" } });
  assert.match(w.lines([{ t: 1, who: "me", text: "hi" }]), /Me \(Sam\): hi/);
  // in a phone recording the user is one of the voices; the others keep their number
  store.saveMeta({ ...store.getMeta(m.id), speakers: { me: "Sam", 1: "Sam", 2: "Speaker 2" } });
  assert.strictEqual(w.lines([{ t: 1, who: "them", speaker: 1, self: true, text: "hi" }, { t: 2, who: "them", speaker: 2, text: "yo" }, { t: 3, who: "them", text: "hm" }]),
    "[0:01] Me (Sam): hi\n[0:02] Speaker 2: yo\n[0:03] Them: hm");

  // off and on again while a to-do is being added and a question is open: the
  // new one gets the result, the old one saves nothing more
  let added1;
  w.addTodo = () => new Promise((r) => (added1 = r));
  ann.state = "offered";
  const adding = w.answerTodo(ann.id, true);
  fake.ask = () => new Promise((r, bad) => setTimeout(() => bad(new Error("stopped")), 30));
  const asking = assert.rejects(w.askOwn("Still there?", false));
  await until(() => w.data.qa.some((x) => x.state === "asking"), "own question asked");

  // off means off
  let offs = 0;
  w.on("off", () => offs++);
  w.stop();
  assert.strictEqual(offs, 1);
  const next = new Wingman(m.id, { wingman: { fast: "F", smart: "S" } }, { store, pool: { stop() {}, ask: () => new Promise(() => {}) }, flush: async () => {}, watched: () => false });
  w.live = () => next;
  next.on_ = true;
  next.push();
  added1();
  await adding;
  await asking;
  const kept = JSON.parse(store.readText(m.id, "wingman.json"));
  assert.deepStrictEqual([kept.on, kept.todos.find((x) => x.id === ann.id).state, kept.qa.at(-1).state], [true, "added", "failed"]);
  next.on_ = false;
  w.push();
  fake.ask = plain;
  assert.strictEqual(fake.stopped, 1);
  const n = sent.length;
  w.onSegment(seg(90, "Private."));
  await assert.rejects(w.said());
  await new Promise((r) => setTimeout(r, 50));
  assert.strictEqual(sent.length, n, "nothing is sent after it is turned off");
  assert.strictEqual(JSON.parse(store.readText(m.id, "wingman.json")).on, false);

  // on again in the same call: the token count goes on, and only lines the
  // outline hasn't read are pending, even one that starts at the same second
  seg(50, "Same second, other channel.", "me");
  const again = new Wingman(m.id, { wingman: { fast: "F", smart: "S" } }, { store, pool: { stop() {}, ask: () => new Promise(() => {}) }, flush: async () => {}, watched: () => false });
  assert.strictEqual(again.tokens, w.tokens);
  assert.ok(again.tokens > 0);
  const waiting = store.getTranscript(m.id).filter((s) => !again.mapped.has(require("crypto").createHash("sha1").update(`${s.t}|${s.who}|${s.text}`).digest("hex").slice(0, 12))).map((s) => s.text);
  assert.ok(waiting.includes("Same second, other channel.") && !waiting.includes("Two roles."));
  // so does being on for 2 hours; a new call starts from zero
  const fresh = new Wingman(store.createMeeting("Next call").id, { wingman: { fast: "F", smart: "S" } }, { store, pool: { stop() {}, ask: () => new Promise(() => {}) }, flush: async () => {}, watched: () => false });
  assert.strictEqual(fresh.tokens, 0);
  fresh.start();
  fresh.onSince = Date.now() - 119 * 60e3;
  fresh.tick();
  assert.strictEqual(fresh.on_, true);
  fresh.onSince = Date.now() - 121 * 60e3;
  fresh.tick();
  assert.strictEqual(fresh.on_, false);
  assert.match(fresh.data.error, /2 hours/);

  // the token limit turns everything off, not only itself
  again.on_ = true;
  again.tokens = 13e6;
  again.pool.ask = async () => ({ text: "x", tokens: 1 });
  let limit = null;
  again.on("off", () => (limit = again.data.error));
  await again.ask("S", "s", "p");
  assert.match(limit, /token limit/);
  assert.strictEqual(again.on_, false);
  assert.throws(() => again.start(), /token limit/);

  fs.rmSync(dir, { recursive: true, force: true });
  console.log("test_wingman: ok");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
