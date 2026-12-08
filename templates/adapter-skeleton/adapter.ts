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

const sha256 = (bytes: Buffer | string) => crypto.createHash('sha256').update(bytes).digest('hex');

async function saveArtifact(taskRoot: string, relPath: string, value: unknown): Promise<EvidenceRef> {
  const full = path.join(taskRoot, relPath);
  await fs.mkdir(path.dirname(full), { recursive: true });
  const bytes = typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n';
  await fs.writeFile(full, bytes, 'utf8');
  return { path: relPath, sha256: sha256(bytes) };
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

    /** [2] Hard gate: verify clarifications closed AND sealed design/clarification hashes have not been tampered with. */
    async checkInputs(task: TaskRecord): Promise<boolean> {
      const clarFile = path.join(task.spec.root, 'clarifications.json');
      try {
        const data = JSON.parse(await fs.readFile(clarFile, 'utf8'));
        if (!['skipped_clear', 'resolved'].includes(data.status)) return false;
        if (data.openHighPriority !== 0) return false;
        for (const dim of ['scope_and_entries', 'external_dependencies', 'testability']) {
          const item = data.preflightChecks?.[dim];
          if (!item || !item.evidence || item.hasUnresolvedFork === true) return false;
        }
      } catch (err: any) {
        if (err?.code !== 'ENOENT' || task.stage !== 'architecture') return false;
      }

      try {
        const sealed = JSON.parse(await fs.readFile(path.join(task.spec.root, 'sealed-inputs.json'), 'utf8'));
        if (sealed.revision === task.revision && sealed.planRef) {
          const actual = sha256(await fs.readFile(path.join(task.spec.root, sealed.planRef.path)));
          if (actual !== sealed.planRef.sha256) return false;
        }
      } catch {
        // Not sealed yet
      }
      return true;
    },

    /** [3] Seal design plan + clarifications SHA-256 snapshot before final delivery. */
    async sealInputs(task: TaskRecord): Promise<boolean> {
      const ok = await this.checkInputs(task);
      if (!ok) return false;
      const planRef = task.facts?.architecture?.plan ?? null;
      if (planRef) {
        const actual = sha256(await fs.readFile(path.join(task.spec.root, planRef.path)));
        if (actual !== planRef.sha256) return false;
      }
      let clarificationsSha256: string | null = null;
      try {
        clarificationsSha256 = sha256(await fs.readFile(path.join(task.spec.root, 'clarifications.json')));
      } catch {
        // Optional when clarifications were skipped
      }
      await saveArtifact(task.spec.root, 'sealed-inputs.json', {
        taskId: task.id,
        revision: task.revision,
        planRef,
        clarificationsSha256,
        sealedAt: new Date().toISOString(),
      });
      return true;
    },

    /** [4] Ensure isolated worktrees exist, register approval cards when entering approval, and return silent dispatch. */
    async prepare(
      task: TaskRecord,
      context: { key: string; input: EvidenceRef; output: string; revalidation?: RevalidationPlan },
    ) {
      if (task.stage === 'development' && Array.isArray(task.spec.workspaces)) {
        const workspaceRoot = path.resolve(task.spec.root, 'workspace');
        await fs.mkdir(workspaceRoot, { recursive: true });
        const realRoot = await fs.realpath(workspaceRoot);
        for (const ws of task.spec.workspaces) {
          const resolved = path.resolve(ws.path);
          const parentReal = await fs.realpath(path.dirname(resolved)).catch(() => path.dirname(resolved));
          const canonical = path.join(parentReal, path.basename(resolved));
          const rel = path.relative(realRoot, canonical);
          if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
            throw new Error(`workspace_path_escape:${ws.path}`);
          }
          const repoDir = config.repoLocalPaths[ws.repository];
          if (!repoDir) throw new Error(`unknown_repository:${ws.repository}`);
          try {
            await fs.access(path.join(ws.path, '.git'));
          } catch {
            // Use scripts/worktree-lifecycle.sh --mode new|reuse in production to avoid clobbering existing branches.
            await execFileAsync('git', ['worktree', 'add', '-b', ws.branch, ws.path], { cwd: repoDir });
          }
        }
      }

      const role = STAGE_TO_ROLE[task.stage] ?? 'leader';
      const actor = task.spec.roles?.[role]?.botId ?? config.roleBots[role];
      if (!actor) throw new Error(`missing_role_bot:${role}`);
      const sessionId = task.spec.sessions?.[role] ?? `sess_${task.id}_${role}`;

      if (['approval', 'human_acceptance'].includes(task.stage)) {
        const inputData = JSON.parse(await fs.readFile(path.join(task.spec.root, context.input.path), 'utf8'));
        if (inputData.decision) {
          await fetch(`${config.gatewayBaseUrl}/gateway/cards/approval`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              idempotencyKey: `card:${context.key}`,
              requestId: inputData.decision.requestId,
              subjectDigest: inputData.decision.subjectDigest,
              channelId: task.spec.destination,
              botId: actor,
              title: `${task.stage === 'approval' ? '技术方案待审批' : '预览环境待终验'}（rev ${task.revision}）`,
              allowedActors: [inputData.decision.actorId],
            }),
          });
        }
      }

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

    /** [6 · Optional] Retire superseded approval card on cancel or revise() using exact input.decision.requestId. */
    async retireDecision(task: TaskRecord, work: { key: string }) {
      const inputPath = path.join(task.spec.root, `work/${sha256(work.key).slice(0, 24)}/input.json`);
      try {
        const input = JSON.parse(await fs.readFile(inputPath, 'utf8'));
        if (!input?.decision?.requestId) return;
        await fetch(`${config.gatewayBaseUrl}/gateway/cards/${encodeURIComponent(input.decision.requestId)}/retire`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ taskId: task.id, reason: 'superseded_or_cancelled' }),
        });
      } catch {
        // Best-effort card retirement
      }
    },

    /**
     * [7 · Phase 2 full mode] Independently verify BOTH deployment platform records AND live
     * X-Runtime-Identity probe (Fail-Closed: never synthesize fake succeeded runs).
     */
    async readDeployments(task: TaskRecord, proposals: Array<{ id: string; runId?: string; previewUrl?: string }>) {
      if (task.spec.mode === 'commit') return [];
      throw new Error(`deployment_verifier_required:${proposals.map(p => p.id).join(',')}`);
    },

    /** [8 · ui-human mode] Verify live preview URL & runtime identity before human acceptance. */
    async readPreview(task: TaskRecord, proposal: { url?: string } | undefined, sources: SourceSpec[]) {
      if (!proposal?.url) throw new Error('preview_url_required');
      throw new Error(`preview_verifier_required:${task.id}:${sources.length}`);
    },

    /** [9 · Optional] Fail-Closed scoped re-validation planner (see reference-control-plane/src/revalidation.mjs). */
    async planRevalidation(_task: TaskRecord, _baseline: any): Promise<RevalidationPlan | null> {
      return null;
    },

    /** [10] Publish final delivery report with restart-proof reconcile via gateway idempotency lookup. */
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
      const opKey = `report:${context.workKey}`;
      const summary = context.report.toString('utf8').slice(0, 1500);
      return context.operation(
        opKey,
        { destination: context.expected.destination, contentDigest: context.expected.contentDigest },
        {
          execute: async () => {
            const res = await fetch(`${config.gatewayBaseUrl}/gateway/messages/send`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                idempotencyKey: opKey,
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
            const res = await fetch(`${config.gatewayBaseUrl}/gateway/messages/by-idempotency/${encodeURIComponent(opKey)}`);
            if (!res.ok) return null;
            const body = (await res.json()) as { found?: boolean; message?: { messageId?: string } };
            if (!body.found || !body.message?.messageId) return null;
            return { ...context.expected, status: 'delivered' as const, messageId: body.message.messageId };
          },
        },
      );
    },
  };
}
