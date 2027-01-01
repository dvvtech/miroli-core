#!/bin/sh
# Read-only verification of a permanent installation.
set -eu
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
. "$SCRIPT_DIR/lib.sh"

require_cmd curl
require_cmd systemctl

echo "== services =="
systemctl is-active miroli-core.service || true
systemctl is-enabled miroli-core.service || true
systemctl --user is-active miroli-display.service || true

echo "== health (process liveness only) =="
curl -fsS --max-time 3 "http://127.0.0.1:3000/api/v1/health" || die "loopback health check failed"

echo "== current release =="
if [ -L "$MIROLI_CORE_ROOT/current" ]; then
  readlink "$MIROLI_CORE_ROOT/current"
  node_cli verify-release --installed "$MIROLI_CORE_ROOT/current"
else
  echo "no current release"
fi

echo "== panel reachability candidates =="
hostname_value=""
if [ -f "$MIROLI_ENV_FILE" ]; then
  hostname_value="$(grep -E '^MIROLI_PANEL_HOSTNAME=' "$MIROLI_ENV_FILE" 2>/dev/null | cut -d= -f2- || true)"
fi
if [ -n "${hostname_value:-}" ]; then
  if getent hosts "$hostname_value" >/dev/null 2>&1; then
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "http://$hostname_value:3000/api/v1/health" || true)"
    echo "$hostname_value health HTTP $code"
  else
    echo "note: $hostname_value does not resolve on this device yet — check miroli-mdns journal; direct IPv4 may still work"
  fi
fi
echo "== journals =="
echo "journalctl -u miroli-core -u miroli-mdns --no-pager -n 100"
echo "journalctl --user -u miroli-display --no-pager -n 100"
