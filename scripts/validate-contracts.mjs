#!/usr/bin/env node
/**
 * Runtime Contract & Invariant Validator (zero external dependencies)
 *
 * Validates concrete JSON artifacts against the playbook's core invariants:
 *   node scripts/validate-contracts.mjs <type> <json-file>
 *
 * Supported types:
 *   project-config | task-spec | clarifications | case-plan | stage-output | delivery-report
 */

import fs from 'node:fs';
import path from 'node:path';

const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const REQ_ID = /^REQ-[0-9]{2,4}$/;
const CASE_ID = /^CASE-[0-9]{2,4}$/;

function assert(cond, msg, errors) {
  if (!cond) errors.push(msg);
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
  const required = ['id', 'platformId', 'title', 'mode', 'root', 'sources', 'workspaces', 'requirements', 'targets', 'roles', 'destination', 'decisionActor', 'sessions', 'captures'];
  for (const k of required) assert(data[k] !== undefined, `missing required field: ${k}`, errors);
  assert(['full', 'commit', 'ui-human'].includes(data.mode), `invalid mode: ${data.mode}`, errors);
  assert(typeof data.root === 'string' && data.root.startsWith('/'), 'root must be an absolute path', errors);

  const expectedPrefix = path.posix.join(data.root || '', 'workspace') + '/';
  for (const ws of data.workspaces || []) {
    const resolved = path.posix.normalize(ws.path || '');
    assert(resolved.startsWith(expectedPrefix), `workspace path escapes <root>/workspace/: ${ws.path}`, errors);
  }
  for (const req of data.requirements || []) {
    assert(REQ_ID.test(req.id || ''), `invalid requirement id: ${req.id}`, errors);
  }
  for (const t of data.targets || []) {
    assert(typeof t.spaceName === 'string' && t.spaceName.includes(data.id), `target.spaceName (${t.spaceName}) must be scoped to task.id (${data.id})`, errors);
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

function validateCasePlan(data, errors) {
  assert(data.schemaVersion === '1.0', 'schemaVersion must be "1.0"', errors);
  assert(Array.isArray(data.cases) && data.cases.length > 0, 'cases must be non-empty array', errors);
  const caseIds = new Set();
  for (const c of data.cases || []) {
    assert(CASE_ID.test(c.id || ''), `invalid case id: ${c.id}`, errors);
    caseIds.add(c.id);
    assert(Array.isArray(c.steps) && c.steps.length > 0, `case ${c.id} must have >= 1 step`, errors);
    if (['ui_e2e', 'api_integration'].includes(c.layer)) {
      assert(Array.isArray(c.targets) && c.targets.length > 0, `case ${c.id} (${c.layer}) requires targets`, errors);
    }
  }
  for (const obs of data.observations || []) {
    assert(caseIds.has(obs.id), `observation references unknown case id: ${obs.id}`, errors);
    assert(['passed', 'carried_forward', 'failed', 'blocked'].includes(obs.status), `invalid observation status for ${obs.id}: ${obs.status}`, errors);
    if (obs.status === 'carried_forward') {
      assert(obs.carriedFrom && typeof obs.carriedFrom.workKey === 'string' && HEX64.test(obs.carriedFrom.sourceDigest || ''),
        `carried_forward observation ${obs.id} requires valid carriedFrom provenance`, errors);
    }
    assert(Array.isArray(obs.assertions) && obs.assertions.length > 0, `observation ${obs.id} needs assertions`, errors);
    assert(Array.isArray(obs.evidence) && obs.evidence.length > 0, `observation ${obs.id} needs evidence`, errors);
  }
}

function validateStageOutput(data, errors) {
  for (const k of ['workKey', 'stage', 'outcome', 'summary']) {
    assert(typeof data[k] === 'string' && data[k].length > 0, `missing required field: ${k}`, errors);
  }
  assert(['architecture', 'development', 'review', 'deployment', 'validation', 'report'].includes(data.stage), `invalid stage: ${data.stage}`, errors);
  assert(['passed', 'failed', 'blocked'].includes(data.outcome), `invalid outcome: ${data.outcome}`, errors);

  if (data.outcome === 'blocked') {
    assert(data.blocker && data.blocker.summary && data.blocker.nextAction, 'outcome=blocked requires blocker.summary and blocker.nextAction', errors);
  }
  if (data.outcome === 'failed') {
    assert(['product', 'environment', 'tooling', 'contract'].includes(data.failureKind), 'outcome=failed requires valid failureKind', errors);
  }
  if (data.outcome === 'passed') {
    assert(data[data.stage] && typeof data[data.stage] === 'object', `outcome=passed requires stage payload object: ${data.stage}`, errors);
    if (data.stage === 'architecture' && data.architecture) {
      assert(HEX64.test(data.architecture.designDocSha256 || ''), 'architecture.designDocSha256 must be 64-char hex', errors);
    }
    if (data.stage === 'review' && data.review) {
      const blocking = (data.review.findings || []).filter((f) => ['critical', 'major'].includes(f.severity));
      assert(blocking.length === 0, 'review outcome=passed cannot contain critical or major findings', errors);
      for (const sha of Object.values(data.review.reviewedCommits || {})) {
        assert(HEX40.test(sha), `invalid commit SHA in reviewedCommits: ${sha}`, errors);
      }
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
  const [type, filePath] = process.argv.slice(2);
  if (!type || !filePath || !VALIDATORS[type]) {
    console.error(`Usage: node scripts/validate-contracts.mjs <${Object.keys(VALIDATORS).join('|')}> <json-file>`);
    process.exit(1);
  }
  const raw = fs.readFileSync(path.resolve(filePath), 'utf8');
  const data = JSON.parse(raw);
  const errors = [];
  VALIDATORS[type](data, errors);
  if (errors.length > 0) {
    console.error(`CONTRACT VALIDATION FAILED (${type} @ ${filePath}):`);
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  console.log(`OK: ${type} contract verified (${filePath})`);
}

main();
