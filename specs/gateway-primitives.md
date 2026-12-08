# L1 协作交互网关 5 大标准原语契约

> **核心结论**：L1 网关只负责“把 IM 群聊/事件流转换为可控的多 Bot 回合执行与确定性消息投递”，**绝不感知研发阶段或业务状态机**。无论底层选用开源 [deepcoldy/botmux](https://github.com/deepcoldy/botmux)（对接飞书开放平台 / 企业微信），还是自建 Slack Bolt / Discord / GitHub App 网关，只要实现以下 5 个标准原语（外加可本地一键联调的 [reference-control-plane/src/mock-gateway.mjs](../reference-control-plane/src/mock-gateway.mjs)），就能无缝挂载 L2 确定性状态机内核。

---

## 1. 网关抽象边界与角色定位

```mermaid
flowchart LR
    IM["IM 平台<br/>飞书 / 企业微信 / Slack / Discord"] <-->|"长连接 / Webhook"| GW["L1 网关<br/>(deepcoldy/botmux 或自建 Bridge)"]
    GW -->|"原语 1：多 Bot 独立会话"| CLI["编码 Agent CLI<br/>Codex / Claude Code / Gemini / OpenCode"]
    GW <-->|"原语 2：持久化消息游标"| L3["L3 平台治理控制面"]
    GW <-->|"原语 3：原生审批卡回执"| L3
    GW -->|"原语 4：插件进程自动托管"| L3
    L2["L2 状态机内核"] -->|"原语 5：静音派单 / 终态查询 / 中断"| GW
```

### 与开源 `deepcoldy/botmux` 的关系说明

- **本仓库的定位边界**：本仓库**不内置也不打包**特定 IM 网关二进制（例如 `deepcoldy/botmux` 本体），而是提供：① 完整的 L1 HTTP 契约规范（本文档）；② 零依赖的本地 HTTP Mock Gateway（[mock-gateway.mjs](../reference-control-plane/src/mock-gateway.mjs)），让你在没有任何外部账号的前提下 5 秒内跑通完整多机器人状态机 Demo；③ 真实 HTTP 客户端（[gateway-client.mjs](../reference-control-plane/src/gateway-client.mjs)）。
- **接入真实 IM 平台**：生产环境接入飞书/企微时，使用 [deepcoldy/botmux](https://github.com/deepcoldy/botmux) 作为底座，若上游版本尚未原生提供原语 2/3/5 的全部 Admin HTTP 端点，只需在其外层套一个薄 HTTP Admin Bridge 映射本文档接口即可。

---

## 2. 五大标准原语与完整 HTTP 契约

### 原语 1：多 Bot 实例隔离与会话绑定（Multi-Bot Session Isolation）

| 约束维度 | 必须满足的不变量 |
|---|---|
| 身份隔离 | 每个角色（Leader / Architect / Developer / Reviewer / Validator / Incident）绑定独立的 IM Bot 凭证（独立 `appId`/`appSecret` 或 Bot Token） |
| 进程与上下文隔离 | 同一群聊内，不同 Bot 对应的 Agent CLI 必须运行在独立的 Session / 进程中，上下文互不可见 |
| 角色提示词同步 API | 支持 `PUT /gateway/roles/{botId}/prompt` 推送编译后的系统提示词，以及 `GET /gateway/roles/{botId}/prompt` 回读 SHA-256 校验零漂移 |
| 群聊广播防风暴 | 同群多 Bot 收到群消息时，仅被显式 `@` 或符合路由白名单的 Bot 响应，禁止 Bot 之间无节制互 `@` |

---

### 原语 2：持久化消息捕捉与游标推进（Persistent Capture & Cursor）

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
        "senderId": "ou_owner_alice",
        "senderRole": "human",
        "mentions": ["bot_leader"],
        "text": "@Leader 方案第 2 点改用 Redis 滑动窗口，确认执行",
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
- **显式推进水位线**：`POST /gateway/captures/{captureId}/ack` → `{ "cursor": "101" }`
- **终态解绑捕捉（防群占用泄漏）**：`DELETE /gateway/captures/{captureId}`
  - 任务进入 `completed` / `cancelled` 终态后，L3 控制面必须调用此接口解绑捕捉，释放群聊通道。

---

### 原语 3：原生交互审批卡与确定性回执（Interactive Approval Card）

- **发送审批卡**：`POST /gateway/cards/approval`
  ```json
  {
    "idempotencyKey": "approval:task_001:rev1",
    "requestId": "decision_9f86d081...",
    "subjectDigest": "a3f8c2...",
    "channelId": "oc_chat_xxx",
    "botId": "bot_leader",
    "title": "技术方案待审批（修订版 v1）",
    "summaryMarkdown": "请查阅封存后的方案文档并做裁决。",
    "documentUrl": "https://docs.example.com/design/task_001",
    "allowedActors": ["ou_owner_alice"],
    "actions": [
      { "actionId": "approve", "label": "批准进入开发", "style": "primary" },
      { "actionId": "reject", "label": "驳回并附修改意见", "style": "danger", "requireComment": true }
    ]
  }
  ```
- **查询裁决回执**：`GET /gateway/cards/{requestId}/decision`
  ```json
  {
    "state": "answered",
    "requestId": "decision_9f86d081...",
    "subjectDigest": "a3f8c2...",
    "actorId": "ou_owner_alice",
    "receiptId": "rcpt_card_9001",
    "answer": "approve",
    "decidedAt": "2026-06-01T10:20:03Z"
  }
  ```
  *(未裁决时返回 `{ "state": "pending", "requestId": "..." }`。)*
- **失效/收回旧卡**：`POST /gateway/cards/{requestId}/retire` → `{ "reason": "task_revised_or_cancelled" }`

---

### 原语 4：控制面插件进程托管（Plugin Process Supervision）

支持由网关插件托管、宿主机 `systemd --user`（推荐，见 [templates/systemd/](../templates/systemd/)）或 Docker Compose 托管 L3 控制面：
- 健康探针：`GET /healthz` 返回 `200 OK`
- 崩溃重启自动触发 SQLite `reconcile` 对账，无损恢复进行中任务。
- 插件交互声明模板见 [templates/gateway/card-actions.example.json](../templates/gateway/card-actions.example.json) 与 [templates/gateway/cli-commands.example.json](../templates/gateway/cli-commands.example.json)。

---

### 原语 5：静音受管派单、终态查询、主动中断与群播报（与 L2 `GatewayClient` 严格闭合）

L2 `DeliveryRuntime` 直接依赖以下 3 个回合控制原语（缺一不可）：

#### 5.1 发送静音受管回合：`POST /gateway/turns/dispatch`
请求体：
```json
{
  "target": {
    "botId": "bot_developer",
    "sessionId": "sess_task_001_developer"
  },
  "options": {
    "idempotencyKey": "task_001:1:development:1:1",
    "visibility": "silent"
  },
  "prompt": "请读取 <task.root>/work/<hash>/input.json 并完成当前阶段，将结果原子写入 input.json 中的 output 路径。",
  "meta": {
    "taskId": "task_001",
    "workKey": "task_001:1:development:1:1",
    "stage": "development",
    "inputPath": "work/9f86.../input.json"
  }
}
```
响应体（`202 Accepted` 或 `200 OK`）：
```json
{
  "triggerId": "tr_01J...",
  "target": {
    "sessionId": "sess_task_001_developer"
  }
}
```

#### 5.2 查询回合执行终态：`GET /gateway/turns/{sessionId}/{triggerId}/result`
响应体：
```json
{
  "state": "running | completed | failed | interrupted | not_found",
  "terminalErrorCode": "dispatch_unknown"
}
```
**关键不变量**：
- 当网关派单请求发出后发生进程崩溃/连接断开、无法确认 Agent CLI 是否已实际执行时，网关**严禁**伪造 `completed` 或盲目重跑，必须返回 `{ "state": "failed", "terminalErrorCode": "dispatch_unknown" }`；L2 收到后会自动将任务置为 `paused(issue="dispatch_unknown")`，等待人类确认后显式 `resume` 解锁。
- 当 `state === "running"` 时，L2 本次 tick 静默等待，下次 tick 继续轮询。

#### 5.3 主动中断运行中回合：`POST /gateway/turns/{sessionId}/{triggerId}/interrupt`
响应体：
```json
{
  "interrupted": true,
  "state": "interrupted"
}
```
用于 `runtime.control(id, 'cancel')` 与 `runtime.revise(id, newSpec)` 场景下立刻终止旧版本仍在运行的 Agent CLI 子进程。

#### 5.4 关闭会话（同群接续场景）：`POST /gateway/sessions/{sessionId}/close`
用于任务终态后按**先非 Leader、后 Leader** 顺序异步关闭旧会话，避免同群原地开新任务时串上下文。

#### 5.5 普通群播报接口：`POST /gateway/messages/send`
仅供 L3 控制面发送人类可读的状态摘要、阻塞提醒与最终交付报告：
```json
{
  "idempotencyKey": "report:task_001:work_key",
  "botId": "bot_leader",
  "channelId": "oc_chat_xxx",
  "format": "markdown",
  "content": "✅ 任务已交付完成，详见交付报告链接。"
}
```
响应体：
```json
{
  "messageId": "om_msg_999"
}
```

#### 5.6 跨重启幂等查重与发后回读验真（用于 `deliverReport` `reconcile`）
- **按幂等键查询历史消息**：`GET /gateway/messages/by-idempotency/{idempotencyKey}`
  - 返回 `{ "found": true, "message": { "messageId": "om_msg_999", ... } }` 或 `{ "found": false }`；当发送请求因网络中断丢回包甚至控制面重启时，L3 `reconcile()` 通过此接口查重确认真实送达状态，彻底消灭重复发报告。
- **按 `messageId` 回读消息正文**：`GET /gateway/messages/{messageId}`
  - 返回 IM 真实落地后的消息结构，供 L3 经 `normalizeMessageContent()` 核验关键标记与内容完整性。

---

## 3. 五大原语跨平台映射速查

| 原语 | 开源 BotMux + 飞书/企微 | Slack (Bolt SDK) | 本地零依赖联调（本仓内置） |
|---|---|---|---|
| **1. 多 Bot 隔离** | 6 组独立 AppID + 独立 CLI 会话 | 6 个 Slack App Bot Token | `mock-gateway.mjs` 按 `botId/sessionId` 内存隔离 |
| **2. 持久化游标** | 网关 SQLite 消息表 + cursor API | Slack Events API + 游标表 | `mock-gateway.mjs` 内存事件队列 + cursor ack |
| **3. 原生审批卡** | 飞书 Interactive Card / 企微卡片 | Slack Block Kit Actions | `POST /mock/cards/{requestId}/decide` 模拟人类点卡 |
| **4. 进程托管** | `systemd --user` 或插件托管 | `systemd` / Docker Compose | `delivery-cli.mjs demo` 单进程直连验证 |
| **5. 静音派单/查询/中断** | Admin HTTP Bridge | 后台 Worker 队列 + HTTP 控制面 | `mock-gateway.mjs` 完整实现 `dispatch/result/interrupt` |
