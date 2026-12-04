# 08 · 白板项目接入准备与 Skill 渐进沉淀指南

> **一句话核心结论**：**搭建交付平台**与**让一个白板项目做好被多 Agent 交付的准备**是两件事。任何白板项目都不需要事前写完几十个 Skill 才能上车——只要补齐 **1 份 `AGENTS.md` + 非交互本地校验命令 + 分支保护**，**0 个自定义业务 Skill 即可在 Day 1 跑通 Phase 1（`commit` 模式）**；几十个高复用业务 Skill 是通过「踩坑 → 反思 → 固化」飞轮在真实需求里自然长出来的。

---

## 1. 先划清边界：平台侧投入 vs. 白板项目侧准备

很多团队在推广多 Agent 交付时，常把“搭建系统”与“项目接入”混为一谈。把两者拆开看，投入会清晰得多：

```mermaid
flowchart TB
    subgraph SYS["A · 交付平台侧（一次性搭建，跨项目复用）"]
        direction LR
        S1["L1 网关 + 6 独立 Bot<br/>(开源 BotMux / Slack Bolt)"]
        S2["L2 确定性状态机 + SQLite"]
        S3["L3 10 方法 Adapter + SSOT 编译"]
        S4["L1 通用工程 Skills (4–8 个)"]
        S1 --> S2 --> S3 --> S4
    end

    subgraph PROJ["B · 目标白板项目侧（每个新接入项目做一次体检）"]
        direction LR
        P1["Day 1 · Phase 1 必选<br/>AGENTS.md + 非交互单测<br/>分支保护 + 仓库登记"]
        P2["Week 2 · Phase 2 按需<br/>隔离预览环境 + 探针<br/>测试账号与可清理 Fixture"]
        P3["持续复利 · Phase 3 演进<br/>每踩坑一次沉淀 1 个<br/>业务/领域专属 Skill"]
        P1 --> P2 --> P3
    end

    SYS ==>|"挂载目标项目"| PROJ
```

---

## 2. 白板项目接入前体检清单（Project Readiness Checklist）

无论目标项目是刚初始化的新仓库，还是从未接入过 AI 的存量老项目，接入前按以下两张表逐项打勾即可。

### 2.1 Phase 1（`commit` 模式）最低准入门槛（通常 0.5–1 天可补齐）

| 体检项 | 达标标准 | 未达标时的典型症状 | 最小改造方法 |
|---|---|---|---|
| **1. 仓库自描述契约（`AGENTS.md`）** | 根目录有 `AGENTS.md`，写明目录入口、技术栈、依赖安装、构筑/单测/Lint 命令、代码规范与禁区 | Architect 与 Developer 反复扫全仓猜架构，产出偏离项目风格 | 直接拷贝 [templates/target-repo-AGENTS.example.md](../templates/target-repo-AGENTS.example.md) 填空（约 30–60 分钟） |
| **2. 非交互式确定性校验命令** | `install`、`typecheck`、`lint`、`test` 可在无终端输入（无 `/dev/tty`、无交互式确认）下执行并返回准确退出码 | Agent 执行提交或测试时卡死等待用户输入；或测试框架缺失无法验证改动 | 清理交互式 Git Hook；若白板项目尚无单测，先配好最小测试框架（如 Vitest / Jest / pytest / `go test`）并保证 1 条冒烟单测可跑通 |
| **3. Git 分支保护与 Bot 权限** | 默认主干（`main`/`master`）开启保护，禁止直接 Push；Bot 凭据具备创建功能分支与提交 PR 权限 | 误操作污染主干，或 Developer 无法推送分支建 PR | 在 GitHub/GitLab 仓库开启 Branch Protection，给 Bot 账号分配最小写分支 + 提 PR 权限 |
| **4. 契约与环境变量说明** | 仓库有 `.env.example`（仅占位符，无明文密钥）；多仓项目说明前后端接口契约位置（OpenAPI / Protobuf / 共享包） | Developer 本地编译缺环境变量，或前后端各写各的字段名 | 补齐 `.env.example` 并在 `AGENTS.md` 中指明接口契约路径 |
| **5. 需求与交付载体确定** | 明确需求文档来源（飞书文档 / GitHub Issue / Notion）与交付报告落点 | 需求无固定锚点导致防篡改哈希无从计算 | Phase 1 可先用 GitHub Issue / PR Description 或飞书文档作为锚点 |

### 2.2 Phase 2（`full` 模式真机验收）增量改造清单（Phase 1 跑顺后再投入）

| 体检项 | 达标标准 | 对应参考模板 |
|---|---|---|
| **1. 隔离预览环境能力** | 每个任务分支能自动或按命令部署到独立预览地址/命名空间，互不覆盖 | Vercel / Netlify Preview、Docker Compose、K8s Namespace |
| **2. 最小运行身份探针** | 预览环境能输出符合 `X-Runtime-Identity` 规范的构建 Commit、应用名、环境名与 `dirty` 标记 | [templates/runtime-identity/](../templates/runtime-identity/) |
| **3. 隔离测试账号与数据夹具** | 具备独立测试账号（不与开发者个人号混用）和可幂等清理的测试数据方案 | [templates/e2e/.env.test.example](../templates/e2e/.env.test.example) |
| **4. 浏览器单槽锁与路由染色** | 真机 E2E 通过请求级流量染色命中目标预览环境，不改宿主机全局系统代理 | [templates/e2e/playwright-slot-lock-and-routing.mjs](../templates/e2e/playwright-slot-lock-and-routing.mjs) |

---

## 3. 破除“70 个 Skill 焦虑”：Skills 三层金字塔

成熟落地的团队往往会沉淀出几十个工程与业务 Skill，但**绝不是在白板期一口气写出来的**。本体系把 Skill 严格分为三层：

```mermaid
flowchart TB
    L2["<b>L2 · 业务与领域专属 Skills（0 → N 随真实需求长出来）</b><br/>例：页面 URL→源码映射 · 专用协议校验 · 复杂弹窗规范 · 专属数据造数<br/>来源：每次踩坑/返工后由造血 Skill 提炼沉淀"]
    L1["<b>L1 · 通用工程骨架 Skills（4–8 个，跨项目直接套用改造）</b><br/>Phase 1：需求预审 · Worktree提PR · 独立CodeReview · 反思沉淀<br/>Phase 2：预览部署轮询 · 运行身份验真 · E2E录屏 · 只读排障"]
    L0["<b>L0 · 零自定义 Skill 底座（Day 1 即可启动）</b><br/>目标仓 AGENTS.md + 6 角色 SSOT 提示词 + 非交互单测命令"]

    L0 --> L1 --> L2
```

### 三层归属与套用策略

| 层级 | 白板项目 Day 1 投入 | 本仓库提供的可直接套用资产 | 维护归属 |
|---|---|---|---|
| **L0 · 零 Skill 底座** | 必填（1 小时） | [target-repo-AGENTS.example.md](../templates/target-repo-AGENTS.example.md) + [templates/prompts/](../templates/prompts/) | 目标项目仓库内维护 |
| **L1 · 通用工程骨架 Skills** | Phase 1 选 4 个；Phase 2 再加 4 个（按 `[TODO]` 填空） | [templates/skills/](../templates/skills/)（共 8 个通用骨架 + 1 个业务孵化模板） | 随交付平台跨项目复用 |
| **L2 · 业务/领域专属 Skills** | **0 个**（严禁拍脑袋预写） | [templates/skills/_domain-skill-template/SKILL.md](../templates/skills/_domain-skill-template/SKILL.md) | 随真实需求复盘逐步积累 |

---

## 4. 从 0 到 N 的「Skill 造血飞轮」

高质量的业务 Skill 一定来自真实摩擦，而不是空想文档。团队在运行 Phase 1/2 过程中，只要命中以下任一信号，就触发 `skill-retrospective-capture` 沉淀一条新 Skill：

1. **同一类人工纠正出现 ≥ 2 次**（例如反复提醒 Agent “某目录的弹窗必须复用基础组件”“某类接口必须传租户头”）；
2. **一次严重的 Review 打回或真机验收失败**，且根因属于“项目隐性约定未文档化”；
3. **重复耗时 ≥ 10 分钟的多步机械查证**（例如“给定线上 URL 定位前端路由与后端接口”“按某协议 Schema 生成合法测试样例”）；
4. **跨角色边界易混淆的操作**（需要明确写清触发条件、禁止越权项与只读/可写边界）。

### 避坑红线：防止业务仓存量 Skill 与受管流水线冲突

当项目慢慢沉淀出大量 Skill 后，最容易踩到一个隐蔽坑：**面向单人交互对话写的 Skill（例如“改完代码先问人要不要 commit”“自动把分支合并到 main”）被受管阶段里的 Developer 误触发，导致状态机卡死或越权**。

防控做法只有两条：
1. 在 `_common.md` 明确最高优先级声明：**处于带 `input.json` 的受管阶段时，状态机契约优先级高于任何仓库内单人交互式 Skill**；
2. 所有新沉淀的业务 Skill 必须按 `_domain-skill-template` 显式标注**适用角色**与**受管模式兼容声明**（只做能力辅助，不擅自接管审批/提交/合并流程）。

---

## 5. 一键引导接入：让你的 Coding Agent 帮你初始化

如果你正在面对一个真实白板仓库，不必手工逐字照抄模板。本仓库根目录提供了 **[BOOTSTRAP.md](../BOOTSTRAP.md)** —— 直接把本仓库与你的目标项目交给手头的 Coding Agent（Claude Code / Codex / Gemini CLI 等），它会按标准体检流程自动扫描你的项目技术栈与脚本，为你生成定制化的：
- 目标仓 `AGENTS.md`
- 适配后的 `project-config.json`
- 已填好项目命令的 Phase 1 骨架 Skills 与 6 角色提示词
- 缺失项改造 TODO 清单
