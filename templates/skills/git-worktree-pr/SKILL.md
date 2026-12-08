---
name: git-worktree-pr
description: 在物理隔离的 Git Worktree 中完成本地校验门禁、规范提交、推送独立任务分支并创建/更新 Pull Request，回报精确 40 位 Commit SHA。适用于 Developer 在编码完成或修复打回后使用。
---

# 隔离 Worktree 校验、提交与 PR 交付（Git Worktree PR）

> **适用角色**：Developer（唯一源码写权限角色）  
> **受管模式兼容**：仅操作 `input.json` 授权的 `<task.root>/workspace/` 与任务独立分支，严禁向主干直推或执行合入。

## 何时触发
- Developer 完成封存技术方案对应的编码与单测编写；
- Reviewer 或 Validator 打回缺陷，Developer 完成增量修复后需更新 PR。

## 项目定制占位符（接入前替换）
- **Git 平台 CLI**：`[TODO: 例如 gh（GitHub CLI）或 glab（GitLab CLI）]`
- **默认基线分支**：`[TODO: 例如 main 或 master]`
- **允许的分支前缀**：`[TODO: 例如 feat/、fix/、chore/]`
- **本地必跑校验命令**：
  ```bash
  # [TODO: 替换为目标仓库真实的非交互校验命令]
  pnpm typecheck
  pnpm lint
  pnpm test -- --run
  ```

## 标准执行步骤

### 第 1 步：核验隔离边界与工作树清洁度
1. 确认当前工作目录严格位于 `<task.root>/workspace/<repo>`，且当前分支为任务独立分支（非 `main`/`master`）。
2. 执行 `git status --short` 与 `git diff --stat`，检查是否存在临时调试文件、日志垃圾、误改的无关文件或明文密钥。

### 第 2 步：执行本地确定性校验门禁（严禁跳过）
1. 在非交互环境下（如 `CI=true`）依次运行本仓库声明的类型检查、Lint 与单元测试命令。
2. 任一项失败必须当场修复并重跑，直到全部退出码为 `0`；将每条真实执行的命令输出落盘至 `<task.root>/evidence/` 并在 `output.json` 顶层 `evidence[]` 回传 `{ path, sha256 }`。

### 第 3 步：规范提交与推送
1. 按 Conventional Commits 格式提交改动：`<type>(<scope>): <concise summary>`。
2. 严禁使用 `--no-verify` 绕过仓库预提交检查（若仓库存在交互式 `/dev/tty` Hook，须先在 `AGENTS.md` 规定的非交互环境变量下执行）。
3. 推送到远端独立任务分支：`git push -u origin <task-branch>`（仅在明确需要 rebase 且为本任务独占分支时才允许 `--force-with-lease`，严禁 `--force` 覆写他人分支）。

### 第 4 步：创建或更新 PR 并回报精确 SHA
1. 使用 `[TODO: gh pr create / glab mr create]` 创建（或更新已有）PR，正文清晰列出：关联任务 ID、核心改动摘要（1–5 条）、本地验证命令结果与影响范围。
2. 执行 `git rev-parse HEAD` 获取精确 40 位 Commit SHA，写入 `output.json` 顶层的 `sources: [{ repository, revision }]` 与 `evidence[]`。

## 硬禁区
- 严禁向默认主干分支直推或自动点击 Merge；
- 严禁删改既有有效测试用例以伪造单测通过；
- 严禁在工作树存在未提交改动时宣告开发完成。
