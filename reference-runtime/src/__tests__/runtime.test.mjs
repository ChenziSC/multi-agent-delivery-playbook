import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  assertValidation,
  DeliveryRuntime,
  digest,
  ErrorDebouncer,
  readEvidence,
  sourcesDigest,
  TaskQueue,
} from '../index.mjs';

async function saveArtifact(root, relPath, value) {
  const full = join(root, relPath);
  await mkdir(dirname(full), { recursive: true });
  const bytes = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  await writeFile(full, bytes, 'utf8');
  return { path: relPath, sha256: digest(bytes) };
}

test('readEvidence enforces SHA-256 integrity and blocks path traversal and symlink escapes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ref-rt-ev-'));
  const outside = await mkdtemp(join(tmpdir(), 'ref-rt-out-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  const okRef = await saveArtifact(root, 'evidence/log.txt', 'valid-log');
  assert.equal((await readEvidence(root, okRef)).toString('utf8'), 'valid-log');

  await writeFile(join(root, 'evidence/log.txt'), 'tampered', 'utf8');
  await assert.rejects(readEvidence(root, okRef), /evidence_hash_mismatch/);

  await writeFile(join(outside, 'secret.txt'), 'secret', 'utf8');
  await symlink(join(outside, 'secret.txt'), join(root, 'evidence/escape.txt'));
  await assert.rejects(
    readEvidence(root, { path: 'evidence/escape.txt', sha256: digest('secret') }),
    /evidence_outside_task/,
  );
});

test('DeliveryRuntime runs commit mode, reconciles unknown writes, and unlocks dispatch_unknown on explicit resume', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ref-rt-commit-'));
  const taskRoot = join(root, 'task-commit');
  const dbPath = join(root, 'state.sqlite');
  t.after(() => rm(root, { recursive: true, force: true }));

  const baseSources = [{ repository: 'acme/app', revision: '0'.repeat(40) }];
  const devSources = [{ repository: 'acme/app', revision: '1'.repeat(40) }];
  const cases = [{ id: 'C01', layer: 'unit', requirements: ['R1'], steps: [{ id: 'C01-S1', action: 'run', expected: 'pass' }] }];

  let dispatchAttempts = 0;
  let forceDispatchUnknown = true;
  let reportWrites = 0;

  const gateway = {
    async dispatch(req) {
      dispatchAttempts += 1;
      const input = JSON.parse(await readFile(join(taskRoot, req.meta.inputPath), 'utf8'));
      const { task, workKey, output } = input;
      if (task.stage === 'development' && forceDispatchUnknown) {
        return { triggerId: `unk-${dispatchAttempts}`, target: { sessionId: req.target.sessionId } };
      }
      let payload;
      if (task.stage === 'architecture') {
        const plan = await saveArtifact(taskRoot, 'evidence/plan.md', '# Design');
        const casesRef = await saveArtifact(taskRoot, 'evidence/cases.json', cases);
        payload = { workKey, stage: 'architecture', outcome: 'passed', plan, cases: casesRef };
      } else if (task.stage === 'approval') {
        payload = { workKey, stage: 'approval', outcome: 'passed' };
      } else if (task.stage === 'development') {
        const ev = await saveArtifact(taskRoot, 'evidence/dev.txt', 'tests passed');
        payload = { workKey, stage: 'development', outcome: 'passed', sources: devSources, evidence: [ev] };
      } else if (task.stage === 'review') {
        const ev = await saveArtifact(taskRoot, 'evidence/rev.txt', 'lgtm');
        payload = { workKey, stage: 'review', outcome: 'passed', sourceDigest: sourcesDigest(devSources), evidence: [ev] };
      } else if (task.stage === 'report') {
        const rep = await saveArtifact(taskRoot, 'evidence/report.json', { summary: 'done' });
        payload = { workKey, stage: 'report', outcome: 'passed', report: rep };
      }
      await saveArtifact(taskRoot, output, payload);
      return { triggerId: `tr-${dispatchAttempts}`, target: { sessionId: req.target.sessionId } };
    },
    async result(_sessionId, triggerId) {
      if (triggerId.startsWith('unk-')) {
        return { state: 'failed', terminalErrorCode: 'dispatch_unknown' };
      }
      return { state: 'completed' };
    },
    async interrupt() {},
  };

  let sentReportMessageId = null;
  const adapter = {
    platformId: 'acme',
    async verifySources() { return true; },
    async checkInputs() { return true; },
    async sealInputs() { return true; },
    async prepare(task, { key, input }) {
      const actor = `bot_${task.stage}`;
      return {
        actor,
        request: {
          target: { botId: actor, sessionId: `sess_${actor}` },
          options: { idempotencyKey: key },
          meta: { inputPath: input.path },
        },
      };
    },
    async readDecision(_task, _work, expected) {
      return { ...expected, state: 'answered', receiptId: 'rcpt-1', answer: 'approve' };
    },
    async deliverReport(_task, { expected, operation }) {
      return operation('report:send', { destination: expected.destination }, {
        execute: async () => {
          reportWrites += 1;
          sentReportMessageId = 'msg-report-1';
          // Simulate dropped HTTP reply after write actually succeeded!
          throw new Error('ECONNRESET reply lost');
        },
        reconcile: async () => ({ ...expected, status: 'delivered', messageId: sentReportMessageId }),
      });
    },
  };

  let runtime = new DeliveryRuntime({ database: dbPath, gateway, adapter });
  await runtime.create({
    id: 'task-commit',
    platformId: 'acme',
    mode: 'commit',
    root: join(root, 'task-commit'),
    decisionActor: 'owner_alice',
    destination: 'chat-1',
    sources: baseSources,
    requirements: [{ id: 'R1', coverage: [{ layer: 'unit' }] }],
    targets: [],
  });

  // Tick through architecture -> approval -> development (hits dispatch_unknown hold)
  await runtime.tick('task-commit');
  await runtime.tick('task-commit');
  const held = await runtime.tick('task-commit');
  assert.equal(held.status, 'paused');
  assert.equal(held.issue, 'dispatch_unknown');

  // Reopen SQLite DB to verify crash-restart durability, then explicitly resume
  runtime.close();
  runtime = new DeliveryRuntime({ database: dbPath, gateway, adapter });
  forceDispatchUnknown = false;
  await runtime.control('task-commit', 'resume');
  assert.equal(runtime.task('task-commit').status, 'active');

  // Advance development -> review -> report (first attempt loses reply, second reconciles without double-write!)
  await runtime.tick('task-commit');
  await runtime.tick('task-commit');
  await assert.rejects(runtime.tick('task-commit'), /ECONNRESET/);
  const completed = await runtime.tick('task-commit');
  assert.equal(completed.status, 'completed');
  assert.equal(reportWrites, 1);
  runtime.close();
});

test('DeliveryRuntime supports full-mode scoped re-validation with carried_forward and resets baseline on revise()', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ref-rt-reval-'));
  const taskRoot = join(root, 't-full');
  t.after(() => rm(root, { recursive: true, force: true }));

  const baseSources = [{ repository: 'acme/web', revision: '0'.repeat(40) }];
  const v1Sources = [{ repository: 'acme/web', revision: '1'.repeat(40) }];
  const v2Sources = [{ repository: 'acme/web', revision: '2'.repeat(40) }];
  const cases = [
    { id: 'C01', layer: 'browser', requirements: ['R1'], targets: ['web'], steps: [{ id: 'C01-S1', action: 'a', expected: 'b' }] },
    { id: 'C02', layer: 'browser', requirements: ['R2'], targets: ['web'], steps: [{ id: 'C02-S1', action: 'c', expected: 'd' }] },
  ];

  let devRound = 0, valRound = 0, depRound = 0;
  const depRecords = new Map();

  const gateway = {
    async dispatch(req) {
      const input = JSON.parse(await readFile(join(taskRoot, req.meta.inputPath), 'utf8'));
      const { task, workKey, output, revalidation } = input;
      let payload;
      if (task.stage === 'architecture') {
        const plan = await saveArtifact(taskRoot, 'evidence/plan.md', '# plan');
        const casesRef = await saveArtifact(taskRoot, 'evidence/cases.json', cases);
        payload = { workKey, stage: 'architecture', outcome: 'passed', plan, cases: casesRef };
      } else if (task.stage === 'approval') {
        payload = { workKey, stage: 'approval', outcome: 'passed' };
      } else if (task.stage === 'development') {
        devRound += 1;
        const ev = await saveArtifact(taskRoot, `evidence/dev-${devRound}.txt`, 'ok');
        payload = { workKey, stage: 'development', outcome: 'passed', sources: devRound === 1 ? v1Sources : v2Sources, evidence: [ev] };
      } else if (task.stage === 'review') {
        const ev = await saveArtifact(taskRoot, `evidence/rev-${devRound}.txt`, 'ok');
        payload = {
          workKey,
          stage: 'review',
          outcome: 'passed',
          sourceDigest: sourcesDigest(task.facts.development.sources),
          evidence: [ev],
          ...(devRound === 2 ? { revalidationImpact: { mode: 'scoped', affectedCaseIds: ['C02'], reason: 'only C02 fixed' } } : {}),
        };
      } else if (task.stage === 'deployment') {
        depRound += 1;
        const runId = `run-${depRound}`;
        const ev = await saveArtifact(taskRoot, `evidence/dep-${depRound}.json`, { runId });
        depRecords.set(runId, {
          id: 'web',
          runId,
          status: 'succeeded',
          environment: 'preview-1',
          sourceDigest: sourcesDigest(task.facts.development.sources),
          evidence: [ev],
        });
        payload = { workKey, stage: 'deployment', outcome: 'passed', deployments: [{ id: 'web', runId }] };
      } else if (task.stage === 'validation') {
        valRound += 1;
        if (valRound === 1) {
          const ev1 = await saveArtifact(taskRoot, 'evidence/v1-c01.png', 'c01-ok');
          const ev2 = await saveArtifact(taskRoot, 'evidence/v1-c02.png', 'c02-fail');
          const dig = sourcesDigest(v1Sources);
          payload = {
            workKey,
            stage: 'validation',
            outcome: 'failed',
            failureKind: 'product',
            evidence: [ev1, ev2],
            results: [
              { id: 'C01', status: 'passed', sourceDigest: dig, casePlanDigest: task.facts.architecture.casePlanDigest, deploymentRuns: { web: 'run-1' }, evidence: [ev1], assertions: [{ id: 'C01-S1', status: 'passed', evidence: [ev1] }] },
              { id: 'C02', status: 'failed', sourceDigest: dig, casePlanDigest: task.facts.architecture.casePlanDigest, deploymentRuns: { web: 'run-1' }, evidence: [ev2], assertions: [{ id: 'C02-S1', status: 'failed', evidence: [ev2] }] },
            ],
          };
        } else {
          assert.equal(revalidation?.mode, 'scoped');
          assert.deepEqual(revalidation.requiredCaseIds, ['C02']);
          assert.deepEqual(revalidation.carriedForwardCaseIds, ['C01']);
          const baseline = JSON.parse(await readFile(join(taskRoot, task.facts.previousValidation.baseline.path), 'utf8'));
          const prior = baseline.passedByCaseId.C01;
          const ev2 = await saveArtifact(taskRoot, 'evidence/v2-c02.png', 'c02-ok');
          const dig = sourcesDigest(v2Sources);
          payload = {
            workKey,
            stage: 'validation',
            outcome: 'passed',
            results: [
              {
                id: 'C01',
                status: 'carried_forward',
                sourceDigest: prior.sourceDigest,
                casePlanDigest: task.facts.architecture.casePlanDigest,
                deploymentRuns: prior.deploymentRuns,
                carriedFrom: { workKey: prior.workKey, sourceDigest: prior.sourceDigest, deploymentRuns: prior.deploymentRuns },
                evidence: prior.evidence,
                assertions: prior.assertions,
              },
              { id: 'C02', status: 'passed', sourceDigest: dig, casePlanDigest: task.facts.architecture.casePlanDigest, deploymentRuns: { web: 'run-2' }, evidence: [ev2], assertions: [{ id: 'C02-S1', status: 'passed', evidence: [ev2] }] },
            ],
          };
        }
      } else if (task.stage === 'report') {
        const rep = await saveArtifact(taskRoot, 'evidence/report.json', { ok: true });
        payload = { workKey, stage: 'report', outcome: 'passed', report: rep };
      }
      await saveArtifact(taskRoot, output, payload);
      return { triggerId: `tr-${workKey}`, target: { sessionId: req.target.sessionId } };
    },
    async result() { return { state: 'completed' }; },
    async interrupt() {},
  };

  const adapter = {
    platformId: 'acme',
    async verifySources() { return true; },
    async checkInputs() { return true; },
    async sealInputs() { return true; },
    async prepare(task, { key, input }) {
      const actor = `bot_${task.stage}`;
      return {
        actor,
        request: {
          target: { botId: actor, sessionId: `sess_${actor}` },
          options: { idempotencyKey: key },
          meta: { inputPath: input.path },
        },
      };
    },
    async readDecision(_task, _work, expected) {
      return { ...expected, state: 'answered', receiptId: 'rcpt-2', answer: 'approve' };
    },
    async readDeployments(_task, proposals) {
      return proposals.map(p => depRecords.get(p.runId));
    },
    async planRevalidation(task, baseline) {
      const impact = task.facts.review?.revalidationImpact;
      if (impact?.mode === 'scoped') {
        const reqSet = [...new Set([...(baseline.failedCaseIds ?? []), ...impact.affectedCaseIds])];
        const carried = Object.keys(baseline.passedByCaseId).filter(id => !reqSet.includes(id));
        return { mode: 'scoped', requiredCaseIds: reqSet, carriedForwardCaseIds: carried, reason: impact.reason };
      }
      return { mode: 'full', requiredCaseIds: ['C01', 'C02'], carriedForwardCaseIds: [], reason: 'fallback' };
    },
    async deliverReport(_task, { expected }) {
      return { ...expected, status: 'delivered', messageId: 'msg-2' };
    },
  };

  const runtime = new DeliveryRuntime({ database: ':memory:', gateway, adapter });
  await runtime.create({
    id: 't-full',
    platformId: 'acme',
    mode: 'full',
    root: taskRoot,
    decisionActor: 'owner_alice',
    destination: 'chat-2',
    sources: baseSources,
    requirements: [
      { id: 'R1', coverage: [{ layer: 'browser', target: 'web' }] },
      { id: 'R2', coverage: [{ layer: 'browser', target: 'web' }] },
    ],
    targets: [{ id: 'web', environment: 'preview-1' }],
  });

  for (let i = 0; i < 15 && runtime.task('t-full').status === 'active'; i += 1) {
    await runtime.tick('t-full');
  }
  assert.equal(runtime.task('t-full').status, 'completed');
  assert.equal(valRound, 2);

  // Verify carrying forward a required case is rejected
  const ev = { path: 'e.png', sha256: digest('x') };
  assert.throws(
    () =>
      assertValidation(
        {
          sources: v2Sources,
          cases,
          casePlanDigest: digest('cp'),
          deployments: [{ id: 'web', runId: 'run-2', status: 'succeeded', environment: 'preview-1', sourceDigest: sourcesDigest(v2Sources), evidence: [ev] }],
          revalidation: { mode: 'scoped', requiredCaseIds: ['C01', 'C02'], carriedForwardCaseIds: [] },
          previousValidation: { casePlanDigest: digest('cp'), passedByCaseId: {} },
        },
        [
          { id: 'C01', status: 'carried_forward', sourceDigest: sourcesDigest(v1Sources), casePlanDigest: digest('cp'), evidence: [ev] },
          { id: 'C02', status: 'passed', sourceDigest: sourcesDigest(v2Sources), casePlanDigest: digest('cp'), deploymentRuns: { web: 'run-2' }, evidence: [ev], assertions: [{ id: 'C02-S1', status: 'passed', evidence: [ev] }] },
        ],
      ),
    /case_not_passed:C01/,
  );

  runtime.close();
});

test('TaskQueue serializes per-task work concurrently across tasks and ErrorDebouncer suppresses 1-tick transient blips', async () => {
  const queue = new TaskQueue();
  const order = [];
  const p1 = queue.run('task-a', async () => {
    await new Promise(r => setTimeout(r, 40));
    order.push('a1');
    throw new Error('transient');
  });
  const p2 = queue.run('task-a', async () => {
    order.push('a2');
  });
  const p3 = queue.run('task-b', async () => {
    order.push('b1');
  });
  await assert.rejects(p1, /transient/);
  await Promise.all([p2, p3]);
  assert.deepEqual(order, ['b1', 'a1', 'a2']);

  const debouncer = new ErrorDebouncer({ threshold: 2 });
  debouncer.record('t1', new Error('socket hang up'));
  assert.equal(debouncer.visibleError('t1'), null);
  debouncer.clear('t1');
  debouncer.record('t1', new Error('ETIMEDOUT'));
  assert.equal(debouncer.visibleError('t1'), null);
  debouncer.record('t1', new Error('ETIMEDOUT'));
  assert.ok(debouncer.visibleError('t1'));
  debouncer.record('t2', new Error('document_tampered'));
  assert.ok(debouncer.visibleError('t2'));
});
