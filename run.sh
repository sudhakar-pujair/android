#!/usr/bin/env bash
#
# run.sh — start / stop / status / restart the Booking Automation dashboard
# (Express + React) as a DETACHED background process.
#
# Running the server this way survives Ctrl+C and closing the terminal, because
# the process is launched with nohup and disowned, and its PID is tracked in a
# pidfile. Works on macOS and Linux. Lives in the project root and drives the
# dashboard/ Express server.
#
# Usage, from the project root (or via its path):
#   ./run.sh start      # start in the background (no-op if already up)
#   ./run.sh stop       # stop the running server
#   ./run.sh status     # report running/stopped + PID + port
#   ./run.sh restart    # build the client (npm run build), then stop and start
#   ./run.sh build      # build the client only
#   ./run.sh logs       # tail the server log (Ctrl+C to stop tailing)
#
# Environment overrides (passed through to the server; see README):
#   PORT (default 5005), HOST (default 127.0.0.1),
#   APP_USERNAME, APP_PASSWORD, APP_SECRET_KEY, NODE_BIN, ENGINE_DIR, PYTHON_BIN, CLIENT_DIST
#
# Example with login protection:
#   APP_USERNAME=admin APP_PASSWORD=secret \
#     APP_SECRET_KEY=$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))") \
#     ./run.sh start

set -euo pipefail

# Resolve the project root (this script's dir) and the dashboard dir under it, so
# it works regardless of the caller's cwd. The Express server runs from dashboard/.
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT_DIR="$ROOT_DIR/dashboard"
cd "$SCRIPT_DIR"

APP_NAME="booking-dashboard"
ENTRY="server/src/index.js"
PID_FILE="$SCRIPT_DIR/.dashboard.pid"
# All logs live under one directory at the project root: <repo>/logs. The
# server writes its own access.log/error.log under logs/server/; there is no
# separate dashboard.log. The detached process's own stdout/stderr (the
# "listening on..." line and any startup crash before the app logger is up) is
# appended to the server error log so no diagnostic is lost.
LOG_DIR="$ROOT_DIR/logs/server"
LOG_FILE="$LOG_DIR/error.log"
mkdir -p "$LOG_DIR"
PORT="${PORT:-5005}"
HOST="${HOST:-127.0.0.1}"
NODE_BIN="${NODE_BIN:-node}"

log()  { printf '%s\n' "$*"; }
warn() { printf '\033[0;33m%s\033[0m\n' "$*"; }
err()  { printf '\033[0;31m%s\033[0m\n' "$*" >&2; }

# Return 0 if $1 is a live PID.
is_alive() {
  local pid="$1"
  [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null
}

# Echo the tracked PID if the pidfile points at a live process, else nothing.
running_pid() {
  [[ -f "$PID_FILE" ]] || return 0
  local pid
  pid="$(cat "$PID_FILE" 2>/dev/null || true)"
  if is_alive "$pid"; then
    echo "$pid"
  fi
}

# ---- Taking over the port from another branch's dashboard ----
# The PID listening on $PORT, if any (empty when lsof is missing or the port is free).
port_pid() { { lsof -nP -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null || true; } | head -n 1; }
# The working directory of a PID.
pid_cwd() { { lsof -a -p "$1" -d cwd -Fn 2>/dev/null || true; } | sed -n 's/^n//p' | head -n 1; }
# A booking engine (Python srivani_booking or C# srivani-book) is running.
booking_running() { pgrep -f 'srivani_booking|srivani-book' >/dev/null 2>&1; }
# Is PID a dashboard of THIS project: the Node server (server/src/index.js)
# or the C# dashboard (srivani-dashboard), run from inside this folder?
project_dashboard() {
  local cmd cwd
  cmd="$(ps -o command= -p "$1" 2>/dev/null || true)"
  cwd="$(pid_cwd "$1")"
  [[ "$cwd" == "$ROOT_DIR" || "$cwd" == "$ROOT_DIR"/* ]] || return 1
  [[ "$cmd" == *"server/src/index.js"* || "$cmd" == *"srivani-dashboard"* ]]
}
# Stop PID gracefully (SIGTERM: a dashboard stops a booking in progress and
# releases the locked username first), forcing it after 35 s.
stop_pid() {
  local p="$1" waited=0
  kill -TERM "$p" 2>/dev/null || true
  while is_alive "$p" && (( waited < 70 )); do sleep 0.5; waited=$((waited + 1)); done
  is_alive "$p" && kill -9 "$p" 2>/dev/null || true
}
# If something else holds the port: replace this project's dashboard from
# another branch (unless a booking is running); refuse anything else.
take_over_port() {
  local holder what
  holder="$(port_pid)"
  if [[ -z "$holder" ]]; then
    if ! command -v lsof >/dev/null 2>&1 && curl -s -o /dev/null --max-time 2 "http://$HOST:$PORT/"; then
      err "Port $PORT is already in use by another program (install lsof to identify it)."
      exit 1
    fi
    return 0
  fi
  what="$(ps -o command= -p "$holder" 2>/dev/null | cut -c1-60 || true)"
  if ! project_dashboard "$holder"; then
    err "Port $PORT is already in use by $what (PID $holder), not by this project's dashboard."
    err "Stop that program first, or start this one on another port: PORT=5006 $0 start"
    exit 1
  fi
  if booking_running; then
    err "A booking is running in the dashboard from another branch ($what, PID $holder)."
    err "Not replacing it now. Let the booking finish (or stop it there), then run: $0 start"
    exit 1
  fi
  log "Stopping the dashboard from another branch on port $PORT ($what, PID $holder) ..."
  stop_pid "$holder"
  rm -f "$ROOT_DIR/dotnet/.dashboard.pid"
  if [[ -n "$(port_pid)" ]]; then
    err "Port $PORT is still in use after stopping PID $holder."
    exit 1
  fi
}

start() {
  local pid
  pid="$(running_pid)"
  if [[ -n "$pid" ]]; then
    warn "Already running (PID $pid) on http://$HOST:$PORT"
    return 0
  fi
  # Clean up a stale pidfile (process died without stop).
  [[ -f "$PID_FILE" ]] && rm -f "$PID_FILE"
  # The port may be held by this project's dashboard left running from another
  # branch (the C# dashboard, or a Node server from another checkout). Replace
  # it with this branch's dashboard; leave anything else alone.
  take_over_port

  if [[ ! -f "$ENTRY" ]]; then
    err "Server entry not found at $SCRIPT_DIR/$ENTRY. Run the installer (./install.sh) or: cd dashboard && npm run install:all"
    exit 1
  fi
  if ! command -v "$NODE_BIN" >/dev/null 2>&1; then
    err "Node not found (NODE_BIN=$NODE_BIN). Install Node.js 18+ or set NODE_BIN."
    exit 1
  fi

  local engine_dir="${ENGINE_DIR:-${JS_DIR:-$SCRIPT_DIR/engine}}"
  if [[ -z "${PYTHON_BIN:-}" && ! -x "$engine_dir/.venv/bin/python" ]]; then
    warn "Engine venv not found at $engine_dir/.venv (run ./install.sh or set PYTHON_BIN); bookings will fall back to system python3."
  fi
  log "Starting $APP_NAME on http://$HOST:$PORT ..."
  # Detach fully: nohup ignores SIGHUP (terminal close), the trailing & backgrounds
  # it, and disown removes it from this shell's job table so Ctrl+C never reaches it.
  # setsid (Linux) puts it in its own session; macOS lacks setsid, so fall back to
  # nohup alone, which is sufficient there.
  # stdin is detached too, so the server never holds this terminal open.
  HOST="$HOST" PORT="$PORT" nohup "$NODE_BIN" "$ENTRY" </dev/null >>"$LOG_FILE" 2>&1 &
  local new_pid=$!
  disown "$new_pid" 2>/dev/null || true
  echo "$new_pid" > "$PID_FILE"

  # Give it a moment and confirm it stayed up.
  sleep 1
  if is_alive "$new_pid"; then
    log "Started (PID $new_pid). Logs: $LOG_FILE"
  else
    err "Failed to start; last log lines:"
    tail -n 15 "$LOG_FILE" 2>/dev/null || true
    rm -f "$PID_FILE"
    exit 1
  fi
}

stop() {
  local pid
  pid="$(running_pid)"
  if [[ -z "$pid" ]]; then
    warn "Not running."
    rm -f "$PID_FILE" 2>/dev/null || true
    return 0
  fi
  log "Stopping (PID $pid) ..."
  # Graceful first (SIGTERM), then force (SIGKILL) if it does not exit in time.
  kill "$pid" 2>/dev/null || true
  local waited=0
  while is_alive "$pid" && (( waited < 10 )); do
    sleep 0.5
    waited=$((waited + 1))
  done
  if is_alive "$pid"; then
    warn "Did not stop gracefully; forcing (SIGKILL)."
    kill -9 "$pid" 2>/dev/null || true
    sleep 0.5
  fi
  rm -f "$PID_FILE"
  log "Stopped."
}

status() {
  local pid
  pid="$(running_pid)"
  if [[ -n "$pid" ]]; then
    log "RUNNING — PID $pid on http://$HOST:$PORT"
    echo "  pidfile: $PID_FILE"
    echo "  logfile: $LOG_FILE"
    return 0
  fi
  if [[ -f "$PID_FILE" ]]; then
    warn "STOPPED — stale pidfile present ($PID_FILE); the process is gone."
  else
    warn "STOPPED — not running."
  fi
  return 1
}

# Build the React client (dashboard: npm run build -> client/dist).
build() {
  if ! command -v npm >/dev/null 2>&1; then
    err "npm not found. Install Node.js 18+ (it includes npm)."
    return 1
  fi
  if [[ ! -d "$SCRIPT_DIR/client/node_modules" ]]; then
    err "Client dependencies are missing. Run: cd dashboard && npm run install:all"
    return 1
  fi
  log "Building the client (npm run build) ..."
  if ! npm run build --silent; then
    err "Client build failed; see the errors above."
    return 1
  fi
  log "Client built."
}
restart() {
  # Build first: if the build fails, the running server is left as it is.
  if ! build; then
    err "Not restarting: the client build failed. The running server (if any) is unchanged."
    exit 1
  fi
  stop
  start
}

logs() {
  # Tail the server's access + error logs together.
  local access="$ROOT_DIR/logs/server/access.log"
  local errlog="$ROOT_DIR/logs/server/error.log"
  local targets=()
  [[ -f "$access" ]] && targets+=("$access")
  [[ -f "$errlog" ]] && targets+=("$errlog")
  if [[ ${#targets[@]} -eq 0 ]]; then
    warn "No server logs yet under $ROOT_DIR/logs/server/."
    return 0
  fi
  tail -n 50 -f "${targets[@]}"
}

case "${1:-}" in
  start)   start ;;
  stop)    stop ;;
  status)  status ;;
  restart) restart ;;
  build)   build ;;
  logs)    logs ;;
  *)
    echo "Usage: $0 {start|stop|status|restart|build|logs}" >&2
    exit 2
    ;;
esac
