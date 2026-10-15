#!/bin/bash
# Control script for the Booking Automation Launcher web server.
#
# Usage:
#   ./run.sh start     Bootstrap venv, install deps, start server in background
#   ./run.sh stop      Stop the running server
#   ./run.sh status    Show whether the server is running
#   ./run.sh restart   Stop then start
#
# The server runs detached; its console output goes to logs/server.log.
# Application access/error logs are written to logs/access.log and
# logs/error.log by app.py itself.
#
# Authentication (set these in the environment before starting; never commit
# real values):
#   APP_USERNAME     Login username. Optional; defaults to "admin".
#   APP_PASSWORD     Login password. REQUIRED to protect the app — if unset,
#                    login is disabled and the app is left UNPROTECTED.
#   APP_SECRET_KEY   Secret used to sign session cookies. Set this so sessions
#                    survive a restart; if unset, a random key is generated at
#                    startup and users are logged out on every restart.
# Example:
#   APP_USERNAME=admin APP_PASSWORD=... APP_SECRET_KEY=... ./run.sh start
set -euo pipefail

cd "$(dirname "$0")"

VENV=".venv"
# Host/port can be overridden from the environment. Default port 5001 avoids
# the macOS AirPlay Receiver / Control Center conflict on 5000.
HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-5001}"
export HOST PORT
LOG_DIR="logs"
PID_FILE="$LOG_DIR/server.pid"
SERVER_LOG="$LOG_DIR/server.log"

mkdir -p "$LOG_DIR"

# Return the PID of a live server (from the PID file), or empty string.
running_pid() {
  if [ -f "$PID_FILE" ]; then
    local pid
    pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      echo "$pid"
      return 0
    fi
  fi
  return 1
}

bootstrap() {
  if [ ! -d "$VENV" ]; then
    python3 -m venv "$VENV"
  fi
  # shellcheck disable=SC1091
  source "$VENV/bin/activate"
  pip install --quiet --upgrade pip
  pip install --quiet -r requirements.txt
}

start() {
  if pid="$(running_pid)"; then
    echo "Already running (PID $pid) on http://$HOST:$PORT"
    return 0
  fi
  # Clean up a stale PID file if present.
  rm -f "$PID_FILE"

  bootstrap

  echo "Starting Booking Automation Launcher on http://$HOST:$PORT"
  # Launch detached; capture console output in server.log.
  nohup python app.py >>"$SERVER_LOG" 2>&1 &
  local pid=$!
  echo "$pid" >"$PID_FILE"

  # Give it a moment and confirm it stayed up.
  sleep 1
  if kill -0 "$pid" 2>/dev/null; then
    echo "Started (PID $pid). Logs: $SERVER_LOG, $LOG_DIR/access.log, $LOG_DIR/error.log"
  else
    echo "Failed to start. Check $SERVER_LOG" >&2
    rm -f "$PID_FILE"
    return 1
  fi
}

stop() {
  if pid="$(running_pid)"; then
    echo "Stopping server (PID $pid)..."
    kill "$pid"
    # Wait up to ~5s for a graceful exit, then force-kill.
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      if kill -0 "$pid" 2>/dev/null; then
        sleep 0.5
      else
        break
      fi
    done
    if kill -0 "$pid" 2>/dev/null; then
      echo "Still running; force killing..."
      kill -9 "$pid" 2>/dev/null || true
    fi
    rm -f "$PID_FILE"
    echo "Stopped."
  else
    echo "Not running."
    rm -f "$PID_FILE"
  fi
}

status() {
  if pid="$(running_pid)"; then
    echo "Running (PID $pid) on http://$HOST:$PORT"
    return 0
  fi
  echo "Not running."
  return 1
}

restart() {
  stop
  start
}

cmd="${1:-start}"
case "$cmd" in
  start)   start ;;
  stop)    stop ;;
  status)  status ;;
  restart) restart ;;
  *)
    echo "Usage: $0 {start|stop|status|restart}" >&2
    exit 2
    ;;
esac
