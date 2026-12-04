# L2 ↔ L3 通用 Adapter 契约（10 方法规范）

> **核心结论**：L2 状态机内核保持 **100% 业务无关、平台无关**；任何特定组织或业务平台的差异（Git 托管、云文档、CI/Preview 部署、测试环境对账、通知播报）全部收敛在 L3 实现的一个 `DeliveryAdapter` 对象中。只要实现本文档定义的 **10 个标准方法**，新平台即可直接复用整个 L2 确定性编排引擎。

---

## 1. 引擎构造契约

L2 内核只接受三个依赖注入对象，不直接 `import` 任何外部平台 SDK：

```ts
export interface DeliveryRuntimeDeps {
  /** SQLite WAL 持久化引擎（tasks / work / operations 三表） */
  database: StateDatabase;
  /** L1 协作网关客户端（实现 gateway-primitives.md 的 5 大原语） */
  gateway: GatewayClient;
  /** L3 平台适配器（实现本规范的 10 个核心方法） */
  adapter: DeliveryAdapter;
}

export function createDeliveryRuntime(deps: DeliveryRuntimeDeps): DeliveryRuntime;
```

---

## 2. 10 方法契约总览

```mermaid
flowchart TB
    A["1. platformId<br/>平台唯一标识"] --> B["3. verifySources<br/>核验基线分支与 Commit"]
    B --> C["4. checkInputs<br/>3 维预检澄清门禁"]
    C --> D["5. sealInputs<br/>封存需求与澄清快照"]
    D --> E["6. prepare<br/>创建隔离 Worktree 与任务目录"]
    E --> F["7. readDecision / 8. retireDecision?<br/>读取审批卡裁决 / 收回旧卡"]
    F --> G["9. readDeployments<br/>独立查询部署平台终态与目标 SHA"]
    G --> H["10. readPreview<br/>核验目标环境运行身份探针"]
    H --> I["11. deliverReport<br/>回读校验并发布交付报告"]
    L2["贯穿全程：2. deliverStatus<br/>向群聊/外部系统播报状态快照"] -.-> A
```

*(注：`platformId` 为只读属性，外加 10 个核心方法，其中 `retireDecision` 为可选方法。)*

---

## 3. 方法逐项精确定义（TypeScript 风格伪代码，语言无关）

```ts
export interface DeliveryAdapter {
  /** 平台唯一标识（如 "github-feishu-saas"、"gitlab-wecom-erp"），写入 TaskSpec.platformId */
  readonly platformId: string;

  /**
   * [方法 1] 播报任务状态变化（进阶段、阻塞、驳回、完成）
   * 要求：基于 operationKey 幂等；失败不应破坏 L2 数据库事务，由 operations 表重试。
   */
  deliverStatus(ctx: AdapterContext, event: StatusEvent): Promise<DeliveryReceipt>;

  /**
   * [方法 2] 核验目标仓库与基线版本（revision / commit SHA）合法且可达
   * 要求：拒绝不存在的仓库、无效分支或权限不足的目标；返回归一化后的精确 sourcesDigest。
   */
  verifySources(ctx: AdapterContext, sources: SourceSpec[]): Promise<VerifiedSourcesResult>;

  /**
   * [方法 3] 前置输入与澄清完整度硬门禁（Architecture 进入审批/开发前调用）
   * 返回：true 表示所有必查维度已闭环且无未决高优分歧；false 表示阻断推进，需返回澄清。
   */
  checkInputs(ctx: AdapterContext, task: TaskSpec): Promise<boolean>;

  /**
   * [方法 4] 封存需求基线与澄清结论（锁定不可变快照与 SHA-256 摘要）
   * 返回：true 表示封存成功并持久化；false 表示快照缺失或校验失败，拒绝进入后续阶段。
   */
  sealInputs(ctx: AdapterContext, task: TaskSpec): Promise<boolean>;

  /**
   * [方法 5] 为任务准备物理隔离的工作区（Git Worktree / 容器沙箱）与目录骨架
   * 要求：所有工作区路径必须严格位于 <task.root>/workspace/ 之内，支持重入幂等。
   */
  prepare(ctx: AdapterContext, task: TaskSpec): Promise<PreparedWorkspaceResult>;

  /**
   * [方法 6] 读取人类对当前方案/修订版本的最终裁决
   * 要求：必须校验裁决人属于 task.decisionActor 授权集合，仅返回强类型枚举。
   */
  readDecision(
    ctx: AdapterContext,
    task: TaskSpec,
    decisionKey: string,
  ): Promise<DecisionResult>; // { status: 'pending' } | { status: 'decided', decision: 'approve' | 'reject', actorId, comment, decidedAt }

  /**
   * [方法 7 · 可选] 当方案修订或任务重置时，失效/置灰旧版审批卡，防止误点旧卡
   */
  retireDecision?(
    ctx: AdapterContext,
    task: TaskSpec,
    decisionKey: string,
    reason: string,
  ): Promise<void>;

  /**
   * [方法 8] 独立查询真实部署系统（CI/CD、Vercel、Docker/K8s 等）的部署记录与终态
   * 要求：不信任 Agent 自述，直接查询平台真实接口返回实际部署 Commit SHA 与环境地址。
   */
  readDeployments(
    ctx: AdapterContext,
    task: TaskSpec,
    expectedCommits: Record<string, string>,
  ): Promise<DeploymentAuditResult>;

  /**
   * [方法 9] 探测预览环境的运行身份探针（X-Runtime-Identity），校验 5 要素是否就绪
   * 要求：核对 commit、application_id、environment、artifact_id 与非脏构建，防“测到旧版本”。
   */
  readPreview(
    ctx: AdapterContext,
    task: TaskSpec,
    deployments: DeploymentAuditResult,
  ): Promise<PreviewReadinessResult>;

  /**
   * [方法 9.5 · 可选] 同 revision 验证返工后的 Fail-Closed 增量复验规划器
   * 要求：基于真实 git diff(prevSha..currSha)、高危共享路径熔断表、CasePlan.scopePaths
   * 与独立 Reviewer 的 revalidationImpact，输出 { mode: 'scoped' | 'full', requiredCaseIds, carriedForwardCaseIds, reason }。
   */
  planRevalidation?(
    task: TaskSpec,
    previousValidationBaseline: ValidationBaseline,
  ): Promise<RevalidationPlan>;

  /**
   * [方法 10] 发布最终交付报告（云文档 / PR Summary / 群卡片）并执行“发布后回读”校验
   * 要求：必须先校验产物清单与媒体上限，写入外部文档后回读内容完整性，返回持久 URL 与版本号。
   */
  deliverReport(
    ctx: AdapterContext,
    task: TaskSpec,
    report: DeliveryReportPayload,
  ): Promise<DeliveredReportReceipt>;
}
```

---

## 4. 关键返回值类型与硬不变量

### 4.1 为什么 `checkInputs` 和 `sealInputs` 严格返回 `Promise<boolean>`？

- L2 状态机不关心你用什么文档系统（飞书文档、Notion、GitHub Issue 还是本地 Markdown），也不关心业务字段细节。
- L2 只需要一个确定性的布尔门槛：
  - `checkInputs === false` → 强制停留在澄清等待态，并读取结构化阻塞原因广播给人类；
  - `sealInputs === false` → 拒绝签发下一阶段的 `input.json`，防止“未封版的需求边开发边漂移”。

### 4.2 为什么 `readDecision` 只接受 `'approve' | 'reject'`？

- 状态机的分支必须是封闭枚举，杜绝“大概同意 / 看起来行 / 先做着吧”这类模糊自然语言进入内核。
- 如果用户回复了补充意见，L3 治理层将其识别为 `reject`（附带 `comment`）并触发架构修订循环，而非让状态机猜测意图。

### 4.3 `prepare` 的路径安全不变量

- `task.workspaces` 中的每个本地目录，必须通过路径规范化校验（`path.resolve` 后严格以 `${task.root}/workspace/` 为前缀）。
- `task.targets` 中的隔离环境名必须与任务唯一标识保持确定性映射（如 `spaceName === task.id` 或带任务哈希后缀），彻底杜绝多任务复用同一分支或同一预览环境。

### 4.4 `readDeployments` 与 `readPreview` 的双盲对账不变量

```mermaid
sequenceDiagram
    participant Dev as Developer / CI
    participant L2 as L2 状态机
    participant L3 as L3 Adapter
    participant Plat as 部署平台 API
    participant Env as 预览环境探针

    Dev-->>L2: output.json 声明 "已部署 commit abc1234"
    L2->>L3: readDeployments(expected={web: abc1234})
    L3->>Plat: 查询真实部署记录
    Plat-->>L3: 真实 deployedCommit = abc1234, url = https://preview-101.example.com
    L2->>L3: readPreview(url, expected={web: abc1234})
    L3->>Env: GET /_runtime/identity (或读取响应头 X-Runtime-Identity)
    Env-->>L3: { commit: "abc1234", dirty: false, environment: "preview-101" }
    L3-->>L2: ready = true（双盲一致，放行进入 Validation）
```

> **反作弊要点**：即使 Agent 在 `output.json` 里伪造了“部署成功”，只要 `readDeployments` 查不到真实成功记录，或 `readPreview` 探测到的实际进程 `commit` 与 `expectedCommits` 不一致，L2 都会直接拦截推进并报错。

---

## 5. 标准错误码体系（供 L2 决定重试或阻塞）

L3 Adapter 抛出异常时应附带标准 `AdapterErrorCode`，使 L2 能做确定性分流：

| 错误码 | 含义 | L2 默认处理动作 |
|---|---|---|
| `TRANSIENT_NETWORK_ERROR` | 上游 API 超时、5xx、限流 | 指数退避自动重试（记录在 `operations` 表） |
| `AUTH_EXPIRED` | Git / 云文档 / IM / 部署平台凭证过期 | 标记 `blocked`（`kind: "auth"`），通知人工刷新授权 |
| `SOURCE_NOT_FOUND` | 仓库、基线分支或 Commit 不存在 | 立即失败并中止初始化 |
| `WORKSPACE_CONFLICT` | 路径越界或目标分支/环境被其他任务占用 | 触发并发隔离拒绝，禁止覆写 |
| `CLARIFICATION_INCOMPLETE` | `clarifications.json` 存在未决高优项或缺少必查维度 | 阻断流转，退回 Leader 发起人工澄清 |
| `DOCUMENT_TAMPERED` | 方案或需求快照 SHA-256 与封存值不一致 | 立即阻断，要求重新审批 |
| `DEPLOYMENT_MISMATCH` | 部署平台实际 Commit 与待验 Commit 不一致 | 阻断验收，要求重新触发部署 |
| `RUNTIME_IDENTITY_MISMATCH` | 预览环境在线进程的 `X-Runtime-Identity` 与目标版本不符 | 阻断验收，避免“测到旧版本” |
| `REPORT_READBACK_FAILED` | 交付报告发布后回读校验失败（缺失关键段落或链接失效） | 阻断终态，阻止提前释放并发锁 |
