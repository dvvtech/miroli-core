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

die() { echo "error: $*" >&2; exit 1; }
log() { echo "==> $*"; }
dry() { if [ "${MIROLI_DRY_RUN:-0}" = "1" ]; then echo "DRY-RUN: $*"; return 0; fi; }

run() {
  if [ "${MIROLI_DRY_RUN:-0}" = "1" ]; then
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
  # Refuse to write through an unexpected symlink at a destination path.
  path="$1"
  if [ -L "$path" ]; then
    die "refusing unexpected symlink at $path"
  fi
}

deploy_cli() {
  # Prefer the CLI from the staged/current release; fall back to a path
  # given by the operator for first installation from an unpacked bundle.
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

node_cli() { /usr/bin/node "$(deploy_cli)" "$@"; }

check_space_or_die() {
  # check_space_or_die <path> <neededBytes> — runs BEFORE stopping anything.
  node_cli check-space "$1" "$2" >/dev/null
}

release_size_bytes() {
  du -sb "$1" | awk '{print $1}'
}
