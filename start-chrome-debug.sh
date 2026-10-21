#!/usr/bin/env bash
#
# start-chrome-debug.sh — launch Chrome with remote debugging so the booking
# payment checkout can open as a NEW TAB in it (see the payment section of the
# branch README).
#
# The booking script attaches to a Chrome listening on --remote-debugging-port
# and opens the TTD checkout as a tab there. This helper starts such a Chrome
# with a DEDICATED profile dir, so it does NOT collide with your everyday
# Chrome's profile lock (the "Failed to create SingletonLock" error) and you do
# not have to quit your normal browser.
#
# Usage, from the repo root:
#   ./start-chrome-debug.sh            # port 9333, dedicated debug profile
#   PORT=9444 ./start-chrome-debug.sh  # custom port (match payment_remote_debugging_port)
#
# After it reports the port is live, open the launcher at http://127.0.0.1:5001
# IN THAT CHROME WINDOW and run your booking. Checkout opens as a tab there.

set -euo pipefail

PORT="${PORT:-9333}"
PROFILE_DIR="${PROFILE_DIR:-$HOME/.chrome-debug-booking}"
CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
ENDPOINT="http://127.0.0.1:${PORT}/json/version"

log()  { printf '\033[0;32m[chrome-debug]\033[0m %s\n' "$*"; }
warn() { printf '\033[0;33m[chrome-debug]\033[0m %s\n' "$*"; }
err()  { printf '\033[0;31m[chrome-debug]\033[0m %s\n' "$*" >&2; }

# Already up? Then there is nothing to do — reuse it.
if curl -s --max-time 2 "$ENDPOINT" >/dev/null 2>&1; then
  log "A debuggable Chrome is already listening on port ${PORT}. Reusing it."
  log "Open http://127.0.0.1:5001 in that window and run your booking."
  exit 0
fi

if [[ ! -x "$CHROME" ]]; then
  err "Chrome not found at: $CHROME"
  err "Set CHROME=/path/to/your/chrome and re-run."
  exit 1
fi

mkdir -p "$PROFILE_DIR"
log "Launching Chrome with remote debugging on port ${PORT}"
log "  profile dir: ${PROFILE_DIR}"

# Launch detached so this script can return; Chrome keeps running.
"$CHROME" \
  --remote-debugging-port="$PORT" \
  --user-data-dir="$PROFILE_DIR" \
  --no-first-run \
  --no-default-browser-check \
  >/dev/null 2>&1 &

# Wait up to ~15s for the DevTools endpoint to answer.
deadline=$(( SECONDS + 15 ))
while ! curl -s --max-time 2 "$ENDPOINT" >/dev/null 2>&1; do
  if (( SECONDS > deadline )); then
    err "Chrome did not expose the debugging port within 15s."
    err "If a normal Chrome is already running on your default profile, this"
    err "dedicated-profile launch should still work; check for errors above."
    exit 1
  fi
  sleep 0.25
done

log "Chrome is live and debuggable on port ${PORT}."
log "Now open http://127.0.0.1:5001 IN THIS CHROME WINDOW and run your booking;"
log "the payment checkout will open as a new tab in it."
