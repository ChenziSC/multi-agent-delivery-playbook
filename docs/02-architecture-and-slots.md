# 02 · 四层解耦架构与可插拔能力槽位

> **一句话核心结论**：整套系统按「变与不变」严格拆分为 **L1 协作交互网关、L2 确定性状态机内核、L3 平台治理控制面、L4 执行/探针/角色层** 四层；所有外部工具和平台都是可随时替换的抽象槽位，新平台接入时无需重写核心状态机。

---

## 1. 四层解耦职责边界

```mermaid
flowchart TB
    L1["<b>L1 · 协作交互网关层</b><br/>载体：开源 BotMux (deepcoldy/botmux) 或自建多 Bot 网关<br/>职责：IM 长连接 · 多 Bot Session · 持久化消息游标 · 原生审批卡 · 进程托管"]
    L2["<b>L2 · 确定性状态机内核</b><br/>载体：纯标准库独立包（Node/Python/Go 均可实现）<br/>职责：三模式状态机 · SQLite WAL 三表事务 · SHA-256 证据链 · 外部写入幂等对账"]
    L3["<b>L3 · 平台治理控制面</b><br/>载体：配置驱动 Adapter 插件（&lt;platform&gt;-delivery）<br/>职责：五重并发隔离 · @Leader 群路由 · 4 道生命周期硬门禁 · 终态释放与原群接续"]
    L4["<b>L4 · 隔离执行、探针与角色能力层</b><br/>载体：Git Worktree · 运行身份探针 · 真机验证工具 · 6 角色 SSOT 提示词与领域 Skills<br/>职责：隔离分支开发 · 运行版本证明 · 真机断言录屏 · 领域知识注入"]

    L1 <-->|"HTTP Webhook / Admin API"| L2
    L2 <-->|"10 方法语言无关 Adapter 契约"| L3
    L3 <-->|"不可变 input.json / output.json"| L4
```

| 层级 | 唯一职责边界 | 变与不变 | 向上/向下契约 |
|---|---|---|---|
| **L1 · 网关层** | 把不可靠的 IM 聊天与交互式 Agent CLI 封装为可寻址、可中断、可采样的标准通信原语，**不存任何业务状态** | **跨平台复用**（可平替 IM） | `specs/gateway-primitives.md` |
| **L2 · 状态机内核** | 维护任务生命周期、SQLite 排他事务、不可变证据校验与外部副作用幂等对账，**零业务知识** | **100% 通用复用** | `specs/adapter-contract.md` |
| **L3 · 治理控制面** | 把 L2 抽象状态机落地为可并发、可交互、可审计的平台交付流，通过 `config.json` 注入平台身份与规则 | **核心复用 + 轻壳替换** | `specs/schemas/*.schema.json` |
| **L4 · 执行与业务域层** | ① 隔离环境、运行身份探针与真机验真底座；② 6 角色 SSOT 提示词与业务域 Skills | **机制复用 + 按平台定制** | `specs/runtime-identity-spec.md` |

---

## 2. 六大可插拔能力槽位（跨平台平替对照表）

无论你的团队使用飞书、企业微信、Slack，还是 GitHub、GitLab、Docker、Vercel、K8s，底层的架构不变量和接口形态完全相通。下表给出 **6 大能力槽位** 的通用抽象要求与常见平替方案：

| 槽位 | 抽象接口要求（平替必须满足） | 默认示范栈（开源友好） | 其他常见平替选项 |
|---|---|---|---|
| **槽位 1 · 人机群聊入口** | ① 支持为 6 角色分配独立 Bot 身份；<br/>② 支持按群拉取/回调有序消息；<br/>③ 支持发交互确认卡片并回传点击人 ID；<br/>④ 支持上传图片/视频并回读消息 | **开源 BotMux（`deepcoldy/botmux`）+ 飞书开放平台 / 企业微信** | Slack（Bolt Socket Mode）、Discord Bot、钉钉开放平台；极简模式甚至可用 GitHub PR/Issue Comment + 本地 CLI |
| **槽位 2 · 编码 Agent CLI** | 支持非交互命令行执行、指定工作目录与模型、返回明确退出码及流式日志 | **Codex CLI / Claude Code / Gemini CLI / OpenCode** | 任何支持 headless 执行与文件工具调用的开源/商业编码 Agent |
| **槽位 3 · 代码托管与评审** | 支持 Git SSH/HTTPS、`ls-remote` 核验 Commit、API 创建/查询 PR/MR 与 Diff | **GitHub**（`gh` CLI / REST API） | GitLab、Bitbucket、Gitea、自建代码托管平台 |
| **槽位 4 · 隔离工作区** | 为每个任务创建互不干扰的本地多仓目录与独立分支，支持清理与复用 | **原生 `git worktree`** + 轻量配置清单 JSON | Docker DevContainer、云端隔离 Workspace |
| **槽位 5 · 预览测试环境** | 支持按隔离分支部署独立测试实例，并提供独立路由/预览 URL 供探活 | 前端：**Vercel / Netlify / Cloudflare Pages PR Preview**；<br/>后端：**Docker Compose（按任务分配端口/子域名）** | Kubernetes Preview Namespace（ArgoCD/Helm）、云原生多泳道测试平台 |
| **槽位 6 · 自动化验收工具** | 支持对预览环境执行功能/UI/API 断言、落盘日志/截图/录屏并计算 SHA-256 | Web：**Playwright + 持久化 Chrome Profile + `ffmpeg`**；<br/>纯后端：`pytest` / `go test` / `curl` 集成测试套件 | Cypress、Puppeteer、Postman/Newman |

---

## 3. 通用能力复用矩阵（研发投入导航）

搭建一套新业务平台时，无需从零造轮子。下表按 **5 大能力域 / 12 项核心能力** 标明哪些可以原样复用、哪些需要配置适配、哪些是真正的研发投入重点：

| 能力域 | 核心能力项 | 层级 | 启用阶段 | 复用策略 | 研发投入指引 |
|---|---|---|---|---|---|
| **1. 协作网关** | 多 Bot 独立接入与一会话一 CLI 隔离 | L1 | Phase 1 必选 | **直接复用** | 基于开源 BotMux 或对应 IM SDK 创建 6 个独立 Bot 应用 |
| **1. 协作网关** | 持久化消息采集游标与原生审批卡回执 | L1 | Phase 1 必选 | **复用 / 轻扩展** | 若选用的开源网关未内置持久游标或审批卡回执，按 `specs/gateway-primitives.md` 补一层薄中间件 |
| **2. 状态机内核** | 三模式流水线与 SQLite WAL 事务幂等账本 | L2 | Phase 1 必选 | **100% 通用复用** | 语言无关规范，一次实现供所有业务平台只读消费 |
| **2. 状态机内核** | 不可变证据 SHA-256 哈希链与防越界读取 | L2 | Phase 1 必选 | **100% 通用复用** | `realpath` 防符号链接逃逸 + 字节级哈希核验 |
| **3. 控制面插件** | 五重隔离、显式 `@Leader` 路由、3 维预检澄清、2-tick 防抖、同群接续 | L3 | Phase 1 必选 | **配置驱动复用** | 通过配置文件注入 `platformId / branchPrefixes / envPattern`，无需改核心控制逻辑 |
| **3. 控制面插件** | Spec/文档防篡改签名与多媒体回读交付 | L3 | Phase 1 必选 | **按文档/IM 适配** | 适配目标文档系统（飞书文档 / Notion / GitHub Markdown / Confluence）与消息回读 API |
| **3. 控制面插件** | 受控部署轮询与运行身份回执核验 | L3 | Phase 2 必选 | **按部署平台适配** | 对接 Vercel / GitHub Actions / Docker / K8s API 查询部署状态与运行身份 |
| **4. 执行与验真** | 多仓隔离配置包（仓库清单、默认分支、依赖初始化） | L4 | Phase 1 必选 | **按平台编写** | 维护本平台 `project-config.json` 与重型 Monorepo 依赖缓存策略 |
| **4. 执行与验真** | Go / Node / SPA 运行身份探针（`X-Runtime-Identity`） | L4 | Phase 2 必选 | **规范复用 / 仓内接入** | Go 共享中间件零侵入复用；Node/SPA 按构建流接入 manifest 注入 |
| **4. 执行与验真** | 持久化多槽 Chrome 池（支持单槽降级）、`context.route()` 流量染色与分段录屏 | L4 | Phase 2 必选 | **参数化复用** | 通过环境变量切换池/单槽模式、目标域名、路由头与登录模式（按需自动登录 vs 持久化 SSO） |
| **5. 角色与领域** | SSOT 6 角色提示词编译、操作手册与业务域 Skills | L4 | Phase 1 必选 | **架构复用 / 内容自建** | 复用 `_common.md + roles/*.md` 编译与 `--check` 防漂移，沉淀本团队业务规范 |
| **5. 角色与领域** | 不停机原子热发布与全链路可观测 | L3/L4 | Phase 3 增强 | **持续迭代** | 引入单测门禁热更新脚本、进度流程图可视化与失败归因指标 |
