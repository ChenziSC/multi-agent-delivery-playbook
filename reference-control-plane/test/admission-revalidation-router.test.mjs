import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digest } from '../../reference-runtime/src/index.mjs';
import { validateAdmission } from '../src/admission.mjs';
import { computeRevalidationPlan } from '../src/revalidation.mjs';
import { normalizeMessageContent, routeLeaderEvent, runTerminalSessionCleanup } from '../src/leader-router.mjs';

test('Admission controller enforces chat, environment, workspace, 6-bot isolation, and target whitelist invariants', async t => {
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

  await assert.rejects(
    validateAdmission(
      { ...validSpec, id: 'task-beta', targets: [{ id: 'web', environment: 'preview-task-beta' }] },
      [{ id: 'task-alpha', status: 'active', spec: validSpec }],
      config,
    ),
    /chat_already_occupied/,
  );

  await assert.rejects(
    validateAdmission({ ...validSpec, targets: [{ id: 'web', environment: 'preview-shared' }] }, [], config),
    /environment_not_task_scoped/,
  );

  await assert.rejects(
    validateAdmission(
      { ...validSpec, workspaces: [{ repository: 'acme/web', path: join(root, 'other-dir'), branch: 'feat/x' }] },
      [],
      config,
    ),
    /workspace_escape/,
  );

  await assert.rejects(
    validateAdmission({ ...validSpec, roles: { ...validSpec.roles, reviewer: { botId: 'b_dev', model: 'm1' } } }, [], config),
    /duplicate_role_bot_id/,
  );

  await assert.rejects(
    validateAdmission({ ...validSpec, targets: [{ id: 'forbidden-svc', environment: 'preview-task-alpha' }] }, [], config),
    /target_not_whitelisted/,
  );
});

test('Admission controller canonicalizes symlinked $HOME roots while blocking internal symlink escapes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'admit-sym-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const realHome = join(dir, 'real-home');
  const symHome = join(dir, 'sym-home');
  const outsideDir = join(dir, 'outside-secret');
  await mkdir(realHome, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await symlink(realHome, symHome);

  const taskRootViaSym = join(symHome, 'tasks/t1');
  const validSpec = {
    id: 't1',
    platformId: 'acme',
    mode: 'commit',
    root: taskRootViaSym,
    decisionActor: 'ou_alice',
    destination: 'oc_1',
    sources: [{ repository: 'acme/web', revision: '1'.repeat(40) }],
    requirements: [{ id: 'REQ-01', coverage: [{ layer: 'unit' }] }],
    targets: [],
    workspaces: [{ repository: 'acme/web', path: join(taskRootViaSym, 'workspace/web'), branch: 'feat/t1' }],
  };
  assert.deepEqual(await validateAdmission(validSpec, []), { ok: true });

  await symlink(outsideDir, join(realHome, 'tasks/t1/workspace/evil'));
  await assert.rejects(
    validateAdmission({
      ...validSpec,
      workspaces: [{ repository: 'acme/web', path: join(taskRootViaSym, 'workspace/evil/sub'), branch: 'feat/t1' }],
    }),
    /workspace_escape/,
  );
});

test('Revalidation planner enforces Fail-Closed union and high-risk shared path circuit breaker', () => {
  const cases = [
    { id: 'CASE-01', scopePaths: ['acme/web:src/orders/'] },
    { id: 'CASE-02', scopePaths: ['acme/api:internal/orders/'] },
  ];
  const casePlanDigest = digest('plan-v1');
  const baseline = {
    casePlanDigest,
    failedCaseIds: ['CASE-02'],
    passedByCaseId: { 'CASE-01': { workKey: 'w1', sourceDigest: 'a'.repeat(64) } },
  };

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

  const highRisk = computeRevalidationPlan({
    cases,
    baseline,
    casePlanDigest,
    changedFiles: ['acme/api:internal/auth/middleware.go'],
    reviewImpact: { mode: 'scoped', affectedCaseIds: ['CASE-02'], reason: 'small auth tweak' },
  });
  assert.equal(highRisk.mode, 'full');
  assert.match(highRisk.reason, /high_risk_shared_path_touched/);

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

test('Leader router normalizes IM payloads, routes 4 modes, and closes non-Leader sessions before Leader', async () => {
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
