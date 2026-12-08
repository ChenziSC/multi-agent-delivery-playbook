#!/usr/bin/env bash
set -euo pipefail

# Terminal Task Disk & Worktree Garbage Collector (preserves 100% of immutable audit evidence!)
#
# Reclaims heavy `workspace/` build artifacts (`node_modules`, `dist`, `target`, worktrees) and temporary
# `frames/` from archived tasks older than `--max-age-days` while NEVER touching `evidence/`, `work/*/output.json`,
# or `work/*/observed.json`.
#
# Usage:
#   bash scripts/gc-archived-tasks.sh \
#     --tasks-root /var/lib/multi-agent-delivery/tasks \
#     [--max-age-days 7] \
#     [--repos-root /srv/repos] \
#     [--dry-run]

TASKS_ROOT=""
MAX_AGE_DAYS="7"
REPOS_ROOT=""
DRY_RUN="0"

while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --tasks-root) TASKS_ROOT="$2"; shift 2 ;;
    --max-age-days) MAX_AGE_DAYS="$2"; shift 2 ;;
    --repos-root) REPOS_ROOT="$2"; shift 2 ;;
    --dry-run) DRY_RUN="1"; shift ;;
    *) echo "Unknown arg: $1" >&2; exit 1 ;;
  esac
done

if [[ -z "$TASKS_ROOT" || ! -d "$TASKS_ROOT" ]]; then
  echo "Usage: $0 --tasks-root <dir> [--max-age-days 7] [--repos-root <dir>] [--dry-run]" >&2
  exit 1
fi

CLEANED=0
for task_dir in "${TASKS_ROOT}"/*; do
  [[ -d "$task_dir" ]] || continue
  # Only GC tasks that have finished sealing/archiving AND are older than MAX_AGE_DAYS
  [[ -f "${task_dir}/sealed-inputs.json" ]] || continue
  if ! find "$task_dir" -maxdepth 1 -name "sealed-inputs.json" -mtime "+${MAX_AGE_DAYS}" | grep -q .; then
    continue
  fi

  for reclaim in "${task_dir}/workspace" "${task_dir}/frames"; do
    if [[ -d "$reclaim" ]]; then
      if [[ "$DRY_RUN" -eq 1 ]]; then
        echo "[DRY-RUN] Would reclaim ${reclaim} (preserving ${task_dir}/evidence & work/)"
      else
        rm -rf "$reclaim"
        echo "Reclaimed ${reclaim} (audit evidence preserved)"
      fi
      CLEANED=$((CLEANED + 1))
    fi
  done
done

# Prune dangling git worktree metadata in source repos
if [[ -n "$REPOS_ROOT" && -d "$REPOS_ROOT" ]]; then
  for repo_dir in "${REPOS_ROOT}"/*; do
    [[ -d "${repo_dir}/.git" ]] || continue
    if [[ "$DRY_RUN" -eq 1 ]]; then
      echo "[DRY-RUN] Would run: git -C ${repo_dir} worktree prune"
    else
      git -C "$repo_dir" worktree prune
    fi
  done
fi

echo "OK: GC scan finished (targets_reclaimed=${CLEANED}, dry_run=${DRY_RUN})"
