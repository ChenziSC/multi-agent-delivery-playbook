/**
 * Reusable Single-Slot Browser File Lock + Per-Request Preview Traffic Routing Helper
 *
 * Prevents concurrent multi-agent tasks from fighting over a shared persistent Chrome profile
 * and injects preview routing headers ONLY for target hosts (never mutating host global proxy).
 */

import fs from 'node:fs/promises';
import path from 'node:path';

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Acquire an exclusive single-slot lock with stale-PID recovery.
 * Always pair with try / finally { await lock.release(); }.
 */
export async function acquireBrowserSlotLock({
  lockPath,
  ownerId,
  leaseMs = 5 * 60 * 1000,
  waitTimeoutMs = 10 * 60 * 1000,
  pollIntervalMs = 2000,
}) {
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + waitTimeoutMs;

  while (Date.now() < deadline) {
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
      return {
        async release() {
          try {
            const current = JSON.parse(await fs.readFile(lockPath, 'utf8'));
            if (current.ownerId === ownerId) {
              await fs.unlink(lockPath);
            }
          } catch {
            // Already released
          }
        },
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      // Reclaim stale lock if holding process died or lease expired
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
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }
  }
  throw new Error(`Timed out waiting for browser slot lock: ${lockPath}`);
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
