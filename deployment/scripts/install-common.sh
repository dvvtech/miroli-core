#!/bin/sh
# Common permanent-installation steps. Sourced by install scripts.
set -eu
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
. "$SCRIPT_DIR/lib.sh"
DEPLOYMENT_DIR="$(dirname "$SCRIPT_DIR")"

ensure_system_user() {
  if id "$MIROLI_USER" >/dev/null 2>&1; then
    log "user $MIROLI_USER already exists"
  else
    run useradd --system --home-dir /var/lib/miroli/core --no-create-home \
      --shell /usr/sbin/nologin "$MIROLI_USER" || \
      run useradd --system --home-dir /var/lib/miroli/core --no-create-home \
      --shell /bin/false "$MIROLI_USER"
  fi
}

ensure_directories() {
  # Never recursive chown/chmod on shared parents (/opt/miroli, /etc/miroli,
  # /var/lib/miroli): only the exact Miroli Core leaf paths are managed.
  for path in "$MIROLI_CORE_ROOT" "$MIROLI_RELEASES_DIR" \
              "$MIROLI_DATA_DIR_SYSTEM" "$(dirname "$MIROLI_DATA_DIR_SYSTEM")/core"; do
    forbid_symlink_target "$path"
  done
  run install -d -m 0755 "$MIROLI_CORE_ROOT" "$MIROLI_RELEASES_DIR"
  run install -d -m 0700 -o "$MIROLI_USER" -g "$MIROLI_USER" "$MIROLI_DATA_DIR_SYSTEM"
}

install_env_file() {
  forbid_symlink_target "$MIROLI_ENV_FILE"
  run install -d -m 0700 /etc/miroli 2>/dev/null || true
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
    run install -m 0644 "$DEPLOYMENT_DIR/systemd/$unit" "$target"
  done
  run systemctl daemon-reload
}

stage_release() {
  # stage_release <bundle-dir> — verifies, copies to releases/<sha>,
  # installs production dependencies as the runtime user, then drops
  # the staging directory. Returns the sha on stdout via $STAGED_SHA.
  bundle="$1"
  require_cmd rsync || die "rsync is required to stage a release"
  manifest_sha="$(MIROLI_DEPLOY_CLI="$bundle/apps/server/dist/deployment/deployCli.js" \
    node "$bundle/apps/server/dist/deployment/deployCli.js" verify-release "$bundle" | awk '{print $2}')"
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
    rm -rf "$staging"
    run mkdir -p "$staging"
    run rsync -a --exclude node_modules "$bundle/" "$staging/"
    # Production dependencies only; no lifecycle scripts under root, and
    # no TypeScript/Vite build on the device (bundle is prebuilt). The
    # staging tree is owned by the runtime user only for this step.
    run chown -R "$MIROLI_USER:$MIROLI_USER" "$staging"
    run sudo -u "$MIROLI_USER" sh -c "cd '$staging' && npm ci --omit=dev --no-audit --no-fund --ignore-scripts"
    run chown -R root:root "$staging"
    run mv "$staging" "$target"
    run chmod -R a-w "$target" 2>/dev/null || true
  fi
  STAGED_SHA="$manifest_sha"
  export STAGED_SHA
}

switch_to_release() {
  # Records the previously current sha for an explicit rollback, then
  # atomically repoints `current`. Does not restart anything by itself.
  sha="$1"
  if [ -L "$MIROLI_CORE_ROOT/current" ]; then
    previous="$(basename "$(readlink "$MIROLI_CORE_ROOT/current")")"
    printf '%s\n' "$previous" > "$MIROLI_CORE_ROOT/.previous-release"
  fi
  run /usr/bin/node "$MIROLI_RELEASES_DIR/$sha/apps/server/dist/deployment/deployCli.js" \
    switch-current "$MIROLI_RELEASES_DIR" "$sha"
}

restart_backend() {
  run systemctl restart miroli-core.service
  run systemctl restart miroli-mdns.service
}

wait_for_health() {
  attempt=0
  until curl -fsS --max-time 2 "http://127.0.0.1:3000/api/v1/health" >/dev/null 2>&1; do
    attempt=$((attempt + 1))
    [ "$attempt" -lt 30 ] || die "backend health check timed out (see journalctl -u miroli-core)"
    sleep 2
  done
  log "backend health ok"
}
