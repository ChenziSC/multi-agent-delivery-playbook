# 03 · L2 确定性状态机与 SQLite 幂等内核

> **一句话核心结论**：L2 内核将复杂的多 Agent 研发流程收口为一个**单进程 SQLite WAL 事务状态机 + 不可变证据校验器 + 外部写入幂等对账账本**——任何状态下进程崩溃重启，都不会丢状态、不会重复建群/发报告/触发重复部署。

---

## 1. 三模式流水线与四大闭环回路

不是所有研发任务都需要走完部署和真机浏览器回归。L2 内核固定内置 **3 条不可变流水线模式**（`full`、`commit`、`ui-human`）和 **4 条自动闭环回路**，由任务创建时的 `spec.mode` 锁定，中途不可漂移：

```mermaid
stateDiagram-v2
    [*] --> architecture: 创建任务 (full / commit / ui-human)
    architecture --> architecture: 信息缺口 blocked(clarification)<br/>负责人回复后原地继续
    architecture --> approval: 通过 3 维预检 + 提交方案与 CasePlan

    approval --> architecture: 负责人驳回 / 确认修订 (revision + 1)
    approval --> development: 原生审批卡批准 (approve)

    development --> review: full / commit 模式提交固定 SHA
    development --> human_acceptance: ui-human 模式提交预览地址

    review --> development: 发现真实产品缺陷 (failureKind=product)<br/>自动返修回路（受 repair 上限约束）
    review --> deployment: full 模式审查通过
    review --> report: commit 模式审查通过

    deployment --> validation: 全部目标通过运行身份强校验 (ready)
    validation --> development: 真机实测产品缺陷 (failureKind=product)<br/>自动返修回路
    validation --> report: 全量 Case 断言通过

    human_acceptance --> development: 人工预览驳回返修
    human_acceptance --> report: 原生验收卡批准

    report --> completed: 发送报告 + 强制回读成功（不可逆终态）
    completed --> [*]
```

| 交付模式 | 固定阶段序列 | 典型适用场景 |
|---|---|---|
| **`full`（7 步全链路）** | `architecture → approval → development → review → deployment → validation → report` | 生产级 Web/跨端/跨服务需求，要求独立测试环境部署 + 真机全断言录屏 |
| **`commit`（5 步代码交付）** | `architecture → approval → development → review → report` | 新平台 Phase 1 冷启动、纯 SDK/CLI/算法库、或无需独立部署环境的重构任务 |
| **`ui-human`（5 步预览验收）** | `architecture → approval → development → human_acceptance → report` | 视觉强主观设计调整、无独立自动化探针的静态原型或端内 H5 预览验收 |

---

## 2. SQLite WAL 三表事务模型与崩溃幂等对账

分布式多 Agent 系统最隐蔽的 Bug 往往发生在**进程崩溃、网络超时丢回包或重复重试**时（例如：已向部署平台提交构建但回包超时，重试时换了新 ID 又起一条重复流水线；或已向群里发了交付报告却因超时重发两次）。

L2 内核通过 **3 张极简 SQLite WAL 表 + 预记账对账（`reconcile`）协议** 彻底根治这类问题：

```mermaid
flowchart LR
    subgraph DB["① SQLite WAL 三表模型（BEGIN IMMEDIATE 排他事务）"]
        T1["<b>tasks</b><br/>PK: id<br/>data: JSON ≤ 50KB 强限制<br/>存 status/stage/rev/seq 与指针"]
        T2["<b>work</b><br/>PK: taskId:rev:seq:stage<br/>FK: task_id · actor<br/>request/receipt/result · consumed(0/1)"]
        T3["<b>operations</b><br/>PK: (task_id, key)<br/>request_hash (SHA-256)<br/>result: NULL 表示结果未知"]
    end

    subgraph EV["② 不可变证据哈希链"]
        E1["task-spec.json + 方案/用例快照<br/>(CasePlanDigest)"]
        E2["sourcesDigest(sources)<br/>排序哈希全部仓库 40 位 SHA"]
        E3["readEvidence()<br/>realpath 防越界 + SHA-256 验签"]
        E1 --> E2 --> E3
    end

    subgraph REC["③ 外部副作用抗崩溃对账 (reconcile)"]
        R1["Step 1: 事务内写入 operations<br/>(确定性 key, result = NULL)"]
        R2["Step 2: execute() 执行外部写入<br/>(建群 / 部署 / 发报告)"]
        R3["正常返回 → 落库 result<br/>同 Key 下次直接复用"]
        R4["崩溃或丢包 → result 仍 NULL<br/>严禁换 Key 重发！下轮进 reconcile()"]
        R5["Step 3: 只读查远端原资源<br/>• 已存在 → 补写 result 接管<br/>• 确认不存在 → 同 Key 安全重放<br/>• 发现无归属孤儿 → 暂停人工介入"]
        R1 --> R2
        R2 --> R3
        R2 --> R4 --> R5
    end

    DB --> EV
    T3 -.-> R1
```

### 2.1 参考 SQLite DDL（Clean-Room 范式）

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

-- 1. 任务快照表：强制限制单行 JSON ≤ 50KB，倒逼所有大产物外置为文件引用
CREATE TABLE IF NOT EXISTS tasks (
  id   TEXT PRIMARY KEY,
  data TEXT NOT NULL
);

-- 2. 单阶段执行轮次表：key = "{taskId}:{revision}:{sequence}:{stage}"
CREATE TABLE IF NOT EXISTS work (
  key      TEXT PRIMARY KEY,
  task_id  TEXT NOT NULL REFERENCES tasks(id),
  stage    TEXT NOT NULL,
  actor    TEXT NOT NULL,
  request  TEXT NOT NULL,
  receipt  TEXT,
  result   TEXT,
  consumed INTEGER NOT NULL DEFAULT 0
);

-- 3. 外部副作用幂等账本：先记账再执行，防重发报告、重复建群与孤儿部署
CREATE TABLE IF NOT EXISTS operations (
  task_id      TEXT NOT NULL REFERENCES tasks(id),
  key          TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  request      TEXT NOT NULL,
  result       TEXT,
  PRIMARY KEY (task_id, key)
);
```

### 2.2 四条不可妥协的内核铁律

1. **50 KB 快照硬上限**：`tasks.data` 严禁塞入长文本日志、完整 Diff 或 Base64 图片，只存状态标量与文件引用（`{ path, sha256 }`），确保每次事务读写都是亚毫秒级。
2. **单次消费锁（`work.consumed`）**：一轮 `work` 完成后在排他事务内将 `consumed` 置为 `1` 并推进 `sequence + 1`，任何迟到的回调或重复 Tick 都无法重复推进状态机。
3. **有界重试与返修计数**：`recover()` 将“工具/瞬时失败重试（`retry:<stage>`）”与“产品缺陷退回返修（`repair:<stage>`）”分开计数；任一计数超过上限立即置为 `paused`（`pauseOrigin = 'system'`）交人类介入，绝不无限循环消耗 Token。
4. **防路径穿越与字节级验签**：`readEvidence(taskRoot, ref)` 必须同时满足四项校验才允许返回字节流——`path` 为相对路径、`realpath` 严格落在 `taskRoot` 内部（防符号链接逃逸）、文件非空、文件字节的 SHA-256 严格等于 `ref.sha256`。

---

## 3. 源版本锁定（`sourcesDigest`）如何杜绝“审 A 测 B”

在多仓并发修改中，最常见的隐蔽漏洞是：Reviewer 刚审完提交 `A`，开发又顺手补推了一个提交 `B`，结果部署和验收测的是 `B`，最终合码进了未经审查的代码。

L2 内核通过确定性函数 `sourcesDigest(sources)` 从数学上锁死这一漏洞：
- 将参与本任务的全部仓库 `{ repository, revision }` 按 `repository` 字典序排序后计算 SHA-256；
- **Review 产出** 必须携带与当前开发产出一致的 `sourceDigest`；
- **Deployment 回执** 必须与同一 `sourceDigest` 绑定；
- **Validation 结果** 必须同时绑定同一 `sourceDigest`、`CasePlanDigest` 以及全部 `deploymentRuns`。

只要任意一个仓库的 Commit SHA 发生变化，旧的审查结论、旧部署与旧验收结果全部自动作废，必须重新走完闭环。
