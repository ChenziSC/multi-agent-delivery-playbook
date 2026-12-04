---
name: requirement-grilling
description: 在编码前对需求文档与源码现状做 3 维预检澄清（范围入口、外部依赖、可测性），只对资料缺口或高优分歧批量发问，产出符合 clarifications.schema.json 的结构化账本。适用于 Architect 与 Leader 在方案设计前或需求变更时使用。
---

# 需求 3 维预检与批量澄清（Requirement Grilling）

> **适用角色**：Architect（主力预检与拟题）、Leader（汇总发问与回填人类答复）  
> **受管模式兼容**：仅产出 `clarifications.json` 与 `blocker.batch`，严禁修改业务源码或擅自替人类拍板高优分歧。

## 何时触发
- 新需求进入 `architecture` 阶段，动手写技术方案之前；
- 需求范围发生显著变化，或收到人类驳回修订意见时。

## 核心工作流

### 第 1 步：先读事实，再判断是否发问（严禁没看代码就瞎问）
1. 读取输入需求文档、关联工单与截图附件。
2. 在只读基线工作区检索涉及的入口代码、接口契约与现有测试：
   - `[TODO: 填写你项目的前端路由/后端接口/共享契约目录，例如 apps/web/src/routes、services/api/internal、packages/contracts]`
3. 凡是能直接从源码、现网规范或既有设计系统确认的细节，**不要去打扰人类**，直接记为证据。

### 第 2 步：强制核查 3 大预检维度
逐项核查并记录客观源码/文档证据：

| 维度键名 | 必查问题 |
|---|---|
| `scope_and_entries` | 本次改动覆盖哪些入口/页面/接口？有哪些明确**不改**的边界？是否存在多端或历史版本兼容问题？ |
| `external_dependencies` | 是否依赖尚未合并的上游接口、数据库变更、配置中心开关、第三方权限或环境变量？ |
| `testability` | 是否具备本地单测与（Phase 2）独立预览验收条件？测试账号、造数方式和核心断言边界是否明确？ |

### 第 3 步：零分歧直通 vs. 批量集中发问
- **全部清晰（无高优分歧）**：写入 `clarifications.json`，设置 `status: "skipped_clear"`、`openHighPriority: 0`，每个维度写明 `status: "clear"` 与具体 `evidence` 路径。
- **存在高优分歧（`hasUnresolvedFork: true`）**：
  - 将所有必须由人类拍板的问题合并为**一个批次**（严禁像挤牙膏一样一轮只问一个问题）；
  - 每个问题必须包含：**冲突背景 + 2–3 个清晰选项 + 1 个明确推荐项及理由**；
  - 输出 `outcome: "blocked"`、`blocker.kind: "clarification"` 及 `blocker.batch`，交给 Leader 一次性推送给负责人（如飞书卡片 / 企微消息 / GitHub Issue 评论）。

### 第 4 步：回填确认结论
- 收到人类答复后，更新 `clarifications.json`：`status: "resolved"`、`openHighPriority: 0`，将每条确认写入 `resolvedItems`（带 `decidedBy` 与消息溯源 ID），随后继续完成技术方案与 `case-plan.json`。

## 质量红线
- 严禁在 `hasUnresolvedFork: true` 时伪造 `status: "skipped_clear"`；
- 严禁提开放式空泛问题（例如“交互细节怎么定？”），必须给可选项与推荐默认项；
- 严禁在未确认高优分歧前“先猜一个方案让 Developer 写着看”。
