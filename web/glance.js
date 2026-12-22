// The second screen's page (server/glance.js). Shows the newest question by
// itself; after a tap on an arrow it stays put for a while, so an answer being
// read isn't pulled away.
const $ = (id) => document.getElementById(id);
const HOLD = 30e3;
let data = null;
let at = -1; // which question is showing
let heldUntil = 0;
let said = null; // "what did they just say?" covers the card until dismissed
let ws = null;

function set(id, text) {
  if ($(id).textContent !== text) $(id).textContent = text;
}

function note(x) {
  if (x.mine) return x.state === "asking" ? (x.look ? "looking…" : "thinking…") : x.state === "failed" ? "" : x.look ? "from the screen" : "you asked";
  if (x.state === "checking") return "quick answer, checking…";
  if (x.state !== "checked") return "quick answer, not checked";
  let from = "";
  try { from = x.url ? " · " + new URL(x.url).hostname.replace(/^www\./, "") : ""; } catch {}
  return (x.wrong ? "corrected: the first answer was wrong" : "✓ checked") + from;
}

function card(q, a, more, foot, wrong) {
  if ($("q").textContent !== q) $("card").scrollTop = 0;
  set("q", q);
  set("a", a);
  $("a").className = a.length > 320 ? "long" : a.length > 150 ? "mid" : "";
  set("more", more);
  set("note", foot);
  $("note").className = wrong ? "wrong" : "";
}

function draw() {
  if (!data) return;
  const { qa, now, topics } = data;
  const last = qa.length - 1;
  if (at < 0 || at > last || Date.now() > heldUntil) at = last;

  if (said !== null) card("What they just said", said, "", "");
  else if (at < 0) {
    card("", "Listening. Questions and answers show up here.", "", "");
    $("a").className = "mid idle";
  } else {
    const x = qa[at];
    card(x.q, x.a || "…", x.more || "", note(x), x.wrong || x.state === "failed");
  }
  $("prev").disabled = said === null && at <= 0;
  $("next").disabled = said === null && at >= last;
  const behind = last - at;
  set("count", last < 0 ? "" : behind > 0 && said === null ? `${behind} newer` : `${at + 1} of ${last + 1}`);
  $("count").className = behind > 0 && said === null ? "new" : "";

  set("topic", (now && now.topic) || data.title || "Wingman");
  $("ask").hidden = !(now && now.ask);
  set("askText", (now && now.ask) || "");
  set("now", (now && now.text) || "Listening…");
  $("recentBox").hidden = !(now && now.recent);
  set("recent", (now && now.recent) || "");
  $("tldrBox").hidden = !data.tldr;
  set("tldr", data.tldr || "");
  const key = JSON.stringify(topics);
  if ($("topics").dataset.key !== key) {
    $("topics").dataset.key = key;
    const box = $("topicsBox");
    const below = box.scrollHeight - box.scrollTop;
    $("topics").replaceChildren(...topics.slice().reverse().map((t, i) => {
      const li = document.createElement("li");
      if (i === 0) li.className = "cur";
      const b = document.createElement("b");
      b.textContent = t.title;
      li.append(b, t.gist || "");
      if (t.outcome) {
        const out = document.createElement("i");
        out.textContent = "→ " + t.outcome;
        li.append(out);
      }
      return li;
    }));
    // newest is on top: scrolled down, what is being read stays where it is
    if (box.scrollTop > 0) box.scrollTop = box.scrollHeight - below;
  }
}

function step(by) {
  if (said !== null) said = null; // the arrows first bring the questions back
  else if (data) at = Math.max(0, Math.min(data.qa.length - 1, at + by));
  heldUntil = data && at < data.qa.length - 1 ? Date.now() + HOLD : 0;
  draw();
}
$("prev").onclick = () => step(-1);
$("next").onclick = () => step(1);
addEventListener("keydown", (e) => {
  if (e.key === "ArrowLeft") step(-1);
  if (e.key === "ArrowRight") step(1);
});
let from = null;
$("card").onpointerdown = (e) => { from = { x: e.clientX, y: e.clientY }; };
addEventListener("pointerup", (e) => {
  const dx = from ? e.clientX - from.x : 0;
  if (Math.abs(dx) > 90 && Math.abs(dx) > 2 * Math.abs(e.clientY - from.y)) step(dx > 0 ? -1 : 1);
  from = null;
});
addEventListener("pointercancel", () => { from = null; });

// macOS sends a finger on a touch screen as a mouse, which doesn't scroll:
// drag the columns by hand, with a little glide after letting go.
for (const el of [$("card"), $("sofar"), $("topicsBox")]) {
  let y = null;
  let speed = 0;
  let when = 0;
  let glide = 0;
  el.addEventListener("pointerdown", (e) => {
    cancelAnimationFrame(glide);
    if (e.pointerType === "touch") return; // scrolls by itself
    y = e.clientY;
    speed = 0;
    when = e.timeStamp;
  });
  addEventListener("pointermove", (e) => {
    if (y === null) return;
    const dy = y - e.clientY;
    el.scrollTop += dy;
    const dt = Math.max(1, e.timeStamp - when);
    speed = 0.6 * (dy / dt) + 0.4 * speed; // px per ms
    y = e.clientY;
    when = e.timeStamp;
  });
  const end = (e) => {
    if (y === null) return;
    y = null;
    if (e.timeStamp - when > 80) return; // held still first
    let last = performance.now();
    const roll = (now) => {
      const dt = now - last;
      last = now;
      el.scrollTop += speed * dt;
      speed *= Math.exp(-dt / 300);
      if (Math.abs(speed) > 0.03) glide = requestAnimationFrame(roll);
    };
    glide = requestAnimationFrame(roll);
  };
  addEventListener("pointerup", end);
  addEventListener("pointercancel", end);
}

let errorTimer;
function fail(text) {
  set("error", text);
  clearTimeout(errorTimer);
  errorTimer = setTimeout(() => set("error", (data && data.error) || ""), 8000);
}
async function post(what) {
  const r = await fetch(what, { method: "POST" });
  const body = await r.json();
  if (!r.ok) throw new Error(body.error || "that didn't work");
  return body;
}
$("said").onclick = async () => {
  $("said").disabled = true;
  said = "…";
  draw();
  try {
    const { text } = await post("said");
    if (said !== null) said = text;
  } catch (e) {
    said = null;
    fail(e.message);
  }
  $("said").disabled = false;
  draw();
};
$("look").onclick = async () => {
  $("look").disabled = true;
  said = null;
  heldUntil = 0; // go to its answer
  draw();
  try {
    await post("look");
  } catch (e) {
    fail(e.message);
  }
  $("look").disabled = false;
};
$("hide").onclick = () => post("hide").catch(() => {});

function connect() {
  ws = new WebSocket(new URL("ws", location.href.replace(/^http/, "ws")));
  ws.onmessage = (m) => {
    data = JSON.parse(m.data);
    document.body.classList.remove("lost");
    set("error", data.error ? "Claude: " + data.error : "");
    draw();
  };
  ws.onclose = () => {
    document.body.classList.add("lost");
    set("error", "Lost scribe, reconnecting…");
    setTimeout(connect, 1500);
  };
}
connect();
setInterval(draw, 2000); // lets go of a held question

let idle;
addEventListener("pointermove", () => {
  document.body.classList.remove("idle");
  clearTimeout(idle);
  idle = setTimeout(() => document.body.classList.add("idle"), 3000);
});
document.body.classList.add("idle");
