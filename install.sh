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
#
# Usage, from the repo root:
#   chmod +x install.sh
#   ./install.sh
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
# 4. Done — print how to run.
# ----------------------------------------------------------------------------
cat <<EOF

$(log "Installation complete.")

Start the web UI:
  cd server
  # with login protection (recommended):
  APP_USERNAME=admin APP_PASSWORD=yourpass \\
    APP_SECRET_KEY=\$($PYTHON -c 'import secrets;print(secrets.token_hex(32))') \\
    ./run.sh start
  # then open http://127.0.0.1:5001

  # or plainly (uses the built-in default login admin/password):
  ./run.sh start

Manage the server:
  ./run.sh status      # is it running?
  ./run.sh stop        # stop it
  ./run.sh restart     # restart

Reminder: the payment checkout opens a VISIBLE browser and needs a graphical
display. On a headless server use a desktop session, X forwarding, or xvfb,
or set "open_payment_page": false in the branch's srivani-config.json.
EOF
