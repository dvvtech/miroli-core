#!/bin/sh
# Starts the local Display in Chromium kiosk on Wayland.
# Installed to ~/.local/share/miroli/display-start.sh by the installer.
# Waits (bounded) for a Wayland socket and for the backend health
# endpoint; systemd owns restarts and process-tree teardown.
set -eu

DISPLAY_URL="${MIROLI_DISPLAY_URL:-http://127.0.0.1:3000/display/}"
PROFILE_DIR="${HOME}/.local/share/miroli/chromium"

# --- Wayland: use the session value, else discover the wayland socket
# in the runtime dir (never assume wayland-0 or a fixed UID).
if [ -z "${WAYLAND_DISPLAY:-}" ]; then
  runtime_dir="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
  for candidate in "$runtime_dir"/wayland-*; do
    case "$candidate" in
      *-lock) continue ;;
    esac
    if [ -S "$candidate" ]; then
      WAYLAND_DISPLAY="$(basename "$candidate")"
      break
    fi
  done
fi
if [ -z "${WAYLAND_DISPLAY:-}" ]; then
  echo "miroli-display: no Wayland socket found yet" >&2
  exit 1
fi
export WAYLAND_DISPLAY
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"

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
