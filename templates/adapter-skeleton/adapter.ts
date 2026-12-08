/**
 * L3 DeliveryAdapter Starter Skeleton (1:1 aligned with reference-runtime DeliveryRuntime)
 *
 * Copy this file into your project's control-plane repo and replace the TODO blocks.
 * Signatures match reference-runtime/src/runtime.mjs directly — zero glue mismatch.
 *
 * For a complete runnable zero-dependency implementation with real worktree/revalidation/HTTP gateway wiring,
 * see: reference-control-plane/src/adapter.mjs
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface EvidenceRef {
  path: string;
  sha256: string;
}

export interface SourceSpec {
  repository: string;
  revision: string;
}

export interface TaskSpec {
  id: string;
  platformId: string;
  title?: string;
  mode: 'full' | 'commit' | 'ui-human';
  root: string;
  decisionActor: string;
  destination: string;
  maxTurns?: number;
  sources: SourceSpec[];
  requirements: Array<{
    id: string;
    description?: string;
    coverage: Array<{ layer: string; target?: string }>;
  }>;
  targets: Array<{
    id: string;
    environment: string;
    repository?: string;
    previewBaseUrl?: string;
  }>;
  workspaces?: Array<{ repository: string; path: string; branch: string }>;
  roles?: Record<string, { botId: string; model: string }>;
  sessions?: Record<string, string>;
}

export interface TaskRecord {
  id: string;
  revision: number;
  stage: string;
  status: string;
  spec: TaskSpec;
  facts: Record<string, any>;
}

export interface ExpectedDecision {
  requestId: string;
  subjectDigest: string;
  actorId: string;
}

export interface RevalidationPlan {
  mode: 'scoped' | 'full';
  requiredCaseIds: string[];
  carriedForwardCaseIds: string[];
  reason: string;
}

const STAGE_TO_ROLE: Record<string, string> = {
  architecture: 'architect',
  approval: 'leader',
  development: 'developer',
  review: 'reviewer',
  deployment: 'developer',
  validation: 'validator',
  human_acceptance: 'leader',
  report: 'leader',
};

async function saveArtifact(taskRoot: string, relPath: string, value: unknown): Promise<EvidenceRef> {
  const full = path.join(taskRoot, relPath);
  await fs.mkdir(path.dirname(full), { recursive: true });
  const bytes = typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n';
  await fs.writeFile(full, bytes, 'utf8');
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  return { path: relPath, sha256 };
}

export function createStarterAdapter(config: {
  platformId: string;
  gatewayBaseUrl: string;
  repoLocalPaths: Record<string, string>;
  roleBots: Record<string, string>;
}) {
  return {
    platformId: config.platformId,

    /** [1] Verify every source repository and revision exists and is reachable. */
    async verifySources(_spec: TaskSpec, sources: SourceSpec[]): Promise<boolean> {
      for (const src of sources) {
        const repoDir = config.repoLocalPaths[src.repository];
        if (!repoDir) return false;
        try {
          await execFileAsync('git', ['rev-parse', '--verify', `${src.revision}^{commit}`], { cwd: repoDir });
        } catch {
          return false;
        }
      }
      return true;
    },

    /** [2] Hard gate: verify no unconsumed high-priority human input / open clarifications remain. */
    async checkInputs(task: TaskRecord): Promise<boolean> {
      const file = path.join(task.spec.root, 'clarifications.json');
      try {
        const data = JSON.parse(await fs.readFile(file, 'utf8'));
        if (!['skipped_clear', 'resolved'].includes(data.status)) return false;
        if (data.openHighPriority !== 0) return false;
        for (const dim of ['scope_and_entries', 'external_dependencies', 'testability']) {
          const item = data.preflightChecks?.[dim];
          if (!item || !item.evidence || item.hasUnresolvedFork === true) return false;
        }
        return true;
      } catch {
        // Before architecture writes clarifications.json, allow architecture stage itself to run.
        return task.stage === 'architecture';
      }
    },

    /** [3] Seal inputs before final report delivery (confirm no late unconsumed user messages). */
    async sealInputs(task: TaskRecord): Promise<boolean> {
      const ok = await this.checkInputs(task);
      if (!ok) return false;
      await saveArtifact(task.spec.root, 'sealed-inputs.json', {
        taskId: task.id,
        revision: task.revision,
        sealedAt: new Date().toISOString(),
      });
      return true;
    },

    /** [4] Ensure isolated worktrees exist (when entering development) and return silent dispatch request. */
    async prepare(
      task: TaskRecord,
      context: { key: string; input: EvidenceRef; output: string; revalidation?: RevalidationPlan },
    ) {
      if (task.stage === 'development' && Array.isArray(task.spec.workspaces)) {
        const workspaceRoot = path.resolve(task.spec.root, 'workspace');
        await fs.mkdir(workspaceRoot, { recursive: true });
        for (const ws of task.spec.workspaces) {
          const resolved = path.resolve(ws.path);
          if (!resolved.startsWith(workspaceRoot + path.sep)) {
            throw new Error(`workspace_path_escape:${ws.path}`);
          }
          const repoDir = config.repoLocalPaths[ws.repository];
          if (!repoDir) throw new Error(`unknown_repository:${ws.repository}`);
          try {
            await fs.access(path.join(resolved, '.git'));
          } catch {
            // Note: in production use scripts/worktree-lifecycle.sh to detach stale archived worktrees first.
            await execFileAsync('git', ['worktree', 'add', '-B', ws.branch, resolved], { cwd: repoDir });
          }
        }
      }

      const role = STAGE_TO_ROLE[task.stage] ?? 'leader';
      const actor = task.spec.roles?.[role]?.botId ?? config.roleBots[role];
      if (!actor) throw new Error(`missing_role_bot:${role}`);
      const sessionId = task.spec.sessions?.[role] ?? `sess_${task.id}_${role}`;

      return {
        actor,
        request: {
          target: { botId: actor, sessionId },
          options: { idempotencyKey: context.key, visibility: 'silent' as const },
          prompt: `Read ${path.join(task.spec.root, context.input.path)} and atomically write stage result JSON to ${path.join(task.spec.root, context.output)}.`,
          meta: {
            taskId: task.id,
            workKey: context.key,
            stage: task.stage,
            inputPath: context.input.path,
            outputPath: context.output,
          },
        },
      };
    },

    /** [5] Read authoritative approve/reject card receipt from L1 Gateway. */
    async readDecision(_task: TaskRecord, _work: unknown, expected: ExpectedDecision) {
      const res = await fetch(`${config.gatewayBaseUrl}/gateway/cards/${encodeURIComponent(expected.requestId)}/decision`);
      if (!res.ok) throw new Error(`decision_lookup_http_${res.status}`);
      return res.json();
    },

    /** [6 · Optional] Retire superseded approval card on cancel or revise(). */
    async retireDecision(task: TaskRecord, work: { key: string }) {
      await fetch(`${config.gatewayBaseUrl}/gateway/cards/${encodeURIComponent(work.key)}/retire`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ taskId: task.id, reason: 'superseded_or_cancelled' }),
      }).catch(() => {});
    },

    /**
     * [7 · Phase 2 full mode] Independently verify BOTH deployment platform records AND live
     * X-Runtime-Identity probe (or reuse already-live same-commit deployment).
     */
    async readDeployments(task: TaskRecord, proposals: Array<{ id: string; runId?: string; previewUrl?: string }>) {
      if (task.spec.mode === 'commit') return [];
      // TODO (Phase 2):
      // 1. Query real CI/Preview platform for each target in task.spec.targets.
      // 2. Probe /_runtime/identity (>= 3 samples) and assert commit, environment, dirty === false, artifact_id stability.
      // 3. Save probe + platform audit snapshots via saveArtifact() and return DeploymentRun[].
      throw new Error(`TODO: Implement readDeployments for targets: ${proposals.map(p => p.id).join(', ')}`);
    },

    /** [8 · ui-human mode] Verify live preview URL & runtime identity before human acceptance. */
    async readPreview(
      task: TaskRecord,
      proposal: { url?: string } | undefined,
      sources: SourceSpec[],
    ) {
      if (!proposal?.url) throw new Error('preview_url_required');
      // TODO (ui-human): Probe proposal.url /_runtime/identity and return { url, sourceDigest, evidence }.
      throw new Error(`TODO: Implement readPreview for ${task.id} (${sources.length} sources)`);
    },

    /**
     * [9 · Optional] Fail-Closed scoped re-validation planner after repair rounds.
     * See reference-control-plane/src/revalidation.mjs for a full git-diff implementation.
     */
    async planRevalidation(_task: TaskRecord, _baseline: any): Promise<RevalidationPlan | null> {
      return null; // Returning null safely falls back to full validation.
    },

    /** [10] Publish final delivery report with idempotent execute + reconcile protection. */
    async deliverReport(
      task: TaskRecord,
      context: {
        report: Buffer;
        expected: { destination: string; contentDigest: string; sourceDigest: string };
        workKey: string;
        operation: <T>(
          opKey: string,
          request: unknown,
          handlers: {
            execute: (req: unknown, key: string) => Promise<T>;
            reconcile: (req: unknown, key: string) => Promise<T | null>;
          },
        ) => Promise<T>;
      },
    ) {
      const summary = context.report.toString('utf8').slice(0, 1500);
      return context.operation(
        `report:${context.workKey}`,
        { destination: context.expected.destination, contentDigest: context.expected.contentDigest },
        {
          execute: async () => {
            const res = await fetch(`${config.gatewayBaseUrl}/gateway/messages/send`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                idempotencyKey: `report:${context.workKey}`,
                botId: config.roleBots.leader,
                channelId: context.expected.destination,
                format: 'markdown',
                content: `📦 **交付完成**：${task.spec.title ?? task.id}\n\n${summary}`,
              }),
            });
            if (!res.ok) throw new Error(`report_send_http_${res.status}`);
            const body = (await res.json()) as { messageId: string };
            return { ...context.expected, status: 'delivered' as const, messageId: body.messageId };
          },
          reconcile: async () => {
            // TODO: Query gateway/IM history by idempotencyKey to confirm whether the dropped response actually succeeded.
            return null;
          },
        },
      );
    },
  };
}
