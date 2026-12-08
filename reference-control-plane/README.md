# L3 Reference Control Plane, Mock L1 Gateway & CLI

> **零外部依赖 · 一条命令本地跑通全 7 阶段状态机**（Node.js 22.5+ 原生 `http` + `node:sqlite`）。

本目录补齐了 L2 状态机内核（[reference-runtime/](../reference-runtime/)）之上的完整可运行 **L3 平台治理控制面** 与 **本地 Mock L1 网关**，既可直接作为个人/团队接入 L3 的起始代码，也能在没有任何飞书/企微账号的情况下 5 秒跑通完整多机器人交付闭环。

## 5 秒一键体验完整 7 阶段 Demo

```bash
npm --prefix reference-control-plane run demo
```

运行全套端到端集成测试（真实 HTTP Mock Gateway + L3 Control Plane Server + SQLite WAL + 五重并发准入 + `@Leader` 4 路路由 + 增量复验 + 同 Commit 复用）：

```bash
npm --prefix reference-control-plane test
```

## 模块结构

| 文件 | 工程职责 |
|---|---|
| [src/http-utils.mjs](src/http-utils.mjs) | 共享 HTTP JSON 读写（1 MiB 上限）、`timingSafeEqual` 鉴权与文件名安全清洗 |
| [src/state-store.mjs](src/state-store.mjs) | SQLite WAL 伴生表持久化（`cp_captures` / `cp_notifications`）与 `project-config.json` 加载器 |
| [src/admission.mjs](src/admission.mjs) | 五重并发隔离准入控制器（群独占、环境独占、`realpath` 目录边界、6 Bot 物理互斥、目标白名单） |
| [src/revalidation.mjs](src/revalidation.mjs) | Fail-Closed 增量复验规划器（真实 `git diff` + 高危共享路径熔断 + `CasePlan.scopePaths` + Reviewer `revalidationImpact`） |
| [src/leader-router.mjs](src/leader-router.mjs) | IM 消息归一化（`normalizeMessageContent`）、`@Leader` 4 路显式路由与终态先非 Leader 后 Leader 异步关会话 |
| [src/gateway-client.mjs](src/gateway-client.mjs) | 实现 [specs/gateway-primitives.md](../specs/gateway-primitives.md) 全部 HTTP 原语的真实客户端 |
| [src/mock-gateway.mjs](src/mock-gateway.mjs) | 本地零依赖 Mock L1 网关（含审批卡决策、消息注入、幂等查重与回读校验） |
| [src/adapter.mjs](src/adapter.mjs) | 与 [reference-runtime/](../reference-runtime/) 严格 1:1 对齐的可运行 `DeliveryAdapter`（Fail-Closed 默认、同 Commit 复用、报告校验） |
| [src/server.mjs](src/server.mjs) | 可独立启动的 L3 HTTP 控制面守护进程（`/healthz`、`/api/tasks`、Tick Loop、状态播报与终态解绑） |
| [bin/delivery-cli.mjs](bin/delivery-cli.mjs) | 运维 CLI：`demo` / `bootstrap` / `create` / `status` / `pause` / `resume` / `cancel` / `continue` |
