#!/usr/bin/env bash
set -euo pipefail

# OS-Level Role Sandbox Wrapper using Linux bubblewrap (`bwrap`)
#
# Physically enforces read-only vs scoped-write boundaries against prompt injection or accidental host tampering:
# - Read-only roles (architect / reviewer / incident): mounts <task-root>/workspace READ-ONLY (`--ro-bind`),
#   only allows writing into <task-root>/work and <task-root>/evidence.
# - Write roles (developer / validator): mounts <task-root>/workspace writable (`--bind`),
#   while STILL masking control-plane secrets (.env, state.sqlite, ~/.ssh) via empty tmpfs mounts!
#
# Usage:
#   bash templates/systemd/run-agent-sandboxed.sh \
#     --role reviewer|developer \
#     --task-root /var/lib/multi-agent-delivery/tasks/task-001 \
#     [--state-dir /var/lib/multi-agent-delivery] \
#     -- <agent-cli> [args...]

ROLE="reviewer"
TASK_ROOT=""
STATE_DIR="/var/lib/multi-agent-delivery"

while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --role) ROLE="$2"; shift 2 ;;
    --task-root) TASK_ROOT="$2"; shift 2 ;;
    --state-dir) STATE_DIR="$2"; shift 2 ;;
    --) shift; break ;;
    *) echo "Unknown arg: $1" >&2; exit 1 ;;
  esac
done

if [[ -z "$TASK_ROOT" || "$#" -eq 0 ]]; then
  echo "Usage: $0 --role <readonly|reviewer|architect|incident|developer|validator> --task-root <dir> [--state-dir <dir>] -- <cmd...>" >&2
  exit 1
fi
if ! command -v bwrap >/dev/null 2>&1; then
  echo "FAIL: bubblewrap (bwrap) is not installed on this host." >&2
  exit 1
fi

REAL_TASK_ROOT="$(realpath "$TASK_ROOT")"
mkdir -p "${REAL_TASK_ROOT}/workspace" "${REAL_TASK_ROOT}/work" "${REAL_TASK_ROOT}/evidence"

WS_BIND_FLAG="--ro-bind"
case "$ROLE" in
  developer|validator|write) WS_BIND_FLAG="--bind" ;;
  leader|architect|reviewer|incident|readonly) WS_BIND_FLAG="--ro-bind" ;;
  *) echo "Unknown role '$ROLE'" >&2; exit 1 ;;
esac

BWRAP_ARGS=(
  --unshare-pid
  --die-with-parent
  --ro-bind /usr /usr
  --ro-bind /bin /bin
  --ro-bind /lib /lib
  --ro-bind /etc /etc
  --proc /proc
  --dev /dev
  --tmpfs /tmp
  --tmpfs "${HOME}"
  # Mask control-plane database & secrets directory so an Agent CLI can NEVER tamper with state.sqlite or read .env
  --tmpfs "$STATE_DIR"
  "${WS_BIND_FLAG}" "${REAL_TASK_ROOT}/workspace" "${REAL_TASK_ROOT}/workspace"
  --bind "${REAL_TASK_ROOT}/work" "${REAL_TASK_ROOT}/work"
  --bind "${REAL_TASK_ROOT}/evidence" "${REAL_TASK_ROOT}/evidence"
  --chdir "${REAL_TASK_ROOT}/workspace"
)
[[ -d /lib64 ]] && BWRAP_ARGS+=(--ro-bind /lib64 /lib64)

exec bwrap "${BWRAP_ARGS[@]}" -- "$@"
