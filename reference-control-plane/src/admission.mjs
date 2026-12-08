import { mkdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export class AdmissionError extends Error {
  constructor(code, message) {
    super(message ? `${code}: ${message}` : code);
    this.name = 'AdmissionError';
    this.code = code;
  }
}

const ACTIVE_STATUSES = new Set(['active', 'paused']);

/**
 * Resolve canonical path even if the leaf directory does not yet exist:
 * walks up to the deepest existing ancestor, calls realpath() on it,
 * and appends the remaining non-existent tail segments.
 * Handles both symlinked $HOME hosts AND detects internal symlink escapes.
 */
export async function resolveCanonicalPath(targetPath) {
  const abs = resolve(targetPath);
  const tail = [];
  let cursor = abs;
  while (true) {
    try {
      const real = await realpath(cursor);
      return tail.length > 0 ? join(real, ...tail.reverse()) : real;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      const parent = dirname(cursor);
      if (parent === cursor) return abs;
      tail.push(cursor.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
      cursor = parent;
    }
  }
}

/**
 * 5-Fold Concurrency & Isolation Admission Controller:
 *  1. Chat exclusivity (one active/paused task per destination channel)
 *  2. Preview environment exclusivity + task-scoped naming + envPattern check
 *  3. Realpath workspace escape prevention (both root and ws.path canonicalized!)
 *  4. Physical role isolation (distinct Bot AppIDs across roles; developer !== reviewer)
 *  5. Target whitelist enforcement (when configured on platformConfig)
 */
export async function validateAdmission(spec, existingTasks = [], platformConfig = {}) {
  if (!spec || typeof spec !== 'object') {
    throw new AdmissionError('invalid_spec', 'TaskSpec must be an object');
  }
  if (!isAbsolute(spec.root ?? '')) {
    throw new AdmissionError('absolute_root_required', `Task root must be absolute: ${spec.root}`);
  }

  const activeTasks = existingTasks.filter(t => t.id !== spec.id && ACTIVE_STATUSES.has(t.status));

  // [1] Chat exclusivity
  for (const other of activeTasks) {
    if (other.spec?.destination === spec.destination) {
      throw new AdmissionError(
        'chat_already_occupied',
        `Destination ${spec.destination} is already bound to active task ${other.id}`,
      );
    }
  }

  // [2] Preview environment exclusivity & [5] Target whitelist
  const envRegex = platformConfig.envPattern ? new RegExp(platformConfig.envPattern) : null;
  const allowedTargets = Array.isArray(platformConfig.allowedTargets) ? new Set(platformConfig.allowedTargets) : null;
  const occupiedEnvs = new Map();
  for (const other of activeTasks) {
    for (const target of other.spec?.targets ?? []) {
      occupiedEnvs.set(target.environment, other.id);
    }
  }

  for (const target of spec.targets ?? []) {
    if (!target.id || !target.environment) {
      throw new AdmissionError('invalid_target', 'Every target requires id and environment');
    }
    if (allowedTargets && !allowedTargets.has(target.id)) {
      throw new AdmissionError('target_not_whitelisted', `Target ${target.id} is not in allowedTargets`);
    }
    if (!target.environment.includes(spec.id)) {
      throw new AdmissionError(
        'environment_not_task_scoped',
        `Target environment "${target.environment}" must include task id "${spec.id}"`,
      );
    }
    if (envRegex && !envRegex.test(target.environment)) {
      throw new AdmissionError(
        'environment_pattern_mismatch',
        `Target environment "${target.environment}" does not match ${platformConfig.envPattern}`,
      );
    }
    if (occupiedEnvs.has(target.environment)) {
      throw new AdmissionError(
        'environment_already_occupied',
        `Environment "${target.environment}" is currently occupied by task ${occupiedEnvs.get(target.environment)}`,
      );
    }
  }

  // [3] Realpath workspace boundary enforcement (canonicalizes BOTH workspaceRoot and candidate ws.path)
  if (Array.isArray(spec.workspaces) && spec.workspaces.length > 0) {
    const workspaceRoot = resolve(spec.root, 'workspace');
    await mkdir(workspaceRoot, { recursive: true, mode: 0o700 });
    const realRoot = await realpath(workspaceRoot);
    for (const ws of spec.workspaces) {
      if (!ws?.path || !isAbsolute(ws.path)) {
        throw new AdmissionError('workspace_escape', `Workspace path must be absolute: ${ws?.path}`);
      }
      const canonicalCandidate = await resolveCanonicalPath(ws.path);
      const rel = relative(realRoot, canonicalCandidate);
      if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        throw new AdmissionError(
          'workspace_escape',
          `Workspace "${ws.path}" (canonical "${canonicalCandidate}") escapes isolated root "${realRoot}"`,
        );
      }
    }
  }

  // [4] 6-Bot physical isolation
  const roles = spec.roles ?? platformConfig.roles;
  if (roles && typeof roles === 'object') {
    const seen = new Map();
    for (const [role, binding] of Object.entries(roles)) {
      const botId = typeof binding === 'string' ? binding : binding?.botId;
      if (!botId) continue;
      if (seen.has(botId)) {
        throw new AdmissionError(
          'duplicate_role_bot_id',
          `Role "${role}" reuses botId "${botId}" already assigned to "${seen.get(botId)}"`,
        );
      }
      seen.set(botId, role);
    }
  }

  return { ok: true };
}
