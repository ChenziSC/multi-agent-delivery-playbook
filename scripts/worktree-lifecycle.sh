#!/usr/bin/env bash
set -euo pipefail

# Safe Git Worktree Lifecycle Helper (solves Pitfall #1 without ever silently resetting PR commits!)
#
# Modes:
#   --mode new   (default) Create a brand-new task branch from --base; refuses to clobber an existing branch.
#   --mode reuse Check out an EXISTING branch into a new worktree, safely detaching any clean stale
#                archived worktree holding it — preserves 100% of existing commits on that branch!
#
# Usage:
#   bash scripts/worktree-lifecycle.sh \
#     --mode new|reuse \
#     --repo /path/to/repo \
#     --worktree /path/to/task/workspace/repo \
#     --branch feat/task-001 \
#     [--base origin/main] \
#     [--allowed-prefixes "feat/,fix/,hotfix/,codex/"]

MODE="new"
REPO=""
WORKTREE=""
BRANCH=""
BASE="origin/main"
ALLOWED_PREFIXES="feat/,fix/,hotfix/,codex/"

while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --mode) MODE="$2"; shift 2 ;;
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
if [[ "$MODE" != "new" && "$MODE" != "reuse" ]]; then
  echo "Invalid --mode '$MODE': must be 'new' or 'reuse'" >&2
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

# Resolve canonical target path (even before leaf exists) for safe holder comparison
mkdir -p "$(dirname "$WORKTREE")"
CANONICAL_WORKTREE="$(realpath "$(dirname "$WORKTREE")")/$(basename "$WORKTREE")"

BRANCH_EXISTS=0
if git -C "$REPO" show-ref --verify --quiet "refs/heads/${BRANCH}"; then
  BRANCH_EXISTS=1
fi

if [[ "$MODE" == "new" ]]; then
  if [[ "$BRANCH_EXISTS" -eq 1 ]]; then
    echo "FAIL: Branch '${BRANCH}' already exists! Refusing to overwrite in --mode new (use --mode reuse to preserve commits)." >&2
    exit 1
  fi
  git -C "$REPO" worktree add -b "$BRANCH" "$WORKTREE" "$BASE"
  echo "OK: New worktree ready at ${WORKTREE} (mode=new, branch=${BRANCH}, base=${BASE})"
  exit 0
fi

# --mode reuse: preserve existing commits on $BRANCH (either local ref or origin/$BRANCH)
if [[ "$BRANCH_EXISTS" -eq 0 ]]; then
  if git -C "$REPO" show-ref --verify --quiet "refs/remotes/origin/${BRANCH}"; then
    git -C "$REPO" worktree add -b "$BRANCH" "$WORKTREE" "origin/${BRANCH}"
    echo "OK: Reused remote branch at ${WORKTREE} (mode=reuse, branch=${BRANCH})"
    exit 0
  fi
  echo "FAIL: Branch '${BRANCH}' does not exist locally or on origin (cannot use --mode reuse)." >&2
  exit 1
fi

# Pitfall #1 defense: if another worktree holds $BRANCH checked out, detach it safely (only if clean!)
HOLDER_PATH=""
CURRENT_WT=""
while IFS= read -r line; do
  if [[ "$line" == worktree\ * ]]; then
    CURRENT_WT="${line#worktree }"
  elif [[ "$line" == "branch refs/heads/${BRANCH}" ]]; then
    HOLDER_PATH="$CURRENT_WT"
  fi
done < <(git -C "$REPO" worktree list --porcelain)

if [[ -n "$HOLDER_PATH" ]]; then
  CANONICAL_HOLDER="$(realpath "$HOLDER_PATH" 2>/dev/null || echo "$HOLDER_PATH")"
  if [[ "$CANONICAL_HOLDER" != "$CANONICAL_WORKTREE" ]]; then
    if [[ -n "$(git -C "$HOLDER_PATH" status --porcelain)" ]]; then
      echo "FAIL: Existing worktree at ${HOLDER_PATH} holds branch '${BRANCH}' with uncommitted changes; refusing to detach!" >&2
      exit 1
    fi
    echo "Detaching clean stale worktree at ${HOLDER_PATH} to release branch '${BRANCH}'..."
    git -C "$HOLDER_PATH" checkout --detach HEAD
  fi
fi

# Mount existing branch directly WITHOUT resetting it to --base!
git -C "$REPO" worktree add "$WORKTREE" "$BRANCH"
echo "OK: Worktree ready at ${WORKTREE} (mode=reuse, branch=${BRANCH}, commits preserved)"
