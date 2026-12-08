import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decisionFor, digest, sourcesDigest } from '../../reference-runtime/src/index.mjs';
import { createMockGatewayServer } from '../src/mock-gateway.mjs';
import { HttpGatewayClient } from '../src/gateway-client.mjs';
import { assertStructuredDeliveryReport, createReferenceAdapter } from '../src/adapter.mjs';
import { createControlPlaneServer, loadDeliveryConfig } from '../src/server.mjs';
import { REPO_ROOT, saveArtifact } from './helpers.mjs';

test('Approval waits silently across multiple ticks, card reject materializes feedback into active revision, and approval seals design against tampering', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cp-approval-'));
  const taskRoot = join(dir, 'task-slow-appr');
  const dbPath = join(dir, 'state.sqlite');
  t.after(() => rm(dir, { recursive: true, force: true }));

  let approvalDispatches = 0;
  const mockGw = createMockGatewayServer({
    async onDispatch(req) {
      if (req.meta?.kind === 'proxy_architect_qa') {
        return { state: 'completed', answer: '因为 SQLite WAL 单机零运维且原子事务强一致。' };
      }
      const input = JSON.parse(await readFile(join(taskRoot, req.meta.inputPath), 'utf8'));
      const { task, workKey, output } = input;
      if (task.stage === 'architecture') {
        const plan = await saveArtifact(taskRoot, 'evidence/design.md', `# Design rev ${task.revision}`);
        const cases = await saveArtifact(taskRoot, 'evidence/cases.json', [
          { id: 'CASE-01', title: 'unit', layer: 'unit', requirements: ['REQ-01'], steps: [{ id: 'S1', action: 'run', expected: 'ok' }] },
        ]);
        await saveArtifact(taskRoot, output, { workKey, stage: 'architecture', outcome: 'passed', plan, cases });
      } else if (task.stage === 'approval') {
        approvalDispatches += 1;
      }
      return { state: 'completed' };
    },
  });
  const gwAddr = await mockGw.listen(0);
  t.after(() => mockGw.close());

  const gateway = new HttpGatewayClient({ baseUrl: gwAddr.baseUrl });
  const cp = createControlPlaneServer({
    database: dbPath,
    gateway,
    adapter: createReferenceAdapter({ platformId: 'acme', gateway, allowMockVerifiers: true }),
  });
  const cpAddr = await cp.listen(0);
  t.after(() => cp.close());

  await fetch(`${cpAddr.baseUrl}/api/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      id: 'task-slow-appr',
      platformId: 'acme',
      mode: 'commit',
      root: taskRoot,
      decisionActor: 'ou_alice',
      destination: 'oc_slow',
      sources: [{ repository: 'acme/app', revision: '1'.repeat(40) }],
      requirements: [{ id: 'REQ-01', coverage: [{ layer: 'unit' }] }],
      targets: [],
    }),
  });

  await cp.tickAll();
  assert.equal(cp.runtime.task('task-slow-appr').stage, 'approval');

  for (let i = 0; i < 6; i += 1) {
    await cp.tickAll();
    const cur = cp.runtime.task('task-slow-appr');
    assert.equal(cur.status, 'active');
    assert.equal(cur.stage, 'approval');
  }
  assert.equal(approvalDispatches, 1);

  await fetch(`${gwAddr.baseUrl}/mock/captures/cap_task-slow-appr/inject`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ senderId: 'ou_alice', senderRole: 'human', mentions: ['bot_leader'], text: '@Leader 为什么选 SQLite？' }),
  });
  await cp.tickAll();
  assert.ok(mockGw.state.messages.some(m => m.content.includes('SQLite WAL 单机零运维')));

  const expectedRev1 = decisionFor(cp.runtime.task('task-slow-appr'));
  await fetch(`${gwAddr.baseUrl}/mock/cards/${encodeURIComponent(expectedRev1.requestId)}/decide`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...expectedRev1, answer: 'reject', comment: '请补充限流降级方案' }),
  });
  await cp.tickAll();
  const afterReject = cp.runtime.task('task-slow-appr');
  assert.equal(afterReject.revision, 2);
  assert.equal(afterReject.status, 'active');
  assert.equal(afterReject.stage, 'architecture');

  await cp.tickAll();
  await cp.tickAll();
  const expectedRev2 = decisionFor(cp.runtime.task('task-slow-appr'));
  await fetch(`${gwAddr.baseUrl}/mock/cards/${encodeURIComponent(expectedRev2.requestId)}/decide`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...expectedRev2, answer: 'approve' }),
  });
  await cp.tickAll();
  assert.equal(cp.runtime.task('task-slow-appr').stage, 'development');

  await writeFile(join(taskRoot, 'evidence/design.md'), '# Sneaky Tamper After Approval', 'utf8');
  await cp.tickAll();
  const tampered = cp.runtime.task('task-slow-appr');
  assert.equal(tampered.status, 'paused');
  assert.equal(tampered.issue, 'unconsumed_user_input');
});

test('Clarification blocker.batch broadcasts to IM, owner reply auto-resumes with scoped guidance, and active resume is idempotent', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cp-clarify-'));
  const taskRoot = join(dir, 'task-clarify');
  t.after(() => rm(dir, { recursive: true, force: true }));

  let archRound = 0;
  const seenPrompts = [];
  const mockGw = createMockGatewayServer({
    async onDispatch(req) {
      seenPrompts.push({ stage: req.meta.stage, prompt: req.prompt });
      const input = JSON.parse(await readFile(join(taskRoot, req.meta.inputPath), 'utf8'));
      const { task, workKey, output } = input;
      if (task.stage === 'architecture') {
        archRound += 1;
        if (archRound === 1) {
          await saveArtifact(taskRoot, output, {
            workKey,
            stage: 'architecture',
            outcome: 'blocked',
            blocker: {
              kind: 'clarification',
              summary: '存在 1 个关键契约分歧需确认',
              nextAction: '请回复 Q1 选项',
              batch: [{ id: 'Q1', question: '非法状态返回 400 还是空列表？', options: ['A: HTTP 400', 'B: 空列表'], recommendation: 'A' }],
            },
          });
        } else {
          const plan = await saveArtifact(taskRoot, 'evidence/design.md', '# Clarified Design');
          const cases = await saveArtifact(taskRoot, 'evidence/cases.json', [
            { id: 'CASE-01', title: 'unit', layer: 'unit', requirements: ['REQ-01'], steps: [{ id: 'S1', action: 'run', expected: 'ok' }] },
          ]);
          await saveArtifact(taskRoot, output, { workKey, stage: 'architecture', outcome: 'passed', plan, cases });
        }
      }
      return { state: 'completed' };
    },
  });
  const gwAddr = await mockGw.listen(0);
  t.after(() => mockGw.close());

  const gateway = new HttpGatewayClient({ baseUrl: gwAddr.baseUrl });
  const cp = createControlPlaneServer({
    database: ':memory:',
    gateway,
    adapter: createReferenceAdapter({ platformId: 'acme', gateway, allowMockVerifiers: true }),
  });
  const cpAddr = await cp.listen(0);
  t.after(() => cp.close());

  await fetch(`${cpAddr.baseUrl}/api/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      id: 'task-clarify',
      platformId: 'acme',
      mode: 'commit',
      root: taskRoot,
      decisionActor: 'ou_alice',
      destination: 'oc_clarify',
      sources: [{ repository: 'acme/app', revision: '1'.repeat(40) }],
      requirements: [{ id: 'REQ-01', coverage: [{ layer: 'unit' }] }],
      targets: [],
    }),
  });

  await cp.tickAll();
  const blocked = cp.runtime.task('task-clarify');
  assert.equal(blocked.status, 'paused');
  assert.equal(blocked.issue, 'blocked:clarification');
  assert.ok(mockGw.state.messages.some(m => m.content.includes('Q1') && m.content.includes('HTTP 400')));

  await fetch(`${gwAddr.baseUrl}/mock/captures/cap_task-clarify/inject`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ senderId: 'ou_alice', senderRole: 'human', mentions: ['bot_leader'], text: '@Leader Q1选A' }),
  });
  await cp.tickAll();
  assert.equal(cp.runtime.task('task-clarify').stage, 'approval');
  assert.match(seenPrompts[1].prompt, /Q1选A/);

  await fetch(`${gwAddr.baseUrl}/mock/captures/cap_task-clarify/inject`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ senderId: 'ou_alice', senderRole: 'human', mentions: ['bot_leader'], text: '@Leader 继续' }),
  });
  await cp.tickAll();
  assert.equal(cp.runtime.task('task-clarify').status, 'active');
  assert.ok(mockGw.state.messages.some(m => m.content.includes('无需重复恢复')));
});

test('Control plane tickAll avoids deadlock, persists captures across SQLite restart, enforces Bearer auth, and handles @Leader pause/resume/revise', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cp-restart-'));
  const taskRoot = join(dir, 'task-loop');
  const dbPath = join(dir, 'state.sqlite');
  t.after(() => rm(dir, { recursive: true, force: true }));

  const dispatchedPrompts = [];
  const mockGw = createMockGatewayServer({
    async onDispatch(req) {
      dispatchedPrompts.push(req);
      if (req.meta?.kind === 'proxy_architect_qa') return { state: 'completed' };
      const input = JSON.parse(await readFile(join(taskRoot, req.meta.inputPath), 'utf8'));
      const { task, workKey, output } = input;
      if (task.stage === 'architecture') {
        const plan = await saveArtifact(taskRoot, 'evidence/design.md', `# Design rev ${task.revision}`);
        const cases = await saveArtifact(taskRoot, 'evidence/cases.json', [
          { id: 'CASE-01', title: 'unit', layer: 'unit', requirements: ['REQ-01'], steps: [{ id: 'S1', action: 'run', expected: 'ok' }] },
        ]);
        await saveArtifact(taskRoot, output, { workKey, stage: 'architecture', outcome: 'passed', plan, cases });
      }
      return { state: 'completed' };
    },
  });
  const gwAddr = await mockGw.listen(0);
  t.after(() => mockGw.close());

  const gateway = new HttpGatewayClient({ baseUrl: gwAddr.baseUrl });
  const makeCp = () =>
    createControlPlaneServer({
      database: dbPath,
      gateway,
      adapter: createReferenceAdapter({ platformId: 'acme', gateway, allowMockVerifiers: true }),
      authToken: 'secret-token-123',
    });

  let cp = makeCp();
  const cpAddr = await cp.listen(0);

  assert.equal((await fetch(`${cpAddr.baseUrl}/healthz`)).status, 200);
  assert.equal((await fetch(`${cpAddr.baseUrl}/api/tasks`)).status, 401);

  const authHeaders = { 'content-type': 'application/json', authorization: 'Bearer secret-token-123' };
  const createRes = await fetch(`${cpAddr.baseUrl}/api/tasks`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      id: 'task-loop',
      platformId: 'acme',
      mode: 'commit',
      root: taskRoot,
      decisionActor: 'ou_alice',
      destination: 'oc_chat_loop',
      sources: [{ repository: 'acme/app', revision: '1'.repeat(40) }],
      requirements: [{ id: 'REQ-01', coverage: [{ layer: 'unit' }] }],
      targets: [],
    }),
  });
  assert.equal(createRes.status, 201);

  await Promise.race([
    cp.tickAll(),
    new Promise((_, rej) => setTimeout(() => rej(new Error('DEADLOCK_TIMEOUT_1S')), 1000)),
  ]);
  assert.equal(cp.runtime.task('task-loop').stage, 'approval');

  await cp.close();
  cp = makeCp();
  t.after(() => cp.close());

  await fetch(`${gwAddr.baseUrl}/mock/captures/cap_task-loop/inject`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ senderId: 'ou_alice', senderRole: 'human', mentions: ['bot_leader'], text: '@Leader 为什么选 SQLite？' }),
  });
  await cp.tickAll();
  assert.ok(dispatchedPrompts.some(p => p.meta?.kind === 'proxy_architect_qa'));

  await fetch(`${gwAddr.baseUrl}/mock/captures/cap_task-loop/inject`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ senderId: 'ou_alice', senderRole: 'human', mentions: ['bot_leader'], text: '@Leader 暂停' }),
  });
  await cp.tickAll();
  assert.equal(cp.runtime.task('task-loop').status, 'paused');

  await fetch(`${gwAddr.baseUrl}/mock/captures/cap_task-loop/inject`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ senderId: 'ou_alice', senderRole: 'human', mentions: ['bot_leader'], text: '@Leader 继续: 优先补单测' }),
  });
  await cp.tickAll();
  assert.equal(cp.runtime.task('task-loop').status, 'active');
  const guidance = JSON.parse(await readFile(join(taskRoot, 'stage-guidance.json'), 'utf8'));
  assert.equal(guidance.hint, '优先补单测');

  await fetch(`${gwAddr.baseUrl}/mock/captures/cap_task-loop/inject`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ senderId: 'ou_alice', senderRole: 'human', mentions: ['bot_leader'], text: '@Leader 确认执行: 增加缓存层' }),
  });
  await cp.tickAll();
  assert.equal(cp.runtime.task('task-loop').revision, 2);
  assert.equal(cp.runtime.task('task-loop').status, 'active');
});

test('Stage timeout watchdog auto-interrupts hung turns, resume extends maxTurns, and null-receipt cancel succeeds', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cp-timeout-'));
  const taskRoot = join(dir, 'task-stall');
  t.after(() => rm(dir, { recursive: true, force: true }));

  let hangFirst = true;
  let dispatchShouldFail = false;
  const mockGw = createMockGatewayServer({
    async onDispatch(req) {
      if (hangFirst) {
        hangFirst = false;
        return { state: 'running' };
      }
      const input = JSON.parse(await readFile(join(taskRoot, req.meta.inputPath), 'utf8'));
      const { task, workKey, output } = input;
      if (task.stage === 'architecture') {
        const plan = await saveArtifact(taskRoot, 'evidence/design.md', '# Design');
        const cases = await saveArtifact(taskRoot, 'evidence/cases.json', [
          { id: 'CASE-01', title: 'unit', layer: 'unit', requirements: ['REQ-01'], steps: [{ id: 'S1', action: 'run', expected: 'ok' }] },
        ]);
        await saveArtifact(taskRoot, output, { workKey, stage: 'architecture', outcome: 'passed', plan, cases });
      }
      return { state: 'completed' };
    },
  });
  const gwAddr = await mockGw.listen(0);
  t.after(() => mockGw.close());

  const rawGateway = new HttpGatewayClient({ baseUrl: gwAddr.baseUrl });
  const gateway = new Proxy(rawGateway, {
    get(target, prop) {
      if (prop === 'dispatch') {
        return req => {
          if (dispatchShouldFail) throw new Error('gateway_503_before_receipt');
          return target.dispatch(req);
        };
      }
      return typeof target[prop] === 'function' ? target[prop].bind(target) : target[prop];
    },
  });

  const cp = createControlPlaneServer({
    database: ':memory:',
    gateway,
    adapter: createReferenceAdapter({ platformId: 'acme', gateway, allowMockVerifiers: true }),
    stageTimeouts: { architecture: 30 },
  });
  t.after(() => cp.close());

  await cp.runtime.create({
    id: 'task-stall',
    platformId: 'acme',
    mode: 'commit',
    root: taskRoot,
    decisionActor: 'ou_alice',
    destination: 'oc_stall',
    maxTurns: 1,
    sources: [{ repository: 'acme/app', revision: '1'.repeat(40) }],
    requirements: [{ id: 'REQ-01', coverage: [{ layer: 'unit' }] }],
    targets: [],
  });

  await cp.tickAll();
  await new Promise(r => setTimeout(r, 50));
  await cp.tickAll();
  assert.equal(cp.runtime.task('task-stall').status, 'paused');
  assert.equal(cp.runtime.task('task-stall').issue, 'stage_timeout:architecture');

  await cp.runtime.control('task-stall', 'resume');
  await cp.tickAll();
  assert.equal(cp.runtime.task('task-stall').issue, 'turn_budget_exhausted');

  await cp.runtime.control('task-stall', 'resume');
  assert.ok(cp.runtime.task('task-stall').spec.maxTurns > 1);
  await cp.tickAll();
  assert.equal(cp.runtime.task('task-stall').stage, 'approval');

  dispatchShouldFail = true;
  await assert.rejects(cp.runtime.tick('task-stall'), /gateway_503_before_receipt/);
  const cancelled = await cp.runtime.control('task-stall', 'cancel');
  assert.equal(cancelled.status, 'cancelled');
});

test('Adapter fails closed by default, parses project-config.example.json, validates structured reports, and reconciles reports after restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cp-adapter-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const mockGw = createMockGatewayServer();
  const gwAddr = await mockGw.listen(0);
  t.after(() => mockGw.close());
  const gateway = new HttpGatewayClient({ baseUrl: gwAddr.baseUrl });

  const prodAdapter = createReferenceAdapter({ platformId: 'acme', gateway });
  const fakeTask = {
    id: 't-fc',
    revision: 1,
    stage: 'deployment',
    spec: {
      id: 't-fc',
      root: dir,
      destination: 'oc_fc',
      sources: [{ repository: 'acme/app', revision: '1'.repeat(40) }],
      targets: [{ id: 'web', environment: 'preview-t-fc' }],
    },
    facts: { development: { sources: [{ repository: 'acme/app', revision: '2'.repeat(40) }] } },
  };
  await assert.rejects(prodAdapter.readDeployments(fakeTask, [{ id: 'web', runId: 'r1' }]), /deployment_verifier_required/);
  await assert.rejects(prodAdapter.readPreview(fakeTask, { url: 'https://preview.example.com' }, fakeTask.spec.sources), /preview_verifier_required/);

  const loaded = await loadDeliveryConfig(join(REPO_ROOT, 'templates/project-config.example.json'));
  assert.equal(loaded.platformId, 'acme-saas-github-feishu');
  assert.equal(loaded.roleBots.leader, 'bot_leader_app');
  assert.equal(loaded.repoLocalPaths['acme/web-portal'], '/srv/repos/web-portal');
  assert.equal(loaded.platformConfig.envPattern, '^preview-[a-z0-9-]+$');
  assert.deepEqual(loaded.platformConfig.allowedTargets, ['web-portal', 'order-api']);

  const validReport = JSON.parse(await readFile(join(REPO_ROOT, 'examples/sample-task-walkthrough/delivery-report.json'), 'utf8'));
  assert.doesNotThrow(() => assertStructuredDeliveryReport(validReport));
  assert.throws(
    () => assertStructuredDeliveryReport({ ...validReport, media: new Array(7).fill({ type: 'image', path: 'a.png' }) }),
    /delivery_report_media_max_6/,
  );

  const planRef = await saveArtifact(dir, 'evidence/plan.md', '# Sealed Plan');
  const sealTask = { ...fakeTask, stage: 'report', facts: { ...fakeTask.facts, architecture: { plan: planRef } } };
  assert.equal(await prodAdapter.sealInputs(sealTask), true);
  assert.equal(await prodAdapter.checkInputs(sealTask), true);
  await writeFile(join(dir, 'evidence/plan.md'), '# Tampered Plan!', 'utf8');
  assert.equal(await prodAdapter.checkInputs(sealTask), false);

  const reportBuf = Buffer.from('# Final Report Content');
  const expected = {
    destination: 'oc_fc',
    contentDigest: digest(reportBuf),
    sourceDigest: sourcesDigest(fakeTask.facts.development.sources),
  };
  await gateway.sendMessage({
    idempotencyKey: 'report:wk-99',
    botId: 'bot_leader',
    channelId: 'oc_fc',
    format: 'markdown',
    content: `📦 **交付完成**：t-fc [report:${expected.contentDigest.slice(0, 12)}]\n\n# Final Report Content`,
  });
  const freshAdapter = createReferenceAdapter({ platformId: 'acme', gateway });
  const reconciled = await freshAdapter.deliverReport(fakeTask, {
    report: reportBuf,
    expected,
    workKey: 'wk-99',
    operation: async (_key, _req, { reconcile }) => reconcile(),
  });
  assert.equal(reconciled.status, 'delivered');
  assert.ok(reconciled.messageId);
});
