#!/bin/sh
# Shared helpers for the MC-003J5B installers. Sourced, not executed.
set -eu

MIROLI_CORE_ROOT="${MIROLI_CORE_ROOT:-/opt/miroli/core}"
MIROLI_RELEASES_DIR="$MIROLI_CORE_ROOT/releases"
MIROLI_DATA_DIR_SYSTEM="${MIROLI_DATA_DIR:-/var/lib/miroli/core}"
MIROLI_ENV_FILE="${MIROLI_ENV_FILE:-/etc/miroli/core.env}"
MIROLI_SYSTEMD_DIR="${MIROLI_SYSTEMD_DIR:-/etc/systemd/system}"
MIROLI_USER="${MIROLI_USER:-miroli-core}"
# Pilot directory (R2-F7.3): explicit MIROLI_PILOT_DIR wins. The default
# follows the invoking user (SUDO_USER under sudo), never root's $HOME.
if [ -z "${MIROLI_PILOT_DIR:-}" ]; then
  pilot_user="${SUDO_USER:-$(id -un 2>/dev/null || echo "")}"
  pilot_home="$(getent passwd "$pilot_user" 2>/dev/null | cut -d: -f6 || true)"
  [ -n "${pilot_home:-}" ] || pilot_home="$HOME"
  MIROLI_PILOT_DIR="$pilot_home/miroli-core-pilot"
fi
MIROLI_BACKUP_DIR="${MIROLI_BACKUP_DIR:-/var/backups}"
MIROLI_NPM_CACHE_DIR="${MIROLI_NPM_CACHE_DIR:-/var/cache/miroli-core/npm}"
MIROLI_SCRIPTS_DIR="${MIROLI_SCRIPTS_DIR:-$(dirname "$0")}"

die() { echo "error: $*" >&2; exit 1; }
log() { echo "==> $*"; }

is_dry_run() { [ "${MIROLI_DRY_RUN:-0}" = "1" ]; }

run() {
  if is_dry_run; then
    echo "DRY-RUN: $*"
  else
    "$@"
  fi
}

require_root() {
  [ "$(id -u)" -eq 0 ] || die "must run as root (use sudo)"
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "missing required command: $1"
}

forbid_symlink_target() {
  # Refuse to write through an unexpected symlink at the destination
  # or at any of its existing parents (F9).
  path="$1"
  current=""
  old_ifs="$IFS"
  IFS=/
  # shellcheck disable=SC2086
  set -- $path
  IFS="$old_ifs"
  for part in "$@"; do
    [ -n "$part" ] || continue
    current="$current/$part"
    if [ -L "$current" ]; then
      die "refusing unexpected symlink at $current (while checking $path)"
    fi
  done
}

NODE_BIN="${MIROLI_NODE_BIN:-$(command -v node || echo /usr/bin/node)}"
export NODE_BIN

deploy_cli() {
  # Prefer a trusted CLI: explicit override, else the CLI of the
  # currently installed release. The bundle's own CLI is used only by
  # preflight/staging after the python bundle check has passed (F9) —
  # never execute bundle code before that check.
  if [ -n "${MIROLI_DEPLOY_CLI:-}" ] && [ -f "$MIROLI_DEPLOY_CLI" ]; then
    echo "$MIROLI_DEPLOY_CLI"
    return 0
  fi
  if [ -f "$MIROLI_CORE_ROOT/current/apps/server/dist/deployment/deployCli.js" ]; then
    echo "$MIROLI_CORE_ROOT/current/apps/server/dist/deployment/deployCli.js"
    return 0
  fi
  die "deployCli.js not found (set MIROLI_DEPLOY_CLI)"
}

node_cli() { "$NODE_BIN" "$(deploy_cli)" "$@"; }

check_space_or_die() {
  # check_space_or_die <path> <neededBytes> <neededInodes>
  node_cli check-space "$1" "$2" "${3:-0}" >/dev/null
}

estimate_space_or_die() {
  # estimate_space_or_die <path> <bundleBytes> <dataBytes> <bundlePresentBytes> <inodeEstimate>
  node_cli estimate-space "$1" "$2" "$3" "$4" "$5" >/dev/null
}

nearest_existing_dir() {
  # Echo the nearest existing ancestor directory (for statfs checks on
  # paths an installer has not created yet).
  dir="$1"
  while [ ! -d "$dir" ] && [ "$dir" != "/" ]; do
    dir="$(dirname "$dir")"
  done
  echo "$dir"
}

release_size_bytes() {
  du -sb "$1" | awk '{print $1}'
}

count_files() {
  find "$1" -type f 2>/dev/null | wc -l | tr -d ' '
}

file_count_inodes() {
  # Conservative inode estimate for a bundle + installed dependencies
  # + data copy: bundle files expand ~6x in node_modules, plus a fixed
  # dependency allowance, plus data files a few times over (F8).
  bundle_files="$(count_files "$1")"
  data_files=0
  if [ -n "${2:-}" ] && [ -d "$2" ]; then
    data_files="$(count_files "$2")"
  fi
  echo $((bundle_files * 6 + data_files * 3 + 30000))
}

# ------------------------------------------------------- installation lock
# One lock for every state-changing install operation (R2-F7.1).
# Acquired with atomic mkdir before any dangerous change; dry-run
# acquires nothing.

release_install_lock() {
  if [ "${MIROLI_LOCK_HELD:-0}" = "1" ]; then
    rmdir "$MIROLI_CORE_ROOT/.install.lock.d" 2>/dev/null || true
    MIROLI_LOCK_HELD=0
  fi
}

acquire_install_lock() {
  if is_dry_run; then
    log "DRY-RUN: would acquire installation lock at $MIROLI_CORE_ROOT/.install.lock.d"
    return 0
  fi
  mkdir -p "$MIROLI_CORE_ROOT"
  if ! mkdir "$MIROLI_CORE_ROOT/.install.lock.d" 2>/dev/null; then
    die "another installation operation appears in progress ($MIROLI_CORE_ROOT/.install.lock.d exists); refusing"
  fi
  MIROLI_LOCK_HELD=1
  export MIROLI_LOCK_HELD
  # On INT/TERM the operation must END after releasing: a trap that
  # only releases would let the script continue mutating unlocked.
  trap release_install_lock 0
  trap 'release_install_lock; exit 130' INT
  trap 'release_install_lock; exit 143' TERM
}

# ------------------------------------------------------------ TCP listener
# port_3000_state: "listening" (exit 0), "free" (exit 1), "unknown"
# (exit 2). A successful TCP connect proves a listener even when it
# never answers HTTP (curl timeout proves nothing) — R2-F4.

backend_port_state() {
  # Actual Backend HOST/PORT: env file when present (installed by the
  # installer before this check), else the production defaults.
  backend_host="0.0.0.0"
  backend_port="3000"
  if [ -f "$MIROLI_ENV_FILE" ]; then
    env_host="$(grep -E '^HOST=' "$MIROLI_ENV_FILE" 2>/dev/null | tail -n 1 | cut -d= -f2- || true)"
    env_port="$(grep -E '^PORT=' "$MIROLI_ENV_FILE" 2>/dev/null | tail -n 1 | cut -d= -f2- || true)"
    [ -n "${env_host:-}" ] && backend_host="$env_host"
    case "${env_port:-}" in
      ''|*[!0-9]*) ;;
      *) backend_port="$env_port" ;;
    esac
  fi
  # node:net semantics identical to the real Backend listen (R4-F2):
  # SO_REUSEADDR on, reusePort off, no connect probes needed.
  "$NODE_BIN" "$MIROLI_SCRIPTS_DIR/check-port.mjs" "$backend_host" "$backend_port"
}

port_3000_state() {
  backend_port_state
}

# ------------------------------------------------------------ pilot identity
# Exact /proc identity via proc-check.py (R2-F5): argument boundaries
# preserved, UID + executable + cwd + exact entry-point argument.
# Ambiguity means "signal nothing".

pilot_backend_entry() {
  pilot_entry="$MIROLI_PILOT_DIR/app/apps/server/dist/index.js"
  if [ -f "$pilot_entry" ]; then
    readlink -f "$pilot_entry" 2>/dev/null || echo "$pilot_entry"
  fi
}

pilot_process_matches() {
  # $1 = pid; echoes "match"/"no" on a successful check, "error" on a
  # diagnostic failure (exit codes: 0 match, 1 no, 3 diagnostic error).
  pid="$1"
  entry="$(pilot_backend_entry)"
  [ -n "$entry" ] || { echo "error"; return 3; }
  owner_uid="$(stat -c %u "$MIROLI_PILOT_DIR" 2>/dev/null || echo "")"
  [ -n "$owner_uid" ] || { echo "error"; return 3; }
  set +e
  out="$(python3 "$MIROLI_SCRIPTS_DIR/proc-check.py" backend "$pid" "$entry" "$MIROLI_PILOT_DIR" "$owner_uid" 2>/dev/null)"
  rc=$?
  set -e
  if [ "$rc" -ne 0 ]; then
    echo "error"
    return 3
  fi
  case "$out" in
    match|no) echo "$out"; [ "$out" = "match" ] ;;
    *) echo "error"; return 3 ;;
  esac
}

# chromium_scan_raw <profile> <uid>: echoes validated "<kind> <pid>"
# lines. Returns 3 on any diagnostic failure (tool unavailable,
# nonzero exit, malformed output) — never silently "no processes".
chromium_scan_raw() {
  set +e
  out="$(python3 "$MIROLI_SCRIPTS_DIR/proc-check.py" chromium-scan "$1" "$2" 2>/dev/null)"
  rc=$?
  set -e
  [ "$rc" -eq 0 ] || return 3
  # Contract normalization (R4-F1): proc-check.py emits one
  # "<kind> <pid>" pair per LINE; shell tokenisation below works on a
  # single space-separated line. Collapse all whitespace runs (incl.
  # newlines) to single spaces and trim, preserving strict validation.
  if [ -z "$(printf '%s' "$out" | tr -d ' \t\n\r')" ]; then
    printf ''
    return 0
  fi
  out="$(printf '%s' "$out" | tr '\n\t\r' '   ' | tr -s ' ' | sed 's/^ //; s/ $//')"
  # Validate token pairs: kind in {main,child}, pid numeric.
  scan_rest="$out"
  while [ -n "$scan_rest" ]; do
    kind="${scan_rest%% *}"
    rest="${scan_rest#* }"
    [ "$rest" != "$scan_rest" ] || return 3
    pid="${rest%% *}"
    case "$kind" in
      main|child) ;;
      *) return 3 ;;
    esac
    case "$pid" in
      ''|*[!0-9]*) return 3 ;;
    esac
    if [ "$rest" = "$pid" ]; then
      scan_rest=""
    else
      scan_rest="${rest#* }"
    fi
  done
  printf '%s' "$out"
}

# chromium_scan_contains <scanOutput> <kind> <pid>: exact pair match
# (main 123 must not match main 1234).
chromium_scan_contains() {
  # Accepts the raw multiline scan output as well as the normalized
  # single-line form; comparison is exact kind+pid (R4-F1).
  scan_rest="$(printf '%s' "$1" | tr '\n\t\r' '   ' | tr -s ' ' | sed 's/^ //; s/ $//')"
  want_kind="$2"
  want_pid="$3"
  while [ -n "$scan_rest" ]; do
    kind="${scan_rest%% *}"
    rest="${scan_rest#* }"
    pid="${rest%% *}"
    if [ "$kind" = "$want_kind" ] && [ "$pid" = "$want_pid" ]; then
      return 0
    fi
    if [ "$rest" = "$pid" ]; then
      break
    fi
    scan_rest="${rest#* }"
  done
  return 1
}

pid_running() {
  # True only for a live process: a terminated-but-unreaped zombie
  # (state Z in /proc/<pid>/stat) has stopped even though kill -0
  # still succeeds against it.
  pid="$1"
  kill -0 "$pid" 2>/dev/null || return 1
  state="$(awk '{print $3}' "/proc/$pid/stat" 2>/dev/null || echo "")"
  [ "$state" != "Z" ]
}

find_pilot_backend() {
  # Echoes the single matching pid. Returns: 0 unique match, 1 a
  # CONFIRMED none (scan succeeded, zero pids), 2 ambiguous, 3
  # diagnostic error (caller must signal nothing and abort).
  entry="$(pilot_backend_entry)"
  # No entry file at the pilot location means no pilot backend can be
  # running from it: a confirmed absence (rc 1), not a diagnostic error.
  [ -n "$entry" ] || return 1
  owner_uid="$(stat -c %u "$MIROLI_PILOT_DIR" 2>/dev/null || echo "")"
  [ -n "$owner_uid" ] || return 3
  set +e
  pids="$(python3 "$MIROLI_SCRIPTS_DIR/proc-check.py" backend-scan "$entry" "$MIROLI_PILOT_DIR" "$owner_uid" 2>/dev/null)"
  rc=$?
  set -e
  [ "$rc" -eq 0 ] || return 3
  count=0
  found=""
  for pid in $pids; do
    case "$pid" in
      ''|*[!0-9]*) return 3 ;;
    esac
    found="$pid"
    count=$((count + 1))
  done
  if [ "$count" -gt 1 ]; then
    return 2
  fi
  if [ "$count" -eq 1 ]; then
    echo "$found"
    return 0
  fi
  return 1
}

# diagnose_pilot_chromium: read-only pre-diagnosis (R4-F1) run BEFORE
# the pilot Backend is stopped. Returns 0 when the pilot Chromium
# state is unambiguous (no processes, or exactly one main with any
# children), 2 on multiple mains, 1 on children-without-main, 3 on
# diagnostic error. Callers must not stop the Backend on nonzero.
diagnose_pilot_chromium() {
  profile="$(readlink -f "$MIROLI_PILOT_DIR/chromium" 2>/dev/null || echo "$MIROLI_PILOT_DIR/chromium")"
  owner_uid="$(stat -c %u "$MIROLI_PILOT_DIR" 2>/dev/null || echo "")"
  [ -n "$owner_uid" ] || return 3
  set +e
  scan="$(chromium_scan_raw "$profile" "$owner_uid")"
  scan_rc=$?
  set -e
  [ "$scan_rc" -eq 0 ] || return 3
  mains=0
  children=0
  scan_rest="$scan"
  while [ -n "$scan_rest" ]; do
    kind="${scan_rest%% *}"
    rest="${scan_rest#* }"
    pid="${rest%% *}"
    if [ "$kind" = "main" ]; then
      mains=$((mains + 1))
    else
      children=$((children + 1))
    fi
    if [ "$rest" = "$pid" ]; then
      break
    fi
    scan_rest="${rest#* }"
  done
  if [ "$mains" -gt 1 ]; then
    return 2
  fi
  if [ "$mains" -eq 0 ] && [ "$children" -gt 0 ]; then
    return 1
  fi
  return 0
}

stop_pilot_chromium() {
  # Stop only the confirmed MAIN pilot Chromium (exact --user-data-dir
  # argument, pilot owner UID, no --type= child marker), then wait for
  # the whole exact-profile tree to disappear. Ambiguous mains (more
  # than one) or a tree that will not die return nonzero and the
  # caller must abort without starting the permanent Display (R2-F5).
  profile="$(readlink -f "$MIROLI_PILOT_DIR/chromium" 2>/dev/null || echo "$MIROLI_PILOT_DIR/chromium")"
  owner_uid="$(stat -c %u "$MIROLI_PILOT_DIR" 2>/dev/null || echo "")"
  [ -n "$owner_uid" ] || return 3
  set +e
  scan="$(chromium_scan_raw "$profile" "$owner_uid")"
  scan_rc=$?
  set -e
  if [ "$scan_rc" -ne 0 ]; then
    echo "error: Chromium diagnostic scan failed; refusing to treat it as 'no processes'" >&2
    return 3
  fi
  mains=""
  main_count=0
  all_pids=""
  # scan lines are "<kind> <pid>"; walk token pairs.
  set -- $scan
  while [ $# -ge 2 ]; do
    kind="$1"
    pid="$2"
    shift 2
    all_pids="$all_pids $pid"
    if [ "$kind" = "main" ]; then
      mains="$mains $pid"
      main_count=$((main_count + 1))
    fi
  done
  if [ "$main_count" -gt 1 ]; then
    echo "error: multiple main pilot Chromium processes; refusing to signal any" >&2
    return 2
  fi
  if [ "$main_count" -eq 0 ]; then
    # Children without a main are not a running kiosk instance; still
    # wait for any exact-profile leftovers below via all_pids (empty
    # here when scan found nothing).
    if [ -z "$all_pids" ]; then
      return 0
    fi
    echo "error: pilot Chromium children without a main process; refusing" >&2
    return 1
  fi
  for pid in $mains; do
    # Re-verify the exact kind/pid pair immediately before signalling.
    set +e
    rescanned="$(chromium_scan_raw "$profile" "$owner_uid")"
    rescan_rc=$?
    set -e
    if [ "$rescan_rc" -ne 0 ]; then
      echo "error: Chromium re-verification scan failed; not signalling" >&2
      return 3
    fi
    if ! chromium_scan_contains "$rescanned" main "$pid"; then
      echo "error: pilot Chromium $pid no longer matches exactly; not signalling" >&2
      return 1
    fi
    log "stopping pilot Chromium main pid $pid (exact profile, owner verified)"
    run kill -TERM "$pid"
  done
  if is_dry_run; then
    return 0
  fi
  # Wait for the whole tree (main + children seen at scan time).
  attempt=0
  while [ "$attempt" -lt 50 ]; do
    alive=0
    for pid in $all_pids; do
      if pid_running "$pid"; then
        alive=1
      fi
    done
    [ "$alive" -eq 0 ] && break
    attempt=$((attempt + 1))
    sleep 0.2 2>/dev/null || sleep 1
  done
  set +e
  rescan="$(chromium_scan_raw "$profile" "$owner_uid")"
  rescan_rc=$?
  set -e
  if [ "$rescan_rc" -ne 0 ]; then
    echo "error: final Chromium scan failed; cannot confirm the pilot tree is gone" >&2
    return 3
  fi
  if [ -n "$rescan" ]; then
    echo "error: pilot Chromium processes still alive after main stop: $rescan" >&2
    return 1
  fi
  return 0
}

# ------------------------------------------------ permanent Display check
# verify_display_instance <pid> <expectedUid> <unitControlGroup>: prints
# "ok" / "waiting <reason>" / "fail <reason>" via proc-check.py (D17).
# The permanent instance is identified by systemd (MainPID + unit
# cgroup) because the real Chromium main process flattens its cmdline
# into one space-joined token (zero exact argv tokens to match).
verify_display_instance() {
  python3 "$MIROLI_SCRIPTS_DIR/proc-check.py" display "$1" "$2" "$3"
}

# display_service_show <user> <uid> <property>: ControlGroup/MainPID of
# the user's miroli-display.service. Fails when the user service cannot
# be queried from here (no session bus / not the same user / no
# runuser) — callers must not read that as "inactive".
display_service_show() {
  if [ "$(id -u)" -eq 0 ] && [ "$1" != "root" ] && command -v runuser >/dev/null 2>&1; then
    runuser -u "$1" -- env XDG_RUNTIME_DIR="/run/user/$2" systemctl --user show -p "$3" --value miroli-display.service 2>/dev/null
  elif [ "$(id -un)" = "$1" ]; then
    XDG_RUNTIME_DIR="/run/user/$2" systemctl --user show -p "$3" --value miroli-display.service 2>/dev/null
  else
    return 1
  fi
}

# ------------------------------------------------------- main process check
# verify_main_process <pid> <expectedUid>: prints "ok <sha>" or
# "fail <reason>" (R2-F2), via proc-check.py.
verify_main_process() {
  python3 "$MIROLI_SCRIPTS_DIR/proc-check.py" main "$1" "$MIROLI_CORE_ROOT" "$2"
}
