# BOOTSTRAP · 用 Coding Agent 引导目标项目一键初始化

> **使用方式**：把本仓库（`multi-agent-delivery-playbook`）和你的**目标项目仓库**放在同一工作区，先运行 `bash scripts/doctor.sh` 与 `npm --prefix reference-control-plane run demo` 确认宿主机环境与参考底座正常，再将下面整段提示词发给你常用的编码 Agent（Codex CLI / Claude Code / Gemini CLI / Antigravity 等）。

---

## 复制下方指令交给你的 Coding Agent

```markdown
你现在是一名多机器人研发交付体系架构师。请基于 `multi-agent-delivery-playbook` 的权威契约与参考工程，帮我把目标项目 `<填入你的目标项目路径>` 初始化为一套可运行的 Phase 1（`commit` 模式）Agent Team 底座，并给出 Phase 2（`full` 模式）的演进清单。

请严格按以下 6 步推进，不要跳过项目扫描直接臆造命令：

### 第 1 步：只读扫描目标项目，输出《项目就绪度体检报告》
检查目标项目并如实汇总：
1. 仓库数量（单仓 / Monorepo / 多仓）、主要编程语言、包管理器与构建工具；
2. 现有的 `install`、`typecheck`、`lint`、`test`、`build` 命令（核实是否存在需要 `/dev/tty` 人工交互的 Git Hook、是否禁止本地单测必须走远端单测、是否存在存量红用例基线）；
3. 是否已存在既有 `AGENTS.md` 或单人交互式 AI Skills（若存在，按 `docs/10-brownfield-ai-and-complex-repos.md` 梳理冲突点与角色映射方案，切勿重复造轮子）；
4. Git 托管平台（GitHub / GitLab 等）、默认主干分支名、是否已设分支保护；
5. 拟接入的群聊平台（飞书 / 企业微信 / Slack / Discord）与预期使用的编码 Agent CLI；
6. 对照 `docs/08-project-readiness-and-skills.md` 与 `docs/10-brownfield-ai-and-complex-repos.md` 列出 Phase 1 缺失前置项与 Phase 2 改造点。

### 第 2 步：为目标项目生成或增量适配 `AGENTS.md`
- 若目标项目为空白项目：以 `templates/target-repo-AGENTS.example.md` 为母板，填入刚刚扫描确认的真实目录入口、非交互校验命令、代码规范与分支禁区；
- 若目标项目已有 `AGENTS.md`：保留团队既有规范，仅增量补充受管多机器人阶段声明（明确受管阶段授权在隔离分支自主 commit/push，不停等人工对话）。

### 第 3 步：生成项目配置与 6 角色 SSOT 提示词
- 以 `templates/project-config.example.json` 为母板，生成适配本项目的 `project-config.json`（默认 Phase 1 `commit` 模式，确保 6 个角色拥有互异 `botId`）；
- 运行 `node scripts/validate-contracts.mjs project-config <生成路径>` 校验无误；
- 在独立 `prompts-overlay/` 目录编写 `_common.md` 与角色覆写（解决既有单人 Skill/远端单测/红基线冲突），运行 `node scripts/sync-role-prompts.mjs --out <输出目录> --overlay <overlay目录>` 编译并 `--check` 校验零漂移。

### 第 4 步：挑拣并精准同步 Phase 1 Skills（防误删同机其他 Skills）
- 若目标项目尚无基础 Skills，从 `templates/skills/` 选取 Phase 1 必选的 4 个 Skill（`requirement-grilling`、`git-worktree-pr`、`independent-code-review`、`skill-retrospective-capture`），替换所有 `[TODO: ...]` 占位符；
- 若目标项目已有单人研发 Skills，按 `docs/10` 映射到对应角色并裁剪“人工停等”分支；
- 使用 `bash scripts/sync-skills.sh` 逐 Skill 精准同步到目标扫描目录。

### 第 5 步：接线 L2/L3 参考工程、网关配置与宿主机运维模板
- 直接复用本仓库的零依赖 `reference-runtime/` 与 `reference-control-plane/`，运行 `npm --prefix reference-runtime test`、`npm --prefix reference-control-plane test` 与 `bash scripts/doctor.sh` 验证宿主机全绿；
- 基于 `templates/gateway/` 生成脱敏的 `botmux.config.json` 与 `.env.example`（提醒按精确 Scope 清单建 6 个独立 Bot，并特别注意 `decisionActor` 必须填 Leader 应用视角下的用户 OpenID）；
- 若部署在 Linux 宿主机，基于 `templates/systemd/` 生成服务单元；使用 `scripts/worktree-lifecycle.sh` 处理隔离工作区准备。

### 第 6 步：输出清晰的《人工确认与冷启动验收 5 步清单》
- 列出需要我手动完成的事项（创建 6 Bot 填 `.env`、确认 Leader 视角 `decisionActor` OpenID、开启主干保护、拉起网关并用 `scripts/push-role-prompts.mjs` 推送提示词）；
- 设计 1 个耗时 ≤ 15 分钟的目标项目真实小改动作为“冷启动冒烟任务”，供我验证 Phase 1 全链路闭环。
```

---

## 初始化完成后如何演进到 Phase 2（`full` 模式）？

当 Phase 1（`commit` 模式）连续顺利交付 3–5 个真实小需求后，再按以下步骤渐进升级：
1. 在目标仓库接入 [templates/runtime-identity/](templates/runtime-identity/) 中对应技术栈的最小 `X-Runtime-Identity` 探针（微前端/动态模块先按 [docs/10](docs/10-brownfield-ai-and-complex-repos.md) 评估降级策略）；
2. 配置隔离预览部署并在 `adapter.mjs` / `adapter.ts` 的 `readDeployments` 中补齐真实部署对账 + 探针验真（支持同 Commit 现网复用）与 `planRevalidation`；
3. 按 [templates/systemd/](templates/systemd/) 与 [scripts/server-browser-slot.sh](scripts/server-browser-slot.sh) 拉起持久化多槽 Chrome 池（支持 `BROWSER_POOL_MODE=single` 1 秒切回单槽），并接入 [scripts/record-cdp-session.mjs](scripts/record-cdp-session.mjs) 300s 硬超时录屏与 Phase 2 的 4 个进阶 Skill。
