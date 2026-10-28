#!/usr/bin/env bash
#
# install-service.sh — install the Booking Automation web UI as a systemd
# service so it starts automatically on boot (Ubuntu / any systemd Linux).
#
# What it does:
#   1. Verifies the dashboard stack is installed (run ../install.sh first if not).
#   2. Creates dashboard/bal.env from the example (chmod 600) if
#      it does not already exist, so you can set the login credentials.
#   3. Renders deploy/bal.service with this repo's paths and the
#      chosen run-as user, installs it to /etc/systemd/system/, then enables
#      and starts it (enable => auto-start on boot).
#
# Usage, from the repo root (needs sudo for the systemd parts):
#   sudo ./deploy/install-service.sh
#   # or run a specific user's service:
#   sudo RUN_AS_USER=ubuntu ./deploy/install-service.sh
#
# Manage afterwards:
#   sudo systemctl status  bal
#   sudo systemctl restart bal
#   sudo systemctl stop    bal
#   sudo systemctl disable bal   # stop auto-start on boot
#   journalctl -u bal -f         # live logs

set -euo pipefail

SERVICE_NAME="bal"
DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$DEPLOY_DIR/.." && pwd)"
DASHBOARD_DIR="$ROOT_DIR/dashboard"
UNIT_TEMPLATE="$DEPLOY_DIR/${SERVICE_NAME}.service"
ENV_EXAMPLE="$DEPLOY_DIR/${SERVICE_NAME}.env.example"
ENV_FILE="$DASHBOARD_DIR/${SERVICE_NAME}.env"
UNIT_DEST="/etc/systemd/system/${SERVICE_NAME}.service"

log()  { printf '\033[0;32m[service]\033[0m %s\n' "$*"; }
warn() { printf '\033[0;33m[service]\033[0m %s\n' "$*"; }
err()  { printf '\033[0;31m[service]\033[0m %s\n' "$*" >&2; }

# ----------------------------------------------------------------------------
# 0. Preconditions: systemd present, running as root (for the install steps).
# ----------------------------------------------------------------------------
if ! command -v systemctl >/dev/null 2>&1; then
  err "systemctl not found. This installer targets Ubuntu/Linux with systemd."
  err "On macOS, start the app with: cd dashboard && npm start"
  exit 1
fi

if [[ "$EUID" -ne 0 ]]; then
  err "Please run with sudo: sudo ./deploy/install-service.sh"
  exit 1
fi

# The user the service runs as. Default to the owner of the repo (usually the
# human who checked it out), not root, so the app and its venvs run unprivileged.
RUN_AS_USER="${RUN_AS_USER:-$(stat -c '%U' "$ROOT_DIR")}"
RUN_AS_GROUP="$(id -gn "$RUN_AS_USER")"
log "Service will run as user '$RUN_AS_USER' (group '$RUN_AS_GROUP')."

# ----------------------------------------------------------------------------
# 1. Verify Node and the dashboard stack are installed.
# ----------------------------------------------------------------------------
if ! command -v node >/dev/null 2>&1; then
  err "Node.js not found. Install Node.js 18+ and run the installer first: ./install.sh"
  exit 1
fi
if [[ ! -d "$DASHBOARD_DIR/server/node_modules" ]]; then
  err "Dashboard server dependencies not found at $DASHBOARD_DIR/server/node_modules."
  err "Run the installer first:  ./install.sh"
  exit 1
fi

# ----------------------------------------------------------------------------
# 2. Create the env file from the example if absent, and lock it down.
# ----------------------------------------------------------------------------

# Generate a fresh 64-char hex APP_SECRET_KEY and write it into $ENV_FILE,
# replacing an existing APP_SECRET_KEY= line or appending one if absent. Using
# a tmp file preserves the 600 perms and avoids sed -i portability differences.
# Regenerating the key logs out any current sessions, which is expected on a
# (re)deploy.
regenerate_secret_key() {
  local secret tmp
  secret="$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")"
  if [[ -z "$secret" ]]; then
    err "Failed to generate APP_SECRET_KEY. Set it manually in $ENV_FILE."
    return 1
  fi
  tmp="$(mktemp)"
  if grep -q '^APP_SECRET_KEY=' "$ENV_FILE"; then
    sed "s|^APP_SECRET_KEY=.*|APP_SECRET_KEY=${secret}|" "$ENV_FILE" > "$tmp"
  else
    cat "$ENV_FILE" > "$tmp"
    printf 'APP_SECRET_KEY=%s\n' "$secret" >> "$tmp"
  fi
  cat "$tmp" > "$ENV_FILE"
  rm -f "$tmp"
}

if [[ -f "$ENV_FILE" ]]; then
  log "Env file already exists at $ENV_FILE; refreshing APP_SECRET_KEY only (other values kept)."
  if regenerate_secret_key; then
    log "Regenerated APP_SECRET_KEY in $ENV_FILE (this logs out any current sessions)."
  fi
else
  if [[ ! -f "$ENV_EXAMPLE" ]]; then
    err "Missing $ENV_EXAMPLE."
    exit 1
  fi
  cp "$ENV_EXAMPLE" "$ENV_FILE"
  chown "$RUN_AS_USER:$RUN_AS_GROUP" "$ENV_FILE"
  chmod 600 "$ENV_FILE"

  # Auto-generate a strong APP_SECRET_KEY so sessions survive restarts without
  # the user having to create one by hand.
  if regenerate_secret_key; then
    log "Generated a random APP_SECRET_KEY in $ENV_FILE (sessions persist across restarts)."
  fi

  warn "Created $ENV_FILE. Now set APP_PASSWORD (and review APP_USERNAME) before exposing the app."
fi

# ----------------------------------------------------------------------------
# 3. Render and install the unit, then enable + start it.
# ----------------------------------------------------------------------------
log "Writing systemd unit to $UNIT_DEST ..."
sed -e "s|__USER__|$RUN_AS_USER|g" \
    -e "s|__GROUP__|$RUN_AS_GROUP|g" \
    -e "s|__DASHBOARD_DIR__|$DASHBOARD_DIR|g" \
    "$UNIT_TEMPLATE" > "$UNIT_DEST"
chmod 644 "$UNIT_DEST"

log "Reloading systemd and enabling the service (auto-start on boot) ..."
systemctl daemon-reload
systemctl enable "$SERVICE_NAME"
systemctl restart "$SERVICE_NAME"

sleep 1
if systemctl is-active --quiet "$SERVICE_NAME"; then
  log "Service '$SERVICE_NAME' is running and will start automatically on boot."
else
  err "Service failed to start. Check logs:"
  err "  journalctl -u $SERVICE_NAME -n 50 --no-pager"
  exit 1
fi

cat <<EOF

$(log "Done.")

The web UI now starts on boot. Useful commands:
  sudo systemctl status  $SERVICE_NAME
  sudo systemctl restart $SERVICE_NAME
  sudo systemctl stop    $SERVICE_NAME
  sudo systemctl disable $SERVICE_NAME     # stop auto-start on boot
  journalctl -u $SERVICE_NAME -f           # follow logs

Credentials/host/port live in: $ENV_FILE
After editing that file, apply changes with:
  sudo systemctl restart $SERVICE_NAME
EOF
