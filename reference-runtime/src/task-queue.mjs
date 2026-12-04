/**
 * Per-task serialized, cross-task concurrent scheduler + 2-tick transient error debouncer.
 * Prevents slow I/O in one group from starving other groups while guaranteeing
 * strict ordering within a single task or global admission critical section.
 */

const TRANSIENT_PATTERN =
  /\b(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|EPIPE|UND_ERR_CONNECT_TIMEOUT|502|503|504)\b|socket hang up|fetch failed|network timeout/i;

export function isTransientTransportError(error) {
  const text = `${error?.code ?? ''} ${error?.message ?? ''} ${String(error ?? '')}`;
  return TRANSIENT_PATTERN.test(text);
}

export class TaskQueue {
  #chains = new Map();
  #ticking = new Set();

  /** Serialize operations sharing the same key (e.g. taskId or ':admission'). */
  run(key, operation) {
    const previous = this.#chains.get(key) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(operation);
    const tail = next.then(
      () => {
        if (this.#chains.get(key) === tail) this.#chains.delete(key);
      },
      () => {
        if (this.#chains.get(key) === tail) this.#chains.delete(key);
      },
    );
    this.#chains.set(key, tail);
    return next;
  }

  /**
   * Launch non-overlapping per-task ticks concurrently across tasks.
   * Note: Terminal tasks (completed/cancelled) are STILL visited once if the caller
   * supplies a cleanup handler so capture bindings are never leaked!
   */
  tick(tasks, handler) {
    const pending = [];
    for (const task of tasks) {
      if (this.#ticking.has(task.id)) continue;
      this.#ticking.add(task.id);
      pending.push(
        this.run(task.id, () => handler(task)).finally(() => {
          this.#ticking.delete(task.id);
        }),
      );
    }
    return pending;
  }
}

/**
 * Suppresses 1-tick transient network blips while surfacing deterministic business errors immediately.
 */
export class ErrorDebouncer {
  #threshold;
  #state = new Map();

  constructor({ threshold = 2 } = {}) {
    this.#threshold = threshold;
  }

  record(taskId, error) {
    const transient = isTransientTransportError(error);
    const prev = this.#state.get(taskId);
    const streak = transient ? (prev?.transient ? prev.streak + 1 : 1) : this.#threshold;
    const entry = {
      code: error?.code ?? error?.message ?? 'unknown_error',
      message: error?.message ?? String(error),
      transient,
      streak,
      at: new Date().toISOString(),
    };
    this.#state.set(taskId, entry);
    return entry;
  }

  clear(taskId) {
    this.#state.delete(taskId);
  }

  visibleError(taskId) {
    const entry = this.#state.get(taskId);
    if (!entry) return null;
    return entry.transient && entry.streak < this.#threshold ? null : entry;
  }
}
