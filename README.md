# 多机器人软件交付工程蓝图（Multi-Agent Delivery Playbook）

`multi-agent-delivery-playbook` 是一套面向复杂多仓研发场景的**确定性多机器人端到端交付体系**——既是体系化工程手册，也是一套**零外部依赖、契约严格自洽、5 秒可本地跑通 7 阶段闭环的 L2/L3 参考工程与运维工具链**。通过 **L1–L4 四层解耦架构 + 6 角色物理隔离 + SQLite 幂等状态机 + 运行身份强绑定验真**，把人工介入压缩为“澄清 → 审批 → 终验”3 个低频锚点，同时守住独立审查与真机验收的质量下限。

> 与 [agent-engineering-foundation](https://github.com/ChenziSC/agent-engineering-foundation)（面向单项目的 Coding Agent 治理脚手架与领域 Skill 库）互补，本仓聚焦**跨角色、多阶段、可无人值守推进的多机器人研发交付流水线与平台控制面**。

| 本仓直接提供 | 生产落地按需补齐 |
| --- | --- |
| L2 确定性状态机内核（`reference-runtime/`）、L3 可运行控制面 + CLI + 本地 Mock L1 网关（`reference-control-plane/`）、L4 探针/浏览器池/录屏/宿主机运维脚本、10 章工程手册与 7 套运行期契约 | 真实 IM 厂商网关（如 `deepcoldy/botmux` 对接飞书/企微/Slack，按 [specs/gateway-primitives.md](specs/gateway-primitives.md) 接入）与业务私有部署/发布 SDK（替换 [reference-control-plane/src/adapter.mjs](reference-control-plane/src/adapter.mjs) 外部调用点） |

---

## 5 秒本地一键体验（零外部账号 / 零第三方依赖）

只需 **Node.js ≥ 22.5**（使用原生 `node:sqlite`），克隆仓库后无需 `npm install`，直接运行：

```bash
# 1. 运行完整 7 阶段端到端 Demo（architecture → approval → development → review → deployment → validation → report）
npm run demo

# 2. 一键运行全量测试（L2 内核 + L3 控制面/运维/沙箱测试 + 7 套契约校验 + Clean-Room 脱敏链接自检）
npm test

# 3. 宿主机启动前体检
npm run doctor
```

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
    subgraph L1["L1 · 协作交互网关层（可插拔 IM 槽位 + 本地 Mock Gateway）"]
        direction LR
        IM["飞书 / 企业微信 / Slack / Discord"]
        GW["开源 BotMux (deepcoldy/botmux) 或本地 mock-gateway.mjs<br/>多 AppID 隔离 · 持久化游标 · 原生审批卡 · 静音派单/查询/中断"]
        IM <--> GW
    end

    subgraph L2["L2 · 确定性状态机内核（reference-runtime/，100% 通用零业务硬编码）"]
        direction LR
        SM["三模式流水线<br/>full (7步) / commit (5步) / ui-human (5步)"]
        DB["SQLite WAL 三表事务<br/>tasks · work · operations"]
        EV["不可变证据链<br/>SHA-256 · sourcesDigest · carried_forward · reconcile"]
        SM <--> DB
        DB <--> EV
    end

    subgraph L3["L3 · 平台治理控制面（reference-control-plane/，可直接运行）"]
        direction LR
        ISO["五重并发隔离准入"]
        ROUTE["显式 @Leader 4 路路由<br/>讨论/审批代答/暂停继续/修订"]
        REVAL["Fail-Closed 增量复验<br/>同 Commit 现网复用"]
        CONT["终态自动解绑<br/>先非 Leader 后 Leader 关会话"]
    end

    subgraph L4["L4 · 隔离执行、运行身份与角色能力层（按平台插拔）"]
        direction LR
        WT["Worktree 生命周期 + 独立预览环境"]
        ID["多栈运行身份探针<br/>Go / Node / Static SPA (X-Runtime-Identity)"]
        E2E["多槽持久化 Chrome 池 + 冷却/节流锁<br/>Playwright + CDP + 流量染色 + 300s 录屏"]
        PR["6 角色 SSOT 分层提示词<br/>_common.md + roles/*.md + 领域 Skills"]
    end

    L1 <-->|"5 大 HTTP 原语契约"| L2
    L2 <-->|"1:1 统一 DeliveryAdapter 契约"| L3
    L3 <-->|"不可变 input.json / output.json"| L4
```

---

## 可插拔能力槽位总览（厂商无关）

| 能力槽位 | 核心工程职责 | 轻量/本地落地示例 | 企业级常见平替 | Phase 1 是否必选 |
|---|---|---|---|---|
| **代码托管与 PR** | 隔离分支、PR/MR、Diff 与 CI 校验 | GitHub | GitLab / Bitbucket / 自建 Git | 必选 |
| **人机群聊入口** | 多 Bot 群协同、澄清问答、原生审批卡、交付播报 | 本地 `mock-gateway.mjs` / 开源 BotMux + 飞书/企微 | Slack (Bolt) / Discord / GitHub PR Bot | 必选 |
| **编码 Agent CLI** | 受管回合内的代码读写、命令执行与推理 | Codex CLI / Claude Code / Gemini CLI / OpenCode | 任意支持非交互执行的 Agent CLI | 必选 |
| **隔离工作区** | 一任务一独立代码目录，防并发覆盖与同分支锁 | `scripts/worktree-lifecycle.sh` (`git worktree`) | 容器沙箱 / 远程云开发环境 | 必选 |
| **预览测试环境** | 为隔离分支启动可独立访问的测试实例 | Vercel / Netlify Preview（前端）、Docker Compose（后端） | Kubernetes Preview Namespace / 内部泳道平台 | 仅 Phase 2 必选 |
| **真机自动验收** | 模拟真实用户交互断言、截图与分段录屏 | 多槽 Xpra+Chrome CDP 池 + Playwright + `ffmpeg` | Cypress / Puppeteer / API 集成测试（纯后端） | 仅 Phase 2 必选 |

---

## 仓库导航

### 1. 可直接运行的参考工程（零外部依赖，单一权威契约）
- **L2 确定性状态机内核**：[reference-runtime/](reference-runtime/) —— Node.js 22.5+ 原生 `node:sqlite` WAL 三表引擎、`carried_forward` 增量复验门禁、`TaskQueue`、`ErrorDebouncer` 与单测。
- **L3 可运行控制面 + Mock L1 网关 + CLI**：[reference-control-plane/](reference-control-plane/) —— HTTP 控制面守护进程、五重并发准入、Fail-Closed `planRevalidation`、`@Leader` 4 路路由、同 Commit 现网复用、`delivery-cli` 与真实 HTTP 端到端集成测试。
- **AI 引导式初始化**：[BOOTSTRAP.md](BOOTSTRAP.md) —— 把本仓库与你的目标项目交给 Coding Agent，自动体检并生成定制化 `AGENTS.md`、配置、提示词与骨架 Skills。
- **端到端全流程黄金样板**：[examples/sample-task-walkthrough/](examples/sample-task-walkthrough/) —— 与 L2/L3 运行期代码 100% 契约对齐并由集成测试直接消费验证的完整 JSON 快照。

### 2. 体系化工程教材（`docs/`，共 10 章）
1. [01 · 设计哲学与架构取舍](docs/01-design-philosophy.md) —— 为什么需要多机器人、人介入效率分析、核心不变量与 5 大架构取舍。
2. [02 · 四层解耦架构与可插拔能力槽位](docs/02-architecture-and-slots.md) —— L1–L4 职责边界、6 大槽位平替原则与能力复用矩阵。
3. [03 · L2 确定性状态机与 SQLite 幂等内核](docs/03-state-machine-and-idempotency.md) —— 三模式流程、SQLite WAL 三表模型、SHA-256 证据链、增量复验与崩溃 `reconcile` 对账。
4. [04 · L3 平台治理控制面与人机协同](docs/04-governance-and-collaboration.md) —— 五重并发隔离、显式 `@Leader` 路由、3 维预检澄清、4 道生命周期硬门禁与同群原地接续。
5. [05 · 6 机器人角色提示词工程设计](docs/05-prompt-architecture.md) —— 物理拆分原则、SSOT 分层编译、异构模型分工与「Prompt 软引导 + 代码硬门禁」双保险。
6. [06 · L4 运行身份探针与真机验收底座](docs/06-runtime-identity-and-e2e.md) —— Go/Node/SPA 三栈运行身份证明、多槽浏览器池与单槽降级、路由级流量染色与分段录屏。
7. [07 · 任意业务平台从 0 接入指南](docs/07-onboarding-any-platform.md) —— Phase 1（1–2 天 `commit` 模式冷启动）→ Phase 2（`full` 模式真机闭环）与同机多平台隔离。
8. [08 · 白板项目接入准备与 Skill 渐进沉淀指南](docs/08-project-readiness-and-skills.md) —— 划清“搭平台 vs 备项目”边界、白板项目体检清单、Skills 三层金字塔与造血飞轮。
9. [09 · 生产实战 12 大暗坑与确定性解法](docs/09-field-tested-pitfalls.md) —— Worktree 同分支锁、TaskQueue 防饥饿、终态漏解绑、异步交接超时、2-Tick 告警防抖、IM 回读改写、孤儿 Run、`dispatch_unknown`、DBSC 掉登录、存量基线噪音、软链接/PATH 漂移与全局检索风控。
10. [10 · 存量 AI-Ready 项目与复杂工程体系的受管适配指南](docs/10-brownfield-ai-and-complex-repos.md) —— 存量单人 AI Skill 映射到 6 角色与受管优先级覆写、远端单测与存量红基线过滤、重型多仓/微前端降级与企业 SSO 人工续登。

### 3. 权威协议规范（`specs/`，与 `reference-runtime/` 严格 1:1 对齐）
- [L1 网关 5 大标准原语契约](specs/gateway-primitives.md)（含 `dispatch` / `result` / `interrupt` / `captures` / `cards` / `roles/prompt` 完整 HTTP 定义）
- [L2 ↔ L3 通用 Adapter 契约](specs/adapter-contract.md)
- [通用运行身份规范 `X-Runtime-Identity`](specs/runtime-identity-spec.md)
- 7 套与 L2/L3 内核零漂移的运行期 JSON Schema：[task-spec](specs/schemas/task-spec.schema.json) · [stage-output](specs/schemas/stage-output.schema.json) · [clarifications](specs/schemas/clarifications.schema.json) · [case-plan](specs/schemas/case-plan.schema.json) · [delivery-report](specs/schemas/delivery-report.schema.json) · [known-red-baseline](specs/schemas/known-red-baseline.schema.json) · [runtime-identity-manifest](specs/schemas/runtime-identity-manifest.schema.json)

### 4. Clean-Room 模板、探针与可执行运维脚本（`templates/` & `scripts/`）
- **脱敏通用 Skills 模板库（9 套）**：[templates/skills/](templates/skills/)
- **6 角色 SSOT 提示词模板**：[templates/prompts/](templates/prompts/)
- **L1 网关配置、精确权限 Scope 与插件声明**：[templates/gateway/](templates/gateway/)
- **Linux 宿主机 `systemd --user` 托管模板**：[templates/systemd/](templates/systemd/)（控制面 + 多槽 Chrome + 2 分钟 Watchdog + 隔离启动包装器）
- **L3 Adapter TypeScript 骨架（1:1 对齐 L2）**：[templates/adapter-skeleton/adapter.ts](templates/adapter-skeleton/adapter.ts)
- **L4 运行身份探针与多槽浏览器池**：[templates/runtime-identity/](templates/runtime-identity/) · [templates/e2e/](templates/e2e/)（含真实冷却文件锁、全局登录节流、粘性槽位与账号 UID 校验）
- **目标业务仓与多仓项目配置模板**：[templates/target-repo-AGENTS.example.md](templates/target-repo-AGENTS.example.md) · [templates/project-config.example.json](templates/project-config.example.json)
- **可执行脚本工具链（`scripts/`）**：
  - [scripts/doctor.sh](scripts/doctor.sh) —— 宿主机启动前一键体检（Node ≥ 22.5、`git`/`flock`/`ffmpeg`/`bwrap`、`$HOME` 软链接与服务探活）
  - [scripts/sync-role-prompts.mjs](scripts/sync-role-prompts.mjs) / [scripts/push-role-prompts.mjs](scripts/push-role-prompts.mjs) —— SSOT 提示词编译、`--check` 漂移守卫与网关推送回读校验
  - [scripts/sync-skills.sh](scripts/sync-skills.sh) —— 单 Skill 精准同步（防误删同机其他平台 Skill）
  - [scripts/worktree-lifecycle.sh](scripts/worktree-lifecycle.sh) —— 隔离 Worktree 准备与同分支锁安全 detach 解锁
  - [scripts/server-browser-slot.sh](scripts/server-browser-slot.sh) / [scripts/record-cdp-session.mjs](scripts/record-cdp-session.mjs) —— 持久化 Xpra+Chrome 槽位启停/看门狗与零依赖 CDP 抽帧 + ≤30MB 300s 硬超时录屏转码
  - [scripts/check-red-baseline.mjs](scripts/check-red-baseline.mjs) —— 存量红用例基线差异与过期守卫（零新增回归门禁）
  - [scripts/gc-archived-tasks.sh](scripts/gc-archived-tasks.sh) —— 终态任务重型 Worktree/构建产物垃圾回收（完整保留不可变 `evidence/` 审计链）
  - [scripts/validate-contracts.mjs](scripts/validate-contracts.mjs) —— 复用 `reference-runtime/src/evidence.mjs` 的离线契约校验器
  - [scripts/sanitize-check.sh](scripts/sanitize-check.sh) —— Clean-Room 脱敏、JSON 语法与相对链接自检脚本

### 5. 架构演进提案（`rfcs/`，规划概念 · 暂未实现）
- [rfcs/README.md](rfcs/README.md) —— 独立存放的后续演进方向与架构基底（**尚未实现，初次接入请忽略**），涵盖软故障自愈与双档心跳、纯只读观测看板与交付后复盘、验证侧多槽扇出与前置铺底、以及 L3 轻量 Epic 父子编排。

---

## 语言约定

中文是本仓库文档与协作沟通的首要语言；代码标识符、命令行参数、协议字段与通行技术术语保留英文。
