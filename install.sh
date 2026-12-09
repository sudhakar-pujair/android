#!/usr/bin/env bash
#
# install.sh — one-shot installer for the whole Booking Automation project.
#
# The project has two parts:
#   - dashboard/  the web UI: an Express server that serves a React SPA (Node).
#   - engine/     the booking engine: a Python 3.14 CLI (python -m
#                 srivani_booking) that uses Playwright + Chromium for the
#                 payment-checkout browser. Lives in engine/.venv.
#
# Target: Ubuntu (e.g. an EC2 server) or macOS. Installs everything needed to
# run both the web UI and the booking engine:
#   1. System prerequisites (git, Node.js 20+, npm, Python 3.14) via the
#      NodeSource apt repo / apt on Ubuntu/Debian or Homebrew on macOS.
#   2. The dashboard/ web stack (Express + React) via npm.
#   3. The engine/ venv, its pip requirements and Playwright Chromium.
#   4. (Optional) The systemd service so the web UI starts on boot, via
#      deploy/install-service.sh — only with --deploy (or DEPLOY=1) on a
#      systemd host, and it needs sudo/root.
#
# Usage, from the repo root:
#   chmod +x install.sh
#   ./install.sh                 # install deps + engine browser only
#   ./install.sh --deploy        # also install + enable the systemd service
#   sudo DEPLOY=1 ./install.sh   # same, via env var
#
# Safe to re-run: existing installs are reused and configs are left untouched.
#
# After it finishes, start the web UI with:
#   cd dashboard && npm start        # http://127.0.0.1:5005
#
# NOTE: the payment checkout step opens a VISIBLE browser and needs a graphical
# display session. On a headless Ubuntu server, run it under a desktop, X
# forwarding, or a virtual display (xvfb), or set "open_payment_page": false
# in engine/srivani-config.json.

set -euo pipefail

# ----------------------------------------------------------------------------
# Resolve the repo root so the script works regardless of the caller's cwd.
# ----------------------------------------------------------------------------
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

MIN_NODE_MAJOR=20
# Major version installed when Node is missing or too old (NodeSource / brew).
NODE_INSTALL_MAJOR=20
DASHBOARD_DIR="$ROOT_DIR/dashboard"
ENGINE_DIR="$ROOT_DIR/engine"

# Opt-in deployment: install + enable the systemd service after the app is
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

# Current major version of the installed Node, or 0 if Node is absent.
node_major() {
  if command -v node >/dev/null 2>&1; then
    node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0
  else
    echo 0
  fi
}

# Install (or upgrade to) Node.js >= NODE_INSTALL_MAJOR.
#   - Debian/Ubuntu: add the NodeSource repo for that major and apt-get install
#     nodejs (which bundles npm). The distro's own nodejs is usually too old.
#   - macOS: use Homebrew's versioned node@<major> formula.
# Returns non-zero (without aborting the script) if it cannot install, so the
# caller can print actionable guidance.
install_node() {
  local target="$NODE_INSTALL_MAJOR"

  if command -v apt-get >/dev/null 2>&1; then
    log "Installing Node.js ${target}.x from NodeSource (may prompt for sudo)..."
    if ! command -v curl >/dev/null 2>&1; then
      install_apt_packages curl ca-certificates gnupg
    fi
    # NodeSource setup script adds the repo for the requested major version.
    run_as_root bash -c "curl -fsSL https://deb.nodesource.com/setup_${target}.x | bash -" || return 1
    install_apt_packages nodejs || return 1
    return 0
  fi

  if [[ "$(uname -s)" == "Darwin" ]]; then
    if command -v brew >/dev/null 2>&1; then
      log "Installing Node.js ${target} via Homebrew (brew install node@${target})..."
      brew install "node@${target}" || return 1
      # Versioned formulae are keg-only; expose this node on PATH for the rest
      # of this run and tell the user how to make it permanent.
      local brew_prefix
      brew_prefix="$(brew --prefix "node@${target}" 2>/dev/null || true)"
      if [[ -n "$brew_prefix" && -d "$brew_prefix/bin" ]]; then
        export PATH="$brew_prefix/bin:$PATH"
        warn "node@${target} is keg-only. To keep it on PATH in new shells, add:"
        warn "  export PATH=\"$brew_prefix/bin:\$PATH\""
      fi
      return 0
    fi
    err "Homebrew not found. Install it from https://brew.sh then re-run,"
    err "or install Node.js ${target}+ manually from https://nodejs.org/."
    return 1
  fi

  err "Unsupported platform for automatic Node install."
  err "Install Node.js ${target}+ manually from https://nodejs.org/ and re-run."
  return 1
}

# ----------------------------------------------------------------------------
# 1. System prerequisites (Ubuntu). On macOS this block is skipped; install
#    Node.js 18+ and git via Homebrew yourself if the checks below fail.
# ----------------------------------------------------------------------------
if command -v apt-get >/dev/null 2>&1; then
  log "Installing system prerequisites via apt (may prompt for sudo)..."
  # git is always safe to install from the distro.
  install_apt_packages git
  # Install Node.js 20+ from NodeSource unless a new-enough one is already here.
  # NodeSource's "nodejs" bundles npm and declares "Conflicts: npm", so never
  # install the distro "npm" package alongside it.
  if [[ "$(node_major)" -lt "$MIN_NODE_MAJOR" ]]; then
    install_node || warn "Automatic Node.js install failed; the version check below will guide you."
  else
    log "Node.js $(node --version) already satisfies the >= ${MIN_NODE_MAJOR} requirement."
  fi
  if command -v node >/dev/null 2>&1 && ! command -v npm >/dev/null 2>&1; then
    warn "npm not found after installing nodejs; installing the distro npm package..."
    install_apt_packages npm
  fi
else
  warn "apt-get not found (not Ubuntu/Debian)."
  # On macOS (or anywhere with Homebrew) install Node 20+ automatically if the
  # current one is missing or too old; otherwise leave the existing one alone.
  if [[ "$(node_major)" -lt "$MIN_NODE_MAJOR" ]]; then
    install_node || warn "Automatic Node.js install failed; the version check below will guide you."
  else
    log "Node.js $(node --version) already satisfies the >= ${MIN_NODE_MAJOR} requirement."
  fi
fi

# ----------------------------------------------------------------------------
# 2. Node.js toolchain check (shared by the dashboard and the engine).
# ----------------------------------------------------------------------------
# If Node is still missing or too old after section 1, make one explicit
# install attempt here, then fail with actionable guidance if it didn't take.
if [[ "$(node_major)" -lt "$MIN_NODE_MAJOR" ]]; then
  warn "Node.js ${MIN_NODE_MAJOR}+ not detected; attempting to install it..."
  install_node || true
fi

if ! command -v node >/dev/null 2>&1; then
  err "Could not find Node.js. Install Node.js ${MIN_NODE_MAJOR}+ and re-run."
  err "  Ubuntu:  curl -fsSL https://deb.nodesource.com/setup_${NODE_INSTALL_MAJOR}.x | sudo bash - && sudo apt-get install -y nodejs"
  err "  macOS:   brew install node@${NODE_INSTALL_MAJOR}"
  exit 1
fi
if ! command -v npm >/dev/null 2>&1; then
  err "Could not find npm. Install Node.js ${MIN_NODE_MAJOR}+ (which bundles npm) and re-run."
  exit 1
fi

NODE_MAJOR="$(node_major)"
if [[ "$NODE_MAJOR" -lt "$MIN_NODE_MAJOR" ]]; then
  err "Node.js ${MIN_NODE_MAJOR}+ is required, but found $(node --version)."
  err "Automatic upgrade did not take. Upgrade Node.js manually and re-run:"
  err "  Ubuntu:  curl -fsSL https://deb.nodesource.com/setup_${NODE_INSTALL_MAJOR}.x | sudo bash - && sudo apt-get install -y nodejs"
  err "  macOS:   brew install node@${NODE_INSTALL_MAJOR} && brew link --overwrite --force node@${NODE_INSTALL_MAJOR}"
  exit 1
fi
log "Using Node $(node --version) and npm $(npm --version)."

# ----------------------------------------------------------------------------
# 3. Dashboard web stack (Express + React) via npm.
# ----------------------------------------------------------------------------
log "Setting up the dashboard web stack in dashboard/ ..."
if [[ ! -f "$DASHBOARD_DIR/package.json" ]]; then
  err "Missing $DASHBOARD_DIR/package.json — is this the project root?"
  exit 1
fi

# Install the server + client dependencies, then build the React client so the
# single Express process can serve the production bundle.
( cd "$DASHBOARD_DIR" && npm run install:all && npm run build )
log "Dashboard dependencies installed and client built (Express + React)."

# ----------------------------------------------------------------------------
# 4. Booking engine (Python 3.14 venv + pip + Playwright Chromium).
# ----------------------------------------------------------------------------
find_python() {
  local c
  for c in python3.14 python3; do
    if command -v "$c" >/dev/null 2>&1 && "$c" -c 'import sys; sys.exit(0 if sys.version_info[:2] >= (3, 14) else 1)' 2>/dev/null; then
      command -v "$c"
      return 0
    fi
  done
  return 1
}
install_python() {
  if [[ "$(uname -s)" == "Darwin" ]] && command -v brew >/dev/null 2>&1; then
    log "Installing Python 3.14 via Homebrew (brew install python@3.14)..."
    brew install python@3.14 || return 1
    return 0
  fi
  if command -v apt-get >/dev/null 2>&1; then
    log "Installing Python 3.14 via apt (needs a distro/PPA that provides python3.14)..."
    install_apt_packages python3.14 python3.14-venv || return 1
    return 0
  fi
  return 1
}
log "Setting up the booking engine in engine/ (Python 3.14 venv + Playwright Chromium) ..."
if [[ ! -f "$ENGINE_DIR/requirements.txt" ]]; then
  err "Missing $ENGINE_DIR/requirements.txt — the booking engine (engine/) is not present."
  exit 1
fi
PYTHON_EXE="$(find_python || true)"
if [[ -z "$PYTHON_EXE" ]]; then
  warn "Python 3.14 not detected; attempting to install it..."
  install_python || true
  PYTHON_EXE="$(find_python || true)"
fi
if [[ -z "$PYTHON_EXE" ]]; then
  err "Python 3.14 is required for the booking engine. Install it and re-run:"
  err "  macOS:   brew install python@3.14"
  err "  Ubuntu:  sudo apt-get install python3.14 python3.14-venv (may need the deadsnakes PPA)"
  exit 1
fi
log "Using $("$PYTHON_EXE" --version) at $PYTHON_EXE."
"$PYTHON_EXE" -m venv "$ENGINE_DIR/.venv"
"$ENGINE_DIR/.venv/bin/python" -m pip install --upgrade pip
"$ENGINE_DIR/.venv/bin/python" -m pip install -r "$ENGINE_DIR/requirements.txt"
"$ENGINE_DIR/.venv/bin/python" -m playwright install chromium
log "Booking engine ready (engine/.venv)."
# ----------------------------------------------------------------------------
# 5. (Optional) Deploy as a systemd service so the web UI starts on boot.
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
    warn "Skipping the service install. On macOS run the app with: cd dashboard && npm start"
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
# 6. Done — print how to run.
# ----------------------------------------------------------------------------
log "Installation complete."

# Generate a ready-to-use session-signing key so the user can copy it straight
# into APP_SECRET_KEY without having to run the one-liner themselves. Uses Node
# (already required above) so there is no Python dependency.
SECRET_KEY_CMD='node -e "console.log(require('\''crypto'\'').randomBytes(32).toString('\''hex'\''))"'
GENERATED_SECRET_KEY="$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))" 2>/dev/null || true)"

if [[ "$DEPLOYED" == "1" ]]; then
cat <<EOF

The web UI is installed as the 'bal' systemd service and starts
automatically on boot. Manage it with:
  sudo systemctl status  bal
  sudo systemctl restart bal
  sudo systemctl stop    bal
  sudo systemctl disable bal   # stop auto-start on boot
  journalctl -u bal -f         # follow logs

Set the login password before exposing the app: edit
  $DASHBOARD_DIR/bal.env
then: sudo systemctl restart bal

install-service.sh already generated a random APP_SECRET_KEY in that env file.
To create another one yourself:
  $SECRET_KEY_CMD
  # e.g. $GENERATED_SECRET_KEY
EOF
else
cat <<EOF

Start the web UI:
  cd dashboard
  # with login protection (recommended):
  APP_USERNAME=admin APP_PASSWORD=yourpass \\
    APP_SECRET_KEY=\$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))") \\
    npm start
  # then open http://127.0.0.1:5005

Generate an APP_SECRET_KEY (signs session cookies so logins survive restarts):
  $SECRET_KEY_CMD
  # ready to use now: $GENERATED_SECRET_KEY

  # or plainly (uses the built-in default login admin/changeme):
  npm start

Deploy as a boot-time service (Ubuntu/systemd):
  ./install.sh --deploy            # install + enable the systemd service
  # or directly: sudo ./deploy/install-service.sh
EOF
fi

cat <<EOF

Reminder: the payment checkout opens a VISIBLE browser and needs a graphical
display. On a headless server use a desktop session, X forwarding, or xvfb,
or set "open_payment_page": false in engine/srivani-config.json.
EOF
