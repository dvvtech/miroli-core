#!/bin/sh
# Preflight: environment, ownership, space. Changes nothing (also in
# --dry-run mode: no directories are created here at all).
# Usage: preflight.sh [bundle-dir]
set -eu
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
. "$SCRIPT_DIR/lib.sh"

BUNDLE_DIR="${1:-}"

require_cmd node
require_cmd npm
require_cmd curl
require_cmd python3
node --version | grep -Eq '^v22\.' || die "Node.js 22 is required"
echo "node: $(node --version), npm: $(npm --version)"

if [ -f "$MIROLI_ENV_FILE" ]; then
  stat -c '%a %U %n' "$MIROLI_ENV_FILE"
  hostname_value="$(grep -E '^MIROLI_PANEL_HOSTNAME=' "$MIROLI_ENV_FILE" 2>/dev/null | cut -d= -f2- || true)"
  if [ -n "${hostname_value:-}" ]; then
    require_cmd avahi-publish-address || die "MIROLI_PANEL_HOSTNAME is set but avahi-publish-address (avahi-utils) is missing"
    getent hosts "$hostname_value" >/dev/null 2>&1 && echo "hostname resolves: $hostname_value" || echo "note: $hostname_value does not resolve yet (publication may be pending)"
  fi
else
  echo "note: $MIROLI_ENV_FILE absent (new installation)"
fi

# /etc/miroli is shared with the independent Setup Service: only check.
if [ -d /etc/miroli ]; then
  stat -c '%a %U %n' /etc/miroli
fi

# Nearest existing ancestor for the statfs space check (no creation).
space_path="$MIROLI_CORE_ROOT"
while [ ! -d "$space_path" ] && [ "$space_path" != "/" ]; do
  space_path="$(dirname "$space_path")"
done

if [ -n "$BUNDLE_DIR" ]; then
  [ -d "$BUNDLE_DIR" ] || die "bundle directory not found: $BUNDLE_DIR"
  forbid_symlink_target "$BUNDLE_DIR"
  # Trusted integrity check FIRST (python, no bundle code executes), then
  # the bundle CLI may be used for the space estimate (F9).
  python3 "$SCRIPT_DIR/verify-bundle.py" "$BUNDLE_DIR"
  bundle_bytes="$(release_size_bytes "$BUNDLE_DIR")"
  data_bytes=0
  if [ -d "$MIROLI_PILOT_DIR/data" ]; then
    data_bytes="$(release_size_bytes "$MIROLI_PILOT_DIR/data")"
  elif [ -d "$MIROLI_DATA_DIR_SYSTEM" ]; then
    data_bytes="$(release_size_bytes "$MIROLI_DATA_DIR_SYSTEM")"
  fi
  inode_estimate="$(file_count_inodes "$BUNDLE_DIR" "$MIROLI_PILOT_DIR/data")"
  # Each component counted once: primary = staging + OS reserve;
  # backup, permanent data copy, Chromium profile and npm cache are
  # per-destination extras grouped by filesystem inside the CLI (R3-F5).
  display_user="${SUDO_USER:-$(id -un 2>/dev/null || echo "")}"
  display_home="$(getent passwd "$display_user" 2>/dev/null | cut -d: -f6 || true)"
  [ -n "${display_home:-}" ] || display_home="$HOME"
  MIROLI_DEPLOY_CLI="$BUNDLE_DIR/apps/server/dist/deployment/deployCli.js" \
    node "$BUNDLE_DIR/apps/server/dist/deployment/deployCli.js" \
    estimate-space "$space_path" "$bundle_bytes" 0 0 "$inode_estimate" \
    --chromium-bytes 0 --cache-bytes 0 \
    --extra "$(nearest_existing_dir "$MIROLI_BACKUP_DIR"):$data_bytes" \
    --extra "$(nearest_existing_dir "$MIROLI_DATA_DIR_SYSTEM"):$data_bytes" \
    --extra "$(nearest_existing_dir "$display_home/.local/share/miroli"):143654912" \
    --extra "$(nearest_existing_dir "$MIROLI_NPM_CACHE_DIR"):67108864"
  echo "preflight ok"
else
  echo "preflight ok (no bundle given)"
fi
