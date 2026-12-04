import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export class EvidenceError extends Error {
  constructor(code) {
    super(code);
    this.name = 'EvidenceError';
    this.code = code;
  }
}

const requireFact = (ok, code) => {
  if (!ok) throw new EvidenceError(code);
};
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
export const digest = value => createHash('sha256').update(value).digest('hex');

export const DELIVERY_FLOWS = Object.freeze({
  full: Object.freeze(['architecture', 'approval', 'development', 'review', 'deployment', 'validation', 'report']),
  commit: Object.freeze(['architecture', 'approval', 'development', 'review', 'report']),
  'ui-human': Object.freeze(['architecture', 'approval', 'development', 'human_acceptance', 'report']),
});

export function flowFor(mode) {
  requireFact(Object.hasOwn(DELIVERY_FLOWS, mode), 'unknown_delivery_mode');
  return DELIVERY_FLOWS[mode];
}

function indexById(rows, code) {
  requireFact(Array.isArray(rows), code);
  const map = new Map();
  for (const row of rows) {
    requireFact(row && nonempty(row.id) && !map.has(row.id), code);
    map.set(row.id, row);
  }
  return map;
}

function evidenceKeySet(refs) {
  return new Set((refs ?? []).map(ref => JSON.stringify([ref?.path, ref?.sha256])));
}

function sameEvidenceSet(actualRefs, expectedRefs) {
  const a = evidenceKeySet(actualRefs);
  const b = evidenceKeySet(expectedRefs);
  return a.size > 0 && a.size === b.size && [...a].every(key => b.has(key));
}

/** Deterministic repository-order-independent SHA-256 digest of source revisions. */
export function sourcesDigest(sources) {
  requireFact(Array.isArray(sources) && sources.length > 0, 'sources_required');
  const seen = new Set();
  const normalized = sources
    .map(({ repository, revision }) => {
      requireFact(nonempty(repository) && nonempty(revision) && !seen.has(repository), 'invalid_sources');
      seen.add(repository);
      return { repository, revision };
    })
    .sort((a, b) => a.repository.localeCompare(b.repository));
  return digest(JSON.stringify(normalized));
}

/**
 * Safely read an evidence artifact strictly inside taskRoot (blocks path traversal and symlink escapes)
 * and verify exact SHA-256 byte integrity.
 */
export async function readEvidence(taskRoot, ref) {
  requireFact(ref && nonempty(ref.path) && /^[a-f0-9]{64}$/.test(ref.sha256), 'invalid_evidence_reference');
  requireFact(!isAbsolute(ref.path), 'evidence_must_be_task_relative');
  const base = await realpath(taskRoot);
  const file = await realpath(resolve(base, ref.path));
  const rel = relative(base, file);
  requireFact(rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel), 'evidence_outside_task');
  const bytes = await readFile(file);
  requireFact(bytes.length > 0, 'evidence_file_empty');
  requireFact(digest(bytes) === ref.sha256, 'evidence_hash_mismatch');
  return bytes;
}

export function assertCasePlan(requirements, cases) {
  const required = indexById(requirements, 'invalid_requirements');
  const planned = indexById(cases, 'invalid_case_plan');
  requireFact(required.size > 0 && planned.size > 0, 'case_coverage_required');
  for (const item of planned.values()) {
    requireFact(
      nonempty(item.layer) &&
        Array.isArray(item.requirements) &&
        item.requirements.length > 0 &&
        item.requirements.every(id => required.has(id)),
      'case_requirement_missing',
    );
    requireFact(
      item.targets === undefined || (Array.isArray(item.targets) && item.targets.every(nonempty)),
      'invalid_case_targets',
    );
    if (item.steps !== undefined) {
      requireFact(indexById(item.steps, 'invalid_case_steps').size > 0, 'case_steps_required');
    }
  }
  for (const req of required.values()) {
    requireFact(Array.isArray(req.coverage) && req.coverage.length > 0, 'requirement_coverage_required');
    for (const check of req.coverage) {
      requireFact(nonempty(check.layer) && (check.target === undefined || nonempty(check.target)), 'invalid_required_coverage');
      requireFact(
        [...planned.values()].some(
          item =>
            item.layer === check.layer &&
            item.requirements.includes(req.id) &&
            (check.target === undefined || item.targets?.includes(check.target)),
        ),
        `uncovered_requirement:${req.id}:${check.layer}:${check.target ?? ''}`,
      );
    }
  }
}

export function assertDecision(expected, actual) {
  requireFact(actual && actual.state === 'answered' && nonempty(actual.receiptId), 'original_answer_required');
  for (const key of ['requestId', 'subjectDigest', 'actorId']) {
    requireFact(nonempty(expected[key]) && actual[key] === expected[key], `decision_${key}_mismatch`);
  }
  requireFact(actual.answer === 'approve', 'approval_required');
}

export function assertReview({ sources, developerId, reviewerId }, review) {
  requireFact(nonempty(developerId) && nonempty(reviewerId) && developerId !== reviewerId, 'independent_review_required');
  requireFact(review?.outcome === 'passed', 'review_not_passed');
  requireFact(review.sourceDigest === sourcesDigest(sources), 'review_source_mismatch');
  requireFact(Array.isArray(review.evidence) && review.evidence.length > 0, 'review_evidence_required');
  if (review.revalidationImpact !== undefined) {
    const impact = review.revalidationImpact;
    requireFact(impact && typeof impact === 'object' && ['scoped', 'full'].includes(impact.mode) && nonempty(impact.reason), 'invalid_revalidation_impact');
    if (impact.mode === 'scoped') {
      requireFact(Array.isArray(impact.affectedCaseIds) && impact.affectedCaseIds.every(nonempty), 'invalid_revalidation_impact');
    }
  }
}

export function assertDeployments({ sources, targets }, deployments) {
  const expected = indexById(targets, 'invalid_deployment_targets');
  const actual = indexById(deployments, 'invalid_deployments');
  const version = sourcesDigest(sources);
  requireFact(actual.size === expected.size, 'deployment_set_mismatch');
  for (const [id, target] of expected) {
    const run = actual.get(id);
    requireFact(run?.status === 'succeeded' && nonempty(run.runId) && nonempty(run.environment), `deployment_not_ready:${id}`);
    requireFact(run.sourceDigest === version, `deployment_source_mismatch:${id}`);
    requireFact(nonempty(target.environment) && run.environment === target.environment, `deployment_environment_mismatch:${id}`);
    requireFact(Array.isArray(run.evidence) && run.evidence.length > 0, `deployment_evidence_required:${id}`);
  }
}

/**
 * Validates every planned case. Supports both full current-version verification and
 * Fail-Closed scoped re-validation where non-required cases may carry forward proven passes
 * from the same revision & casePlanDigest.
 */
export function assertValidation({ sources, cases, casePlanDigest, deployments, revalidation, previousValidation }, results) {
  requireFact(/^[a-f0-9]{64}$/.test(casePlanDigest), 'case_plan_digest_required');
  const expected = indexById(cases, 'invalid_case_plan');
  const actual = indexById(results, 'invalid_case_results');
  const runs = indexById(deployments, 'invalid_deployments');
  const version = sourcesDigest(sources);
  requireFact(expected.size > 0 && actual.size === expected.size, 'case_result_set_mismatch');

  const scoped = revalidation?.mode === 'scoped';
  if (scoped) {
    requireFact(
      Array.isArray(revalidation.requiredCaseIds) &&
        previousValidation?.casePlanDigest === casePlanDigest &&
        previousValidation?.passedByCaseId &&
        typeof previousValidation.passedByCaseId === 'object',
      'invalid_revalidation_context',
    );
  }
  const requiredSet = scoped ? new Set(revalidation.requiredCaseIds) : null;

  for (const [id, item] of expected) {
    const result = actual.get(id);
    if (scoped && !requiredSet.has(id) && result?.status === 'carried_forward') {
      const prior = previousValidation.passedByCaseId[id];
      requireFact(prior && nonempty(prior.workKey) && nonempty(prior.sourceDigest), `carry_forward_baseline_missing:${id}`);
      requireFact(result.casePlanDigest === casePlanDigest, `case_version_mismatch:${id}`);
      requireFact(result.sourceDigest === prior.sourceDigest, `carry_forward_source_mismatch:${id}`);
      requireFact(
        result.carriedFrom?.workKey === prior.workKey && result.carriedFrom?.sourceDigest === prior.sourceDigest,
        `carry_forward_provenance_mismatch:${id}`,
      );
      requireFact(Array.isArray(result.evidence) && sameEvidenceSet(result.evidence, prior.evidence), `carry_forward_evidence_mismatch:${id}`);
      if (item.steps !== undefined) {
        const steps = indexById(item.steps, 'invalid_case_steps');
        const assertions = indexById(result.assertions, `case_assertions_required:${id}`);
        const priorAssertions = indexById(prior.assertions, `carry_forward_assertions_mismatch:${id}`);
        requireFact(assertions.size === steps.size && priorAssertions.size === steps.size, `case_assertion_set_mismatch:${id}`);
        const evidence = evidenceKeySet(result.evidence);
        for (const stepId of steps.keys()) {
          const assertion = assertions.get(stepId);
          const priorAssertion = priorAssertions.get(stepId);
          requireFact(assertion?.status === 'passed' && priorAssertion?.status === 'passed', `assertion_not_passed:${id}:${stepId}`);
          requireFact(
            Array.isArray(assertion.evidence) &&
              sameEvidenceSet(assertion.evidence, priorAssertion.evidence) &&
              assertion.evidence.every(ref => evidence.has(JSON.stringify([ref?.path, ref?.sha256]))),
            `assertion_evidence_required:${id}:${stepId}`,
          );
        }
      }
      for (const target of item.targets ?? []) {
        const priorRunId = prior.deploymentRuns?.[target];
        requireFact(
          nonempty(priorRunId) &&
            result.deploymentRuns?.[target] === priorRunId &&
            result.carriedFrom?.deploymentRuns?.[target] === priorRunId,
          `carry_forward_deployment_mismatch:${id}:${target}`,
        );
      }
      continue;
    }

    requireFact(result?.status === 'passed', `case_not_passed:${id}`);
    requireFact(result.sourceDigest === version && result.casePlanDigest === casePlanDigest, `case_version_mismatch:${id}`);
    requireFact(Array.isArray(result.evidence) && result.evidence.length > 0, `case_evidence_required:${id}`);
    if (item.steps !== undefined) {
      const steps = indexById(item.steps, 'invalid_case_steps');
      const assertions = indexById(result.assertions, `case_assertions_required:${id}`);
      requireFact(assertions.size === steps.size, `case_assertion_set_mismatch:${id}`);
      const evidence = evidenceKeySet(result.evidence);
      for (const stepId of steps.keys()) {
        const assertion = assertions.get(stepId);
        requireFact(assertion?.status === 'passed', `assertion_not_passed:${id}:${stepId}`);
        requireFact(
          Array.isArray(assertion.evidence) &&
            assertion.evidence.length > 0 &&
            assertion.evidence.every(ref => evidence.has(JSON.stringify([ref?.path, ref?.sha256]))),
          `assertion_evidence_required:${id}:${stepId}`,
        );
      }
    }
    for (const target of item.targets ?? []) {
      requireFact(
        runs.get(target)?.status === 'succeeded' &&
          runs.get(target).sourceDigest === version &&
          result.deploymentRuns?.[target] === runs.get(target).runId,
        `case_deployment_mismatch:${id}:${target}`,
      );
    }
  }
}

export function assertReport(expected, delivered) {
  requireFact(delivered?.status === 'delivered' && nonempty(delivered.messageId), 'report_delivery_required');
  for (const key of ['destination', 'contentDigest', 'sourceDigest']) {
    requireFact(nonempty(expected[key]) && delivered[key] === expected[key], `report_${key}_mismatch`);
  }
}
