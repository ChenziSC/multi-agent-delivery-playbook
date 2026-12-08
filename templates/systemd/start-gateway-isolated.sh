#!/usr/bin/env bash
set -euo pipefail

# Isolated L1 Gateway Launcher Wrapper (safe for multi-platform co-hosting on one dev box)
# Sets canonical realpath HOME, explicit PATH (Node 22+), and isolated state directory before exec.

export HOME="$(realpath "$HOME")"
export PATH="${NODE22_BIN:-/usr/local/bin}:${HOME}/.local/bin:/usr/bin:/bin"

GATEWAY_BIN="${GATEWAY_BIN:?Set GATEWAY_BIN to your installed gateway entrypoint (e.g. botmux)}"
GATEWAY_CONFIG="${GATEWAY_CONFIG:?Set GATEWAY_CONFIG to your platform botmux.config.json}"
STATE_DIR="${DELIVERY_STATE_DIR:-/var/lib/multi-agent-delivery}"

mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR"

exec "$GATEWAY_BIN" --config "$GATEWAY_CONFIG"
