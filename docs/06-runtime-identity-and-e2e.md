# 06 · L4 运行身份探针与真机验收底座

> **一句话核心结论**：端到端自动化的最后两公里最容易失真——本层通过 **多栈运行身份强校验（`X-Runtime-Identity`）** 数学级证明被测实例版本，通过 **双模式可信浏览器架构（默认推荐：多槽位持久化 Chrome 池；兼容回退：单槽位串行租约；支持 < 30 秒零代码互切）+ Context 级路由染色** 稳定完成高并发多视口断言与分段录屏。

---

## 1. 全链路验真闭环

```mermaid
flowchart LR
    subgraph S1["① 源码锁定与零改动过滤"]
        A1["隔离 Worktree 锁定 40 位 SHA<br/>SSH/HTTPS Remote 归一化"]
        A2["零改动仓库跳过部署<br/>省去 15~25m 空等"]
        A3["唯一幂等部署键<br/>platformId:sha256(...)<br/>本地子进程退避轮询"]
        A1 --> A2 --> A3
    end

    subgraph S2["② 多技术栈运行身份强校验"]
        B1["<b>Go 服务</b><br/>debug.ReadBuildInfo() 采集 commit<br/>+ 已加载二进制 SHA-256 + Pod/Host<br/>+ 启动随机 process_generation"]
        B2["<b>Node BFF / SSR</b><br/>构建期 manifest + 响应中间件<br/>支持二次取证握手<br/>(X-Runtime-Source-Proof)"]
        B3["<b>静态 SPA / 微前端</b><br/>HTML &lt;/head&gt; 前注入<br/>&lt;script id=runtime-static-identity&gt;<br/>绑定 commit + 全量 assets 哈希"]
        B4["<b>五重强门禁（缺一判 not_ready）</b><br/>commit · env · app_id · probe_id 回显 · dirty 合规"]
        B1 --> B4
        B2 --> B4
        B3 --> B4
    end

    subgraph S3["③ 单槽浏览器真机验收与证据回读"]
        C1["持久化 Chrome Profile + 单槽文件锁<br/>防多任务抢焦点与风控掉登录<br/>匿名用例走并行无头浏览器"]
        C2["Tab 级 page.route() 流量染色<br/>仅白名单业务域名注入预览路由头<br/>自动排除登录/CDN/IM 域名"]
        C3["逐条断言 + 独立编号截图/分段 MP4<br/>阻断断言 vs 存量基线分层<br/>群发报告后强制回读核验"]
        C1 --> C2 --> C3
    end

    S1 --> S2 --> S3
```

---

## 2. 为什么必须引入“运行身份探针”？

传统自动化部署常犯的致命错觉是：**“CI/CD 流水线返回成功，或者打开页面返回 HTTP 200，就认为新代码已生效。”** 真实环境中，CDN 缓存未刷新、网关灰度路由回落默认基线、容器滚动发布未替换旧进程、或旧 Pod 残留都可能导致验收实际跑在旧代码上。

通用运行身份协议（完整定义见 [specs/runtime-identity-spec.md](../specs/runtime-identity-spec.md)）要求被测服务在不改变业务响应的前提下，按以下三种形态之一输出不可伪造的运行身份 JSON：

| 技术栈形态 | 推荐承载通道 | 身份采集实现要点 | 高频踩坑与规避 |
|---|---|---|---|
| **Go HTTP / RPC 服务** | HTTP 响应头 `X-Runtime-Identity` 或网关响应体扩展字段 | 启动时通过 `sync.Once` 读取 `debug.ReadBuildInfo()`（`vcs.revision`、`vcs.modified`）、计算已加载可执行文件 SHA-256、取 `POD_NAME`/`Hostname` 并生成随机 `process_generation`；每次请求仅绑定当次 `probe_id` / `request_id` | ① 构建脚本若修改 Git 跟踪文件会触发 `dirty: true`，须先隔离代码生成产物；<br/>② 需鉴权的后台服务应复用无敏感载荷的只读健康/上下文路由，勿绕过正常业务鉴权 |
| **Node BFF / SSR 服务** | HTTP 响应头 `X-Runtime-Identity` + 可选二次构建证明握手 | 构建期生成不可变 `build-manifest.json`（含 40 位 `commit` 与产物摘要）；中间件在收到探活头 `X-Runtime-Probe: <uuid>` 时回写响应头与 `Cache-Control: no-store` | 若 CI 构建过程含覆盖率插桩或锁文件裁剪导致源码树微变，应通过可审计的 `verified-transformations` 白名单记录变更哈希，而非关闭校验 |
| **纯静态 SPA / Preview 站点** | HTML `<head>` 内嵌 `<script type="application/json" id="runtime-static-identity">` | 在 Vite / Webpack / Rspack 构建插件阶段收集入口脚本与全部静态资源的 SHA-256 清单并注入 HTML，部署至 Vercel / Netlify / CDN 后即可直接校验 | 若前端采用运行时动态加载子应用的微前端架构（访问业务 URL 返回的是宿主壳 HTML），需直接抓取子应用自身产物 HTML 或由宿主暴露只读版本清单端点 |

---

## 3. 双模式持久化浏览器底座（默认推荐：多槽位池 · 轻量回退：单槽租约）

### 3.1 为什么不能把 Cookie 导出到多个无头浏览器？
许多现代 Web 站点（尤其是高安全等级消费端应用和企业 SSO 系统）采用**设备绑定会话凭证（DBSC）**，将加密密钥绑定在浏览器本地不可导出存储（如持久化 IndexedDB）中。直接用 Playwright `storageState()` 导出 Cookie 并注入到另一个无头浏览器进程，往往会立刻触发服务端风控吊销会话或反复弹出人机验证码。

### 3.2 两种受支持方案对比与快速切换

本体系同时内置两种持久化浏览器方案，**默认推荐方案 A（多槽位池）**，并保留**方案 B（单槽位）**作为极简/回退选项，二者共享同一调用 API，可 **< 30 秒零代码快速切换**：

| 维度 | 方案 A · 多槽位持久化可信 Chrome 池（默认推荐） | 方案 B · 单槽位持久 Chrome 串行租约（轻量/回退） |
|---|---|---|
| **适用阶段** | 多任务并发验证、需要故障隔离的常规生产运行 | 单人/冷启动起步、仅有 1 个测试账号或极简机器 |
| **物理拓扑** | $N$ 台（建议 2 槽位起步）独立 **X11 Display** + 独立持久 `--user-data-dir` + 独立 CDP 端口（如 `9223`/`9222`）+ 独立 Xpra 端口 + 独立文件锁 | 1 台持久 Chrome（如 `9222` / `:99` / Xpra `14500`）+ 1 把跨进程文件锁 |
| **账号绑定** | **1 槽位 : 1 固定主账号**，探活强校验 `user_id === expected_user_id`，严禁两槽位登同一账号 | 单账号顺序复用（或单锁内有限兜底） |
| **风控隔离** | 单槽位遇验证码/风控写 30 分钟冷却并立即释放锁，自动无感切到其他健康槽位；真实登录走全局互斥节流锁（间隔 ≥ 30s） | 一旦触发人工验证码，全机已登录验证任务暂停等待 |
| **扩展与自愈** | 自动化专职槽位开启 `--disable-extensions` 隔离系统外部扩展；配套 `systemd timer` 每 2 分钟崩溃自愈 | 兼顾人工 Xpra 与 MCP 调试 |
| **快速切换** | 存在 `browser-pool.json` 且 `"mode": "pool"`（默认生效） | 设环境变量 `BROWSER_POOL_MODE=single`，或将 `browser-pool.json` 改为 `"mode": "single"`（或重命名该文件）即可秒级回退；人工独占调试槽位时把该槽位 `enabled: false` 即可 |

```mermaid
flowchart TB
    CALL["Validator / Preflight<br/>openTrustedBrowserSession()"] --> MODE{"模式判定<br/>BROWSER_POOL_MODE / browser-pool.json"}
    MODE -->|"anonymous=true"| ANON["临时无头 Chromium<br/>零锁全并行（免登录用例）"]
    MODE -->|"mode=pool (默认推荐)"| S1["slot-1 (priority 10 · 专职自动化)<br/>CDP :9223 · DISPLAY :121 · Xpra :14510<br/>独立持久 Profile · --disable-extensions<br/>独立锁 · 绑定账号 #2"]
    MODE -->|"mode=pool 兜底 / mode=single"| S0["slot-0 (priority 20 · 兼顾人工/MCP)<br/>CDP :9222 · DISPLAY :99 · Xpra :14500<br/>独立持久 Profile · 兼容单槽锁<br/>绑定账号 #1"]
```

### 3.3 多槽位池必须落地的 6 条工程硬约束

1. **绝不共用 X11 Display**：多个有头 Chrome 塞进同一个 Display 会互相遮挡与争抢焦点，导致 CDP 截屏超时和录屏断帧；必须每槽位独占一个独立虚拟 Display 与独立 Xpra 端口对。
2. **写任务槽位粘性（Slot Affinity）+ 冷却 Fail-Fast**：
   - 公共只读测试物料对所有槽位账号预先授同等权限；
   - 写入私有草稿/物料的任务将 `{ slotId, accountIndex, userId }` 持久化到 `<task-root>/browser-slot.json`，中断重试或增量复验时以 `preferredSlot + strictSlot: true` 粘性回到原槽位；
   - 当 `strictSlot: true` 绑定的槽位正处于风控冷却或 CDP 不可达时，**立即 Fail-Fast 报错并附对应 Xpra 端口**通知人工介入，绝不空等 20 分钟超时。
3. **跨槽位登录互斥节流 + 防御性禁 Cookie 文件回灌**：同宿主机共享出口 IP，任何槽位触发真实账密恢复前必须抢全局登录节流锁（强制间隔 ≥ 30 秒），并强制传 `--no-cache` 禁止文件级 Cookie 注入。
4. **Context 级路由染色（而非仅单页签）**：在 `BrowserContext` 级挂载 `context.route('**/*', ...)`，同步覆盖主页、`target="_blank"`/`window.open()` 子页签首屏、iframe 与 302 跳转，仅对白名单业务域名注入预览路由头，自动放行认证域名、CDN 与 IM 域名，用完立即 `unroute` 并关闭本任务新建的 Tab。
5. **单进程防死锁守卫**：单进程内禁止嵌套二次申请不同槽位锁（防止 AB-BA 死锁）。
6. **分段录屏与独立编号**：同一租约内同步通过 CDP 抽帧 + `ffmpeg` 合成 ≤ 30 MB MP4（超长流程按场景拆成 2–3 段聚焦短视频），截图与录屏独立编号去重，结束释放槽位锁。

> 参考配置与可复用调度代码见：[templates/e2e/browser-pool.example.json](../templates/e2e/browser-pool.example.json) 与 [templates/e2e/playwright-slot-lock-and-routing.mjs](../templates/e2e/playwright-slot-lock-and-routing.mjs)。

### 3.4 登录态适配两种场景（测试号池按需懒登录 vs 内部持久化 SSO）
- **测试账号池模式（默认按需懒加载，免人工批量预登）**：每槽位 `1:1` 绑定固定账号，**扩充到 2/3/4/5/6 个槽位时无需人工提前逐个手动登录**；首次实际调度到未登录槽位时，由验证器经全局登录互斥节流锁（间隔 ≥ 30s）自动完成账密登录并持久化进该槽位 Profile，后续任务直接复用；仅当某槽位触发人机验证码时写 30 分钟冷却、立即释放锁并自动无缝切到池内其他健康槽位（零阻断交付），人工只需在空闲或全池冷却时打开对应槽位远程桌面介入一次即可。
- **内部 SSO 模式**：通过环境变量将登录脚本设为 `none`（跳过自动登录，直接复用持久化 Profile 中的 SSO 会话）。**关键细节**：验证脚本必须显式检测页面是否被 302 跳转至 SSO 登录页或接口返回未登录错误码，命中即报 `blocked` 请人工在对应槽位 Xpra 窗口登录一次，绝不能误把登录页当成业务失败。

---

## 4. 断言分层：阻断断言 vs 存量基线观测

实战中一个极易引发死循环的陷阱是：架构师把**非本次需求引入的存量整页性能问题或第三方组件缺陷**（例如页面上已有的外部插件冷启动慢）写成了硬阻塞断言，导致开发反复无效返修。

通用设计规范：
- **阻断断言（Blocking Assertion）**：仅覆盖本次需求直接改动的功能正确性、交互边界与增量回归，失败直接触发 `failureKind: "product"` 回流 Developer 修复。
- **存量观测项（Baseline Observation）**：对依赖外部服务或存量历史债务的指标，先测基线、仅记录观测值入报告，不作为阻断交付的硬门禁。
