// The second screen's page (server/glance.js). Questions are a list, newest on
// top. Dragged down, it stays put while new ones arrive, and goes back to the
// newest once nobody has touched it for a while.
const $ = (id) => document.getElementById(id);
const HOLD = 30e3;
let data = null;
let touched = 0;
let said = null; // "what did they just say?", on top of the list until tapped
let ws = null;
let gliding = false; // a list is still rolling after a drag

function set(id, text) {
  if ($(id).textContent !== text) $(id).textContent = text;
}

// text whose hard words can be tapped
function rich(el, text) {
  const key = JSON.stringify([text, data.terms ? data.terms.length : 0, (data.terms || []).at(-1)]);
  if (el._rich === key) return;
  el._rich = key;
  el.replaceChildren(...splitTerms(text, data.terms).map((p) => {
    if (!p.term) return p.text;
    const s = document.createElement("span");
    s.className = "term";
    s.textContent = p.text;
    return s;
  }));
}

function note(x) {
  if (x.mine) return x.state === "asking" ? (x.look ? "looking…" : "thinking…") : x.state === "failed" ? "" : x.look ? "from the screen" : "you asked";
  if (x.state === "checking") return "quick answer, checking…";
  if (x.state !== "checked") return "quick answer, not checked";
  let from = "";
  try { from = x.url ? " · " + new URL(x.url).hostname.replace(/^www\./, "") : ""; } catch {}
  return (x.wrong ? "corrected: the first answer was wrong" : "✓ second look agrees") + (x.searched ? " · searched the web" : " · no web search") + from;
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
    const key = JSON.stringify([x, (data.terms || []).length]);
    if (n.dataset.key === key) return;
    n.dataset.key = key;
    const a = x.a || "…";
    n.replaceChildren(...[
      ["q", x.q], [a.length > 250 ? "a long" : "a", a], ["more", x.more],
      [x.wrong || x.state === "failed" ? "note wrong" : "note", note(x)],
    ].filter(([, text]) => text).map(([cls, text]) => {
      const d = document.createElement("div");
      d.className = cls;
      if (cls.startsWith("note")) d.textContent = text;
      else rich(d, text);
      return d;
    }));
  });
  if (held && held.isConnected) box.scrollTop += held.getBoundingClientRect().top - was;
}

// Everything that goes away by itself has this bar running down along its bottom.
function timeBar(end) {
  const bar = document.createElement("i");
  bar.className = "time";
  bar.style.animationDuration = Math.max(0, end - Date.now()) + "ms";
  return bar;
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
    }
    if (x.state !== "adding") n.append(timeBar(ends.get(keys[i])));
    box.insertBefore(n, box.children[i] || null);
  });
}

// A tapped word: what it means, on top of everything until closed.
let popped = null;
let poppedAround = "";
let sayMore = false; // "Say more" was tapped for this word
function drawPop() {
  $("pop").hidden = !popped;
  if (!popped) return;
  const d = (data.defs || []).find((x) => x.key === popped.toLowerCase().replace(/\s+/g, " "));
  set("popTerm", popped);
  rich($("popText"), (d && d.text) || (d && d.state === "failed" ? "Couldn't look it up. Tap the word to try again." : "Looking it up…"));
  const more = sayMore && d ? d.more || (d.moreState === "failed" ? "Couldn't get more. Tap again." : "…") : "";
  rich($("popMore"), more);
  $("popSay").hidden = !d || !d.text || d.state === "failed" || (sayMore && d.moreState !== "failed");
  let from = "";
  try { from = d && d.url ? " · " + new URL(d.url).hostname.replace(/^www\./, "") : ""; } catch {}
  set("popNote", !d || !d.text ? "" : d.state === "checked" ? (d.searched ? "✓ checked on the web" : "✓ second look") + from : d.state === "checking" ? "quick answer, checking…" : "quick answer, not checked");
}
// a drag, or a tap that stops a gliding list, is not a tap on a word
let down = null;
addEventListener("pointerdown", (e) => { down = { x: e.clientX, y: e.clientY, moving: gliding }; }, true);
addEventListener("click", (e) => {
  const word = e.target.closest(".term");
  if (!word) {
    if (e.target.id === "pop" || e.target.closest("#popClose")) {
      popped = null;
      drawPop();
    }
    return;
  }
  e.stopPropagation(); // the box around it has its own tap
  if (down && (down.moving || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 12)) return;
  popped = word.textContent;
  sayMore = false;
  poppedAround = (word.closest("li, .qa, p, #popText, #popMore, #ask") || word.parentElement).textContent.slice(0, 500);
  $("popCard").scrollTop = 0;
  drawPop();
  define(false);
}, true);
function define(more) {
  fetch("define", { method: "POST", body: JSON.stringify({ word: popped, around: poppedAround, more }) })
    .then((r) => { if (!r.ok) throw new Error("couldn't look that up"); })
    .catch((err) => { popped = null; drawPop(); fail(err.message); });
}
$("popSay").onclick = () => {
  sayMore = true;
  const d = data.defs.find((x) => x.key === popped.toLowerCase().replace(/\s+/g, " "));
  if (d.moreState === "failed") d.moreState = null; // "…" until the server's word
  drawPop();
  define(true);
};

function draw() {
  if (!data) return;
  drawTodos(data.todos);
  const { qa, now, topics } = data;
  $("saidBox").hidden = said === null;
  rich($("saidText"), said || "");
  $("empty").hidden = qa.length > 0 || said !== null;
  drawQa(qa);
  if (Date.now() - touched > HOLD && $("card").scrollTop > 0) $("card").scrollTo({ top: 0, behavior: "smooth" });

  set("topic", (now && now.topic) || data.title || "Wingman");
  // its time runs from when this page first saw it
  let ask = data.ask && !data.ask.hidden ? data.ask : null;
  const askKey = ask ? `${ask.id} ${ask.until}` : "";
  if (ask && !ends.has(askKey)) ends.set(askKey, Date.now() + ask.until - data.sent);
  if (ask && ends.get(askKey) <= Date.now()) ask = null;
  $("ask").hidden = !ask;
  if (ask) {
    $("ask").className = ask.settled ? "settled" : "";
    set("askHead", ask.settled ? "They wanted you to" : "They want you to");
    rich($("askText"), ask.text);
    rich($("askMore"), ask.more || "");
    if ($("ask").dataset.time !== askKey) {
      $("ask").dataset.time = askKey;
      const old = $("ask").querySelector(".time");
      if (old) old.remove();
      $("ask").append(timeBar(ends.get(askKey)));
    }
  }
  rich($("now"), (now && now.text) || "Listening…");
  const recent = (now && now.recent) || [];
  $("recentBox").hidden = !recent.length;
  const recentKey = JSON.stringify([recent, (data.terms || []).length]);
  if ($("recent").dataset.key !== recentKey) {
    $("recent").dataset.key = recentKey;
    $("recent").replaceChildren(...recent.map((text) => {
      const li = document.createElement("li");
      rich(li, text);
      return li;
    }));
  }
  $("tldrBox").hidden = !data.tldr;
  rich($("tldr"), data.tldr || "");
  drawPop();
  const key = JSON.stringify([topics, (data.terms || []).length]);
  if ($("topics").dataset.key !== key) {
    $("topics").dataset.key = key;
    const box = $("topicsBox");
    const below = box.scrollHeight - box.scrollTop;
    $("topics").replaceChildren(...topics.slice().reverse().map((t, i) => {
      const li = document.createElement("li");
      if (i === 0) li.className = "cur";
      const b = document.createElement("b");
      rich(b, t.title);
      const gist = document.createElement("span");
      rich(gist, t.gist || "");
      li.append(b, gist);
      if (t.outcome) {
        const out = document.createElement("i");
        rich(out, "→ " + t.outcome);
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
for (const el of [$("card"), $("sofar"), $("topicsBox"), $("popCard")]) {
  let y = null;
  let speed = 0;
  let when = 0;
  let glide = 0;
  el.addEventListener("pointerdown", (e) => {
    cancelAnimationFrame(glide);
    gliding = false;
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
      gliding = Math.abs(speed) > 0.03;
      if (gliding) glide = requestAnimationFrame(roll);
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
