import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL, URL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { DeliveryRuntime, digest, ErrorDebouncer, TaskQueue } from '../../reference-runtime/src/index.mjs';
import { AdmissionError, validateAdmission } from './admission.mjs';
import { HttpGatewayClient } from './gateway-client.mjs';
import { createReferenceAdapter } from './adapter.mjs';
import { routeLeaderEvent, runTerminalSessionCleanup } from './leader-router.mjs';

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB safety limit

function safeFileToken(raw) {
  return String(raw ?? 'evt').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64) || 'evt';
}

function timingSafeBearerMatch(header, expectedToken) {
  const actual = Buffer.from(String(header ?? ''), 'utf8');
  const expected = Buffer.from(`Bearer ${expectedToken}`, 'utf8');
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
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
        return rejectBody(err);
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (overflowed) return;
      if (chunks.length === 0) return resolveBody({});
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        err.status = 400;
        rejectBody(err);
      }
    });
    req.on('error', err => {
      if (!overflowed) rejectBody(err);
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

function formatBlockerMessage(task) {
  const b = task.facts?.lastBlocker;
  if (!b) return '';
  const lines = [`\n\n> **阻塞原因**：${b.summary}`, `> **下一步动作**：${b.nextAction}`];
  if (Array.isArray(b.batch) && b.batch.length > 0) {
    lines.push('\n**请一次性确认以下待决项（直接 `@Leader` 回复即可自动唤醒继续）**：');
    for (const q of b.batch) {
      const opts = Array.isArray(q.options) && q.options.length > 0 ? `（选项：${q.options.join(' / ')}）` : '';
      lines.push(`- **${q.id}**：${q.question}${opts} — 推荐：${q.recommendation}`);
    }
  }
  return lines.join('\n');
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

async function writeTerminalMarker(task) {
  await saveEvidenceFile(
    task.spec.root,
    'terminal.json',
    JSON.stringify(
      {
        taskId: task.id,
        status: task.status,
        revision: task.revision,
        terminatedAt: new Date().toISOString(),
      },
      null,
      2,
    ) + '\n',
  );
}

/**
 * Runnable L3 Reference Control Plane Server:
 * - Wires L2 DeliveryRuntime + TaskQueue + ErrorDebouncer + 5-fold Admission + Full 4-way @Leader Router
 * - Persists capture cursor & notification state in SQLite (survives process restarts cleanly)
 * - Broadcasts structured `blocker.batch` clarification prompts & wakes Architect on owner reply
 * - Prevents poison-pill resume loops, uses `timingSafeEqual` auth, sanitizes file tokens, emits structured JSON logs
 */
export function createControlPlaneServer({
  database = ':memory:',
  gateway,
  adapter,
  platformConfig = {},
  tickIntervalMs = 0,
  continuationCloseDelayMs = 1500,
  authToken = '',
  stageTimeouts = undefined,
  logger = null,
}) {
  const runtime = new DeliveryRuntime({
    database,
    gateway,
    adapter,
    ...(stageTimeouts ? { stageTimeouts } : {}),
  });
  const cpStore = new ControlPlaneStateStore(database);
  const queue = new TaskQueue();
  const debouncer = new ErrorDebouncer({ threshold: 2 });
  let tickTimer = null;

  const emitLog = (level, event, fields = {}) => {
    const entry = { ts: new Date().toISOString(), level, event, ...fields };
    if (typeof logger === 'function') logger(entry);
  };

  async function notifyTransitionIfChanged(task) {
    const key = `${task.revision}:${task.status}:${task.stage ?? 'done'}:${task.issue ?? ''}`;
    if (cpStore.getLastState(task.id) === key) return;
    cpStore.setLastState(task.id, key);
    emitLog('info', 'task_transition', { taskId: task.id, revision: task.revision, status: task.status, stage: task.stage, issue: task.issue ?? null });
    if (typeof gateway.sendMessage !== 'function') return;
    try {
      const blockerText = task.status === 'paused' ? formatBlockerMessage(task) : '';
      await gateway.sendMessage({
        idempotencyKey: `status:${task.id}:${task.revision}:${task.sequence}:${key}`,
        botId: task.spec.roles?.leader?.botId ?? 'bot_leader',
        channelId: task.spec.destination,
        format: 'markdown',
        content: `[${task.id}] status=${task.status} stage=${task.stage ?? 'done'}${task.issue ? ` issue=${task.issue}` : ''}${blockerText}`,
      });
    } catch {
      // Non-fatal status broadcast failure; never corrupt L2 state
    }
  }

  async function pollAndRouteLeaderCapture(initialTask) {
    const cap = cpStore.getCapture(initialTask.id);
    if (!cap || cap.cleaned || typeof gateway.pollCapture !== 'function') return;
    const polled = await gateway.pollCapture(cap.captureId, cap.cursor);

    for (const event of polled.events ?? []) {
      // P0-2: Always re-read freshest task state before routing each event
      const task = runtime.task(initialTask.id);
      if (!task || ['completed', 'cancelled'].includes(task.status)) break;

      const leaderBotId = task.spec.roles?.leader?.botId ?? 'bot_leader';
      const architectBotId = task.spec.roles?.architect?.botId ?? 'bot_architect';
      const architectSession = task.spec.sessions?.architect ?? `sess_${task.id}_architect`;
      const route = routeLeaderEvent({ task, event, leaderBotId });

      if (route.action === 'pause') {
        if (task.status === 'active') {
          await runtime.control(task.id, 'pause');
        }
      } else if (route.action === 'resume') {
        // P0-2: Anti-poison-pill guard — never throw task_is_not_paused on an already-active task!
        if (task.status === 'paused') {
          if (route.hint) {
            await saveEvidenceFile(
              task.spec.root,
              'stage-guidance.json',
              JSON.stringify(
                {
                  hint: route.hint,
                  kind: 'resume',
                  revision: task.revision,
                  stage: task.stage,
                  eventId: event.eventId,
                  at: new Date().toISOString(),
                },
                null,
                2,
              ) + '\n',
            );
          }
          await runtime.control(task.id, 'resume');
        } else if (typeof gateway.sendMessage === 'function') {
          await gateway.sendMessage({
            idempotencyKey: `resume-noop:${task.id}:${event.eventId ?? event.cursor}`,
            botId: leaderBotId,
            channelId: task.spec.destination,
            format: 'markdown',
            content: `[${task.id}] 任务当前已在运行中（stage=${task.stage}），无需重复恢复。`,
          });
        }
      } else if (route.action === 'revise') {
        const token = safeFileToken(event.eventId ?? event.cursor);
        const ev = await saveEvidenceFile(
          task.spec.root,
          `evidence/leader-revise-${token}.md`,
          `# Revision Request\n\n${route.instructions}\n`,
        );
        const updatedSpec = {
          ...task.spec,
          feedback: [
            ...(task.spec.feedback ?? []),
            { comment: route.instructions, evidence: ev, actorId: event.senderId },
          ],
        };
        await runtime.revise(task.id, updatedSpec);
      } else if (route.action === 'proxy_architect_qa') {
        // P1-4: Dispatch silent read-only Q&A turn to Architect and relay answer if completed
        let replyText = `已静默转交 Architect 解答（当前审批封存保持有效）：${route.question}`;
        if (typeof gateway.dispatch === 'function') {
          const receipt = await gateway.dispatch({
            target: { botId: architectBotId, sessionId: architectSession },
            options: { idempotencyKey: `qa:${task.id}:${event.eventId}`, visibility: 'silent' },
            prompt: `Read-only approval Q&A from owner (do NOT modify files or unseal approval): ${route.question}`,
            meta: { taskId: task.id, kind: 'proxy_architect_qa', eventId: event.eventId },
          });
          if (receipt?.triggerId && typeof gateway.result === 'function') {
            const qaRes = await gateway.result(receipt.target?.sessionId ?? architectSession, receipt.triggerId);
            if (qaRes?.state === 'completed' && qaRes.answer) {
              replyText = `**Architect 只读答复（审批封存保持有效）**：\n${qaRes.answer}`;
            }
          }
        }
        if (typeof gateway.sendMessage === 'function') {
          await gateway.sendMessage({
            idempotencyKey: `qa:${task.id}:${event.eventId}`,
            botId: leaderBotId,
            channelId: task.spec.destination,
            format: 'markdown',
            content: replyText,
          });
        }
      } else if (route.action === 'discussion_qa') {
        // Disconnect 2: If task is paused waiting on clarification, owner's @Leader reply answers & wakes Architect!
        if (task.status === 'paused' && task.issue === 'blocked:clarification') {
          await saveEvidenceFile(
            task.spec.root,
            'stage-guidance.json',
            JSON.stringify(
              {
                hint: route.question,
                kind: 'clarification_answer',
                revision: task.revision,
                stage: task.stage,
                eventId: event.eventId,
                at: new Date().toISOString(),
              },
              null,
              2,
            ) + '\n',
          );
          await runtime.control(task.id, 'resume');
          if (typeof gateway.sendMessage === 'function') {
            await gateway.sendMessage({
              idempotencyKey: `clarify-ack:${task.id}:${event.eventId ?? event.cursor}`,
              botId: leaderBotId,
              channelId: task.spec.destination,
              format: 'markdown',
              content: `已收到澄清结论并唤醒 ${task.stage} 阶段继续推进。`,
            });
          }
        } else if (typeof gateway.sendMessage === 'function') {
          await gateway.sendMessage({
            idempotencyKey: `qa:${task.id}:${event.eventId}`,
            botId: leaderBotId,
            channelId: task.spec.destination,
            format: 'markdown',
            content: `已记录讨论问题：${route.question}`,
          });
        }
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
   */
  async function processSingleTaskUnlocked(taskId) {
    const t0 = Date.now();
    let task = runtime.task(taskId);
    if (!task) return null;

    if (['completed', 'cancelled'].includes(task.status)) {
      await writeTerminalMarker(task).catch(() => {});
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
        await writeTerminalMarker(task).catch(() => {});
        const cap = cpStore.getCapture(task.id);
        if (cap && !cap.cleaned) {
          await runTerminalSessionCleanup({ task, gateway, captureId: cap.captureId, delayMs: 0 });
          cpStore.upsertCapture({ ...cap, cleaned: true });
        }
      }
      emitLog('info', 'task_tick_ok', { taskId, stage: task.stage, status: task.status, durationMs: Date.now() - t0 });
      return task;
    } catch (err) {
      debouncer.record(taskId, err);
      emitLog('error', 'task_tick_error', { taskId, error: err.message, durationMs: Date.now() - t0 });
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

      if (authToken && !timingSafeBearerMatch(req.headers.authorization, authToken)) {
        return sendJson(res, 401, { error: 'unauthorized' });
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
            await writeTerminalMarker(updated).catch(() => {});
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
      await new Promise(resolveListen => server.listen(port, host, resolveListen));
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
      await new Promise(resolveClose => server.close(resolveClose));
      cpStore.close();
      runtime.close();
    },
  };
}

/**
 * P0-4: Aligned 1:1 with `templates/project-config.example.json` (`repositories[].id` / `localPath`,
 * `allowedTargets`, `envPattern`, `roles`).
 */
export async function loadDeliveryConfig(configPath) {
  if (!configPath) return {};
  const raw = JSON.parse(await readFile(configPath, 'utf8'));
  const roleBots = {};
  for (const [role, binding] of Object.entries(raw.roles ?? {})) {
    if (binding?.botId) roleBots[role] = binding.botId;
  }
  const repoLocalPaths = {};
  const inferredTargets = [];
  for (const repo of raw.repositories ?? []) {
    const repoKey = repo.id ?? repo.name;
    if (repoKey && repo.localPath) repoLocalPaths[repoKey] = repo.localPath;
    if (repo.targetId) inferredTargets.push(repo.targetId);
    else if (repoKey && repoKey.includes('/')) inferredTargets.push(repoKey.split('/').pop());
  }
  const allowedTargets = Array.isArray(raw.allowedTargets)
    ? raw.allowedTargets
    : Array.isArray(raw.deploymentProfiles)
      ? raw.deploymentProfiles.map(p => p.id || p.applicationId).filter(Boolean)
      : inferredTargets.length > 0
        ? inferredTargets
        : undefined;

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

// Standalone daemon entrypoint (P1-6: canonical pathToFileURL check)
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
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
    logger: entry => console.log(JSON.stringify(entry)),
  });

  const info = await cp.listen(port, host);
  console.log(
    JSON.stringify({
      ts: new Date().toISOString(),
      level: 'info',
      event: 'control_plane_started',
      listenUrl: `http://${host}:${info.port}`,
      platformId,
      database,
      gatewayUrl,
      allowMockVerifiers,
    }),
  );
}
