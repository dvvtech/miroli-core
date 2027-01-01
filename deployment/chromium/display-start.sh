#!/bin/sh
# Managed by miroli-core (MC-003J5C)
# Starts the local Display in Chromium kiosk on Wayland.
# Installed to ~/.local/share/miroli/display-start.sh by the installer.
# Waits (bounded) for a Wayland socket and for the backend health
# endpoint; systemd owns restarts and process-tree teardown.
set -eu

DISPLAY_URL="${MIROLI_DISPLAY_URL:-http://127.0.0.1:3000/display/}"
PROFILE_DIR="${HOME}/.local/share/miroli/chromium"

# --- Wayland: use the session value, else discover the wayland socket
# in the runtime dir (never assume wayland-0 or a fixed UID). Bounded
# wait (about 120 s) for a delayed graphical session instead of a
# single probe (F10): with no socket yet we simply keep looking.
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
wayland_attempt=0
while [ -z "${WAYLAND_DISPLAY:-}" ]; do
  for candidate in "$XDG_RUNTIME_DIR"/wayland-*; do
    case "$candidate" in
      *-lock) continue ;;
    esac
    if [ -S "$candidate" ]; then
      WAYLAND_DISPLAY="$(basename "$candidate")"
      break
    fi
  done
  if [ -n "${WAYLAND_DISPLAY:-}" ]; then
    break
  fi
  wayland_attempt=$((wayland_attempt + 1))
  if [ "$wayland_attempt" -ge 60 ]; then
    echo "miroli-display: no Wayland socket after bounded wait" >&2
    exit 1
  fi
  sleep 2
done
export WAYLAND_DISPLAY

# --- D-Bus session bus: pass the session one through when present.
if [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ] && [ -S "$XDG_RUNTIME_DIR/bus" ]; then
  DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
  export DBUS_SESSION_BUS_ADDRESS
fi

# --- Backend readiness: polynomial-free bounded wait (about 120 s).
# Health only means "process alive"; that is enough to open the page,
# whose own service layer reports configuration/connection state.
attempt=0
until curl -fsS --max-time 2 "http://127.0.0.1:3000/api/v1/health" >/dev/null 2>&1; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 60 ]; then
    echo "miroli-display: backend not ready after bounded wait" >&2
    exit 1
  fi
  sleep 2
done

mkdir -p "$PROFILE_DIR"

# Disable Chromium Translate in THIS profile before starting (D16):
# --disable-features=Translate below is not sufficient on Chromium 156
# (the popup still appeared); the profile preference is the confirmed
# fix. The helper is installed next to this launcher by
# install-display.sh and is idempotent; it refuses (nonzero, with a
# diagnostic) rather than rewriting a corrupt/symlinked/in-use profile,
# and set -e then stops this launch instead of showing the popup.
PREP_SCRIPT="$(dirname -- "$0")/prepare-display-profile.py"
if [ ! -f "$PREP_SCRIPT" ]; then
  echo "miroli-display: profile preparation helper missing at $PREP_SCRIPT — reinstall the Display launcher (install-display.sh)" >&2
  exit 1
fi
python3 "$PREP_SCRIPT" "$PROFILE_DIR"

# Chromium is the single managed child: systemd sends SIGTERM to the
# cgroup, so no orphan survives. Sandbox stays ON; no remote debugging.
# --password-store=basic keeps this Display-only profile from blocking
# on the Secret Service/keyring (see docs/deployment/README.md for the
# documented fallback of omitting DBUS_SESSION_BUS_ADDRESS instead).
exec chromium \
  --kiosk \
  --ozone-platform=wayland \
  --no-first-run \
  --no-default-browser-check \
  --disable-features=Translate \
  --password-store=basic \
  --user-data-dir="$PROFILE_DIR" \
  "$DISPLAY_URL"
