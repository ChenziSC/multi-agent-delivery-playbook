---
name: preview-deploy-watch
description: 为隔离任务分支触发或复用目标预览环境（Vercel / Docker Compose / Kubernetes / CI Pipeline）的部署，本地脚本持续轮询至终态并核对实际部署 Commit SHA。适用于 Phase 2 full 模式的 Developer 角色。
---

# 隔离预览环境部署与终态轮询（Preview Deploy Watch）

> **适用角色**：Developer（仅 `full` 模式 `deployment` 阶段）  
> **受管模式兼容**：仅部署到 `task.targets` 声明的隔离 `environment`，严禁触碰生产环境或其他并发任务的预览环境。

## 项目定制占位符（接入前替换）
- **部署平台与触发命令**：
  - 前端示例（Vercel / Netlify）：`[TODO: 例如 vercel deploy --prebuilt 或等待 GitHub Push 自动触发并通过 gh api 查询 deployment 状态]`
  - 后端示例（Docker Compose / K8s）：`[TODO: 例如 docker compose -p preview-<taskId> up -d --build 或 helm upgrade --install ...]`
- **终态查询命令**：`[TODO: 替换为你的平台部署状态查询脚本，返回 runId / status / deployedCommit / previewUrl]`
- **最大等待超时**：`[TODO: 例如 900 秒]`

## 标准执行步骤

### 第 1 步：核对前置条件（严禁部署未审核代码）
1. 核验本地 `git status --porcelain` 为空，且当前 `HEAD` 精确等于 `input.json` 中 Reviewer 已通过的目标 `commit`。
2. 若目标仓库本任务零代码改动且不在 `task.targets` 内，严禁触发无效部署。

### 第 2 步：单目标同 Commit 复用或幂等触发
1. 按单目标 `(taskId, targetId, targetCommit)` 查询该隔离环境是否已存在同 `commit` 且 `status === "succeeded"` 的既有 Run：
   - 已有同 `commit` 成功 Run 且**当下实时探活（`X-Runtime-Identity` / Readiness）就绪**（含升 `revision` 无改动或多仓返工未改仓）→ **直接复用该 `runId`，免重跑流水线**；
   - 已有同 `commit` 运行中 Run → **直接复用轮询**，不要重复触发造成队列拥堵；
   - 已有旧 `commit` Run 或旧实例探活失效 → 触发新一轮针对当前 `commit` 的部署。

### 第 3 步：本地轮询至明确终态
1. 在单次脚本/命令中按固定间隔（如 15–30 秒）轮询部署状态，直至进入终态（`succeeded` / `failed` / `cancelled` / `timeout`）。
2. 禁止在模型侧手动反复发起零散查询回合消耗上下文，也禁止在部署仍处于 `running` 时提前宣告完成。

### 第 4 步：结构化回报（交由 L3 双盲对账）
- 部署成功：将 `applicationId`、`commit`、`previewUrl`、`runId` 写入 `output.json` 的 `deployment.deployedTargets`；
- 部署失败：收集构建/发布失败的关键日志摘要，区分代码编译问题（`failureKind: "product"`）或平台基础设施异常（`outcome: "blocked"`, `blocker.kind: "environment"`）。

## 硬禁区
- 严禁使用 `--force` 或绕过部署状态查询直接谎报成功；
- 严禁覆盖生产环境、公共基线环境或其他任务的 `environment`；
- 严禁部署包含本地未提交改动的脏构建（`dirty: true`）。
