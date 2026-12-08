import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { URL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { DeliveryRuntime, digest, ErrorDebouncer, TaskQueue } from '../../reference-runtime/src/index.mjs';
import { AdmissionError, validateAdmission } from './admission.mjs';
import { HttpGatewayClient } from './gateway-client.mjs';
import { createReferenceAdapter } from './adapter.mjs';
import { routeLeaderEvent, runTerminalSessionCleanup } from './leader-router.mjs';

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB safety limit

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let overflowed = false;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        overflowed = true;
        req.destroy();
        const err = new Error('request_body_too_large');
        err.status = 413;
        return reject(err);
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (overflowed) return;
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        err.status = 400;
        reject(err);
      }
    });
    req.on('error', err => {
      if (!overflowed) reject(err);
    });
  });
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

class ControlPlaneStateStore {
  #db;

  constructor(database) {
    this.#db = new DatabaseSync(database);
    if (database !== ':memory:') {
      this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    }
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS cp_captures (
        task_id TEXT PRIMARY KEY,
        capture_id TEXT NOT NULL,
        cursor TEXT NOT NULL DEFAULT '0',
        cleaned INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS cp_notifications (
        task_id TEXT PRIMARY KEY,
        last_state TEXT NOT NULL
      );
    `);
  }

  close() {
    this.#db.close();
  }

  getCapture(taskId) {
    const row = this.#db.prepare('SELECT task_id, capture_id, cursor, cleaned FROM cp_captures WHERE task_id = ?').get(taskId);
    if (!row) return null;
    return { taskId: row.task_id, captureId: row.capture_id, cursor: row.cursor, cleaned: Boolean(row.cleaned) };
  }

  upsertCapture({ taskId, captureId, cursor = '0', cleaned = false }) {
    this.#db
      .prepare(
        `INSERT INTO cp_captures (task_id, capture_id, cursor, cleaned) VALUES (?, ?, ?, ?)
         ON CONFLICT(task_id) DO UPDATE SET capture_id = excluded.capture_id, cursor = excluded.cursor, cleaned = excluded.cleaned`,
      )
      .run(taskId, captureId, String(cursor), cleaned ? 1 : 0);
  }

  getLastState(taskId) {
    const row = this.#db.prepare('SELECT last_state FROM cp_notifications WHERE task_id = ?').get(taskId);
    return row?.last_state ?? null;
  }

  setLastState(taskId, lastState) {
    this.#db
      .prepare(
        `INSERT INTO cp_notifications (task_id, last_state) VALUES (?, ?)
         ON CONFLICT(task_id) DO UPDATE SET last_state = excluded.last_state`,
      )
      .run(taskId, lastState);
  }
}

async function saveEvidenceFile(taskRoot, relPath, content) {
  const full = join(taskRoot, relPath);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content, 'utf8');
  return { path: relPath, sha256: digest(content) };
}

/**
 * Runnable L3 Reference Control Plane Server:
 * - Wires L2 DeliveryRuntime + TaskQueue + ErrorDebouncer + 5-fold Admission + Full 4-way @Leader Router
 * - Persists capture cursor & notification state in SQLite (survives process restarts cleanly)
 * - Enforces optional Bearer token auth (`authToken`) & 1 MiB body limit
 * - Lock-safe `tickAll()` without TaskQueue re-entrancy deadlock
 */
export function createControlPlaneServer({
  database = ':memory:',
  gateway,
  adapter,
  platformConfig = {},
  tickIntervalMs = 0,
  continuationCloseDelayMs = 1500,
  authToken = '',
}) {
  const runtime = new DeliveryRuntime({ database, gateway, adapter });
  const cpStore = new ControlPlaneStateStore(database);
  const queue = new TaskQueue();
  const debouncer = new ErrorDebouncer({ threshold: 2 });
  let tickTimer = null;

  async function notifyTransitionIfChanged(task) {
    const key = `${task.status}:${task.stage ?? 'done'}:${task.issue ?? ''}`;
    if (cpStore.getLastState(task.id) === key) return;
    cpStore.setLastState(task.id, key);
    if (typeof gateway.sendMessage !== 'function') return;
    try {
      await gateway.sendMessage({
        idempotencyKey: `status:${task.id}:${task.revision}:${task.sequence}:${key}`,
        botId: task.spec.roles?.leader?.botId ?? 'bot_leader',
        channelId: task.spec.destination,
        format: 'markdown',
        content: `[${task.id}] status=${task.status} stage=${task.stage ?? 'done'}${task.issue ? ` issue=${task.issue}` : ''}`,
      });
    } catch {
      // Non-fatal status broadcast failure; never corrupt L2 state
    }
  }

  async function pollAndRouteLeaderCapture(task) {
    const cap = cpStore.getCapture(task.id);
    if (!cap || cap.cleaned || typeof gateway.pollCapture !== 'function') return;
    const polled = await gateway.pollCapture(cap.captureId, cap.cursor);
    const leaderBotId = task.spec.roles?.leader?.botId ?? 'bot_leader';
    const architectBotId = task.spec.roles?.architect?.botId ?? 'bot_architect';
    const architectSession = task.spec.sessions?.architect ?? `sess_${task.id}_architect`;

    for (const event of polled.events ?? []) {
      const route = routeLeaderEvent({ task, event, leaderBotId });
      if (route.action === 'pause') {
        await runtime.control(task.id, 'pause');
      } else if (route.action === 'resume') {
        if (route.hint) {
          await saveEvidenceFile(
            task.spec.root,
            'stage-guidance.json',
            JSON.stringify({ hint: route.hint, eventId: event.eventId, at: new Date().toISOString() }, null, 2) + '\n',
          );
        }
        await runtime.control(task.id, 'resume');
      } else if (route.action === 'revise') {
        const current = runtime.task(task.id);
        const ev = await saveEvidenceFile(
          current.spec.root,
          `evidence/leader-revise-${event.eventId ?? event.cursor}.md`,
          `# Revision Request\n\n${route.instructions}\n`,
        );
        const updatedSpec = {
          ...current.spec,
          feedback: [
            ...(current.spec.feedback ?? []),
            { comment: route.instructions, evidence: ev, actorId: event.senderId },
          ],
        };
        await runtime.revise(task.id, updatedSpec);
      } else if (route.action === 'proxy_architect_qa') {
        // Dispatch a real silent read-only Q&A turn to Architect without touching approval seal
        if (typeof gateway.dispatch === 'function') {
          await gateway.dispatch({
            target: { botId: architectBotId, sessionId: architectSession },
            options: { idempotencyKey: `qa:${task.id}:${event.eventId}`, visibility: 'silent' },
            prompt: `Read-only approval Q&A from owner (do NOT modify files or unseal approval): ${route.question}`,
            meta: { taskId: task.id, kind: 'proxy_architect_qa', eventId: event.eventId },
          });
        }
        if (typeof gateway.sendMessage === 'function') {
          await gateway.sendMessage({
            idempotencyKey: `qa:${task.id}:${event.eventId}`,
            botId: leaderBotId,
            channelId: task.spec.destination,
            format: 'markdown',
            content: `已静默转交 Architect 解答（当前审批封存保持有效）：${route.question}`,
          });
        }
      } else if (route.action === 'discussion_qa' && typeof gateway.sendMessage === 'function') {
        await gateway.sendMessage({
          idempotencyKey: `qa:${task.id}:${event.eventId}`,
          botId: leaderBotId,
          channelId: task.spec.destination,
          format: 'markdown',
          content: `已记录讨论问题：${route.question}`,
        });
      }

      cap.cursor = String(event.cursor);
      cpStore.upsertCapture(cap);
      if (typeof gateway.ackCapture === 'function') {
        await gateway.ackCapture(cap.captureId, cap.cursor);
      }
    }
  }

  /**
   * Unlocked per-task tick body — MUST only be called while already holding `queue.run(taskId, ...)`.
   * Prevents P0-1 re-entrant deadlock when invoked from `queue.tick()` inside `tickAll()`.
   */
  async function processSingleTaskUnlocked(taskId) {
    let task = runtime.task(taskId);
    if (!task) return null;

    // Pitfall #3: Always visit terminal tasks once to guarantee capture unbind (survives restart via cpStore)
    if (['completed', 'cancelled'].includes(task.status)) {
      const cap = cpStore.getCapture(task.id);
      if (cap && !cap.cleaned) {
        await runTerminalSessionCleanup({ task, gateway, captureId: cap.captureId, delayMs: 0 });
        cpStore.upsertCapture({ ...cap, cleaned: true });
      }
      await notifyTransitionIfChanged(task);
      return task;
    }

    try {
      await pollAndRouteLeaderCapture(task);
      task = await runtime.tick(taskId);
      debouncer.clear(taskId);
      await notifyTransitionIfChanged(task);
      if (['completed', 'cancelled'].includes(task.status)) {
        const cap = cpStore.getCapture(task.id);
        if (cap && !cap.cleaned) {
          await runTerminalSessionCleanup({ task, gateway, captureId: cap.captureId, delayMs: 0 });
          cpStore.upsertCapture({ ...cap, cleaned: true });
        }
      }
      return task;
    } catch (err) {
      debouncer.record(taskId, err);
      const visible = debouncer.visibleError(taskId);
      if (visible && typeof gateway.sendMessage === 'function') {
        await gateway
          .sendMessage({
            idempotencyKey: `err:${taskId}:${visible.at}`,
            botId: task.spec.roles?.leader?.botId ?? 'bot_leader',
            channelId: task.spec.destination,
            format: 'markdown',
            content: `⚠️ [${taskId}] 调度异常（连续 ${visible.streak} 次）：${visible.message}`,
          })
          .catch(() => {});
      }
      throw err;
    }
  }

  async function processSingleTask(taskId) {
    return queue.run(taskId, () => processSingleTaskUnlocked(taskId));
  }

  async function tickAll() {
    const all = runtime.tasks();
    const jobs = queue.tick(all, async task => {
      try {
        await processSingleTaskUnlocked(task.id);
      } catch {
        // Recorded & debounced per task
      }
    });
    await Promise.all(jobs);
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const path = url.pathname;
      const method = req.method;

      if (method === 'GET' && path === '/healthz') {
        return sendJson(res, 200, {
          ok: true,
          platformId: adapter.platformId,
          taskCount: runtime.tasks().length,
        });
      }

      // Optional Bearer token authentication for all /api/* routes
      if (authToken) {
        const header = req.headers.authorization || '';
        if (header !== `Bearer ${authToken}`) {
          return sendJson(res, 401, { error: 'unauthorized' });
        }
      }

      if (method === 'GET' && path === '/api/tasks') {
        return sendJson(res, 200, { tasks: runtime.tasks() });
      }

      if (method === 'POST' && path === '/api/tasks') {
        const spec = await readJsonBody(req);
        const created = await queue.run(':admission', async () => {
          await validateAdmission(spec, runtime.tasks(), platformConfig);
          const task = await runtime.create(spec);
          const captureId = spec.captures?.[0]?.captureId ?? `cap_${task.id}`;
          if (typeof gateway.openCapture === 'function') {
            await gateway.openCapture({
              captureId,
              channelId: spec.destination,
              botId: spec.roles?.leader?.botId ?? 'bot_leader',
              filter: { includeMentionsOf: [spec.roles?.leader?.botId ?? 'bot_leader'], excludeBotSenders: true },
            });
            cpStore.upsertCapture({ taskId: task.id, captureId, cursor: '0', cleaned: false });
          }
          await notifyTransitionIfChanged(task);
          return task;
        });
        return sendJson(res, 201, created);
      }

      let m = path.match(/^\/api\/tasks\/([^/]+)$/);
      if (method === 'GET' && m) {
        const task = runtime.task(decodeURIComponent(m[1]));
        if (!task) return sendJson(res, 404, { error: 'task_not_found' });
        return sendJson(res, 200, { task, visibleError: debouncer.visibleError(task.id) });
      }

      m = path.match(/^\/api\/tasks\/([^/]+)\/tick$/);
      if (method === 'POST' && m) {
        const task = await processSingleTask(decodeURIComponent(m[1]));
        if (!task) return sendJson(res, 404, { error: 'task_not_found' });
        return sendJson(res, 200, task);
      }

      m = path.match(/^\/api\/tasks\/([^/]+)\/(pause|resume|cancel)$/);
      if (method === 'POST' && m) {
        const taskId = decodeURIComponent(m[1]);
        const action = m[2];
        const task = await queue.run(taskId, async () => {
          const updated = await runtime.control(taskId, action);
          if (action === 'cancel') {
            const cap = cpStore.getCapture(taskId);
            if (cap && !cap.cleaned) {
              await runTerminalSessionCleanup({ task: updated, gateway, captureId: cap.captureId, delayMs: 0 });
              cpStore.upsertCapture({ ...cap, cleaned: true });
            }
          }
          await notifyTransitionIfChanged(updated);
          return updated;
        });
        return sendJson(res, 200, task);
      }

      m = path.match(/^\/api\/tasks\/([^/]+)\/revise$/);
      if (method === 'POST' && m) {
        const taskId = decodeURIComponent(m[1]);
        const newSpec = await readJsonBody(req);
        const updated = await queue.run(taskId, () => runtime.revise(taskId, newSpec));
        await notifyTransitionIfChanged(updated);
        return sendJson(res, 200, updated);
      }

      m = path.match(/^\/api\/tasks\/([^/]+)\/continue$/);
      if (method === 'POST' && m) {
        const taskId = decodeURIComponent(m[1]);
        const task = runtime.task(taskId);
        if (!task) return sendJson(res, 404, { error: 'task_not_found' });
        if (!['completed', 'cancelled'].includes(task.status)) {
          return sendJson(res, 409, { error: 'task_must_be_terminal_before_continue' });
        }
        const cap = cpStore.getCapture(taskId);
        const cleanup = await runTerminalSessionCleanup({
          task,
          gateway,
          captureId: cap?.captureId,
          delayMs: continuationCloseDelayMs,
        });
        if (cap) cpStore.upsertCapture({ ...cap, cleaned: true });
        return sendJson(res, 202, {
          readyForNewTask: true,
          captureUnbound: cleanup.captureUnbound,
          asyncSessionCloseScheduled: true,
        });
      }

      return sendJson(res, 404, { error: 'not_found', path });
    } catch (err) {
      if (err instanceof AdmissionError) {
        return sendJson(res, 409, { error: err.code, message: err.message });
      }
      if (err.status) {
        return sendJson(res, err.status, { error: err.message });
      }
      return sendJson(res, 500, { error: err.code ?? 'internal_error', message: err.message });
    }
  });

  return {
    server,
    runtime,
    queue,
    debouncer,
    processSingleTask,
    tickAll,
    async listen(port = 18790, host = process.env.CONTROL_PLANE_HOST ?? '127.0.0.1') {
      await new Promise(resolve => server.listen(port, host, resolve));
      if (tickIntervalMs > 0) {
        tickTimer = setInterval(() => {
          tickAll().catch(() => {});
        }, tickIntervalMs);
        tickTimer.unref();
      }
      const addr = server.address();
      return { port: addr.port, host, baseUrl: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${addr.port}` };
    },
    async close() {
      if (tickTimer) clearInterval(tickTimer);
      await new Promise(resolve => server.close(resolve));
      cpStore.close();
      runtime.close();
    },
  };
}

export async function loadDeliveryConfig(configPath) {
  if (!configPath) return {};
  const raw = JSON.parse(await readFile(configPath, 'utf8'));
  const roleBots = {};
  for (const [role, binding] of Object.entries(raw.roles ?? {})) {
    if (binding?.botId) roleBots[role] = binding.botId;
  }
  const repoLocalPaths = {};
  for (const repo of raw.repositories ?? []) {
    if (repo.name && repo.localPath) repoLocalPaths[repo.name] = repo.localPath;
  }
  const allowedTargets = Array.isArray(raw.deploymentProfiles)
    ? raw.deploymentProfiles.map(p => p.id || p.applicationId).filter(Boolean)
    : raw.allowedTargets;
  return {
    raw,
    platformId: raw.platformId,
    roleBots: Object.keys(roleBots).length > 0 ? roleBots : undefined,
    repoLocalPaths,
    platformConfig: {
      roles: raw.roles,
      envPattern: raw.envPattern,
      allowedTargets,
    },
  };
}

// Standalone daemon entrypoint when run via `node reference-control-plane/src/server.mjs`
if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.CONTROL_PLANE_PORT ?? '18790');
  const host = process.env.CONTROL_PLANE_HOST ?? '127.0.0.1';
  const database = process.env.DELIVERY_DB_PATH ?? ':memory:';
  const gatewayUrl = process.env.GATEWAY_BASE_URL ?? 'http://127.0.0.1:18780';
  const configPath = process.env.DELIVERY_CONFIG_PATH ?? '';
  const tickIntervalMs = Number(process.env.TICK_INTERVAL_MS ?? '3000');
  const authToken = process.env.CONTROL_PLANE_TOKEN ?? '';
  const allowMockVerifiers = process.env.ALLOW_MOCK_VERIFIERS === 'true';

  const loaded = await loadDeliveryConfig(configPath);
  const platformId = loaded.platformId ?? process.env.PLATFORM_ID ?? 'acme-reference';
  const gateway = new HttpGatewayClient({ baseUrl: gatewayUrl });
  const adapter = createReferenceAdapter({
    platformId,
    gateway,
    ...(loaded.roleBots ? { roleBots: loaded.roleBots } : {}),
    repoLocalPaths: loaded.repoLocalPaths ?? {},
    allowMockVerifiers,
  });
  const cp = createControlPlaneServer({
    database,
    gateway,
    adapter,
    platformConfig: loaded.platformConfig ?? {},
    tickIntervalMs,
    authToken,
  });

  const info = await cp.listen(port, host);
  console.log(
    `L3 Reference Control Plane listening on http://${host}:${info.port} (platform=${platformId}, db=${database}, gateway=${gatewayUrl}, mockVerifiers=${allowMockVerifiers})`,
  );
}
