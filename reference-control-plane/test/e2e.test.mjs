import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { decisionFor, digest, sourcesDigest } from '../../reference-runtime/src/index.mjs';
import { validateAdmission } from '../src/admission.mjs';
import { computeRevalidationPlan } from '../src/revalidation.mjs';
import { normalizeMessageContent, routeLeaderEvent, runTerminalSessionCleanup } from '../src/leader-router.mjs';
import { createMockGatewayServer } from '../src/mock-gateway.mjs';
import { HttpGatewayClient } from '../src/gateway-client.mjs';
import { createReferenceAdapter } from '../src/adapter.mjs';
import { createControlPlaneServer } from '../src/server.mjs';

async function saveArtifact(root, relPath, value) {
  const full = join(root, relPath);
  await mkdir(dirname(full), { recursive: true });
  const bytes = typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n';
  await writeFile(full, bytes, 'utf8');
  return { path: relPath, sha256: digest(bytes) };
}

test('5-fold Admission Controller enforces chat, env, realpath workspace, 6-bot isolation, and target whitelist', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cp-admit-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const validSpec = {
    id: 'task-alpha',
    platformId: 'acme',
    mode: 'full',
    root: join(root, 'task-alpha'),
    decisionActor: 'ou_alice',
    destination: 'oc_chat_1',
    sources: [{ repository: 'acme/web', revision: '1'.repeat(40) }],
    requirements: [{ id: 'REQ-01', coverage: [{ layer: 'ui_e2e', target: 'web' }] }],
    targets: [{ id: 'web', environment: 'preview-task-alpha' }],
    workspaces: [{ repository: 'acme/web', path: join(root, 'task-alpha/workspace/web'), branch: 'feat/task-alpha' }],
    roles: {
      leader: { botId: 'b_leader', model: 'm1' },
      architect: { botId: 'b_arch', model: 'm1' },
      developer: { botId: 'b_dev', model: 'm1' },
      reviewer: { botId: 'b_rev', model: 'm1' },
    },
  };

  const config = { envPattern: '^preview-[a-z0-9-]+$', allowedTargets: ['web', 'api'] };
  assert.deepEqual(await validateAdmission(validSpec, [], config), { ok: true });

  // 1. Chat exclusivity
  await assert.rejects(
    validateAdmission({ ...validSpec, id: 'task-beta', targets: [{ id: 'web', environment: 'preview-task-beta' }] }, [{ id: 'task-alpha', status: 'active', spec: validSpec }], config),
    /chat_already_occupied/,
  );

  // 2. Environment not task-scoped
  await assert.rejects(
    validateAdmission({ ...validSpec, targets: [{ id: 'web', environment: 'preview-shared' }] }, [], config),
    /environment_not_task_scoped/,
  );

  // 3. Workspace escape
  await assert.rejects(
    validateAdmission({ ...validSpec, workspaces: [{ repository: 'acme/web', path: join(root, 'other-dir'), branch: 'feat/x' }] }, [], config),
    /workspace_escape/,
  );

  // 4. Duplicate botId
  await assert.rejects(
    validateAdmission({
      ...validSpec,
      roles: { ...validSpec.roles, reviewer: { botId: 'b_dev', model: 'm1' } },
    }, [], config),
    /duplicate_role_bot_id/,
  );

  // 5. Target whitelist
  await assert.rejects(
    validateAdmission({ ...validSpec, targets: [{ id: 'forbidden-svc', environment: 'preview-task-alpha' }] }, [], config),
    /target_not_whitelisted/,
  );
});

test('computeRevalidationPlan enforces Fail-Closed union and high-risk shared path circuit breaker', () => {
  const cases = [
    { id: 'CASE-01', scopePaths: ['acme/web:src/orders/'] },
    { id: 'CASE-02', scopePaths: ['acme/api:internal/orders/'] },
  ];
  const casePlanDigest = digest('plan-v1');
  const baseline = {
    casePlanDigest,
    failedCaseIds: ['CASE-02'],
    passedByCaseId: {
      'CASE-01': { workKey: 'w1', sourceDigest: 'a'.repeat(64) },
    },
  };

  // Happy scoped plan
  const scoped = computeRevalidationPlan({
    cases,
    baseline,
    casePlanDigest,
    changedFiles: ['acme/api:internal/orders/filter.go'],
    reviewImpact: { mode: 'scoped', affectedCaseIds: ['CASE-02'], reason: 'only filter handler changed' },
  });
  assert.equal(scoped.mode, 'scoped');
  assert.deepEqual(scoped.requiredCaseIds, ['CASE-02']);
  assert.deepEqual(scoped.carriedForwardCaseIds, ['CASE-01']);

  // High-risk shared path triggers full fallback
  const highRisk = computeRevalidationPlan({
    cases,
    baseline,
    casePlanDigest,
    changedFiles: ['acme/api:internal/auth/middleware.go'],
    reviewImpact: { mode: 'scoped', affectedCaseIds: ['CASE-02'], reason: 'small auth tweak' },
  });
  assert.equal(highRisk.mode, 'full');
  assert.match(highRisk.reason, /high_risk_shared_path_touched/);

  // Unavailable git diff triggers full fallback
  const noDiff = computeRevalidationPlan({
    cases,
    baseline,
    casePlanDigest,
    changedFiles: null,
    reviewImpact: { mode: 'scoped', affectedCaseIds: ['CASE-02'], reason: 'trust me' },
  });
  assert.equal(noDiff.mode, 'full');
  assert.equal(noDiff.reason, 'git_diff_unavailable');
});

test('@Leader router normalizes IM payloads, routes 4 modes, and closes non-Leader sessions before Leader', async () => {
  const normalized = normalizeMessageContent({
    text: '@Leader 请确认方案第 2 点',
    card: { title: '方案审批卡', markdown: '详情见文档' },
    quotedText: '上一条引用',
    attachments: [{ type: 'image', localPath: '/tmp/a.png' }],
  });
  assert.match(normalized, /方案审批卡/);
  assert.match(normalized, /\[Quoted\] 上一条引用/);
  assert.match(normalized, /\[Attachments\] image:\/tmp\/a\.png/);

  const task = {
    id: 't1',
    stage: 'approval',
    spec: {
      decisionActor: 'ou_alice',
      sessions: { leader: 's_leader', architect: 's_arch', developer: 's_dev' },
    },
  };

  assert.equal(
    routeLeaderEvent({ task, leaderBotId: 'bot_leader', event: { senderId: 'ou_bob', mentions: ['bot_leader'], text: '@Leader 暂停' } }).action,
    'ignore',
  );
  assert.equal(
    routeLeaderEvent({ task, leaderBotId: 'bot_leader', event: { senderId: 'ou_alice', mentions: ['bot_leader'], text: '@Leader 暂停' } }).action,
    'pause',
  );
  assert.deepEqual(
    routeLeaderEvent({ task, leaderBotId: 'bot_leader', event: { senderId: 'ou_alice', mentions: ['bot_leader'], text: '@Leader 继续: 先跑单测' } }),
    { action: 'resume', hint: '先跑单测' },
  );
  assert.equal(
    routeLeaderEvent({ task, leaderBotId: 'bot_leader', event: { senderId: 'ou_alice', mentions: ['bot_leader'], text: '@Leader 为什么选 SQLite？' } }).action,
    'proxy_architect_qa',
  );
  assert.equal(
    routeLeaderEvent({ task, leaderBotId: 'bot_leader', event: { senderId: 'ou_alice', mentions: ['bot_leader'], text: '@Leader 确认执行: 改成 Redis' } }).action,
    'revise',
  );

  const closedOrder = [];
  const res = await runTerminalSessionCleanup({
    task,
    captureId: 'cap_t1',
    delayMs: 10,
    gateway: {
      async closeCapture() {},
      async closeSession(sid) {
        closedOrder.push(sid);
      },
    },
  });
  await res.closePromise;
  assert.equal(closedOrder[closedOrder.length - 1], 's_leader');
  assert.deepEqual(closedOrder.slice(0, 2).sort(), ['s_arch', 's_dev']);
});

test('End-to-end HTTP Control Plane runs walkthrough task-spec + case-plan with scoped re-validation and capture cleanup', async t => {
  const workDir = await mkdtemp(join(tmpdir(), 'cp-e2e-'));
  const taskRoot = join(workDir, 'task-20260601-order-filter');
  const dbPath = join(workDir, 'state.sqlite');
  t.after(() => rm(workDir, { recursive: true, force: true }));

  // Load the REAL walkthrough examples directly — proving zero contract drift between examples/ and runtime!
  const repoRoot = resolve(import.meta.dirname, '../..');
  const exampleSpec = JSON.parse(await readFile(join(repoRoot, 'examples/sample-task-walkthrough/task-spec.json'), 'utf8'));
  const exampleCases = JSON.parse(await readFile(join(repoRoot, 'examples/sample-task-walkthrough/case-plan.json'), 'utf8'));

  const spec = {
    ...exampleSpec,
    root: taskRoot,
    workspaces: exampleSpec.workspaces.map(w => ({
      ...w,
      path: join(taskRoot, 'workspace', w.repository.split('/').pop()),
    })),
  };

  const v1Sources = [
    { repository: 'acme/web-portal', revision: 'a'.repeat(40) },
    { repository: 'acme/order-api', revision: 'b'.repeat(40) },
  ];
  const v2Sources = [
    { repository: 'acme/web-portal', revision: 'a'.repeat(40) },
    { repository: 'acme/order-api', revision: 'c'.repeat(40) },
  ];

  let devRound = 0;
  let valRound = 0;

  let gwBaseUrl = '';
  const mockGw = createMockGatewayServer({
    async onDispatch(req) {
      const input = JSON.parse(await readFile(join(taskRoot, req.meta.inputPath), 'utf8'));
      const { task, workKey, output, revalidation } = input;
      let payload;

      if (task.stage === 'architecture') {
        const plan = await saveArtifact(taskRoot, 'evidence/design.md', '# Order Filter Design');
        const casesRef = await saveArtifact(taskRoot, 'evidence/cases.json', exampleCases);
        payload = { workKey, stage: 'architecture', outcome: 'passed', plan, cases: casesRef };
      } else if (task.stage === 'approval') {
        const expected = decisionFor(task);
        await fetch(`${gwBaseUrl}/mock/cards/${encodeURIComponent(expected.requestId)}/decide`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...expected, answer: 'approve' }),
        });
        payload = { workKey, stage: 'approval', outcome: 'passed' };
      } else if (task.stage === 'development') {
        devRound += 1;
        const ev = await saveArtifact(taskRoot, `evidence/dev-${devRound}.txt`, 'ok');
        payload = { workKey, stage: 'development', outcome: 'passed', sources: devRound === 1 ? v1Sources : v2Sources, evidence: [ev] };
      } else if (task.stage === 'review') {
        const ev = await saveArtifact(taskRoot, `evidence/review-${devRound}.md`, 'reviewed');
        payload = {
          workKey,
          stage: 'review',
          outcome: 'passed',
          sourceDigest: sourcesDigest(task.facts.development.sources),
          evidence: [ev],
          ...(devRound === 2
            ? { revalidationImpact: { mode: 'scoped', affectedCaseIds: ['CASE-02'], reason: 'only order-api handler fixed' } }
            : {}),
        };
      } else if (task.stage === 'deployment') {
        payload = {
          workKey,
          stage: 'deployment',
          outcome: 'passed',
          deployments: [
            { id: 'web-portal', runId: `run-web-${devRound}` },
            { id: 'order-api', runId: `run-api-${devRound}` },
          ],
        };
      } else if (task.stage === 'validation') {
        valRound += 1;
        if (valRound === 1) {
          const ev1 = await saveArtifact(taskRoot, 'evidence/v1-c1.png', 'c1-ok');
          const ev2 = await saveArtifact(taskRoot, 'evidence/v1-c2.json', 'c2-fail');
          const dig = sourcesDigest(v1Sources);
          payload = {
            workKey,
            stage: 'validation',
            outcome: 'failed',
            failureKind: 'product',
            evidence: [ev1, ev2],
            results: [
              {
                id: 'CASE-01',
                status: 'passed',
                sourceDigest: dig,
                casePlanDigest: task.facts.architecture.casePlanDigest,
                deploymentRuns: { 'web-portal': 'run-web-1', 'order-api': 'run-api-1' },
                evidence: [ev1],
                assertions: [
                  { id: 'S1', status: 'passed', evidence: [ev1] },
                  { id: 'S2', status: 'passed', evidence: [ev1] },
                ],
              },
              {
                id: 'CASE-02',
                status: 'failed',
                sourceDigest: dig,
                casePlanDigest: task.facts.architecture.casePlanDigest,
                deploymentRuns: { 'order-api': 'run-api-1' },
                evidence: [ev2],
                assertions: [{ id: 'S1', status: 'failed', evidence: [ev2] }],
              },
            ],
          };
        } else {
          assert.equal(revalidation?.mode, 'scoped');
          assert.deepEqual(revalidation.requiredCaseIds, ['CASE-02']);
          assert.deepEqual(revalidation.carriedForwardCaseIds, ['CASE-01']);
          const baseline = JSON.parse(await readFile(join(taskRoot, task.facts.previousValidation.baseline.path), 'utf8'));
          const prior = baseline.passedByCaseId['CASE-01'];
          const ev2 = await saveArtifact(taskRoot, 'evidence/v2-c2.json', 'c2-ok');
          const dig = sourcesDigest(v2Sources);
          payload = {
            workKey,
            stage: 'validation',
            outcome: 'passed',
            results: [
              {
                id: 'CASE-01',
                status: 'carried_forward',
                sourceDigest: prior.sourceDigest,
                casePlanDigest: task.facts.architecture.casePlanDigest,
                deploymentRuns: prior.deploymentRuns,
                carriedFrom: { workKey: prior.workKey, sourceDigest: prior.sourceDigest, deploymentRuns: prior.deploymentRuns },
                evidence: prior.evidence,
                assertions: prior.assertions,
              },
              {
                id: 'CASE-02',
                status: 'passed',
                sourceDigest: dig,
                casePlanDigest: task.facts.architecture.casePlanDigest,
                deploymentRuns: { 'order-api': 'run-api-2' },
                evidence: [ev2],
                assertions: [{ id: 'S1', status: 'passed', evidence: [ev2] }],
              },
            ],
          };
        }
      } else if (task.stage === 'report') {
        const rep = await saveArtifact(taskRoot, 'evidence/report.md', '# Delivery Complete');
        payload = { workKey, stage: 'report', outcome: 'passed', report: rep };
      }

      await saveArtifact(taskRoot, output, payload);
      return { state: 'completed' };
    },
  });

  const gwAddr = await mockGw.listen(0);
  gwBaseUrl = gwAddr.baseUrl;

  const gateway = new HttpGatewayClient({ baseUrl: gwAddr.baseUrl });
  const adapter = createReferenceAdapter({
    platformId: spec.platformId,
    gateway,
    allowMockVerifiers: true,
    changedFilesResolver: async () => ['acme/order-api:internal/handler/status_validator.go'],
  });
  const cp = createControlPlaneServer({
    database: dbPath,
    gateway,
    adapter,
    continuationCloseDelayMs: 10,
  });
  const cpAddr = await cp.listen(0);

  t.after(async () => {
    await cp.close();
    await mockGw.close();
  });

  // Create task via HTTP
  const createdRes = await fetch(`${cpAddr.baseUrl}/api/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(spec),
  });
  assert.equal(createdRes.status, 201);
  let current = await createdRes.json();

  // Drive ticks via HTTP until terminal
  for (let i = 0; i < 20 && current.status === 'active'; i += 1) {
    current = await fetch(`${cpAddr.baseUrl}/api/tasks/${current.id}/tick`, { method: 'POST' }).then(r => r.json());
  }

  assert.equal(current.status, 'completed');
  assert.equal(devRound, 2);
  assert.equal(valRound, 2);

  // Verify terminal capture was automatically unbound (pitfall #3)
  const gwState = await fetch(`${gwAddr.baseUrl}/mock/state`).then(r => r.json());
  assert.equal(gwState.captures[0].closed, true);
  assert.ok(gwState.messages.length >= 2);
});
