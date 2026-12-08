import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { digest, sourcesDigest } from '../../reference-runtime/src/index.mjs';
import { validateAdmission } from '../src/admission.mjs';
import { createMockGatewayServer } from '../src/mock-gateway.mjs';
import { HttpGatewayClient } from '../src/gateway-client.mjs';
import { createReferenceAdapter } from '../src/adapter.mjs';
import { createControlPlaneServer, loadDeliveryConfig } from '../src/server.mjs';
import {
  acquireBrowserSlotLock,
  loadBrowserPoolConfig,
  markSlotCooldown,
} from '../../templates/e2e/playwright-slot-lock-and-routing.mjs';
import { compileRolePromptsFromDisk, sha256 } from '../../scripts/sync-role-prompts.mjs';
import { evaluateRedBaseline } from '../../scripts/check-red-baseline.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, '../..');

async function saveArtifact(root, relPath, value) {
  const full = join(root, relPath);
  await mkdir(dirname(full), { recursive: true });
  const bytes = typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n';
  await writeFile(full, bytes, 'utf8');
  return { path: relPath, sha256: digest(bytes) };
}

test('P0-1 & P1-1 & P1-2: tickAll() never deadlocks, captures survive SQLite restart, and @Leader revise/resume/proxy QA work', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cp-hard-1-'));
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

  // P1-6: Auth enforcement (401 without Bearer token, 200 on /healthz)
  assert.equal((await fetch(`${cpAddr.baseUrl}/healthz`)).status, 200);
  assert.equal((await fetch(`${cpAddr.baseUrl}/api/tasks`)).status, 401);

  const authHeaders = { 'content-type': 'application/json', authorization: 'Bearer secret-token-123' };
  const spec = {
    id: 'task-loop',
    platformId: 'acme',
    mode: 'commit',
    root: taskRoot,
    decisionActor: 'ou_alice',
    destination: 'oc_chat_loop',
    sources: [{ repository: 'acme/app', revision: '1'.repeat(40) }],
    requirements: [{ id: 'REQ-01', coverage: [{ layer: 'unit' }] }],
    targets: [],
  };

  const createRes = await fetch(`${cpAddr.baseUrl}/api/tasks`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify(spec),
  });
  assert.equal(createRes.status, 201);

  // P0-1: Call tickAll() directly with strict 1s timeout — must NOT deadlock!
  await Promise.race([
    cp.tickAll(),
    new Promise((_, rej) => setTimeout(() => rej(new Error('DEADLOCK_TIMEOUT_1S')), 1000)),
  ]);
  assert.equal(cp.runtime.task('task-loop').stage, 'approval');

  // P1-1: Restart Control Plane on the same SQLite DB to verify capture persistence!
  await cp.close();
  cp = makeCp();
  t.after(() => cp.close());

  // P1-2: Inject approval Q&A -> must dispatch silent turn to Architect!
  await fetch(`${gwAddr.baseUrl}/mock/captures/cap_task-loop/inject`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ senderId: 'ou_alice', senderRole: 'human', mentions: ['bot_leader'], text: '@Leader 为什么选 SQLite？' }),
  });
  await cp.tickAll();
  assert.ok(dispatchedPrompts.some(p => p.meta?.kind === 'proxy_architect_qa'));

  // P1-2: Inject `@Leader 暂停` -> `@Leader 继续: 优先补单测` -> `@Leader 确认执行: 加缓存`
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
});

test('P0-2: record-cdp-session.mjs run always deletes lock file on both normal exit and timeout', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rec-lock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const lock1 = join(dir, 'ok.lock');
  await writeFile(lock1, 'held');
  await execFileAsync('node', [
    join(REPO_ROOT, 'scripts/record-cdp-session.mjs'),
    'run',
    '--timeout-sec', '10',
    '--lock-file', lock1,
    '--', 'node', '-e', 'console.log("ok")',
  ]);
  await assert.rejects(access(lock1), /ENOENT/);

  const lock2 = join(dir, 'timeout.lock');
  await writeFile(lock2, 'held');
  await assert.rejects(
    execFileAsync('node', [
      join(REPO_ROOT, 'scripts/record-cdp-session.mjs'),
      'run',
      '--timeout-sec', '1',
      '--lock-file', lock2,
      '--', 'node', '-e', 'setTimeout(() => {}, 10000)',
    ]),
  );
  await assert.rejects(access(lock2), /ENOENT/);
});

test('P0-3: admission.mjs accepts symlinked $HOME root and rejects internal symlink escape', async t => {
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

  // Now plant an internal symlink inside workspace/ pointing to outsideDir -> MUST be blocked!
  await symlink(outsideDir, join(realHome, 'tasks/t1/workspace/evil'));
  await assert.rejects(
    validateAdmission({
      ...validSpec,
      workspaces: [{ repository: 'acme/web', path: join(taskRootViaSym, 'workspace/evil/sub'), branch: 'feat/t1' }],
    }),
    /workspace_escape/,
  );
});

test('P0-5 & P1-1 & P1-6: adapter fails closed by default, detects sealed design tamper, and reconciles report after restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'adapt-fc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const mockGw = createMockGatewayServer();
  const gwAddr = await mockGw.listen(0);
  t.after(() => mockGw.close());
  const gateway = new HttpGatewayClient({ baseUrl: gwAddr.baseUrl });

  // Production default adapter (allowMockVerifiers = false) MUST reject missing verifiers!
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

  // loadDeliveryConfig parses project-config.example.json cleanly
  const loaded = await loadDeliveryConfig(join(REPO_ROOT, 'templates/project-config.example.json'));
  assert.equal(loaded.platformId, 'acme-saas-github-feishu');
  assert.equal(loaded.roleBots.leader, 'bot_leader_app');

  // P1-6: sealInputs hashes plan & checkInputs detects tampering
  const planRef = await saveArtifact(dir, 'evidence/plan.md', '# Sealed Plan');
  const sealTask = { ...fakeTask, stage: 'report', facts: { ...fakeTask.facts, architecture: { plan: planRef } } };
  assert.equal(await prodAdapter.sealInputs(sealTask), true);
  assert.equal(await prodAdapter.checkInputs(sealTask), true);
  await writeFile(join(dir, 'evidence/plan.md'), '# Tampered Plan!', 'utf8');
  assert.equal(await prodAdapter.checkInputs(sealTask), false);

  // P1-1: Restart-proof report reconcile queries Gateway by idempotencyKey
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
  // Fresh adapter instance (simulating post-restart empty memory) reconciles cleanly!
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

test('P1-3 & P1-4 & P2: browser pool priority/enabled/owner-checked release, prompt digest parity, and red-baseline check', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bp-p13-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // P1-3: enabled:false skipped, priority ascending respected
  const poolFile = join(dir, 'pool.json');
  const cooldownFile = join(dir, 'cooldown.json');
  await writeFile(
    poolFile,
    JSON.stringify({
      mode: 'pool',
      stateDir: dir,
      cooldownStatePath: cooldownFile,
      slots: [
        { id: 'slot-disabled', enabled: false, priority: 0, cdpPort: 9220 },
        { id: 'slot-low', enabled: true, priority: 10, cdpPort: 9224 },
        { id: 'slot-high', enabled: true, priority: 1, cdpPort: 9223 },
      ],
    }),
  );
  const cfg = await loadBrowserPoolConfig({ poolConfigPath: poolFile, legacyLockPath: join(dir, 'l.lock') });
  assert.deepEqual(cfg.slots.map(s => s.id), ['slot-high', 'slot-low']);

  // P1-3: concurrent cooldown updates do not overwrite each other
  await Promise.all([
    markSlotCooldown(cooldownFile, 'slot-high', { cooldownMs: 60_000, reason: 'r1' }),
    markSlotCooldown(cooldownFile, 'slot-low', { cooldownMs: 60_000, reason: 'r2' }),
  ]);
  const cdState = JSON.parse(await readFile(cooldownFile, 'utf8'));
  assert.ok(cdState['slot-high'] && cdState['slot-low']);

  // P1-3: owner-checked release does NOT unlink lock taken over by a newer owner
  const lockPath = join(dir, 'slot-own.lock');
  const lease = await acquireBrowserSlotLock({ lockPath, ownerId: 'old-owner', leaseMs: 1000 });
  await writeFile(lockPath, JSON.stringify({ ownerId: 'new-owner', pid: process.pid, expiresAt: Date.now() + 60_000 }));
  await lease.release();
  const stillThere = JSON.parse(await readFile(lockPath, 'utf8'));
  assert.equal(stillThere.ownerId, 'new-owner');

  // P1-4: sync-role-prompts.mjs and push-role-prompts.mjs produce byte-identical prompts & SHA-256
  const outDir = join(dir, 'compiled');
  await execFileAsync('node', [join(REPO_ROOT, 'scripts/sync-role-prompts.mjs'), '--out', outDir]);
  const mockGw = createMockGatewayServer();
  const gwAddr = await mockGw.listen(0);
  t.after(() => mockGw.close());
  await execFileAsync('node', [
    join(REPO_ROOT, 'scripts/push-role-prompts.mjs'),
    '--gateway', gwAddr.baseUrl,
    '--config', join(REPO_ROOT, 'templates/project-config.example.json'),
  ]);
  const diskLeader = await readFile(join(outDir, 'leader.md'), 'utf8');
  const pushedLeader = mockGw.state.rolePrompts.get('bot_leader_app');
  assert.equal(pushedLeader.content, diskLeader);
  assert.equal(pushedLeader.sha256, sha256(diskLeader));
  assert.equal(compileRolePromptsFromDisk().leader.content, diskLeader);

  // P2: evaluateRedBaseline blocks new regressions & expired entries
  const baseline = {
    schemaVersion: '1.0',
    repository: 'acme/web',
    entries: [
      { testId: 'legacy::flaky-1', ticket: 'BUG-1', owner: 'alice', expiresOn: '2026-12-31', reason: 'known' },
    ],
  };
  assert.equal(evaluateRedBaseline({ baseline, failedTests: ['legacy::flaky-1'], today: '2026-06-01' }).ok, true);
  assert.equal(evaluateRedBaseline({ baseline, failedTests: ['legacy::flaky-1', 'new::broken'], today: '2026-06-01' }).ok, false);
  assert.equal(evaluateRedBaseline({ baseline, failedTests: ['legacy::flaky-1'], today: '2027-01-02' }).ok, false);
});
