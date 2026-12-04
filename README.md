# Multi-Agent Delivery Playbook

> **一句话核心结论**：面向复杂多仓研发场景的**确定性多机器人端到端交付体系**学习教材与跨平台架构蓝图——通过 **L1–L4 四层解耦架构 + 6 角色物理隔离 + SQLite 幂等状态机 + 运行身份强绑定验真**，把人工介入压缩为“澄清 → 审批 → 终验”3 个低频锚点，同时守住独立审查与真机验收的质量下限。

---

## 一页纸导读（SCQA）

- **背景（Situation）**：编码 Agent（如 Codex CLI、Claude Code、Gemini CLI、OpenCode）在单文件、小改动上已极具生产力。
- **冲突（Complication）**：进入跨仓协议改动、多入口前端联动、独立测试环境部署与真机回归等生产级复杂需求后，单会话交互模式暴露出两类硬天花板：
  1. **人介入效率瓶颈**：单 Agent 每次提示词通常只能完成一个子阶段，每步结束都须人工切换上下文、Review 中间结论并组织下一步提示词；
  2. **系统性质量风险**：同会话既写代码又自审导致“自审失真”、遇难缠问题易私放验收口径、缺运行身份校验导致“CI 绿了但测到旧版本”、多窗口并行缺资源锁易互踩环境。
- **问题（Question）**：如何设计一套**不绑定任何特定厂商工具**、可随时平替底层 IM / Git / 部署 / 验收平台的多机器人工程交付体系？
- **答案（Answer）**：把整套系统解耦为 **L1 协作交互网关 + L2 确定性状态机内核 + L3 平台治理控制面 + L4 隔离执行/探针/SSOT 角色提示词**，所有外部平台均抽象为可插拔能力槽位（Pluggable Slots），遵循 **「软思考靠 Prompt、硬红线靠代码、状态迁移全幂等」** 三大铁律。

---

## 四层解耦全景图

```mermaid
flowchart TB
    subgraph L1["L1 · 协作交互网关层（可插拔 IM 槽位）"]
        direction LR
        IM["飞书 / 企业微信 / Slack / Discord"]
        GW["开源 BotMux (deepcoldy/botmux) 或自建多 Bot 网关<br/>多 AppID 隔离 · 持久化消息游标 · 原生审批卡 · 静音派单"]
        IM <--> GW
    end

    subgraph L2["L2 · 确定性状态机内核（100% 通用零业务硬编码）"]
        direction LR
        SM["三模式流水线<br/>full (7步) / commit (5步) / ui-human (5步)"]
        DB["SQLite WAL 三表事务<br/>tasks · work · operations"]
        EV["不可变证据链<br/>SHA-256 · sourcesDigest · reconcile 对账"]
        SM <--> DB
        DB <--> EV
    end

    subgraph L3["L3 · 平台治理控制面（配置驱动 Adapter 插件）"]
        direction LR
        ISO["五重并发隔离准入"]
        ROUTE["显式 @Leader 路由<br/>讨论/审批代答/修订"]
        GATE["全生命周期 4 道硬门禁<br/>预检澄清 · 文档防篡改 · 部署对账 · 回读交付"]
        CONT["终态自动释放<br/>同群原地接续"]
    end

    subgraph L4["L4 · 隔离执行、运行身份与角色能力层（按平台插拔）"]
        direction LR
        WT["Git Worktree + 独立预览环境<br/>GitHub/GitLab · Vercel/Docker/K8s"]
        ID["多栈运行身份探针<br/>Go / Node / Static SPA (X-Runtime-Identity)"]
        E2E["持久化浏览器单槽租约<br/>Playwright + CDP + 流量染色 + 分段录屏"]
        PR["6 角色 SSOT 分层提示词<br/>_common.md + roles/*.md + 领域 Skills"]
    end

    L1 <-->|"HTTP Webhook / Admin API"| L2
    L2 <-->|"10 方法通用 Adapter 契约"| L3
    L3 <-->|"不可变 input.json / output.json"| L4
```

---

## 可插拔能力槽位总览（厂商无关）

本教材默认以 **开源 BotMux（[deepcoldy/botmux](https://github.com/deepcoldy/botmux)） + 飞书/企业微信 + GitHub** 作为具体示例，但每个外部能力都设计为标准槽位，可按真实项目技术栈随时平替：

| 能力槽位 | 核心工程职责 | 轻量/个人落地示例 | 企业级常见平替 | Phase 1 是否必选 |
|---|---|---|---|---|
| **代码托管与 PR** | 隔离分支、PR/MR、Diff 与 CI 校验 | GitHub | GitLab / Bitbucket / 自建 Git | 必选 |
| **人机群聊入口** | 多 Bot 群协同、澄清问答、原生审批卡、交付播报 | 开源 BotMux + 飞书 / 企业微信 | Slack (Bolt) / Discord / GitHub PR Bot | 必选 |
| **编码 Agent CLI** | 受管回合内的代码读写、命令执行与推理 | Codex CLI / Claude Code / Gemini CLI / OpenCode | 任意支持非交互执行的 Agent CLI | 必选 |
| **隔离工作区** | 一任务一独立代码目录，防并发覆盖 | `git worktree` + 轻量脚本 | 容器沙箱 / 远程云开发环境 | 必选 |
| **预览测试环境** | 为隔离分支启动可独立访问的测试实例 | Vercel / Netlify Preview（前端）、Docker Compose（后端） | Kubernetes Preview Namespace / 内部泳道平台 | 仅 Phase 2 必选 |
| **真机自动验收** | 模拟真实用户交互断言、截图与分段录屏 | Playwright + CDP 持久化 Profile + `ffmpeg` | Cypress / Puppeteer / API 集成测试（纯后端） | 仅 Phase 2 必选 |

---

## 学习路径与仓库导航

### 1. 体系化工程教材（`docs/`）
1. [01 · 设计哲学与架构取舍](docs/01-design-philosophy.md) —— 为什么需要多机器人、人介入效率分析、核心不变量与 5 大架构取舍。
2. [02 · 四层解耦架构与可插拔能力槽位](docs/02-architecture-and-slots.md) —— L1–L4 职责边界、6 大槽位平替原则与能力复用矩阵。
3. [03 · L2 确定性状态机与 SQLite 幂等内核](docs/03-state-machine-and-idempotency.md) —— 三模式流程、SQLite WAL 三表模型、SHA-256 证据链与崩溃 `reconcile` 对账。
4. [04 · L3 平台治理控制面与人机协同](docs/04-governance-and-collaboration.md) —— 五重并发隔离、显式 `@Leader` 路由、3 维预检澄清、4 道生命周期硬门禁与同群原地接续。
5. [05 · 6 机器人角色提示词工程设计](docs/05-prompt-architecture.md) —— 物理拆分原则、SSOT 分层编译、异构模型分工与「Prompt 软引导 + 代码硬门禁」双保险。
6. [06 · L4 运行身份探针与真机验收底座](docs/06-runtime-identity-and-e2e.md) —— Go/Node/SPA 三栈运行身份证明、单槽浏览器文件锁、路由级流量染色与分段录屏。
7. [07 · 任意业务平台从 0 接入指南](docs/07-onboarding-any-platform.md) —— Phase 1（1–2 天 `commit` 模式冷启动）→ Phase 2（`full` 模式真机闭环）与同机多平台隔离。
8. [08 · 白板项目接入准备与 Skill 渐进沉淀指南](docs/08-project-readiness-and-skills.md) —— 划清“搭平台 vs 备项目”边界、白板项目体检清单、Skills 三层金字塔与从 0 到 N 的造血飞轮。
9. [09 · 生产实战 12 大暗坑与确定性解法](docs/09-field-tested-pitfalls.md) —— Worktree 同分支锁、TaskQueue 防饥饿、终态漏解绑、异步交接超时、2-Tick 告警防抖、IM 回读改写、孤儿 Run、`dispatch_unknown`、DBSC 掉登录、存量基线噪音、软链接/PATH 漂移与全局检索风控。

### 2. 白板项目一键启动入口（Starter Kit & Reference Kernel）
- **零依赖 L2 参考内核（可直接运行）**：[reference-runtime/](reference-runtime/) —— 基于 Node.js 22+ 原生 `node:sqlite` 的 Clean-Room 可运行 L2 状态机内核（含 SQLite WAL 三表、`carried_forward` 门禁、`TaskQueue`、`ErrorDebouncer` 与完整单测）。
- **AI 引导式初始化**：[BOOTSTRAP.md](BOOTSTRAP.md) —— 把本仓库与你的白板项目一起交给 Coding Agent，自动体检并生成定制化 `AGENTS.md`、配置、提示词与骨架 Skills。
- **目标业务仓最小模板**：[templates/target-repo-AGENTS.example.md](templates/target-repo-AGENTS.example.md) —— 30–60 分钟让白板项目达到 Phase 1 准入标准。
- **端到端全流程黄金样板**：[examples/sample-task-walkthrough/](examples/sample-task-walkthrough/) —— 虚构跨仓需求从初始化、澄清、Review 打回修复到交付报告的完整 JSON 快照。

### 3. 语言无关协议规范（`specs/`）
- [L1 网关 5 大标准原语契约](specs/gateway-primitives.md)
- [L2 ↔ L3 10 方法通用 Adapter 契约](specs/adapter-contract.md)
- [通用运行身份规范 `X-Runtime-Identity`](specs/runtime-identity-spec.md)
- 5 套标准运行期 JSON Schema：[task-spec](specs/schemas/task-spec.schema.json) · [stage-output](specs/schemas/stage-output.schema.json) · [clarifications](specs/schemas/clarifications.schema.json) · [case-plan](specs/schemas/case-plan.schema.json) · [delivery-report](specs/schemas/delivery-report.schema.json)

### 4. Clean-Room 通用模板、探针代码与可执行脚本（`templates/` & `scripts/`）
- **脱敏通用 Skills 模板库（9 套）**：[templates/skills/](templates/skills/)（Phase 1 必选 4 套 + Phase 2 进阶 4 套 + 业务孵化母板 1 套）
- **6 角色 SSOT 提示词模板**：[templates/prompts/](templates/prompts/)
- **L1 网关与 6 Bot 实例化配置**：[templates/gateway/](templates/gateway/)（最小权限矩阵、低成本模型映射、BotMux/Docker 示例与 `.env.example`）
- **L3 10 方法 Adapter TypeScript 骨架**：[templates/adapter-skeleton/adapter.ts](templates/adapter-skeleton/adapter.ts)
- **L4 运行身份探针与 E2E 片段**：[templates/runtime-identity/](templates/runtime-identity/)（Go / Node / Vite SPA）· [templates/e2e/](templates/e2e/)（单槽锁 + 路由染色 + `.env.test.example`）
- **多仓项目配置模板**：[templates/project-config.example.json](templates/project-config.example.json)
- **可执行脚本工具链**：
  - [scripts/sync-role-prompts.mjs](scripts/sync-role-prompts.mjs) —— SSOT 提示词编译与 `--check` 漂移守卫
  - [scripts/validate-contracts.mjs](scripts/validate-contracts.mjs) —— 运行期 6 类 JSON 契约离线校验器
  - [scripts/sanitize-check.sh](scripts/sanitize-check.sh) —— Clean-Room 脱敏、JSON 语法与相对链接自检脚本
