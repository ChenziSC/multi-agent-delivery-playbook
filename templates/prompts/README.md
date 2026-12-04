# 6 角色 SSOT 分层提示词模板

本目录提供一套 **100% 平台无关的 Clean-Room 提示词骨架**，演示如何用 **Single Source of Truth（SSOT）分层编译**机制管理 6 个物理隔离的机器人角色，避免跨角色提示词漂移。

---

## 目录结构

```text
templates/prompts/
├── README.md              # 编译、漂移检查与部署说明（本文件）
├── _common.md             # 公共铁律基座（所有角色共享，统一维护）
└── roles/
    ├── leader.md          # 总控协调员（唯一群交互与任务路由入口）
    ├── architect.md       # 架构与验收设计师（预检澄清 + 方案 + CasePlan）
    ├── developer.md       # 研发与部署工程师（写码 + 自测 + PR + 触发部署）
    ├── reviewer.md        # 独立代码审查员（只读异构复审，禁止改代码）
    ├── validator.md       # 独立真机验收员（探针核验 + E2E + 取证）
    └── incident.md        # 只读故障排查员（日志/指标根因定位，默认不改代码）
```

---

## SSOT 编译与漂移守卫（推荐实现）

永远不要手动复制粘贴公共规则到 6 个 Bot 的配置里，也不要直接编辑编译后的部署产物。推荐在业务适配仓库中提供一个极简编译脚本：

```bash
# 1. 编译：将 _common.md + roles/<role>.md (+ 可选项目领域规范) 拼接为最终提示词
node scripts/build-prompts.mjs --out dist/prompts/

# 2. CI / 预发布漂移守卫：校验 dist/prompts/ 与源文件完全一致，存在手工漂移直接阻断
node scripts/build-prompts.mjs --check
```

### 按 Bot 实例分发

在 L1 网关（例如开源 `deepcoldy/botmux` 或自建 Slack/飞书网关）中，将编译生成的 6 个最终提示词文件分别绑定到 **6 个独立 Bot AppID / Token** 的系统提示词配置项，并结合异构模型分工：

| 角色 | 推荐模型倾向 | 代码写权限 | 群聊直接对外发言 |
|---|---|---|---|
| **Leader** | 均衡指令遵循型 | 禁止修改业务源码 | 是（唯一人类主界面） |
| **Architect** | 强长上下文推理型 | 禁止修改业务源码（仅写文档与 JSON） | 否（经 Leader 转达） |
| **Developer** | 高吞吐编码与工具调用型 | 允许（仅限本任务隔离 Worktree） | 否 |
| **Reviewer** | 异构强推理审查型（与 Dev 不同模型家族优先） | **严格只读** | 否 |
| **Validator** | 多模态视觉 + 浏览器操作型 | 仅限测试脚本/证据产物，禁止改业务代码 | 否 |
| **Incident** | 强日志分析与因果推理型 | **严格只读** | 仅在故障排查模式 |
