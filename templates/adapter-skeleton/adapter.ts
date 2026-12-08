/**
 * L3 DeliveryAdapter TypeScript Contract & Minimal Starter Skeleton
 *
 * Strictly aligned 1:1 with `reference-runtime/src/runtime.mjs` and `specs/adapter-contract.md`.
 *
 * To avoid maintaining two parallel 400-line implementations, this file stays deliberately concise:
 * - Use the exported TypeScript interfaces as your compile-time contract;
 * - For the complete, battle-tested zero-dependency implementation (including Fail-Closed defaults,
 *   same-commit live-ready deployment reuse, approval reject materialization, tamper-proof `sealInputs`,
 *   restart-proof report `reconcile`, and `planRevalidation`), see:
 *     `reference-control-plane/src/adapter.mjs`
 */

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

export interface DecisionReceipt {
  state: 'pending' | 'answered';
  requestId: string;
  subjectDigest: string;
  actorId: string;
  receiptId?: string;
  answer?: 'approve' | 'reject';
  feedback?: { comment?: string; evidence: EvidenceRef };
}

export interface DeploymentRun {
  id: string;
  runId: string;
  status: 'succeeded' | 'failed' | 'running';
  environment: string;
  sourceDigest: string;
  evidence: EvidenceRef[];
}

export interface RevalidationPlan {
  mode: 'scoped' | 'full';
  requiredCaseIds: string[];
  carriedForwardCaseIds: string[];
  reason: string;
}

export interface DeliveryAdapter {
  readonly platformId: string;
  verifySources(spec: TaskSpec, sources: SourceSpec[]): Promise<boolean>;
  checkInputs(task: TaskRecord): Promise<boolean>;
  sealInputs(task: TaskRecord): Promise<boolean>;
  prepare(
    task: TaskRecord,
    context: { key: string; input: EvidenceRef; output: string; revalidation?: RevalidationPlan },
  ): Promise<{ actor: string; request: Record<string, unknown> }>;
  readDecision(task: TaskRecord, work: { key: string }, expected: ExpectedDecision): Promise<DecisionReceipt>;
  retireDecision?(task: TaskRecord, work: { key: string }): Promise<void>;
  readDeployments(
    task: TaskRecord,
    proposals: Array<{ id: string; runId?: string; previewUrl?: string }>,
  ): Promise<DeploymentRun[]>;
  readPreview?(
    task: TaskRecord,
    proposal: { url?: string } | undefined,
    sources: SourceSpec[],
  ): Promise<{ url: string; sourceDigest: string; evidence: EvidenceRef[] }>;
  planRevalidation?(task: TaskRecord, baseline: Record<string, any>): Promise<RevalidationPlan | null>;
  deliverReport(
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
  ): Promise<{
    status: 'delivered';
    messageId: string;
    destination: string;
    contentDigest: string;
    sourceDigest: string;
  }>;
}

/**
 * Minimal Fail-Closed starter factory — wire each TODO to your platform APIs,
 * or directly wrap `createReferenceAdapter()` from `reference-control-plane/src/adapter.mjs`
 * and inject your custom `deploymentVerifier` / `previewVerifier` / `mediaUploader`.
 */
export function createPlatformAdapter(platformId: string): DeliveryAdapter {
  return {
    platformId,
    async verifySources() {
      throw new Error('TODO: verify every source repository and commit SHA (see reference-control-plane/src/adapter.mjs)');
    },
    async checkInputs() {
      throw new Error('TODO: verify clarifications.json closed and sealed-inputs.json untampered');
    },
    async sealInputs() {
      throw new Error('TODO: hash approved architecture plan + clarifications into sealed-inputs.json');
    },
    async prepare() {
      throw new Error('TODO: ensure isolated worktree (scripts/worktree-lifecycle.sh), register approval card if needed, return { actor, request }');
    },
    async readDecision() {
      throw new Error('TODO: query L1 gateway card decision and materialize reject comment into evidence file');
    },
    async readDeployments(task) {
      if (task.spec.mode === 'commit') return [];
      throw new Error('TODO: query CI/preview platform + probe X-Runtime-Identity (Fail-Closed)');
    },
    async readPreview() {
      throw new Error('TODO: probe ui-human preview URL X-Runtime-Identity (Fail-Closed)');
    },
    async deliverReport() {
      throw new Error('TODO: validate structured report, send via operation({ execute, reconcile }), and read-back verify');
    },
  };
}
