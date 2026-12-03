#!/bin/bash
# Keeps the clawd-scribe daemon alive. Run by launchd (com.clawd.scribe, see
# tools/install-supervisor.sh), one instance per login session.
#
# Two failures this exists for (both 2026-12-03):
#  1. The daemon is a detached `node`, so it outlives the login session that
#     started it. After WindowServer restarted (06:11) the old daemon kept the
#     port but belonged to a dead session: macOS denied it the microphone and
#     system audio, and the UI blamed "permission". A daemon older than the
#     current login session is therefore replaced.
#  2. When the daemon exited to relaunch itself, nothing brought it back.
#
# It always launches through the .app (LaunchServices), never `node` directly:
# macOS attributes the recording permissions to whatever launched the daemon.
PORT="${SCRIBE_PORT:-3123}"
APP="${SCRIBE_APP:-/Applications/Clawd Scribe.app}"
LOG="$HOME/Library/Logs/clawd-scribe.log"
mkdir -p "$(dirname "$LOG")"

PROJECT="$(cd "$(dirname "$0")/.." && pwd -P)"

log() { echo "$(date '+%Y-%m-%d %H:%M:%S') [supervisor] $*" >> "$LOG"; }
daemon_pid() { /usr/sbin/lsof -nP -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | head -1; }
started() { # epoch seconds a pid started at
  local s; s="$(LC_ALL=C ps -o lstart= -p "$1" 2>/dev/null | sed 's/ *$//')"
  [ -n "$s" ] && LC_ALL=C date -j -f "%a %b %d %T %Y" "$s" +%s 2>/dev/null
}

# Only ever signal OUR daemon: node running server/index.js from this checkout.
# Anything else on the port is left alone.
is_ours() {
  ps -o command= -p "$1" 2>/dev/null | grep -q "server/index.js" || return 1
  local cwd; cwd="$(/usr/sbin/lsof -a -p "$1" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1)"
  [ -n "$cwd" ] && [ "$(cd "$cwd" 2>/dev/null && pwd -P)" = "$PROJECT" ]
}

# 1. a daemon left over from an earlier login session → replace it
d="$(daemon_pid)"
[ -n "$d" ] && ! is_ours "$d" && d=""
lw="$(pgrep -x loginwindow | head -1)"
if [ -n "$d" ] && [ -n "$lw" ]; then
  ds="$(started "$d")"; ls_="$(started "$lw")"
  if [ -n "$ds" ] && [ -n "$ls_" ] && [ "$ds" -lt "$ls_" ]; then
    log "daemon pid $d predates this login session — replacing it"
    # SIGINT is the daemon's clean exit: it stops and finalizes a recording
    # first (audio is saved before it waits on transcription). Force it only
    # if it is still there after 3 minutes.
    kill -INT "$d" 2>/dev/null
    for _ in $(seq 1 180); do kill -0 "$d" 2>/dev/null || break; sleep 1; done
    kill -9 "$d" 2>/dev/null
  fi
fi

# 2. nothing listening → launch it (three misses in a row, so a daemon that is
# busy relaunching itself gets the first go)
misses=0
while :; do
  if [ -n "$(daemon_pid)" ]; then
    misses=0
  else
    misses=$((misses + 1))
    if [ "$misses" -ge 3 ]; then
      log "daemon is down — launching it"
      /usr/bin/open -g -a "$APP" --args --no-ui
      misses=0
      sleep 20
    fi
  fi
  sleep 4
done
