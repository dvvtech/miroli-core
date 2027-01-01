#!/bin/sh
# Installs the per-user Display pieces for the CURRENT user. Deliberately
# separated (F10):
#   (default)   install start script + user unit only; nothing is
#               started and labwc-autostart is NOT touched
#   --enable-autostart   add the one managed labwc-autostart fragment
#   --disable-autostart  remove only that managed fragment
#   --start-now          start the user service once (after install)
#   --dry-run            print everything, change nothing
# Autoload is enabled only via --enable-autostart, after verify.sh and
# the owner's visual/manual confirmation.
set -eu
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
. "$SCRIPT_DIR/lib.sh"
DEPLOYMENT_DIR="$(dirname "$SCRIPT_DIR")"

ENABLE_AUTOSTART=0
DISABLE_AUTOSTART=0
START_NOW=0
for arg in "$@"; do
  case "$arg" in
    --enable-autostart) ENABLE_AUTOSTART=1 ;;
    --disable-autostart) DISABLE_AUTOSTART=1 ;;
    --start-now) START_NOW=1 ;;
    --dry-run) MIROLI_DRY_RUN=1; export MIROLI_DRY_RUN ;;
    *) die "usage: install-display.sh [--enable-autostart|--disable-autostart] [--start-now] [--dry-run]" ;;
  esac
done

HOME_DIR="${HOME:?HOME is required}"
STATE_DIR="$HOME_DIR/.local/share/miroli"
UNIT_DIR="$HOME_DIR/.config/systemd/user"
AUTOSTART_FILE="$HOME_DIR/.config/labwc/autostart"
UNIT_TARGET="$UNIT_DIR/miroli-display.service"

for target_path in "$STATE_DIR/display-start.sh" "$UNIT_TARGET" "$AUTOSTART_FILE"; do
  forbid_symlink_target "$target_path"
done

if ! is_dry_run; then
  # Fresh Chromium profile allowance on the profile's filesystem (R2-F7.4).
  profile_parent="$(nearest_existing_dir "$(dirname "$STATE_DIR")")"
  node_cli check-space "$profile_parent" 143654912 >/dev/null
fi

run install -d -m 0755 "$STATE_DIR" "$UNIT_DIR" "$(dirname "$AUTOSTART_FILE")"
START_SCRIPT_TARGET="$STATE_DIR/display-start.sh"
if [ -e "$START_SCRIPT_TARGET" ]; then
  if cmp -s "$DEPLOYMENT_DIR/chromium/display-start.sh" "$START_SCRIPT_TARGET"; then
    log "display-start.sh already identical; keeping it"
  elif grep -qE '^# Managed by miroli-core \(MC-003J5[BC]\)$' "$START_SCRIPT_TARGET"; then
    log "updating managed display-start.sh"
    run install -m 0755 "$DEPLOYMENT_DIR/chromium/display-start.sh" "$START_SCRIPT_TARGET"
  else
    die "refusing to overwrite foreign $START_SCRIPT_TARGET (no miroli-core managed marker)"
  fi
else
  run install -m 0755 "$DEPLOYMENT_DIR/chromium/display-start.sh" "$START_SCRIPT_TARGET"
fi

# The profile-preparation helper travels WITH the launcher (D16): this
# launcher is installed per-user and is NOT refreshed by switching the
# Backend `current` symlink, so both files are updated here together.
PREP_SCRIPT_TARGET="$STATE_DIR/prepare-display-profile.py"
if [ -e "$PREP_SCRIPT_TARGET" ]; then
  if cmp -s "$DEPLOYMENT_DIR/scripts/prepare-display-profile.py" "$PREP_SCRIPT_TARGET"; then
    log "prepare-display-profile.py already identical; keeping it"
  elif grep -qE '^# Managed by miroli-core \(MC-003J5[BC]\)$' "$PREP_SCRIPT_TARGET"; then
    log "updating managed prepare-display-profile.py"
    run install -m 0755 "$DEPLOYMENT_DIR/scripts/prepare-display-profile.py" "$PREP_SCRIPT_TARGET"
  else
    die "refusing to overwrite foreign $PREP_SCRIPT_TARGET (no miroli-core managed marker)"
  fi
else
  run install -m 0755 "$DEPLOYMENT_DIR/scripts/prepare-display-profile.py" "$PREP_SCRIPT_TARGET"
fi

# Prepare the Display profile now when it is safe to touch. A running
# profile is skipped (exit 2): display-start.sh re-runs the same helper
# before every launch, so the preference lands before the next start
# without ever rewriting a live profile. Other refusals are reported
# as warnings here; the launcher fails closed with the same diagnostic
# instead of launching a popup-prone Chromium.
PROFILE_DIR="$STATE_DIR/chromium"
if is_dry_run; then
  echo "DRY-RUN: would prepare Chromium profile at $PROFILE_DIR (translate disabled)"
else
  prep_rc=0
  python3 "$PREP_SCRIPT_TARGET" "$PROFILE_DIR" || prep_rc=$?
  case "$prep_rc" in
    0) ;;
    2) log "warning: Chromium profile is in use; translate will be disabled at next Display start" ;;
    *) echo "warning: Chromium profile preparation refused (exit $prep_rc); Display start will fail closed with the same diagnostic — see docs/deployment/README.md" >&2 ;;
  esac
fi

if [ -e "$UNIT_TARGET" ]; then
  if cmp -s "$DEPLOYMENT_DIR/systemd/user/miroli-display.service" "$UNIT_TARGET"; then
    log "user unit already identical; keeping it"
  elif grep -q '^# Managed by miroli-core (MC-003J5B)$' "$UNIT_TARGET"; then
    log "updating managed user unit"
    run install -m 0644 "$DEPLOYMENT_DIR/systemd/user/miroli-display.service" "$UNIT_TARGET"
  else
    die "refusing to overwrite foreign user unit $UNIT_TARGET (no miroli-core managed marker)"
  fi
else
  run install -m 0644 "$DEPLOYMENT_DIR/systemd/user/miroli-display.service" "$UNIT_TARGET"
fi
run systemctl --user daemon-reload

if [ "$DISABLE_AUTOSTART" -eq 1 ]; then
  if is_dry_run; then
    echo "DRY-RUN: would remove the managed fragment from $AUTOSTART_FILE"
  elif [ -f "$AUTOSTART_FILE" ]; then
    node_cli autostart-remove "$AUTOSTART_FILE"
    log "managed labwc-autostart fragment removed (other lines preserved)"
  else
    log "no labwc autostart file; nothing to remove"
  fi
elif [ "$ENABLE_AUTOSTART" -eq 1 ]; then
  if is_dry_run; then
    echo "DRY-RUN: would add the managed fragment to $AUTOSTART_FILE"
  else
    # Idempotent: exactly one managed fragment; file mode and all other
    # lines are preserved by deployCli (F10).
    node_cli autostart-add "$AUTOSTART_FILE" "systemctl --user start miroli-display.service"
    log "labwc autostart fragment enabled in $AUTOSTART_FILE"
  fi
else
  log "labwc-autostart untouched (enable later with --enable-autostart after verification)"
fi

if [ "$START_NOW" -eq 1 ]; then
  run systemctl --user start miroli-display.service
fi

log "display installed (not auto-enabled unless --enable-autostart was given)"
