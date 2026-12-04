# L1 网关与 6 Bot 实例化配置模板（Gateway & Bot Provisioning）

本目录提供一套**可直接填空部署的 L1 网关与 6 角色机器人配置模板**，默认以开源 **[deepcoldy/botmux](https://github.com/deepcoldy/botmux)** + **飞书开放平台 / 企业微信** 为示例，并给出 **Slack** 权限对照与 **个人/小团队低成本冷启动模型映射方案**。

---

## 1. 6 个独立 Bot 最小权限矩阵（遵循最小权限原则）

> **核心不变量**：6 个角色必须在 IM 平台注册为 **6 个独立的 Bot 应用（互异 AppID / Token）**，严禁共用同一个 Bot 凭证导致上下文串线或长连接互踢。

| 角色 Bot | 飞书开放平台（最小权限） | 企业微信自建应用 | Slack App (Bot Scopes) | 是否开启主动群聊发言 |
|---|---|---|---|---|
| **Leader（唯一对人）** | 收发群消息、读群历史（回读验真）、创建/管理任务群、发送交互卡片与接收卡片回调、上传图片/文件/视频、拉取消息附件 | 接收事件回调、应用群消息、模板卡片回调、上传临时素材 | `chat:write`、`channels:history`、`groups:history`、`files:write`、`im:read`、`app_mentions:read`、Interactivity Webhook | **是**（对外总控界面） |
| **Architect** | 最小长连接/会话接收（静音受管派单） | 最小接收回调 | `chat:write`（可选静音） | 否（仅产出文件） |
| **Developer** | 最小长连接/会话接收 | 最小接收回调 | `chat:write`（可选静音） | 否（仅产出文件） |
| **Reviewer** | 最小长连接/会话接收 | 最小接收回调 | `chat:write`（可选静音） | 否（仅产出文件） |
| **Validator** | 最小长连接/会话接收 | 最小接收回调 | `chat:write`（可选静音） | 否（仅产出文件） |
| **Incident** | 收发群消息（仅在故障排查群显式 `@Incident` 时响应） | 最小应用群消息 | `app_mentions:read`、`chat:write` | 仅排障时 |

> **安全提醒**：如果暂不使用原生群建群功能，可将所有任务群提前手动建好或使用“同群原地接续”，从而去掉 Leader 的“建群”权限。

---

## 2. 个人 / 小团队低成本冷启动模型策略

很多个人开发者或小团队初期只有 **1 个或 2 个** 编码 Agent 订阅（如仅订阅了 Claude Code，或仅订阅了 Codex CLI），担心“是不是要买 6 份昂贵的异构模型订阅？”——**完全不需要！**

| 预算档位 | Bot 身份隔离 | 底层模型与 CLI 映射方案 | 质量保障说明 |
|---|---|---|---|
| **单订阅极简档（Phase 1 起步）** | 仍坚持 6 个独立 Bot / Session | 6 个角色共用同一家 Agent CLI（例如全部用 Codex 或全部用 Claude Code），但通过 `sessionKey` 彻底隔离上下文；仅在推理档位上区分（Architect/Reviewer 用高推理档，Developer 用标准编码档） | **独立上下文隔离就能消灭 80% 以上的自审失真** |
| **双家族推荐档（性价比最优）** | 6 个独立 Bot / Session | 4 个推理审查角色（Leader / Architect / Reviewer / Incident）配家族 A 强推理模型；2 个执行角色（Developer / Validator）配家族 B 强执行编码模型 | 异构模型交叉审查，显著降低同源思维盲区 |

---

## 3. 文件清单与使用方式

1. [botmux.config.example.json](botmux.config.example.json) — 开源 BotMux 风格的多 Bot 路由、独立工作目录、提示词路径与控制面插件托管示例配置；
2. [.env.example](.env.example) — 所有敏感凭证与运行时路径的环境变量占位模板（**严禁把真实 `.env` 提交到 Git**）；
3. [docker-compose.example.yml](docker-compose.example.yml) — 一键拉起网关 + L2/L3 控制面的容器编排示例（亦可直接转为宿主机 `systemd` 服务）。
