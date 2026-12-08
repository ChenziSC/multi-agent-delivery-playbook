#!/usr/bin/env bash
set -euo pipefail

# Host Environment Preflight Checker (doctor.sh)
# Verifies all required binaries, Node.js version, HOME realpath consistency, and optional service health.

PASS=0
WARN=0
FAIL=0

ok()   { echo "  [OK]   $1"; PASS=$((PASS + 1)); }
warn() { echo "  [WARN] $1"; WARN=$((WARN + 1)); }
fail() { echo "  [FAIL] $1"; FAIL=$((FAIL + 1)); }

echo "==> Multi-Agent Delivery Host Preflight Doctor"

# 1. Node.js >= 22.5 (required for native node:sqlite)
if command -v node >/dev/null 2>&1; then
  NODE_VER="$(node -p 'process.versions.node')"
  MAJOR="${NODE_VER%%.*}"
  MINOR="$(echo "$NODE_VER" | cut -d. -f2)"
  if [[ "$MAJOR" -gt 22 || ( "$MAJOR" -eq 22 && "$MINOR" -ge 5 ) ]]; then
    ok "Node.js v${NODE_VER} (>= 22.5.0 with native node:sqlite)"
  else
    fail "Node.js v${NODE_VER} is too old; require >= 22.5.0"
  fi
else
  fail "node not found in PATH"
fi

# 2. Core CLI tools
for bin in git python3 flock; do
  if command -v "$bin" >/dev/null 2>&1; then
    ok "$bin found ($(command -v "$bin"))"
  else
    fail "$bin missing (required for Phase 1)"
  fi
done

# 3. Optional Phase 2 & isolation tools
for bin in ffmpeg ffprobe bwrap xpra; do
  if command -v "$bin" >/dev/null 2>&1; then
    ok "$bin found ($(command -v "$bin"))"
  else
    warn "$bin not found (required for Phase 2 recording / sandbox / persistent Chrome pool)"
  fi
done

# 4. HOME symlink check (Pitfall #11)
REAL_HOME="$(realpath "$HOME" 2>/dev/null || echo "$HOME")"
if [[ "$REAL_HOME" != "$HOME" ]]; then
  warn "\$HOME ($HOME) is a symlink to $REAL_HOME — ensure TaskSpec.root uses canonical realpath!"
else
  ok "\$HOME ($HOME) is canonical (no symlink drift)"
fi

# 5. Optional Gateway & Control Plane health checks
if [[ -n "${GATEWAY_BASE_URL:-}" ]]; then
  if curl -fsS --max-time 3 "${GATEWAY_BASE_URL%/}/healthz" >/dev/null 2>&1; then
    ok "L1 Gateway healthy at ${GATEWAY_BASE_URL}"
  else
    warn "L1 Gateway unreachable at ${GATEWAY_BASE_URL}/healthz"
  fi
fi

if [[ -n "${CONTROL_PLANE_URL:-}" ]]; then
  if curl -fsS --max-time 3 "${CONTROL_PLANE_URL%/}/healthz" >/dev/null 2>&1; then
    ok "L3 Control Plane healthy at ${CONTROL_PLANE_URL}"
  else
    warn "L3 Control Plane unreachable at ${CONTROL_PLANE_URL}/healthz"
  fi
fi

echo "==> Summary: ${PASS} OK, ${WARN} WARN, ${FAIL} FAIL"
[[ "$FAIL" -eq 0 ]]
