#!/bin/sh
# Upgrade: stage a new release, check data compatibility BEFORE the
# switch, atomically repoint `current`, restart, verify health; on
# failure switch the code back (data is never restored from backup).
# Usage: sudo upgrade.sh <bundle-dir>
set -eu
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
. "$SCRIPT_DIR/lib.sh"
. "$SCRIPT_DIR/install-common.sh"

BUNDLE_DIR=""
for arg in "$@"; do
  case "$arg" in
    --dry-run) MIROLI_DRY_RUN=1; export MIROLI_DRY_RUN ;;
    *) BUNDLE_DIR="$arg" ;;
  esac
done
[ -n "$BUNDLE_DIR" ] && [ -d "$BUNDLE_DIR" ] || die "usage: upgrade.sh <bundle-dir> [--dry-run]"
require_root
"$SCRIPT_DIR/preflight.sh" "$BUNDLE_DIR"
acquire_install_lock
ensure_directories
stage_release "$BUNDLE_DIR"
# Previous-release lookup must not execute the not-yet-staged new
# release's CLI (R2-F6): in dry-run use the CURRENT release's CLI when
# present, else the python-verified bundle CLI from preflight.
if is_dry_run && [ ! -d "$MIROLI_RELEASES_DIR/$STAGED_SHA" ]; then
  if [ -f "$MIROLI_CORE_ROOT/current/apps/server/dist/deployment/deployCli.js" ]; then
    preview_cli="$MIROLI_CORE_ROOT/current/apps/server/dist/deployment/deployCli.js"
  else
    preview_cli="$BUNDLE_DIR/apps/server/dist/deployment/deployCli.js"
  fi
  previous_sha="$("$NODE_BIN" "$preview_cli" current-sha "$MIROLI_CORE_ROOT" 2>/dev/null || true)"
  if [ -z "$previous_sha" ]; then
    log "DRY-RUN: no current release — a real upgrade would refuse here (use install-new.sh or migrate-pilot.sh)"
    exit 0
  fi
else
  previous_sha="$("$NODE_BIN" "$MIROLI_RELEASES_DIR/$STAGED_SHA/apps/server/dist/deployment/deployCli.js" current-sha "$MIROLI_CORE_ROOT" || true)"
  [ -n "$previous_sha" ] || die "no current release to upgrade from; use install-new.sh or migrate-pilot.sh"
fi
switch_to_release "$STAGED_SHA" "$BUNDLE_DIR"
if is_dry_run; then
  log "DRY-RUN: would restart and verify health on $STAGED_SHA"
  exit 0
fi
verify_after_switch "$previous_sha"
log "upgraded to $STAGED_SHA (previous: $previous_sha, kept for rollback.sh)"
