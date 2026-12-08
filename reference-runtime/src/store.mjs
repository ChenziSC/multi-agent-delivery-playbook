import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { digest, flowFor } from './evidence.mjs';

const encode = value => JSON.stringify(value);
const decode = value => (value == null ? null : JSON.parse(value));
const check = (ok, code) => {
  if (!ok) throw new Error(code);
};

export const workKey = task => `${task.id}:${task.revision}:${task.sequence}:${task.stage}`;

/**
 * Durable SQLite WAL 3-table state store (tasks, work, operations).
 * Enforces 50 KB task snapshot ceiling, single-consume work transitions,
 * dispatched_at timestamps for stall watchdogs, recoverable human resume budgets,
 * split retry/repair recovery budgets, and idempotent external write ledgers.
 */
export class DeliveryStore {
  #db;

  constructor(file) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.#db = new DatabaseSync(file);
    if (file !== ':memory:') chmodSync(file, 0o600);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS work (
        key TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        stage TEXT NOT NULL,
        actor TEXT NOT NULL,
        request TEXT NOT NULL,
        receipt TEXT,
        result TEXT,
        consumed INTEGER NOT NULL DEFAULT 0,
        dispatched_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS operations (
        task_id TEXT NOT NULL REFERENCES tasks(id),
        key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        request TEXT NOT NULL,
        result TEXT,
        PRIMARY KEY(task_id, key)
      );
    `);
    // Safe forward migration for existing DBs created before dispatched_at existed
    try {
      this.#db.exec('ALTER TABLE work ADD COLUMN dispatched_at INTEGER');
    } catch {
      // Column already exists
    }
  }

  close() {
    this.#db.close();
  }

  #tx(fn) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.#db.exec('COMMIT');
      return result;
    } catch (err) {
      this.#db.exec('ROLLBACK');
      throw err;
    }
  }

  #save(task) {
    const data = encode(task);
    check(Buffer.byteLength(data) <= 50 * 1024, 'task_snapshot_too_large_use_artifact_references');
    this.#db.prepare('UPDATE tasks SET data = ? WHERE id = ?').run(data, task.id);
    return task;
  }

  task(id) {
    return decode(this.#db.prepare('SELECT data FROM tasks WHERE id = ?').get(id)?.data);
  }

  tasks() {
    return this.#db
      .prepare('SELECT data FROM tasks ORDER BY id')
      .all()
      .map(row => decode(row.data));
  }

  work(key) {
    const row = this.#db.prepare('SELECT * FROM work WHERE key = ?').get(key);
    return row
      ? {
          key: row.key,
          taskId: row.task_id,
          stage: row.stage,
          actor: row.actor,
          request: decode(row.request),
          receipt: decode(row.receipt),
          result: decode(row.result),
          consumed: !!row.consumed,
          dispatchedAt: row.dispatched_at ?? null,
        }
      : null;
  }

  create(spec) {
    check(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(spec.id), 'invalid_task_id');
    flowFor(spec.mode);
    return this.#tx(() => {
      check(!this.task(spec.id), 'task_already_exists');
      const task = {
        id: spec.id,
        spec,
        status: 'active',
        revision: 1,
        sequence: 0,
        stage: 'architecture',
        currentWork: null,
        facts: {},
      };
      this.#db.prepare('INSERT INTO tasks(id, data) VALUES (?, ?)').run(task.id, '{}');
      return this.#save(task);
    });
  }

  prepare(id, expectedKey, actor, request) {
    return this.#tx(() => {
      const task = this.task(id);
      check(task?.status === 'active' && workKey(task) === expectedKey, 'task_changed_before_dispatch');
      check(typeof actor === 'string' && actor.length > 0, 'work_actor_required');
      const dispatchKey = request.options?.idempotencyKey ?? request.options?.turnIdempotencyKey;
      check(dispatchKey === expectedKey, 'work_idempotency_key_mismatch');
      const existing = this.work(expectedKey);
      if (existing) {
        check(existing.actor === actor && encode(existing.request) === encode(request), 'work_request_changed');
        return existing;
      }
      this.#db
        .prepare('INSERT INTO work(key, task_id, stage, actor, request) VALUES (?, ?, ?, ?, ?)')
        .run(expectedKey, id, task.stage, actor, encode(request));
      this.#save({ ...task, currentWork: expectedKey });
      return this.work(expectedKey);
    });
  }

  receipt(key, receipt, dispatchedAt = Date.now()) {
    return this.#tx(() => {
      const work = this.work(key);
      check(work && receipt?.sessionId && receipt.triggerId, 'execution_identity_required');
      check(!work.receipt || encode(work.receipt) === encode(receipt), 'execution_identity_changed');
      this.#db
        .prepare('UPDATE work SET receipt = ?, dispatched_at = COALESCE(dispatched_at, ?) WHERE key = ?')
        .run(encode(receipt), dispatchedAt, key);
      return this.work(key);
    });
  }

  result(key, ref) {
    return this.#tx(() => {
      const work = this.work(key);
      check(work && ref?.path && /^[a-f0-9]{64}$/.test(ref.sha256), 'result_reference_required');
      check(!work.result || encode(work.result) === encode(ref), 'work_result_changed');
      this.#db.prepare('UPDATE work SET result = ? WHERE key = ?').run(encode(ref), key);
      return this.work(key);
    });
  }

  consumeWork(key) {
    return this.#tx(() => {
      this.#db.prepare('UPDATE work SET consumed = 1 WHERE key = ?').run(key);
      return this.work(key);
    });
  }

  hold(id, reason, expectedKey) {
    return this.#tx(() => {
      const task = this.task(id);
      if (task?.status !== 'active' || (expectedKey && task.currentWork !== expectedKey)) return task;
      return this.#save({ ...task, status: 'paused', pauseOrigin: 'system', issue: reason });
    });
  }

  recover(key, { reason, nextStage, facts, limit, kind = 'retry' }) {
    return this.#tx(() => {
      const work = this.work(key);
      check(work?.result, 'original_result_required');
      const task = this.task(work.taskId);
      if (task.status !== 'active' || task.currentWork !== key || work.consumed) return task;
      check(flowFor(task.spec.mode).includes(nextStage), 'invalid_successor');
      const counter = kind === 'repair' ? `repair:${task.stage}` : `retry:${task.stage}`;
      const count = (task.recoveries?.[counter] ?? 0) + 1;
      this.#db.prepare('UPDATE work SET consumed = 1 WHERE key = ?').run(key);
      return this.#save({
        ...task,
        facts,
        stage: nextStage,
        sequence: task.sequence + 1,
        currentWork: null,
        status: count > limit ? 'paused' : 'active',
        pauseOrigin: count > limit ? 'system' : null,
        recoveries: { ...task.recoveries, [counter]: count },
        issue: count > limit ? `recovery_limit:${reason}` : reason,
        lastWork: { key, result: work.result, receipt: work.receipt },
      });
    });
  }

  advance(key, { facts, nextStage, status = 'active', issue = null }) {
    return this.#tx(() => {
      const work = this.work(key);
      check(work?.result, 'original_result_required');
      const task = this.task(work.taskId);
      if (work.consumed || task.status !== 'active' || task.currentWork !== key) return { advanced: false, task };
      check(
        nextStage === null
          ? status === 'completed'
          : flowFor(task.spec.mode).includes(nextStage) &&
              (status === 'active' || (status === 'paused' && nextStage === task.stage && !!issue)),
        'invalid_successor',
      );
      const recoveries = task.recoveries ? { ...task.recoveries } : undefined;
      if (recoveries && status !== 'paused') delete recoveries[`retry:${task.stage}`];
      const next = {
        ...task,
        ...(recoveries ? { recoveries } : {}),
        facts,
        status,
        stage: nextStage,
        sequence: task.sequence + 1,
        currentWork: null,
        issue: null,
        lastWork: null,
      };
      if (status === 'paused') {
        Object.assign(next, {
          issue,
          pauseOrigin: 'system',
          lastWork: { key, result: work.result, receipt: work.receipt },
        });
      }
      this.#save(next);
      this.#db.prepare('UPDATE work SET consumed = 1 WHERE key = ?').run(key);
      return { advanced: true, task: next };
    });
  }

  control(id, action) {
    return this.#tx(() => {
      const task = this.task(id);
      check(task, 'task_not_found');
      check(['pause', 'resume', 'cancel'].includes(action), 'unknown_control');
      if (['completed', 'cancelled'].includes(task.status)) {
        check(action === 'cancel' && task.status === 'cancelled', 'task_is_terminal');
        return task;
      }
      if (action === 'resume') {
        check(task.status === 'paused', 'task_is_not_paused');
        const next = { ...task, status: 'active', pauseOrigin: null, issue: null, lastWork: null };
        // P0-3: Explicit human resume extends exhausted turn budgets and resets current-stage recovery limits
        if (task.issue === 'turn_budget_exhausted') {
          next.spec = { ...task.spec, maxTurns: Math.max(task.spec.maxTurns ?? 40, task.sequence) + 10 };
        }
        if (task.issue?.startsWith('recovery_limit:') && task.recoveries) {
          next.recoveries = {
            ...task.recoveries,
            [`retry:${task.stage}`]: 0,
            [`repair:${task.stage}`]: 0,
          };
        }
        // Explicit human resume unlocks dispatch_unknown or stage_timeout work items with a fresh sequence key
        if ((task.issue === 'dispatch_unknown' || task.issue?.startsWith('stage_timeout:')) && task.currentWork) {
          const work = this.work(task.currentWork);
          if (work && !work.consumed) {
            this.#db.prepare('UPDATE work SET consumed = 1 WHERE key = ?').run(work.key);
            next.sequence = task.sequence + 1;
            next.currentWork = null;
          }
        }
        return this.#save(next);
      }
      return this.#save({
        ...task,
        status: action === 'cancel' ? 'cancelled' : 'paused',
        pauseOrigin: action === 'pause' ? 'user' : null,
      });
    });
  }

  revise(id, spec) {
    return this.#tx(() => {
      const task = this.task(id);
      check(task && !['completed', 'cancelled'].includes(task.status), 'task_is_terminal');
      check(spec.id === id && spec.mode === task.spec.mode && spec.platformId === task.spec.platformId, 'task_identity_changed');
      if (task.currentWork) {
        this.#db.prepare('UPDATE work SET consumed = 1 WHERE key = ?').run(task.currentWork);
      }
      // P0-1: Always restore active status on revision so the new revision runs immediately!
      return this.#save({
        ...task,
        spec,
        status: 'active',
        pauseOrigin: null,
        revision: task.revision + 1,
        sequence: 0,
        stage: 'architecture',
        currentWork: null,
        facts: {},
        issue: null,
        lastWork: null,
        recoveries: {},
      });
    });
  }

  operation(id, key) {
    const row = this.#db.prepare('SELECT * FROM operations WHERE task_id = ? AND key = ?').get(id, key);
    return row
      ? { request: decode(row.request), result: decode(row.result), state: row.result === null ? 'unknown' : 'known' }
      : null;
  }

  beginOperation(id, key, request, expectedWorkKey) {
    return this.#tx(() => {
      const task = this.task(id);
      check(task?.status === 'active', 'task_not_active');
      check(expectedWorkKey && task.currentWork === expectedWorkKey, 'operation_work_is_stale');
      check(typeof key === 'string' && key.length > 0, 'operation_key_required');
      const requestJson = encode(request);
      const existing = this.#db.prepare('SELECT request_hash FROM operations WHERE task_id = ? AND key = ?').get(id, key);
      if (existing) {
        check(existing.request_hash === digest(requestJson), 'operation_request_changed');
        return { created: false, operation: this.operation(id, key) };
      }
      this.#db
        .prepare('INSERT INTO operations(task_id, key, request_hash, request) VALUES (?, ?, ?, ?)')
        .run(id, key, digest(requestJson), requestJson);
      return { created: true, operation: this.operation(id, key) };
    });
  }

  confirmOperation(id, key, result) {
    return this.#tx(() => {
      const op = this.operation(id, key);
      check(op && result !== null && result !== undefined, 'operation_receipt_required');
      check(op.state === 'unknown' || encode(op.result) === encode(result), 'operation_receipt_changed');
      this.#db.prepare('UPDATE operations SET result = ? WHERE task_id = ? AND key = ?').run(encode(result), id, key);
      return this.operation(id, key);
    });
  }
}
