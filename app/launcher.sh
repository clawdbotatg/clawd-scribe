#!/bin/bash
# Start the daemon if needed, then open the UI.
PROJECT="__PROJECT__"
NODE="$(command -v node || echo /opt/homebrew/bin/node)"
[ -x "$NODE" ] || NODE=/opt/homebrew/bin/node
PORT=3123
LOG="$HOME/Library/Logs/clawd-scribe.log"
mkdir -p "$(dirname "$LOG")"
if ! curl -s -o /dev/null "http://localhost:$PORT"; then
  cd "$PROJECT" || exit 1
  nohup "$NODE" server/index.js >> "$LOG" 2>&1 &
  for i in $(seq 1 30); do
    curl -s -o /dev/null "http://localhost:$PORT" && break; sleep 0.5
  done
fi
# Started by the supervisor (tools/scribe-supervisor.sh) to bring the daemon
# back: no browser window.
[ "$1" = "--no-ui" ] && exit 0
# Several Chromes run off the same bundle on this Mac (the openclaw bot, the
# scheduler's headless clone). A plain `open <url>` hands the URL to whichever
# instance registered first — an invisible one — so "nothing happens" (2026-09-21).
# Launch the binary directly against the real (Default) profile instead: Chrome
# routes it to the running instance of THAT user-data-dir, or starts one.
CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
if [ -x "$CHROME" ]; then
  "$CHROME" --profile-directory=Default "http://localhost:$PORT" >/dev/null 2>&1 &
  disown
  # Handing the URL to a running Chrome doesn't activate it: the tab lands in
  # a window behind whatever's in front (2026-10-05). Raise the instance that
  # owns the Default profile's lock.
  sleep 1
  PID="$(readlink "$HOME/Library/Application Support/Google/Chrome/SingletonLock" | sed 's/.*-//')"
  [ -n "$PID" ] && osascript -e "tell application \"System Events\" to set frontmost of (first process whose unix id is $PID) to true" >/dev/null 2>&1
else
  open "http://localhost:$PORT"
fi
