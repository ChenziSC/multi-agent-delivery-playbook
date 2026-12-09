# RFC-004：L3 轻量 Epic 父子编排与零包袱集成收口

> **状态**：`Proposed`（远期演进工程规格 · **暂未在 `v1.1.0` 实现**）
> **目标优先级**：P2
> **挂载层级**：L3 控制面外挂协调层（`reference-control-plane` Epic Coordinator）
> **是否修改 L2 状态机语义**：**否**（零修改 L2 三表；每个子任务与集成任务均为标准 L2 单任务实例）

---

## 1. 背景与待解决的痛点

当前单任务 L2 流水线（1 开发 + 1 独立 Review + 1 独立验收）最适合 **1–5 人日**的需求。当单个需求超过 5 人日、涉及跨仓库联动或十余个子模块改造时，单会话串行推进会出现：

1. **墙钟耗时叠加**：彼此解耦的子模块无法并行开发与局部评审；
2. **上下文膨胀**：长对话后模型容易遗忘早期架构约束；
3. **大 Diff 审查失真**：数千行跨模块改动一次性交给单个 Reviewer，注意力被严重稀释。

---

## 2. 精确数据契约与 SQLite 扩展表（对齐 `v1.1.0`）

### 2.1 L3 Epic 伴生表 DDL（复用 `ControlPlaneStateStore` 同一 SQLite WAL 库）

严格沿用 `cp_*` 命名，**零触碰** L2 `tasks / work / operations` 三表：

```sql
CREATE TABLE IF NOT EXISTS cp_epics (
  epic_id             TEXT PRIMARY KEY,
  title               TEXT NOT NULL,
  status              TEXT NOT NULL, -- 'planning' | 'subtasks_running' | 'integrating' | 'completed' | 'needs_human' | 'cancelled'
  spec_json           TEXT NOT NULL, -- 封存后的 EpicSpec JSON
  integration_task_id TEXT,          -- Stage 2 创建的标准 L2 mode='full' 任务 ID
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS cp_epic_subtasks (
  epic_id        TEXT NOT NULL REFERENCES cp_epics(epic_id),
  subtask_index  INTEGER NOT NULL,
  task_id        TEXT NOT NULL UNIQUE, -- 对应 L2 tasks.id（mode='commit'）
  title          TEXT NOT NULL,
  branch_name    TEXT NOT NULL,
  scope_json     TEXT NOT NULL,        -- 该子任务独占的 repo/path 边界数组
  merge_order    INTEGER NOT NULL,     -- 集成期合并顺序（升序）
  status         TEXT NOT NULL,        -- 'pending' | 'running' | 'passed' | 'failed' | 'cancelled'
  summary_path   TEXT,                 -- 过审后产出的精炼交付摘要路径
  PRIMARY KEY (epic_id, subtask_index)
);
```

### 2.2 `EpicSpec` 契约结构

```ts
export interface SubTaskScope {
  repo: string;
  /** 允许修改的目录前缀或精确路径（相对仓库根，规范化为 POSIX 路径） */
  paths: string[];
}

export interface EpicSubTaskSpec {
  id: string;
  title: string;
  mergeOrder: number;
  scopes: SubTaskScope[];
  /** 明确描述接口契约与局部验收标准 */
  objective: string;
}

export interface EpicSpec {
  epicId: string;
  title: string;
  designDocPath: string;
  maxParallelSubTasks: number; // 推荐默认 2，硬上限 3
  subTasks: EpicSubTaskSpec[];
}
```

---

## 3. 核心算法与确定性流转规则

### 3.1 拆解前置门禁：单模块短路与边界重叠检测

在创建子任务前，必须先通过两道确定性校验：

1. **单模块自动短路（Skip）**：若 `epicSpec.subTasks.length <= 1`，**直接跳过 Epic 层**，创建普通单任务 `mode = 'full'`，确保中小需求零额外开销；
2. **路径重叠门禁（`detectScopeOverlap`）**：同一仓库内任意两个子任务的声明路径若存在前缀包含或完全相等（例如子任务 A 声明 `packages/core/`、子任务 B 声明 `packages/core/auth/`），**禁止并行扇出**，返回冲突清单要求架构师重新划分边界或降级为单任务。

```js
function normPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

function pathsOverlap(a, b) {
  const na = normPath(a);
  const nb = normPath(b);
  if (!na || !nb) return true; // 空路径等价仓库根，与任何路径重叠
  return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

/**
 * 检测并行子任务之间是否存在同仓库修改面重叠。
 * 返回空数组表示边界干净、允许并行扇出。
 */
export function detectScopeOverlap(subTasks) {
  const overlaps = [];
  for (let i = 0; i < subTasks.length; i++) {
    for (let j = i + 1; j < subTasks.length; j++) {
      for (const sa of subTasks[i].scopes ?? []) {
        for (const sb of subTasks[j].scopes ?? []) {
          if (sa.repo !== sb.repo) continue;
          for (const pa of sa.paths ?? []) {
            for (const pb of sb.paths ?? []) {
              if (pathsOverlap(pa, pb)) {
                overlaps.push({
                  repo: sa.repo,
                  subTaskA: subTasks[i].id,
                  pathA: pa,
                  subTaskB: subTasks[j].id,
                  pathB: pb,
                });
              }
            }
          }
        }
      }
    }
  }
  return overlaps;
}
```

### 3.2 三段式状态推进真值表

| Epic 当前状态 | 子任务/集成任务观测态 | Epic 下一步动作 |
|---|---|---|
| `subtasks_running` | 存在 `pending` 子任务且运行中数量 `< maxParallelSubTasks` | 经由 L3 既有五重并发准入拉起下一个 `mode='commit'` 标准 L2 任务 |
| `subtasks_running` | 任一子任务进入 `needs_human` / `cancelled` | **阻断进入集成期**；标记 Epic 为 `needs_human` 并播报失败子任务摘要，等待人工介入 |
| `subtasks_running` | 全部子任务均到达 L2 `completed` | 1. 触发所有子任务会话回收（保持在线会话峰值不变）；<br>2. 组装 `mergeContext.json`；<br>3. 创建 1 个干净的集成任务（`mode='full'`）并将 Epic 置为 `integrating` |
| `integrating` | 集成任务到达 `completed` | Epic 置为 `completed` 并播报全局交付报告 |
| `integrating` | 集成任务在 Review 或验收被打回 | **全部由集成任务内部（`Dev-0 / Review-0`）闭环返修**，严禁重新唤醒已回收的 `SubTask-1..N` |

### 3.3 零包袱集成上下文（`mergeContext.json`）组装规范

进入 Stage 2 时，**绝不把各子任务动辄数万字的原始对话历史灌给集成开发角色（`Dev-0`）**，仅生成结构化、精炼的 `mergeContext.json` 作为集成任务的只读输入：

- `epicDesignDoc`：总体架构方案与决策摘要；
- `orderedBranches`：按 `mergeOrder` 升序排列的过审分支列表（含最终 `commitSha` 与改动文件清单）；
- `subTaskSummaries`：每个子任务过审后的结构化交付摘要与未决跨模块接口说明；
- `integrationInstructions`：明确指示 `Dev-0` 按顺序合并分支、处理跨模块粘合与冲突、交由 `Review-0` 做跨模块契约与全局架构复审。

---

## 4. 反模式清单（Must NOT Do）

- **禁止**把父子编排逻辑塞进 L2 `DeliveryRuntime`（L2 必须对 Epic 的存在完全无感知）；
- **禁止**在存在核心文件重叠时强行并行扇出（后期三方合并冲突成本远超串行开发）；
- **禁止**跳过子任务会话回收直接启动集成任务（会同时翻倍消耗并发槽位与宿主机资源）；
- **禁止**在集成期联调返工时同时唤醒旧子任务会话改同一条集成分支（必然导致分支覆写与状态撕裂）；
- **禁止**绕过 L3 现有五重并发准入强行同时拉起超过上限的子任务。

---

## 5. 验收测试用例矩阵（未来实现必过）

| 用例 ID | Given（前置） | When（触发） | Then（期望断言） |
|---|---|---|---|
| `T4-1` | `subTasks.length === 1` | 提交 Epic 创建请求 | 自动短路跳过 Epic 层，直接创建 1 个标准 L2 `mode='full'` 任务 |
| `T4-2` | SubTask A 声明 `repo-1: packages/core`，SubTask B 声明 `repo-1: packages/core/auth` | 调用 `detectScopeOverlap` | 返回非空重叠列表，拒绝并行扇出 |
| `T4-3` | 2 个无重叠子任务均以 `mode='commit'` 到达 `completed` | Epic Coordinator 执行 Tick | 先触发 2 个子任务会话回收，再自动创建 1 个 `mode='full'` 集成任务并产出按 `mergeOrder` 排序的 `mergeContext.json` |
| `T4-4` | 2 个子任务中 1 个 `completed`、1 个 `needs_human` | Epic Coordinator 执行 Tick | **不得**创建集成任务；Epic 转 `needs_human` 并标明阻塞子任务 |
| `T4-5` | 集成任务在验收阶段被打回开发 | 检查子任务状态 | `SubTask-1..2` 保持已回收终态不被唤醒，返修完全在集成任务内闭环 |
