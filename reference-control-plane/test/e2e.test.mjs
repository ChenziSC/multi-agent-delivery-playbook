import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decisionFor, sourcesDigest } from '../../reference-runtime/src/index.mjs';
import { createMockGatewayServer } from '../src/mock-gateway.mjs';
import { HttpGatewayClient } from '../src/gateway-client.mjs';
import { createReferenceAdapter } from '../src/adapter.mjs';
import { createControlPlaneServer } from '../src/server.mjs';
import { REPO_ROOT, saveArtifact } from './helpers.mjs';

test('End-to-end HTTP control plane runs walkthrough task-spec + case-plan with scoped re-validation and capture cleanup', async t => {
  const workDir = await mkdtemp(join(tmpdir(), 'cp-e2e-'));
  const taskRoot = join(workDir, 'task-20260601-order-filter');
  const dbPath = join(workDir, 'state.sqlite');
  t.after(() => rm(workDir, { recursive: true, force: true }));

  const exampleSpec = JSON.parse(await readFile(join(REPO_ROOT, 'examples/sample-task-walkthrough/task-spec.json'), 'utf8'));
  const exampleCases = JSON.parse(await readFile(join(REPO_ROOT, 'examples/sample-task-walkthrough/case-plan.json'), 'utf8'));

  const spec = {
    ...exampleSpec,
    root: taskRoot,
    workspaces: exampleSpec.workspaces.map(w => ({
      ...w,
      path: join(taskRoot, 'workspace', w.repository.split('/').pop()),
    })),
  };

  const v1Sources = [
    { repository: 'acme/web-portal', revision: 'a'.repeat(40) },
    { repository: 'acme/order-api', revision: 'b'.repeat(40) },
  ];
  const v2Sources = [
    { repository: 'acme/web-portal', revision: 'a'.repeat(40) },
    { repository: 'acme/order-api', revision: 'c'.repeat(40) },
  ];

  let devRound = 0;
  let valRound = 0;
  let gwBaseUrl = '';

  const mockGw = createMockGatewayServer({
    async onDispatch(req) {
      const input = JSON.parse(await readFile(join(taskRoot, req.meta.inputPath), 'utf8'));
      const { task, workKey, output, revalidation } = input;
      let payload;

      if (task.stage === 'architecture') {
        const plan = await saveArtifact(taskRoot, 'evidence/design.md', '# Order Filter Design');
        const casesRef = await saveArtifact(taskRoot, 'evidence/cases.json', exampleCases);
        payload = { workKey, stage: 'architecture', outcome: 'passed', plan, cases: casesRef };
      } else if (task.stage === 'approval') {
        const expected = decisionFor(task);
        await fetch(`${gwBaseUrl}/mock/cards/${encodeURIComponent(expected.requestId)}/decide`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...expected, answer: 'approve' }),
        });
        payload = { workKey, stage: 'approval', outcome: 'passed' };
      } else if (task.stage === 'development') {
        devRound += 1;
        const ev = await saveArtifact(taskRoot, `evidence/dev-${devRound}.txt`, 'ok');
        payload = { workKey, stage: 'development', outcome: 'passed', sources: devRound === 1 ? v1Sources : v2Sources, evidence: [ev] };
      } else if (task.stage === 'review') {
        const ev = await saveArtifact(taskRoot, `evidence/review-${devRound}.md`, 'reviewed');
        payload = {
          workKey,
          stage: 'review',
          outcome: 'passed',
          sourceDigest: sourcesDigest(task.facts.development.sources),
          evidence: [ev],
          ...(devRound === 2
            ? { revalidationImpact: { mode: 'scoped', affectedCaseIds: ['CASE-02'], reason: 'only order-api handler fixed' } }
            : {}),
        };
      } else if (task.stage === 'deployment') {
        payload = {
          workKey,
          stage: 'deployment',
          outcome: 'passed',
          deployments: [
            { id: 'web-portal', runId: `run-web-${devRound}` },
            { id: 'order-api', runId: `run-api-${devRound}` },
          ],
        };
      } else if (task.stage === 'validation') {
        valRound += 1;
        if (valRound === 1) {
          const ev1 = await saveArtifact(taskRoot, 'evidence/v1-c1.png', 'c1-ok');
          const ev2 = await saveArtifact(taskRoot, 'evidence/v1-c2.json', 'c2-fail');
          const dig = sourcesDigest(v1Sources);
          payload = {
            workKey,
            stage: 'validation',
            outcome: 'failed',
            failureKind: 'product',
            evidence: [ev1, ev2],
            results: [
              {
                id: 'CASE-01',
                status: 'passed',
                sourceDigest: dig,
                casePlanDigest: task.facts.architecture.casePlanDigest,
                deploymentRuns: { 'web-portal': 'run-web-1', 'order-api': 'run-api-1' },
                evidence: [ev1],
                assertions: [
                  { id: 'S1', status: 'passed', evidence: [ev1] },
                  { id: 'S2', status: 'passed', evidence: [ev1] },
                ],
              },
              {
                id: 'CASE-02',
                status: 'failed',
                sourceDigest: dig,
                casePlanDigest: task.facts.architecture.casePlanDigest,
                deploymentRuns: { 'order-api': 'run-api-1' },
                evidence: [ev2],
                assertions: [{ id: 'S1', status: 'failed', evidence: [ev2] }],
              },
            ],
          };
        } else {
          assert.equal(revalidation?.mode, 'scoped');
          assert.deepEqual(revalidation.requiredCaseIds, ['CASE-02']);
          assert.deepEqual(revalidation.carriedForwardCaseIds, ['CASE-01']);
          const baseline = JSON.parse(await readFile(join(taskRoot, task.facts.previousValidation.baseline.path), 'utf8'));
          const prior = baseline.passedByCaseId['CASE-01'];
          const ev2 = await saveArtifact(taskRoot, 'evidence/v2-c2.json', 'c2-ok');
          const dig = sourcesDigest(v2Sources);
          payload = {
            workKey,
            stage: 'validation',
            outcome: 'passed',
            results: [
              {
                id: 'CASE-01',
                status: 'carried_forward',
                sourceDigest: prior.sourceDigest,
                casePlanDigest: task.facts.architecture.casePlanDigest,
                deploymentRuns: prior.deploymentRuns,
                carriedFrom: { workKey: prior.workKey, sourceDigest: prior.sourceDigest, deploymentRuns: prior.deploymentRuns },
                evidence: prior.evidence,
                assertions: prior.assertions,
              },
              {
                id: 'CASE-02',
                status: 'passed',
                sourceDigest: dig,
                casePlanDigest: task.facts.architecture.casePlanDigest,
                deploymentRuns: { 'order-api': 'run-api-2' },
                evidence: [ev2],
                assertions: [{ id: 'S1', status: 'passed', evidence: [ev2] }],
              },
            ],
          };
        }
      } else if (task.stage === 'report') {
        const rep = await saveArtifact(taskRoot, 'evidence/report.md', '# Delivery Complete');
        payload = { workKey, stage: 'report', outcome: 'passed', report: rep };
      }

      await saveArtifact(taskRoot, output, payload);
      return { state: 'completed' };
    },
  });

  const gwAddr = await mockGw.listen(0);
  gwBaseUrl = gwAddr.baseUrl;

  const gateway = new HttpGatewayClient({ baseUrl: gwAddr.baseUrl });
  const adapter = createReferenceAdapter({
    platformId: spec.platformId,
    gateway,
    allowMockVerifiers: true,
    changedFilesResolver: async () => ['acme/order-api:internal/handler/status_validator.go'],
  });
  const cp = createControlPlaneServer({
    database: dbPath,
    gateway,
    adapter,
    continuationCloseDelayMs: 10,
  });
  const cpAddr = await cp.listen(0);

  t.after(async () => {
    await cp.close();
    await mockGw.close();
  });

  const createdRes = await fetch(`${cpAddr.baseUrl}/api/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(spec),
  });
  assert.equal(createdRes.status, 201);
  let current = await createdRes.json();

  for (let i = 0; i < 20 && current.status === 'active'; i += 1) {
    current = await fetch(`${cpAddr.baseUrl}/api/tasks/${current.id}/tick`, { method: 'POST' }).then(r => r.json());
  }

  assert.equal(current.status, 'completed');
  assert.equal(devRound, 2);
  assert.equal(valRound, 2);

  const gwState = await fetch(`${gwAddr.baseUrl}/mock/state`).then(r => r.json());
  assert.equal(gwState.captures[0].closed, true);
  assert.ok(gwState.messages.length >= 2);
});
