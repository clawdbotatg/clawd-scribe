// The second screen's page (server/glance.js). Questions are a list, newest on
// top. Dragged down, it stays put while new ones arrive, and goes back to the
// newest once nobody has touched it for a while.
const $ = (id) => document.getElementById(id);
const HOLD = 30e3;
let data = null;
let touched = 0;
let said = null; // "what did they just say?", on top of the list until tapped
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

// Each question keeps its own node, redrawn only when it changed.
function drawQa(qa) {
  const box = $("card");
  const list = $("qa");
  // scrolled down: hold on to the first question in view
  const top = box.getBoundingClientRect().top;
  const held = box.scrollTop > 0 && [...list.children].find((n) => n.getBoundingClientRect().bottom > top);
  const was = held && held.getBoundingClientRect().top;
  while (list.children.length > qa.length) list.firstChild.remove();
  qa.forEach((x, i) => {
    let n = list.children[list.children.length - 1 - i]; // oldest is last
    if (!n) {
      n = document.createElement("div");
      n.className = "qa";
      list.prepend(n);
    }
    const key = JSON.stringify(x);
    if (n.dataset.key === key) return;
    n.dataset.key = key;
    const a = x.a || "…";
    n.replaceChildren(...[
      ["q", x.q], [a.length > 250 ? "a long" : "a", a], ["more", x.more],
      [x.wrong || x.state === "failed" ? "note wrong" : "note", note(x)],
    ].filter(([, text]) => text).map(([cls, text]) => {
      const d = document.createElement("div");
      d.className = cls;
      d.textContent = text;
      return d;
    }));
  });
  if (held && held.isConnected) box.scrollTop += held.getBoundingClientRect().top - was;
}

// To-dos offered: the two newest, each until its time is up. Times are counted
// from the server's clock, as this Mac's may be off.
const todoKey = (x) => `${x.id} ${x.state} ${x.until}`;
const ends = new Map(); // todoKey -> when it goes away, on this Mac's clock
function drawTodos(todos = []) {
  const live = todos.filter((x) => {
    const key = todoKey(x);
    if (!ends.has(key)) ends.set(key, Date.now() + x.until - data.sent);
    return x.state === "adding" || (["offered", "added"].includes(x.state) && ends.get(key) > Date.now());
  }).slice(-2);
  const box = $("todos");
  const keys = live.map(todoKey);
  for (const n of [...box.children]) if (!keys.includes(n.dataset.key)) n.remove();
  live.forEach((x, i) => {
    if ([...box.children].some((n) => n.dataset.key === keys[i])) return;
    const n = document.createElement("div");
    n.className = "todo " + x.state;
    n.dataset.key = keys[i];
    const text = document.createElement("span");
    const head = document.createElement("small");
    head.textContent = x.state === "offered" ? "Add to your to-dos?" : x.state === "added" ? "✓ Added" : "Adding…";
    text.append(head, x.text);
    n.append(text);
    if (x.state === "offered") {
      for (const [cls, label] of [["yes", "Yes"], ["no", "No"]]) {
        const b = document.createElement("button");
        b.className = cls;
        b.textContent = label;
        b.onclick = () => post(`todo/${x.id}/${cls}`).catch((e) => fail(e.message));
        n.append(b);
      }
      const bar = document.createElement("i");
      bar.style.animationDuration = Math.max(0, ends.get(keys[i]) - Date.now()) + "ms";
      n.append(bar);
    }
    box.insertBefore(n, box.children[i] || null);
  });
}

function draw() {
  if (!data) return;
  drawTodos(data.todos);
  const { qa, now, topics } = data;
  $("saidBox").hidden = said === null;
  set("saidText", said || "");
  $("empty").hidden = qa.length > 0 || said !== null;
  drawQa(qa);
  if (Date.now() - touched > HOLD && $("card").scrollTop > 0) $("card").scrollTo({ top: 0, behavior: "smooth" });

  set("topic", (now && now.topic) || data.title || "Wingman");
  const ask = data.ask && !data.ask.hidden ? data.ask : null;
  $("ask").hidden = !ask;
  if (ask) {
    $("ask").className = ask.until ? "settled" : "";
    set("askHead", ask.until ? "They wanted you to" : "They want you to");
    set("askText", ask.text);
    set("askMore", ask.more || "");
  }
  set("now", (now && now.text) || "Listening…");
  const recent = (now && now.recent) || [];
  $("recentBox").hidden = !recent.length;
  if ($("recent").dataset.key !== JSON.stringify(recent)) {
    $("recent").dataset.key = JSON.stringify(recent);
    $("recent").replaceChildren(...recent.map((text) => {
      const li = document.createElement("li");
      li.textContent = text;
      return li;
    }));
  }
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

for (const ev of ["pointerdown", "pointermove", "wheel"]) {
  $("card").addEventListener(ev, () => { touched = Date.now(); }, { passive: true });
}
$("saidBox").onclick = () => {
  said = null;
  draw();
};
function toTop() {
  touched = 0;
  $("card").scrollTop = 0;
}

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
  toTop();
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
  draw();
  toTop(); // its answer comes in there
  try {
    await post("look");
  } catch (e) {
    fail(e.message);
  }
  $("look").disabled = false;
};
$("askHide").onclick = () => {
  const { id } = data.ask;
  $("ask").hidden = true; // at once; the server's word follows
  post(`ask/${id}/hide`).catch((e) => fail(e.message));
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
setInterval(draw, 1000); // goes back to the newest

let idle;
addEventListener("pointermove", () => {
  document.body.classList.remove("idle");
  clearTimeout(idle);
  idle = setTimeout(() => document.body.classList.add("idle"), 3000);
});
document.body.classList.add("idle");
