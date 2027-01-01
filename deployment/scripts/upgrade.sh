#!/bin/sh
# Upgrade: stage a new release, atomically repoint `current`, restart,
# verify health. The previous release directory is kept for rollback.
# Usage: sudo upgrade.sh <bundle-dir>
set -eu
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
. "$SCRIPT_DIR/lib.sh"
. "$SCRIPT_DIR/install-common.sh"

BUNDLE_DIR="${1:-}"
[ -n "$BUNDLE_DIR" ] && [ -d "$BUNDLE_DIR" ] || die "usage: upgrade.sh <bundle-dir>"
require_root
"$SCRIPT_DIR/preflight.sh" "$BUNDLE_DIR"
ensure_directories
stage_release "$BUNDLE_DIR"
switch_to_release "$STAGED_SHA"
restart_backend
wait_for_health
log "upgraded to $STAGED_SHA (previous release kept; see rollback.sh)"
