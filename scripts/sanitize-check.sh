#!/usr/bin/env bash
set -euo pipefail

# Clean-Room sanitization, JSON validity, and internal Markdown link audit script.
# Optional: create a local (gitignored) .sanitize-blocklist.txt (one regex per line)
# or set SANITIZE_EXTRA_PATTERNS='pat1|pat2' to check organization-specific private keywords
# without ever committing those keywords into this repository.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

FAIL=0

echo "==> [1/4] Checking generic sensitive data patterns (paths, secrets, corporate emails)..."

# Generic patterns that should never appear in a public Clean-Room playbook
GENERIC_PATTERNS=(
  '/data00/'
  '/Users/[a-zA-Z0-9._-]+/'
  '/home/[a-zA-Z0-9._-]+/'
  'ghp_[A-Za-z0-9]{20,}'
  'github_pat_[A-Za-z0-9_]{20,}'
  'sk-[A-Za-z0-9]{20,}'
  'BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY'
  'xox[baprs]-[A-Za-z0-9-]+'
  'cli_[a-f0-9]{16}'
)

for pat in "${GENERIC_PATTERNS[@]}"; do
  if grep -rnE --exclude-dir=.git --exclude="sanitize-check.sh" --exclude=".sanitize-blocklist.txt" -- "$pat" .; then
    echo "FAIL: Matched forbidden generic pattern: $pat"
    FAIL=1
  fi
done

# Check email addresses (only allow *@example.com, *@example.org, *@github.com, and systemd template units like foo@bar.service/.timer)
if grep -rnE --exclude-dir=.git --exclude="sanitize-check.sh" --exclude=".sanitize-blocklist.txt" \
  '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}' . \
  | grep -vE '@(example\.com|example\.org|github\.com)' \
  | grep -vE '@[A-Za-z0-9._-]+\.(service|timer|socket)\b'; then
  echo "FAIL: Found non-example email address!"
  FAIL=1
fi

echo "==> [2/4] Checking optional local/env private blocklist..."
if [[ -f "$ROOT_DIR/.sanitize-blocklist.txt" ]]; then
  while IFS= read -r line; do
    [[ -z "$line" || "$line" =~ ^# ]] && continue
    if grep -rniE --exclude-dir=.git --exclude="sanitize-check.sh" --exclude=".sanitize-blocklist.txt" -- "$line" .; then
      echo "FAIL: Matched local blocklist pattern: $line"
      FAIL=1
    fi
  done < "$ROOT_DIR/.sanitize-blocklist.txt"
fi

if [[ -n "${SANITIZE_EXTRA_PATTERNS:-}" ]]; then
  if grep -rniE --exclude-dir=.git --exclude="sanitize-check.sh" --exclude=".sanitize-blocklist.txt" -- "$SANITIZE_EXTRA_PATTERNS" .; then
    echo "FAIL: Matched SANITIZE_EXTRA_PATTERNS!"
    FAIL=1
  fi
fi

echo "==> [3/4] Validating all JSON / JSON Schema files..."
while IFS= read -r json_file; do
  if ! python3 -m json.tool "$json_file" >/dev/null; then
    echo "FAIL: Invalid JSON: $json_file"
    FAIL=1
  fi
done < <(find . -type f -name '*.json' -not -path './.git/*')

echo "==> [4/4] Checking relative Markdown links..."
python3 - <<'PY'
import os, re, sys

root = os.getcwd()
link_re = re.compile(r'\[[^\]]+\]\(([^)]+)\)')
errors = []

for dirpath, dirnames, filenames in os.walk(root):
    dirnames[:] = [d for d in dirnames if d != '.git']
    for fn in filenames:
        if not fn.endswith('.md'):
            continue
        fpath = os.path.join(dirpath, fn)
        with open(fpath, 'r', encoding='utf-8') as f:
            content = f.read()
        # Strip fenced code blocks so code examples are not misread as links
        cleaned = re.sub(r'```[\s\S]*?```', '', content)
        for m in link_re.finditer(cleaned):
            target = m.group(1).strip()
            if target.startswith(('http://', 'https://', 'mailto:', '#')):
                continue
            target_path = target.split('#', 1)[0]
            if not target_path:
                continue
            resolved = os.path.normpath(os.path.join(dirpath, target_path))
            if not os.path.exists(resolved):
                errors.append(f"{os.path.relpath(fpath, root)} -> {target} (missing)")

if errors:
    for e in errors:
        print("FAIL: Broken link:", e)
    sys.exit(1)
print("OK: All relative Markdown links verified.")
PY

if [[ "$FAIL" -ne 0 ]]; then
  echo "AUDIT FAILED!"
  exit 1
fi

echo "ALL CHECKS PASSED: Clean-Room sanitization, JSON syntax, and relative links verified."
