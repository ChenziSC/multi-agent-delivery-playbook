#!/usr/bin/env node
/**
 * L3 Reference Control Plane CLI
 *
 * Commands:
 *   demo                                   Run a zero-dependency local end-to-end demo (Mock Gateway + L3 + L2 SQLite)
 *   bootstrap <task-spec.json>             Validate a TaskSpec and verify Control Plane health
 *   create <task-spec.json>                Submit a new task to the running Control Plane
 *   status [taskId]                        Query one task or list all tasks
 *   pause <taskId>                         Pause an active task
 *   resume <taskId>                        Resume a paused task
 *   cancel <taskId>                        Cancel a task and interrupt active work
 *   continue <taskId>                      Run same-chat continuation preflight & async ordered session close
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { decisionFor, digest, sourcesDigest } from '../../reference-runtime/src/index.mjs';
import { createMockGatewayServer } from '../src/mock-gateway.mjs';
import { HttpGatewayClient } from '../src/gateway-client.mjs';
import { createReferenceAdapter } from '../src/adapter.mjs';
import { createControlPlaneServer } from '../src/server.mjs';

const CP_URL = (process.env.CONTROL_PLANE_URL ?? 'http://127.0.0.1:18790').replace(/\/+$/, '');
const CP_TOKEN = process.env.CONTROL_PLANE_TOKEN ?? '';

async function saveFile(root, relPath, value) {
  const full = join(root, relPath);
  await mkdir(dirname(full), { recursive: true });
  const bytes = typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n';
  await writeFile(full, bytes, 'utf8');
  return { path: relPath, sha256: digest(bytes) };
}

async function api(method, path, body) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (CP_TOKEN) headers.authorization = `Bearer ${CP_TOKEN}`;
  const res = await fetch(`${CP_URL}${path}`, {
    method,
    headers: Object.keys(headers).length > 0 ? headers : undefined,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    console.error(`HTTP ${res.status}:`, data);
    process.exit(1);
  }
  return data;
}

async function runLocalDemo() {
  const workDir = await mkdtemp(join(tmpdir(), 'playbook-demo-'));
  const taskRoot = join(workDir, 'task-demo-01');
  const dbPath = join(workDir, 'state.sqlite');
  const baseSources = [{ repository: 'acme/web-portal', revision: '1'.repeat(40) }];
  const v1Sources = [{ repository: 'acme/web-portal', revision: '2'.repeat(40) }];
  const cases = [
    {
      id: 'CASE-01',
      title: 'Order list filter syncs URL',
      layer: 'ui_e2e',
      requirements: ['REQ-01'],
      targets: ['web-portal'],
      scopePaths: ['acme/web-portal:src/orders/'],
      steps: [{ id: 'S1', action: 'Select paid filter', expected: 'URL shows ?status=paid' }],
    },
  ];

  console.log('==> Starting local Mock L1 Gateway + L3 Control Plane + L2 SQLite Runtime...');

  const mockGw = createMockGatewayServer({
    async onDispatch(req) {
      const input = JSON.parse(await readFile(join(taskRoot, req.meta.inputPath), 'utf8'));
      const { task, workKey, output } = input;
      let payload;
      if (task.stage === 'architecture') {
        const plan = await saveFile(taskRoot, 'evidence/design.md', '# Demo Design\nFilter orders by status.');
        const casesRef = await saveFile(taskRoot, 'evidence/cases.json', cases);
        payload = { workKey, stage: 'architecture', outcome: 'passed', plan, cases: casesRef };
      } else if (task.stage === 'approval') {
        // Simulate human clicking Approve on the interactive card
        const expected = decisionFor(task);
        await fetch(`${gwAddr.baseUrl}/mock/cards/${encodeURIComponent(expected.requestId)}/decide`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...expected, answer: 'approve' }),
        });
        payload = { workKey, stage: 'approval', outcome: 'passed' };
      } else if (task.stage === 'development') {
        const ev = await saveFile(taskRoot, 'evidence/dev-tests.log', 'unit tests: 12 passed, 0 failed');
        payload = { workKey, stage: 'development', outcome: 'passed', sources: v1Sources, evidence: [ev] };
      } else if (task.stage === 'review') {
        const ev = await saveFile(taskRoot, 'evidence/review.md', 'Independent review passed: 0 critical/major findings.');
        payload = { workKey, stage: 'review', outcome: 'passed', sourceDigest: sourcesDigest(v1Sources), evidence: [ev] };
      } else if (task.stage === 'deployment') {
        payload = { workKey, stage: 'deployment', outcome: 'passed', deployments: [{ id: 'web-portal', runId: 'run-demo-1' }] };
      } else if (task.stage === 'validation') {
        const ev = await saveFile(taskRoot, 'evidence/case-01.png', 'mock-png-bytes');
        payload = {
          workKey,
          stage: 'validation',
          outcome: 'passed',
          results: [
            {
              id: 'CASE-01',
              status: 'passed',
              sourceDigest: sourcesDigest(v1Sources),
              casePlanDigest: task.facts.architecture.casePlanDigest,
              deploymentRuns: { 'web-portal': 'run-demo-1' },
              evidence: [ev],
              assertions: [{ id: 'S1', status: 'passed', evidence: [ev] }],
            },
          ],
        };
      } else if (task.stage === 'report') {
        const rep = await saveFile(taskRoot, 'evidence/delivery-report.md', '# Delivery Report\nAll checks passed.');
        payload = { workKey, stage: 'report', outcome: 'passed', report: rep };
      }
      await saveFile(taskRoot, output, payload);
      return { state: 'completed' };
    },
  });

  const gwAddr = await mockGw.listen(0);
  const gateway = new HttpGatewayClient({ baseUrl: gwAddr.baseUrl });
  const adapter = createReferenceAdapter({ platformId: 'acme-demo', gateway, allowMockVerifiers: true });
  const cp = createControlPlaneServer({ database: dbPath, gateway, adapter });
  const cpAddr = await cp.listen(0);

  try {
    const spec = {
      id: 'task-demo-01',
      platformId: 'acme-demo',
      title: 'Demo: Order list status filter (full 7-stage pipeline)',
      mode: 'full',
      root: taskRoot,
      decisionActor: 'ou_owner_alice',
      destination: 'oc_chat_demo',
      sources: baseSources,
      requirements: [{ id: 'REQ-01', coverage: [{ layer: 'ui_e2e', target: 'web-portal' }] }],
      targets: [{ id: 'web-portal', environment: 'preview-task-demo-01' }],
    };

    const created = await fetch(`${cpAddr.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(spec),
    }).then(r => r.json());
    console.log(`  Created task ${created.id} -> stage=${created.stage} status=${created.status}`);

    let current = created;
    while (current.status === 'active') {
      current = await fetch(`${cpAddr.baseUrl}/api/tasks/${current.id}/tick`, { method: 'POST' }).then(r => r.json());
      console.log(`  Tick #${current.sequence}: stage=${current.stage ?? 'DONE'} status=${current.status}`);
    }

    const gwState = await fetch(`${gwAddr.baseUrl}/mock/state`).then(r => r.json());
    console.log(`==> Demo completed! Status=${current.status}, Messages sent=${gwState.messages.length}, Capture closed=${gwState.captures[0]?.closed}`);
  } finally {
    await cp.close();
    await mockGw.close();
    await rm(workDir, { recursive: true, force: true });
  }
}

async function main() {
  const [cmd, arg] = process.argv.slice(2);
  if (!cmd || cmd === '--help' || cmd === '-h') {
    console.log(`Usage: delivery-cli <demo|bootstrap|create|status|pause|resume|cancel|continue> [arg]`);
    process.exit(0);
  }
  if (cmd === 'demo') return runLocalDemo();
  if (cmd === 'bootstrap') {
    const health = await api('GET', '/healthz');
    console.log('Control Plane healthy:', health);
    if (arg) {
      const spec = JSON.parse(await readFile(resolve(arg), 'utf8'));
      console.log(`TaskSpec loaded: id=${spec.id}, platformId=${spec.platformId}, mode=${spec.mode}`);
    }
    return;
  }
  if (cmd === 'create') {
    const spec = JSON.parse(await readFile(resolve(arg), 'utf8'));
    console.log(JSON.stringify(await api('POST', '/api/tasks', spec), null, 2));
    return;
  }
  if (cmd === 'status') {
    const out = arg ? await api('GET', `/api/tasks/${encodeURIComponent(arg)}`) : await api('GET', '/api/tasks');
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  if (['pause', 'resume', 'cancel', 'continue'].includes(cmd)) {
    if (!arg) {
      console.error(`Missing <taskId> for ${cmd}`);
      process.exit(1);
    }
    console.log(JSON.stringify(await api('POST', `/api/tasks/${encodeURIComponent(arg)}/${cmd}`), null, 2));
    return;
  }
  console.error(`Unknown command: ${cmd}`);
  process.exit(1);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
