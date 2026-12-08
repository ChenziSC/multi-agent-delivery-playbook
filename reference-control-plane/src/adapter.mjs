import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { digest, readEvidence, sourcesDigest } from '../../reference-runtime/src/evidence.mjs';
import { computeChangedFiles, computeRevalidationPlan } from './revalidation.mjs';
import { normalizeMessageContent } from './leader-router.mjs';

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

async function readOptionalFile(fullPath) {
  try {
    return await readFile(fullPath);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Concrete runnable L3 DeliveryAdapter implementing the unified 10-method contract
 * (specs/adapter-contract.md) 1:1 with reference-runtime/src/runtime.mjs.
 *
 * Fail-Closed by default:
 * - Production mode (`allowMockVerifiers = false`) verifies git commits locally and REQUIRES
 *   real `deploymentVerifier` / `previewVerifier` implementations for `full` / `ui-human` modes.
 * - Only explicit `allowMockVerifiers: true` (local `demo` & unit tests) permits synthesized
 *   deployment/preview audit evidence.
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
  allowMockVerifiers = false,
  verifyGitLocally = !allowMockVerifiers,
  changedFilesResolver = null,
  deploymentVerifier = null,
  previewVerifier = null,
  highRiskPatterns = undefined,
}) {
  // Tracks verified live deployments for same-commit live-ready reuse
  const liveDeployments = new Map();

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
      } catch (err) {
        if (err.code !== 'ENOENT') return false;
      }

      // If inputs were already sealed for this revision, verify sealed design/clarification hashes have not been tampered with
      const sealRaw = await readOptionalFile(join(task.spec.root, 'sealed-inputs.json'));
      if (sealRaw) {
        const sealed = JSON.parse(sealRaw.toString('utf8'));
        if (sealed.revision === task.revision) {
          if (sealed.planRef) {
            try {
              await readEvidence(task.spec.root, sealed.planRef);
            } catch {
              return false;
            }
          }
          if (sealed.clarificationsSha256) {
            const clarBytes = await readOptionalFile(clarFile);
            if (!clarBytes || digest(clarBytes) !== sealed.clarificationsSha256) return false;
          }
        }
      }
      return true;
    },

    async sealInputs(task) {
      const ok = await this.checkInputs(task);
      if (!ok) return false;

      let planRef = null;
      if (task.facts?.architecture?.plan) {
        // Verify exact SHA-256 integrity of sealed architecture plan before recording seal
        await readEvidence(task.spec.root, task.facts.architecture.plan);
        planRef = task.facts.architecture.plan;
      } else {
        const fallbackDesign = await readOptionalFile(join(task.spec.root, 'design.md'));
        if (fallbackDesign) {
          planRef = { path: 'design.md', sha256: digest(fallbackDesign) };
        }
      }

      const clarBytes = await readOptionalFile(join(task.spec.root, 'clarifications.json'));
      const clarificationsSha256 = clarBytes ? digest(clarBytes) : null;

      await saveEvidence(task.spec.root, 'sealed-inputs.json', {
        taskId: task.id,
        revision: task.revision,
        planRef,
        clarificationsSha256,
        sourcesDigest: sourcesDigest(task.facts?.development?.sources ?? task.spec.sources),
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

      // Include any persisted human resume guidance (`@Leader 继续: <hint>`)
      let guidanceHint = '';
      const guidanceRaw = await readOptionalFile(join(task.spec.root, 'stage-guidance.json'));
      if (guidanceRaw) {
        try {
          const parsed = JSON.parse(guidanceRaw.toString('utf8'));
          if (parsed?.hint) guidanceHint = `\nHuman resume guidance: ${parsed.hint}`;
        } catch {
          // ignore malformed optional guidance
        }
      }

      return {
        actor,
        request: {
          target: { botId: actor, sessionId },
          options: { idempotencyKey: key, visibility: 'silent' },
          prompt: `Read ${join(task.spec.root, input.path)} and atomically write stage result JSON to ${join(task.spec.root, output)}.${guidanceHint}`,
          meta: {
            taskId: task.id,
            workKey: key,
            stage: task.stage,
            inputPath: input.path,
            outputPath: output,
            ...(guidanceHint ? { hasGuidance: true } : {}),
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

        // Fail-Closed in production unless allowMockVerifiers: true is explicitly opted in for local demo/tests
        if (!allowMockVerifiers) {
          throw new Error(`deployment_verifier_required:${target.id}`);
        }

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
      if (!allowMockVerifiers) {
        throw new Error(`preview_verifier_required:${task.id}`);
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
      const marker = `[report:${expected.contentDigest.slice(0, 12)}]`;
      const content = `📦 **交付完成**：${task.spec.title ?? task.id} ${marker}\n\n${report.toString('utf8').slice(0, 1500)}`;

      const verifyReadBack = async messageId => {
        if (typeof gateway.readMessage !== 'function') return;
        const fetched = await gateway.readMessage(messageId);
        const normalized = normalizeMessageContent(fetched);
        if (!normalized.includes(marker)) {
          throw new Error(`report_readback_verification_failed:${messageId}`);
        }
      };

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
              content,
            });
            await verifyReadBack(res.messageId);
            return { ...expected, status: 'delivered', messageId: res.messageId };
          },
          // Restart-proof reconcile: queries L1 Gateway persistent history by idempotencyKey
          reconcile: async () => {
            if (typeof gateway.findMessageByIdempotencyKey !== 'function') return null;
            const lookup = await gateway.findMessageByIdempotencyKey(opKey);
            if (!lookup?.found || !lookup.message?.messageId) return null;
            await verifyReadBack(lookup.message.messageId);
            return { ...expected, status: 'delivered', messageId: lookup.message.messageId };
          },
        },
      );
    },
  };
}
