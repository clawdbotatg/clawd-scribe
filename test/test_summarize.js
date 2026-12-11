// Notes: both wire formats, the 404 fallback route, the fallback model, and
// the Ollama context sizing. Run: node test/test_summarize.js
const assert = require("assert");
const http = require("http");
const { generateNotes, tokenFromLine, contextFor } = require("../server/summarize");

function serve(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => handler(req, res, body ? JSON.parse(body) : {}));
    });
    srv.listen(0, "127.0.0.1", () => resolve({ srv, url: `http://127.0.0.1:${srv.address().port}` }));
  });
}

const input = { transcript: [{ t: 5, who: "me", text: "hello there" }], userNotes: "", title: "T" };

(async () => {
  // line parsing
  assert.strictEqual(tokenFromLine('{"message":{"content":"a"}}'), "a");
  assert.strictEqual(tokenFromLine('{"message":{"thinking":"hmm","content":""}}'), "");
  assert.strictEqual(tokenFromLine('data: {"choices":[{"delta":{"content":"b"}}]}'), "b");
  assert.strictEqual(tokenFromLine('data: {"choices":[{"delta":{"reasoning_content":"hmm"}}]}'), "");
  assert.strictEqual(tokenFromLine("data: [DONE]"), "");
  assert.throws(() => tokenFromLine('{"error":"boom"}'), /boom/);

  // context is sized to the prompt, in 8k steps
  assert.strictEqual(contextFor([{ content: "x".repeat(300) }]), 24576);
  assert.strictEqual(contextFor([{ content: "x".repeat(90000) }]), 49152);

  // Ollama: NDJSON, and num_ctx rides along
  let seen;
  const ollama = await serve((req, res, body) => {
    seen = { url: req.url, body };
    res.end('{"message":{"content":"<think>x</think>## Sum"}}\n{"message":{"content":"mary"}}\n');
  });
  assert.strictEqual(await generateNotes(input, { llm: { url: ollama.url, model: "m" } }), "## Summary");
  assert.strictEqual(seen.url, "/api/chat");
  assert.strictEqual(seen.body.options.num_ctx, 24576);
  assert.ok(!("think" in seen.body)); // unset = the model's own default
  await generateNotes(input, { llm: { url: ollama.url, model: "m", think: false } });
  assert.strictEqual(seen.body.think, false);

  // OpenAI-style server: /api/chat is 404, SSE on /v1/chat/completions
  const oai = await serve((req, res) => {
    if (req.url !== "/v1/chat/completions") { res.statusCode = 404; return res.end("nope"); }
    res.end('data: {"choices":[{"delta":{"content":"## No"}}]}\n\ndata: {"choices":[{"delta":{"content":"tes"}}]}\n\ndata: [DONE]\n\n');
  });
  const toks = [];
  assert.strictEqual(await generateNotes(input, { llm: { url: oai.url + "/v1/", model: "m" } }, (t) => toks.push(t)), "## Notes");
  assert.deepStrictEqual(toks, ["## No", "tes"]);

  // main endpoint down -> fallback model
  const dead = "http://127.0.0.1:1";
  assert.strictEqual(
    await generateNotes(input, { llm: { url: dead, model: "big", fallback: { url: ollama.url, model: "small" } } }),
    "## Summary");
  assert.strictEqual(seen.body.model, "small");
  await assert.rejects(generateNotes(input, { llm: { url: dead, model: "big" } }), /unreachable/);

  // all thinking, no notes -> one retry with thinking off; still nothing -> error
  const calls = [];
  const thinker = await serve((req, res, body) => {
    calls.push(body.think);
    res.end(body.think === false ? '{"message":{"content":"## Ok"}}\n' : '{"message":{"thinking":"hmm","content":""}}\n');
  });
  assert.strictEqual(await generateNotes(input, { llm: { url: thinker.url, model: "m" } }), "## Ok");
  assert.deepStrictEqual(calls, [undefined, false]);
  assert.strictEqual(seen.body.options.num_predict, 12288);
  const mute = await serve((req, res) => res.end('{"message":{"content":""}}\n'));
  await assert.rejects(generateNotes(input, { llm: { url: mute.url, model: "m", think: false } }), /returned no notes/);
  thinker.srv.close(); mute.srv.close();

  ollama.srv.close(); oai.srv.close();
  console.log("test_summarize: ok");
})().catch((e) => { console.error(e); process.exit(1); });
