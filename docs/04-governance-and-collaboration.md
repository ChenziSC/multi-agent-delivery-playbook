# 04 · L3 平台治理控制面与人机协同设计

> **一句话核心结论**：L3 控制面插件把 L2 的抽象状态机落地为**可并发、可自然对话、可防失真、可原地返修**的真实团队协作体验；其核心逻辑 100% 配置驱动，换平台只需替换极少数外围壳文件与部署适配器。

---

## 1. 准入控制与五重并发隔离

多条需求在同一台机器并行推进时，凡是共享外部状态的资源必须在建群前通过代码硬拦截，做到五重物理隔离零冲突：

| 隔离维度 | 代码硬校验规则 | 阻断的并发事故 |
|---|---|---|
| **1. 协作群隔离** | 任意两个活跃/暂停任务的 `destination`（群 ID）必须互异 | 防止两条并发需求共用群聊导致消息采集串单 |
| **2. 预览环境隔离** | 强校验 `target.environment` 绑定 `spec.id`、匹配 `envPattern` 且跨活跃任务唯一 | 防止需求 A 部署覆盖需求 B 正在验收的预览环境 |
| **3. 目录与工作区隔离** | `spec.root` 严格等于 `tasksRoot/<taskId>`，且每个仓库目录必须位于 `<spec.root>/workspace/` 内 | 防止多任务争抢同一代码目录或符号链接越界读取 |
| **4. 6 角色身份隔离** | 校验 6 个角色绑定的 Bot AppID 两两互异，`decisionActor` 严格归属负责人 | 物理杜绝“同一 Bot 自写自审”与跨应用用户 ID 错配 |
| **5. 部署目标白名单** | 任务声明的 `targets[]` 必须完全命中安装级 `config.targets` 登记表 | 防止大模型幻觉伪造 URL 或误打未授权环境 |

---

## 2. 群内人机协同路由（显式 `@Leader` 门禁与审批期代答）

**设计痛点**：如果在群里随便说一句话都会触发机器人重跑，负责人根本不敢在群里讨论；如果审批期间追问架构细节就撤回原审批卡，又会打断决策流。

L3 控制面通过以下 **4 路确定性路由协议** 解决人机协作的“自然度 vs 确定性”矛盾：

```mermaid
sequenceDiagram
    autonumber
    participant U as 负责人（协作群）
    participant G as L1 网关（持久化消息游标）
    participant R as L3 路由控制器
    participant L as Leader 机器人
    participant A as Architect 机器人
    participant K as L2 状态机内核

    U->>G: 在群内发送消息
    G->>R: 推送消息事件（带单调递增 sequence）
    R->>R: 校验发送人 === owner 且显式 @Leader

    alt 情况 A：未 @Leader（成员间闲聊或 @Incident 独立查障）
        R->>R: 仅推进 cursor 水线，保持静默且不污染讨论缓存
    else 情况 B：@Leader 暂停 / 继续[:本阶段指引]
        R->>K: control(pause / resume) + 写入 stage-guidance
        K-->>L: 播报状态切换，在当前阶段原地生效（不退回架构）
    else 情况 C：@Leader 自由提问 / 方案追问
        alt 当前处于 approval 审批等待期且架构师空闲
            R->>A: 静音透传问题给架构师会话（不撤回原审批卡！）
            A-->>R: 返回技术查证结论
            R->>L: 由 Leader 统一用人话在群内代答
        else 其他活跃或暂停阶段
            R->>L: Leader 只读查证直接回复，末尾提示下一步口令
        end
    else 情况 D：@Leader 确认执行[:范围补充]
        R->>R: 打包全部未消费讨论记录与 proposedSpec
        R->>K: 调用 revise()（revision + 1，作废旧审批卡）
        K->>A: 重新派发架构阶段更新方案与用例计划
    end
```

---

## 3. 全生命周期 4 道防失真硬门禁

按交付时间顺序递进，针对最容易出现“盲目动笔、私改范围、假部署、口头报喜”的 4 个高失真节点，L3 均设置了代码级硬拦截：

| 生命周期节点 | 硬门禁机制 | 核心防线 |
|---|---|---|
| **① 需求澄清期**<br/>3 维预检账本 | 架构师通过前必须提交 `clarifications.json`，逐一核查 `scope_and_entries`（范围与入口）、`external_dependencies`（外部依赖与权限）、`testability`（可测性与测试夹具） | 任一维度标记 `hasUnresolvedFork = true` 时代码直接拒收 `skipped_clear`，强制合并发问（支持多批与 A/B 推荐项），根治盲猜需求 |
| **② 方案审批期**<br/>文档与用例图防篡改 | 审批前冻结方案文档正文与全部内嵌架构/用例图哈希快照；强校验用例文档覆盖全部 `CasePlan` 用例 ID 与步骤 ID | 批准后若有人私改文档或删减用例，开发/验收前复核签名不匹配直接阻断（`published_document_changed`） |
| **③ 部署准备期**<br/>零改动跳过 + 唯一键轮询 | 若关联仓库零业务改动则不入 `targets` 直接跳过无意义部署；部署提交以 `${platformId}:sha256(task,rev,target,sources)` 为唯一幂等键，本地子进程退避轮询 | 省去零改动空等与 LLM 轮询成本；提交丢包自动 `reconcile` 复用原 Run，遇到无归属孤儿 Run 主动止损 |
| **④ 报告交付期**<br/>媒体门禁 + 强制回读 | 强校验报告字数预算、详档提及全部 `inventory` 变更项、含浏览器覆盖的需求必附至少 1 张截图 + 1 段录屏（独立编号去重）；群发后按 `message_id` 回读内容比对 | 彻底杜绝口头报喜、漏传证据或消息发送假成功 |

---

## 4. 终态自动释放与同群原地接续

**设计取舍**：需求交付后，QA 或业务方在原群实测发现新 Bug 或追加微调是高频常态。但直接修改 L2 内核重开 `completed` 任务会破坏历史报告的不可变审计语义。

优雅解法是 **“终态自动解绑 + 异步窗口原地接续”**：

```mermaid
sequenceDiagram
    autonumber
    participant U as 负责人（原交付群）
    participant L as Leader 机器人
    participant S as L3 后台控制服务
    participant G as L1 网关
    participant K as L2 状态机内核

    Note over S,G: 任务进入 completed/cancelled 后，后台自动幂等解绑原群消息捕获
    U->>L: 几小时/几天后在原群 @Leader 反馈 QA Bug 或新改动
    L->>L: 查询原 PR/MR 状态（open vs merged）
    L-->>U: 给出清晰二选一：① 追加原分支/原 PR；② 基于主干拉新分支建独立 PR
    U->>L: 确认方案并拍板
    L->>S: 提交新延续任务请求（POST /continue, reuseChat=原群ID）
    S->>S: 同步执行 preflight 校验（原群无活跃任务、新环境不冲突）
    S-->>L: 立即返回 accepted（延迟 1.5s 异步切换，防 Leader 回包被掐断）
    L-->>U: 播报“已创建延续任务，即将切换原群上下文”
    S->>G: 关闭旧会话（先关非 Leader 再关 Leader）→ 绑定新工作区 → 注册新游标
    S->>K: 以全新 task_id 创建受管延续任务，历史任务与报告保持 100% 不可变
```

---

## 5. 多平台配置驱动边界

为了把跨平台复制成本压到最低，L3 控制面将全部平台差异收口进一份 `delivery/config.json`，实现 **“核心逻辑零改动、仅替换外围壳”**：

- **配置驱动项**：`platformId`（同时作为部署幂等键前缀）、`pluginId`、`teamLabel`、`entrySkill`、`branchPrefixes`（如 `["feat/", "fix/", "hotfix/"]`）、`envPattern`（预览环境命名正则）、`repositories`（SSH/HTTPS 自动归一化）、`targets` 白名单。
- **需要按平台适配的最小面**：仅限于外围网关插件声明文件、部署平台适配器（如 GitHub Actions / Vercel / Docker / K8s）以及目标文档/IM 平台的读写客户端。
