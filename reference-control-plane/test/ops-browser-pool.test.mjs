import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  acquireBrowserSlotLock,
  assertStrictAccountMatch,
  clearSlotCooldown,
  isSlotCooledDownFromFile,
  loadBrowserPoolConfig,
  markSlotCooldown,
  readStickySlot,
  withGlobalLoginThrottle,
  writeStickySlot,
} from '../../templates/e2e/playwright-slot-lock-and-routing.mjs';
import { createMockGatewayServer } from '../src/mock-gateway.mjs';
import { compileRolePromptsFromDisk, sha256 } from '../../scripts/sync-role-prompts.mjs';
import { evaluateRedBaseline } from '../../scripts/check-red-baseline.mjs';
import { REPO_ROOT } from './helpers.mjs';

const execFileAsync = promisify(execFile);

test('Browser pool enforces enabled/priority ordering, RMW-safe cooldown, owner-checked lock release, sticky slot, strict UID, and single-slot switch', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bp-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const cooldownFile = join(dir, 'cooldown.json');
  const poolFile = join(dir, 'browser-pool.json');
  await writeFile(
    poolFile,
    JSON.stringify({
      mode: 'pool',
      stateDir: dir,
      cooldownStatePath: cooldownFile,
      slots: [
        { id: 'slot-disabled', enabled: false, priority: 0, cdpPort: 9220 },
        { id: 'slot-2', enabled: true, priority: 10, cdpPort: 9224 },
        { id: 'slot-1', enabled: true, priority: 1, cdpPort: 9223 },
      ],
    }),
  );

  const poolConfig = await loadBrowserPoolConfig({ poolConfigPath: poolFile, legacyLockPath: join(dir, 'legacy.lock') });
  assert.equal(poolConfig.mode, 'pool');
  assert.deepEqual(poolConfig.slots.map(s => s.id), ['slot-1', 'slot-2']);

  await markSlotCooldown(cooldownFile, 'slot-1', { cooldownMs: 60_000, reason: 'captcha' });
  assert.equal(await isSlotCooledDownFromFile(cooldownFile, 'slot-1'), true);
  assert.equal(await isSlotCooledDownFromFile(cooldownFile, 'slot-2'), false);

  const lease = await acquireBrowserSlotLock({ poolConfig, preferredSlot: 'slot-1', strictSlot: false, ownerId: 'test-1' });
  assert.equal(lease.slot.id, 'slot-2');
  await lease.release();

  await assert.rejects(
    acquireBrowserSlotLock({ poolConfig, preferredSlot: 'slot-1', strictSlot: true, ownerId: 'test-2' }),
    /browser_slot_needs_human_auth:slot-1/,
  );

  await clearSlotCooldown(cooldownFile, 'slot-1');
  await Promise.all([
    markSlotCooldown(cooldownFile, 'slot-1', { cooldownMs: 60_000, reason: 'r1' }),
    markSlotCooldown(cooldownFile, 'slot-2', { cooldownMs: 60_000, reason: 'r2' }),
  ]);
  const cdState = JSON.parse(await readFile(cooldownFile, 'utf8'));
  assert.ok(cdState['slot-1'] && cdState['slot-2']);

  // Owner-checked release never unlinks a lock taken over by a newer owner
  const ownedLock = join(dir, 'slot-own.lock');
  const oldLease = await acquireBrowserSlotLock({ lockPath: ownedLock, ownerId: 'old-owner', leaseMs: 1000 });
  await writeFile(ownedLock, JSON.stringify({ ownerId: 'new-owner', pid: process.pid, expiresAt: Date.now() + 60_000 }));
  await oldLease.release();
  assert.equal(JSON.parse(await readFile(ownedLock, 'utf8')).ownerId, 'new-owner');

  await writeStickySlot(dir, { slotId: 'slot-1', accountUid: 'uid-100', cdpEndpoint: 'http://127.0.0.1:9223' });
  assert.equal((await readStickySlot(dir)).slotId, 'slot-1');
  assert.equal(assertStrictAccountMatch({ expectedUid: 'uid-100', actualUid: 'uid-100', slotId: 'slot-1' }), true);
  assert.throws(
    () => assertStrictAccountMatch({ expectedUid: 'uid-100', actualUid: 'uid-999', slotId: 'slot-1' }),
    /strict_account_uid_mismatch/,
  );

  const throttleLock = join(dir, 'login.lock');
  const t0 = Date.now();
  await withGlobalLoginThrottle({ loginGlobalLockPath: throttleLock, throttleMs: 60, ownerId: 'a' }, async () => 'ok1');
  await withGlobalLoginThrottle({ loginGlobalLockPath: throttleLock, throttleMs: 60, ownerId: 'b' }, async () => 'ok2');
  assert.ok(Date.now() - t0 >= 50);

  const prevEnv = process.env.BROWSER_POOL_MODE;
  process.env.BROWSER_POOL_MODE = 'single';
  try {
    const single = await loadBrowserPoolConfig({ poolConfigPath: poolFile, legacyLockPath: join(dir, 'legacy.lock') });
    assert.equal(single.mode, 'single');
    assert.equal(single.slots[0].id, 'slot-0');
  } finally {
    if (prevEnv === undefined) delete process.env.BROWSER_POOL_MODE;
    else process.env.BROWSER_POOL_MODE = prevEnv;
  }
});

test('SSOT role prompt compilation matches gateway push byte-for-byte with SHA-256 read-back verification', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'prompt-sync-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const outDir = join(dir, 'compiled');
  await execFileAsync('node', [join(REPO_ROOT, 'scripts/sync-role-prompts.mjs'), '--out', outDir]);

  const mockGw = createMockGatewayServer();
  const gwAddr = await mockGw.listen(0);
  t.after(() => mockGw.close());

  const { stdout } = await execFileAsync('node', [
    join(REPO_ROOT, 'scripts/push-role-prompts.mjs'),
    '--gateway', gwAddr.baseUrl,
    '--config', join(REPO_ROOT, 'templates/project-config.example.json'),
  ]);
  assert.match(stdout, /pushed & verified leader/);
  assert.equal(mockGw.state.rolePrompts.size, 6);

  const diskLeader = await readFile(join(outDir, 'leader.md'), 'utf8');
  const pushedLeader = mockGw.state.rolePrompts.get('bot_leader_app');
  assert.equal(pushedLeader.content, diskLeader);
  assert.equal(pushedLeader.sha256, sha256(diskLeader));
  assert.equal(compileRolePromptsFromDisk().leader.content, diskLeader);
});

test('sync-skills.sh syncs named skills without deleting unrelated sibling skills', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sync-skill-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const targetDir = join(dir, 'installed-skills');
  await mkdir(join(targetDir, 'existing-unrelated-skill'), { recursive: true });
  await writeFile(join(targetDir, 'existing-unrelated-skill/SKILL.md'), '# keep me');

  await execFileAsync('bash', [
    join(REPO_ROOT, 'scripts/sync-skills.sh'),
    join(REPO_ROOT, 'templates/skills'),
    targetDir,
    'requirement-grilling',
  ]);

  assert.equal(await readFile(join(targetDir, 'existing-unrelated-skill/SKILL.md'), 'utf8'), '# keep me');
  assert.ok((await readFile(join(targetDir, 'requirement-grilling/SKILL.md'), 'utf8')).length > 0);
});

test('worktree-lifecycle.sh protects existing branches in --mode new and preserves commits after clean detach in --mode reuse', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wt-life-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const repo = join(dir, 'repo');
  await mkdir(repo, { recursive: true });
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repo });
  await execFileAsync('git', ['config', 'user.email', 'bot@example.com'], { cwd: repo });
  await execFileAsync('git', ['config', 'user.name', 'Bot'], { cwd: repo });
  await writeFile(join(repo, 'README.md'), '# demo\n');
  await execFileAsync('git', ['add', '.'], { cwd: repo });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repo });

  const wt1 = join(dir, 'tasks/old/workspace/repo');
  const wt2 = join(dir, 'tasks/new/workspace/repo');

  await execFileAsync('bash', [
    join(REPO_ROOT, 'scripts/worktree-lifecycle.sh'),
    '--mode', 'new',
    '--repo', repo,
    '--worktree', wt1,
    '--branch', 'feat/shared-pr',
    '--base', 'main',
  ]);

  await writeFile(join(wt1, 'feature.txt'), 'pr-commit-data\n');
  await execFileAsync('git', ['add', 'feature.txt'], { cwd: wt1 });
  await execFileAsync('git', ['commit', '-m', 'feat: add feature.txt'], { cwd: wt1 });
  const { stdout: expectedSha } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: wt1 });

  await assert.rejects(
    execFileAsync('bash', [
      join(REPO_ROOT, 'scripts/worktree-lifecycle.sh'),
      '--mode', 'new',
      '--repo', repo,
      '--worktree', wt2,
      '--branch', 'feat/shared-pr',
      '--base', 'main',
    ]),
    /already exists/,
  );

  const { stdout } = await execFileAsync('bash', [
    join(REPO_ROOT, 'scripts/worktree-lifecycle.sh'),
    '--mode', 'reuse',
    '--repo', repo,
    '--worktree', wt2,
    '--branch', 'feat/shared-pr',
  ]);
  assert.match(stdout, /Detaching clean stale worktree/);
  assert.match(stdout, /commits preserved/);
  const { stdout: reusedSha } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: wt2 });
  assert.equal(reusedSha.trim(), expectedSha.trim());
});

test('record-cdp-session.mjs run always removes lock file on both normal exit and timeout', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rec-lock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const lock1 = join(dir, 'ok.lock');
  await writeFile(lock1, 'held');
  await execFileAsync('node', [
    join(REPO_ROOT, 'scripts/record-cdp-session.mjs'),
    'run', '--timeout-sec', '10', '--lock-file', lock1,
    '--', 'node', '-e', 'console.log("ok")',
  ]);
  await assert.rejects(access(lock1), /ENOENT/);

  const lock2 = join(dir, 'timeout.lock');
  await writeFile(lock2, 'held');
  await assert.rejects(
    execFileAsync('node', [
      join(REPO_ROOT, 'scripts/record-cdp-session.mjs'),
      'run', '--timeout-sec', '1', '--lock-file', lock2,
      '--', 'node', '-e', 'setTimeout(() => {}, 10000)',
    ]),
  );
  await assert.rejects(access(lock2), /ENOENT/);
});

test('check-red-baseline.mjs allows active known failures and blocks new regressions, expired entries, or invalid dates', () => {
  const baseline = {
    schemaVersion: '1.0',
    repository: 'acme/web',
    entries: [{ testId: 'legacy::flaky-1', ticket: 'BUG-1', owner: 'alice', expiresOn: '2026-12-31', reason: 'known' }],
  };
  assert.equal(evaluateRedBaseline({ baseline, failedTests: ['legacy::flaky-1'], today: '2026-06-01' }).ok, true);
  assert.equal(evaluateRedBaseline({ baseline, failedTests: ['legacy::flaky-1', 'new::broken'], today: '2026-06-01' }).ok, false);
  assert.equal(evaluateRedBaseline({ baseline, failedTests: ['legacy::flaky-1'], today: '2027-01-02' }).ok, false);
  assert.throws(
    () =>
      evaluateRedBaseline({
        baseline: { ...baseline, entries: [{ ...baseline.entries[0], expiresOn: 'never' }] },
        failedTests: ['legacy::flaky-1'],
      }),
    /Invalid baseline entry/,
  );
});

test('gc-archived-tasks.sh protects active approved tasks and reclaims only terminal.json workspaces while preserving evidence', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gc-test-'));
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

  await access(join(activeDir, 'workspace/repo/file.txt'));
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

  const dir = await mkdtemp(join(tmpdir(), 'bwrap-wt-'));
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

  const { stdout } = await execFileAsync('bash', [
    join(REPO_ROOT, 'templates/systemd/run-agent-sandboxed.sh'),
    '--role', 'reviewer',
    '--task-root', taskRoot,
    '--', 'git', '-C', wt, 'status', '--short',
  ]);
  assert.equal(stdout.trim(), '');

  await assert.rejects(
    execFileAsync('bash', [
      join(REPO_ROOT, 'templates/systemd/run-agent-sandboxed.sh'),
      '--role', 'reviewer',
      '--task-root', taskRoot,
      '--', 'sh', '-c', `echo hacked > ${wt}/a.txt`,
    ]),
  );
});
