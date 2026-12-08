#!/usr/bin/env bash
set -euo pipefail

# Terminal Task Disk & Worktree Garbage Collector (preserves 100% of immutable audit evidence!)
#
# Safety invariant:
# - NEVER uses `sealed-inputs.json` (which is written at approval while the task is still active!).
# - ONLY reclaims tasks explicitly marked terminal (`terminal.json` with status in {completed, cancelled},
#   and optionally cross-checked against `--db state.sqlite`) older than `--max-age-days`.
# - Preserves `evidence/`, `work/*/output.json`, `work/*/observed.json`, and `terminal.json`.
#
# Usage:
#   bash scripts/gc-archived-tasks.sh \
#     --tasks-root /var/lib/multi-agent-delivery/tasks \
#     [--max-age-days 7] \
#     [--db /var/lib/multi-agent-delivery/state.sqlite] \
#     [--repos-root /srv/repos] \
#     [--dry-run]

TASKS_ROOT=""
MAX_AGE_DAYS="7"
DB_PATH=""
REPOS_ROOT=""
DRY_RUN="0"

while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --tasks-root) TASKS_ROOT="$2"; shift 2 ;;
    --max-age-days) MAX_AGE_DAYS="$2"; shift 2 ;;
    --db) DB_PATH="$2"; shift 2 ;;
    --repos-root) REPOS_ROOT="$2"; shift 2 ;;
    --dry-run) DRY_RUN="1"; shift ;;
    *) echo "Unknown arg: $1" >&2; exit 1 ;;
  esac
done

if [[ -z "$TASKS_ROOT" || ! -d "$TASKS_ROOT" ]]; then
  echo "Usage: $0 --tasks-root <dir> [--max-age-days 7] [--db <state.sqlite>] [--repos-root <dir>] [--dry-run]" >&2
  exit 1
fi

is_terminal_task() {
  local task_dir="$1"
  local marker="${task_dir}/terminal.json"
  [[ -f "$marker" ]] || return 1

  # Check marker status JSON & optional SQLite cross-verification
  node -e '
    const fs = require("node:fs");
    const markerPath = process.argv[1];
    const dbPath = process.argv[2];
    const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    if (!["completed", "cancelled"].includes(marker.status)) process.exit(1);
    if (dbPath && fs.existsSync(dbPath)) {
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(dbPath, { open: true, readOnly: true });
      try {
        const row = db.prepare("SELECT data FROM tasks WHERE id = ?").get(marker.taskId);
        if (row) {
          const task = JSON.parse(row.data);
          if (!["completed", "cancelled"].includes(task.status)) process.exit(1);
        }
      } finally {
        db.close();
      }
    }
    process.exit(0);
  ' "$marker" "$DB_PATH"
}

CLEANED=0
for task_dir in "${TASKS_ROOT}"/*; do
  [[ -d "$task_dir" ]] || continue
  is_terminal_task "$task_dir" || continue

  if [[ "$MAX_AGE_DAYS" -gt 0 ]]; then
    if ! find "$task_dir" -maxdepth 1 -name "terminal.json" -mtime "+${MAX_AGE_DAYS}" | grep -q .; then
      continue
    fi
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
