#!/bin/sh
# First permanent installation on a NEW device (no existing data).
# Usage: sudo install-new.sh <bundle-dir> [--initialize-new]
# Without --initialize-new it only prepares the installation; the
# standard first-init sequence (access:init, then config:init) stays an
# explicit operator step for a confirmed-new instance (see docs).
set -eu
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
. "$SCRIPT_DIR/lib.sh"
. "$SCRIPT_DIR/install-common.sh"

BUNDLE_DIR=""
INITIALIZE=0
for arg in "$@"; do
  case "$arg" in
    --initialize-new) INITIALIZE=1 ;;
    --dry-run) MIROLI_DRY_RUN=1; export MIROLI_DRY_RUN ;;
    *) BUNDLE_DIR="$arg" ;;
  esac
done
[ -n "$BUNDLE_DIR" ] && [ -d "$BUNDLE_DIR" ] || die "usage: install-new.sh <bundle-dir> [--initialize-new]"

require_root
"$SCRIPT_DIR/preflight.sh" "$BUNDLE_DIR"
acquire_install_lock
ensure_system_user
ensure_directories

if [ -n "$(ls -A "$MIROLI_DATA_DIR_SYSTEM" 2>/dev/null)" ]; then
  die "$MIROLI_DATA_DIR_SYSTEM is not empty: this looks like existing data; use migrate-pilot.sh or upgrade.sh instead of install-new.sh"
fi

stage_release "$BUNDLE_DIR"
install_env_file
install_system_units
switch_to_release "$STAGED_SHA" "$BUNDLE_DIR"

# Deliberately NOT enabled here: enablement is a separate step after
# first init and a successful verify (verify.sh).
if [ "$INITIALIZE" -eq 1 ]; then
  log "confirmed-new instance: running the standard first-init sequence (access:init, then config:init) as $MIROLI_USER"
  run sudo -u "$MIROLI_USER" sh -c \
    "cd '$MIROLI_CORE_ROOT/current' && MIROLI_DATA_DIR='$MIROLI_DATA_DIR_SYSTEM' $NODE_BIN apps/server/dist/accessInit.js"
  run sudo -u "$MIROLI_USER" sh -c \
    "cd '$MIROLI_CORE_ROOT/current' && MIROLI_DATA_DIR='$MIROLI_DATA_DIR_SYSTEM' $NODE_BIN apps/server/dist/configInit.js"
else
  log "next (new device only): edit $MIROLI_ENV_FILE, then run access:init and config:init exactly once, start miroli-core, verify, and only then enable."
fi
log "install-new prepared (nothing enabled, nothing rebooted)"
