import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';

/**
 * Durable SQLite side-tables for L3 Control Plane metadata (`cp_captures` and `cp_notifications`).
 * Shares the same SQLite WAL database file as L2 `DeliveryStore` so capture cursors,
 * terminal cleanup flags, and transition notifications survive control-plane restarts.
 */
export class ControlPlaneStateStore {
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
    const row = this.#db
      .prepare('SELECT task_id, capture_id, cursor, cleaned FROM cp_captures WHERE task_id = ?')
      .get(taskId);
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

/**
 * Loads `project-config.json` (aligned 1:1 with `templates/project-config.example.json`)
 * into normalized adapter & admission controller options.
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
