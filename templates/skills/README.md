# 通用脱敏 Skills 模板库（Starter Skills Kit）

本目录提供 **8 个跨平台通用的工程骨架 Skill 模板 + 1 个业务专属 Skill 孵化模板**，100% 脱敏、遵循标准 `SKILL.md` Frontmatter 规范。任何白板项目只需按需拷贝并替换其中的 `[TODO: ...]` 占位符，即可快速投入使用。

---

## 选配与角色映射总览

| 阶段 | Skill 目录 | 适用角色 | 核心职责 | 白板项目是否必选 |
|---|---|---|---|---|
| **Phase 1** | [requirement-grilling/](requirement-grilling/SKILL.md) | Architect / Leader | 需求 3 维预审、源码取证与批量结构化澄清 | 强烈推荐 |
| **Phase 1** | [git-worktree-pr/](git-worktree-pr/SKILL.md) | Developer | 隔离 Worktree 自检、规范 Commit、Push 与建 PR | 强烈推荐 |
| **Phase 1** | [independent-code-review/](independent-code-review/SKILL.md) | Reviewer | 只读 Diff 核验、多维质量审查与分级 Findings | 强烈推荐 |
| **Phase 1+** | [skill-retrospective-capture/](skill-retrospective-capture/SKILL.md) | 全团队 | 反思沉淀“造血引擎”：把高频踩坑转化为新 Skill | 强烈推荐 |
| **Phase 2** | [preview-deploy-watch/](preview-deploy-watch/SKILL.md) | Developer | 触发独立预览部署、轮询终态并核验目标 Commit | Phase 2 必选 |
| **Phase 2** | [runtime-identity-verify/](runtime-identity-verify/SKILL.md) | Validator / L3 | 探测 `X-Runtime-Identity` 五要素验真，防测到旧版 | Phase 2 必选 |
| **Phase 2** | [e2e-verify-and-record/](e2e-verify-and-record/SKILL.md) | Validator | 单槽浏览器锁、路由染色、Playwright 断言与分段录屏 | Phase 2 必选 |
| **Phase 2+** | [readonly-incident-triage/](readonly-incident-triage/SKILL.md) | Incident | 只读版本/日志/源码交叉定位故障根因 | 按需选用 |
| **Phase 3** | [_domain-skill-template/](_domain-skill-template/SKILL.md) | 按需指定 | 业务专属 Skill 孵化母板（路由定位、协议规范等） | 长期沉淀母板 |

---

## 如何在目标项目中合理改造与部署？

1. **按阶段挑选**：Phase 1 先拷贝前 4 个到你的目标项目（或平台统一 Skill 目录，如 `.agents/skills/`），不要一口气全拷。
2. **逐一替换 `[TODO]` 占位符**：将每个 `SKILL.md` 中标注的 `[TODO: ...]` 替换为你的真实命令（如 `pnpm`/`pytest`/`go test`）、Git CLI（`gh`/`glab`）或部署工具（Vercel / Docker / K8s）。
3. **同机多平台同步防误删**：若同一宿主机部署了多个业务平台，同步 Skill 到公共扫描目录时必须按 Skill 名**逐目录精准同步**，严禁对公共目录执行整目录 `rsync --delete`。
4. **保持受管模式兼容**：改造后的 Skill 只做能力增强，严禁绕过 L2 状态机私自向主分支合并或越权修改其他角色产物。
