/**
 * Reusable Multi-Slot Trusted Browser Pool (default) + Single-Slot Quick-Switch Lock
 * + Per-Request Preview Traffic Routing Helper.
 *
 * - Default (mode='pool'): schedules across multiple isolated persistent Chrome slots
 *   (independent X11 Display, independent user-data-dir, 1:1 bound account, cooldown failover,
 *   strictSlot fail-fast, and anti-deadlock guard).
 * - Quick-switch to single-slot fallback: set BROWSER_POOL_MODE=single or browser-pool.json mode='single'.
 */

import fs from 'node:fs/promises';
import path from 'node:path';

const activeProcessLocks = new Set();

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function loadBrowserPool({ poolConfigPath, poolMode = process.env.BROWSER_POOL_MODE || '' } = {}) {
  if (String(poolMode).trim().toLowerCase() === 'single' || !poolConfigPath) {
    return { mode: 'single', slots: [] };
  }
  try {
    const raw = JSON.parse(await fs.readFile(poolConfigPath, 'utf8'));
    if (String(raw?.mode || '').toLowerCase() === 'single') return { mode: 'single', slots: [] };
    const slots = (raw?.slots || [])
      .filter((s) => s && s.enabled !== false && s.id && s.lockPath && s.cdpEndpoint)
      .sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100));
    return slots.length > 0 ? { mode: 'pool', ...raw, slots } : { mode: 'single', slots: [] };
  } catch {
    return { mode: 'single', slots: [] };
  }
}

async function tryAcquireLockOnce(lockPath, ownerId, leaseMs) {
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  for (let i = 0; i < 2; i += 1) {
    const payload = JSON.stringify({
      pid: process.pid,
      ownerId,
      acquiredAt: new Date().toISOString(),
      expiresAt: Date.now() + leaseMs,
    });
    try {
      const handle = await fs.open(lockPath, 'wx');
      await handle.writeFile(payload, 'utf8');
      await handle.close();
      activeProcessLocks.add(lockPath);
      return {
        lockPath,
        async release() {
          activeProcessLocks.delete(lockPath);
          try {
            const current = JSON.parse(await fs.readFile(lockPath, 'utf8'));
            if (current.ownerId === ownerId) await fs.unlink(lockPath);
          } catch {}
        },
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const existing = JSON.parse(await fs.readFile(lockPath, 'utf8'));
        const expired = Date.now() > Number(existing.expiresAt || 0);
        const dead = existing.pid && !isPidAlive(Number(existing.pid));
        if (expired || dead) {
          await fs.unlink(lockPath).catch(() => {});
          continue;
        }
      } catch {
        await fs.unlink(lockPath).catch(() => {});
        continue;
      }
      return null;
    }
  }
  return null;
}

/**
 * Acquire an exclusive slot lock (supports both multi-slot pool and single-slot fallback).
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
  isSlotCooledDown = async () => false,
}) {
  if (activeProcessLocks.size > 0) {
    throw new Error(`nested_browser_slot_lock_forbidden:${[...activeProcessLocks].join(',')}`);
  }
  const candidates =
    poolConfig?.mode === 'pool'
      ? poolConfig.slots.filter((s) => (!strictSlot || !preferredSlot ? true : s.id === preferredSlot))
      : [{ id: 'slot-0', lockPath, cdpEndpoint: 'http://127.0.0.1:9222' }];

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
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }
  throw new Error(`Timed out waiting for browser slot lock`);
}

/**
 * Attach per-request preview routing headers on a Playwright BrowserContext
 * strictly scoped to allowed target hosts (avoiding leaking headers to third-party origins).
 */
export async function attachScopedPreviewRouting(context, { allowedHosts, routingHeaders }) {
  const hostSet = new Set(allowedHosts);
  await context.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (hostSet.has(url.host)) {
      await route.continue({
        headers: {
          ...req.headers(),
          ...routingHeaders,
        },
      });
    } else {
      await route.continue();
    }
  });
}
