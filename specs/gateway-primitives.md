# L1 协作交互网关 5 大标准原语契约

> **核心结论**：L1 网关只负责“把 IM 群聊/事件流转换为可控的多 Bot 回合执行与确定性消息投递”，**绝不感知研发阶段或业务状态机**。无论底层选用开源 [deepcoldy/botmux](https://github.com/deepcoldy/botmux)（对接飞书开放平台 / 企业微信），还是自建 Slack Bolt / Discord / GitHub App 网关，只要实现以下 5 个标准原语，就能无缝挂载 L2 确定性状态机内核。

---

## 1. 网关抽象边界与角色定位

```mermaid
flowchart LR
    IM["IM 平台<br/>飞书 / 企业微信 / Slack / Discord"] <-->|"长连接 / Webhook"| GW["L1 网关<br/>(例如 deepcoldy/botmux)"]
    GW -->|"原语 1：多 Bot 独立会话"| CLI["编码 Agent CLI<br/>Codex / Claude Code / Gemini / OpenCode"]
    GW <-->|"原语 2：持久化消息游标"| L3["L3 平台治理控制面"]
    GW <-->|"原语 3：原生审批卡回执"| L3
    GW -->|"原语 4：插件进程自动托管"| L3
    L2["L2 状态机内核"] -->|"原语 5：静音派单与幂等投递"| GW
```

### 与开源 `deepcoldy/botmux` 的关系说明

- **开源现成能力（开箱即用）**：[deepcoldy/botmux](https://github.com/deepcoldy/botmux) 已原生提供飞书 / 企业微信接入、多 Bot 配置、按会话隔离启动 Codex / Claude Code / Gemini CLI / OpenCode 进程、流式卡片输出、Web Terminal 与自动重连。
- **工程化扩展边界**：将单 Bot 个人助手升级为“多机器人研发交付体系”时，若底层开源网关尚未原生内置以下部分能力（如原语 2 的持久化游标、原语 3 的统一审批回执落盘、原语 5 的静音派单），可通过在其插件层或外置薄适配层（HTTP Admin Bridge）补齐这 5 个原语契约，而无需重写整个 IM 通道。

---

## 2. 五大标准原语详细定义

### 原语 1：多 Bot 实例隔离与会话绑定（Multi-Bot Session Isolation）

**解决的问题**：防止多个角色共享同一上下文窗口导致“自审失真”或工具权限越权。

| 约束维度 | 必须满足的不变量 |
|---|---|
| 身份隔离 | 每个角色（Leader / Architect / Developer / Reviewer / Validator / Incident）绑定独立的 IM Bot 凭证（如飞书独立 `appId`/`appSecret`，或 Slack 独立 Bot Token） |
| 进程与上下文隔离 | 同一群聊内，不同 Bot 对应的 Agent CLI 必须运行在独立的 Session / 进程中，上下文互不可见 |
| 角色级配置隔离 | 允许按 Bot 独立绑定：系统提示词文件、底层模型（如强推理模型给 Architect/Reviewer，高吞吐编码模型给 Developer）、工作目录权限 |
| 群聊广播防风暴 | 同群多 Bot 收到群消息时，仅被显式 `@` 或符合路由白名单的 Bot 响应，禁止 Bot 之间无节制互 `@` 引发死循环 |

---

### 原语 2：持久化消息捕捉与游标推进（Persistent Capture & Cursor）

**解决的问题**：进程重启、短暂断网或 Agent 正在执行长耗时任务期间，用户补充的需求细节、截图或修订意见不能丢失，也不能重复消费。

#### 契约接口（HTTP 或本地 RPC）

- **注册捕捉会话**：`POST /gateway/captures`
  ```json
  {
    "captureId": "cap_2026_001",
    "channelId": "oc_chat_xxx",
    "botId": "bot_leader",
    "filter": {
      "includeMentionsOf": ["bot_leader"],
      "includeRepliesTo": ["msg_root_001"],
      "excludeBotSenders": true
    }
  }
  ```
- **按游标增量拉取**：`GET /gateway/captures/{captureId}/events?afterCursor={cursor}&limit=100`
  ```json
  {
    "events": [
      {
        "eventId": "evt_101",
        "messageId": "om_msg_101",
        "senderId": "user_alice",
        "senderRole": "human",
        "text": "@Leader 方案第 2 点改用 Redis 滑动窗口，确认通过",
        "attachments": [
          { "type": "image", "localPath": "/var/lib/gateway/media/img_101.png" }
        ],
        "quotedMessageId": "om_card_088",
        "timestamp": "2026-06-01T10:15:00Z",
        "cursor": "101"
      }
    ],
    "nextCursor": "101",
    "hasMore": false
  }
  ```
- **显式推进水位线**：`POST /gateway/captures/{captureId}/ack`
  ```json
  { "cursor": "101" }
  ```

#### 关键不变量
1. **At-Least-Once 交付**：消息必须先持久化落盘，再返回给 L3；只有 L3 显式 `ack` 后水位线才推进。
2. **本地多媒体落盘**：飞书/企微的图片、文件等附件由网关自动下载为本地只读文件并给出 `localPath`，避免上游临时鉴权链接过期。
3. **跨重启恢复**：L1 或 L3 重启后，从上次 `ack` 的 `cursor` 继续拉取，绝不漏消息。

---

### 原语 3：原生交互审批卡与确定性回执（Interactive Approval Card）

**解决的问题**：靠群聊自由文本“同意 / LGTM / 改一下”做状态流转极易误判；需要结构化、不可伪造、支持幂等消费的交互裁决通道。

#### 契约接口

- **发送审批卡**：`POST /gateway/cards/approval`
  ```json
  {
    "idempotencyKey": "approval:task_001:arch_v2",
    "channelId": "oc_chat_xxx",
    "botId": "bot_leader",
    "title": "技术方案待审批（修订版 v2）",
    "summaryMarkdown": "已按上一轮反馈调整并发锁粒度，请查阅方案文档后决策。",
    "documentUrl": "https://docs.example.com/design/task_001",
    "allowedActors": ["user_alice"],
    "actions": [
      { "actionId": "approve", "label": "批准进入开发", "style": "primary" },
      { "actionId": "reject", "label": "驳回并附修改意见", "style": "danger", "requireComment": true }
    ]
  }
  ```
- **查询或接收裁决回执**：`GET /gateway/cards/{cardId}/decision`
  ```json
  {
    "cardId": "card_9001",
    "status": "decided",
    "decision": "approve",
    "actorId": "user_alice",
    "comment": "",
    "decidedAt": "2026-06-01T10:20:03Z",
    "receiptHash": "sha256:9f86d081..."
  }
  ```
- **失效/收回旧卡（可选但强推荐）**：`POST /gateway/cards/{cardId}/retire`
  - 当方案重新修订并发出新版卡片时，必须把旧版卡片置灰/标记“已过期”，防止用户误点旧卡导致旧版本方案被意外批准。

#### 平台适配退化方案
- **飞书开放平台 / Slack Block Kit**：直接映射为原生 Interactive Card 按钮回调。
- **企业微信 / 简化群聊**：若不支持卡片内表单，可映射为“模板卡片按钮 + 群内 `@Leader` 明确口令（如 `APPROVE #arch_v2`）”双路径，但**校验授权人 `actorId` 与版本号的逻辑必须留在网关/控制面代码里**，不能交给 LLM 猜测。

---

### 原语 4：控制面插件进程托管（Plugin Process Supervision）

**解决的问题**：把 L2 状态机 + L3 控制面作为独立 HTTP 服务随网关拉起并保活，避免部署时需要人工同时维护多套独立守护进程。

#### 托管契约（声明式配置）
```json
{
  "plugins": [
    {
      "name": "delivery-control-plane",
      "script": "./dist/server.mjs",
      "cwd": "/srv/multi-agent-delivery",
      "env": {
        "PORT": "18790",
        "DATABASE_PATH": "/var/lib/delivery/state.sqlite"
      },
      "healthCheck": {
        "url": "http://127.0.0.1:18790/healthz",
        "intervalMs": 5000,
        "timeoutMs": 2000
      },
      "restartPolicy": {
        "maxRetries": 10,
        "backoffMs": 1000
      }
    }
  ]
}
```
- **平滑重启**：网关重启或插件崩溃自动拉起后，L2 内核启动时自动执行 `reconcile()` 对账，无损恢复进行中任务。
- **兼容生态**：该配置模型与 `systemd`、Docker Compose、PM2 或网关内置进程管理器完全同构，可按部署环境直接平替。

---

### 原语 5：静音受管派单与幂等防重（Silent Managed Turn Dispatch）

**解决的问题**：在群聊里把长篇 Prompt、JSON 路径、工具约束直接公开发出来既刷屏又易泄密；同时网络抖动可能导致同一工作项被重复派发。

#### 契约接口

- **发送静音受管回合**：`POST /gateway/turns/dispatch`
  ```json
  {
    "idempotencyKey": "dispatch:task_001:development:attempt_1",
    "botId": "bot_developer",
    "sessionKey": "task_001:developer",
    "channelId": "oc_chat_xxx",
    "visibility": "silent",
    "prompt": "请读取 /var/lib/delivery/tasks/task_001/work/dev_1/input.json 并完成开发阶段，将结果写入 output.json。",
    "metadata": {
      "taskId": "task_001",
      "workKey": "dev_1",
      "stage": "development"
    }
  }
  ```
- **普通群播报接口**（仅供状态卡片、阶段摘要、交付报告）：`POST /gateway/messages/send`
  ```json
  {
    "idempotencyKey": "status:task_001:development:started",
    "botId": "bot_leader",
    "channelId": "oc_chat_xxx",
    "format": "markdown",
    "content": "✅ 技术方案已获批准，已派发 Developer 开始实现。"
  }
  ```

#### 关键不变量
1. **`idempotencyKey` 全局幂等**：在去重窗口内收到相同 `idempotencyKey` 时，网关直接返回首次派单句柄，绝不重复触发 Agent CLI。
2. **公私分离**：`visibility: "silent"` 的派单指令只送达目标 Bot 的私有上下文，不在群聊产生任何气泡；群聊只展示人类可读的精简进度与最终产物卡片。
3. **无静默丢单**：返回 `202 Accepted` 表示回合已入队；若目标 Bot 离线或凭证失效，必须显式返回结构化错误码（如 `BOT_OFFLINE`、`AUTH_EXPIRED`），由 L2 状态机决定重试或转入阻塞态。

---

## 3. 五大原语跨平台映射速查

| 原语 | 开源 BotMux + 飞书/企微 | Slack (Bolt SDK) | GitHub PR 评论驱动（无群聊极简版） |
|---|---|---|---|
| **1. 多 Bot 隔离** | 多组飞书/企微 AppID + 独立 CLI 会话 | 多个 Slack App Bot Token + Thread 路由 | 单个 GitHub App，按 Label/Workflow Job 物理隔离 Runner |
| **2. 持久化游标** | 网关 SQLite 消息表 + cursor API | Slack Events API + 自建事件表游标 | GitHub Webhook + Delivery ID 持久化表 |
| **3. 原生审批卡** | 飞书 Interactive Card / 企微卡片回调 | Slack Block Kit Actions 回调 | GitHub PR Review（`APPROVED` / `REQUEST_CHANGES`）或 Reaction 校验 |
| **4. 进程托管** | 网关内置插件托管或 `systemd` | Docker Compose / `systemd` | GitHub Actions / 常驻 Webhook Service |
| **5. 静音派单** | 本地 Admin HTTP API 直推目标 Bot Session | 后台 Worker 队列拉起独立 Agent CLI 进程 | 后台 Worker 按 Job ID 启动独立 Agent CLI 容器 |
