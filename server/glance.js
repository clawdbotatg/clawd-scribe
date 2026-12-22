// Wingman on a second screen: a full-screen page on another Mac (a touch screen
// under the teleprompter, say) for as long as Wingman is on.
//
// One ssh connection does all of it. It opens Chrome over there, and carries
// the page back through a tunnel to a tiny server that listens only on this
// Mac's loopback, so nothing new is open to the network. When the connection
// ends, for any reason, the other Mac closes that Chrome again.
const { execFile, spawn } = require("child_process");
const crypto = require("crypto");
const { EventEmitter } = require("events");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { WebSocketServer } = require("ws");

const WEB = path.join(__dirname, "..", "web");
const FILES = {
  "": ["glance.html", "text/html; charset=utf-8"],
  "glance.js": ["glance.js", "text/javascript; charset=utf-8"],
  "terms.js": ["terms.js", "text/javascript; charset=utf-8"],
  "glance.css": ["glance.css", "text/css; charset=utf-8"],
};
const RETRY = 10e3;
const GONE = 8e3; // page closed over there for this long = somebody closed it
const LOAD = 40e3; // Chrome opened but the page never arrived

// Runs on the other Mac. Its own Chrome profile, so the user's Chrome is left
// alone. `cat` returns when the connection ends, however it ends.
const remoteScript = (url, flags = "") => `
P="$HOME/Library/Application Support/clawd-scribe-wingman"
pkill -f "user-data-dir=$P"
i=0; while pgrep -f "user-data-dir=$P" >/dev/null && [ $i -lt 25 ]; do sleep 0.2; i=$((i+1)); done
trap 'pkill -f "app=${url}"' EXIT
trap 'exit 0' HUP INT TERM
caffeinate -u -t 3 >/dev/null 2>&1 &
open -na "Google Chrome" --args --user-data-dir="$P" --no-first-run --no-default-browser-check --use-mock-keychain --disable-features=Translate --overscroll-history-navigation=0 --disable-pinch --kiosk ${flags} --app="${url}" || exit 1
cat >/dev/null
`;

class Glance extends EventEmitter {
  // screen: { ssh: "user@host", name }; state() -> what the page shows;
  // act: { said(), look(), todo(id, yes), hideAsk(id),
  // define(word, around, more) }; run = spawn (tests)
  constructor(screen, { state, act, run = spawn, flags }) {
    super();
    this.screen = screen;
    this.state = state;
    this.act = act;
    this.run = run;
    this.flags = flags;
    this.wanted = false;
    this.status = "off"; // off | opening | on | failed
    this.error = null;
  }

  info() {
    return { name: this.screen.name || this.screen.ssh, status: this.status, error: this.error };
  }

  set(status, error = null) {
    if (status === this.status && error === this.error) return;
    this.status = status;
    this.error = error;
    if (error) console.error(`[glance] ${error}`);
    this.emit("status", this.info());
  }

  async show() {
    if (this.wanted) return;
    this.wanted = true;
    this.set("opening");
    this.token = crypto.randomBytes(16).toString("hex");
    const server = http.createServer((req, res) => this.handle(req, res));
    this.server = server;
    this.wss = new WebSocketServer({ server, verifyClient: ({ req }) => req.url === `/${this.token}/ws` });
    this.wss.on("error", () => {}); // reported by the server's own handler
    this.wss.on("connection", (sock) => {
      clearTimeout(this.timer);
      clearTimeout(this.gone);
      const via = this.ssh;
      this.set("on");
      sock.on("error", () => {});
      sock.send(JSON.stringify(this.state()));
      sock.on("close", () => {
        // closed with its connection: that is being retried, nobody closed it
        if (this.server !== server || !via || this.ssh !== via || this.watching()) return;
        clearTimeout(this.gone);
        this.gone = setTimeout(() => this.hide(), GONE);
      });
    });
    try {
      await new Promise((ok, bad) => server.once("error", bad).listen(0, "127.0.0.1", ok));
    } catch (e) {
      this.hide();
      return this.set("failed", e.message);
    }
    if (this.server === server) this.connect();
  }

  connect() {
    // a fresh port each time: after a dropped connection the old one can stay
    // taken over there for a while
    const port = 20000 + crypto.randomInt(20000);
    const url = `http://127.0.0.1:${port}/${this.token}/`;
    const ssh = this.run("/usr/bin/ssh", ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5",
      "-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=3", "-o", "ExitOnForwardFailure=yes",
      "-R", `127.0.0.1:${port}:127.0.0.1:${this.server.address().port}`, "--", this.screen.ssh, "sh -s"]);
    this.ssh = ssh;
    let err = "";
    let done = false;
    const over = (why) => {
      if (done) return;
      done = true;
      if (this.ssh !== ssh) return; // hidden on purpose
      this.ssh = null;
      clearTimeout(this.timer);
      clearTimeout(this.gone);
      this.set("failed", `${this.info().name}: ${why.trim().split("\n").pop().slice(0, 200) || "connection ended"}`);
      this.timer = setTimeout(() => this.connect(), RETRY);
    };
    ssh.stderr.on("data", (d) => { err = (err + d).slice(-2000); });
    ssh.stdin.on("error", () => {});
    ssh.on("error", (e) => over(e.message));
    ssh.on("close", () => over(err));
    ssh.stdin.write(remoteScript(url, this.flags)); // left open: closing it ends the show
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      over("the page didn't open");
      ssh.stdin.end();
      setTimeout(() => ssh.kill(), 3000).unref();
    }, LOAD);
  }

  hide() {
    this.wanted = false;
    clearTimeout(this.timer);
    clearTimeout(this.gone);
    const { ssh, server, wss } = this;
    this.ssh = this.server = this.wss = null;
    if (ssh) {
      ssh.stdin.end(); // the other side closes its Chrome and hangs up
      setTimeout(() => ssh.kill(), 3000).unref();
    }
    if (wss) for (const c of wss.clients) c.terminate();
    if (server) {
      server.close();
      server.closeAllConnections(); // kept-alive ones would go on being answered
    }
    this.set("off");
  }

  watching() {
    return !!this.wss && [...this.wss.clients].some((c) => c.readyState === 1);
  }

  push() {
    if (!this.watching()) return;
    const msg = JSON.stringify(this.state());
    for (const c of this.wss.clients) if (c.readyState === 1) c.send(msg);
  }

  async handle(req, res) {
    const send = (code, body, type = "application/json") => {
      res.writeHead(code, { "content-type": type, "cache-control": "no-store", "referrer-policy": "no-referrer" });
      res.end(body);
    };
    const base = `/${this.token}/`;
    if (!req.url.startsWith(base)) return send(404, "{}");
    const what = req.url.slice(base.length);
    try {
      if (req.method === "GET" && Object.hasOwn(FILES, what)) {
        return send(200, fs.readFileSync(path.join(WEB, FILES[what][0])), FILES[what][1]);
      }
      if (req.method === "POST" && what === "said") return send(200, JSON.stringify({ text: await this.act.said() }));
      if (req.method === "POST" && what === "look") {
        await this.act.look();
        return send(200, "{}");
      }
      if (req.method === "POST" && what === "define") {
        let body = "";
        for await (const d of req) if ((body += d).length > 5000) throw new Error("too long");
        const { word, around, more } = JSON.parse(body);
        send(200, "{}"); // the answer comes with the live feed
        return this.act.define(word, around, more === true).catch((e) => console.error("[glance] define:", e.message));
      }
      const ask = req.method === "POST" && what.match(/^ask\/(\w+)\/hide$/);
      if (ask) {
        this.act.hideAsk(ask[1]);
        return send(200, "{}");
      }
      const todo = req.method === "POST" && what.match(/^todo\/(\w+)\/(yes|no)$/);
      if (todo) {
        await this.act.todo(todo[1], todo[2] === "yes");
        return send(200, "{}");
      }
      if (req.method === "POST" && what === "hide") {
        res.on("finish", () => this.hide());
        return send(200, "{}");
      }
      send(404, "{}");
    } catch (e) {
      send(500, JSON.stringify({ error: e.message }));
    }
  }
}

// At startup: can this process reach the other Mac at all? macOS may ask for
// Local Network permission the first time; better now than during a call.
function checkScreen(screen) {
  const name = screen.name || screen.ssh;
  execFile("/usr/bin/ssh", ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "--", screen.ssh,
    'test -d "/Applications/Google Chrome.app" || echo "no Google Chrome there"'], { timeout: 20e3 }, (e, out, err) => {
    const why = out.trim() || (e && (String(err).trim().split("\n").pop() || e.message));
    console.error(why ? `[glance] ${name} not ready: ${why}` : `[glance] ${name} is reachable`);
  });
}

module.exports = { Glance, checkScreen };
