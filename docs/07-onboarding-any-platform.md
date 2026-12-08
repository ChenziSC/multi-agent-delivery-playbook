# 07 · 任意业务平台从 0 接入指南

> **一句话核心结论**：不要一上来就追求全套探针和真机录屏——任何新业务平台都应分 **Phase 1（1–2 天跑通 `commit` 模式骨架）→ Phase 2（1–2 周补齐 `full` 模式预览与真机验真）→ Phase 3（规模化并发与持续沉淀）** 三阶段渐进落地。

> **前置阅读提示**：
> - 如果你面对的是尚无 `AGENTS.md`、单测或 Skill 沉淀的**白板项目**，请先按 [08 · 白板项目接入准备与 Skill 渐进沉淀指南](08-project-readiness-and-skills.md) 体检，或直接用 [BOOTSTRAP.md](../BOOTSTRAP.md) 引导初始化；
> - 如果你面对的是**已有一套单人交互式 AI Skills、重型多仓、远端单测或微前端/企业 SSO 的存量成熟项目**，请务必先读 [10 · 存量 AI-Ready 项目与复杂工程体系的受管适配指南](10-brownfield-ai-and-complex-repos.md)。

---

## 1. 以「开源 BotMux + 飞书/企业微信 + GitHub」为例的接入全景

本指南以开源 **[deepcoldy/botmux](https://github.com/deepcoldy/botmux)** 桥接 **飞书开放平台（或企业微信）** + **GitHub** 为示范；若你团队使用 Slack / Discord / GitLab / K8s，只需按第 2 章的槽位对照表替换对应适配器，整体步骤 100% 相通。

```mermaid
flowchart LR
    P0["前置准备<br/>6 个独立 Bot 应用<br/>GitHub SSH/Token<br/>编码 Agent CLI"] --> P1["<b>Phase 1（1–2 天）</b><br/>commit 模式闭环<br/>零探针 · 零浏览器<br/>澄清→审批→编码→独立Review→PR报告"]
    P1 --> P2["<b>Phase 2（1–2 周）</b><br/>full 模式全链路<br/>接入预览部署 (Vercel/Docker/K8s)<br/>接入 X-Runtime-Identity + Playwright 录屏"]
    P2 --> P3["<b>Phase 3（持续演进）</b><br/>多任务并发调优<br/>同群原地接续 + Incident 排障<br/>沉淀团队领域 Skills"]
```

---

## 2. 通用基础设施准备（Phase 1 必选）

| 基础组件 | 最低要求 | 准备与核验要点 |
|---|---|---|
| **宿主机环境** | Linux / macOS（建议 ≥ 8 核 16G，多任务并行建议 ≥ 16 核 32G） | 准备独立于源码仓的私有运行时目录（如 `~/agent-delivery-runtime/`），所有配置和 SQLite 文件权限设为 `0600` |
| **运行时与工具链** | Node.js ≥ 22（推荐 24 LTS，原生内置 `node:sqlite`）、Git ≥ 2.35、`gh` CLI（或 GitLab CLI） | 按目标业务仓技术栈补全 `PATH`（如 Go、Python、pnpm/bun 等）；若 `$HOME` 为软链接，所有配置路径统一用 `realpath "$HOME"` |
| **编码 Agent CLI** | Codex CLI / Claude Code / Gemini CLI / OpenCode（至少一种） | 提前在终端跑通只读测试命令，确认强推理与强执行模型通道稳定返回 |
| **IM 网关与 6 个 Bot** | 开源 BotMux（`deepcoldy/botmux`）+ 飞书开放平台 / 企业微信自建应用 × 6 | 为 Leader / Architect / Developer / Reviewer / Validator / Incident 建 6 个独立 Bot，开启长连接/回调，给 Leader 开通建群、传图/视频、发消息与回读消息权限 |
| **隔离与多媒体（Phase 2）** | `bwrap`（Linux 命名空间隔离，可选）、Playwright、`ffmpeg`（含 `ffprobe`）、中文字体（渲染进度图） | Phase 1 可暂不安装浏览器与 `ffmpeg` |

---

## 3. Phase 1（`commit` 模式）1–2 天最小冷启动 8 步清单

在**不改业务仓库一行探针代码、不配真机浏览器**的前提下，按以下 8 步即可最快验证整套多机器人编排骨架：

1. **校验宿主机基础环境**：先运行 `bash scripts/doctor.sh` 一键体检 Node ≥ 22.5、`git`、`flock`、`realpath "$HOME"` 等基础依赖，并确认 Git SSH 与编码 Agent CLI 连通。
2. **规划独立运行时目录**：创建 `~/agent-delivery-runtime/`，目录与业务源码仓物理分离，包含 `gateway/`、`delivery/config.json`、`delivery/state.sqlite`、`tasks/`。
3. **编写多仓项目配置与初始基线**：参照 [templates/project-config.example.json](../templates/project-config.example.json) 登记 1–2 个目标 GitHub 仓库的默认分支、依赖安装命令与单测命令（暂不配置 `deployment_profiles`）；放置初始空 `baselines.json`（`{}`）避免模块加载期缺文件报错。
4. **配置平台身份与分支规则**：在 `delivery/config.json` 中显式声明 `platformId`、`teamLabel`、`branchPrefixes`（如 `["feat/", "fix/", "hotfix/"]`——切勿遗漏团队实际使用的分支前缀）、6 角色 `botAppId` 与负责人 `decisionActor`。
5. **编译并推送 6 份 SSOT 角色提示词**：基于 [templates/prompts/](../templates/prompts/) 定制业务域规范，运行 `node scripts/sync-role-prompts.mjs --check` 确认零漂移，并用 `node scripts/push-role-prompts.mjs` 推送至网关并回读校验 SHA-256；**关键提醒**：若目标仓库的 `AGENTS.md` 含有面向单人交互的“修改完停等人工确认再 commit”规则，或含有交互式 Git Hooks（如读取 `/dev/tty`），必须在 `_common.md` 显式声明受管阶段自主提交优先级（详见 [docs/10](10-brownfield-ai-and-complex-repos.md)）。
6. **启动网关与控制面服务**：使用 [templates/systemd/](../templates/systemd/)（推荐）或 `docker-compose.example.yml` 拉起网关与 [reference-control-plane/src/server.mjs](../reference-control-plane/src/server.mjs)，检查 `GET http://127.0.0.1:18790/healthz` 返回 `ok: true`。
7. **校验 CLI 与状态查询**：运行 `node reference-control-plane/bin/delivery-cli.mjs status`（或先跑 `npm --prefix reference-control-plane run demo` 验证本地 7 阶段全链路闭环）。
8. **跑通首个真实小需求**：在飞书/企微拉一个测试群（仅含负责人 + 6 个机器人），`@Leader` 下发一条单仓小改动需求，走完「方案前澄清 → 原生确认 → 隔离 Worktree 开发与单测 → 独立 Reviewer 审查 → PR 交付报告（含回读核验）」。闭环即标志 Phase 1 达标。

---

## 4. Phase 2（`full` 模式）准入前必做 5 项兼容性评估

从 `commit` 模式升级到带部署与真机验收的 `full` 模式前，先对照这 5 项做评估——凡命中高改造成本项，可先按降级策略（`commit` 或 `ui-human`）并行交付：

1. **探活入口是否支持无登录访问**：若预览环境受企业 SSO 302 拦截，无 Cookie 探活会直接失败；需预先规划免敏感数据的只读健康/上下文探活端点，或对静态 SPA 直抓预览构建产物。
2. **构建过程是否污染 Git 工作树**：若 CI/构建脚本在编译前生成或改写受跟踪文件，会导致运行身份探针报 `dirty: true`；须隔离生成目录或声明可审计的构建变换白名单。
3. **前端是否为动态加载微前端或无页面入口模块**：对于 Module Federation 远程模块、纯动态配置组件或端内 WebView H5，建议走 `commit` 或 `ui-human` 人工预览验收，不必强塞统一 SPA 探针。
4. **重型 Monorepo 的空 Worktree 依赖耗时**：每次新建隔离 `git worktree` 默认没有 `node_modules`；须在平台手册里固化共享包管理器缓存（如 `pnpm store`）与精准定向单测命令，避免每个任务空耗 10+ 分钟。
5. **测试账号与隔离测试夹具（Fixture）**：真机验收最大卡点往往不是代码而是污染共享数据。必须准备可回滚的测试环境标识、独立测试账号或持久化 SSO Profile，并在验证脚本中显式拦截未登录跳转（命中即报 `blocked`）。

---

## 5. 同宿主机多平台共存 6 项隔离规范

若同一台开发机需同时运行两套及以上不同业务平台的多机器人体系（如平台 A 与平台 B），必须落实以下 6 项隔离：

| 隔离维度 | 同机共存强制规范 |
|---|---|
| **1. 运行根目录与进程单元** | 各自独立的运行根目录（`~/platform-a-runtime` / `~/platform-b-runtime`）与独立守护进程，SQLite 库与任务目录完全隔离 |
| **2. 监听端口段** | Dashboard、交付控制服务、网关 IPC 端口三组整段错开（如 `17891/17892/17950` vs `18891/18892/18950`） |
| **3. 全局工具状态目录** | 若底层工作区或部署 CLI 存在全局配置目录（如 `~/.<tool>`），须通过环境变量或 `bwrap --bind` 容器挂载彻底隔离，严禁共写同一注册表 |
| **4. 托管 Skills 同步防覆盖** | 编码 Agent 通常只扫描固定目录（如 `~/.agents/skills` 或工作区 `.agents/skills`）；多平台共存时按各自 Skill 名称逐目录精准同步，**绝不对公共目录执行整目录 `rsync --delete`** |
| **5. 浏览器锁与全局 MCP 防串台** | 共用同一 9222 Chrome 时所有平台必须指向**完全相同的 `BROWSER_LOCK_PATH`**；若拆分为 9222 / 9223 两个独立 Chrome，须禁用全局配置中硬编码 `9222` 的浏览器 MCP，防止绕锁串台 |
| **6. IM 机器人应用凭据** | 每个平台独立创建 6 个 Bot 应用，严禁两个网关进程同时连同一个 Bot AppID 的长连接（会互相踢下线） |

---

## 6. 日常运维与上线前验收标准（Go-Live Checklist）

- **令牌续期巡检**：部分开放平台的用户态 OAuth `refresh_token` 有效期仅 7–30 天，建议建立定期状态检查与续期提醒（区分宿主机服务回读令牌与网关 per-bot 令牌）。
- **不停机热更新原则**：修改插件逻辑、Skills 或提示词后，按「SSOT `--check` → 隔离构建 → 全量单测门禁 → 热重载插件」原子切换，活跃任务期间严禁粗暴重启主网关。
- **对外放量前的 3 类 Benchmark 压测**：新平台正式开放前，用 3 类真实历史需求并发压测达标方可放量——① 单仓高交互 UI 组件修复；② 单仓多入口新需求；③ 跨前后端/跨服务全链路特性。
