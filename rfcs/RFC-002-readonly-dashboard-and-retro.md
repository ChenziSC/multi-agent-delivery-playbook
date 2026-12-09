# RFC-002：纯只读全局观测看板与交付后自动复盘（Retro）

> **状态**：`Proposed`（远期演进工程规格 · **暂未在 `v1.1.0` 实现**）
> **目标优先级**：P0 / P1
> **挂载层级**：L3 只读观测层（外挂只读 HTTP/Web 服务 + 终态后置只读分析）
> **是否修改 L2 状态机语义**：**否**（严格只读打开 SQLite 与任务目录产物，绝不写 L2 三表）

---

## 1. 背景与待解决的痛点

IM 群聊擅长低频高价值交互（提单、审批卡、澄清、暂停/继续），但天然是线性消息流，存在两类物理短板：

1. **并行多任务与高维结构化数据不可透视**：同时挂 3–5 个需求，或单任务包含 50+ 分层用例、多轮返修与多轮澄清时，聊天记录无法一屏展示全局进度、待人决策队列与用例执行矩阵；
2. **缺乏交付后量化复盘与准确成本核算**：缺少阶段耗时 vs 等待耗时拆分、返修/阻塞归因，以及容易因流式日志重复行导致 Token 统计失真。

---

## 2. 精确接口与数据契约（对齐 `v1.1.0`）

### 2.1 只读边界与 HTTP 端点契约

只读观测服务挂载独立前缀 `/api/readonly/*`，底层以**物理只读连接**打开与 `DeliveryStore` 同一份 SQLite WAL 文件：

```js
import { DatabaseSync } from 'node:sqlite';

// 物理只读打开：即使代码层出现误写尝试，也会在 SQLite 引擎层被直接拒绝
export function openReadOnlyStore(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 3000;');
  return db;
}

// HTTP 方法硬守卫：所有 /api/readonly/* 仅允许 GET / HEAD，其余一律返回 405
export function assertReadOnlyMethod(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'method_not_allowed_readonly_surface' }));
    return false;
  }
  return true;
}
```

核心端点清单：
- `GET /api/readonly/tasks?status=&page=1&pageSize=20` —— 分页任务总览列表
- `GET /api/readonly/tasks/:taskId` —— 单任务全量只读透视（阶段时间线、用例矩阵、Review 闭环、澄清台账、异常与用量）
- `GET /api/readonly/tasks/:taskId/artifacts/:relPath` —— 仅允许读取 `<task-root>/evidence/` 下的白名单静态证据（截图 `.png/.jpg`、录屏 `.mp4`、JSON 报告），**复用 `reference-runtime/src/evidence.mjs` 同源 `realpath` 防穿越校验**。

### 2.2 聚合视图 TypeScript 契约

```ts
export interface TaskListItem {
  id: string;
  title: string;
  mode: 'full' | 'commit' | 'ui-human';
  status: 'active' | 'needs_human' | 'completed' | 'cancelled';
  stage: string;
  revision: number;
  activeActor: string | null;
  /** 等人类决策或澄清的开放项（供看板顶部待办排序） */
  waitingHumanSinceMs: number | null;
  pendingClarifications: number;
  /** 模块平铺统计：缺损时为 null，不得抛异常 */
  caseStats: { total: number; passed: number; failed: number; blocked: number; skipped: number } | null;
  openReviewIssues: number | null;
  /** 单行加载异常时置为 true，列表仍正常返回该基础行 */
  degraded?: boolean;
  degradedReason?: string;
}

export interface CaseMatrixRow {
  caseId: string;
  title: string;
  tier: string;
  /** key = `rev${revision}-seq${sequence}` */
  rounds: Record<string, {
    status: 'pass' | 'fail' | 'blocked' | 'skipped' | 'carried_forward';
    evidencePaths: string[];
    note?: string;
  }>;
}

export interface TaskDetailView {
  task: TaskListItem;
  timeline: Array<{
    workKey: string;
    stage: string;
    actor: string;
    dispatchedAtMs: number | null;
    finishedAtMs: number | null;
    outcome: string | null;
  }>;
  caseMatrix: CaseMatrixRow[];
  clarifications: Array<{ round: number; question: string; answer?: string; answeredAtMs?: number }>;
  operations: Array<{ key: string; status: string; requestHash: string }>;
  usage: UsageSummary | null;
}
```

### 2.3 单任务降级容错规则

组装列表页时，每条任务必须在独立 `try/catch` 内加载关联产物（`case-plan.json`、`validation-report.json` 等）。如果某历史任务因 schema 演进或磁盘文件缺损解析失败：
- **必须**捕获异常并返回 `{ id, status, degraded: true, degradedReason }`；
- **严禁**因单条损坏任务导致整个 `GET /api/readonly/tasks` 返回 `500`。

---

## 3. 交付后自动复盘（Post-Delivery Retro）与用量去重规范

### 3.1 流式 JSONL 用量统计的 `message.id` 去重算法（防虚高 ~3 倍）

部分 Agent CLI（如多段流式输出的 JSONL 轨迹）会把单次模型响应拆成多条记录，且每条都携带同一份或递增的 `usage` 对象。直接对所有行求和会导致 Token 账单虚高约 3 倍。

**规范算法**：按 `message.id` 归并，同一 `message.id` **只保留最后一条（或各字段取最大值）**后再累加；对不输出 Token 明细的 CLI 明确返回 `accountingMode: 'turns_only'`，严禁估算伪造数字。

```ts
export interface UsageSummary {
  accountingMode: 'token_exact' | 'turns_only' | 'mixed';
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  dedupedMessages: number;
}
```

```js
/**
 * 对流式 JSONL 记录按 message.id 去重累加 Token 用量。
 * @param {AsyncIterable<string> | Iterable<string>} lines
 */
export function aggregateJsonlUsage(lines) {
  const byMessageId = new Map();
  let anonymousSeq = 0;
  let hasTokenRows = false;
  let hasTurnOnlyRows = false;

  for (const raw of lines) {
    if (!raw || !raw.trim()) continue;
    let rec;
    try { rec = JSON.parse(raw); } catch { continue; }

    const msg = rec.message ?? rec;
    const usage = msg?.usage ?? rec.usage;
    if (!usage || typeof usage !== 'object') {
      if (rec.type === 'assistant' || rec.role === 'assistant') hasTurnOnlyRows = true;
      continue;
    }

    hasTokenRows = true;
    const key = msg?.id || rec.message_id || `__anon_${++anonymousSeq}`;
    const prev = byMessageId.get(key) ?? { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 };
    byMessageId.set(key, {
      in: Math.max(prev.in, Number(usage.input_tokens ?? usage.prompt_tokens ?? 0)),
      out: Math.max(prev.out, Number(usage.output_tokens ?? usage.completion_tokens ?? 0)),
      cacheRead: Math.max(prev.cacheRead, Number(usage.cache_read_input_tokens ?? 0)),
      cacheWrite: Math.max(prev.cacheWrite, Number(usage.cache_creation_input_tokens ?? 0)),
    });
  }

  let inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0;
  for (const u of byMessageId.values()) {
    inputTokens += u.in;
    outputTokens += u.out;
    cacheReadTokens += u.cacheRead;
    cacheWriteTokens += u.cacheWrite;
  }

  return {
    accountingMode: hasTokenRows && hasTurnOnlyRows ? 'mixed' : hasTokenRows ? 'token_exact' : 'turns_only',
    turns: byMessageId.size,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    dedupedMessages: byMessageId.size,
  };
}
```

### 3.2 Retro 的「业务资产 vs 编排内核」硬权限边界

任务进入 `completed` 终态后可选触发一次只读 Retro 分析，产出 `<task-root>/evidence/retro-summary.json`：

| 发现归属 | 允许动作 | 禁止动作 |
|---|---|---|
| **目标业务项目资产**（如业务仓 `AGENTS.md` 漏写命令、领域 Skill 规则缺失） | 输出结构化改进建议；仅在人类明确同意后，另开独立分支/PR 提交文档或 Skill 草案供人工 Review | 禁止未经同意自动合入主分支 |
| **编排系统自身**（L1 网关、L2 状态机、L3 控制面、沙箱/运维脚本） | 仅以 `orchestrationFindings` 只读区块记录现象与日志证据，通知系统维护者 | **绝对禁止** Agent 自行编辑编排内核代码、Schema 或宿主配置 |

---

## 4. 反模式清单（Must NOT Do）

- **禁止**在只读看板中添加“直接审批 / 取消 / 强制推进 / 修改数据库”的写端点（写入口必须统一收敛在鉴权完备的 L1 IM 与 L3 控制面 API）；
- **禁止**在 `/api/readonly/tasks/:id/artifacts/*` 中直接拼接路径调用 `readFile`（必须先经 `realpath` 校验且限制在 `<task-root>/evidence/` 目录内，防路径穿越读取宿主机私钥）；
- **禁止**把 Retro 设为阻塞任务完成的同步门禁（Retro 失败或超时不得回滚已完成的交付终态）；
- **禁止**对无 Token 明细的日志按字符数粗略估算并伪装成精确账单。

---

## 5. 验收测试用例矩阵（未来实现必过）

| 用例 ID | Given（前置） | When（触发） | Then（期望断言） |
|---|---|---|---|
| `T2-1` | 只读服务启动并挂载 SQLite DB | 向 `/api/readonly/tasks` 发送 `POST` / `DELETE` | 均返回 HTTP `405 Method Not Allowed` 且带 `Allow: GET, HEAD` |
| `T2-2` | 库中 2 条任务正常、1 条任务的 `case-plan.json` 含损坏 JSON | `GET /api/readonly/tasks` | 返回 HTTP `200`，3 条记录均在列，损坏项标注 `degraded: true` 且不影响另外 2 条 |
| `T2-3` | 攻击路径 `/api/readonly/tasks/t1/artifacts/../../etc/passwd` 与指向库外的软链接 | `GET` 请求 | 均返回 `403` / `400`，拒绝返回任何文件字节 |
| `T2-4` | JSONL 中同一 `message.id = "msg_01"` 出现 3 条递增流式记录（`out: 10, 40, 120`） | 调用 `aggregateJsonlUsage` | `turns === 1`、`outputTokens === 120`（而非 `170`） |
| `T2-5` | 仅有 `type: "assistant"` 无 `usage` 字段的 JSONL 日志 | 调用 `aggregateJsonlUsage` | `accountingMode === 'turns_only'` 且 Token 字段全为 `0` |
| `T2-6` | 任务已含 `terminal.json`，Retro 分析阶段发生超时或报错 | 检查 L2 任务状态 | 任务仍保持 `completed`，终态证据链与交付报告不受任何影响 |
