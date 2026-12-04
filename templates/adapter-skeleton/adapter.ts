/**
 * L3 DeliveryAdapter Starter Skeleton (10-Method Contract)
 *
 * Copy this file into your project's control-plane repo and replace the TODO blocks.
 * Phase 1 (commit mode) works immediately once methods 1-6 + 10 are wired to Git + IM.
 * Phase 2 (full mode) adds methods 8-9 for preview deployment & X-Runtime-Identity checks.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface SourceSpec {
  repository: string;
  revision: string;
  localBareRepoPath?: string;
}

export interface TaskSpec {
  id: string;
  platformId: string;
  title: string;
  mode: 'full' | 'commit' | 'ui-human';
  root: string;
  sources: SourceSpec[];
  workspaces: Array<{ repository: string; path: string; branch: string }>;
  targets: Array<{ applicationId: string; repository: string; spaceName: string; previewBaseUrl?: string }>;
  destination: { channelId: string; threadId?: string };
  decisionActor: { allowedActorIds: string[]; allowLeaderProxy?: boolean };
}

export interface AdapterContext {
  operationKey: string;
  gatewayBaseUrl: string;
}

export class AdapterError extends Error {
  constructor(
    public readonly code:
      | 'TRANSIENT_NETWORK_ERROR'
      | 'AUTH_EXPIRED'
      | 'SOURCE_NOT_FOUND'
      | 'WORKSPACE_CONFLICT'
      | 'CLARIFICATION_INCOMPLETE'
      | 'DOCUMENT_TAMPERED'
      | 'DEPLOYMENT_MISMATCH'
      | 'RUNTIME_IDENTITY_MISMATCH'
      | 'REPORT_READBACK_FAILED',
    message: string,
  ) {
    super(message);
    this.name = 'AdapterError';
  }
}

export function createStarterAdapter(config: {
  platformId: string;
  repoLocalPaths: Record<string, string>;
}) {
  return {
    readonlyPlatformId: config.platformId,
    platformId: config.platformId,

    /** [1] Idempotent status broadcast to L1 Gateway (Feishu / WeCom / Slack) */
    async deliverStatus(ctx: AdapterContext, event: { channelId: string; summary: string }) {
      const res = await fetch(`${ctx.gatewayBaseUrl}/gateway/messages/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          idempotencyKey: ctx.operationKey,
          botId: 'bot_leader',
          channelId: event.channelId,
          format: 'markdown',
          content: event.summary,
        }),
      });
      if (!res.ok) {
        throw new AdapterError('TRANSIENT_NETWORK_ERROR', `Gateway returned HTTP ${res.status}`);
      }
      return res.json();
    },

    /** [2] Resolve exact commit SHAs for every source repo and compute sourcesDigest */
    async verifySources(_ctx: AdapterContext, sources: SourceSpec[]) {
      const resolved: Array<{ repository: string; revision: string; resolvedCommit: string }> = [];
      for (const src of sources) {
        const repoDir = config.repoLocalPaths[src.repository];
        if (!repoDir) {
          throw new AdapterError('SOURCE_NOT_FOUND', `Unregistered repository: ${src.repository}`);
        }
        const { stdout } = await execFileAsync('git', ['rev-parse', `${src.revision}^{commit}`], {
          cwd: repoDir,
        });
        resolved.push({ ...src, resolvedCommit: stdout.trim() });
      }
      const sourcesDigest = crypto
        .createHash('sha256')
        .update(JSON.stringify(resolved))
        .digest('hex');
      return { resolved, sourcesDigest };
    },

    /** [3] Hard gate: verify 3-dimension clarifications.json before design approval */
    async checkInputs(_ctx: AdapterContext, task: TaskSpec): Promise<boolean> {
      const file = path.join(task.root, 'clarifications.json');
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
        return false;
      }
    },

    /** [4] Hard gate: seal requirements + design doc SHA-256 snapshot */
    async sealInputs(_ctx: AdapterContext, task: TaskSpec): Promise<boolean> {
      const designPath = path.join(task.root, 'design.md');
      const sealPath = path.join(task.root, 'sealed-inputs.json');
      try {
        const content = await fs.readFile(designPath);
        const designSha256 = crypto.createHash('sha256').update(content).digest('hex');
        const payload = { taskId: task.id, designSha256, sealedAt: new Date().toISOString() };
        await fs.writeFile(sealPath, JSON.stringify(payload, null, 2), 'utf8');
        return true;
      } catch {
        return false;
      }
    },

    /** [5] Create isolated git worktrees strictly inside <task.root>/workspace/ */
    async prepare(_ctx: AdapterContext, task: TaskSpec) {
      const workspaceRoot = path.resolve(task.root, 'workspace');
      await fs.mkdir(workspaceRoot, { recursive: true });
      for (const ws of task.workspaces) {
        const resolved = path.resolve(ws.path);
        if (!resolved.startsWith(workspaceRoot + path.sep)) {
          throw new AdapterError('WORKSPACE_CONFLICT', `Path escape blocked: ${ws.path}`);
        }
        const repoDir = config.repoLocalPaths[ws.repository];
        if (!repoDir) {
          throw new AdapterError('SOURCE_NOT_FOUND', `Unknown repo: ${ws.repository}`);
        }
        // Idempotent check: skip if worktree already prepared
        try {
          await fs.access(path.join(resolved, '.git'));
          continue;
        } catch {
          await execFileAsync('git', ['worktree', 'add', '-B', ws.branch, resolved], {
            cwd: repoDir,
          });
        }
      }
      return { workspaceRoot, ready: true };
    },

    /** [6] Read human approve/reject receipt from L1 Gateway approval card */
    async readDecision(ctx: AdapterContext, task: TaskSpec, decisionKey: string) {
      const res = await fetch(`${ctx.gatewayBaseUrl}/gateway/cards/${encodeURIComponent(decisionKey)}/decision`);
      if (!res.ok) {
        throw new AdapterError('TRANSIENT_NETWORK_ERROR', `Decision lookup failed: HTTP ${res.status}`);
      }
      const receipt = (await res.json()) as {
        status: 'pending' | 'decided';
        decision?: 'approve' | 'reject';
        actorId?: string;
        comment?: string;
      };
      if (receipt.status !== 'decided') return { status: 'pending' as const };
      if (!receipt.actorId || !task.decisionActor.allowedActorIds.includes(receipt.actorId)) {
        return { status: 'pending' as const };
      }
      return receipt;
    },

    /** [7 · Optional] Retire superseded approval cards on design revision */
    async retireDecision(ctx: AdapterContext, _task: TaskSpec, decisionKey: string, reason: string) {
      await fetch(`${ctx.gatewayBaseUrl}/gateway/cards/${encodeURIComponent(decisionKey)}/retire`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason }),
      });
    },

    /** [8 · Phase 2] Independently audit deployment platform records (Vercel / GitHub / Docker / K8s) */
    async readDeployments(_ctx: AdapterContext, task: TaskSpec, expectedCommits: Record<string, string>) {
      if (task.mode === 'commit') {
        return { skipped: true, targets: [] };
      }
      // TODO (Phase 2): Query your real CI/Preview API (e.g. GitHub Deployments API, Vercel API, K8s)
      // and verify deployedCommit === expectedCommits[target.repository].
      throw new AdapterError(
        'DEPLOYMENT_MISMATCH',
        `TODO: Implement readDeployments for targets: ${Object.keys(expectedCommits).join(', ')}`,
      );
    },

    /** [9 · Phase 2] Probe X-Runtime-Identity 5-factor readiness (>= 3 samples) */
    async readPreview(_ctx: AdapterContext, task: TaskSpec, expectedCommits: Record<string, string>) {
      if (task.mode === 'commit') {
        return { ready: true, identities: [] };
      }
      // TODO (Phase 2): Fetch /_runtime/identity (or static script tag) >= 3 times,
      // assert schema_version === "1.0", commit matches expectedCommits, dirty === false,
      // environment === target.spaceName, and consistent artifact_id across all samples.
      throw new AdapterError(
        'RUNTIME_IDENTITY_MISMATCH',
        `TODO: Implement readPreview probe for task ${task.id} (${Object.keys(expectedCommits).join(', ')})`,
      );
    },

    /** [10] Publish final report (GitHub PR Comment / Feishu Doc / Notion) and read-back verify */
    async deliverReport(ctx: AdapterContext, task: TaskSpec, report: { summary: string; documentUrl?: string }) {
      // TODO: Publish full markdown report to your doc store (Feishu Doc / Notion / GitHub Issue),
      // read it back to compute sha256 snapshot, then broadcast summary card via L1 Gateway.
      await this.deliverStatus(ctx, {
        channelId: task.destination.channelId,
        summary: `📦 **交付完成**：${task.title}\n\n${report.summary}`,
      });
      const snapshot = crypto.createHash('sha256').update(report.summary).digest('hex');
      return { delivered: true, snapshot, url: report.documentUrl || '' };
    },
  };
}
