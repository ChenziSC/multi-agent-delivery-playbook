# 10 · 存量 AI-Ready 项目与复杂工程体系的受管适配指南

> **一句话核心结论**：现实中的成熟研发仓库往往不是“0 Skill 白板项目”，而是已经沉淀了一套**面向单人交互式对话的 `AGENTS.md` / AI Skills**，并伴随着重型 Monorepo、多仓协议生成、远端单测、存量红基线、微前端动态挂载与企业 SSO。本章给出将这类 **Brownfield（存量成熟）项目**平滑接入 6 角色受管流水线的通用工程方法。

---

## 1. 存量“单人 AI Skill 生态”如何融入 6 角色受管状态机？

很多团队在引入多机器人交付之前，已经在仓库中积累了十几个面向单人开发的 Skills（例如代码变更流、接口变更流、发布助手、泳道调试、业务知识库等）。直接照搬进多机器人体系通常会在第一天就撞墙——因为**单人 Skill 默认人类全程在场，而受管流水线默认状态机掌控节奏**。

### 1.1 四类典型规则冲突与标准解法

| 冲突类型 | 存量 `AGENTS.md` / 单人 Skill 常见写法 | 直接套入多机器人时的后果 | 受管 Overlay 标准解法 |
|---|---|---|---|
| **自主提交冲突** | “改完代码先交给用户 review，未经用户明确确认禁止 commit/push” | Developer 在 `development` 阶段原地停等对话，触发回合超时 | 在 `_common.md` / `developer.md` Overlay 明确声明：**受管阶段授权在 `input.json` 指定的隔离分支上自主 commit/push，禁止停等人工确认** |
| **交互式门禁劫持** | 单人 Skill 自带多步确认（“每步执行外部命令前先询问人类”） | Skill 劫持 L2 状态机，审批与状态迁移脱节 | **状态机优先原则**：受管阶段裁剪单人 Skill 里的对话确认分支；真正遇到外部不可逆写入或权限卡点时，必须退出并返回 `outcome: "blocked"` |
| **交互式 Git Hooks** | Husky / pre-commit 脚本读取 `/dev/tty` 要求输入工单号或交互确认 | 后台无 TTY 的 Agent CLI 执行 `git commit` 永久挂起 | 在开发手册与执行环境注入非交互变量（如 `CI=true`、预设分支工单前缀），必要时在隔离校验命令中前置 `format + lint` 并显式验证非交互提交 |
| **只读知识库越权** | 团队配有独立的业务知识库仓库或只读文档目录 | 研发角色误将业务知识库当成可写源码仓修改 | 将知识库仓以只读基线挂载，明确排除在 `TaskSpec.workspaces` 与可提交仓库列表之外 |

### 1.2 存量单人 Skills 到 6 角色的映射原则（复用而非重复造轮子）

不要用 Playbook 通用骨架把团队已有的成熟领域 Skill 全部重写一遍，而是按**只读/可写边界**做一次清晰映射：

```mermaid
flowchart LR
    subgraph Existing["存量单人 AI 生态"]
        KB["业务知识库 / 架构文档"]
        DESIGN["技术设计 / 契约规范 Skill"]
        DEV["代码变更 / 接口联调 / 发布 Skill"]
        CASE["回归用例库 / 排障 Skill"]
    end

    KB -->|"只读注入"| ARCH["Architect"]
    DESIGN -->|"完整复用"| ARCH
    DEV -->|"裁剪人工停等分支"| DEVELOPER["Developer"]
    KB -->|"只读对照"| REV["Reviewer（物理隔离）"]
    CASE -->|"改造为非交互 + 证据落盘"| VAL["Validator"]
```

- **精准分发防覆盖**：向 Agent 全局扫描目录（如 `~/.agents/skills`）部署适配后的 Skill 时，一律使用 [scripts/sync-skills.sh](../scripts/sync-skills.sh) 逐 Skill 同步，**绝不对共享目录执行整目录 `rsync --delete`**。

---

## 2. 非标准单测体系：远端单测平台与存量红用例基线

并非所有仓库都能直接执行本地 `go test ./...` 或 `pnpm test`：

1. **禁止本地执行的远端单测（Remote UT Runner）**
   - 部分大型后端仓因依赖特定汇编环境、配置中心或内网中间件，明确禁止本地 `go test`，强制要求走远端单测执行平台。
   - **适配策略**：在 `project-config.json` 与 `developer.md` Overlay 中把验证命令显式替换为远端单测 CLI（并要求落盘远端任务 ID + 执行日志作为 `development.evidence`），严禁 Agent 回退运行会挂死的本地测试命令。
2. **重型 Monorepo 不可信的顶层 `test` 脚本与存量红基线**
   - 不少老 Monorepo 的根级 `pnpm test` 存在空壳子包（`echo noTest`）或历史遗留失败用例。
   - **适配策略**：
     - 在仓库 `AGENTS.md` 中列出**按变更子包定向执行的精确单测命令**；
     - 为历史红用例建立显式版本化的 `known-red-baseline.json`（参见 [known-red-baseline.schema.json](../specs/schemas/known-red-baseline.schema.json) 与可执行比对脚本 [scripts/check-red-baseline.mjs](../scripts/check-red-baseline.mjs)，记录用例名、关联缺陷单与硬失效日期），**门禁规则改为“零新增红用例 + 零过期基线 + 涉及本次修改文件的测试 100% 全绿”**，防止每次交付都被无关存量噪音打回。

---

## 3. 重型多仓拓扑、IDL 异步产物与 Worktree 依赖加速

当目标平台包含 4–6 个强关联仓库（如微前端宿主仓 + 存量老前端仓 + Go/Java RPC 仓 + Thrift/Protobuf IDL 仓）时：

1. **按需创建 Worktree，而不是全仓全量拉齐**
   - `TaskSpec.sources` 只登记本次需求真实涉及的仓库；未改动的关联仓保持共享只读引用，避免每次任务拉起 6 个无意义的工作树。
2. **重型 Monorepo 依赖安装加速**
   - 每次在空 `git worktree` 中从零执行 `pnpm install` / `yarn install` 极易耗时 5–10 分钟。
   - **适配策略**：宿主机统一配置共享包管理器全局存储（`PNPM_STORE_DIR` / `YARN_CACHE_FOLDER`）并锁定 `corepack` 版本；在 `scripts/worktree-lifecycle.sh` 完成后优先使用 `--prefer-offline --frozen-lockfile` 复用硬链接缓存。
3. **IDL → 异步生成产物 → 上下游同步门禁**
   - 涉及 Thrift / Protobuf 跨仓协议变更时，严格规定顺序：**IDL 仓 push → 轮询确认远端产物生成且版本号可读 → 后端/BFF 精确升级依赖 SHA → 推送各下游分支**；多仓双写同步需求须在 Architect 方案中显式列出受影响仓库清单，并在 Reviewer 检查项中核对是否漏改关联仓。

---

## 4. 微前端、异构发布载体与复杂泳道路由的分级降级

并非所有前端/组件改动都适合强套统一 SPA 运行身份探针：

| 产物形态 | 推荐验收模式 | 运行身份与泳道处理原则 |
|---|---|---|
| 标准独立前后端服务 | `full` | 接入标准 `X-Runtime-Identity` + `readDeployments()` 探活 |
| 微前端宿主 + 动态加载子应用（如 Module Federation / 动态清单挂载） | `full`（需子应用级清单）或 `ui-human` | 宿主 HTML 的单一 `<script>` 无法证明子应用版本，须使用 [webpack-rspack-manifest-plugin.mjs](../templates/runtime-identity/webpack-rspack-manifest-plugin.mjs) 输出符合 [runtime-identity-manifest.schema.json](../specs/schemas/runtime-identity-manifest.schema.json) 的**子应用级多产物运行身份清单**；非 HTTP RPC 后端可参考 [rpc-middleware-probe.go](../templates/runtime-identity/rpc-middleware-probe.go)；清单未就绪前先走 `ui-human` 或 `commit` |
| 生产远程共享组件 / 动态配置组件 / 需人工改配置中心的产物 | `commit` 或 `blocked` 人工闸门 | 严禁 Agent 直接修改生产配置中心或绕过发布列车；产出构建产物/变更说明后按 `blocked` 显式升级给人类审批发布 |
| 复杂多域名泳道（静态清单 + 网关 + BFF） | 实测选型 | 若业务明确声明“单加请求头不生效”（例如静态资源清单走独立域名或 Cookie 注入），Phase 2 前必须先用最小冒烟用例实测 `context.route()` 全域名覆盖 vs 代理模式，**严禁未经实测直接假设单域名 Header 生效** |

---

## 5. 企业 SSO 环境与写入安全红线

很多内部管理台/B 端平台依赖企业级 SSO（带动态扫码/硬件 Key/MFA），无法像 C 端测试账号那样通过账密脚本全自动登录：

1. **持久化槽位 + 显式人工续登降级**
   - 为企业 SSO 场景启用持久化多槽位 Chrome + Xpra（见 [templates/systemd/](../templates/systemd/)），并在探测脚本中显式识别 302 跳转 SSO 登录页或未登录错误码；
   - 一旦命中登录失效，立刻标记槽位冷却（`markSlotCooldown`）并返回 `outcome: "blocked"`（`kind: "auth"`），向群聊输出远程桌面续登入口，**禁止死循环重试触发安全风控**。
2. **代码化的测试数据写入白名单**
   - 针对带审批流、消息推送或外部通知的 B 端系统，测试白名单配置默认保持 `enabled: false`；只有显式登记为可安全写入/清理的测试项目 ID 才允许执行写操作用例，且默认停在真实触达业务审批人之前，彻底杜绝自动化回归骚扰正式业务方。
