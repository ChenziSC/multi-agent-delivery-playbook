---
name: runtime-identity-verify
description: 对预览环境的所有受测服务与前端静态入口探测 X-Runtime-Identity 与 X-Runtime-Source-Proof，按五要素硬规则核验在线进程版本与任务目标 Commit 完全一致，防止测到旧版本或串环境。适用于 Validator 与 L3 readPreview。
---

# 运行身份五要素验真（Runtime Identity Verify）

> **适用角色**：Validator（真机验收硬前置）、L3 `readPreview`  
> **受管模式兼容**：只读探测，不修改任何源码或环境状态。

## 项目定制占位符（接入前替换）
- **后端服务探针地址**：`[TODO: 例如 https://api-<environment>.preview.example.com/_runtime/identity]`
- **前端 SPA 探针方式**：`[TODO: 例如抓取 previewUrl 的 HTML 并解析 <script type="application/json" id="runtime-static-identity">]`
- **流量染色头（如使用网关路由）**：`[TODO: 例如 X-Preview-Env: <environment>]`
- **多副本采样次数**：`[TODO: 默认 3 次，至少 >= 3]`

## 标准校验流程（执行任何业务用例前必做）

### 第 1 步：生成随机探测 ID 并执行多次采样
对 `task.targets` 中的每个目标连续发起 $N \ge 3$ 次独立探测请求（携带随机 `X-Runtime-Probe-Id: probe_<nonce>`，并禁用缓存 `Cache-Control: no-cache`）：
- 动态服务：优先解析 HTTP 响应头 `X-Runtime-Identity` 或专用探针 JSON 响应体；
- 静态 SPA：解析 HTML 中的 `<script type="application/json" id="runtime-static-identity">` 并同时核对 `X-Runtime-Source-Proof` 响应头。

### 第 2 步：逐项核对五要素硬规则
| # | 要素 | 通过条件 |
|---|---|---|
| 1 | 协议完整 | `schema_version === "1.0"` 且所有必填字段非空 |
| 2 | Commit 强绑定 | `commit` 与本任务待验 40 位目标 SHA 完全一致 |
| 3 | 应用与环境匹配 | `application_id` 与 `environment` 精确匹配目标配置 |
| 4 | 无脏构建与新鲜度 | `dirty === false`；动态服务回显的 `probe_id` 一致且 `observed_at` 偏移 ≤ 60 秒 |
| 5 | 多副本一致 | 连续 $N \ge 3$ 次采样的 `commit` 与 `artifact_id` 全部相同 |

### 第 3 步：判定输出
- **全部目标通过**：将实测探测快照落盘至 `<task.root>/evidence/runtime-identity.json`（供 `output.json` 顶层 `results[].evidence` 引用），方可放行进入 `e2e-verify-and-record`；
- **任一目标不通过**：**立即中止验收**，输出 `outcome: "blocked"`（`blocker.kind: "environment"`），并在 `blocker.summary` 中附上「期望 Commit/环境 vs 实测 Commit/环境」清晰 Diff。

## 硬禁区
- 严禁跳过运行身份校验直接执行 Playwright 用例；
- 严禁把“返回 HTTP 200”等同于“新代码已生效”；
- 严禁将环境版本错位误报为代码功能缺陷。
