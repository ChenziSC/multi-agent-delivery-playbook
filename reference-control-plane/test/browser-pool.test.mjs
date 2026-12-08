import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, '../..');

test('Browser pool enforces file-backed cooldown, sticky slot, strict account UID, and single-slot quick switch', async t => {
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
        { id: 'slot-1', cdpPort: 9223 },
        { id: 'slot-2', cdpPort: 9224 },
      ],
    }),
  );

  const poolConfig = await loadBrowserPoolConfig({ poolConfigPath: poolFile, legacyLockPath: join(dir, 'legacy.lock') });
  assert.equal(poolConfig.mode, 'pool');
  assert.equal(poolConfig.slots.length, 2);

  // Cooldown slot-1 -> acquisition automatically routes to slot-2
  await markSlotCooldown(cooldownFile, 'slot-1', { cooldownMs: 60_000, reason: 'captcha' });
  assert.equal(await isSlotCooledDownFromFile(cooldownFile, 'slot-1'), true);
  assert.equal(await isSlotCooledDownFromFile(cooldownFile, 'slot-2'), false);

  const lease = await acquireBrowserSlotLock({
    poolConfig,
    preferredSlot: 'slot-1',
    strictSlot: false,
    ownerId: 'test-1',
  });
  assert.equal(lease.slot.id, 'slot-2');
  await lease.release();

  // Strict mode on cooled-down slot throws actionable manual-auth error
  await assert.rejects(
    acquireBrowserSlotLock({ poolConfig, preferredSlot: 'slot-1', strictSlot: true, ownerId: 'test-2' }),
    /browser_slot_needs_human_auth:slot-1/,
  );

  await clearSlotCooldown(cooldownFile, 'slot-1');
  assert.equal(await isSlotCooledDownFromFile(cooldownFile, 'slot-1'), false);

  // Sticky slot + strict account UID verification
  await writeStickySlot(dir, { slotId: 'slot-1', accountUid: 'uid-100', cdpEndpoint: 'http://127.0.0.1:9223' });
  const sticky = await readStickySlot(dir);
  assert.equal(sticky.slotId, 'slot-1');
  assert.equal(assertStrictAccountMatch({ expectedUid: 'uid-100', actualUid: 'uid-100', slotId: 'slot-1' }), true);
  assert.throws(
    () => assertStrictAccountMatch({ expectedUid: 'uid-100', actualUid: 'uid-999', slotId: 'slot-1' }),
    /strict_account_uid_mismatch/,
  );

  // Global login throttle lock executes serially
  const throttleLock = join(dir, 'login.lock');
  const t0 = Date.now();
  await withGlobalLoginThrottle({ loginGlobalLockPath: throttleLock, throttleMs: 60, ownerId: 'a' }, async () => 'ok1');
  await withGlobalLoginThrottle({ loginGlobalLockPath: throttleLock, throttleMs: 60, ownerId: 'b' }, async () => 'ok2');
  assert.ok(Date.now() - t0 >= 50);

  // 1-second quick switch to single-slot mode via env var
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

test('push-role-prompts.mjs pushes all 6 compiled SSOT prompts and verifies SHA-256 read-back', async t => {
  const mockGw = createMockGatewayServer();
  const addr = await mockGw.listen(0);
  t.after(() => mockGw.close());

  const { stdout } = await execFileAsync('node', [
    join(REPO_ROOT, 'scripts/push-role-prompts.mjs'),
    '--gateway',
    addr.baseUrl,
    '--config',
    join(REPO_ROOT, 'templates/project-config.example.json'),
  ]);
  assert.match(stdout, /pushed & verified leader/);
  assert.match(stdout, /pushed & verified reviewer/);
  assert.equal(mockGw.state.rolePrompts.size, 6);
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

  const kept = await readFile(join(targetDir, 'existing-unrelated-skill/SKILL.md'), 'utf8');
  assert.equal(kept, '# keep me');
  const synced = await readFile(join(targetDir, 'requirement-grilling/SKILL.md'), 'utf8');
  assert.ok(synced.length > 0);
});

test('worktree-lifecycle.sh safely detaches a clean stale worktree holding the target branch', async t => {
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

  // Add a real commit on feat/shared-pr in wt1 so we verify reuse preserves it!
  await writeFile(join(wt1, 'feature.txt'), 'pr-commit-data\n');
  await execFileAsync('git', ['add', 'feature.txt'], { cwd: wt1 });
  await execFileAsync('git', ['commit', '-m', 'feat: add feature.txt'], { cwd: wt1 });
  const { stdout: expectedSha } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: wt1 });

  // --mode new MUST refuse to clobber existing branch!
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

  // --mode reuse cleanly detaches wt1 and mounts wt2 WITH ALL EXISTING COMMITS PRESERVED!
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
