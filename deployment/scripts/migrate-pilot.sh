#!/bin/sh
# Migrate the temporary pilot installation to the permanent layout,
# preserving the existing owner access store and configuration as-is.
# Usage: sudo migrate-pilot.sh <bundle-dir> [--dry-run]
# The pilot directory itself is never deleted by this script.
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
[ -n "$BUNDLE_DIR" ] && [ -d "$BUNDLE_DIR" ] || die "usage: migrate-pilot.sh <bundle-dir>"
[ -d "$MIROLI_PILOT_DIR/data" ] || die "pilot data not found at $MIROLI_PILOT_DIR/data"
[ ! -e "$MIROLI_DATA_DIR_SYSTEM/miroli.json" ] || die "permanent data already exists; refusing to overwrite (use upgrade.sh/rollback.sh)"
[ -z "$(ls -A "$MIROLI_DATA_DIR_SYSTEM" 2>/dev/null)" ] || die "permanent data dir is not empty; refusing"

require_root
"$SCRIPT_DIR/preflight.sh" "$BUNDLE_DIR"

# Space for: staged release + dependencies + a consistent backup of the
# pilot data + reserve — all checked BEFORE anything is stopped.
bundle_bytes="$(release_size_bytes "$BUNDLE_DIR")"
pilot_bytes="$(release_size_bytes "$MIROLI_PILOT_DIR/data")"
needed=$((bundle_bytes * 3 + pilot_bytes * 2 + 157286400))
if [ "${MIROLI_DRY_RUN:-0}" != "1" ]; then
  MIROLI_DEPLOY_CLI="$BUNDLE_DIR/apps/server/dist/deployment/deployCli.js" \
    node "$BUNDLE_DIR/apps/server/dist/deployment/deployCli.js" check-space / "$needed"
fi

ensure_system_user
ensure_directories
stage_release "$BUNDLE_DIR"
install_env_file
install_system_units
switch_to_release "$STAGED_SHA"

# Stop the pilot by its exact command line (never a broad pkill/killall,
# never PID/pidfile alone), then confirm the backend port is silent so
# no second backend can write the same store.
pilot_pids="$(pgrep -f "miroli-core-pilot/app/apps/server/dist/index.js" || true)"
[ "$(printf '%s' "$pilot_pids" | grep -c . || true)" -le 1 ] || die "multiple pilot backends matched; refusing to guess"
pilot_pid="$(printf '%s\n' "$pilot_pids" | head -n 1)"
if [ -n "$pilot_pid" ]; then
  log "stopping pilot backend pid $pilot_pid (exact pilot command line)"
  run kill -TERM "$pilot_pid"
  attempt=0
  while kill -0 "$pilot_pid" 2>/dev/null; do
    attempt=$((attempt + 1))
    [ "$attempt" -lt 25 ] || die "pilot did not stop after SIGTERM; aborting before any copy"
    sleep 1
  done
else
  log "no running pilot backend found"
fi
if ! curl -fsS --max-time 2 "http://127.0.0.1:3000/api/v1/health" >/dev/null 2>&1; then
  log "pilot port is quiet"
else
  die "something still answers on :3000 — refusing to copy data under a live backend"
fi

# Consistent protected backup first, then the copy; verify with checksums.
backup_dir="/var/backups/miroli-core-pre-migrate-$(date +%Y%m%d%H%M%S)"
run install -d -m 0700 "$backup_dir"
run cp -a "$MIROLI_PILOT_DIR/data/." "$backup_dir/data/"
run cp -a "$MIROLI_PILOT_DIR/data/." "$MIROLI_DATA_DIR_SYSTEM/"
run chown -R "$MIROLI_USER:$MIROLI_USER" "$MIROLI_DATA_DIR_SYSTEM"
run chmod 0700 "$MIROLI_DATA_DIR_SYSTEM"
( cd "$MIROLI_PILOT_DIR/data" && find . -type f -exec sha256sum {} + | sort ) > "$backup_dir/SHA256SUMS.pilot"
( cd "$MIROLI_DATA_DIR_SYSTEM" && sha256sum -c "$backup_dir/SHA256SUMS.pilot" >/dev/null ) \
  || die "checksum verification of migrated data failed (backup kept at $backup_dir)"

restart_backend
wait_for_health
log "permanent backend is up on migrated data; pilot copy left untouched at $MIROLI_PILOT_DIR"
log "next: verify from the owner's phone, then separately enable autoload (docs/deployment/README.md)"
