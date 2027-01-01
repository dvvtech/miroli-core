#!/bin/sh
# Rollback the code release only — NEVER restores old auth/config data.
# Usage: sudo rollback.sh [previous|<sha>]
# If the running (newer) code has already changed the data store, the
# current data directory is kept as-is and used if compatible; this
# script does not silently resurrect older bytes. Stop and diagnose
# manually when compatibility is unconfirmed (docs/deployment/README.md).
set -eu
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
. "$SCRIPT_DIR/lib.sh"
. "$SCRIPT_DIR/install-common.sh"

TARGET="${1:-previous}"
require_root
if [ "$TARGET" = "previous" ]; then
  [ -f "$MIROLI_CORE_ROOT/.previous-release" ] || die "no recorded previous release"
  TARGET="$(cat "$MIROLI_CORE_ROOT/.previous-release")"
fi
[ -d "$MIROLI_RELEASES_DIR/$TARGET" ] || die "release not found: $TARGET"
current_now="$(/usr/bin/node "$MIROLI_RELEASES_DIR/$TARGET/apps/server/dist/deployment/deployCli.js" current-sha "$MIROLI_RELEASES_DIR" || true)"
[ "$current_now" != "$TARGET" ] || die "release $TARGET is already current"

log "rolling code back to $TARGET; data directory $MIROLI_DATA_DIR_SYSTEM stays untouched"
switch_to_release "$TARGET"
restart_backend
wait_for_health
log "rolled back to $TARGET (data untouched; verify owner access before enabling anything)"
