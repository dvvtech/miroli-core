#!/bin/sh
# Shared helpers for the MC-003J5B installers. Sourced, not executed.
set -eu

MIROLI_CORE_ROOT="${MIROLI_CORE_ROOT:-/opt/miroli/core}"
MIROLI_RELEASES_DIR="$MIROLI_CORE_ROOT/releases"
MIROLI_DATA_DIR_SYSTEM="${MIROLI_DATA_DIR:-/var/lib/miroli/core}"
MIROLI_ENV_FILE="${MIROLI_ENV_FILE:-/etc/miroli/core.env}"
MIROLI_SYSTEMD_DIR="${MIROLI_SYSTEMD_DIR:-/etc/systemd/system}"
MIROLI_USER="${MIROLI_USER:-miroli-core}"
MIROLI_PILOT_DIR="${MIROLI_PILOT_DIR:-$HOME/miroli-core-pilot}"
MIROLI_BACKUP_DIR="${MIROLI_BACKUP_DIR:-/var/backups}"
MIROLI_NPM_CACHE_DIR="${MIROLI_NPM_CACHE_DIR:-/var/cache/miroli-core/npm}"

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

NODE_BIN="${MIROLI_NODE_BIN:-$(command -v node || echo /usr/bin/node)}"
export NODE_BIN

node_cli() { "$NODE_BIN" "$(deploy_cli)" "$@"; }

check_space_or_die() {
  # check_space_or_die <path> <neededBytes> <neededInodes>
  node_cli check-space "$1" "$2" "${3:-0}" >/dev/null
}

estimate_space_or_die() {
  # estimate_space_or_die <path> <bundleBytes> <dataBytes> <bundlePresentBytes> <inodeEstimate>
  node_cli estimate-space "$1" "$2" "$3" "$4" "$5" >/dev/null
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

# ------------------------------------------------------------ pilot identity
# A pilot backend is recognised only by ALL of: owner UID of the pilot
# directory, node executable, argv with the canonical pilot entry
# point, and working directory inside the pilot app tree (F7). pgrep -f
# alone is never used as proof, and ambiguity means "signal nothing".

pilot_backend_entry() {
  # Canonical (symlink-resolved) pilot entry point, or empty.
  pilot_entry="$MIROLI_PILOT_DIR/app/apps/server/dist/index.js"
  if [ -f "$pilot_entry" ]; then
    readlink -f "$pilot_entry" 2>/dev/null || echo "$pilot_entry"
  fi
}

pilot_process_matches() {
  # $1 = pid; echoes "match" when every criterion holds.
  pid="$1"
  proc_dir="/proc/$pid"
  [ -d "$proc_dir" ] || return 1
  entry="$(pilot_backend_entry)"
  [ -n "$entry" ] || return 1
  owner_uid="$(stat -c %u "$MIROLI_PILOT_DIR" 2>/dev/null || echo "")"
  [ -n "$owner_uid" ] || return 1
  [ "$(stat -c %u "$proc_dir" 2>/dev/null)" = "$owner_uid" ] || return 1
  exe="$(readlink "$proc_dir/exe" 2>/dev/null || echo "")"
  case "$(basename "$exe")" in
    node) ;;
    *) return 1 ;;
  esac
  cwd="$(readlink "$proc_dir/cwd" 2>/dev/null || echo "")"
  case "$cwd" in
    "$MIROLI_PILOT_DIR"|"$MIROLI_PILOT_DIR"/*) ;;
    *) return 1 ;;
  esac
  # argv as NUL-separated tokens on one line (tr).
  argv="$(tr '\0' ' ' < "$proc_dir/cmdline" 2>/dev/null || echo "")"
  case "$argv" in
    *"$entry"*) echo "match" ;;
    *) return 1 ;;
  esac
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
  # Echoes the single matching pid. Returns: 0 unique match, 1 none,
  # 2 ambiguous (caller must signal nothing and abort).
  found=""
  count=0
  for proc_dir in /proc/[0-9]*; do
    pid="${proc_dir#/proc/}"
    if [ "$(pilot_process_matches "$pid" 2>/dev/null)" = "match" ]; then
      found="$pid"
      count=$((count + 1))
    fi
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

stop_pilot_chromium() {
  # Stop only Chromium processes whose argv carries the exact pilot
  # profile dir token; never a broad killall/pkill (F7).
  profile="$MIROLI_PILOT_DIR/chromium"
  stopped=0
  for proc_dir in /proc/[0-9]*; do
    [ -d "$proc_dir" ] || continue
    exe="$(readlink "$proc_dir/exe" 2>/dev/null || echo "")"
    case "$(basename "$exe")" in
      chromium*|chrome) ;;
      *) continue ;;
    esac
    argv="$(tr '\0' ' ' < "$proc_dir/cmdline" 2>/dev/null || echo "")"
    case "$argv" in
      *"--user-data-dir=$profile"*)
        pid="${proc_dir#/proc/}"
        log "stopping pilot Chromium pid $pid (exact pilot profile)"
        run kill -TERM "$pid"
        stopped=$((stopped + 1))
        ;;
    esac
  done
  [ "$stopped" -eq 0 ] || log "signalled $stopped pilot Chromium process(es)"
}
