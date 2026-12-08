import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const execFileAsync = promisify(execFile);
import { decisionFor, digest, sourcesDigest } from '../../reference-runtime/src/index.mjs';
import { createMockGatewayServer } from '../src/mock-gateway.mjs';
import { HttpGatewayClient } from '../src/gateway-client.mjs';
import { assertStructuredDeliveryReport, createReferenceAdapter } from '../src/adapter.mjs';
import { createControlPlaneServer, loadDeliveryConfig } from '../src/server.mjs';
import { evaluateRedBaseline } from '../../scripts/check-red-baseline.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');

async function saveArtifact(root, relPath, value) {
  const full = join(root, relPath);
  await mkdir(dirname(full), { recursive: true });
  const bytes = typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n';
  await writeFile(full, bytes, 'utf8');
  return { path: relPath, sha256: digest(bytes) };
}

test('Disconnect 1 & P0-1 & P0-5: slow approval waits across 6+ ticks, card reject materializes feedback & stays active, and approval immediately seals design against tampering', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'v4-approval-'));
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

  const spec = {
    id: 'task-slow-appr',
    platformId: 'acme',
    mode: 'commit',
    root: taskRoot,
    decisionActor: 'ou_alice',
    destination: 'oc_slow',
    sources: [{ repository: 'acme/app', revision: '1'.repeat(40) }],
    requirements: [{ id: 'REQ-01', coverage: [{ layer: 'unit' }] }],
    targets: [],
  };
  await fetch(`${cpAddr.baseUrl}/api/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(spec),
  });

  // Tick 1: architecture -> approval
  await cp.tickAll();
  assert.equal(cp.runtime.task('task-slow-appr').stage, 'approval');

  // Ticks 2..7: human takes 6+ ticks to review design — MUST stay active & NEVER re-dispatch Leader!
  for (let i = 0; i < 6; i += 1) {
    await cp.tickAll();
    const cur = cp.runtime.task('task-slow-appr');
    assert.equal(cur.status, 'active');
    assert.equal(cur.stage, 'approval');
  }
  assert.equal(approvalDispatches, 1);

  // P1-4: Approval Q&A relays actual Architect answer back to chat without breaking approval
  await fetch(`${gwAddr.baseUrl}/mock/captures/cap_task-slow-appr/inject`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ senderId: 'ou_alice', senderRole: 'human', mentions: ['bot_leader'], text: '@Leader 为什么选 SQLite？' }),
  });
  await cp.tickAll();
  assert.ok(mockGw.state.messages.some(m => m.content.includes('SQLite WAL 单机零运维')));

  // Human clicks Reject with plain comment (no pre-built evidence) -> auto-materialized & revises to rev 2 ACTIVE!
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

  // Rev 2 runs architecture -> approval -> human approves -> sealed-inputs.json written IMMEDIATELY!
  await cp.tickAll(); // rev 2 architecture -> approval
  await cp.tickAll(); // dispatches approval card, waits pending
  const expectedRev2 = decisionFor(cp.runtime.task('task-slow-appr'));
  await fetch(`${gwAddr.baseUrl}/mock/cards/${encodeURIComponent(expectedRev2.requestId)}/decide`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...expectedRev2, answer: 'approve' }),
  });
  await cp.tickAll();
  assert.equal(cp.runtime.task('task-slow-appr').stage, 'development');

  // P0-5: Tamper design.md AFTER approval, BEFORE development runs -> next tick MUST block immediately!
  await writeFile(join(taskRoot, 'evidence/design.md'), '# Sneaky Tamper After Approval', 'utf8');
  await cp.tickAll();
  const tampered = cp.runtime.task('task-slow-appr');
  assert.equal(tampered.status, 'paused');
  assert.equal(tampered.issue, 'unconsumed_user_input');
});

test('Disconnect 2 & P0-2 & P1-3: blocker.batch posts to IM, owner reply auto-resumes with scoped guidance, and active resume is never a poison pill', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'v4-clarify-'));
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

  // Tick 1: Architect blocks with clarification batch -> IM receives Q1!
  await cp.tickAll();
  const blocked = cp.runtime.task('task-clarify');
  assert.equal(blocked.status, 'paused');
  assert.equal(blocked.issue, 'blocked:clarification');
  assert.ok(mockGw.state.messages.some(m => m.content.includes('Q1') && m.content.includes('HTTP 400')));

  // Owner replies `@Leader Q1选A` -> auto-resumes & delivers hint ONLY to architecture!
  await fetch(`${gwAddr.baseUrl}/mock/captures/cap_task-clarify/inject`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ senderId: 'ou_alice', senderRole: 'human', mentions: ['bot_leader'], text: '@Leader Q1选A' }),
  });
  await cp.tickAll();
  assert.equal(cp.runtime.task('task-clarify').stage, 'approval');
  assert.match(seenPrompts[1].prompt, /Q1选A/);

  // P0-2: Inject `@Leader 继续` while task is ALREADY active -> NO error, NO poison pill!
  await fetch(`${gwAddr.baseUrl}/mock/captures/cap_task-clarify/inject`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ senderId: 'ou_alice', senderRole: 'human', mentions: ['bot_leader'], text: '@Leader 继续' }),
  });
  await cp.tickAll();
  assert.equal(cp.runtime.task('task-clarify').status, 'active');
  assert.ok(mockGw.state.messages.some(m => m.content.includes('无需重复恢复')));
});

test('P0-3 & Blind Spot 1 & P1-2: stage timeout auto-interrupts and resumes cleanly, maxTurns extends on resume, and null-receipt cancel succeeds', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'v4-timeout-'));
  const taskRoot = join(dir, 'task-stall');
  t.after(() => rm(dir, { recursive: true, force: true }));

  let hangFirst = true;
  let dispatchShouldFail = false;
  const mockGw = createMockGatewayServer({
    async onDispatch(req) {
      if (hangFirst) {
        hangFirst = false;
        return { state: 'running' }; // Simulates a hung Agent CLI process!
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

  // First tick dispatches hung turn
  await cp.tickAll();
  assert.equal(cp.runtime.task('task-stall').status, 'active');

  // Wait > 30ms -> Watchdog auto-interrupts and holds with stage_timeout:architecture!
  await new Promise(r => setTimeout(r, 50));
  await cp.tickAll();
  const timedOut = cp.runtime.task('task-stall');
  assert.equal(timedOut.status, 'paused');
  assert.equal(timedOut.issue, 'stage_timeout:architecture');

  // Human resumes -> unlocks stale work (sequence becomes 1 == maxTurns 1 -> hits turn_budget_exhausted)
  await cp.runtime.control('task-stall', 'resume');
  await cp.tickAll();
  assert.equal(cp.runtime.task('task-stall').issue, 'turn_budget_exhausted');

  // P0-3: Human resumes again -> extends maxTurns by +10 so task completes architecture cleanly!
  await cp.runtime.control('task-stall', 'resume');
  assert.ok(cp.runtime.task('task-stall').spec.maxTurns > 1);
  await cp.tickAll();
  assert.equal(cp.runtime.task('task-stall').stage, 'approval');

  // P1-2: Simulate dispatch failure leaving work.receipt === null -> cancel MUST succeed cleanly!
  dispatchShouldFail = true;
  await assert.rejects(cp.runtime.tick('task-stall'), /gateway_503_before_receipt/);
  const cancelled = await cp.runtime.control('task-stall', 'cancel');
  assert.equal(cancelled.status, 'cancelled');
});

test('P0-4 & Disconnect 3 & P1-6: loadDeliveryConfig aligns with project-config.example.json, delivery report schema gate enforces invariants, and check-red-baseline rejects invalid dates', async () => {
  // P0-4: project-config.example.json loads repoLocalPaths, envPattern, allowedTargets cleanly
  const loaded = await loadDeliveryConfig(join(REPO_ROOT, 'templates/project-config.example.json'));
  assert.equal(loaded.repoLocalPaths['acme/web-portal'], '/srv/repos/web-portal');
  assert.equal(loaded.repoLocalPaths['acme/order-api'], '/srv/repos/order-api');
  assert.equal(loaded.platformConfig.envPattern, '^preview-[a-z0-9-]+$');
  assert.deepEqual(loaded.platformConfig.allowedTargets, ['web-portal', 'order-api']);

  // Disconnect 3: Valid walkthrough delivery-report passes; >6 media fails
  const validReport = JSON.parse(await readFile(join(REPO_ROOT, 'examples/sample-task-walkthrough/delivery-report.json'), 'utf8'));
  assert.doesNotThrow(() => assertStructuredDeliveryReport(validReport));
  assert.throws(
    () => assertStructuredDeliveryReport({ ...validReport, media: new Array(7).fill({ type: 'image', path: 'a.png' }) }),
    /delivery_report_media_max_6/,
  );

  // P1-6: check-red-baseline rejects non-ISO dates like "never"
  assert.throws(
    () =>
      evaluateRedBaseline({
        baseline: {
          schemaVersion: '1.0',
          repository: 'acme/web',
          entries: [{ testId: 't1', ticket: 'BUG-1', owner: 'a', expiresOn: 'never', reason: 'forever' }],
        },
        failedTests: ['t1'],
      }),
    /Invalid baseline entry/,
  );
});

test('GC script protects active approved tasks with sealed-inputs.json and reclaims only terminal.json tasks while preserving evidence', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'v4-gc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const activeDir = join(dir, 'task-active');
  const terminalDir = join(dir, 'task-done');
  await mkdir(join(activeDir, 'workspace/repo'), { recursive: true });
  await mkdir(join(activeDir, 'evidence'), { recursive: true });
  await writeFile(join(activeDir, 'sealed-inputs.json'), JSON.stringify({ taskId: 'task-active' }));
  await writeFile(join(activeDir, 'workspace/repo/file.txt'), 'keep');

  await mkdir(join(terminalDir, 'workspace/repo'), { recursive: true });
  await mkdir(join(terminalDir, 'evidence'), { recursive: true });
  await writeFile(join(terminalDir, 'terminal.json'), JSON.stringify({ taskId: 'task-done', status: 'completed' }));
  await writeFile(join(terminalDir, 'workspace/repo/heavy.bin'), 'reclaim-me');
  await writeFile(join(terminalDir, 'evidence/report.md'), 'audit-immutable');

  await execFileAsync('bash', [
    join(REPO_ROOT, 'scripts/gc-archived-tasks.sh'),
    '--tasks-root', dir,
    '--max-age-days', '0',
  ]);

  // Active task (sealed-inputs.json only, no terminal.json) MUST be untouched!
  await access(join(activeDir, 'workspace/repo/file.txt'));
  // Terminal task workspace MUST be reclaimed, evidence MUST be preserved!
  await assert.rejects(access(join(terminalDir, 'workspace')), /ENOENT/);
  assert.equal(await readFile(join(terminalDir, 'evidence/report.md'), 'utf8'), 'audit-immutable');
});

test('bwrap sandbox auto-mounts git worktree common .git dir so git status works while blocking writes for reviewer', async t => {
  try {
    await execFileAsync('bwrap', [
      '--ro-bind', '/usr', '/usr',
      '--ro-bind', '/bin', '/bin',
      '--ro-bind', '/lib', '/lib',
      '--ro-bind', '/lib64', '/lib64',
      '/bin/true',
    ]);
  } catch {
    t.skip('bwrap unavailable or unprivileged user namespaces disabled in this environment');
    return;
  }

  const dir = await mkdtemp(join(tmpdir(), 'v4-bwrap-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const repo = join(dir, 'origin-repo');
  const taskRoot = join(dir, 'task-1');
  const wt = join(taskRoot, 'workspace/origin-repo');
  await mkdir(repo, { recursive: true });
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repo });
  await execFileAsync('git', ['config', 'user.email', 'bot@example.com'], { cwd: repo });
  await execFileAsync('git', ['config', 'user.name', 'Bot'], { cwd: repo });
  await writeFile(join(repo, 'a.txt'), 'hello\n');
  await execFileAsync('git', ['add', '.'], { cwd: repo });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repo });
  await mkdir(join(taskRoot, 'workspace'), { recursive: true });
  await execFileAsync('git', ['worktree', 'add', '-b', 'feat/sandbox-test', wt, 'main'], { cwd: repo });

  // Inside reviewer sandbox, `git status` MUST succeed (no fatal: not a git repository)!
  const { stdout } = await execFileAsync('bash', [
    join(REPO_ROOT, 'templates/systemd/run-agent-sandboxed.sh'),
    '--role', 'reviewer',
    '--task-root', taskRoot,
    '--', 'git', '-C', wt, 'status', '--short',
  ]);
  assert.equal(stdout.trim(), '');

  // And writing into workspace inside reviewer sandbox MUST fail (read-only mount)!
  await assert.rejects(
    execFileAsync('bash', [
      join(REPO_ROOT, 'templates/systemd/run-agent-sandboxed.sh'),
      '--role', 'reviewer',
      '--task-root', taskRoot,
      '--', 'sh', '-c', `echo hacked > ${wt}/a.txt`,
    ]),
  );
});
