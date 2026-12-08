import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { digest, sourcesDigest } from '../../reference-runtime/src/evidence.mjs';
import { computeChangedFiles, computeRevalidationPlan } from './revalidation.mjs';

const execFileAsync = promisify(execFile);

const STAGE_TO_ROLE = Object.freeze({
  architecture: 'architect',
  approval: 'leader',
  development: 'developer',
  review: 'reviewer',
  deployment: 'developer',
  validation: 'validator',
  human_acceptance: 'leader',
  report: 'leader',
});

async function saveEvidence(taskRoot, relPath, value) {
  const full = join(taskRoot, relPath);
  await mkdir(dirname(full), { recursive: true });
  const bytes = typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n';
  await writeFile(full, bytes, 'utf8');
  return { path: relPath, sha256: digest(bytes) };
}

/**
 * Concrete runnable L3 DeliveryAdapter implementing the unified 10-method contract
 * (specs/adapter-contract.md) 1:1 with reference-runtime/src/runtime.mjs.
 *
 * Includes:
 * - Same-commit live-ready deployment reuse (skips redundant builds when live runtime identity already matches)
 * - Fail-Closed scoped re-validation planner via computeRevalidationPlan()
 * - Idempotent report delivery with execute + reconcile protection
 */
export function createReferenceAdapter({
  platformId = 'acme-reference',
  gateway,
  roleBots = {
    leader: 'bot_leader',
    architect: 'bot_architect',
    developer: 'bot_developer',
    reviewer: 'bot_reviewer',
    validator: 'bot_validator',
    incident: 'bot_incident',
  },
  repoLocalPaths = {},
  verifyGitLocally = false,
  changedFilesResolver = null,
  deploymentVerifier = null,
  previewVerifier = null,
  highRiskPatterns = undefined,
}) {
  // Tracks already-verified live deployments per (taskId, targetId, sourceDigest) for same-commit reuse
  const liveDeployments = new Map();
  const sentReportMessageIds = new Map();

  return {
    platformId,

    async verifySources(_spec, sources) {
      if (!Array.isArray(sources) || sources.length === 0) return false;
      if (!verifyGitLocally) return true;
      for (const src of sources) {
        const repoDir = repoLocalPaths[src.repository];
        if (!repoDir) return false;
        try {
          await execFileAsync('git', ['rev-parse', '--verify', `${src.revision}^{commit}`], { cwd: repoDir });
        } catch {
          return false;
        }
      }
      return true;
    },

    async checkInputs(task) {
      const clarFile = join(task.spec.root, 'clarifications.json');
      try {
        const data = JSON.parse(await readFile(clarFile, 'utf8'));
        if (!['skipped_clear', 'resolved'].includes(data.status)) return false;
        if (data.openHighPriority !== 0) return false;
        for (const dim of ['scope_and_entries', 'external_dependencies', 'testability']) {
          const item = data.preflightChecks?.[dim];
          if (!item || !item.evidence || item.hasUnresolvedFork === true) return false;
        }
        return true;
      } catch (err) {
        if (err.code === 'ENOENT') return true; // Optional in lightweight flows until architecture writes it
        return false;
      }
    },

    async sealInputs(task) {
      const ok = await this.checkInputs(task);
      if (!ok) return false;
      await saveEvidence(task.spec.root, 'sealed-inputs.json', {
        taskId: task.id,
        revision: task.revision,
        sealedAt: new Date().toISOString(),
      });
      return true;
    },

    async prepare(task, { key, input, output, revalidation }) {
      const role = STAGE_TO_ROLE[task.stage] ?? 'leader';
      const actor = task.spec.roles?.[role]?.botId ?? roleBots[role];
      const sessionId = task.spec.sessions?.[role] ?? `sess_${task.id}_${role}`;

      // When entering approval / human_acceptance, ensure approval card is registered on L1 gateway
      if (['approval', 'human_acceptance'].includes(task.stage)) {
        const inputData = JSON.parse(await readFile(join(task.spec.root, input.path), 'utf8'));
        if (inputData.decision && typeof gateway.sendApprovalCard === 'function') {
          await gateway.sendApprovalCard({
            idempotencyKey: `card:${key}`,
            requestId: inputData.decision.requestId,
            subjectDigest: inputData.decision.subjectDigest,
            channelId: task.spec.destination,
            botId: actor,
            title: `${task.stage === 'approval' ? '技术方案待审批' : '预览环境待终验'}（rev ${task.revision}）`,
            allowedActors: [inputData.decision.actorId],
          });
        }
      }

      return {
        actor,
        request: {
          target: { botId: actor, sessionId },
          options: { idempotencyKey: key, visibility: 'silent' },
          prompt: `Read ${join(task.spec.root, input.path)} and atomically write stage result JSON to ${join(task.spec.root, output)}.`,
          meta: {
            taskId: task.id,
            workKey: key,
            stage: task.stage,
            inputPath: input.path,
            outputPath: output,
            ...(revalidation ? { revalidationMode: revalidation.mode } : {}),
          },
        },
      };
    },

    async readDecision(_task, _work, expected) {
      return gateway.readCardDecision(expected.requestId);
    },

    async retireDecision(task, work) {
      const inputPath = join(task.spec.root, `work/${digest(work.key).slice(0, 24)}/input.json`);
      try {
        const input = JSON.parse(await readFile(inputPath, 'utf8'));
        if (input.decision?.requestId && typeof gateway.retireCard === 'function') {
          await gateway.retireCard(input.decision.requestId, 'superseded_or_cancelled');
        }
      } catch {
        // Best-effort card retirement
      }
    },

    async readDeployments(task, proposals = []) {
      const version = sourcesDigest(task.facts.development.sources);
      const proposalsById = new Map((proposals ?? []).map(p => [p.id, p]));
      const audited = [];

      for (const target of task.spec.targets ?? []) {
        const cacheKey = `${task.id}:${target.id}:${version}`;
        const existing = liveDeployments.get(cacheKey);
        const proposal = proposalsById.get(target.id);

        if (typeof deploymentVerifier === 'function') {
          const verified = await deploymentVerifier({ task, target, proposal, version, existing });
          liveDeployments.set(cacheKey, verified);
          audited.push(verified);
          continue;
        }

        // Default reference behavior: support same-commit live-ready reuse when cached run exists
        if (existing && existing.status === 'succeeded' && existing.sourceDigest === version) {
          const reuseEv = await saveEvidence(
            task.spec.root,
            `evidence/deploy-reuse-${target.id}-${version.slice(0, 8)}.json`,
            { reusedRunId: existing.runId, target: target.id, environment: target.environment, sourceDigest: version, verifiedLive: true },
          );
          audited.push({ ...existing, evidence: [reuseEv] });
          continue;
        }

        const runId = proposal?.runId ?? `run_${target.id}_${version.slice(0, 8)}`;
        const auditEv = await saveEvidence(
          task.spec.root,
          `evidence/deploy-${target.id}-${runId}.json`,
          {
            target: target.id,
            runId,
            environment: target.environment,
            sourceDigest: version,
            runtimeIdentity: {
              schema_version: '1.0',
              application_id: target.id,
              environment: target.environment,
              source_digest: version,
              dirty: false,
            },
          },
        );
        const run = {
          id: target.id,
          runId,
          status: 'succeeded',
          environment: target.environment,
          sourceDigest: version,
          evidence: [auditEv],
        };
        liveDeployments.set(cacheKey, run);
        audited.push(run);
      }
      return audited;
    },

    async readPreview(task, proposal, sources) {
      const version = sourcesDigest(sources);
      if (typeof previewVerifier === 'function') {
        return previewVerifier({ task, proposal, sources, version });
      }
      const url = proposal?.url ?? task.spec.targets?.[0]?.previewBaseUrl ?? `https://preview-${task.id}.example.com`;
      const ev = await saveEvidence(task.spec.root, `evidence/preview-${version.slice(0, 8)}.json`, {
        url,
        sourceDigest: version,
        dirty: false,
      });
      return { url, sourceDigest: version, evidence: [ev] };
    },

    async planRevalidation(task, baseline) {
      const cases = JSON.parse(await readFile(join(task.spec.root, task.facts.architecture.cases.path), 'utf8'));
      const changedFiles =
        typeof changedFilesResolver === 'function'
          ? await changedFilesResolver(baseline.sources, task.facts.development.sources, task)
          : await computeChangedFiles(baseline.sources, task.facts.development.sources, repoLocalPaths);

      return computeRevalidationPlan({
        cases,
        baseline,
        casePlanDigest: task.facts.architecture.casePlanDigest,
        changedFiles,
        reviewImpact: task.facts.review?.revalidationImpact,
        highRiskPatterns,
      });
    },

    async deliverReport(task, { report, expected, workKey, operation }) {
      const opKey = `report:${workKey}`;
      return operation(
        opKey,
        { destination: expected.destination, contentDigest: expected.contentDigest },
        {
          execute: async () => {
            const res = await gateway.sendMessage({
              idempotencyKey: opKey,
              botId: task.spec.roles?.leader?.botId ?? roleBots.leader,
              channelId: expected.destination,
              format: 'markdown',
              content: `📦 **交付完成**：${task.spec.title ?? task.id}\n\n${report.toString('utf8').slice(0, 1500)}`,
            });
            sentReportMessageIds.set(opKey, res.messageId);
            return { ...expected, status: 'delivered', messageId: res.messageId };
          },
          reconcile: async () => {
            const msgId = sentReportMessageIds.get(opKey);
            if (!msgId) return null;
            return { ...expected, status: 'delivered', messageId: msgId };
          },
        },
      );
    },
  };
}
