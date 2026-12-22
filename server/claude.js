// Claude through the user's own subscriptions: one `claude -p` per question.
// Tokens (`claude setup-token`) are read from config.wingman.tokensFile, lines
// of CLAUDE_TOKEN_<NAME>=…, and are never copied, logged or put on a command line.
//
// Never spends a plan's last 1%. Which plan pays: the one with room left whose week resets soonest (what it
// has left is lost at the reset). Picked again for every question, so a plan
// running out mid-call just means the next question goes to another one.
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const START_BELOW = 0.97; // a plan we aren't on needs 3% left to be picked
const LEAVE_AT = 0.99; // the plan we are on is used down to its last 1%
const USAGE_TTL = 5 * 60e3;

function readTokens(file) {
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return [...text.matchAll(/^(?:export\s+)?CLAUDE_TOKEN_(\w+)=["']?([^\s"']+)/gm)].map((m) => ({
    name: m[1].toLowerCase().replace(/_/g, "-"),
    token: m[2],
  }));
}

function resolveClaudeBin() {
  const candidates = [
    path.join(os.homedir(), ".local/bin/claude"),
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/claude",
  ];
  return candidates.find((p) => fs.existsSync(p)) || "claude";
}

// windows: { "5h": { used: 0-1, reset: epoch seconds }, "7d": … }. A window
// past its reset is empty again.
function usedNow(acct, now) {
  let used = 0;
  for (const w of Object.values(acct.windows || {})) {
    if (!w.reset || w.reset * 1000 > now) used = Math.max(used, w.used);
  }
  return used;
}

function pickAccount(accounts, current, now = Date.now()) {
  const reset = (a) => (a.windows && a.windows["7d"] && a.windows["7d"].reset) || Infinity;
  const order = (x, y) => (reset(x) === reset(y) ? usedNow(x, now) - usedNow(y, now) : reset(x) - reset(y));
  const open = accounts.filter((a) => !a.dead && !(a.walledUntil > now));
  const room = open.filter((a) => a.windows && usedNow(a, now) < (a.name === current ? LEAVE_AT : START_BELOW));
  if (room.length) return room.sort(order)[0];
  // Nothing comfortable: a plan we couldn't read, then whatever is least full.
  return (
    open.find((a) => !a.windows) ||
    open.filter((a) => usedNow(a, now) < LEAVE_AT).sort((x, y) => usedNow(x, now) - usedNow(y, now))[0] ||
    null
  );
}

// Usage comes back in the headers of a 1-token message.
async function fetchUsage(token) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    signal: AbortSignal.timeout(8000),
    headers: {
      authorization: `Bearer ${token}`,
      "anthropic-beta": "oauth-2025-04-20",
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
      "user-agent": "claude-cli/2.1.291 (external, cli)",
    },
    body: JSON.stringify({
      model: "claude-haiku-4-5-20251001",
      max_tokens: 1,
      system: "You are Claude Code, Anthropic's official CLI for Claude.",
      messages: [{ role: "user", content: "hi" }],
    }),
  });
  await res.arrayBuffer().catch(() => {});
  const windows = {};
  for (const w of ["5h", "7d"]) {
    const used = parseFloat(res.headers.get(`anthropic-ratelimit-unified-${w}-utilization`));
    if (Number.isFinite(used)) {
      windows[w] = { used, reset: Number(res.headers.get(`anthropic-ratelimit-unified-${w}-reset`)) || 0 };
    }
  }
  return { dead: res.status === 401, windows: Object.keys(windows).length ? windows : null };
}

class ClaudePool {
  constructor(cfg, dataDir, { usage = fetchUsage } = {}) {
    this.bin = cfg.claudeBin || resolveClaudeBin();
    this.home = path.join(dataDir, "claude-home"); // its own settings, not the user's
    this.usage = usage;
    this.current = null;
    this.checkedAt = 0;
    this.running = new Set();
    this.stopped = false;
    this.missingWait = 1500;
    this.accounts = readTokens(cfg.tokensFile);
  }

  refresh() {
    if (this.refreshing) return this.refreshing;
    if (Date.now() - this.checkedAt < USAGE_TTL) return Promise.resolve();
    this.refreshing = this.readUsage().finally(() => {
      this.checkedAt = Date.now();
      this.refreshing = null;
    });
    return this.refreshing;
  }

  async readUsage() {
    await Promise.all(
      this.accounts.map(async (a) => {
        try {
          const u = await this.usage(a.token);
          a.dead = u.dead;
          if (u.windows) a.windows = u.windows;
        } catch {} // keep the last reading
      })
    );
  }

  // -> { text, tokens }. Moves to the next plan when one is full or signed out.
  async ask(opts) {
    if (!this.checkedAt) await this.refresh();
    else this.refresh().catch(() => {});
    for (let i = 0; i <= this.accounts.length; i++) {
      // turned off while we waited: nothing may be sent any more
      if (this.stopped) throw new Error("stopped");
      const acct = pickAccount(this.accounts, this.current);
      if (!acct) break;
      if (this.current !== acct.name) {
        console.error(`[wingman] using plan ${acct.name}`);
        this.current = acct.name;
      }
      let r = await this.run(acct, opts);
      // An update by another session takes `claude` away for a few seconds.
      for (let n = 0; r.missing && n < 5 && !this.stopped; n++) {
        await new Promise((ok) => setTimeout(ok, this.missingWait));
        if (!this.stopped) r = await this.run(acct, opts);
      }
      if (r.ok) return r;
      if (r.kind === "full") acct.walledUntil = r.resetsAt ? r.resetsAt * 1000 : Date.now() + 10 * 60e3;
      else if (r.kind === "auth") acct.dead = true;
      else throw new Error(r.error);
      console.error(`[wingman] plan ${acct.name}: ${r.kind === "full" ? "used up" : "token refused"}`);
    }
    throw new Error("no Claude plan has room left");
  }

  // image: a JPEG Buffer to look at
  // onText(all text so far): called as the reply is written
  run(acct, { model, system, prompt, web = false, timeoutMs = 45000, onText, image }) {
    fs.mkdirSync(this.home, { recursive: true });
    const env = {};
    for (const [k, v] of Object.entries(process.env)) if (!/^(CLAUDE|ANTHROPIC)/.test(k)) env[k] = v;
    env.CLAUDE_CONFIG_DIR = this.home;
    env.CLAUDE_CODE_OAUTH_TOKEN = acct.token;
    env.DISABLE_AUTOUPDATER = "1"; // never swap the CLI in the middle of a call
    const tools = web ? ["--tools", "WebSearch,WebFetch", "--allowedTools", "WebSearch,WebFetch"] : ["--tools", ""];
    const args = [
      "-p", "--model", model, "--effort", "low", "--system-prompt", system, ...tools,
      "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands", "--no-session-persistence",
      "--output-format", "stream-json", "--verbose", ...(onText ? ["--include-partial-messages"] : []),
      ...(image ? ["--input-format", "stream-json"] : []),
    ];
    return new Promise((resolve) => {
      const proc = spawn(this.bin, args, { env, cwd: this.home });
      this.running.add(proc);
      let out = "";
      let err = "";
      const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
      const finish = (r) => {
        clearTimeout(timer);
        this.running.delete(proc);
        resolve(r);
      };
      proc.stdout.setEncoding("utf8");
      let seen = 0; // out up to here has been looked at for live text
      let live = "";
      proc.stdout.on("data", (d) => {
        out += d;
        if (!onText) return;
        const end = out.lastIndexOf("\n") + 1;
        const had = live;
        for (const line of out.slice(seen, end).split("\n")) {
          if (!line.includes('"text_delta"')) continue;
          try {
            live += JSON.parse(line).event.delta.text || "";
          } catch {}
        }
        seen = Math.max(seen, end);
        if (live !== had && !this.stopped) onText(live);
      });
      proc.stderr.on("data", (d) => (err += d));
      proc.stdin.on("error", () => {}); // it died before reading; "close" reports it
      proc.on("error", (e) => finish({ ok: false, missing: e.code === "ENOENT", error: e.message }));
      proc.on("close", (code, signal) => finish(this.read(acct, out, err, signal)));
      proc.stdin.end(!image ? prompt : JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/jpeg", data: image.toString("base64") } },
            { type: "text", text: prompt },
          ],
        },
      }) + "\n");
    });
  }

  read(acct, out, err, signal) {
    let result = null;
    let limit = null;
    let searched = false; // did it really use the web
    for (const line of out.split("\n")) {
      let j;
      try {
        j = JSON.parse(line);
      } catch {
        continue;
      }
      if (j.type === "result") result = j;
      const blocks = j.type === "assistant" && j.message && j.message.content;
      if (Array.isArray(blocks) && blocks.some((b) => b.type === "tool_use" && /^Web(Search|Fetch)$/.test(b.name))) searched = true;
      if (j.type === "rate_limit_event") limit = j.rate_limit_info || null;
    }
    // every reply says how full the plan is
    for (const [k, w] of [["five_hour", "5h"], ["seven_day", "7d"]]) {
      const u = limit && limit.unifiedWindows && limit.unifiedWindows[k];
      if (u && Number.isFinite(u.utilization)) {
        acct.windows = { ...acct.windows, [w]: { used: u.utilization, reset: u.resetsAt || 0 } };
      }
    }
    if (result && !result.is_error && result.result) {
      const u = result.usage || {};
      const tokens = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.output_tokens || 0);
      return { ok: true, text: result.result, tokens, searched };
    }
    const msg = String((result && result.result) || err || (signal ? "timed out" : "no reply")).trim().slice(0, 300);
    if ((limit && limit.status === "rejected") || /(usage|rate|session|weekly|hit your).{0,20}limit|\b429\b/i.test(msg)) {
      return { ok: false, kind: "full", resetsAt: limit && limit.status === "rejected" ? limit.resetsAt : 0, error: msg };
    }
    if (/\b401\b|not logged in|authenticat|token (has )?(expired|been revoked)/i.test(msg)) return { ok: false, kind: "auth", error: msg };
    return { ok: false, error: msg };
  }

  // For good: a new pool is made each time Wingman is turned on.
  stop() {
    this.stopped = true;
    for (const p of this.running) p.kill("SIGKILL");
  }
}

module.exports = { ClaudePool, pickAccount, readTokens };
