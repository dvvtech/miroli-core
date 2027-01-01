#!/bin/sh
# Common permanent-installation steps. Sourced by install scripts.
set -eu
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
. "$SCRIPT_DIR/lib.sh"
DEPLOYMENT_DIR="$(dirname "$SCRIPT_DIR")"

verify_bundle_trusted() {
  # Integrity-check a bundle with the standalone python verifier BEFORE
  # any of its node code runs (F9). Echoes "<sha> <version>".
  bundle="$1"
  shift
  python3 "$SCRIPT_DIR/verify-bundle.py" "$@" "$bundle"
}

ensure_system_user() {
  if id "$MIROLI_USER" >/dev/null 2>&1; then
    # Existing account: verify it is really a no-login system account
    # for this service before trusting it (F9).
    shell="$(getent passwd "$MIROLI_USER" | cut -d: -f7)"
    case "$shell" in
      /usr/sbin/nologin|/sbin/nologin|/bin/false|/usr/bin/false) ;;
      *) die "user $MIROLI_USER exists but has an interactive shell ($shell); refusing" ;;
    esac
    getent group "$MIROLI_USER" >/dev/null 2>&1 || die "group $MIROLI_USER is missing"
    log "user $MIROLI_USER already exists (no-login verified)"
  else
    run useradd --system --home-dir /var/lib/miroli/core --no-create-home \
      --shell /usr/sbin/nologin "$MIROLI_USER" || \
      run useradd --system --home-dir /var/lib/miroli/core --no-create-home \
      --shell /bin/false "$MIROLI_USER"
  fi
}

ensure_directories() {
  # Never recursive chown/chmod on shared parents (/opt/miroli,
  # /etc/miroli, /var/lib/miroli): only the exact Miroli Core leaf
  # paths are managed, and no parent may be an unexpected symlink.
  for path in "$MIROLI_CORE_ROOT" "$MIROLI_RELEASES_DIR" \
              "$MIROLI_DATA_DIR_SYSTEM" "$(dirname "$MIROLI_NPM_CACHE_DIR")"; do
    forbid_symlink_target "$path"
  done
  run install -d -m 0755 "$MIROLI_CORE_ROOT" "$MIROLI_RELEASES_DIR"
  run install -d -m 0700 -o "$MIROLI_USER" -g "$MIROLI_USER" "$MIROLI_DATA_DIR_SYSTEM"
  # npm cache lives outside the data dir so it can never pollute the
  # access/config store or break first-init emptiness checks (F9).
  run install -d -m 0755 "$(dirname "$MIROLI_NPM_CACHE_DIR")"
  run install -d -m 0700 -o "$MIROLI_USER" -g "$MIROLI_USER" "$MIROLI_NPM_CACHE_DIR"
}

install_env_file() {
  forbid_symlink_target "$MIROLI_ENV_FILE"
  env_dir="$(dirname "$MIROLI_ENV_FILE")"
  if [ ! -d "$env_dir" ]; then
    run install -d -m 0700 "$env_dir"
  fi
  if [ -e "$MIROLI_ENV_FILE" ]; then
    log "keeping existing $MIROLI_ENV_FILE untouched"
  else
    run install -m 0600 "$DEPLOYMENT_DIR/env/miroli-core.env.example" "$MIROLI_ENV_FILE"
    log "installed env template at $MIROLI_ENV_FILE — edit MIROLI_PANEL_HOSTNAME etc. before first start"
  fi
}

install_system_units() {
  for unit in miroli-core.service miroli-mdns.service; do
    target="$MIROLI_SYSTEMD_DIR/$unit"
    forbid_symlink_target "$target"
    run install -d -m 0755 "$MIROLI_SYSTEMD_DIR"
    if [ -e "$target" ]; then
      # Provenance (F9): only managed files (our marker) or byte-identical
      # content may be replaced; a foreign unit is refused, never clobbered.
      if cmp -s "$DEPLOYMENT_DIR/systemd/$unit" "$target"; then
        log "unit $unit already identical; keeping it"
        continue
      fi
      grep -q '^# Managed by miroli-core (MC-003J5B)$' "$target" \
        || die "refusing to overwrite foreign unit $target (no miroli-core managed marker)"
      log "updating managed unit $unit"
    fi
    run install -m 0644 "$DEPLOYMENT_DIR/systemd/$unit" "$target"
  done
  run systemctl daemon-reload
}

stage_release() {
  # stage_release <bundle-dir> — verifies (python first, F9), copies to
  # releases/<sha>, installs production dependencies as the runtime
  # user with its cache outside the data dir, then drops staging.
  bundle="$1"
  forbid_symlink_target "$bundle"
  require_cmd rsync || die "rsync is required to stage a release"
  require_cmd python3 || die "python3 is required for the trusted bundle check"
  manifest_sha="$(verify_bundle_trusted "$bundle" | awk '{print $2}')"
  [ -n "$manifest_sha" ] || die "could not read release sha from bundle manifest"
  target="$MIROLI_RELEASES_DIR/$manifest_sha"
  if [ -e "$target" ]; then
    [ -d "$target" ] && [ ! -L "$target" ] || die "refusing non-directory/symlink release path: $target"
    MIROLI_DEPLOY_CLI="$target/apps/server/dist/deployment/deployCli.js" \
      node "$target/apps/server/dist/deployment/deployCli.js" verify-release --installed "$target" >/dev/null \
      || die "existing release $manifest_sha failed verification; refusing to overwrite"
    log "release $manifest_sha already staged and verified"
  else
    staging="$MIROLI_RELEASES_DIR/.staging-$manifest_sha"
    if [ -e "$staging" ]; then
      # Only a staging dir carrying OUR marker may be discarded (F9);
      # anything unexpected stops the installation untouched.
      if [ -f "$staging/.miroli-staging" ] && [ ! -L "$staging" ]; then
        log "discarding marked leftover staging directory $staging"
        run rm -rf "$staging"
      else
        die "unexpected staging path exists (no miroli marker): $staging"
      fi
    fi
    run mkdir -p "$staging"
    if ! is_dry_run; then
      : > "$staging/.miroli-staging"
    fi
    run rsync -a --exclude node_modules "$bundle/" "$staging/"
    # Production dependencies only; no lifecycle scripts under root, no
    # TypeScript/Vite build on the device, and the npm cache is pinned
    # outside the data directory.
    run chown -R "$MIROLI_USER:$MIROLI_USER" "$staging"
    run sudo -u "$MIROLI_USER" sh -c "cd '$staging' && npm_config_cache='$MIROLI_NPM_CACHE_DIR' npm ci --omit=dev --no-audit --no-fund --ignore-scripts"
    run chown -R root:root "$staging"
    run rm -f "$staging/.miroli-staging"
    run mv "$staging" "$target"
    # Release trees are read-only for the runtime user. A failure here
    # is critical and must not be ignored (F9).
    run chmod -R a-w "$target"
  fi
  STAGED_SHA="$manifest_sha"
  export STAGED_SHA
}

switch_to_release() {
  # Records the previously current sha for an explicit rollback, checks
  # data compatibility against the target BEFORE switching (F11), then
  # atomically repoints <core>/current. Does not restart anything.
  sha="$1"
  target_dir="$MIROLI_RELEASES_DIR/$sha"
  if ! is_dry_run; then
    [ -d "$target_dir" ] || die "release not found: $target_dir"
    "$NODE_BIN" "$target_dir/apps/server/dist/deployment/deployCli.js" \
      check-data-compat "$MIROLI_DATA_DIR_SYSTEM" "$target_dir" >/dev/null \
      || die "data compatibility with release $sha is unconfirmed; refusing to switch (current unchanged)"
  else
    # Dry-run: the release was never staged, so there is nothing to
    # check against — log the intent and change nothing.
    log "DRY-RUN: would check data compatibility against release $sha and switch current to it"
  fi
  if [ -L "$MIROLI_CORE_ROOT/current" ]; then
    previous="$("$NODE_BIN" "$target_dir/apps/server/dist/deployment/deployCli.js" current-sha "$MIROLI_CORE_ROOT" 2>/dev/null || basename "$(readlink "$MIROLI_CORE_ROOT/current")")"
    if ! is_dry_run; then
      printf '%s\n' "$previous" > "$MIROLI_CORE_ROOT/.previous-release"
    fi
  fi
  run "$NODE_BIN" "$target_dir/apps/server/dist/deployment/deployCli.js" \
    switch-current "$MIROLI_CORE_ROOT" "$sha"
}

restart_backend() {
  run systemctl restart miroli-core.service
  run systemctl restart miroli-mdns.service
}

wait_for_health() {
  # Returns 1 on timeout instead of dying, so callers can roll back.
  max_attempts="${1:-30}"
  attempt=0
  until curl -fsS --max-time 2 "http://127.0.0.1:3000/api/v1/health" >/dev/null 2>&1; do
    attempt=$((attempt + 1))
    if [ "$attempt" -ge "$max_attempts" ]; then
      echo "backend health check timed out (see journalctl -u miroli-core)" >&2
      return 1
    fi
    sleep 2
  done
  log "backend health ok"
}

verify_after_switch() {
  # verify_after_switch <previousSha> — restart and verify the new
  # release; on failure switch the CODE back and say so plainly.
  # Data is never restored from a backup by this path (F11).
  previous="$1"
  restart_backend
  if wait_for_health 5; then
    return 0
  fi
  log "ERROR: new release did not become healthy; switching code back to $previous (data untouched)"
  run "$NODE_BIN" "$MIROLI_RELEASES_DIR/$previous/apps/server/dist/deployment/deployCli.js" \
    switch-current "$MIROLI_CORE_ROOT" "$previous"
  restart_backend
  if wait_for_health 5; then
    die "rolled back code to $previous after failed switch; investigate before retrying (data/current state preserved)"
  fi
  die "recovery needed: previous=$previous current=$MIROLI_CORE_ROOT/current data=$MIROLI_DATA_DIR_SYSTEM — see journalctl -u miroli-core; both release dirs and all data are preserved"
}
