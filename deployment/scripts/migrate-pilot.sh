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
[ -n "$BUNDLE_DIR" ] && [ -d "$BUNDLE_DIR" ] || die "usage: migrate-pilot.sh <bundle-dir> [--dry-run]"
[ -d "$MIROLI_PILOT_DIR/data" ] || die "pilot data not found at $MIROLI_PILOT_DIR/data"
[ ! -e "$MIROLI_DATA_DIR_SYSTEM/miroli.json" ] || die "permanent data already exists; refusing to overwrite (use upgrade.sh/rollback.sh)"
[ -z "$(ls -A "$MIROLI_DATA_DIR_SYSTEM" 2>/dev/null)" ] || die "permanent data dir is not empty; refusing"

# --- Confirm the expected pilot store before touching anything (F7).
for required in "$MIROLI_PILOT_DIR/data/miroli.json" "$MIROLI_PILOT_DIR/data/access/access.json"; do
  [ -f "$required" ] && [ ! -L "$required" ] || die "expected pilot file missing or a symlink: $required"
done
if find "$MIROLI_PILOT_DIR/data" -type l | grep -q .; then
  die "pilot data contains symlinks; refusing to migrate through them"
fi
if systemctl is-active --quiet miroli-core.service 2>/dev/null; then
  die "permanent miroli-core.service is already active; refusing concurrent-instance migration"
fi

require_root
"$SCRIPT_DIR/preflight.sh" "$BUNDLE_DIR"

# Shared installation lock (R2-F7.1): one lock for every
# state-changing installer; skipped in dry-run (changes nothing).
acquire_install_lock

ensure_system_user
ensure_directories
stage_release "$BUNDLE_DIR"
install_env_file
install_system_units

# Re-check the peak space estimate immediately before stopping the
# pilot (F8): staging is done, the backup + copy are next.
if ! is_dry_run; then
  bundle_bytes="$(release_size_bytes "$BUNDLE_DIR")"
  pilot_bytes="$(release_size_bytes "$MIROLI_PILOT_DIR/data")"
  inode_estimate="$(file_count_inodes "$BUNDLE_DIR" "$MIROLI_PILOT_DIR/data")"
  # Staging already happened: its bytes are the already-present
  # allowance so the re-check does not reserve them twice (R2-F7.4).
  staged_bytes=0
  [ -d "$MIROLI_RELEASES_DIR/$STAGED_SHA" ] && staged_bytes="$(release_size_bytes "$MIROLI_RELEASES_DIR/$STAGED_SHA")"
  MIROLI_DEPLOY_CLI="$BUNDLE_DIR/apps/server/dist/deployment/deployCli.js" \
    node "$BUNDLE_DIR/apps/server/dist/deployment/deployCli.js" \
    estimate-space / "$bundle_bytes" "$pilot_bytes" "$staged_bytes" "$inode_estimate" \
    --extra "$(nearest_existing_dir "$MIROLI_BACKUP_DIR"):$pilot_bytes" \
    --extra "$(nearest_existing_dir "$MIROLI_DATA_DIR_SYSTEM"):$pilot_bytes" >/dev/null
fi

# --- Stop the pilot backend by verified identity (F7). Ambiguity means
# no signal is sent and the migration aborts before any copy.
set +e
pilot_pid="$(find_pilot_backend)"
find_rc=$?
set -e
if [ "$find_rc" -eq 2 ]; then
  die "pilot backend identity is ambiguous (multiple matching processes); refusing to signal any of them"
fi
if [ "$find_rc" -eq 0 ]; then
  # Re-verify identity immediately before signalling.
  if [ "$(pilot_process_matches "$pilot_pid")" != "match" ]; then
    die "pilot process $pilot_pid no longer matches the expected identity; not signalling"
  fi
  log "stopping pilot backend pid $pilot_pid (verified UID/exe/argv/cwd)"
  run kill -TERM "$pilot_pid"
  if ! is_dry_run; then
    attempt=0
    while pid_running "$pilot_pid"; do
      attempt=$((attempt + 1))
      [ "$attempt" -lt 25 ] || die "pilot did not stop after SIGTERM; aborting before any copy"
      sleep 1
    done
  fi
else
  log "no running pilot backend found"
fi
stop_pilot_chromium || die "pilot Chromium stop failed or was ambiguous; refusing to proceed (permanent Display must not run beside a pilot kiosk)"
if ! is_dry_run; then
  # Absence of HTTP 200 is not proof (R2-F4): require the process gone
  # AND a dedicated TCP listener check proving :3000 free on IPv4/IPv6
  # loopback. Anything unconclusive also refuses the copy.
  if [ "$find_rc" -eq 0 ] && pid_running "$pilot_pid"; then
    die "pilot process still exists after SIGTERM; refusing to copy"
  fi
  set +e
  port_state="$(port_3000_state)"
  port_rc=$?
  set -e
  case "$port_state:$port_rc" in
    "free:1") log "pilot process gone and TCP :3000 free" ;;
    "listening:0") die "something is still listening on :3000 — refusing to copy data under a live backend" ;;
    *) die "cannot confirm TCP :3000 is free (state=$port_state rc=$port_rc); refusing to copy" ;;
  esac
else
  log "DRY-RUN: would confirm pilot absence and a free TCP :3000 (listener check, not HTTP) before copying"
fi

# --- Consistent protected backup first, then the copy; verify BOTH
# copies against the pilot checksums. Current is switched only after
# the copy verified, right before starting the permanent backend.
backup_dir="$MIROLI_BACKUP_DIR/miroli-core-pre-migrate-$(date +%Y%m%d%H%M%S)"
if ! is_dry_run; then
  run install -d -m 0700 "$backup_dir"
  run cp -a "$MIROLI_PILOT_DIR/data/." "$backup_dir/data/"
  run cp -a "$MIROLI_PILOT_DIR/data/." "$MIROLI_DATA_DIR_SYSTEM/"
  run chown -R "$MIROLI_USER:$MIROLI_USER" "$MIROLI_DATA_DIR_SYSTEM"
  run chmod 0700 "$MIROLI_DATA_DIR_SYSTEM"
  ( cd "$MIROLI_PILOT_DIR/data" && find . -type f -exec sha256sum {} + | sort ) > "$backup_dir/SHA256SUMS.pilot"
  ( cd "$backup_dir/data" && sha256sum -c "$backup_dir/SHA256SUMS.pilot" >/dev/null ) \
    || die "backup checksum verification failed (backup kept at $backup_dir)"
  ( cd "$MIROLI_DATA_DIR_SYSTEM" && sha256sum -c "$backup_dir/SHA256SUMS.pilot" >/dev/null ) \
    || die "checksum verification of migrated data failed (backup kept at $backup_dir, permanent copy not started)"
  log "backup and migrated copy both verified against pilot checksums ($backup_dir)"
else
  log "DRY-RUN: would create protected backup in $MIROLI_BACKUP_DIR, copy data, verify checksums of both copies"
fi

switch_to_release "$STAGED_SHA"
if ! is_dry_run; then
  if ! restart_backend_safely; then
    die "permanent backend restart failed after switch to $STAGED_SHA (see journalctl -u miroli-core); data and both states preserved for manual recovery"
  fi
  if ! wait_for_health 30; then
    die "permanent backend did not become healthy (see journalctl -u miroli-core)"
  fi
fi
log "permanent backend prepared on migrated data; pilot copy left untouched at $MIROLI_PILOT_DIR"
log "next: run verify.sh, confirm on the owner's phone, then separately enable autoload (docs/deployment/README.md)"
