# L2 ↔ L3 通用 Adapter 契约（权威规范，与 `reference-runtime/` 严格 1:1 对齐）

> **核心结论**：L2 状态机内核（[reference-runtime/src/runtime.mjs](../reference-runtime/src/runtime.mjs)）保持 **100% 业务无关、平台无关**；所有平台差异（Git 托管、云文档、CI/Preview 部署、运行身份探活、增量复验规划、最终报告投递）收敛在 L3 实现的一个 `DeliveryAdapter` 对象中。
>
> 本文档、JSON Schema 与 [templates/adapter-skeleton/adapter.ts](../templates/adapter-skeleton/adapter.ts) 均以 **`reference-runtime/` 为唯一权威契约（Single Source of Truth）**，保证模板骨架可直接注入 `new DeliveryRuntime({ database, gateway, adapter })` 运行。

---

## 1. 引擎构造契约

L2 内核只接受三个依赖注入对象，不直接 `import` 任何外部平台 SDK：

```ts
export interface DeliveryRuntimeDeps {
  /** SQLite WAL 持久化路径（或 ':memory:'） */
  database: string;
  /** L1 协作网关客户端（实现 dispatch / result / interrupt） */
  gateway: GatewayClient;
  /** L3 平台适配器（实现本规范的 DeliveryAdapter 契约） */
  adapter: DeliveryAdapter;
}

export class DeliveryRuntime {
  constructor(deps: DeliveryRuntimeDeps);
}
```

> **L2 与 L3 职责划分说明（关于状态播报 `deliverStatus`）**：
> L2 内核只负责确定性状态迁移与证据核验，**不直接调用群聊进度播报**。状态变更播报（进阶段通知、阻塞卡片、恢复提醒）由 **L3 控制面调度循环** 在每次 `runtime.tick(taskId)` 观察到 `stage / status / issue` 变化后，通过 L1 网关 `POST /gateway/messages/send` 幂等发送（详见 [reference-control-plane/](../reference-control-plane/)）。

---

## 2. 方法调用全生命周期总览

```mermaid
flowchart TB
    A["platformId<br/>平台唯一标识"] --> B["1. verifySources(spec, sources)<br/>核验基线/开发提交可达与合法"]
    B --> C["2. checkInputs(task)<br/>每 tick 门禁：是否存在未消费用户输入"]
    C --> D["3. prepare(task, { key, input, output, revalidation? })<br/>准备工作区并返回静音派单 { actor, request }"]
    D --> E["4. readDecision(task, work, expected)<br/>读取原生审批/人工终验回执<br/>5. retireDecision?(task, work) 取消/修订时收回旧卡"]
    E --> F["6. readDeployments(task, proposals)<br/>full 模式：独立对账部署终态 + X-Runtime-Identity 探活"]
    E -.->|"ui-human 模式"| G["7. readPreview?(task, proposal, sources)<br/>核验预览 URL 与运行身份"]
    F --> H["8. planRevalidation?(task, baseline)<br/>同 revision 验证返工后的 Fail-Closed 增量复验规划"]
    H --> I["9. sealInputs(task) + 10. deliverReport(task, ctx)<br/>封存输入快照，幂等发布报告并回读校验"]
```

---

## 3. 方法逐项精确定义（TypeScript 签名与 `runtime.mjs` 严格一致）

```ts
export interface EvidenceRef {
  /** 相对于 task.root 的路径（禁止绝对路径与软链接逃逸） */
  path: string;
  /** 文件完整字节的 64 位小写 SHA-256 */
  sha256: string;
}

export interface SourceSpec {
  repository: string;
  revision: string;
}

export interface DispatchRequest {
  target: {
    botId: string;
    sessionId: string;
  };
  options: {
    idempotencyKey: string;
    visibility?: 'silent';
  };
  prompt?: string;
  meta?: Record<string, unknown>;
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
  feedback?: {
    comment?: string;
    evidence: EvidenceRef;
  };
}

export interface DeploymentRun {
  /** 对应 TaskSpec.targets[].id */
  id: string;
  runId: string;
  status: 'succeeded' | 'failed' | 'running';
  /** 必须等于 TaskSpec.targets[].environment */
  environment: string;
  /** 必须等于 sourcesDigest(facts.development.sources) */
  sourceDigest: string;
  /** 部署平台查询快照 + X-Runtime-Identity 探活证据 */
  evidence: EvidenceRef[];
}

export interface RevalidationPlan {
  mode: 'scoped' | 'full';
  requiredCaseIds: string[];
  carriedForwardCaseIds: string[];
  reason: string;
}

export interface DeliveryAdapter {
  /** 平台唯一标识（如 "acme-saas"），必须等于 TaskSpec.platformId */
  readonly platformId: string;

  /**
   * [1] 核验基线或开发产出的 sources 仓库与 revision 合法可达
   * 返回 false 时 L2 拒绝 create / revise / development 推进。
   */
  verifySources(spec: TaskSpec, sources: SourceSpec[]): Promise<boolean>;

  /**
   * [2] 每次 tick 前后调用：检查是否存在尚未被消费的高优用户输入或前置澄清未闭环
   * 返回 false 时 L2 抛出 unconsumed_user_input 并暂停推进。
   */
  checkInputs(task: TaskRecord): Promise<boolean>;

  /**
   * [3] report 阶段交付前调用：封存并确认全部用户输入/需求快照已闭合无遗漏
   */
  sealInputs(task: TaskRecord): Promise<boolean>;

  /**
   * [4] 为当前阶段准备工作环境（如首次按需创建隔离 worktree）并构造网关静音派单体
   * 不变量：
   * - 返回的 actor 必须严格等于 request.target.botId；
   * - review 阶段的 actor 不得等于 development 阶段的 actor（物理独立审查）。
   */
  prepare(
    task: TaskRecord,
    context: {
      key: string;
      input: EvidenceRef;
      output: string;
      revalidation?: RevalidationPlan;
    },
  ): Promise<{ actor: string; request: DispatchRequest }>;

  /**
   * [5] approval / human_acceptance 阶段调用：独立读取人类审批卡裁决回执
   * 仅当 state === 'answered' 且 requestId/subjectDigest/actorId 与 expected 全匹配时放行；
   * 若 answer === 'reject' 且附带 feedback.evidence，L2 自动触发 revise() 升版重议。
   */
  readDecision(
    task: TaskRecord,
    work: WorkRecord,
    expected: ExpectedDecision,
  ): Promise<DecisionReceipt>;

  /**
   * [6 · 可选] 任务取消或 revise() 时失效/置灰旧审批卡，防止误点过期按钮
   */
  retireDecision?(task: TaskRecord, work: WorkRecord): Promise<void>;

  /**
   * [7 · Phase 2 full 模式] 独立对账部署平台真实终态 + 目标环境运行身份（X-Runtime-Identity）
   * 重要说明：full 模式下 L2 在 deployment 阶段调用本方法，不会再单独调用 readPreview；
   * 因此本方法必须同时完成「部署平台 Commit 对账」与「目标环境 X-Runtime-Identity 探活」
   * （或复查同 Commit 既已就绪的现网环境实现零等待复用），并把探活快照放入 evidence[]。
   */
  readDeployments(
    task: TaskRecord,
    proposals: Array<{ id: string; runId?: string; previewUrl?: string }>,
  ): Promise<DeploymentRun[]>;

  /**
   * [8 · ui-human 模式] development 阶段完成后，核验供人工终验的预览 URL 与运行身份
   */
  readPreview?(
    task: TaskRecord,
    proposal: { url?: string; environment?: string } | undefined,
    sources: SourceSpec[],
  ): Promise<{ url: string; sourceDigest: string; evidence: EvidenceRef[] }>;

  /**
   * [9 · 可选] 同 revision 验证返工后的 Fail-Closed 增量复验规划器
   * 基于 git diff(baseline.sources..current.sources)、高危共享路径熔断表、
   * CasePlan.scopePaths 与 Reviewer.revalidationImpact 计算 requiredCaseIds 与 carriedForwardCaseIds。
   */
  planRevalidation?(
    task: TaskRecord,
    previousValidationBaseline: ValidationBaseline,
  ): Promise<RevalidationPlan | null>;

  /**
   * [10] report 阶段调用：发布最终交付报告并执行发布后回读校验
   * 必须通过入参 operation(opKey, request, { execute, reconcile }) 包装外部写入，
   * 确保网络丢回执时不重复发群，且返回 { ...expected, status: 'delivered', messageId }。
   */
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
```

---

## 4. 关键设计不变量与双盲对账说明

### 4.1 为什么 `full` 模式由 `readDeployments` 一体化完成“部署对账 + 探针验真”？

```mermaid
sequenceDiagram
    participant Dev as Developer / CI
    participant L2 as L2 DeliveryRuntime
    participant L3 as L3 Adapter.readDeployments
    participant Plat as 部署平台 API
    participant Env as 预览环境探针

    Dev-->>L2: output.json 声明 deployments: [{ id, runId }]
    L2->>L3: readDeployments(task, proposals)
    L3->>Plat: 查询真实部署记录（或检查同 Commit 已有成功 Run）
    Plat-->>L3: deployedCommit == expected, environment == preview-101
    L3->>Env: GET /_runtime/identity (连续 >= 3 次采样)
    Env-->>L3: { commit, dirty: false, environment, artifact_id }
    L3-->>L2: DeploymentRun[] (含部署与探活 evidence SHA-256)
    L2->>L2: assertDeployments() 通过后放行进入 Validation
```

- **同 Commit 现网就绪复用**：如果上一轮开发代码无改动（`sourcesDigest` 未变），`readDeployments` 可先探测目标环境 `X-Runtime-Identity` 确认在线进程已是该 Commit 且 `dirty === false`，直接复用既有成功 `runId` 跳过重复构建，同时保持 100% 证据闭环。
- **`ui-human` 模式为什么单独调 `readPreview`**：因为 `ui-human` 流程没有 `deployment` 和 `validation` 阶段，直接在 `development` 结束后通过 `readPreview(task, value.preview, value.sources)` 校验人工即将打开的预览地址与版本一致。

### 4.2 为什么 `readDecision` 强绑定 `requestId + subjectDigest + actorId`？

- `decisionFor(task)` 把 `(task.id, task.revision, task.stage, subjectDigest, task.spec.decisionActor)` 哈希为唯一 `requestId`。
- 只要文档或方案内容发生 1 字节改动，`subjectDigest` 立刻变化，旧审批卡回执会被 `assertDecision` 自动拒收，杜绝“批了 A 版本却跑去开发 B 版本”。

### 4.3 `deliverReport` 为什么必须走 `operation({ execute, reconcile })`？

- 发送群消息或发布云文档属于**不可自动回滚的外部副作用**。
- 如果 `execute` 实际写入成功但 HTTP 响应因 `ECONNRESET` 丢失，`operations` 表会处于 `pending`；下次 `tick` 不会盲目重发 `execute`，而是执行 `reconcile` 去上游查重确认是否已送达，彻底消灭重复发报告。
