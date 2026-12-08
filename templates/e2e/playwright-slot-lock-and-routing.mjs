/**
 * Multi-Slot Trusted Chrome Pool Lock, Cooldown/Throttle State, Sticky Slot,
 * Account UID Guard, and Scoped Preview Traffic Routing (zero external dependencies).
 *
 * Supports:
 * - Default recommended mode: Multi-Slot Pool (`BROWSER_POOL_MODE=pool`, slots on 9223/9224...)
 * - 1-second fallback mode: Single-Slot (`BROWSER_POOL_MODE=single`, 9222)
 * - Persistent file-backed auth cooldown (prevents auth storms during manual login recovery)
 * - Global 30s login throttle lock (serialized cross-slot login rate limit)
 * - Sticky slot affinity (`browser-slot.json`) for multi-step write tasks
 * - Strict account UID verification & scoped Playwright request-header routing
 */

import fs from 'node:fs/promises';
import path from 'node:path';

const activeProcessLocks = new Set();

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function readJsonSafe(filePath, fallback = null) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

async function atomicWriteJson(filePath, value) {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  await fs.writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  await fs.rename(tmp, filePath);
}

/** Resolve browser pool mode & config with 1-second BROWSER_POOL_MODE=single quick switch. */
export async function loadBrowserPoolConfig({ poolConfigPath, legacyCdpPort = 9222, legacyLockPath }) {
  const modeOverride = (process.env.BROWSER_POOL_MODE || '').toLowerCase();
  if (modeOverride === 'single' || !poolConfigPath) {
    return {
      mode: 'single',
      slots: [{ id: 'slot-0', cdpEndpoint: `http://127.0.0.1:${legacyCdpPort}`, lockPath: legacyLockPath }],
    };
  }
  const raw = await readJsonSafe(poolConfigPath);
  if (!raw || !Array.isArray(raw.slots) || raw.slots.length === 0) {
    return {
      mode: 'single',
      slots: [{ id: 'slot-0', cdpEndpoint: `http://127.0.0.1:${legacyCdpPort}`, lockPath: legacyLockPath }],
    };
  }
  const slots = raw.slots.map(s => ({
    ...s,
    cdpEndpoint: s.cdpEndpoint || `http://127.0.0.1:${s.cdpPort}`,
    lockPath: s.lockPath || path.join(raw.stateDir || '/tmp', `${s.id}.lock`),
  }));
  return { ...raw, mode: modeOverride || raw.mode || 'pool', slots };
}

/** Mark a slot in file-backed auth cooldown after interactive CAPTCHA/MFA/2FA block. */
export async function markSlotCooldown(cooldownStatePath, slotId, { cooldownMs = 600_000, reason = 'manual_auth_required' } = {}) {
  const state = (await readJsonSafe(cooldownStatePath, {})) || {};
  state[slotId] = {
    until: Date.now() + cooldownMs,
    reason,
    updatedAt: new Date().toISOString(),
  };
  await atomicWriteJson(cooldownStatePath, state);
  return state[slotId];
}

/** Clear slot cooldown once human or auto-login restores healthy session. */
export async function clearSlotCooldown(cooldownStatePath, slotId) {
  const state = (await readJsonSafe(cooldownStatePath, {})) || {};
  delete state[slotId];
  await atomicWriteJson(cooldownStatePath, state);
}

/** Real file-backed cooldown checker used by acquireBrowserSlotLock(). */
export async function isSlotCooledDownFromFile(cooldownStatePath, slotId, now = Date.now()) {
  if (!cooldownStatePath) return false;
  const state = await readJsonSafe(cooldownStatePath, {});
  const entry = state?.[slotId];
  return Boolean(entry && typeof entry.until === 'number' && entry.until > now);
}

/** Global serialized login throttle lock (prevents concurrent login bursts across slots). */
export async function withGlobalLoginThrottle(
  { loginGlobalLockPath, throttleMs = 30_000, ownerId = `pid-${process.pid}`, waitTimeoutMs = 120_000 },
  fn,
) {
  const lease = await acquireExclusiveFileLock(loginGlobalLockPath, {
    ownerId,
    leaseMs: Math.max(throttleMs * 2, 60_000),
    waitTimeoutMs,
  });
  try {
    const metaPath = `${loginGlobalLockPath}.last`;
    const last = await readJsonSafe(metaPath, { at: 0 });
    const waitMs = (last?.at ?? 0) + throttleMs - Date.now();
    if (waitMs > 0) await new Promise(r => setTimeout(r, waitMs));
    const result = await fn();
    await atomicWriteJson(metaPath, { at: Date.now(), ownerId });
    return result;
  } finally {
    await lease.release();
  }
}

/** Sticky slot persistence for write-heavy tasks (`<task.root>/browser-slot.json`). */
export async function readStickySlot(taskRoot) {
  return readJsonSafe(path.join(taskRoot, 'browser-slot.json'), null);
}

export async function writeStickySlot(taskRoot, { slotId, accountUid, cdpEndpoint }) {
  const record = { slotId, accountUid, cdpEndpoint, boundAt: new Date().toISOString() };
  await atomicWriteJson(path.join(taskRoot, 'browser-slot.json'), record);
  return record;
}

/** Strict account UID verification guard (prevents cross-account write contamination). */
export function assertStrictAccountMatch({ expectedUid, actualUid, strictAccount = true, slotId }) {
  if (!strictAccount || !expectedUid) return true;
  if (!actualUid || String(actualUid) !== String(expectedUid)) {
    throw new Error(`strict_account_uid_mismatch:${slotId}:expected=${expectedUid}:actual=${actualUid ?? 'none'}`);
  }
  return true;
}

async function tryAcquireLockOnce(lockPath, ownerId, leaseMs) {
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  const now = Date.now();
  const payload = JSON.stringify({ ownerId, pid: process.pid, acquiredAt: now, expiresAt: now + leaseMs });

  try {
    const handle = await fs.open(lockPath, 'wx', 0o600);
    await handle.writeFile(payload, 'utf8');
    await handle.close();
    activeProcessLocks.add(lockPath);
    return {
      lockPath,
      async release() {
        activeProcessLocks.delete(lockPath);
        await fs.unlink(lockPath).catch(() => {});
      },
    };
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    try {
      const existing = JSON.parse(await fs.readFile(lockPath, 'utf8'));
      const expired = typeof existing.expiresAt === 'number' && existing.expiresAt < Date.now();
      const deadOwner = !isPidAlive(existing.pid);
      if (expired || deadOwner) {
        await fs.unlink(lockPath).catch(() => {});
      }
    } catch {
      await fs.unlink(lockPath).catch(() => {});
    }
    return null;
  }
}

async function acquireExclusiveFileLock(lockPath, { ownerId, leaseMs, waitTimeoutMs, pollIntervalMs = 250 }) {
  const deadline = Date.now() + waitTimeoutMs;
  while (Date.now() < deadline) {
    const lock = await tryAcquireLockOnce(lockPath, ownerId, leaseMs);
    if (lock) return lock;
    await new Promise(r => setTimeout(r, pollIntervalMs));
  }
  throw new Error(`Timed out waiting for file lock: ${lockPath}`);
}

/**
 * Acquire an exclusive slot lock (supports multi-slot pool, sticky slot, file-backed cooldown, and single-slot fallback).
 * Always pair with try / finally { await lease.release(); }.
 */
export async function acquireBrowserSlotLock({
  lockPath,
  poolConfig = null,
  preferredSlot = '',
  strictSlot = false,
  ownerId,
  leaseMs = 5 * 60 * 1000,
  waitTimeoutMs = 10 * 60 * 1000,
  pollIntervalMs = 2000,
  cooldownStatePath = poolConfig?.cooldownStatePath || '',
  isSlotCooledDown = slot => isSlotCooledDownFromFile(cooldownStatePath, slot.id),
}) {
  if (activeProcessLocks.has(lockPath) || (poolConfig?.slots ?? []).some(s => activeProcessLocks.has(s.lockPath))) {
    throw new Error(`nested_browser_slot_lock_forbidden:${[...activeProcessLocks].join(',')}`);
  }

  let candidates =
    poolConfig?.mode === 'pool'
      ? poolConfig.slots.filter(s => (!strictSlot || !preferredSlot ? true : s.id === preferredSlot))
      : [{ id: 'slot-0', lockPath, cdpEndpoint: 'http://127.0.0.1:9222' }];

  // Prioritize preferredSlot first when non-strict
  if (preferredSlot && !strictSlot) {
    candidates = [...candidates].sort((a, b) => (a.id === preferredSlot ? -1 : b.id === preferredSlot ? 1 : 0));
  }

  const deadline = Date.now() + waitTimeoutMs;
  while (Date.now() < deadline) {
    let healthy = 0;
    for (const slot of candidates) {
      if (await isSlotCooledDown(slot)) continue;
      healthy += 1;
      const lock = await tryAcquireLockOnce(slot.lockPath, ownerId, leaseMs);
      if (lock) return { slot, ...lock };
    }
    if (healthy === 0) {
      throw new Error(strictSlot ? `browser_slot_needs_human_auth:${preferredSlot}` : 'browser_pool_all_slots_unavailable');
    }
    await new Promise(r => setTimeout(r, pollIntervalMs));
  }
  throw new Error(`Timed out waiting for browser slot lock`);
}

/**
 * Attach per-request preview routing headers on a Playwright BrowserContext
 * strictly scoped to allowed target hosts (avoiding leaking headers to third-party origins).
 */
export async function attachScopedPreviewRouting(context, { allowedHosts, routingHeaders }) {
  const hostSet = new Set(allowedHosts);
  await context.route('**/*', async route => {
    const req = route.request();
    let host = '';
    try {
      host = new URL(req.url()).host;
    } catch {
      return route.continue();
    }
    if (!hostSet.has(host)) return route.continue();
    return route.continue({
      headers: { ...req.headers(), ...routingHeaders },
    });
  });
}
