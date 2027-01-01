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
# Permanent-instance proof comes from systemd, not argv (D17): the real
# Chromium main process presents its cmdline as ONE space-joined token,
# so the pilot-style exact-argv scan legitimately finds zero mains on
# the permanent installation. MainPID + expected UID + chromium exe +
# unit cgroup (or Chromium's app scope for that pid) is the identity;
# a launcher MainPID is still waiting and is NOT a ready Display. When
# the user service cannot be queried at all, an actually-active unit
# is NOT VERIFIED (a failure), while an inactive one stays the
# expected pre-login MANUAL case.
display_main_pid=""
display_control_group=""
if [ -n "$display_uid" ]; then
  display_main_pid="$(display_service_show "$display_user" "$display_uid" MainPID || true)"
  display_control_group="$(display_service_show "$display_user" "$display_uid" ControlGroup || true)"
fi
case "$display_main_pid" in
  ''|*[!0-9]*|0)
    user_active=""
    if [ -n "$display_uid" ] && [ -d "/run/user/$display_uid" ]; then
      if [ "$(id -u)" -eq 0 ] && [ "$display_user" != "root" ] && command -v runuser >/dev/null 2>&1; then
        user_active="$(runuser -u "$display_user" -- env XDG_RUNTIME_DIR="/run/user/$display_uid" systemctl --user is-active miroli-display.service 2>/dev/null || true)"
      elif [ "$(id -un)" = "$display_user" ]; then
        user_active="$(XDG_RUNTIME_DIR="/run/user/$display_uid" systemctl --user is-active miroli-display.service 2>/dev/null || true)"
      fi
    fi
    if [ "$user_active" = "active" ]; then
      bad "miroli-display.service (user $display_user) reports active but its MainPID/ControlGroup could not be verified — Display NOT VERIFIED"
    else
      echo "MANUAL: miroli-display.service is not active right now — expected before graphical login / autostart enablement; confirm after login"
    fi
    ;;
  *)
    auto "miroli-display.service (user $display_user) is active with MainPID $display_main_pid"
    if [ -z "$display_control_group" ]; then
      bad "permanent Display instance for $display_user NOT VERIFIED: unit ControlGroup unavailable"
    else
      display_result="$(verify_display_instance "$display_main_pid" "$display_uid" "$display_control_group" 2>/dev/null || true)"
      case "$display_result" in
        "ok") auto "permanent Display instance verified for $display_user: MainPID $display_main_pid is the Chromium main process (expected UID, unit cgroup/app scope)" ;;
        waiting*) bad "permanent Display for $display_user NOT VERIFIED as ready: $display_result" ;;
        *) bad "permanent Display instance for $display_user NOT VERIFIED: ${display_result:-diagnostic unavailable}" ;;
      esac
      # Additional instances: only the exact-argv scan can prove them
      # (a second main whose argv survived intact, as in the pilot).
      # The flattened permanent main is identified via systemd above,
      # so a scan main OTHER than MainPID is unexpected.
      if [ -n "${display_home:-}" ]; then
        set +e
        scan="$(chromium_scan_raw "$display_home/.local/share/miroli/chromium" "$display_uid")"
        scan_rc=$?
        set -e
        if [ "$scan_rc" -ne 0 ]; then
          bad "cannot verify absence of additional Chromium instances for $display_user (diagnostic scan failed)"
        else
          extra_mains=""
          # shellcheck disable=SC2086 # scan is validated "kind pid" pairs
          set -- $scan
          while [ $# -ge 2 ]; do
            if [ "$1" = "main" ] && [ "$2" != "$display_main_pid" ]; then
              extra_mains="$extra_mains $2"
            fi
            shift 2
          done
          if [ -n "$extra_mains" ]; then
            bad "unexpected additional main Chromium process(es) with the Display profile of $display_user:$extra_mains"
          fi
        fi
      fi
    fi
    ;;
esac

echo "== Manual confirmation required =="
echo "MANUAL: local screen shows the mirror (not a stale/setup screen unless expected)"
echo "MANUAL: exactly one Chromium kiosk window is visible and it is the current release's Display"
echo "MANUAL: owner's phone opens the panel and is recognised as the existing trusted device"

if [ "$failures" -gt 0 ]; then
  echo "verify: $failures automatic check(s) failed"
  exit 1
fi
echo "verify: all automatic checks passed (manual items above still require a human)"
