#!/bin/sh
# Verification of a permanent installation (R2-F2/F7.5/F7.6).
#
# Automatic checks are printed as AUTO lines, failures as AUTO-FAIL.
# Anything needing the owner's eyes/phone is MANUAL and is never
# reported as automatically proven. HTTP /health alone never counts:
# service state, release identity, the actual main process (exact
# argv/UID/cwd via proc-check.py), app response and store presence
# are checked separately. No owner cookie is ever used here — the
# authorised-panel confirmation stays a manual operator step.
set -eu
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
. "$SCRIPT_DIR/lib.sh"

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
data_dir="$MIROLI_DATA_DIR_SYSTEM"
if [ -f "$MIROLI_ENV_FILE" ]; then
  env_data_dir="$(grep -E '^MIROLI_DATA_DIR=' "$MIROLI_ENV_FILE" 2>/dev/null | cut -d= -f2- || true)"
  [ -n "${env_data_dir:-}" ] && data_dir="$env_data_dir"
fi
main_pid="$(systemctl show -p MainPID --value miroli-core.service 2>/dev/null || echo "")"
case "$main_pid" in
  ''|*[!0-9]*|0) bad "no main PID reported by systemd" ;;
  *)
    service_uid="$(stat -c %u "$data_dir" 2>/dev/null || echo "")"
    if [ -z "$service_uid" ]; then
      bad "cannot determine service UID from $data_dir"
    else
      result="$(verify_main_process "$main_pid" "$service_uid" 2>/dev/null || true)"
      case "$result" in
        "ok $current_sha") auto "main process $main_pid provably runs current release $current_sha (exe=node, service UID, cwd and exact entry argument)" ;;
        "ok "*) bad "main process $main_pid runs a different release than current ($result)" ;;
        *) bad "main process $main_pid does not provably run the current release ($result)" ;;
      esac
    fi
    ;;
esac

echo "== Application response =="
if curl -fsS --max-time 3 "http://127.0.0.1:3000/api/v1/health" >/dev/null 2>&1; then
  auto "health endpoint answers"
else
  bad "health endpoint does not answer"
fi

echo "== Access store presence (contents never read) =="
if [ -f "$data_dir/access/access.json" ]; then
  stat -c 'AUTO: access store present (%a %U %n)' "$data_dir/access/access.json"
else
  bad "access store not found at $data_dir/access/access.json"
fi
echo "MANUAL: configuration-loaded and owner-session state — open the panel as the existing owner and confirm revision/status there (no cookie is handled by this script)"

echo "== Display user service =="
# The graphical-session user is never root's $HOME: derive it from
# MIROLI_DISPLAY_USER, else SUDO_USER, else the current user.
display_user="${MIROLI_DISPLAY_USER:-${SUDO_USER:-$(id -un)}}"
display_home="$(getent passwd "$display_user" 2>/dev/null | cut -d: -f6 || true)"
if [ -n "${display_home:-}" ] && [ -f "$display_home/.config/systemd/user/miroli-display.service" ]; then
  auto "miroli-display.service unit installed for $display_user"
else
  bad "miroli-display.service unit not found for user $display_user (Display not installed for this user)"
fi
display_uid="$(id -u "$display_user" 2>/dev/null || echo "")"
user_active=""
if [ -n "$display_uid" ] && [ -d "/run/user/$display_uid" ]; then
  if [ "$(id -u)" -eq 0 ] && [ "$display_user" != "root" ] && command -v runuser >/dev/null 2>&1; then
    user_active="$(runuser -u "$display_user" -- env XDG_RUNTIME_DIR="/run/user/$display_uid" systemctl --user is-active miroli-display.service 2>/dev/null || true)"
  elif [ "$(id -un)" = "$display_user" ]; then
    user_active="$(XDG_RUNTIME_DIR="/run/user/$display_uid" systemctl --user is-active miroli-display.service 2>/dev/null || true)"
  fi
fi
if [ "$user_active" = "active" ]; then
  auto "miroli-display.service (user $display_user) is active"
else
  echo "MANUAL: miroli-display.service is not active right now — expected before graphical login / autostart enablement; confirm after login"
fi
chromium_count=0
if [ -n "${display_home:-}" ] && [ -n "$display_uid" ]; then
  chromium_count="$(python3 "$SCRIPT_DIR/proc-check.py" chromium-scan "$display_home/.local/share/miroli/chromium" "$display_uid" 2>/dev/null | grep -c '^main ' || true)"
fi
auto "main Chromium processes with the Display profile of $display_user: $chromium_count"

echo "== Manual confirmation required =="
echo "MANUAL: local screen shows the mirror (not a stale/setup screen unless expected)"
echo "MANUAL: exactly one Chromium kiosk window is visible and it is the current release's Display"
echo "MANUAL: owner's phone opens the panel and is recognised as the existing trusted device"

if [ "$failures" -gt 0 ]; then
  echo "verify: $failures automatic check(s) failed"
  exit 1
fi
echo "verify: all automatic checks passed (manual items above still require a human)"
