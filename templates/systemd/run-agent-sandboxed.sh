#!/usr/bin/env bash
set -euo pipefail

# OS-Level Role Sandbox Wrapper using Linux bubblewrap (`bwrap`)
#
# Physically enforces read-only vs scoped-write boundaries against prompt injection or accidental host tampering:
# - Read-only roles (architect / reviewer / incident): mounts <task-root>/workspace AND underlying worktree
#   common `.git` directories READ-ONLY (`--ro-bind`), only allowing writes in <task-root>/work and /evidence.
# - Write roles (developer / validator): mounts <task-root>/workspace AND underlying worktree common `.git`
#   directories writable (`--bind`), while STILL masking control-plane secrets (.env, state.sqlite, ~/.ssh)!
# - Automatically discovers `gitdir:` pointers in `<task-root>/workspace/*/.git` so `git status`/`git diff`/`git commit`
#   work seamlessly inside the sandbox.
#
# Usage:
#   bash templates/systemd/run-agent-sandboxed.sh \
#     --role reviewer|developer \
#     --task-root /var/lib/multi-agent-delivery/tasks/task-001 \
#     [--state-dir /var/lib/multi-agent-delivery] \
#     [--repo-git-dir /srv/repos/web/.git] \
#     [--extra-ro-bind "$HOME/.codex"] \
#     -- <agent-cli> [args...]

ROLE="reviewer"
TASK_ROOT=""
STATE_DIR="/var/lib/multi-agent-delivery"
EXTRA_GIT_DIRS=()
EXTRA_RO_BINDS=()

while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --role) ROLE="$2"; shift 2 ;;
    --task-root) TASK_ROOT="$2"; shift 2 ;;
    --state-dir) STATE_DIR="$2"; shift 2 ;;
    --repo-git-dir) EXTRA_GIT_DIRS+=("$2"); shift 2 ;;
    --extra-ro-bind) EXTRA_RO_BINDS+=("$2"); shift 2 ;;
    --) shift; break ;;
    *) echo "Unknown arg: $1" >&2; exit 1 ;;
  esac
done

if [[ -z "$TASK_ROOT" || "$#" -eq 0 ]]; then
  echo "Usage: $0 --role <readonly|reviewer|architect|incident|developer|validator> --task-root <dir> [--state-dir <dir>] [--repo-git-dir <gitdir>] [--extra-ro-bind <dir>] -- <cmd...>" >&2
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

# Auto-discover underlying common `.git` directories referenced by git worktree `.git` files
declare -A GIT_MOUNTS=()
for wt_git in "${REAL_TASK_ROOT}/workspace"/*/.git; do
  [[ -f "$wt_git" ]] || continue
  gitdir_val="$(sed -n 's/^gitdir:[[:space:]]*//p' "$wt_git" | head -n 1)"
  [[ -n "$gitdir_val" ]] || continue
  if [[ "$gitdir_val" != /* ]]; then
    gitdir_val="$(dirname "$wt_git")/${gitdir_val}"
  fi
  if [[ -d "$gitdir_val" ]]; then
    # Climb from <repo>/.git/worktrees/<name> to common <repo>/.git root when applicable
    common_git="$(realpath "$gitdir_val")"
    if [[ -f "${common_git}/commondir" ]]; then
      rel_common="$(cat "${common_git}/commondir")"
      common_git="$(realpath "${common_git}/${rel_common}")"
    fi
    GIT_MOUNTS["$common_git"]=1
  fi
done

for manual_git in "${EXTRA_GIT_DIRS[@]+"${EXTRA_GIT_DIRS[@]}"}"; do
  [[ -d "$manual_git" ]] && GIT_MOUNTS["$(realpath "$manual_git")"]=1
done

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

# Mount discovered & explicit worktree common .git dirs with matching role permission (ro for reviewer, rw for developer)
for gdir in "${!GIT_MOUNTS[@]}"; do
  BWRAP_ARGS+=("${WS_BIND_FLAG}" "$gdir" "$gdir")
done

# Optional read-only extra binds (e.g., Agent CLI auth/config dir or shared pnpm store)
for ro_dir in "${EXTRA_RO_BINDS[@]+"${EXTRA_RO_BINDS[@]}"}"; do
  [[ -e "$ro_dir" ]] && BWRAP_ARGS+=(--ro-bind "$(realpath "$ro_dir")" "$(realpath "$ro_dir")")
done

exec bwrap "${BWRAP_ARGS[@]}" -- "$@"
