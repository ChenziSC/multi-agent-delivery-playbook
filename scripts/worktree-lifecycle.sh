#!/usr/bin/env bash
set -euo pipefail

# Safe Git Worktree Lifecycle Helper (solves Pitfall #1: stale archived worktree holding target branch)
#
# Usage:
#   bash scripts/worktree-lifecycle.sh \
#     --repo /path/to/repo \
#     --worktree /path/to/task/workspace/repo \
#     --branch feat/task-001 \
#     --base origin/main \
#     [--allowed-prefixes "feat/,fix/,hotfix/,codex/"]

REPO=""
WORKTREE=""
BRANCH=""
BASE="origin/main"
ALLOWED_PREFIXES="feat/,fix/,hotfix/,codex/"

while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --repo) REPO="$2"; shift 2 ;;
    --worktree) WORKTREE="$2"; shift 2 ;;
    --branch) BRANCH="$2"; shift 2 ;;
    --base) BASE="$2"; shift 2 ;;
    --allowed-prefixes) ALLOWED_PREFIXES="$2"; shift 2 ;;
    *) echo "Unknown arg: $1" >&2; exit 1 ;;
  esac
done

if [[ -z "$REPO" || -z "$WORKTREE" || -z "$BRANCH" ]]; then
  echo "Required: --repo, --worktree, --branch" >&2
  exit 1
fi

# 1. Validate allowed branch prefix
PREFIX_OK=0
IFS=',' read -ra PREFIXES <<< "$ALLOWED_PREFIXES"
for p in "${PREFIXES[@]}"; do
  if [[ "$BRANCH" == "${p}"* ]]; then
    PREFIX_OK=1
    break
  fi
done
if [[ "$PREFIX_OK" -ne 1 ]]; then
  echo "FAIL: Branch '$BRANCH' does not match allowed prefixes ($ALLOWED_PREFIXES)" >&2
  exit 1
fi

# 2. Fetch latest remote state when origin exists
if git -C "$REPO" remote get-url origin >/dev/null 2>&1; then
  git -C "$REPO" fetch --prune origin
fi

# 3. Idempotent return if target worktree already exists
if [[ -e "${WORKTREE}/.git" ]]; then
  echo "Worktree already prepared: ${WORKTREE}"
  exit 0
fi

# 4. Pitfall #1 defense: if another worktree holds $BRANCH checked out, detach it safely (only if clean!)
HOLDER_PATH=""
CURRENT_WT=""
while IFS= read -r line; do
  if [[ "$line" == worktree\ * ]]; then
    CURRENT_WT="${line#worktree }"
  elif [[ "$line" == "branch refs/heads/${BRANCH}" ]]; then
    HOLDER_PATH="$CURRENT_WT"
  fi
done < <(git -C "$REPO" worktree list --porcelain)

if [[ -n "$HOLDER_PATH" && "$HOLDER_PATH" != "$WORKTREE" ]]; then
  if [[ -n "$(git -C "$HOLDER_PATH" status --porcelain)" ]]; then
    echo "FAIL: Existing worktree at ${HOLDER_PATH} holds branch '${BRANCH}' with uncommitted changes; refusing to detach!" >&2
    exit 1
  fi
  echo "Detaching clean stale worktree at ${HOLDER_PATH} to release branch '${BRANCH}'..."
  git -C "$HOLDER_PATH" checkout --detach HEAD
fi

# 5. Create isolated worktree
mkdir -p "$(dirname "$WORKTREE")"
git -C "$REPO" worktree add -B "$BRANCH" "$WORKTREE" "$BASE"
echo "OK: Worktree ready at ${WORKTREE} (branch=${BRANCH}, base=${BASE})"
