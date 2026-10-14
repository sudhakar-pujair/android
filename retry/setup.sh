#!/usr/bin/env bash
#
# setup.sh — one-shot setup for the SRIVANI booking client.
#
# Target: Ubuntu (e.g. an EC2 server) or macOS. Creates a virtual environment,
# installs Playwright and Chromium for capture/checkout, and prepares the config.
#
# Usage:
#   chmod +x setup.sh
#   ./setup.sh
#
# It is safe to re-run: a working venv is reused and existing config is preserved.

set -euo pipefail

# ----------------------------------------------------------------------------
# Resolve paths so the script works regardless of where it is called from.
# ----------------------------------------------------------------------------
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

APP="srivani_booking.py"
VENV_DIR=".venv-capture"
REQUIREMENTS="requirements-capture.txt"
CONFIG="srivani-config.json"
CONFIG_EXAMPLE="srivani-config.example.json"
MIN_PY_MAJOR=3
MIN_PY_MINOR=10

log()  { printf '\033[0;32m[setup]\033[0m %s\n' "$*"; }
warn() { printf '\033[0;33m[setup]\033[0m %s\n' "$*"; }
err()  { printf '\033[0;31m[setup]\033[0m %s\n' "$*" >&2; }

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

# ----------------------------------------------------------------------------
# 1. Verify the application file is present.
# ----------------------------------------------------------------------------
if [[ ! -f "$APP" ]]; then
  err "Cannot find $APP in $SCRIPT_DIR. Run this script from the project directory."
  exit 1
fi
if [[ ! -f "$REQUIREMENTS" ]]; then
  err "Cannot find $REQUIREMENTS in $SCRIPT_DIR."
  exit 1
fi

# ----------------------------------------------------------------------------
# 2. Install Ubuntu Python prerequisites and find a Python 3.10+ interpreter.
# ----------------------------------------------------------------------------
if command -v apt-get >/dev/null 2>&1; then
  log "Installing Python, pip, and venv via apt (may prompt for sudo)..."
  install_apt_packages python3 python3-pip python3-venv
fi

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

PYTHON="$(find_python || true)"

if [[ -z "${PYTHON:-}" ]]; then
  err "Could not find or install Python ${MIN_PY_MAJOR}.${MIN_PY_MINOR}+. Install it manually and re-run."
  err "  Ubuntu:  sudo apt-get install -y python3 python3-pip python3-venv"
  err "  macOS:   brew install python@3.12"
  exit 1
fi

PY_VERSION="$("$PYTHON" -c 'import sys; print("%d.%d.%d" % sys.version_info[:3])')"
log "Using Python $PY_VERSION ($PYTHON)."

# ----------------------------------------------------------------------------
# 3. Create the virtual environment (ensuring venv module is available).
# ----------------------------------------------------------------------------
VENV_PY="$VENV_DIR/bin/python"

if [[ ! -x "$VENV_PY" ]] ||
   ! "$VENV_PY" -c "import sys; sys.exit(0 if sys.prefix != sys.base_prefix and sys.version_info[:2] >= ($MIN_PY_MAJOR, $MIN_PY_MINOR) else 1)" >/dev/null 2>&1 ||
   ! "$VENV_PY" -m pip --version >/dev/null 2>&1; then
  log "Creating virtual environment in $VENV_DIR ..."
  if ! "$PYTHON" -m venv "$VENV_DIR"; then
    warn "venv creation failed; the python3-venv package may be missing."
    if command -v apt-get >/dev/null 2>&1; then
      log "Installing python3-venv via apt (may prompt for sudo)..."
      install_apt_packages python3-venv "python${PY_VERSION%.*}-venv"
      "$PYTHON" -m venv "$VENV_DIR"
    else
      err "Install the venv module and re-run (e.g. sudo apt-get install python3-venv)."
      exit 1
    fi
  fi
else
  log "Virtual environment already exists; reusing it."
fi

# ----------------------------------------------------------------------------
# 4. Install Python requirements and the browser inside the virtual environment.
# ----------------------------------------------------------------------------
log "Installing capture and checkout requirements in $VENV_DIR ..."
"$VENV_PY" -m pip install -r "$REQUIREMENTS"

if command -v apt-get >/dev/null 2>&1; then
  log "Installing Chromium and Linux system dependencies (may prompt for sudo)..."
  "$VENV_PY" -m playwright install --with-deps chromium
else
  log "Installing Chromium..."
  "$VENV_PY" -m playwright install chromium
fi

# ----------------------------------------------------------------------------
# 5. Sanity-check the app compiles under the venv interpreter.
# ----------------------------------------------------------------------------
log "Verifying the application compiles..."
if "$VENV_PY" -m py_compile "$APP"; then
  log "Compile check passed."
else
  err "The application failed to compile. Check $APP for syntax errors."
  exit 1
fi

# ----------------------------------------------------------------------------
# 6. Prepare the config file from the example (never overwrite an existing one).
# ----------------------------------------------------------------------------
if [[ -f "$CONFIG" ]]; then
  log "Config $CONFIG already exists; leaving it untouched."
elif [[ -f "$CONFIG_EXAMPLE" ]]; then
  cp "$CONFIG_EXAMPLE" "$CONFIG"
  chmod 600 "$CONFIG"
  warn "Created $CONFIG from the example. EDIT IT before running:"
  warn "  - set your TTD username (and password, or use TTD_PASSWORD env var)"
  warn "  - fill in real pilgrim details (name, age, gender, Aadhaar)"
  warn "  - review payment_gateway (UNION or ICICI)"
else
  warn "No $CONFIG or $CONFIG_EXAMPLE found; create $CONFIG manually before running."
fi

# Make sure the config is not world-readable if it exists (it holds secrets).
if [[ -f "$CONFIG" ]]; then
  chmod 600 "$CONFIG" 2>/dev/null || true
fi

# ----------------------------------------------------------------------------
# 7. Done — print how to run.
# ----------------------------------------------------------------------------
cat <<EOF

$(log "Setup complete.")

Check installed packages and the Chromium runtime:
  bash status.sh

Run the application with the venv interpreter:

  # activate the environment in each new terminal (optional with paths below):
  source $VENV_DIR/bin/activate

  # offline preview (no network, no booking):
  $VENV_PY $APP --config $CONFIG

  # when does today's quota open?
  $VENV_PY $APP --config $CONFIG --when

  # live prerequisite check (no booking):
  $VENV_PY $APP --config $CONFIG --check

  # the real booking (times the release and submits once):
  $VENV_PY $APP --config $CONFIG --submit

  # standalone browser capture:
  $VENV_PY collect_payment_api.py

Capture and payment checkout open a visible browser and require a graphical
display/session, including on EC2. tmux does not provide a graphical display.

Tip: run --submit inside tmux so it survives SSH drops:
  tmux new -s ttd
  $VENV_PY $APP --config $CONFIG --submit
  # detach: Ctrl-b then d   | reattach: tmux attach -t ttd

Security: $CONFIG holds your password and Aadhaar numbers. It is chmod 600 and
git-ignored. Do not commit or share it. Prefer TTD_PASSWORD env var over storing
the password in the file.
EOF
