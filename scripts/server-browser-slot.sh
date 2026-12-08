#!/usr/bin/env bash
set -euo pipefail

# Persistent Xpra + Chrome Multi-Slot Manager (Start / Watchdog / Status)
#
# Launches an isolated Chrome instance on a dedicated Xpra virtual display + CDP port
# with `--disable-extensions` (prevents proxy/lane extension drift; routing uses Playwright context.route).
#
# Usage:
#   bash scripts/server-browser-slot.sh start  --slot slot-1 --display :121 --cdp-port 9223 --xpra-port 14510 --profile-dir /var/lib/multi-agent-delivery/chrome-slot-1
#   bash scripts/server-browser-slot.sh watch  --slot slot-1 --cdp-port 9223 --service browser-slot@slot-1.service
#   bash scripts/server-browser-slot.sh status --slot slot-1 --cdp-port 9223

ACTION="${1:-status}"
shift || true

SLOT="slot-1"
DISPLAY_NUM=":121"
CDP_PORT="9223"
XPRA_PORT="14510"
PROFILE_DIR="/var/lib/multi-agent-delivery/chrome-slot-1"
CHROME_BIN="${CHROME_BIN:-$(command -v google-chrome || command -v chromium || command -v chromium-browser || true)}"
SERVICE_NAME=""

while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --slot) SLOT="$2"; shift 2 ;;
    --display) DISPLAY_NUM="$2"; shift 2 ;;
    --cdp-port) CDP_PORT="$2"; shift 2 ;;
    --xpra-port) XPRA_PORT="$2"; shift 2 ;;
    --profile-dir) PROFILE_DIR="$2"; shift 2 ;;
    --chrome-bin) CHROME_BIN="$2"; shift 2 ;;
    --service) SERVICE_NAME="$2"; shift 2 ;;
    *) echo "Unknown arg: $1" >&2; exit 1 ;;
  esac
done

probe_cdp() {
  curl -fsS --max-time 3 "http://127.0.0.1:${CDP_PORT}/json/version" >/dev/null 2>&1
}

case "$ACTION" in
  status)
    if probe_cdp; then
      echo "OK: ${SLOT} CDP reachable at http://127.0.0.1:${CDP_PORT}"
      exit 0
    else
      echo "DOWN: ${SLOT} CDP unreachable at http://127.0.0.1:${CDP_PORT}"
      exit 1
    fi
    ;;

  watch)
    if probe_cdp; then
      echo "OK: ${SLOT} healthy (port ${CDP_PORT})"
      exit 0
    fi
    echo "WARN: ${SLOT} CDP port ${CDP_PORT} unresponsive — triggering recovery..." >&2
    if [[ -n "$SERVICE_NAME" ]] && command -v systemctl >/dev/null 2>&1; then
      systemctl --user restart "$SERVICE_NAME"
    else
      echo "ERROR: Provide --service <unit> for automatic systemd --user restart." >&2
      exit 1
    fi
    ;;

  start)
    if [[ -z "$CHROME_BIN" ]]; then
      echo "FAIL: No Chrome/Chromium binary found (set --chrome-bin or CHROME_BIN)" >&2
      exit 1
    fi
    mkdir -p "$PROFILE_DIR"
    chmod 700 "$PROFILE_DIR"

    # Start Xpra virtual display for remote human login / CAPTCHA recovery when needed
    if command -v xpra >/dev/null 2>&1; then
      if ! xpra list 2>/dev/null | grep -q "LIVE session at ${DISPLAY_NUM}"; then
        xpra start "$DISPLAY_NUM" \
          --bind-tcp="127.0.0.1:${XPRA_PORT}" \
          --html=on \
          --daemon=yes \
          --notifications=no \
          --pulseaudio=no \
          --mdns=no \
          --webcam=no
      fi
      # Wait up to 10s for X socket
      for _ in $(seq 1 20); do
        [[ -S "/tmp/.X11-unix/X${DISPLAY_NUM#:}" ]] && break
        sleep 0.5
      done
    else
      echo "WARN: xpra not installed; assuming DISPLAY=${DISPLAY_NUM} is already managed externally." >&2
    fi

    export DISPLAY="$DISPLAY_NUM"
    exec "$CHROME_BIN" \
      --user-data-dir="$PROFILE_DIR" \
      --remote-debugging-address=127.0.0.1 \
      --remote-debugging-port="$CDP_PORT" \
      --disable-extensions \
      --no-first-run \
      --no-default-browser-check \
      --disable-background-networking \
      --window-size=1440,900 \
      about:blank
    ;;

  *)
    echo "Usage: $0 <start|watch|status> [options]" >&2
    exit 1
    ;;
esac
