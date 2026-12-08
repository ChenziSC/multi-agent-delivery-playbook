#!/usr/bin/env node
/**
 * Runtime Contract & Invariant Validator (zero external dependencies)
 *
 * Uses the exact same invariant helpers from reference-runtime/src/evidence.mjs
 * so offline contract validation and L2 runtime enforcement can never drift apart.
 *
 * Usage:
 *   node scripts/validate-contracts.mjs <type> <json-file> [extra-file]
 *
 * Supported types:
 *   project-config | task-spec | clarifications | case-plan | stage-output | delivery-report
 *   (For case-plan, you may optionally pass a task-spec.json as the 3rd argument to run assertCasePlan().)
 */

import fs from 'node:fs';
import path from 'node:path';
import { assertCasePlan, flowFor, sourcesDigest } from '../reference-runtime/src/evidence.mjs';

const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const REQ_ID = /^REQ-[0-9]{2,4}$/;
const CASE_ID = /^CASE-[0-9]{2,4}$/;

function assert(cond, msg, errors) {
  if (!cond) errors.push(msg);
}

function validateEvidenceRef(ref, label, errors) {
  assert(ref && typeof ref === 'object', `${label} must be an object`, errors);
  if (!ref || typeof ref !== 'object') return;
  assert(typeof ref.path === 'string' && ref.path.length > 0 && !ref.path.startsWith('/'), `${label}.path must be a non-empty relative path`, errors);
  assert(HEX64.test(ref.sha256 || ''), `${label}.sha256 must be a 64-char hex sha256`, errors);
}

function validateProjectConfig(data, errors) {
  assert(typeof data.platformId === 'string' && data.platformId.length > 0, 'platformId is required', errors);
  assert(Array.isArray(data.repositories) && data.repositories.length > 0, 'repositories must be a non-empty array', errors);
  const roles = data.roles || {};
  const botIds = new Set();
  for (const r of ['leader', 'architect', 'developer', 'reviewer']) {
    assert(roles[r] && typeof roles[r].botId === 'string' && roles[r].botId.length > 0, `roles.${r}.botId is required`, errors);
    if (roles[r]?.botId) {
      assert(!botIds.has(roles[r].botId), `duplicate botId detected: ${roles[r].botId} (roles must be physically isolated)`, errors);
      botIds.add(roles[r].botId);
    }
  }
  for (const r of ['validator', 'incident']) {
    if (roles[r]?.botId) {
      assert(!botIds.has(roles[r].botId), `duplicate botId detected: ${roles[r].botId}`, errors);
      botIds.add(roles[r].botId);
    }
  }
}

function validateTaskSpec(data, errors) {
  const required = ['id', 'platformId', 'mode', 'root', 'sources', 'requirements', 'targets', 'destination', 'decisionActor'];
  for (const k of required) assert(data[k] !== undefined, `missing required field: ${k}`, errors);

  try {
    flowFor(data.mode);
  } catch (err) {
    errors.push(`invalid mode: ${data.mode} (${err.message})`);
  }

  assert(typeof data.root === 'string' && data.root.startsWith('/'), 'root must be an absolute path', errors);
  assert(typeof data.decisionActor === 'string' && data.decisionActor.trim().length > 0, 'decisionActor must be a non-empty string', errors);
  assert(typeof data.destination === 'string' && data.destination.trim().length > 0, 'destination must be a non-empty string', errors);

  try {
    sourcesDigest(data.sources);
  } catch (err) {
    errors.push(`invalid sources: ${err.message}`);
  }

  const expectedPrefix = path.posix.join(data.root || '', 'workspace') + '/';
  for (const ws of data.workspaces || []) {
    const resolved = path.posix.normalize(ws.path || '');
    assert(resolved.startsWith(expectedPrefix), `workspace path escapes <root>/workspace/: ${ws.path}`, errors);
  }

  assert(Array.isArray(data.requirements) && data.requirements.length > 0, 'requirements must be a non-empty array', errors);
  for (const req of data.requirements || []) {
    assert(REQ_ID.test(req.id || ''), `invalid requirement id: ${req.id}`, errors);
    assert(Array.isArray(req.coverage) && req.coverage.length > 0, `requirement ${req.id} requires non-empty coverage[]`, errors);
    for (const cov of req.coverage || []) {
      assert(cov && typeof cov.layer === 'string' && cov.layer.length > 0, `requirement ${req.id} coverage item requires layer`, errors);
    }
  }

  assert(Array.isArray(data.targets), 'targets must be an array', errors);
  if (data.mode === 'full') {
    assert((data.targets || []).length > 0, 'targets must be non-empty in full mode', errors);
  }
  for (const t of data.targets || []) {
    assert(typeof t.id === 'string' && t.id.length > 0, 'target.id is required', errors);
    assert(typeof t.environment === 'string' && t.environment.includes(data.id), `target.environment (${t.environment}) must be scoped to task.id (${data.id})`, errors);
  }

  const botIds = new Set();
  for (const [role, binding] of Object.entries(data.roles || {})) {
    assert(!botIds.has(binding.botId), `duplicate role botId for ${role}: ${binding.botId}`, errors);
    botIds.add(binding.botId);
  }
}

function validateClarifications(data, errors) {
  assert(['skipped_clear', 'resolved', 'pending'].includes(data.status), `invalid status: ${data.status}`, errors);
  assert(Number.isInteger(data.revision) && data.revision >= 1, 'revision must be integer >= 1', errors);
  assert(Number.isInteger(data.openHighPriority) && data.openHighPriority >= 0, 'openHighPriority must be integer >= 0', errors);
  const checks = data.preflightChecks || {};
  let anyUnresolved = false;
  for (const dim of ['scope_and_entries', 'external_dependencies', 'testability']) {
    const item = checks[dim];
    assert(item && typeof item === 'object', `missing preflightChecks.${dim}`, errors);
    if (item) {
      assert(['clear', 'clarified', 'needs_input'].includes(item.status), `invalid status in ${dim}`, errors);
      assert(typeof item.evidence === 'string' && item.evidence.trim().length > 0, `empty evidence in ${dim}`, errors);
      assert(typeof item.hasUnresolvedFork === 'boolean', `hasUnresolvedFork must be boolean in ${dim}`, errors);
      if (item.hasUnresolvedFork) anyUnresolved = true;
    }
  }
  if (data.status === 'skipped_clear' || data.status === 'resolved') {
    assert(!anyUnresolved, `cannot mark status=${data.status} while any dimension has hasUnresolvedFork=true`, errors);
    assert(data.openHighPriority === 0, `cannot mark status=${data.status} when openHighPriority > 0`, errors);
  }
}

function validateCasePlan(data, errors, extraData) {
  assert(Array.isArray(data) && data.length > 0, 'case-plan must be a non-empty CaseItem[] array matching reference-runtime assertCasePlan()', errors);
  if (!Array.isArray(data)) return;
  for (const c of data) {
    assert(CASE_ID.test(c.id || ''), `invalid case id: ${c.id}`, errors);
    assert(Array.isArray(c.steps) && c.steps.length > 0, `case ${c.id} must have >= 1 step`, errors);
    if (['ui_e2e', 'api_integration'].includes(c.layer)) {
      assert(Array.isArray(c.targets) && c.targets.length > 0, `case ${c.id} (${c.layer}) requires targets`, errors);
    }
  }
  if (extraData?.requirements) {
    try {
      assertCasePlan(extraData.requirements, data);
    } catch (err) {
      errors.push(`assertCasePlan failed: ${err.message}`);
    }
  }
}

function validateStageOutput(data, errors) {
  for (const k of ['workKey', 'stage', 'outcome']) {
    assert(typeof data[k] === 'string' && data[k].length > 0, `missing required field: ${k}`, errors);
  }
  assert(
    ['architecture', 'approval', 'development', 'review', 'deployment', 'validation', 'human_acceptance', 'report'].includes(data.stage),
    `invalid stage: ${data.stage}`,
    errors,
  );
  assert(['passed', 'failed', 'blocked'].includes(data.outcome), `invalid outcome: ${data.outcome}`, errors);

  if (data.outcome === 'blocked') {
    assert(data.blocker && data.blocker.summary && data.blocker.nextAction, 'outcome=blocked requires blocker.summary and blocker.nextAction', errors);
  }
  if (data.outcome === 'failed') {
    assert(['product', 'environment', 'tooling', 'contract'].includes(data.failureKind), 'outcome=failed requires valid failureKind', errors);
  }
  if (data.outcome === 'passed') {
    if (data.stage === 'architecture') {
      validateEvidenceRef(data.plan, 'plan', errors);
      validateEvidenceRef(data.cases, 'cases', errors);
    } else if (data.stage === 'development') {
      try {
        sourcesDigest(data.sources);
      } catch (err) {
        errors.push(`development.sources invalid: ${err.message}`);
      }
      assert(Array.isArray(data.evidence) && data.evidence.length > 0, 'development requires evidence[]', errors);
      for (const [i, ref] of (data.evidence || []).entries()) validateEvidenceRef(ref, `evidence[${i}]`, errors);
    } else if (data.stage === 'review') {
      assert(HEX64.test(data.sourceDigest || ''), 'review requires 64-char hex sourceDigest', errors);
      assert(Array.isArray(data.evidence) && data.evidence.length > 0, 'review requires evidence[]', errors);
      for (const [i, ref] of (data.evidence || []).entries()) validateEvidenceRef(ref, `evidence[${i}]`, errors);
      const blocking = (data.findings || []).filter(f => ['critical', 'major'].includes(f.severity));
      assert(blocking.length === 0, 'review outcome=passed cannot contain critical or major findings', errors);
      if (data.revalidationImpact) {
        assert(['scoped', 'full'].includes(data.revalidationImpact.mode), 'invalid revalidationImpact.mode', errors);
        assert(typeof data.revalidationImpact.reason === 'string' && data.revalidationImpact.reason.length > 0, 'revalidationImpact.reason is required', errors);
      }
    } else if (data.stage === 'deployment') {
      assert(Array.isArray(data.deployments) && data.deployments.length > 0, 'deployment requires deployments[]', errors);
    } else if (data.stage === 'validation') {
      assert(Array.isArray(data.results) && data.results.length > 0, 'validation requires results[]', errors);
      for (const res of data.results || []) {
        assert(CASE_ID.test(res.id || ''), `invalid case result id: ${res.id}`, errors);
        if (res.status === 'carried_forward') {
          assert(res.carriedFrom && typeof res.carriedFrom.workKey === 'string' && HEX64.test(res.carriedFrom.sourceDigest || ''), `carried_forward ${res.id} requires valid carriedFrom`, errors);
        }
        assert(Array.isArray(res.evidence) && res.evidence.length > 0, `result ${res.id} requires evidence[]`, errors);
      }
    } else if (data.stage === 'report') {
      validateEvidenceRef(data.report, 'report', errors);
    }
  }
}

function validateDeliveryReport(data, errors) {
  assert(typeof data.summary === 'string' && data.summary.length > 0, 'summary is required', errors);
  assert(Array.isArray(data.changes) && data.changes.length >= 1 && data.changes.length <= 5, 'changes must have 1-5 items', errors);
  assert(data.document && HEX64.test(data.document.snapshot || ''), 'document.snapshot must be 64-char sha256', errors);
  assert(Array.isArray(data.inventory) && data.inventory.length >= 1, 'inventory must have >= 1 item', errors);
  for (const item of data.inventory || []) {
    assert(['repository', 'configuration', 'database', 'other'].includes(item.kind), `invalid inventory kind: ${item.kind}`, errors);
  }
  assert(Array.isArray(data.media) && data.media.length <= 6, 'media must have <= 6 items', errors);
  for (const m of data.media || []) {
    assert(['image', 'video'].includes(m.type), `invalid media type: ${m.type}`, errors);
    if (m.type === 'video') {
      assert(typeof m.cover === 'string' && m.cover.length > 0, 'video media requires cover', errors);
      assert(Number.isInteger(m.durationMs) && m.durationMs > 0, 'video media requires positive durationMs', errors);
    }
  }
}

const VALIDATORS = {
  'project-config': validateProjectConfig,
  'task-spec': validateTaskSpec,
  clarifications: validateClarifications,
  'case-plan': validateCasePlan,
  'stage-output': validateStageOutput,
  'delivery-report': validateDeliveryReport,
};

function main() {
  const [type, filePath, extraFilePath] = process.argv.slice(2);
  if (!type || !filePath || !VALIDATORS[type]) {
    console.error(`Usage: node scripts/validate-contracts.mjs <${Object.keys(VALIDATORS).join('|')}> <json-file> [extra-json-file]`);
    process.exit(1);
  }
  const data = JSON.parse(fs.readFileSync(path.resolve(filePath), 'utf8'));
  const extraData = extraFilePath ? JSON.parse(fs.readFileSync(path.resolve(extraFilePath), 'utf8')) : null;
  const errors = [];
  VALIDATORS[type](data, errors, extraData);
  if (errors.length > 0) {
    console.error(`CONTRACT VALIDATION FAILED (${type} @ ${filePath}):`);
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  console.log(`OK: ${type} contract verified (${filePath})`);
}

main();
