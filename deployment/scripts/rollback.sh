#!/bin/sh
# Rollback the code release only — NEVER restores old auth/config data.
# Usage: sudo rollback.sh [previous|<sha>]
# Data compatibility with the target is checked BEFORE switching; when
# unconfirmed the script refuses and the active release is unchanged.
# On failure after switching, both releases and the current data stay
# exactly as they are and a recovery plan is printed (F11).
set -eu
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
. "$SCRIPT_DIR/lib.sh"
. "$SCRIPT_DIR/install-common.sh"

TARGET="previous"
for arg in "$@"; do
  case "$arg" in
    --dry-run) MIROLI_DRY_RUN=1; export MIROLI_DRY_RUN ;;
    *) TARGET="$arg" ;;
  esac
done
require_root
acquire_install_lock
if [ "$TARGET" = "previous" ]; then
  [ -f "$MIROLI_CORE_ROOT/.previous-release" ] || die "no recorded previous release"
  TARGET="$(cat "$MIROLI_CORE_ROOT/.previous-release")"
fi
[ -d "$MIROLI_RELEASES_DIR/$TARGET" ] || die "release not found: $TARGET"
current_now="$("$NODE_BIN" "$MIROLI_RELEASES_DIR/$TARGET/apps/server/dist/deployment/deployCli.js" current-sha "$MIROLI_CORE_ROOT" || true)"
[ "$current_now" != "$TARGET" ] || die "release $TARGET is already current"

log "rolling code back to $TARGET; data directory $MIROLI_DATA_DIR_SYSTEM stays untouched"
switch_to_release "$TARGET"
if is_dry_run; then
  log "DRY-RUN: would restart miroli-core and verify health on $TARGET"
  exit 0
fi
if ! restart_backend_safely; then
  die "rollback restart of $TARGET failed. current=$TARGET previous-known=$current_now data=$MIROLI_DATA_DIR_SYSTEM — try: systemctl reset-failed miroli-core.service; systemctl start miroli-core.service; journalctl -u miroli-core"
fi
if ! wait_for_health 10; then
  die "rollback to $TARGET did not become healthy; NOT switching data or releases further. Recovery: current=$TARGET previous-known=$current_now data=$MIROLI_DATA_DIR_SYSTEM — inspect journalctl -u miroli-core, fix, then re-run rollback/upgrade deliberately"
fi
if ! confirm_running_release "$TARGET"; then
  die "rollback to $TARGET became healthy over HTTP but the running process is not provably $TARGET; NOT reporting success. current=$TARGET previous-known=$current_now data=$MIROLI_DATA_DIR_SYSTEM — inspect journalctl -u miroli-core"
fi
log "rolled back to $TARGET (data untouched; verify owner access before enabling anything)"
