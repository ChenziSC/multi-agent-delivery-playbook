# L1 网关与 6 Bot 实例化配置模板（Gateway & Bot Provisioning）

本目录提供一套**可直接参考落地的 L1 网关、6 角色机器人权限清单、插件声明与编排配置模板**。

> **定位边界说明**：本仓库**不内置**特定 IM 网关二进制（如 `deepcoldy/botmux` 本体）。本地联调与 CI 验证请直接使用内置零依赖 [mock-gateway.mjs](../../reference-control-plane/src/mock-gateway.mjs)；生产环境接入飞书/企微时，对接上游开源 [deepcoldy/botmux](https://github.com/deepcoldy/botmux)（或按 [specs/gateway-primitives.md](../../specs/gateway-primitives.md) 自建薄 HTTP Admin Bridge）。

---

## 1. 6 个独立 Bot 精确权限 Scope 清单（最小权限原则）

> **核心不变量**：6 个角色必须在 IM 平台注册为 **6 个独立的 Bot 应用（互异 AppID / Token）**，严禁共用同一凭证导致上下文串线或长连接互踢。

### 1.1 飞书开放平台（精确推荐 Scope 与事件订阅）

| 角色 Bot | 必备开放平台权限（Scopes） | 必备事件订阅（长连接模式） | 是否开启主动群聊发言 |
|---|---|---|---|
| **Leader（唯一对人）** | `im:message`、`im:message:send_as_bot`、`im:message.group_at_msg:readonly`、`im:message.group_msg`（回读校验）、`im:resource`（上传图片/视频/拉附件）、`im:chat:readonly`（可选 `im:chat` 建群）、`cardkit:card:write` / 交互卡片回调 | `im.message.receive_v1`、`card.action.trigger` | **是**（对外总控界面） |
| **Architect / Developer / Reviewer / Validator** | `im:message`、`im:message.group_at_msg:readonly`（仅维持独立 Bot 身份与静音回合绑定） | `im.message.receive_v1`（静音受管，不主动群聊刷屏） | 否（仅产出文件） |
| **Incident** | `im:message`、`im:message:send_as_bot`、`im:message.group_at_msg:readonly`、`im:message.group_msg` | `im.message.receive_v1` | 仅在排障群被 `@` 时 |

### 1.2 ⚠️ 生产高发暗坑：飞书「跨应用 OpenID 不一致」

- 在飞书开放平台中，**同一个自然人在不同 AppID 下的 `open_id` 完全不同**！
- `TaskSpec.decisionActor` 必须填写 **Leader 应用（负责发审批卡与收卡片回调的那个 Bot AppID）视角下查询到的用户 `open_id`**（形如 `ou_xxxx`）。
- **严禁**填写用户邮箱、工号，或用 Architect / Incident 等其他 Bot 应用查到的 `open_id`——否则人类点击“批准”按钮时，L2 `assertDecision()` 会因 `decision_actorId_mismatch` 永久拒收！

### 1.3 企业微信 / Slack 对照

| 角色 Bot | 企业微信自建应用 | Slack App (Bot Scopes) |
|---|---|---|
| **Leader** | 接收消息回调、应用群消息、模板卡片事件回调、上传临时素材 | `chat:write`、`channels:history`、`groups:history`、`files:write`、`im:read`、`app_mentions:read`、Interactivity Webhook |
| **其余执行角色** | 独立自建应用最小接收回调 | 独立 Slack App + `chat:write`（可选静音） |

---

## 2. 编码 Agent CLI 无人值守运行清单

在后台受管回合（无交互 TTY）运行 Codex CLI / Claude Code / Gemini CLI / OpenCode 前，必须核对以下 4 项：

1. **非交互自动批准参数**：在网关按角色显式配置受限工作目录沙箱 + 非交互参数（例如只读角色禁止写工具，Developer/Validator 仅允许在 `<task.root>/workspace/` 内执行命令与读写）；
2. **显式 `PATH` 与规范化 `$HOME`**：守护进程环境常常丢失交互 Shell 的 `~/.bashrc`；使用 [templates/systemd/start-gateway-isolated.sh](../systemd/start-gateway-isolated.sh) 统一注入 `realpath "$HOME"` 与 Node 22+ / Git / 包管理器路径；
3. **凭据与 OAuth 保活**：优先使用长效 API Key；若模型通道依赖短期 OAuth Token，必须配合定时健康检查脚本在过期前告警，避免半夜跑任务卡死；
4. **个人/小团队低成本启动**：初期只有 1 个模型订阅时，**仍坚持 6 个独立 Bot + 独立 Session**，共用同一 CLI 但通过上下文彻底隔离即可消除 80% 以上的自审失真；有预算后再为推理/审查与编码执行拆分双模型家族。

---

## 3. 文件清单

| 文件 | 用途 |
|---|---|
| [botmux.config.example.json](botmux.config.example.json) | 6 Bot 路由与控制面插件声明**示意模板**（实际对接特定版本 `deepcoldy/botmux` 或自建 HTTP Admin Bridge 时，按上游真实配置 Schema 映射字段） |
| [card-actions.example.json](card-actions.example.json) | 网关交互审批卡动作声明模板（`delivery.approve` / `delivery.reject` / `delivery.resume`） |
| [cli-commands.example.json](cli-commands.example.json) | 网关插件挂载的 L3 控制面 CLI 命令清单模板 |
| [.env.example](.env.example) | 敏感凭证环境变量模板（严禁提交真实 `.env`） |
| [docker-compose.example.yml](docker-compose.example.yml) | 本地 Mock Gateway + 真实 `reference-control-plane` 一键容器编排示例（Linux 宿主机生产部署推荐使用 [templates/systemd/](../systemd/)） |
