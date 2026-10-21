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
# The browser is auto-detected for macOS, Linux (Ubuntu: google-chrome /
# chromium / chromium-browser), and Windows (Git Bash/WSL). Override with CHROME=.
#
# NOTE: this needs a graphical desktop. On a headless Ubuntu SERVER there is no
# screen to show the checkout page you pay in; run it on a machine with a
# desktop, or use xvfb/X-forwarding/VNC. The script warns if no display is found.
#
# Usage, from the repo root:
#   ./start-chrome-debug.sh                       # port 9333, dedicated debug profile
#   PORT=9444 ./start-chrome-debug.sh             # custom port (match payment_remote_debugging_port)
#   CHROME=/usr/bin/chromium ./start-chrome-debug.sh   # explicit browser path
#
# After it reports the port is live, open the launcher at http://127.0.0.1:5001
# IN THAT CHROME WINDOW and run your booking. Checkout opens as a tab there.

set -euo pipefail

PORT="${PORT:-9333}"
PROFILE_DIR="${PROFILE_DIR:-$HOME/.chrome-debug-booking}"
ENDPOINT="http://127.0.0.1:${PORT}/json/version"

log()  { printf '\033[0;32m[chrome-debug]\033[0m %s\n' "$*"; }
warn() { printf '\033[0;33m[chrome-debug]\033[0m %s\n' "$*"; }
err()  { printf '\033[0;31m[chrome-debug]\033[0m %s\n' "$*" >&2; }

# Resolve a Chrome/Chromium/Edge binary across macOS, Linux and Windows (Git
# Bash/WSL). Honor an explicit CHROME override first; otherwise probe the
# common names/paths for the current OS.
find_chrome() {
  if [[ -n "${CHROME:-}" ]]; then
    [[ -x "$CHROME" ]] && { echo "$CHROME"; return 0; }
    return 1
  fi
  local candidates=()
  case "$(uname -s)" in
    Darwin)
      candidates=(
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
        "/Applications/Chromium.app/Contents/MacOS/Chromium"
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"
      ) ;;
    Linux)
      # Prefer names on PATH (works for Ubuntu apt/snap installs), then common paths.
      candidates=(
        "$(command -v google-chrome 2>/dev/null || true)"
        "$(command -v google-chrome-stable 2>/dev/null || true)"
        "$(command -v chromium 2>/dev/null || true)"
        "$(command -v chromium-browser 2>/dev/null || true)"
        "$(command -v microsoft-edge 2>/dev/null || true)"
        "/usr/bin/google-chrome" "/usr/bin/google-chrome-stable"
        "/usr/bin/chromium" "/usr/bin/chromium-browser"
        "/snap/bin/chromium"
      ) ;;
    MINGW*|MSYS*|CYGWIN*)
      candidates=(
        "/c/Program Files/Google/Chrome/Application/chrome.exe"
        "/c/Program Files (x86)/Google/Chrome/Application/chrome.exe"
        "$(command -v chrome 2>/dev/null || true)"
      ) ;;
  esac
  local c
  for c in "${candidates[@]}"; do
    [[ -n "$c" && -x "$c" ]] && { echo "$c"; return 0; }
  done
  return 1
}

# Already up? Then there is nothing to do — reuse it.
if curl -s --max-time 2 "$ENDPOINT" >/dev/null 2>&1; then
  log "A debuggable Chrome is already listening on port ${PORT}. Reusing it."
  log "Open http://127.0.0.1:5001 in that window and run your booking."
  exit 0
fi

CHROME="$(find_chrome || true)"
if [[ -z "${CHROME:-}" ]]; then
  err "No Chrome/Chromium/Edge browser found automatically."
  err "Install one (Ubuntu: 'sudo apt-get install -y chromium-browser' or"
  err "install Google Chrome), or set CHROME=/path/to/your/browser and re-run."
  exit 1
fi
log "Using browser: $CHROME"

# Headless-server guard (Linux only): a GUI checkout window needs a display, and
# Option A relies on YOU seeing that window to complete payment manually. Without
# a display the launched Chrome has no screen to show checkout on.
if [[ "$(uname -s)" == "Linux" && -z "${DISPLAY:-}" && -z "${WAYLAND_DISPLAY:-}" ]]; then
  warn "No graphical display detected (DISPLAY/WAYLAND_DISPLAY are unset)."
  warn "This looks like a headless server. The checkout browser needs a desktop"
  warn "session to show the payment page you complete by hand. Options:"
  warn "  - Run the booking + this browser on a machine WITH a desktop, or"
  warn "  - Use a virtual display (xvfb-run) / X forwarding / a VNC desktop, or"
  warn "  - Set payment flags so checkout is not auto-opened and pay via the"
  warn "    saved checkout URL on a machine with a browser."
  warn "Continuing anyway in case a display is available another way..."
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
