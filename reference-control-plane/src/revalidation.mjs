import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_HIGH_RISK_PATTERNS = Object.freeze([
  /^package\.json$/,
  /^pnpm-lock\.yaml$/,
  /^package-lock\.json$/,
  /^go\.(mod|sum)$/,
  /(^|\/)(auth|middleware|shared|schema|migrations?|router|gateway|config)\//i,
]);

/**
 * Compute real git diff file list between baseline sources and current development sources.
 * Each returned entry is formatted as "<repository>:<relativePath>".
 */
export async function computeChangedFiles(baselineSources, currentSources, repoLocalPaths = {}) {
  const prevByRepo = new Map((baselineSources ?? []).map(s => [s.repository, s.revision]));
  const changed = [];
  for (const curr of currentSources ?? []) {
    const prevRev = prevByRepo.get(curr.repository);
    if (!prevRev || prevRev === curr.revision) continue;
    const repoDir = repoLocalPaths[curr.repository];
    if (!repoDir) return null; // Fail-Closed: cannot compute real git diff
    try {
      const { stdout } = await execFileAsync('git', ['diff', '--name-only', `${prevRev}..${curr.revision}`], {
        cwd: repoDir,
      });
      for (const line of stdout.split('\n')) {
        const file = line.trim();
        if (file) changed.push(`${curr.repository}:${file}`);
      }
    } catch {
      return null; // Fail-Closed on git error
    }
  }
  return changed;
}

function matchesScope(changedEntry, scopePrefix) {
  const [repo, filePath] = changedEntry.includes(':') ? changedEntry.split(':', 2) : ['', changedEntry];
  if (scopePrefix.includes(':')) {
    const [scopeRepo, scopePath] = scopePrefix.split(':', 2);
    return repo === scopeRepo && filePath.startsWith(scopePath);
  }
  return filePath.startsWith(scopePrefix) || changedEntry.startsWith(scopePrefix);
}

/**
 * Fail-Closed Scoped Re-Validation Planner.
 *
 * Guarantees:
 * - Any missing baseline, casePlanDigest mismatch, missing git diff, high-risk shared path touch,
 *   or reviewer full-impact declaration falls back immediately to mode = 'full'.
 * - Otherwise takes the UNION of:
 *     1. baseline.failedCaseIds
 *     2. cases whose scopePaths match changed files (plus any case without scopePaths — Fail-Closed!)
 *     3. reviewer.revalidationImpact.affectedCaseIds
 */
export function computeRevalidationPlan({
  cases,
  baseline,
  casePlanDigest,
  changedFiles,
  reviewImpact,
  highRiskPatterns = DEFAULT_HIGH_RISK_PATTERNS,
}) {
  const allCaseIds = (cases ?? []).map(c => c.id);
  const fullFallback = reason => ({
    mode: 'full',
    requiredCaseIds: allCaseIds,
    carriedForwardCaseIds: [],
    reason,
  });

  if (!baseline || !baseline.passedByCaseId || baseline.casePlanDigest !== casePlanDigest) {
    return fullFallback('missing_or_mismatched_baseline');
  }
  if (!Array.isArray(changedFiles)) {
    return fullFallback('git_diff_unavailable');
  }
  if (!reviewImpact || reviewImpact.mode !== 'scoped') {
    return fullFallback(reviewImpact?.reason ? `reviewer_full:${reviewImpact.reason}` : 'reviewer_impact_missing_or_full');
  }

  // High-risk shared path circuit breaker
  for (const entry of changedFiles) {
    const relPath = entry.includes(':') ? entry.split(':', 2)[1] : entry;
    if (highRiskPatterns.some(rx => rx.test(relPath))) {
      return fullFallback(`high_risk_shared_path_touched:${entry}`);
    }
  }

  const required = new Set();

  // 1. Always re-run previously failed cases and any case missing from passedByCaseId
  for (const id of baseline.failedCaseIds ?? []) required.add(id);
  for (const id of allCaseIds) {
    if (!baseline.passedByCaseId[id]) required.add(id);
  }

  // 2. Reviewer declared affected cases
  for (const id of reviewImpact.affectedCaseIds ?? []) {
    if (allCaseIds.includes(id)) required.add(id);
  }

  // 3. Diff-to-casePath matching (Fail-Closed: cases without scopePaths are always re-run)
  for (const item of cases ?? []) {
    if (!Array.isArray(item.scopePaths) || item.scopePaths.length === 0) {
      required.add(item.id);
      continue;
    }
    if (changedFiles.some(file => item.scopePaths.some(prefix => matchesScope(file, prefix)))) {
      required.add(item.id);
    }
  }

  const requiredCaseIds = allCaseIds.filter(id => required.has(id));
  const carriedForwardCaseIds = allCaseIds.filter(id => !required.has(id));

  if (requiredCaseIds.length === 0 || carriedForwardCaseIds.length === 0) {
    return fullFallback('no_eligible_carry_forward_subset');
  }

  return {
    mode: 'scoped',
    requiredCaseIds,
    carriedForwardCaseIds,
    reason: `scoped_revalidation:${reviewImpact.reason}`,
  };
}
