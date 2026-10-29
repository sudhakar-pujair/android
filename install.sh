#!/usr/bin/env bash
#
# install.sh — one-shot installer for the whole Booking Automation project.
#
# This project is Node.js only. It has two parts:
#   - dashboard/  the web UI: an Express server that serves a React SPA.
#   - js/         the booking engine: a Node.js CLI that uses Playwright +
#                 Chromium for the payment-checkout browser.
# (An older Python/Flask web layer under server/ has been fully replaced by
#  dashboard/, so no Python, pip or venv is required anymore.)
#
# Target: Ubuntu (e.g. an EC2 server) or macOS. Installs everything needed to
# run both the web UI and the booking engine:
#   1. System prerequisites (git, Node.js 18+, npm) via apt on Ubuntu.
#   2. The dashboard/ web stack (Express + React) via npm.
#   3. The js/ booking engine + its Playwright Chromium browser via npm.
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
# in js/srivani-config.json.

set -euo pipefail

# ----------------------------------------------------------------------------
# Resolve the repo root so the script works regardless of the caller's cwd.
# ----------------------------------------------------------------------------
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

MIN_NODE_MAJOR=18
DASHBOARD_DIR="$ROOT_DIR/dashboard"
ENGINE_DIR="$ROOT_DIR/js"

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

# ----------------------------------------------------------------------------
# 1. System prerequisites (Ubuntu). On macOS this block is skipped; install
#    Node.js 18+ and git via Homebrew yourself if the checks below fail.
# ----------------------------------------------------------------------------
if command -v apt-get >/dev/null 2>&1; then
  log "Installing system prerequisites via apt (may prompt for sudo)..."
  # NOTE: do NOT add the distro "npm" package here. When Node.js comes from the
  # NodeSource repo (deb.nodesource.com), its "nodejs" package bundles npm and
  # declares "Conflicts: npm", so asking apt for the distro npm too produces
  # "held broken packages" and aborts the install. NodeSource nodejs already
  # provides the npm binary; a fallback below installs npm only if it's missing
  # (e.g. when nodejs came from Ubuntu's own repo, which does not bundle npm).
  install_apt_packages git nodejs
  if ! command -v npm >/dev/null 2>&1; then
    warn "npm not found after installing nodejs; installing the distro npm package..."
    install_apt_packages npm
  fi
else
  warn "apt-get not found (not Ubuntu/Debian). Skipping system package install."
  warn "Ensure Node.js ${MIN_NODE_MAJOR}+ and git are installed (macOS: brew install node git)."
fi

# ----------------------------------------------------------------------------
# 2. Node.js toolchain check (shared by the dashboard and the engine).
# ----------------------------------------------------------------------------
if ! command -v node >/dev/null 2>&1; then
  err "Could not find Node.js. Install Node.js ${MIN_NODE_MAJOR}+ and re-run."
  err "  Ubuntu:  sudo apt-get install -y nodejs"
  err "  macOS:   brew install node"
  exit 1
fi
if ! command -v npm >/dev/null 2>&1; then
  err "Could not find npm. Install Node.js ${MIN_NODE_MAJOR}+ (which bundles npm) and re-run."
  exit 1
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [[ "$NODE_MAJOR" -lt "$MIN_NODE_MAJOR" ]]; then
  err "Node.js ${MIN_NODE_MAJOR}+ is required, but found $(node --version)."
  err "Upgrade Node.js and re-run. (Ubuntu via NodeSource, macOS via: brew upgrade node)"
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
# 4. Booking engine (Node CLI + Playwright Chromium) via js/'s own setup
#    script, which runs: npm install && npx playwright install chromium.
# ----------------------------------------------------------------------------
log "Setting up the booking engine in js/ (Node deps + Playwright Chromium) ..."
if [[ ! -f "$ENGINE_DIR/package.json" ]]; then
  err "Missing $ENGINE_DIR/package.json — the booking engine (js/) is not present."
  exit 1
fi
( cd "$ENGINE_DIR" && npm run setup )
log "Booking engine ready (js/)."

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
or set "open_payment_page": false in js/srivani-config.json.
EOF
