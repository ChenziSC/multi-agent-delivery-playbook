import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { DeliveryStore, workKey } from './store.mjs';
import {
  assertCasePlan,
  assertDecision,
  assertDeployments,
  assertReport,
  assertReview,
  assertValidation,
  digest,
  EvidenceError,
  flowFor,
  readEvidence,
  sourcesDigest,
} from './evidence.mjs';

const check = (ok, code) => {
  if (!ok) throw new EvidenceError(code);
};
const encode = value => JSON.stringify(value, null, 2) + '\n';
const optionalJSON = file =>
  readFile(file, 'utf8')
    .then(JSON.parse)
    .catch(err => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });

export const DEFAULT_STAGE_TIMEOUTS_MS = Object.freeze({
  architecture: 20 * 60 * 1000,
  development: 60 * 60 * 1000,
  review: 20 * 60 * 1000,
  deployment: 40 * 60 * 1000,
  validation: 30 * 60 * 1000,
  report: 10 * 60 * 1000,
});

export const workDirectory = key => `work/${digest(key).slice(0, 24)}`;

async function saveJSON(root, relPath, value) {
  const bytes = encode(value);
  const full = join(root, relPath);
  await mkdir(join(full, '..'), { recursive: true, mode: 0o700 });
  try {
    await writeFile(full, bytes, { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    check((await readFile(full, 'utf8')) === bytes, 'immutable_observation_changed');
  }
  const ref = { path: relPath, sha256: digest(bytes) };
  await readEvidence(root, ref);
  return ref;
}

export function decisionFor(task) {
  const subject =
    task.stage === 'approval'
      ? {
          revision: task.revision,
          requirements: task.spec.requirements,
          targets: task.spec.targets,
          baseline: task.spec.sources,
          architecture: task.facts.architecture,
        }
      : { revision: task.revision, development: task.facts.development };
  const subjectDigest = digest(encode(subject));
  return {
    requestId: `decision_${digest(encode([task.id, task.revision, task.stage, subjectDigest, task.spec.decisionActor]))}`,
    subjectDigest,
    actorId: task.spec.decisionActor,
  };
}

/**
 * Clean-Room L2 deterministic orchestration kernel.
 * Depends solely on injected { database, gateway, adapter } — zero platform SDK hardcoding.
 */
export class DeliveryRuntime {
  #store;
  #gateway;
  #adapter;
  #stageTimeouts;
  #busy = new Set();

  constructor({ database, gateway, adapter, stageTimeouts = DEFAULT_STAGE_TIMEOUTS_MS }) {
    this.#store = new DeliveryStore(database);
    this.#gateway = gateway;
    this.#adapter = adapter;
    this.#stageTimeouts = stageTimeouts;
  }

  close() {
    this.#store.close();
  }
  task(id) {
    return this.#store.task(id);
  }
  tasks() {
    return this.#store.tasks();
  }
  work(key) {
    return this.#store.work(key);
  }

  async create(spec) {
    check(isAbsolute(spec.root ?? ''), 'absolute_task_root_required');
    check(spec.platformId === this.#adapter.platformId, 'platform_mismatch');
    check(typeof spec.decisionActor === 'string' && spec.decisionActor.length > 0, 'decision_actor_required');
    check(typeof spec.destination === 'string' && spec.destination.length > 0, 'report_destination_required');
    flowFor(spec.mode);
    sourcesDigest(spec.sources);
    check(Array.isArray(spec.requirements) && spec.requirements.length > 0, 'requirements_required');
    check(Array.isArray(spec.targets) && (spec.mode !== 'full' || spec.targets.length > 0), 'targets_required');
    check(await this.#adapter.verifySources(spec, spec.sources), 'source_verification_failed');
    await mkdir(spec.root, { recursive: true, mode: 0o700 });
    return this.#store.create(spec);
  }

  async control(id, action) {
    const task = this.#store.control(id, action);
    if (action === 'cancel') await this.#cancelCurrent(task);
    return this.task(id);
  }

  async #cancelCurrent(task) {
    const work = task.currentWork && this.work(task.currentWork);
    if (!work || work.consumed) return;
    // P1-2: If gateway.dispatch() failed before returning a receipt, cleanly consume work & retire card instead of wedging cancel/revise
    if (!work.receipt) {
      await this.#adapter.retireDecision?.(task, work);
      this.#store.consumeWork(work.key);
      return;
    }
    const result = await this.#gateway.result(work.receipt.sessionId, work.receipt.triggerId);
    if (result.state === 'running') await this.#gateway.interrupt(work.receipt.sessionId, work.receipt.triggerId);
    await this.#adapter.retireDecision?.(task, work);
  }

  async revise(id, spec) {
    const before = this.task(id);
    check(before && before.spec.root === spec.root, 'task_root_changed');
    check(spec.platformId === this.#adapter.platformId, 'platform_mismatch');
    check(await this.#adapter.verifySources(spec, spec.sources), 'source_verification_failed');
    this.#store.control(id, 'pause');
    await this.#cancelCurrent({ ...before, status: 'paused' });
    return this.#store.revise(id, spec);
  }

  /** Idempotent external side-effect wrapper: unknown writes reconcile instead of blind retry. */
  async operation(id, key, request, expectedWorkKey, { execute, reconcile }) {
    const started = this.#store.beginOperation(id, key, request, expectedWorkKey);
    if (started.operation.state === 'known') return started.operation.result;
    let result;
    if (started.created) {
      result = await execute(request, key);
    } else {
      result = await reconcile(request, key);
      check(result !== null && result !== undefined, 'external_write_unknown');
    }
    return this.#store.confirmOperation(id, key, result).result;
  }

  async tick(id) {
    if (this.#busy.has(id)) return this.task(id);
    this.#busy.add(id);
    try {
      return await this.#tick(id);
    } catch (err) {
      if (err instanceof EvidenceError) return this.#store.hold(id, err.code);
      throw err;
    } finally {
      this.#busy.delete(id);
    }
  }

  async #tick(id) {
    let task = this.task(id);
    check(task, 'task_not_found');
    if (task.status === 'cancelled') {
      await this.#cancelCurrent(task);
      return task;
    }
    if (task.status !== 'active') return task;
    check(await this.#adapter.checkInputs(task), 'unconsumed_user_input');
    if (task.sequence >= (task.spec.maxTurns ?? 40)) return this.#store.hold(id, 'turn_budget_exhausted');

    const key = workKey(task);
    let work = this.work(key);
    if (!work) {
      let revalidation;
      if (
        task.stage === 'validation' &&
        task.facts.previousValidation?.baseline &&
        typeof this.#adapter.planRevalidation === 'function'
      ) {
        const baseline = await this.#jsonEvidence(task, task.facts.previousValidation.baseline);
        const planned = await this.#adapter.planRevalidation(task, baseline);
        if (planned) {
          check(
            ['scoped', 'full'].includes(planned.mode) &&
              Array.isArray(planned.requiredCaseIds) &&
              Array.isArray(planned.carriedForwardCaseIds),
            'invalid_revalidation_plan',
          );
          revalidation = planned;
        }
      }
      const context = {
        task,
        workKey: key,
        output: `${workDirectory(key)}/output.json`,
        ...(revalidation ? { revalidation } : {}),
        ...(['approval', 'human_acceptance'].includes(task.stage) ? { decision: decisionFor(task) } : {}),
      };
      const input = await saveJSON(task.spec.root, `${workDirectory(key)}/input.json`, context);
      const prepared = await this.#adapter.prepare(task, { key, input, output: context.output, ...(revalidation ? { revalidation } : {}) });
      check(prepared.actor === prepared.request.target?.botId, 'actor_dispatch_binding_mismatch');
      if (task.stage === 'review') check(prepared.actor !== task.facts.development?.actor, 'independent_review_required');
      work = this.#store.prepare(id, key, prepared.actor, prepared.request);
    }

    task = this.task(id);
    if (task.status !== 'active' || task.currentWork !== key) return task;
    if (!work.receipt) {
      const receipt = await this.#gateway.dispatch(work.request);
      work = this.#store.receipt(key, { sessionId: receipt.target.sessionId, triggerId: receipt.triggerId });
      if (this.task(id).status === 'cancelled') {
        await this.#cancelCurrent(this.task(id));
        return this.task(id);
      }
    }

    let observation;
    if (work.result) {
      observation = JSON.parse(await readEvidence(task.spec.root, work.result));
    } else {
      const native = await this.#gateway.result(work.receipt.sessionId, work.receipt.triggerId);
      if (native.state === 'running') {
        // Blind Spot 1: Turn stall watchdog for non-human-wait stages
        if (!['approval', 'human_acceptance'].includes(task.stage)) {
          const timeoutMs = task.spec.stageTimeouts?.[task.stage] ?? this.#stageTimeouts?.[task.stage] ?? 0;
          if (timeoutMs > 0 && work.dispatchedAt && Date.now() - work.dispatchedAt > timeoutMs) {
            await this.#gateway.interrupt(work.receipt.sessionId, work.receipt.triggerId);
            return this.#store.hold(id, `stage_timeout:${task.stage}`, key);
          }
        }
        return this.task(id);
      }
      if (native.state === 'not_found') throw new Error('native_result_not_found');
      let output = null;
      let outputError = null;
      try {
        const rel = `${workDirectory(key)}/output.json`;
        const bytes = await readFile(join(task.spec.root, rel));
        await readEvidence(task.spec.root, { path: rel, sha256: digest(bytes) });
        check(bytes.length <= 1024 * 1024, 'output_too_large');
        output = JSON.parse(bytes);
      } catch (err) {
        outputError = err.code ?? err.name;
      }
      observation = { native, output, outputError };
      work = this.#store.result(key, await saveJSON(task.spec.root, `${workDirectory(key)}/observed.json`, observation));
    }

    if (this.task(id).status !== 'active' || this.task(id).currentWork !== key) return this.task(id);
    if (observation.native.terminalErrorCode === 'dispatch_unknown') return this.#store.hold(id, 'dispatch_unknown', key);

    // Disconnect 1: Approval / human_acceptance is a human wait state — silently wait while decision is pending!
    if (['approval', 'human_acceptance'].includes(task.stage)) {
      const expected = decisionFor(task);
      const decision = await this.#adapter.readDecision(task, work, expected);
      if (!decision || decision.state === 'pending') {
        return this.task(id);
      }
      observation = { ...observation, decision };
    }

    try {
      const next = await this.#accept(task, work, observation);
      check(await this.#adapter.checkInputs(this.task(id)), 'unconsumed_user_input');
      if (next.revise) {
        check(await this.#adapter.verifySources(next.revise, next.revise.sources), 'source_verification_failed');
        return this.#store.revise(id, next.revise);
      }
      if (next.recovery) return this.#store.recover(key, next.recovery);
      return this.#store.advance(key, next).task;
    } catch (err) {
      if (!(err instanceof EvidenceError)) throw err;
      if (['approval_required', 'external_write_unknown', 'unconsumed_user_input', 'input_seal_failed'].includes(err.code)) {
        return this.#store.hold(id, err.code, key);
      }
      return this.#store.recover(key, { reason: err.code, nextStage: task.stage, facts: task.facts, limit: 2 });
    }
  }

  async #references(task, refs) {
    check(Array.isArray(refs) && refs.length > 0, 'evidence_required');
    for (const ref of refs) {
      try {
        await readEvidence(task.spec.root, ref);
      } catch (err) {
        if (err.code === 'ENOENT') throw new EvidenceError('evidence_file_missing');
        throw err;
      }
    }
  }

  async #jsonEvidence(task, ref) {
    try {
      return JSON.parse(await readEvidence(task.spec.root, ref));
    } catch (err) {
      if (err instanceof SyntaxError) throw new EvidenceError('invalid_json_evidence');
      throw err;
    }
  }

  async #saveValidationBaseline(task, work, results) {
    const cases = await this.#jsonEvidence(task, task.facts.architecture.cases);
    const casePlanDigest = task.facts.architecture.casePlanDigest;
    const version = sourcesDigest(task.facts.development.sources);
    const runs = new Map((task.facts.deployment ?? []).map(r => [r.id, r]));
    let priorPassed = {};
    if (task.facts.previousValidation?.casePlanDigest === casePlanDigest && task.facts.previousValidation?.baseline) {
      const prior = await this.#jsonEvidence(task, task.facts.previousValidation.baseline);
      if (prior?.casePlanDigest === casePlanDigest && prior.passedByCaseId) priorPassed = prior.passedByCaseId;
    }
    const passedByCaseId = {};
    const failedCaseIds = [];
    const byId = new Map((Array.isArray(results) ? results : []).filter(item => item?.id).map(item => [item.id, item]));
    for (const item of cases) {
      const result = byId.get(item.id);
      if (!result) {
        failedCaseIds.push(item.id);
        continue;
      }
      if (result.status === 'carried_forward') {
        const prior = priorPassed[item.id];
        if (prior && result.carriedFrom?.workKey === prior.workKey && result.carriedFrom?.sourceDigest === prior.sourceDigest) {
          passedByCaseId[item.id] = prior;
        } else {
          failedCaseIds.push(item.id);
        }
        continue;
      }
      if (
        result.status !== 'passed' ||
        result.sourceDigest !== version ||
        result.casePlanDigest !== casePlanDigest ||
        !Array.isArray(result.evidence) ||
        result.evidence.length === 0
      ) {
        failedCaseIds.push(item.id);
        continue;
      }
      let valid = true;
      try {
        await this.#references(task, result.evidence);
        if (item.steps !== undefined) {
          const evSet = new Set(result.evidence.map(ref => JSON.stringify([ref?.path, ref?.sha256])));
          const stepMap = new Map((result.assertions ?? []).map(a => [a?.id, a]));
          if (stepMap.size !== item.steps.length) valid = false;
          for (const step of item.steps) {
            const a = stepMap.get(step.id);
            if (
              !a ||
              a.status !== 'passed' ||
              !Array.isArray(a.evidence) ||
              a.evidence.length === 0 ||
              !a.evidence.every(ref => evSet.has(JSON.stringify([ref?.path, ref?.sha256])))
            ) {
              valid = false;
              break;
            }
          }
        }
        for (const target of item.targets ?? []) {
          const run = runs.get(target);
          if (!run || run.status !== 'succeeded' || run.sourceDigest !== version || result.deploymentRuns?.[target] !== run.runId) {
            valid = false;
            break;
          }
        }
      } catch {
        valid = false;
      }
      if (valid) {
        passedByCaseId[item.id] = {
          workKey: work.key,
          sourceDigest: result.sourceDigest,
          casePlanDigest,
          deploymentRuns: result.deploymentRuns ?? {},
          evidence: result.evidence,
          ...(result.assertions ? { assertions: result.assertions } : {}),
        };
      } else {
        failedCaseIds.push(item.id);
      }
    }
    const baselineRef = await saveJSON(task.spec.root, `${workDirectory(work.key)}/validation-baseline.json`, {
      workKey: work.key,
      sources: task.facts.development.sources,
      sourceDigest: version,
      casePlanDigest,
      passedByCaseId,
      failedCaseIds,
    });
    return {
      workKey: work.key,
      sources: task.facts.development.sources,
      sourceDigest: version,
      casePlanDigest,
      baseline: baselineRef,
      failedCaseIds,
    };
  }

  async #accept(task, work, { native, output, decision }) {
    let value = output;
    const facts = { ...task.facts };
    if (['approval', 'human_acceptance'].includes(task.stage)) {
      const expected = decisionFor(task);
      value = decision ?? (await this.#adapter.readDecision(task, work, expected));
      if (value?.answer === 'reject' && value.feedback?.evidence) {
        assertDecision(expected, { ...value, answer: 'approve' });
        await this.#references(task, [value.feedback.evidence]);
        const sources =
          task.stage === 'human_acceptance' && task.facts.development?.sources
            ? task.facts.development.sources
            : task.spec.sources;
        return { revise: { ...task.spec, sources, feedback: [...(task.spec.feedback ?? []), value.feedback] } };
      }
      assertDecision(expected, value);
    } else {
      check(native.state === 'completed', `native_${native.state}`);
      check(value?.workKey === work.key && value.stage === task.stage, 'output_work_mismatch');
      if (value.outcome === 'blocked') {
        // Disconnect 2: Preserve blocker.kind & structured blocker payload so L3 can render batch questions to IM
        const kind = value.blocker?.kind;
        const issue = kind ? `blocked:${kind}` : 'external_dependency_blocked';
        facts.lastBlocker = value.blocker ?? null;
        return { facts, nextStage: task.stage, status: 'paused', issue };
      }
      if (['review', 'validation'].includes(task.stage) && value.outcome === 'failed' && value.failureKind === 'product') {
        await this.#references(task, value.evidence);
        const previousValidation =
          task.stage === 'validation'
            ? await this.#saveValidationBaseline(task, work, value.results)
            : facts.previousValidation;
        const retained = {
          architecture: facts.architecture,
          approval: facts.approval,
          feedback: work.result,
          ...(previousValidation ? { previousValidation } : {}),
        };
        return {
          recovery: {
            reason: `${task.stage}_product_failure`,
            nextStage: 'development',
            facts: retained,
            limit: 3,
            kind: 'repair',
          },
        };
      }
      check(value.outcome === 'passed', 'stage_not_passed');
    }

    switch (task.stage) {
      case 'architecture': {
        await this.#references(task, [value.plan, value.cases]);
        const cases = await this.#jsonEvidence(task, value.cases);
        assertCasePlan(task.spec.requirements, cases);
        facts.architecture = { plan: value.plan, cases: value.cases, casePlanDigest: value.cases.sha256 };
        delete facts.lastBlocker;
        break;
      }
      case 'approval':
        // P0-5: Seal approved design & clarifications IMMEDIATELY upon approval so development/review/validation are protected!
        check(await this.#adapter.sealInputs(task), 'input_seal_failed');
        facts.approval = value;
        break;
      case 'human_acceptance':
        facts.human_acceptance = value;
        break;
      case 'development':
        sourcesDigest(value.sources);
        check(
          JSON.stringify(value.sources.map(x => x.repository).sort()) ===
            JSON.stringify(task.spec.sources.map(x => x.repository).sort()),
          'source_repository_set_changed',
        );
        check(await this.#adapter.verifySources(task.spec, value.sources), 'source_verification_failed');
        await this.#references(task, value.evidence);
        facts.development = { sources: value.sources, evidence: value.evidence, actor: work.actor };
        if (task.spec.mode === 'ui-human') {
          const preview = await this.#adapter.readPreview(task, value.preview, value.sources);
          check(preview?.sourceDigest === sourcesDigest(value.sources) && /^https?:\/\//.test(preview.url), 'preview_version_required');
          await this.#references(task, preview.evidence);
          facts.development.preview = preview;
        }
        break;
      case 'review':
        assertReview({ sources: facts.development.sources, developerId: facts.development.actor, reviewerId: work.actor }, value);
        await this.#references(task, value.evidence);
        facts.review = {
          result: work.result,
          actor: work.actor,
          ...(value.revalidationImpact ? { revalidationImpact: value.revalidationImpact } : {}),
        };
        break;
      case 'deployment': {
        const deployments = await this.#adapter.readDeployments(task, value.deployments);
        assertDeployments({ sources: facts.development.sources, targets: task.spec.targets }, deployments);
        for (const dep of deployments) await this.#references(task, dep.evidence);
        facts.deployment = deployments;
        break;
      }
      case 'validation': {
        const cases = await this.#jsonEvidence(task, facts.architecture.cases);
        const inputContext = await optionalJSON(join(task.spec.root, `${workDirectory(work.key)}/input.json`));
        const revalidation = inputContext?.revalidation;
        const previousValidation =
          revalidation?.mode === 'scoped' && facts.previousValidation?.baseline
            ? await this.#jsonEvidence(task, facts.previousValidation.baseline)
            : undefined;
        assertValidation(
          {
            sources: facts.development.sources,
            cases,
            casePlanDigest: facts.architecture.casePlanDigest,
            deployments: facts.deployment,
            revalidation,
            previousValidation,
          },
          value.results,
        );
        for (const res of value.results) await this.#references(task, res.evidence);
        facts.validation = work.result;
        break;
      }
      case 'report': {
        const report = await readEvidence(task.spec.root, value.report);
        check(await this.#adapter.sealInputs(task), 'unconsumed_user_input');
        const expected = {
          destination: task.spec.destination,
          contentDigest: digest(report),
          sourceDigest: sourcesDigest(facts.development.sources),
        };
        const delivered = await this.#adapter.deliverReport(task, {
          report,
          expected,
          workKey: work.key,
          operation: (opKey, request, handlers) => this.operation(task.id, opKey, request, work.key, handlers),
        });
        assertReport(expected, delivered);
        facts.report = { ...delivered, artifact: value.report };
        break;
      }
    }

    const flow = flowFor(task.spec.mode);
    const nextStage = flow[flow.indexOf(task.stage) + 1] ?? null;
    return { facts, nextStage, status: nextStage === null ? 'completed' : 'active' };
  }
}
