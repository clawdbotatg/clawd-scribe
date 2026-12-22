// Phone recorder: the phone's mic → 16 kHz mono PCM → POST /api/phone/audio
// every second. The Mac does all the work (whisper, speakers, notes). Uses
// plain fetch, no WebSocket, so a self-signed cert accepted once is enough.
const $ = (id) => document.getElementById(id);
const RATE = 16000;

const st = {
  meetingId: null,
  startedAt: 0,
  ctx: null,
  stream: null,
  node: null,
  pending: [], // Int16Array chunks not yet sent
  pendingSamples: 0,
  sending: false,
  recording: false,
  wakeLock: null,
  lastSummary: "",
};

async function api(method, path, body) {
  const res = await fetch("/api/" + path, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

function say(text, ok) {
  $("msg").textContent = text || "";
  $("msg").className = ok ? "ok" : "";
}

function fmt(sec) {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(s).padStart(2, "0");
}

// --- audio capture ---
// Worklet posts raw float frames; we resample to 16 kHz here.
const WORKLET = `
class Tap extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) this.port.postMessage(ch.slice(0));
    return true;
  }
}
registerProcessor("tap", Tap);
`;

let resamplePos = 0; // fractional read position carried across frames
function resample(input, fromRate) {
  const step = fromRate / RATE;
  const out = [];
  let pos = resamplePos;
  while (pos < input.length) {
    const i = Math.floor(pos);
    const frac = pos - i;
    const a = input[i];
    const b = i + 1 < input.length ? input[i + 1] : input[i];
    out.push(a + (b - a) * frac);
    pos += step;
  }
  resamplePos = pos - input.length;
  return out;
}

let levelAcc = 0, levelN = 0;
function onFrames(f32) {
  if (!st.ctx) return; // a last frame can arrive just after Stop
  const samples = resample(f32, st.ctx.sampleRate);
  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    pcm[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
    levelAcc += v * v;
    levelN++;
  }
  if (levelN >= 1600) {
    const rms = Math.sqrt(levelAcc / levelN);
    $("bar").style.width = Math.min(100, rms * 400) + "%";
    levelAcc = levelN = 0;
  }
  st.pending.push(pcm);
  st.pendingSamples += pcm.length;
  // keep at most ~10 min buffered if the Mac is unreachable
  while (st.pendingSamples > RATE * 600) st.pendingSamples -= st.pending.shift().length;
}

async function startMic() {
  st.stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true, channelCount: 1 },
  });
  st.ctx = new (window.AudioContext || window.webkitAudioContext)();
  await st.ctx.resume();
  const url = URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" }));
  await st.ctx.audioWorklet.addModule(url);
  const src = st.ctx.createMediaStreamSource(st.stream);
  st.node = new AudioWorkletNode(st.ctx, "tap");
  st.node.port.onmessage = (e) => onFrames(e.data);
  src.connect(st.node);
  // some browsers only pull the graph when it reaches the destination
  const mute = st.ctx.createGain();
  mute.gain.value = 0;
  st.node.connect(mute).connect(st.ctx.destination);
  resamplePos = 0;
}

function stopMic() {
  if (st.stream) st.stream.getTracks().forEach((t) => t.stop());
  if (st.ctx) st.ctx.close().catch(() => {});
  st.stream = st.ctx = st.node = null;
  $("bar").style.width = "0";
}

// --- upload loop: one POST at a time, in order; failures keep the audio ---
async function sendLoop() {
  if (st.sending || !st.pendingSamples || !st.meetingId) return;
  st.sending = true;
  const chunks = st.pending;
  const n = st.pendingSamples;
  st.pending = [];
  st.pendingSamples = 0;
  const body = new Int16Array(n);
  let o = 0;
  for (const c of chunks) { body.set(c, o); o += c.length; }
  try {
    const res = await fetch("/api/phone/audio?meeting=" + encodeURIComponent(st.meetingId), {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: body.buffer,
    });
    if (res.status === 409) {
      // stopped from the Mac (or the Mac restarted)
      if (st.recording) finishLocal("Recording stopped on the Mac.");
    } else if (!res.ok) {
      throw new Error(res.statusText);
    } else if ($("msg").dataset.net) {
      delete $("msg").dataset.net;
      say("");
    }
  } catch (e) {
    st.pending.unshift(body); // retry next tick
    st.pendingSamples += n;
    $("msg").dataset.net = "1";
    say("Can't reach the Mac — holding audio, will retry.");
  } finally {
    st.sending = false;
  }
}

async function wake() {
  try {
    if ("wakeLock" in navigator) st.wakeLock = await navigator.wakeLock.request("screen");
  } catch {}
}

// --- record / stop ---
const RECORD_LABEL = $("recordBtn").textContent;
$("recordBtn").onclick = startNew;
async function startNew() {
  $("recordBtn").disabled = true;
  say("");
  try {
    await startMic();
  } catch (e) {
    $("recordBtn").disabled = false;
    return say("No mic: " + e.message + (window.isSecureContext ? "" : " — open the https:// link"));
  }
  try {
    const m = await api("POST", "record/start", { title: $("title").value.trim(), source: "phone" });
    st.meetingId = m.id;
    st.startedAt = Date.now();
    st.recording = true;
  } catch (e) {
    stopMic();
    $("recordBtn").disabled = false;
    return say("Couldn't start: " + e.message);
  }
  await wake();
  showLive();
}

$("stopBtn").onclick = async () => {
  $("stopBtn").disabled = true;
  // flush what's buffered before telling the Mac to stop
  stopMic();
  for (let i = 0; i < 20 && st.pendingSamples; i++) {
    await sendLoop();
    if (st.pendingSamples) await new Promise((r) => setTimeout(r, 500));
  }
  try {
    await api("POST", "record/stop");
  } catch (e) {
    say("Stop failed: " + e.message);
  }
  finishLocal("Stopped. Identifying speakers…", true);
};

function finishLocal(text, ok) {
  st.recording = false;
  stopMic();
  st.pending = [];
  st.pendingSamples = 0;
  if (st.wakeLock) st.wakeLock.release().catch(() => {});
  st.wakeLock = null;
  $("live").classList.add("hidden");
  $("idle").classList.remove("hidden");
  $("recordBtn").disabled = false;
  // after a resumed recording: the button starts a new one again
  $("recordBtn").textContent = RECORD_LABEL;
  $("recordBtn").onclick = startNew;
  $("stopBtn").disabled = false;
  $("after").classList.remove("hidden");
  say(text, ok);
}

function showLive() {
  $("idle").classList.add("hidden");
  $("live").classList.remove("hidden");
  $("meeting").classList.remove("hidden");
  $("after").classList.add("hidden");
  $("summary").classList.add("hidden");
  $("notes").value = "";
  $("transcript").innerHTML = "";
  $("liveTitle").textContent = $("title").value.trim();
  st.lastSummary = "";
}

// --- notes (saved as you type) ---
let notesTimer = null;
$("notes").addEventListener("input", () => {
  clearTimeout(notesTimer);
  const id = st.meetingId;
  notesTimer = setTimeout(() => {
    if (id) api("PUT", `meetings/${id}/notes`, { notes: $("notes").value }).catch(() => say("Notes didn't save — retrying on next edit."));
  }, 800);
});

$("genBtn").onclick = async () => {
  if (!st.meetingId) return;
  $("genBtn").disabled = true;
  $("genBtn").textContent = "✨ Writing notes…";
  try {
    await api("PUT", `meetings/${st.meetingId}/notes`, { notes: $("notes").value });
    await api("POST", `meetings/${st.meetingId}/generate`);
  } catch (e) {
    $("genBtn").disabled = false;
    $("genBtn").textContent = "✨ Generate notes";
    say("Generate failed: " + e.message);
  }
};

// --- poll the meeting: transcript, title, summary ---
function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

async function poll() {
  if (!st.meetingId) return;
  let m;
  try {
    m = await api("GET", `meetings/${st.meetingId}`);
  } catch {
    return;
  }
  const names = m.meta.speakers || {};
  const who = (seg) => {
    if (seg.speaker) return names[seg.speaker] || "Speaker " + seg.speaker;
    return seg.who === "me" ? names.me || "Me" : "";
  };
  const atBottom = window.innerHeight + window.scrollY >= document.body.scrollHeight - 40;
  $("transcript").innerHTML = m.transcript
    .map((s) => `<p><span class="t">${fmt(s.t)}</span>${who(s) ? `<b>${esc(who(s))}:</b> ` : ""}${esc(s.text)}</p>`)
    .join("") || '<p class="note">Transcript shows up about 15 seconds in.</p>';
  if (st.recording && atBottom) window.scrollTo(0, document.body.scrollHeight);
  $("liveTitle").textContent = m.meta.title;
  if (!st.recording && m.meta.status === "done" && /Identifying/.test($("msg").textContent) && Object.keys(names).length) say("");
  if (m.summary && m.summary !== st.lastSummary) {
    st.lastSummary = m.summary;
    $("summary").textContent = m.summary;
    $("summary").classList.remove("hidden");
    $("genBtn").disabled = false;
    $("genBtn").textContent = "✨ Regenerate notes";
  }
}

// --- startup: pick up a phone recording already running (page reload) ---
async function init() {
  if (!window.isSecureContext) say("Open this page over https:// or the mic won't work.");
  try {
    const s = await api("GET", "status");
    if (s.recording && s.meeting) {
      if (s.meeting.source === "phone") {
        // reload mid-meeting: rejoin it (tap Resume to restart the mic)
        st.meetingId = s.meeting.id;
        st.startedAt = new Date(s.meeting.startedAt).getTime();
        $("meeting").classList.remove("hidden");
        $("recordBtn").textContent = "● Resume recording";
        $("recordBtn").onclick = async () => {
          $("recordBtn").disabled = true;
          try {
            await startMic();
          } catch (e) {
            $("recordBtn").disabled = false;
            return say("No mic: " + e.message);
          }
          st.recording = true;
          await wake();
          $("idle").classList.add("hidden");
          $("live").classList.remove("hidden");
          say("");
        };
        say("A phone recording is running — tap Resume.", true);
        const notes = (await api("GET", `meetings/${st.meetingId}`)).notes;
        $("notes").value = notes || "";
      } else {
        say("The Mac is recording right now.", true);
        $("recordBtn").disabled = true;
      }
    }
  } catch (e) {
    say("Can't reach the Mac: " + e.message);
  }
  try {
    const c = await api("GET", "calendar/now");
    if (c.event) {
      $("calHint").textContent = "🗓 " + c.event.title;
      $("calHint").classList.remove("hidden");
    }
  } catch {}
}

setInterval(sendLoop, 1000);
setInterval(poll, 3000);
setInterval(() => {
  if (st.recording) $("timer").textContent = fmt((Date.now() - st.startedAt) / 1000);
}, 500);
// iOS suspends audio when you leave the page; pick it back up on return
document.addEventListener("visibilitychange", async () => {
  if (document.visibilityState !== "visible" || !st.recording) return;
  if (st.ctx && st.ctx.state !== "running") st.ctx.resume().catch(() => {});
  const dead = !st.stream || st.stream.getAudioTracks().every((t) => t.readyState === "ended");
  if (dead) {
    stopMic();
    try {
      await startMic();
      say("");
    } catch (e) {
      say("Mic stopped — tap Stop and Record again. (" + e.message + ")");
    }
  }
  await wake();
});
init();
