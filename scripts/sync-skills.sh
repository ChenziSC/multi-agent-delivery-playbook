#!/usr/bin/env bash
set -euo pipefail

# Safe Per-Skill Sync Script (prevents destructive directory-wide rsync --delete from wiping sibling skills)
#
# Usage:
#   bash scripts/sync-skills.sh <source-skills-dir> <target-skills-dir> <skill-name> [skill-name...]
# Example:
#   bash scripts/sync-skills.sh templates/skills ~/.agents/skills requirement-grilling git-worktree-pr

if [[ "$#" -lt 3 ]]; then
  echo "Usage: $0 <source-skills-dir> <target-skills-dir> <skill-name> [skill-name...]" >&2
  exit 1
fi

SRC_DIR="$(realpath "$1")"
DST_DIR="$2"
shift 2

mkdir -p "$DST_DIR"

for skill in "$@"; do
  if [[ "$skill" == *"/"* || "$skill" == *".."* ]]; then
    echo "FAIL: Invalid skill name '$skill' (path separators forbidden)" >&2
    exit 1
  fi
  SRC_SKILL="${SRC_DIR}/${skill}"
  DST_SKILL="${DST_DIR}/${skill}"
  if [[ ! -f "${SRC_SKILL}/SKILL.md" ]]; then
    echo "FAIL: Missing ${SRC_SKILL}/SKILL.md" >&2
    exit 1
  fi
  mkdir -p "$DST_SKILL"
  if command -v rsync >/dev/null 2>&1; then
    rsync -a --delete "${SRC_SKILL}/" "${DST_SKILL}/"
  else
    rm -rf "$DST_SKILL"
    cp -a "$SRC_SKILL" "$DST_SKILL"
  fi
  echo "Synced skill '${skill}' -> ${DST_SKILL} (sibling skills untouched)"
done
