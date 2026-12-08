# 通用运行身份规范（`X-Runtime-Identity`）

> **核心结论**：在多机器人自动交付中，“CI 显示绿了”绝不等于“测试环境里正在跑你的新代码”。本规范定义了一套**跨技术栈（Go / Node / Python / Static SPA）、零厂商绑定、可被代码自动核验**的运行身份证明协议，从根源上消灭“测到旧版本、串环境、脏构建上线”三类静默事故。

---

## 1. 为什么必须存在运行身份探针？

预览/测试环境在工程实践中频繁出现以下四类“假就绪”现象：
1. **CDN / 反向代理缓存未刷新**：前端构建已上传，但浏览器拿到的仍是旧 HTML/JS 入口。
2. **多副本滚动更新未完成**：部分 Pod/容器已切新版本，部分旧副本仍在承接请求。
3. **流量染色/路由错位**：请求头或网关规则未命中目标预览实例，静默回退到了默认基线环境。
4. **本地脏构建混入**：打包产物包含未提交改动，导致“测试通过的版本”与 PR 里的 Commit 并不一致。

`X-Runtime-Identity` 把“当前响应到底由哪份代码的哪个构建实例产出”变成**机器可读的一等事实**。

---

## 2. 11 字段标准 Payload 规范

所有受控服务或前端产物必须输出如下 JSON 结构（UTF-8，字段名固定）：

```json
{
  "schema_version": "1.0",
  "commit": "a1b2c3d4e5f6789012345678901234567890abcd",
  "application_id": "checkout-api",
  "environment": "preview-task-20260601-01",
  "instance_id": "pod-checkout-api-7f9c8d-x2k9p",
  "process_generation": "gen-1748772000-pid42",
  "artifact_id": "sha256:4e07408562bedb8b60ce05c1decfe3ad16b72230967de01f640b7e4729b49fce",
  "observed_at": "2026-06-01T10:30:12.450Z",
  "request_id": "req_98f7a61c",
  "probe_id": "probe_0042",
  "dirty": false
}
```

### 字段定义与约束表

| # | 字段名 | 类型 | 必填 | 语义与生成规则 |
|---|---|---|---|---|
| 1 | `schema_version` | `string` | 是 | 协议版本号，当前固定为 `"1.0"` |
| 2 | `commit` | `string` | 是 | 构建时注入的完整 40 位 Git Commit SHA（禁止写死分支名或 `latest`） |
| 3 | `application_id` | `string` | 是 | 逻辑服务/应用唯一标识（如 `web-portal`、`order-service`），需与任务配置中的目标名对齐 |
| 4 | `environment` | `string` | 是 | 当前运行所处的预览/测试环境标识（如 `preview-pr-42`、`staging-slot-a`） |
| 5 | `instance_id` | `string` | 是 | 具体容器、Pod、Serverless 实例或进程宿主机标识，用于排查多副本版本分裂 |
| 6 | `process_generation` | `string` | 是 | 进程启动世代标识（如启动时间戳 + PID 或随机 UUID），用于确认热重启已真正生效 |
| 7 | `artifact_id` | `string` | 是 | 构建产物唯一摘要（Docker Image Digest、静态资源 Bundle Hash 或 CI Build ID） |
| 8 | `observed_at` | `string` | 是 | 本次响应生成时的 ISO-8601 UTC 时间戳，用于检测静态缓存过期或冻结响应 |
| 9 | `request_id` | `string` | 否 | 透传本次 HTTP/RPC 的链路追踪 ID，便于与服务端日志交叉取证 |
| 10 | `probe_id` | `string` | 否 | 回显探测请求传入的随机 `X-Runtime-Probe-Id`，用于证明响应不是网关缓存的旧快照 |
| 11 | `dirty` | `boolean` | 是 | 构建时 `git status --porcelain` 是否存在未提交改动；正式验收门禁要求必须为 `false` |

---

## 3. 三种传输载体模式（适配不同技术栈）

```mermaid
flowchart LR
    P["L3 readDeployments / readPreview / L4 Validator 探针"] --> M1["模式 A：HTTP 响应头<br/>X-Runtime-Identity (Base64/JSON)<br/>适用：Node / Go / Python HTTP API 与 SSR"]
    P --> M2["模式 B：网关/探针 JSON 端点<br/>GET /_runtime/identity<br/>适用：微服务集群 / RPC 网关聚合"]
    P --> M3["模式 C：静态 SPA 内联脚本标签<br/>&lt;script type='application/json' id='runtime-static-identity'&gt;<br/>适用：纯静态前端 / CDN 托管 SPA"]
```

### 模式 A：HTTP 响应头（推荐用于后端 API 与 SSR 页面）
- 在非生产预览环境（或携带受控探测头 `X-Runtime-Probe-Id` 时）于响应头附带：
  - `X-Runtime-Identity: <Compact JSON 或 Base64URL 编码的 JSON>`
  - `Cache-Control: no-store`（仅对探测响应生效，避免中间代理缓存探针）
- **生产安全注意**：生产环境默认关闭或仅对内部授权探测令牌开放，不向公网暴露内部 `instance_id` 或构建路径。

### 模式 B：专用探针端点 / 网关聚合体
- 当服务位于统一 API 网关之后，或后端为纯 RPC 服务无法直接返回浏览器 HTTP 头时：
  - 暴露只读探针路径（例如 `GET /_runtime/identity?probe_id=<nonce>`），返回标准 JSON，或在网关汇聚多个下游服务的 `{ "services": { "<application_id>": { ... } } }`。

### 模式 C：静态 SPA 内联 `<script>` 标签（适用于 Vercel / Netlify / 对象存储静态托管）
- 前端构建插件在打包阶段将构建元数据注入 `index.html`：
  ```html
  <script type="application/json" id="runtime-static-identity">
  {
    "schema_version": "1.0",
    "commit": "a1b2c3d4e5f6789012345678901234567890abcd",
    "application_id": "web-portal",
    "environment": "preview-pr-42",
    "instance_id": "edge-static",
    "process_generation": "build-20260601-102500",
    "artifact_id": "sha256:88a1c3...",
    "observed_at": "2026-06-01T10:25:00Z",
    "dirty": false
  }
  </script>
  ```
- **局限与补强**：静态 SPA 无法动态回显 `probe_id` 与实时 `observed_at`，因此校验时须结合响应头 `ETag` / `X-Runtime-Source-Proof` 防止浏览器本地旧缓存干扰。

---

## 4. 次级握手校验：`X-Runtime-Source-Proof`

当预览环境存在“前端托管在静态 CDN，后端 API 在独立容器”的混合架构时，建议补充轻量次级握手头 `X-Runtime-Source-Proof`：

```text
X-Runtime-Source-Proof: repo=acme/web-portal;branch=feat/task-101;commit=a1b2c3d4...;built_at=2026-06-01T10:25:00Z
```

**核心作用**：
- 在反向代理 / 本地开发代理 / 边缘路由层就能快速比对“当前命中的构建来源是否属于本次任务的仓库与分支”，即便业务接口本身报错（500/404），依然能区分是“新代码写炸了”还是“流量根本没打到新版本”。

---

## 5. 五要素就绪硬校验规则（`readDeployments` / `readPreview` 执行标准）

L3 `readDeployments`（`full` 模式）、`readPreview`（`ui-human` 模式）与 L4 Validator 在开始任何真机 E2E 断言前，**必须以代码硬校验**以下 5 项条件，全部通过才算就绪：

| # | 校验要素 | 判定规则 | 失败归因 |
|---|---|---|---|
| 1 | **协议与完整度** | `schema_version === "1.0"` 且 9 个必填字段非空 | 探针未接入或被代理剥离 |
| 2 | **代码版本强绑定** | `commit` 精确等于当前任务已审核通过的目标 Commit SHA | 仍在跑旧版本，或回退到了基线环境 |
| 3 | **目标应用与环境一致** | `application_id` 与 `environment` 精确匹配任务声明目标 | 路由错位 / 串环境 |
| 4 | **无脏构建与新鲜度** | `dirty === false`；对动态服务校验 `probe_id` 与本次随机探测值完全一致，且 `observed_at` 距当前时间不超过阈值（如 60s） | 命中代理缓存或混入未提交代码 |
| 5 | **多副本一致性（采样）** | 连续发起 $N \ge 3$ 次独立探测，所有响应的 `commit` 与 `artifact_id` 必须完全一致 | 滚动更新未完成，存在新旧副本混跑 |

> **工程红线**：五要素任一项不通过时，**严禁执行业务测试用例，更严禁将环境错位误判为“功能正常”或“代码 Bug”**；必须直接返回 `RUNTIME_IDENTITY_MISMATCH` 并附带期望值与实测值 Diff。
