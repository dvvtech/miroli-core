#!/bin/sh
# Verification of a permanent installation (F11).
#
# Automatic checks are printed as AUTO lines. Anything that needs the
# owner's eyes/phone is listed under MANUAL and is never reported as
# automatically proven. HTTP /health alone never counts as success:
# service state, release identity, main process, app response, config
# state (with an owner cookie file) and store presence are checked.
#
# Usage: verify.sh [--session-cookie-file <path>]
# The cookie file (one `miroli_session=...` line, owner-only machine
# file) is read locally and never printed or sent anywhere else.
set -eu
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
. "$SCRIPT_DIR/lib.sh"

COOKIE_FILE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --session-cookie-file) COOKIE_FILE="${2:-}"; shift 2 ;;
    *) die "usage: verify.sh [--session-cookie-file <path>]" ;;
  esac
done

failures=0
auto() { echo "AUTO: $*"; }
bad() { echo "AUTO-FAIL: $*"; failures=$((failures + 1)); }

echo "== Backend service =="
if systemctl is-active --quiet miroli-core.service 2>/dev/null; then
  auto "miroli-core.service is active"
else
  bad "miroli-core.service is not active"
fi

echo "== Release identity =="
current_sha=""
if [ -L "$MIROLI_CORE_ROOT/current" ]; then
  current_sha="$(node_cli current-sha "$MIROLI_CORE_ROOT" 2>/dev/null || true)"
  if [ -n "$current_sha" ]; then
    auto "current -> releases/$current_sha"
  else
    bad "current symlink target is not a releases/<sha> layout"
  fi
  if node_cli verify-release --installed "$MIROLI_CORE_ROOT/current" >/dev/null 2>&1; then
    auto "current release integrity ok"
  else
    bad "current release failed integrity verification"
  fi
else
  bad "no $MIROLI_CORE_ROOT/current symlink"
fi

echo "== Main process =="
main_pid="$(systemctl show -p MainPID --value miroli-core.service 2>/dev/null || echo "")"
if [ -n "$main_pid" ] && [ "$main_pid" != "0" ] && [ -d "/proc/$main_pid" ]; then
  exe="$(readlink "/proc/$main_pid/exe" 2>/dev/null || echo "")"
  argv="$(tr '\0' ' ' < "/proc/$main_pid/cmdline" 2>/dev/null || echo "")"
  real_current="$(readlink -f "$MIROLI_CORE_ROOT/current" 2>/dev/null || echo "")"
  case "$(basename "$exe")" in
    node) auto "main process $main_pid is node" ;;
    *) bad "main process $main_pid exe is not node ($exe)" ;;
  esac
  case "$argv" in
    *"$real_current/apps/server/dist/index.js"*) auto "main process runs the current release entry point" ;;
    *) bad "main process argv does not contain the current release entry point" ;;
  esac
else
  bad "no main PID reported by systemd"
fi

echo "== Application response =="
if curl -fsS --max-time 3 "http://127.0.0.1:3000/api/v1/health" >/dev/null 2>&1; then
  auto "health endpoint answers"
else
  bad "health endpoint does not answer"
fi

echo "== Configuration and access store =="
data_dir="$MIROLI_DATA_DIR_SYSTEM"
if [ -f "$MIROLI_ENV_FILE" ]; then
  env_data_dir="$(grep -E '^MIROLI_DATA_DIR=' "$MIROLI_ENV_FILE" 2>/dev/null | cut -d= -f2- || true)"
  [ -n "${env_data_dir:-}" ] && data_dir="$env_data_dir"
fi
if [ -f "$data_dir/access/access.json" ]; then
  stat -c 'AUTO: access store present (%a %U %n)' "$data_dir/access/access.json"
else
  bad "access store not found at $data_dir/access/access.json"
fi
if [ -n "$COOKIE_FILE" ]; then
  cookie_header="$(head -n 1 "$COOKIE_FILE" | tr -d '\r\n')"
  case "$cookie_header" in
    miroli_session=*) ;;
    *) cookie_header="miroli_session=$cookie_header" ;;
  esac
  status_body="$(curl -s --max-time 3 -H "Cookie: $cookie_header" "http://127.0.0.1:3000/api/v1/configuration/status" || true)"
  case "$status_body" in
    *'"status":"ready"'*)
      revision="$(printf '%s' "$status_body" | grep -o '"revision":[0-9]*' | head -n 1 || true)"
      auto "configuration status ready ($revision)"
      ;;
    *)
      bad "configuration status did not report ready (see owner session / journal)"
      ;;
  esac
else
  echo "MANUAL: configuration-loaded state needs an owner session; rerun with --session-cookie-file <file> or confirm in the panel"
fi

echo "== Display service (auto part) =="
if systemctl --user is-active --quiet miroli-display.service 2>/dev/null; then
  auto "miroli-display.service (user) is active"
else
  echo "AUTO-INFO: miroli-display.service (user) is not active (starts with the graphical session)"
fi
chromium_count=0
for proc_dir in /proc/[0-9]*; do
  [ -d "$proc_dir" ] || continue
  exe="$(readlink "$proc_dir/exe" 2>/dev/null || echo "")"
  case "$(basename "$exe")" in
    chromium*|chrome) ;;
    *) continue ;;
  esac
  argv="$(tr '\0' ' ' < "$proc_dir/cmdline" 2>/dev/null || echo "")"
  case "$argv" in
    *"--user-data-dir=$HOME/.local/share/miroli/chromium"*) chromium_count=$((chromium_count + 1)) ;;
  esac
done
auto "processes with the Display Chromium profile: $chromium_count (main + children may share the token)"

echo "== Manual confirmation required =="
echo "MANUAL: local screen shows the mirror (not a stale/setup screen unless expected)"
echo "MANUAL: owner's phone opens the panel and is recognised as the existing trusted device"
echo "MANUAL: exactly one Chromium kiosk window is visible on the mirror"

if [ "$failures" -gt 0 ]; then
  echo "verify: $failures automatic check(s) failed"
  exit 1
fi
echo "verify: all automatic checks passed (manual items above still require a human)"
