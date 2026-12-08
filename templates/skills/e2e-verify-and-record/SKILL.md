---
name: e2e-verify-and-record
description: 通过多槽/单槽浏览器文件锁与请求级流量染色，在真实预览环境中按封存 case-plan.json 逐条执行 Playwright 自动化断言、保存独立编号截图与分段录屏，输出 output.json 顶层 results[]。适用于 Phase 2 full 模式的 Validator 角色。
---

# 真机端到端验收与分段录屏（E2E Verify & Record）

> **适用角色**：Validator（真机只读验收）  
> **受管模式兼容**：禁止修改业务源码；禁止删改封存 `case-plan.json` 中的断言。

## 前置门禁
1. 已完成 `runtime-identity-verify` 且全部受测目标通过五要素验真；
2. 已读取隔离测试账号配置（`[TODO: 例如 .env.test 路径，严禁打印明文密码/Cookie]`）。

## 项目定制占位符（接入前替换）
- **浏览器池配置（默认推荐多槽位池；`BROWSER_POOL_MODE=single` 可秒切单槽位）**：`[TODO: 例如 /var/lib/multi-agent-delivery/browser-pool.json，参考 templates/e2e/browser-pool.example.json]`
- **单槽位回退锁文件路径**：`[TODO: 例如 /var/lib/multi-agent-delivery/locks/browser-9222.lock]`
- **写任务槽位粘性文件**：`[TODO: <task-root>/browser-slot.json；中断恢复或增量复验传 preferredSlot + strictSlot: true，遇冷却立即 Fail-Fast]`
- **路由染色策略**：`[TODO: 使用 Playwright context.route 在 BrowserContext 级仅对目标域名注入预览路由头（覆盖主页/子页签/iframe），严禁改宿主机全局代理]`
- **录屏转码工具与硬超时**：`[TODO: 例如 ffmpeg，单次录屏硬超时 300 秒]`

## 标准执行步骤

### 第 1 步：申请可信浏览器槽位锁（默认多槽位池，必须 `try / finally` 释放）
1. 通过池调度器按优先级申请空闲健康槽位的文件锁（含 PID 存活检测与过期回收；若为写任务续跑则使用 `preferredSlot + strictSlot: true`，严禁单进程嵌套申请双锁）。
2. 检查槽位持久化 Profile 的测试账号登录态与绑定 UID 归属：若掉登录走全局登录节流锁受控恢复；若单槽位命中人机验证码写冷却并自动切换至池内其他健康槽位；全池不可用或 `strictSlot` 处于冷却时立即返回 `outcome: "blocked"`, `blocker.kind: "auth"`（附对应槽位远程桌面地址）。

### 第 2 步：逐条执行封存 `case-plan.json`（支持同 `revision` 返工增量复验）
1. 若 `input.json` 携带 `revalidation.mode === "scoped"`，仅对 `revalidation.requiredCaseIds` 执行真实交互与断言；其余 `carriedForwardCaseIds` 无需重跑，由归集脚本自动回填为 `status: "carried_forward"`（带 `carriedFrom` 溯源与原 SHA-256 证据校验）。
2. 对每条必测 `CASE-xx` 按顺序执行 `preconditions` → `steps` → 客观断言；
3. **禁止跳测谎报**：若某条必测 Case 未执行，状态只能记录为 `blocked` / `not_run`，绝不能标为 `passed` 或私自伪造 `carried_forward`；
4. 为关键成功态与所有失败现场保存独立命名截图（如 `CASE-01-step2-pass.png`），并收集对应控制台报错与关键 API 响应状态。

### 第 3 步：验收通过后录制精简分段视频
1. 仅对核心用户路径录制干净的成功态分段视频（使用 `ffmpeg` 转码并校验帧率与时长，设置 300 秒硬超时防卡死）；
2. 挑选最具代表性的视觉证据（最终合入交付报告的截图 + 视频总数不超过 6 项，视频必须附带封面图 `cover` 与 `durationMs`）。

### 第 4 步：归因、数据清理与锁释放
1. 在 `finally` 块中执行每条 Case 的 `cleanup` 清理测试脏数据，并释放浏览器单槽锁；
2. 将全量结果写入 `output.json` 顶层的 `results[]`（符合 `stage-output.schema.json`，所有证据均为 `{ path, sha256 }`）：
   - 全部阻断断言通过 → `outcome: "passed"`；
   - 真实产品缺陷 → `outcome: "failed"`, `failureKind: "product"`（自动回流 Developer 修复）；
   - 账号失效/外部依赖宕机 → `outcome: "blocked"`, `blocker.kind: "environment" | "auth"`。

## 硬禁区
- 严禁通过本地 Mock 拦截接口来冒充真实预览环境验收通过；
- 严禁导出或打印浏览器 Cookie/Token 到日志或截图；
- 严禁修改全局系统代理影响宿主机其他并发任务。
