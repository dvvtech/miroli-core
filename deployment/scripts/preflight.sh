#!/bin/sh
# Preflight: environment, ownership, space. Changes nothing.
# Usage: preflight.sh [bundle-dir]
set -eu
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
. "$SCRIPT_DIR/lib.sh"

BUNDLE_DIR="${1:-}"

require_cmd node
require_cmd npm
require_cmd curl
node --version | grep -Eq '^v22\.' || die "Node.js 22 is required"
echo "node: $(node --version), npm: $(npm --version)"

if [ -f "$MIROLI_ENV_FILE" ]; then
  # Owned by root, 0600 expected; its contents (other than the public
  # hostname/addresses below) are never printed by the installers.
  stat -c '%a %U %n' "$MIROLI_ENV_FILE"
  hostname_value="$(grep -E '^MIROLI_PANEL_HOSTNAME=' "$MIROLI_ENV_FILE" 2>/dev/null | cut -d= -f2- || true)"
  if [ -n "${hostname_value:-}" ]; then
    require_cmd avahi-publish-address || die "MIROLI_PANEL_HOSTNAME is set but avahi-publish-address (avahi-utils) is missing"
    getent hosts "$hostname_value" >/dev/null 2>&1 && echo "hostname resolves: $hostname_value" || echo "note: $hostname_value does not resolve yet (publication may be pending)"
  fi
else
  echo "note: $MIROLI_ENV_FILE absent (new installation)"
fi

# /etc/miroli ownership is shared with the independent Setup Service:
# only ever check it, never recursively chown/chmod it here.
if [ -d /etc/miroli ]; then
  stat -c '%a %U %n' /etc/miroli
fi

if [ -n "$BUNDLE_DIR" ]; then
  [ -d "$BUNDLE_DIR" ] || die "bundle directory not found: $BUNDLE_DIR"
  MIROLI_DEPLOY_CLI="$BUNDLE_DIR/apps/server/dist/deployment/deployCli.js" \
    node "$BUNDLE_DIR/apps/server/dist/deployment/deployCli.js" verify-release "$BUNDLE_DIR"
  bundle_bytes="$(release_size_bytes "$BUNDLE_DIR")"
  # Estimate: bundle + installed deps (~2x bundle) + one staged copy
  # allowance + backup/profile reserve handled by installers, plus a
  # 150 MiB OS reserve. This is an estimate for THIS operation, not a
  # fixed magic threshold.
  needed=$((bundle_bytes * 3 + 157286400))
  mkdir -p "$MIROLI_CORE_ROOT" 2>/dev/null || true
  node_cli_space_path="$MIROLI_CORE_ROOT"
  [ -d "$node_cli_space_path" ] || node_cli_space_path="/"
  MIROLI_DEPLOY_CLI="$BUNDLE_DIR/apps/server/dist/deployment/deployCli.js" \
    node "$BUNDLE_DIR/apps/server/dist/deployment/deployCli.js" check-space "$node_cli_space_path" "$needed"
  echo "preflight ok (estimated need: $needed bytes)"
else
  echo "preflight ok (no bundle given)"
fi
