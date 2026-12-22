// Wingman's second screen: the page is served only with its token, the ssh
// connection is what keeps it up, and everything goes away with it.
// Run: node test/test_glance.js
const assert = require("assert");
const { EventEmitter } = require("events");
const { PassThrough } = require("stream");
const WebSocket = require("ws");
const { Glance } = require("../server/glance");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const calls = [];
function fakeSsh(cmd, args) {
  const p = new EventEmitter();
  Object.assign(p, { cmd, args, stdin: new PassThrough(), stderr: new PassThrough(), kill() {}, script: "", ended: false });
  p.stdin.on("data", (d) => { p.script += d; });
  p.stdin.on("end", () => { p.ended = true; });
  calls.push(p);
  return p;
}

(async () => {
  let looks = 0;
  let defined = null;
  const g = new Glance({ ssh: "me@there.local", name: "there" }, {
    state: () => ({ title: "Demo", qa: [], topics: [] }),
    act: { define: async (...a) => { defined = a; }, said: async () => "they said hi", look: async () => { looks++; throw new Error("no window"); } },
    run: fakeSsh,
  });
  const seen = [];
  g.on("status", (s) => seen.push(s.status));
  await g.show();
  const ssh = calls[0];
  await sleep(20);
  assert.ok(ssh.args.includes("me@there.local"));
  const [, remote, local] = ssh.args.find((a) => a.startsWith("127.0.0.1:")).match(/^127\.0\.0\.1:(\d+):127\.0\.0\.1:(\d+)$/);
  const url = ssh.script.match(/--app="(http:[^"]+)"/)[1];
  assert.ok(url.includes(`:${remote}/`), "Chrome over there opens the tunnel's end");
  assert.ok(!ssh.args.join(" ").includes(g.token), "the token is not in the process list here");
  assert.strictEqual(g.server.address().address, "127.0.0.1");
  const here = url.replace(remote, local);

  // no token, no page
  const origin = `http://127.0.0.1:${local}`;
  for (const p of ["/", "/glance.js", "/x/said", "/api/meetings"]) assert.strictEqual((await fetch(origin + p)).status, 404, p);
  const bad = new WebSocket(`ws://127.0.0.1:${local}/ws`);
  await new Promise((ok) => bad.on("error", ok));
  assert.strictEqual((await fetch(here)).status, 200);
  assert.strictEqual((await fetch(here + "../server/config.js")).status, 404);
  assert.strictEqual((await fetch(here + "constructor")).status, 404);

  // live feed and buttons
  assert.strictEqual(g.watching(), false);
  const page = new WebSocket(here.replace("http", "ws") + "ws");
  const msgs = [];
  page.on("message", (m) => msgs.push(JSON.parse(m)));
  await new Promise((ok) => page.on("open", ok));
  await sleep(20);
  assert.strictEqual(msgs[0].title, "Demo");
  assert.ok(g.watching());
  assert.strictEqual(g.status, "on");
  g.push();
  await sleep(20);
  assert.strictEqual(msgs.length, 2);
  assert.strictEqual((await (await fetch(here + "said", { method: "POST" })).json()).text, "they said hi");
  const look = await fetch(here + "look", { method: "POST" });
  assert.strictEqual(look.status, 500);
  assert.strictEqual((await look.json()).error, "no window");
  assert.strictEqual(looks, 1);

  await fetch(here + "define", { method: "POST", body: JSON.stringify({ word: "SFI", around: "x" }) });
  assert.deepStrictEqual(defined, ["SFI", "x", false]);
  assert.strictEqual((await fetch(here + "terms.js")).status, 200);

  // the connection drops: said so, tried again
  ssh.stderr.write("ssh: Could not resolve hostname there.local\n");
  await sleep(20);
  ssh.emit("close");
  assert.strictEqual(g.status, "failed");
  assert.match(g.error, /^there: ssh: Could not resolve/);
  // the page's end closing after it must not turn the retry into "closed by hand"
  const retry = g.timer;
  page.close();
  await sleep(50);
  assert.ok(g.wanted && g.timer === retry && !retry._destroyed && (!g.gone || g.gone._destroyed));
  clearTimeout(g.timer);
  g.connect();
  assert.strictEqual(calls.length, 2);
  assert.notStrictEqual(calls[1].args.find((a) => a.startsWith("127.0.0.1:")), ssh.args.find((a) => a.startsWith("127.0.0.1:")));

  // the page's end first, then the connection: still a retry
  const url2 = calls[1].script.match(/--app="(http:[^"]+)"/)[1].replace(/:\d+\//, `:${local}/`);
  const page2 = new WebSocket(url2.replace("http", "ws") + "ws");
  await new Promise((ok) => page2.on("open", ok));
  await sleep(20);
  assert.strictEqual(g.status, "on");
  page2.close();
  await sleep(50);
  assert.ok(g.gone && !g.gone._destroyed, "closed over there: it goes away soon");
  calls[1].emit("close");
  assert.ok(g.gone._destroyed && !g.timer._destroyed);
  clearTimeout(g.timer);
  g.connect();

  // the ✕ over there ends it: connection closed, port closed, no retry
  await fetch(here + "hide", { method: "POST" });
  await sleep(50);
  assert.ok(calls[2].ended);
  calls[2].emit("close");
  assert.strictEqual(g.status, "off");
  assert.strictEqual(g.watching(), false);
  await assert.rejects(fetch(here));
  g.push(); // harmless when off

  // and it can come back, with a new token
  const old = g.token;
  await g.show();
  assert.notStrictEqual(g.token, old);
  assert.strictEqual(calls.length, 4);
  g.hide();
  assert.deepStrictEqual(seen, ["opening", "on", "failed", "on", "failed", "off", "opening", "off"]);
  console.log("glance ok");
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
