#!/usr/bin/env bash
#
# install.sh — one-shot installer for the whole Booking Automation project.
#
# Target: Ubuntu (e.g. an EC2 server) or macOS. Installs everything needed to
# run both the web UI and the booking branches:
#   1. System prerequisites (Python 3.10+, pip, venv, git) via apt on Ubuntu.
#   2. The web server venv (server/.venv) with Flask.
#   3. Each branch's capture venv (queue/.venv-capture, retry/.venv-capture)
#      with Playwright + Chromium + the Linux system libs Chromium needs.
#   4. (Optional) The systemd service so the web UI starts on boot, via
#      deploy/install-service.sh — only with --deploy (or DEPLOY=1) on a
#      systemd host, and it needs sudo/root.
#
# Usage, from the repo root:
#   chmod +x install.sh
#   ./install.sh                 # install venvs + browsers only
#   ./install.sh --deploy        # also install + enable the systemd service
#   sudo DEPLOY=1 ./install.sh   # same, via env var
#
# Safe to re-run: existing venvs are reused and configs are left untouched.
#
# After it finishes, start the web UI with:
#   cd server && ./run.sh start      # http://127.0.0.1:5001
#
# NOTE: the payment checkout step opens a VISIBLE browser and needs a graphical
# display session. On a headless Ubuntu server, run it under a desktop, X
# forwarding, or a virtual display (xvfb), or set "open_payment_page": false
# in the branch config.

set -euo pipefail

# ----------------------------------------------------------------------------
# Resolve the repo root so the script works regardless of the caller's cwd.
# ----------------------------------------------------------------------------
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

MIN_PY_MAJOR=3
MIN_PY_MINOR=10
SERVER_DIR="$ROOT_DIR/server"
SERVER_VENV="$SERVER_DIR/.venv"
BRANCHES=(queue retry)

# Opt-in deployment: install + enable the systemd service after the venvs are
# built. Enabled by --deploy / -d on the command line or DEPLOY=1 in the env.
DEPLOY="${DEPLOY:-0}"
for arg in "$@"; do
  case "$arg" in
    --deploy|-d) DEPLOY=1 ;;
    *) ;;
  esac
done

log()  { printf '\033[0;32m[install]\033[0m %s\n' "$*"; }
warn() { printf '\033[0;33m[install]\033[0m %s\n' "$*"; }
err()  { printf '\033[0;31m[install]\033[0m %s\n' "$*" >&2; }

run_as_root() {
  if [[ "$EUID" -eq 0 ]]; then
    "$@"
  elif command -v sudo >/dev/null 2>&1; then
    sudo "$@"
  else
    err "Installing system dependencies requires root or sudo. Re-run as root or install sudo."
    return 1
  fi
}

install_apt_packages() {
  run_as_root apt-get update
  run_as_root apt-get install -y "$@"
}

find_python() {
  for candidate in python3.13 python3.12 python3.11 python3.10 python3 python; do
    if command -v "$candidate" >/dev/null 2>&1; then
      if "$candidate" -c "import sys; sys.exit(0 if sys.version_info[:2] >= ($MIN_PY_MAJOR, $MIN_PY_MINOR) else 1)" 2>/dev/null; then
        echo "$candidate"
        return 0
      fi
    fi
  done
  return 1
}

# ----------------------------------------------------------------------------
# 1. System prerequisites (Ubuntu). On macOS this block is skipped; install
#    Python 3.10+ via Homebrew yourself if the check below fails.
# ----------------------------------------------------------------------------
if command -v apt-get >/dev/null 2>&1; then
  log "Installing system prerequisites via apt (may prompt for sudo)..."
  install_apt_packages python3 python3-pip python3-venv git
else
  warn "apt-get not found (not Ubuntu/Debian). Skipping system package install."
  warn "Ensure Python ${MIN_PY_MAJOR}.${MIN_PY_MINOR}+ and git are installed (macOS: brew install python@3.12 git)."
fi

PYTHON="$(find_python || true)"
if [[ -z "${PYTHON:-}" ]]; then
  err "Could not find Python ${MIN_PY_MAJOR}.${MIN_PY_MINOR}+. Install it and re-run."
  err "  Ubuntu:  sudo apt-get install -y python3 python3-pip python3-venv"
  err "  macOS:   brew install python@3.12"
  exit 1
fi
PY_VERSION="$("$PYTHON" -c 'import sys; print("%d.%d.%d" % sys.version_info[:3])')"
log "Using Python $PY_VERSION ($PYTHON)."

# ----------------------------------------------------------------------------
# 2. Web server venv (Flask).
# ----------------------------------------------------------------------------
log "Setting up the web server environment in server/.venv ..."
if [[ ! -f "$SERVER_DIR/requirements.txt" ]]; then
  err "Missing $SERVER_DIR/requirements.txt — is this the project root?"
  exit 1
fi

SERVER_PY="$SERVER_VENV/bin/python"
if [[ ! -x "$SERVER_PY" ]] || ! "$SERVER_PY" -m pip --version >/dev/null 2>&1; then
  log "Creating server virtual environment ..."
  if ! "$PYTHON" -m venv "$SERVER_VENV"; then
    warn "venv creation failed; installing python3-venv and retrying ..."
    if command -v apt-get >/dev/null 2>&1; then
      install_apt_packages python3-venv "python${PY_VERSION%.*}-venv"
      "$PYTHON" -m venv "$SERVER_VENV"
    else
      err "Install the venv module and re-run (e.g. sudo apt-get install python3-venv)."
      exit 1
    fi
  fi
else
  log "Server virtual environment already exists; reusing it."
fi

"$SERVER_PY" -m pip install --quiet --upgrade pip
"$SERVER_PY" -m pip install --quiet -r "$SERVER_DIR/requirements.txt"
log "Server dependencies installed (Flask)."

# ----------------------------------------------------------------------------
# 3. Branch capture venvs (Playwright + Chromium + Linux deps) via each
#    branch's own setup.sh, which already handles venv + browser + OS libs.
# ----------------------------------------------------------------------------
for branch in "${BRANCHES[@]}"; do
  branch_dir="$ROOT_DIR/$branch"
  if [[ ! -d "$branch_dir" ]]; then
    warn "Branch folder '$branch' not found; skipping."
    continue
  fi
  if [[ ! -f "$branch_dir/setup.sh" ]]; then
    warn "$branch/setup.sh not found; skipping branch '$branch'."
    continue
  fi
  log "Setting up the '$branch' branch (Playwright + Chromium) ..."
  ( cd "$branch_dir" && bash setup.sh )
  log "Branch '$branch' ready."
done

# ----------------------------------------------------------------------------
# 4. (Optional) Deploy as a systemd service so the web UI starts on boot.
#    Opt-in via --deploy / DEPLOY=1. Requires systemd and root/sudo; delegated
#    to deploy/install-service.sh, which renders the unit, creates the env
#    file, and enables + starts the service.
# ----------------------------------------------------------------------------
SERVICE_INSTALLER="$ROOT_DIR/deploy/install-service.sh"
DEPLOYED=0
if [[ "$DEPLOY" == "1" ]]; then
  if [[ ! -f "$SERVICE_INSTALLER" ]]; then
    warn "Deployment requested but $SERVICE_INSTALLER was not found; skipping."
  elif ! command -v systemctl >/dev/null 2>&1; then
    warn "Deployment requested but systemd (systemctl) is not available here."
    warn "Skipping the service install. On macOS run the app with: cd server && ./run.sh start"
  else
    log "Deploying the web UI as a systemd service (needs root/sudo) ..."
    if [[ "$EUID" -eq 0 ]]; then
      bash "$SERVICE_INSTALLER"
      DEPLOYED=1
    elif command -v sudo >/dev/null 2>&1; then
      # Pass RUN_AS_USER through so the service runs as the invoking user, not
      # root, matching install-service.sh's own default of the repo owner.
      sudo RUN_AS_USER="${RUN_AS_USER:-$USER}" bash "$SERVICE_INSTALLER"
      DEPLOYED=1
    else
      err "Deployment needs root or sudo. Re-run as root, or: sudo ./deploy/install-service.sh"
    fi
  fi
fi

# ----------------------------------------------------------------------------
# 5. Done — print how to run.
# ----------------------------------------------------------------------------
log "Installation complete."

# Generate a ready-to-use session-signing key so the user can copy it straight
# into APP_SECRET_KEY without having to run the one-liner themselves.
SECRET_KEY_CMD="python3 -c 'import secrets; print(secrets.token_hex(32))'"
GENERATED_SECRET_KEY="$("$PYTHON" -c 'import secrets; print(secrets.token_hex(32))' 2>/dev/null || true)"

if [[ "$DEPLOYED" == "1" ]]; then
cat <<EOF

The web UI is installed as the 'booking-automation' systemd service and starts
automatically on boot. Manage it with:
  sudo systemctl status  booking-automation
  sudo systemctl restart booking-automation
  sudo systemctl stop    booking-automation
  sudo systemctl disable booking-automation   # stop auto-start on boot
  journalctl -u booking-automation -f         # follow logs

Set the login password before exposing the app: edit
  $SERVER_DIR/booking-automation.env
then: sudo systemctl restart booking-automation

install-service.sh already generated a random APP_SECRET_KEY in that env file.
To create another one yourself:
  $SECRET_KEY_CMD
  # e.g. $GENERATED_SECRET_KEY
EOF
else
cat <<EOF

Start the web UI:
  cd server
  # with login protection (recommended):
  APP_USERNAME=admin APP_PASSWORD=yourpass \\
    APP_SECRET_KEY=\$($PYTHON -c 'import secrets;print(secrets.token_hex(32))') \\
    ./run.sh start
  # then open http://127.0.0.1:5001

Generate an APP_SECRET_KEY (signs session cookies so logins survive restarts):
  $SECRET_KEY_CMD
  # ready to use now: $GENERATED_SECRET_KEY

  # or plainly (uses the built-in default login admin/password):
  ./run.sh start

Manage the server:
  ./run.sh status      # is it running?
  ./run.sh stop        # stop it
  ./run.sh restart     # restart

Deploy as a boot-time service (Ubuntu/systemd):
  ./install.sh --deploy            # install + enable the systemd service
  # or directly: sudo ./deploy/install-service.sh
EOF
fi

cat <<EOF

Reminder: the payment checkout opens a VISIBLE browser and needs a graphical
display. On a headless server use a desktop session, X forwarding, or xvfb,
or set "open_payment_page": false in the branch's srivani-config.json.
EOF
