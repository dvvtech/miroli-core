#!/bin/sh
# Installs the per-user Display service pieces for the CURRENT user:
# start script, user unit, and the managed labwc-autostart fragment.
# Runs unprivileged (no sudo) on the graphical-session account.
set -eu
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
. "$SCRIPT_DIR/lib.sh"
DEPLOYMENT_DIR="$(dirname "$SCRIPT_DIR")"

HOME_DIR="${HOME:?HOME is required}"
STATE_DIR="$HOME_DIR/.local/share/miroli"
UNIT_DIR="$HOME_DIR/.config/systemd/user"
AUTOSTART_FILE="$HOME_DIR/.config/labwc/autostart"

run install -d -m 0755 "$STATE_DIR" "$UNIT_DIR" "$(dirname "$AUTOSTART_FILE")"
run install -m 0755 "$DEPLOYMENT_DIR/chromium/display-start.sh" "$STATE_DIR/display-start.sh"
run install -m 0644 "$DEPLOYMENT_DIR/systemd/user/miroli-display.service" "$UNIT_DIR/miroli-display.service"
run systemctl --user daemon-reload

# Idempotently add exactly one managed fragment; all other autostart
# lines and the file mode are preserved by deployCli.
node_cli autostart-add "$AUTOSTART_FILE" "systemctl --user start miroli-display.service"
log "labwc autostart fragment installed in $AUTOSTART_FILE"
log "start now with: systemctl --user start miroli-display.service"
log "enable autoload only after verification: systemctl --user enable miroli-display.service"
