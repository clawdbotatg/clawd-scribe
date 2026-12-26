# clawd-scribe

<img src="web/mascot.png" width="180" align="right" alt="clawd-scribe mascot" />

**Local, open-source meeting notes.** Like Granola, but nothing leaves your machine unless you turn on [Claude Wingman](#claude-wingman-optional-not-local) for a call.

![status](https://img.shields.io/badge/status-early%20alpha-orange) ![platform](https://img.shields.io/badge/platform-macOS%2015%2B-lightgrey) ![license](https://img.shields.io/badge/license-MIT-green)

> **Want to build your own instead of running ours?** Read **[ONESHOT.md](ONESHOT.md)** —
> a first-principles rebuild guide (the tech, the architecture, and every gotcha we hit)
> written for an AI agent or human to recreate and rebrand this in a day or two.

clawd-scribe records your Google Meet / Zoom / whatever calls **without a bot joining the meeting** — it captures your Mac's system audio (everyone else) plus your microphone (you), transcribes locally with [whisper.cpp](https://github.com/ggml-org/whisper.cpp), and turns the transcript + your rough notes into clean meeting notes with a local LLM via [Ollama](https://ollama.com).

- 🎙 **No meeting bot** — records system audio via ScreenCaptureKit, invisible to other participants*
- 🔒 **Local by default** — audio never leaves your machine; transcripts and notes don't either, unless you press the Claude Wingman button on a call
- 👥 **Speaker identification** — your mic and the meeting audio are captured as separate channels, so *you* are always attributed correctly; remote voices are clustered into Speaker 1/2/3 with local diarization ([sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) + pyannote segmentation + NeMo TitaNet embeddings) and you name them with one click
- 👁 **Meeting-window vision** — while recording, clawd-scribe watches your Meet/Zoom window (ScreenCaptureKit + Apple's local Vision OCR, ~1fps): it reads participant names off the tiles and tracks the active-speaker highlight border, then fuses that timeline with the voice clusters to **auto-name speakers** — no clicking required when it's confident
- 🖼 **Meeting snapshots** — a handful of evenly-spaced frames of the meeting window are saved with each recording and shown under the generated notes; a 📸 button (bottom right while recording) snapshots the current moment on demand, and those are always kept
- 🗓 **Calendar-aware** — hit Record and the recording is titled after the calendar event you're in, read out of Google Calendar in your own logged-in Chrome at that moment (nothing polls, nothing to log into, no Google API). A title you type always wins
- ✍️ **Granola-style notes** — type rough notes during the call; the LLM weaves them together with the transcript, attributing action items to the right people
- 🔇 **Echo gate** — if you're on laptop speakers, mic chunks that are just the meeting audio leaking back in are detected by envelope cross-correlation and dropped
- 📂 **Plain files** — every meeting is a folder of markdown + JSON + WAV you own

\* check your local laws and company policy on call recording — tell people you're recording.

## Requirements

- macOS 15+ (uses `SCStreamConfiguration.captureMicrophone`)
- [Homebrew](https://brew.sh), Node 18+
- Xcode command line tools (`xcode-select --install`) to build the audio helper

## Setup

```bash
# 0. get it
git clone https://github.com/clawdbotatg/clawd-scribe && cd clawd-scribe

# 1. transcription engine
brew install whisper-cpp

# 2. a whisper model. large-v3-turbo (1.6 GB) is the default: much better with
#    names, accents and jargon, still ~7x real time on Apple Silicon.
#    Low on RAM? ggml-small.en.bin (466 MB) also works, less accurately.
mkdir -p ~/whisper-models
curl -L -o ~/whisper-models/ggml-large-v3-turbo.bin \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo.bin

# 2b. optional, better speech: Qwen3-ASR via transcribe.cpp (2.2 GB, needs cmake).
#     Takes a glossary — put your names and jargon in "vocabulary" in
#     data/config.json. Whisper stays installed as the fallback.
tools/install-stt.sh

# 3. local LLM for note generation
brew install ollama        # or download from ollama.com
ollama pull qwen3.5:4b     # small default (5 GB RAM). Notes get much better
                           # with a big model: qwen4 if you have ~48 GB+ free

# 4. speaker-diarization models (optional but recommended)
mkdir -p data/models && cd data/models
curl -sL -O https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2
tar xjf sherpa-onnx-pyannote-segmentation-3-0.tar.bz2 && rm sherpa-onnx-pyannote-segmentation-3-0.tar.bz2
curl -sL -O https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/nemo_en_titanet_small.onnx
cd ../..

# 5. build + run clawd-scribe (steps 2b, 4 and 5 run from the checkout)
npm install
npm run build:native
npm start
```

Open **http://localhost:3123**, hit **● Record meeting**, and grant the two permissions macOS asks for (Screen Recording — that's how system audio capture works — and Microphone). The permissions attach to whatever launched the daemon (your terminal).

The daemon also serves the **LAN** by default — the startup log prints a
`http://<your-lan-ip>:3123` URL you can open from any machine on your network
to read meetings (there's no auth, so anyone on the network can too; set
`"host": "127.0.0.1"` in config to keep it this-machine-only).

### Survive reboots + permission grants: launch it as an .app

macOS ties the Screen Recording / Microphone grants to **whatever launched the
daemon**. Launch from a terminal and the grants attach to that terminal app;
launch `node` a different way later and macOS asks again (or silently records
nothing). The fix is a tiny .app bundle that always launches it the same way.
Build it from `app/` (the launcher points at this checkout) and install it:

```bash
tools/build-app.sh          # ad-hoc signed; --sign <identity> to use your own
ditto -x -k build/Clawd-Scribe.zip /Applications
```

Then run `tools/install-supervisor.sh` once. It installs a launchd agent that
restarts the daemon (through the .app, so the grants hold) whenever it is not
running, and replaces a daemon left over from an earlier login session — that
one keeps the port but macOS silently denies it the microphone and audio.

System audio only flows while a display is on, so a recording wakes the screen
and keeps it awake until it stops.

Grant the two permissions once when recording from an .app-launched daemon,
and they stick across restarts. (Restarting after a code update = quit the
`node` on port 3123, reopen the .app — the grants survive.)

## Usage

1. Hit **Record** when your meeting starts. Within a second the title becomes the calendar event you're in (see **Calendar** below). When meetings overlap, the others show as **also on now** buttons under the title: one tap swaps. Type a title and it's yours: nothing ever overwrites it.
2. The live transcript appears within ~15 seconds, labeled **Me** (your mic) or **Them** (system audio). A recording nobody stops ends by itself once the far side has been quiet for a while (`autoStop` in the config; 3 hours at most). Hover a line and hit its **✕** to delete it (small talk at the start, goodbyes at the end); the toast offers **Undo**. Deleted lines are gone from the notes, search and MCP too.
3. Type rough notes in **My notes** during the call — just fragments of what mattered.
4. Voices get numbers while you record (a line it isn't sure of just says **Them**). Hit **Stop** and a more careful pass runs over the whole recording; remote voices become **Speaker 1/2/3** chips — click a chip to type the person's real name.
5. Hit **✨ Generate**. The LLM merges your notes with the speaker-labeled transcript into structured notes (summary, key points, decisions, action items with owners).

**Who is who?** Your voice never needs diarizing — it arrives on its own channel (your mic), so "Me" is ground truth. Only the remote side is clustered by voice. Names come from two places: the **vision watcher** (below) auto-fills them when it can, and the rename chips are the manual override. Names persist per meeting and flow into the generated notes.

### OBS teleprompter (optional)

With OBS installed, **Set up OBS teleprompter** sits above the Record button. One press finds the meeting window, points the macOS Screen Capture in OBS's `teleprompter` scene at it, mirrors it for the glass, puts that scene in studio mode's preview, and opens the full-screen Preview projector on the teleprompter display if it isn't already there. Your live scene (the camera) is never changed: if the teleprompter scene or its capture is live, the button refuses. Turn on OBS's WebSocket server first (Tools → WebSocket Server Settings); the password is read from OBS. Set your own scene and display names under `obs` in `data/config.json`.

Press it again whenever the meeting moves to another window (a new call, or its tab dragged out): OBS doesn't follow it by itself, and refuses windows newer than its last look at the list, so the button refreshes that list first (`server/obs.js`).

When OBS starts, the projector is opened on the teleprompter by itself (`obs.openOnStart`). Untick **Save projectors on exit** in OBS (Settings → General): OBS saves the display's number, which can change with a reboot, and then opens it on the wrong screen.

### Claude Wingman (optional, not local)

A mustard button above **My notes** while recording. Off by default, and off again
when the call ends. While it is on you get:

- **Now**: what is being discussed, and what is being asked of you, with
  what led up to it (about every 30 s, sooner when someone says your name: set
  `diarization.selfNames`)
- **TLDR and topics** for the whole call (about every 3 min); click one to jump there
- **What did they just say?** on demand
- **Ask** anything about the call, or press **Look at the screen** to have Claude read
  the slides in the meeting window (with your question, if you typed one)
- **Questions**: when someone asks something that can be looked up, Haiku answers at
  once, then Opus takes a second look, searching the web when it needs to, and corrects it;
  each answer says whether the web was searched

**On a second screen.** Wingman can also open full screen on another Mac, such as a
touch screen under a teleprompter: big text, newest
question on top, drag to scroll. Set `wingman.screen` in `data/config.json` to
`{ "ssh": "user@that-mac.local", "name": "prompter" }`. That Mac needs Google Chrome,
someone logged in, and Remote Login on with your SSH key (connect once by hand first).
It opens and closes with Wingman. The page travels inside the SSH connection, so
nothing new is open on your network. If that Mac can't be reached, the panel in the
page works as usual.

**Hard words** (acronyms, EIPs, projects, jargon) are underlined: click one for what it
means here in a few words, then **Say more…** for the details. Looked up at that moment.

**To-dos.** When you take something on during the call ("I'll reply to Jack"), Wingman
offers to put it on your to-do list: Yes, No, or it goes away after 40 seconds. Set
`wingman.todoCommand` in `data/config.json` to the command that adds one, such as
`["/path/to/todo", "add"]`; the text becomes its last argument. Nothing is added
without a yes.

**Kept with the meeting.** The TLDR, topics, what was asked of you, questions and answers,
to-dos and looked-up words are saved in the meeting's `wingman.json`, and search and
[MCP](#ask-claude-about-your-calls-mcp) find them too. Deleting a transcript line later
doesn't change what Wingman already wrote about it.

**What leaves your machine while it is on:** the transcript text, including what the
others say and the call so far, plus the call's title, invitees' names and yours, go to
Claude; looked-up questions go to web search. **Look at the screen** also sends one
picture of the meeting window, each time you press it (Google Meet, Zoom and Jitsi:
it has to be sure from the title that the window is a call). Audio is never sent.

It runs the `claude` CLI on your own subscription. Put one `claude setup-token` per
plan in a private file as `CLAUDE_TOKEN_<NAME>=…` lines and set its path as
`wingman.tokensFile` in `data/config.json`. With several plans it uses the one with
room left whose week resets soonest, and moves to the next when one runs out. Only
the Mac that is recording can turn it on, unless you set `wingman.allowLan`.

**Calendar.** When you hit Record on an untitled meeting, the daemon reads your
Google Calendar out of your **real, logged-in Chrome**, through the
[clawd-browser](https://github.com/clawdbotatg/clawd-browser-extension) bridge
(its extension + a small local server; it must run on the same Mac as Chrome,
or set `calendar.bridge.token` for another machine). If a Google Calendar tab
showing today is open, that tab is read (read-only, well under a second). If
not, the scribe opens its own calendar tab **in the background** (your focus
never moves), reads it, and closes it (~5 s). Reads use the extension's
`select` command, which doesn't attach Chrome's debugger. Nothing reads your
calendar between Record taps.

Picking the meeting, from events running now or starting within
`lookaheadMin` (10): events you're a **guest** on (Google shows an RSVP word
on those) or with a video/URL location beat solo blocks; then a meeting that
just started or is about to beats one that's been running a while; then the
start closest to the tap. The title is the event's exact name, no rewording.
The runners-up become the **also on now** buttons.

**One writer per title** (`meta.titleSource`): the calendar may only replace
the default `Meeting <date>` title, once, and never after you've typed. No LLM
names anything (an LLM retitle that overwrote typed names was removed
2026-08-05). If the calendar can't be read, the recording starts exactly as
before and a toast says why.

`GET /api/calendar/now` answers "what event is on right now" for other tools.
Sources (`calendar.source`): `auto`/`bridge` (above, the default); `gcal`,
the legacy headless clone of your Chrome profile (`tools/gcal-clone.sh` +
`tools/gcal-peek.mjs`; its Google session expires within days, and killing a
clone once signed the real browser out, so opt-in only); `eventkit`, macOS
Calendar via `native/calpeek` (opt-in). `"calendar": { "enabled": false }`
turns it all off. `node tools/bridge-peek.mjs` shows what the scribe sees.

**The vision watcher.** While recording, a second native helper looks for a window whose title matches a meeting app (`meet`, `zoom`, `teams`, `webex` — configurable), captures one frame per second, OCRs it with Apple's on-device Vision framework, and finds the active-speaker border (Meet's blue / Zoom's green tile outline) by color clustering. That produces "Tom Chen's tile was highlighted from 4:10–4:25". After the meeting, voice cluster turns are matched against that timeline — consistent overlap means Speaker 2 *is* Tom Chen, and the chip is named automatically (your manual renames always win; ambiguous overlaps are left alone). Caveats: keep the meeting tab as the **active tab** of its browser window (its title is how the window is found — naturally true when you're in the call), and a 👁 badge in the sidebar shows which window is being watched. If the UI of Meet/Zoom changes their highlight colors, tweak `watcher.colors` in config. Everything stays on your machine. The only pictures saved are the meeting snapshots and small face crops for the speaker chips, in the meeting's folder.

**Record from your phone (in-person meetings).** Open the 📱 link at the bottom of the sidebar on your phone — `https://<mac-lan-ip>:3124/phone`, same wifi. The first time, Safari warns about the certificate (it's self-signed, made on your Mac); tap *Show Details → visit this website*. Tap **Record**, put the phone on the table, keep the screen on. The phone only streams audio; the Mac transcribes, identifies speakers and writes the notes as usual. Everyone in the room is one audio channel, so you are one of the voices; it knows yours from your earlier Mac recordings (`data/my-voice.json`, never leaves the Mac, delete it to forget) and names it. Calls running *on* the phone can't be recorded (iOS blocks it). Locking the screen pauses the mic; the gap is kept as silence.

## iPhone app (fully on the phone)

`ios/` is a native iPhone app that does the whole thing on the phone, no Mac:
records (keeps going with the screen locked), transcribes with Apple's
on-device speech recognition, and writes notes with Apple's on-device model
(Apple Intelligence). Meetings are plain files in the app's folder in the
Files app. Needs iOS 26 and an Apple Intelligence phone. No speaker names yet.

```bash
cd ios && xcodegen generate
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
xcodebuild -project Scribe.xcodeproj -scheme Scribe -destination 'generic/platform=iOS' \
  -derivedDataPath build -allowProvisioningUpdates build
xcrun devicectl device install app --device <device-id> build/Build/Products/Debug-iphoneos/Scribe.app
```

**Sending to a Mac.** A finished meeting is sent over Wi-Fi to scribe on a Mac
(`PUT /api/import/:id`, `server/import.js`), where it shows up next to the
Mac's own meetings and gets speaker ID. Set the Mac's address with the
computer button on the app's list (default `clawds-Mac-mini.local:3123`). A ✓
on a meeting means the Mac has it. No Mac in reach: it waits and goes the next
time the app is opened.

## Configuration

Edit `data/config.json` (created on first run):

```jsonc
{
  "port": 3123,
  "host": "0.0.0.0",      // serve the LAN; "127.0.0.1" = this machine only
  "whisperBin": "whisper-cli",
  "whisperModel": "/path/to/ggml-large-v3-turbo.bin",
  "whisperThreads": 4,
  "vocabulary": ["ECDSA", "Zama"],  // your names + jargon, for the Qwen3-ASR engine
  "llm": {
    "url": "http://localhost:11434",   // Ollama, or any OpenAI-compatible server (llama-server, LM Studio)
    "model": "qwen3.5:4b",
    "fallback": { "url": "http://localhost:11434", "model": "qwen3.5:4b" }  // optional: used when the main one is down
  },
  "https": { "enabled": true, "port": 3124 },  // self-signed https for the phone recorder
  "keepAudio": true,      // save audio.wav per meeting (~230 MB/hour, stereo)
  "chunkSeconds": 12,     // live-transcription chunk size
  "diarization": {
    "threshold": 1.1,     // lower = more speakers detected, higher = fewer
    "auto": true,         // identify speakers automatically on stop
    "live": true,         // number the voices during the recording too
    "selfNames": []       // your name on meeting tiles — never given to a remote voice (usually auto-detected)
  },
  "calendar": {
    "enabled": true,      // title recordings after the calendar event happening now
    "source": "auto",     // "auto"/"bridge" (your Chrome) | "gcal" (legacy clone) | "eventkit"
    "lookaheadMin": 10,   // an event starting this soon is a candidate at Record
    "bridge": { "url": "http://127.0.0.1:8765", "token": null }
  },
  "watcher": {
    "enabled": true,      // watch the meeting window during recording
    "patterns": ["meet", "zoom", "teams", "webex", "vdo.ninja"],
    "colors": [[26,115,232],[66,133,244],[168,199,250],[35,217,89]],  // highlight border colors
    "tolerance": 90
  },
  "chat": {
    "enabled": true,      // save the Meet / Jitsi / Zoom (web) chat, read from your Chrome tab
    "jitsiHosts": [],     // self-hosted Jitsi hostnames
    "pollSec": 5
  },
  "autoStop": {           // minutes; 0 = that rule off
    "quietMin": 10,       // far side quiet this long
    "overQuietMin": 3,    // the shorter wait once the call runs late:
    "overMin": 15,        //   this long past the calendar event's end, or
    "longMin": 60,        //   with no event, this long into the recording
    "maxMin": 180         // no matter what
  },
  "alerts": {
    "enabled": true,      // on-screen alarm when audio capture is dead
    "dialog": true,       // a dialog too, not just a notification
    "cooldownMin": 10,
    "preflight": true,    // test capture when the daemon starts
    "command": null       // shell command to run on an alarm ($SCRIBE_ALERT_REASON)
  }
}
```

To sanity-check the vision pipeline without a real meeting, open
`http://localhost:3123/fake-meet.html#go` — a mock Meet page that cycles the
active-speaker border between two named tiles.

## Ask Claude about your calls (MCP)

clawd-scribe ships a local [MCP](https://modelcontextprotocol.io) server (`mcp/server.js`,
zero dependencies) so Claude Desktop / Claude Code can **search, list, and read every call
you've recorded** — transcripts with speaker names, your notes, and the generated summaries.
It reads the same `data/meetings/` files directly, so it works even when the daemon is down,
and nothing leaves your machine: the tools are read-only file access, not a network service.

Two transports, same tools:

- **HTTP (easiest)** — the daemon serves MCP at `http://localhost:3123/mcp`. One line,
  no paths: `claude mcp add --scope user --transport http clawd-scribe http://localhost:3123/mcp`
  — or add that URL as a custom connector in Claude Desktop. Needs the daemon running.
- **stdio** — Claude spawns `mcp/server.js` directly, so your call history is readable
  even when the daemon is down:

```json
// Claude Desktop — ~/Library/Application Support/Claude/claude_desktop_config.json
// use an absolute node path (GUI apps don't see homebrew's PATH)
{ "mcpServers": { "clawd-scribe": {
  "command": "/opt/homebrew/bin/node",
  "args": ["/path/to/clawd-scribe/mcp/server.js"] } } }
```

The easy way to get either: hit **🔌 Connect Claude** at the bottom of the sidebar — it
gives one block to paste into any Claude agent: the server's URL, the `claude mcp add`
line, and how to use the tools.

Tools: `search_meetings` (full-text across everything), `list_meetings`, `get_meeting`
(notes + summary), `get_transcript` (word-for-word, paged). Point the server at a
different data folder with `SCRIBE_DATA=/path/to/data`.

## How it works

```
┌─────────────┐ 16k stereo PCM  ┌──────────────┐  chunks   ┌─────────────┐
│  audiocap   │ L=mic R=system  │  node daemon │──────────▶│ whisper-cli │
│ (Swift/SCK) │ ───────────────▶│              │◀──────────│  (local)    │
│ system+mic  │     stdout      │  localhost   │   text    └─────────────┘
└─────────────┘                 │  :3123       │  audio.wav  ┌────────────┐
                                │   ▲  │       │────────────▶│ sherpa-onnx│
                                │   │  │       │◀────────────│ diarization│
                                │   │  │       │  speakers   └────────────┘
                                │   ▲  │       │  transcript+notes ┌────────┐
                       web UI ──┘   │  └──────────────────────────▶│ Ollama │
                       (ws live)    └────────── markdown notes ◀───└────────┘
```

- `native/AudioCapture.swift` — captures system audio + mic with ScreenCaptureKit as **separate channels** of 16 kHz stereo PCM on stdout (L = you, R = everyone else). Chunks are cut at the quietest moment so words don't get split.
- `server/` — zero-framework Node daemon: REST + WebSocket + static UI. Both channels transcribed independently (serial whisper queue), envelope-correlation echo gate, diarization in a worker child process, streaming Ollama summaries.
- `web/` — vanilla JS single page, no build step.
- `data/meetings/<id>/` — `meta.json` (incl. speaker names), `transcript.json` (per-segment `who`/`speaker`), `notes.md`, `summary.md`, `audio.wav` (stereo), `chat.json` (the call's chat), `vision.json` + `faces/` + `shots/` (from the meeting window), `turns.json` (speaker ID).
- `npm test` runs the tests (no audio, browser or model needed).

## Privacy & security

The design goal is **CROPS** — censorship-resistant, open source, private, secure:

- **No cloud, no accounts, no telemetry** (Claude Wingman, off by default, is the one exception). At runtime it talks to your own Ollama at `localhost:11434` and, for the calendar and meeting chat, to the clawd-browser bridge on this Mac, which reads pages your Chrome already has open or opens your own Google Calendar. The daemon serves your local network by default (`"host": "0.0.0.0"`) so other machines can read meetings — set `"host": "127.0.0.1"` to bind loopback only. It is never reachable from the internet unless you port-forward it yourself.
- **Open source stack.** whisper.cpp (MIT), sherpa-onnx (Apache-2.0), Ollama (MIT), open-weight models (Whisper, pyannote, TitaNet, Qwen). The two closed-source pieces are Apple frameworks that run entirely on-device: ScreenCaptureKit (audio capture) and Vision (OCR).
- **Your data is plain files.** Everything lives in `data/` — grep it, back it up, encrypt it, delete it. Nothing is hidden in a database or synced anywhere.
- **Easy to audit.** ~8,000 lines plus the iPhone app, three npm dependencies (`ws`, `sherpa-onnx-node`, and `playwright-core` for the legacy calendar source only), no framework, no build step for the UI.

External touchpoints are setup-time only: Homebrew, npm, and model downloads from Hugging Face / GitHub releases. After setup, recording, transcripts and notes work fully offline.

Known soft spots (PRs welcome): the API has no auth token (anyone on your LAN can read meetings under the default `host` — bind `127.0.0.1` on networks you don't trust), meetings are not encrypted at rest (use FileVault), and it's macOS-only.

## License

MIT
