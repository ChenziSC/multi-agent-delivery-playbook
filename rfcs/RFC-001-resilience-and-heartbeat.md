# RFC-001：长任务软故障自愈、双档活动心跳与执行纪律

> **状态**：`Proposed`（远期演进工程规格 · **暂未在 `v1.1.0` 实现**）
> **目标优先级**：P0
> **挂载层级**：L1 网关适配 / L3 控制面 Watchdog（`reference-control-plane`） / L4 Agent CLI Hook
> **是否修改 L2 状态机语义**：**否**（零修改 `tasks / work / operations` 三表；仅新增 L3 侧 `cp_*` 伴生表与本地心跳目录，并严格服从 `operations` Fail-Closed 约束）

---

## 1. 背景与待解决的痛点

当前稳定版已提供基于 `work.dispatched_at` 与 `stageTimeoutMs` 的阶段停滞看门狗（超时即中断并转 `needs_human`）。在长耗时无人值守场景中，该机制仍有四类现实盲区：

1. **瞬时限流误伤常规恢复预算**：上游 LLM API 偶发 `429 / 529` 限流或过载时，直接计入 `recovery_limit` 或立刻停单叫人，会导致通宵任务反复中断；
2. **进程假死与长耗时工具无法区分**：单一静态 `stageTimeoutMs` 设短会误杀 20–40 分钟的重编译/全量 E2E，设长又无法及时发现已冻结 15 分钟的会话；
3. **配额耗尽 / 合规拒绝引发重试风暴**：已知配额耗尽到 `quotaResetAt` 才恢复，若巡检仍周期性发“继续”或催促提醒，会连续触发无效报错；
4. **Worker 空手收工与僵尸等待单**：模型未写出合法 `output.json` 就提前结束回合导致外层白耗一次重派；人类数日未回复澄清问题导致任务无限期占用巡检资源。

---

## 2. 精确数据契约与存储布局（对齐 `v1.1.0`）

### 2.1 无锁心跳文件布局（不写 SQLite，防乐观锁/写锁竞争）

路径：`<runtime-dir>/heartbeats/<sha256(workKey).slice(0, 16)>.json`（以 `workKey = "${task.id}:${task.revision}:${task.sequence}:${task.stage}"` 隔离；采用「写 `.tmp.<pid>` 再 `rename`」原子落盘，权限 `0o600`）。

```ts
export type HeartbeatEvent = 'prompt' | 'pre_tool' | 'post_tool' | 'stop';

export interface HeartbeatRecord {
  /** L2 幂等工作键：`${task.id}:${task.revision}:${task.sequence}:${task.stage}` */
  workKey: string;
  /** 事件发生时间戳（UTC 毫秒） */
  atMs: number;
  /** 最近一次生命周期事件 */
  event: HeartbeatEvent;
  /** 仅 pre_tool / post_tool 填充，截断至 100 字符 */
  tool?: string;
}
```

### 2.2 L3 软故障伴生表 DDL（复用 `ControlPlaneStateStore` 同一 SQLite WAL 库）

沿用 `reference-control-plane/src/state-store.mjs` 的 `cp_*` 命名约定，不侵入 L2 三表：

```sql
CREATE TABLE IF NOT EXISTS cp_soft_faults (
  work_key           TEXT PRIMARY KEY,
  task_id            TEXT NOT NULL,
  fault_kind         TEXT NOT NULL, -- 'rate_limit' | 'quota_exhausted' | 'compliance_blocked' | 'session_stuck'
  failure_gen        TEXT NOT NULL, -- SHA-256 前 12 位代次哈希，用于跨 Tick 告警去重
  rate_limit_retries INTEGER NOT NULL DEFAULT 0,
  session_replaces   INTEGER NOT NULL DEFAULT 0,
  next_retry_at      INTEGER,       -- UTC ms；未到时间巡检直接跳过
  quota_reset_at     INTEGER,       -- UTC ms；配额恢复时间戳，进入 soft_hold
  tried_models_json  TEXT NOT NULL DEFAULT '[]',
  alerted_gen        TEXT,          -- 已告警过的 failure_gen；同代不重复刷屏
  updated_at         INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cp_soft_faults_task ON cp_soft_faults(task_id);
```

### 2.3 L3 休眠元数据（扩展 `cp_notifications` 或独立 `cp_pause_meta`）

```sql
CREATE TABLE IF NOT EXISTS cp_pause_meta (
  task_id    TEXT PRIMARY KEY,
  reason     TEXT NOT NULL,    -- 'wait_user' | 'manual'
  paused_at  INTEGER NOT NULL, -- UTC ms
  auto_wake  INTEGER NOT NULL DEFAULT 1 -- 1 表示人类回复后自动唤醒
);
```

---

## 3. 确定性算法与边界真值表

### 3.1 双档心跳卡死判定公式

常量默认值（均支持配置覆盖）：
- `MODEL_LOST_AFTER_MS = 15 * 60_000`（15 分钟）
- `TOOL_LOST_AFTER_MS  = 45 * 60_000`（45 分钟）
- `HEARTBEAT_TTL_MS    = 24 * 3600_000`（超过 24h 视为无效心跳，退回 `stageTimeoutMs`）

```js
/**
 * 判断运行中回合是否假死。
 * @param {HeartbeatRecord | null} beat
 * @param {number} turnStartedAtMs  来自 L2 work.dispatched_at（UTC ms）
 * @param {number} nowMs
 * @returns {{ stuck: boolean, idleMs: number, limitMs: number, source: 'heartbeat' | 'fallback' }}
 */
export function evaluateStuck(beat, turnStartedAtMs, nowMs, cfg = {}) {
  const modelLimit = cfg.modelLostAfterMs ?? 15 * 60_000;
  const toolLimit = cfg.toolLostAfterMs ?? 45 * 60_000;
  const ttlMs = cfg.heartbeatTtlMs ?? 24 * 3600_000;

  if (!beat || !Number.isFinite(beat.atMs) || nowMs - beat.atMs > ttlMs) {
    return { stuck: false, idleMs: 0, limitMs: 0, source: 'fallback' };
  }

  // 防跨回合残留：心跳早于本回合派发时刻时，起点切回 turnStartedAtMs 且强制用较短的模型等待档
  const staleFromPrevTurn = Number.isFinite(turnStartedAtMs) && turnStartedAtMs > beat.atMs;
  const fromMs = staleFromPrevTurn ? turnStartedAtMs : beat.atMs;
  const limitMs = !staleFromPrevTurn && beat.event === 'pre_tool' ? toolLimit : modelLimit;
  const idleMs = Math.max(0, nowMs - fromMs);

  return { stuck: idleMs >= limitMs, idleMs, limitMs, source: 'heartbeat' };
}
```

### 3.2 四象限软故障分类器与退避公式

**防坑正则与线性阶梯退避**：

```js
// 严格锚定错误前缀，防止 request_id="req_42918" 或普通日志数字误命中
const RATE_LIMIT_RE = /(?:API\s+Error|HTTP|status(?:\s+code)?|unexpected\s+status)\s*:?\s*(?:429|529)\b/i;

/** 第 k 次（从 0 起）限流续跑前的等待时长：3 → 6 → 9 → 12 → 15 分钟封顶 */
export function rateLimitBackoffMs(k, baseMs = 3 * 60_000) {
  const step = Math.min(Math.max(0, k), 4) + 1;
  return baseMs * step;
}

/** 失败代次去重哈希：同一原因 + 同一恢复时间窗归并为同一代 */
export function computeFailureGen(faultKind, normalizedReason, quotaResetAtMs = 0) {
  return createHash('sha256')
    .update(`${faultKind}|${normalizedReason.trim()}|${quotaResetAtMs || 0}`)
    .digest('hex')
    .slice(0, 12);
}
```

### 3.3 决策真值表（Watchdog 每次 Tick 对单一活跃 `workKey` 求值）

| 序号 | 前置条件 | 判定动作 | 是否消耗 L2 `recovery_limit` | 告警策略 |
|---|---|---|---|---|
| **G0（硬红线）** | L2 `operations` 表中该任务存在 `result IS NULL` 或 `result.status === 'unknown'` 的未对账写操作 | **立即中止一切自愈**，走现有 `reconcile` / 转 `needs_human` | 否 | 沿用现有对账告警 |
| **G1** | 任务总墙钟耗时超过硬上限 `maxTaskWallClockMs` | 停止自愈，转 `needs_human` | 否 | 单次硬超时告警 |
| **F1（限流）** | 命中 `RATE_LIMIT_RE` 且未命中配额耗尽/合规拒绝 | 沿原 `workKey` 设定 `next_retry_at = now + rateLimitBackoffMs(k)`；到点发续跑指令并 `k++` | **否**（独立计数） | 不刷屏叫人，仅写审计日志 |
| **F2（配额）** | 识别出配额耗尽及 `quotaResetAt > now` | 写入 `soft_hold`；在 `now < quotaResetAt` 期间**禁止**普通救活与催促；若 `now >= quotaResetAt` 则自动尝试续跑 1 次 | 否 | 仅在 `alerted_gen !== failure_gen` 时发单次提示/切模型卡 |
| **F3（合规）** | 平台返回策略合规拒绝（如 `409`）且配置了白名单候选模型 | 从白名单选取第一个不在 `tried_models_json` 中的模型切换并记录；候选耗尽后转 `needs_human` | 否 | 仅候选耗尽或未配白名单时告警 |
| **F4（假死）** | `evaluateStuck().stuck === true` | 先调用 L1 `interrupt`；中断成功则发续跑提示；中断失败且 `session_replaces < 1` 时销毁旧会话并在同 `workKey` 重建 1 次干净会话（注入 `git status / git log` 与已有中间产物检查指引） | 仅中断/重建后仍失败才转常规失败计数 | 首次自动重建仅记日志；`session_replaces >= 1` 再次卡死立刻转 `needs_human` |

### 3.4 两个关键 CLI Hook 的防坑锚点

1. **无阻塞心跳 Hook（`PreToolUse` / `PostToolUse` / `UserPromptSubmit` / `Stop`）**：
   - 读取 `stdin` 必须设 `2000ms` 超时（防止宿主未关闭 `stdin` 导致工具调用永久挂起）；
   - 任何异常静默 `process.exit(0)`，**严禁向 `stdout` 输出任何字符**（宿主会将 `stdout` 解析为 Hook 协议 JSON）；
   - 若通过子进程异步落盘/上报，必须使用 `spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref()` 且不走 shell（防工具名注入）。
2. **Worker Stop Hook 出口自检（有界防死循环）**：
   - 常量 `MAX_STOP_BLOCKS = 2`；按 `workKey` 将计数持久化至 `<task-root>/work/.stop-blocks.json`；
   - 放行条件（满足任一即放行）：`output.json` 存在且合法、`blocker` 已显式声明、已拦截次数 `>= MAX_STOP_BLOCKS`、或**计数文件写入失败（宁可少拦一次，绝不无限死循环）**。

### 3.5 等待人工超期自动休眠（`pauseIfWaitingUser`）

- 仅当 `task.status === 'needs_human'` 且阻塞原因为人工澄清/决策、且距最后一次有效人工/Agent 活动超过 `userWaitPauseMs`（默认 `48h`）时，写入 `cp_pause_meta(reason='wait_user', auto_wake=1)` 并暂停巡检；
- **豁免清单**：处于终态验收或人工确认上线阶段（如 `mode='ui-human'` 的最终交付验收等待）绝不自动暂停；
- 人类任意回复经由 L3 Leader 路由命中该任务时，若 `cp_pause_meta.reason === 'wait_user'` 且 `auto_wake === 1`，自动清除休眠标记并立即触发一次 `tick`。

---

## 4. 反模式清单（Must NOT Do）

- **禁止**把高频心跳写入 L2 `tasks` 或 `work` 表（会与状态机 `BEGIN IMMEDIATE` 事务互相抢锁并触发 50 KB 快照膨胀）；
- **禁止**用裸 `/429/` 或 `/529/` 正则匹配整段日志（极易误匹配请求 ID、端口号或行号）；
- **禁止**在 `operations` 存在未对账写记录时执行任何自动续跑或会话重建；
- **禁止**在 `soft_hold` 期间继续推送定时催促消息（会反复唤醒受损会话并放大限流/配额报错）；
- **禁止**把 Stop Hook 的拦截次数做成无上限，或在计数文件写入异常时返回 `block`。

---

## 5. 验收测试用例矩阵（未来实现必过）

| 用例 ID | Given（前置） | When（触发） | Then（期望断言） |
|---|---|---|---|
| `T1-1` | `beat = { event: 'pre_tool', atMs: t0 }`，`turnStartedAt = t0 - 1000` | 在 `t0 + 20min` 与 `t0 + 46min` 分别调用 `evaluateStuck` | `20min` 返回 `stuck: false`（不误杀长命令）；`46min` 返回 `stuck: true` |
| `T1-2` | `beat = { event: 'pre_tool', atMs: t0 }`（上一回合遗留），新回合 `turnStartedAt = t0 + 1h` | 在 `turnStartedAt + 16min` 调用 `evaluateStuck` | 按 `turnStartedAt` + 15m 档计算，返回 `stuck: true` |
| `T1-3` | 错误文本含 `request_id=req_42918`，不含 HTTP 限流错误 | 调用软故障分类器 | **不得**识别为 `rate_limit` |
| `T1-4` | 同一 `workKey` 连续发生 6 次 `API Error: 529` | 每次调用退避与状态更新 | 退避间隔严格为 `3, 6, 9, 12, 15, 15 min`；L2 `recovery_limit` 计数不变 |
| `T1-5` | `operations` 表中存在一条 `result IS NULL` 的未对账写操作，且同时收到 `429` | Watchdog 执行自愈判定 | 命中 `G0` 硬红线，**禁止自动续跑**，转对账/人工流程 |
| `T1-6` | Worker 连续 3 次未写 `output.json` 触发 Stop Hook | 执行 3 次 Hook 判定 | 前 2 次返回 `decision: 'block'`，第 3 次必须返回放行；模拟磁盘只读时第 1 次即 fail-open 放行 |
| `T1-7` | 配额耗尽记录 `quotaResetAt = t0 + 2h` | 在 `t0 + 30m`、`t0 + 60m`、`t0 + 2h + 1m` 分别巡检 | 前两次保持 `soft_hold` 且仅告警 1 次；第 3 次自动解除 `soft_hold` 并触发单次续跑 |
