# BOOTSTRAP · 用 Coding Agent 引导白板项目一键初始化

> **使用方式**：把本仓库（`multi-agent-delivery-playbook`）和你的**目标白板项目仓库**放在同一工作区，将下面整段提示词发给你常用的编码 Agent（Codex CLI / Claude Code / Gemini CLI / Antigravity 等）。它会先扫描你的项目真实结构，再按步骤为你定制生成最小可用的 Agent Team 配置与骨架。

---

## 复制下方指令交给你的 Coding Agent

```markdown
你现在是一名多机器人研发交付体系架构师。请基于 `multi-agent-delivery-playbook` 的规范与模板，帮我把目标项目 `<填入你的目标项目路径>` 从白板状态初始化为一套可运行的 Phase 1（`commit` 模式）Agent Team 底座，并给出 Phase 2（`full` 模式）的演进清单。

请严格按以下 6 步推进，不要跳过项目扫描直接臆造命令：

### 第 1 步：只读扫描目标项目，输出《项目就绪度体检报告》
检查目标项目并如实汇总：
1. 仓库数量（单仓 / Monorepo / 多仓）、主要编程语言、包管理器与构建工具；
2. 现有的 `install`、`typecheck`、`lint`、`test`、`build` 命令（核实是否存在需要 `/dev/tty` 人工交互的 Git Hook 或脚本）；
3. Git 托管平台（GitHub / GitLab 等）、默认主干分支名、是否已设分支保护；
4. 拟接入的群聊平台（飞书 / 企业微信 / Slack / Discord）与预期使用的编码 Agent CLI；
5. 对照 `docs/08-project-readiness-and-skills.md` 列出 Phase 1 缺失前置项与 Phase 2 改造点。

### 第 2 步：为目标项目生成 `AGENTS.md`
- 以 `templates/target-repo-AGENTS.example.md` 为母板，填入刚刚扫描确认的真实目录入口、非交互校验命令、代码规范与分支禁区；
- 在目标项目根目录生成（或增量补充）`AGENTS.md`。

### 第 3 步：生成项目配置与 6 角色 SSOT 提示词
- 以 `templates/project-config.example.json` 为母板，生成适配本项目的 `project-config.json`（默认 Phase 1 `commit` 模式，确保 6 个角色拥有互异 `botId`）；
- 运行 `node scripts/validate-contracts.mjs project-config <生成路径>` 校验无误；
- 如需项目级补充约束，在独立 `prompts-overlay/` 目录编写 `_common.md` 覆写，并运行 `node scripts/sync-role-prompts.mjs --out <输出目录> --overlay <overlay目录>` 编译出 6 份提示词，再用 `--check` 校验零漂移。

### 第 4 步：挑拣并定制 Phase 1 骨架 Skills（仅 4 个，避免过度设计）
- 从 `templates/skills/` 复制 Phase 1 必选的 4 个 Skill 到目标目录：
  - `requirement-grilling`
  - `git-worktree-pr`
  - `independent-code-review`
  - `skill-retrospective-capture`
- 将其中所有 `[TODO: ...]` 占位符替换为目标项目的真实路径、校验命令与 Git CLI（如 `gh` 或 `glab`）。

### 第 5 步：接入 L2 参考内核、L1 网关配置草稿与 L3 Adapter 骨架
- 直接复用本仓库的零依赖 L2 参考内核 `reference-runtime/`（运行 `cd reference-runtime && npm test` 验证当前 Node 22+ 环境全绿），不必从零手写 SQLite 状态机与并发队列；
- 基于 `templates/gateway/` 生成脱敏的 `botmux.config.json` 草稿与 `.env.example`（所有密钥保持占位符，提醒我按最小权限矩阵创建 6 个独立 Bot）；
- 复制 `templates/adapter-skeleton/adapter.ts` 到控制面目录并标明 Phase 1 仅需补齐的外部调用点；对照 `docs/09-field-tested-pitfalls.md` 提前检查 `$HOME` 软链接、交互式 Git Hook 与终态解绑等常见暗坑。

### 第 6 步：输出清晰的《人工确认与冷启动验收 5 步清单》
- 列出需要我手动完成的事项（创建 6 Bot 填 `.env`、开启主干保护、拉起网关）；
- 设计 1 个耗时 ≤ 15 分钟的目标项目真实小改动作为“冷启动冒烟任务”，供我验证 Phase 1 全链路闭环。
```

---

## 初始化完成后如何演进到 Phase 2（`full` 模式）？

当 Phase 1（`commit` 模式）连续顺利交付 3–5 个真实小需求后，再按以下步骤渐进升级：
1. 在目标仓库接入 [templates/runtime-identity/](templates/runtime-identity/) 中对应技术栈的最小 `X-Runtime-Identity` 探针；
2. 配置隔离预览部署（Vercel Preview / Docker Compose / K8s）并补齐 `adapter.ts` 的 `readDeployments` 与 `readPreview`；
3. 从 [templates/skills/](templates/skills/) 增量引入 Phase 2 的 4 个进阶 Skill（`preview-deploy-watch`、`runtime-identity-verify`、`e2e-verify-and-record`、`readonly-incident-triage`）以及 [templates/e2e/](templates/e2e/) 单槽锁与测试账号配置。
