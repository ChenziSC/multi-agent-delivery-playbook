# 06 · L4 运行身份探针与真机验收底座

> **一句话核心结论**：端到端自动化的最后两公里最容易失真——本层通过 **多栈运行身份强校验（`X-Runtime-Identity`）** 数学级证明被测实例版本，通过 **持久化浏览器单槽文件锁 + 路由级流量染色** 稳定完成多视口断言与分段录屏。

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

## 3. 持久化浏览器单槽租约与路由级流量染色

### 3.1 为什么不导出 Cookie 到多个并行无头浏览器？
许多现代 Web 站点（尤其是高安全等级应用和企业 SSO 系统）采用**设备绑定会话凭证**（将加密密钥绑定在浏览器本地不可导出存储中）。直接用 Playwright `storageState()` 导出 Cookie 并注入到另一个无头浏览器进程，往往会立刻触发服务端风控踢出登录或反复弹出人机验证。

### 3.2 通用稳定架构：单槽文件锁 + Tab 级路由染色
1. **匿名只读用例**：不依赖登录态，直接使用独立并行无头 Chromium 执行，互不阻塞。
2. **已登录交互用例**：
   - 宿主机常驻一个可信的持久化 Chrome 实例（开启远程调试端口 CDP，如 `127.0.0.1:9222`，无桌面 Linux 服务器可配合 Xpra/Xvfb 方便人工偶尔介入扫码或登录一次）；
   - 所有并发验证任务通过同一个跨进程文件锁（如 `flock` / 锁文件路径环境变量 `BROWSER_LOCK_PATH`）**串行申请单槽位租约**；
   - 拿到租约后新建独立 Tab，用 Playwright `page.route('**/*', ...)` **仅对白名单业务域名**按需注入预览环境路由头（例如多泳道环境的 `X-Preview-Env` 或直接访问 Vercel PR Preview 独立域名），自动放行认证域名、CDN 与 IM 域名，绝不修改浏览器全局代理插件；
   - 同一租约内同步录制操作视频（用 `ffmpeg` 合成 ≤ 30MB MP4；超长流程按业务场景拆分为 2–3 段清晰录屏），截图与录屏独立编号去重（`截图 1 / 截图 2`、`录屏 1 / 录屏 2`），用完立即关闭 Tab 并释放锁。

### 3.3 登录态适配两种模式（C 端测试号池 vs B 端持久化 SSO）
- **账号池模式**：租约开始前调用可插拔登录检测脚本探活，失效自动顺延切换健康测试号；全部受限时返回 `blocked` 由人工介入恢复。
- **内部 SSO 模式**：通过环境变量将登录脚本设为 `none`（跳过自动登录，直接复用持久化 Profile 中的 SSO 会话）。**关键细节**：跳过脚本后，验证脚本本身**必须显式检测页面是否被 302 跳转至 SSO 登录页或接口返回未登录错误码**，命中时主动上报 `blocked` 请人工在持久浏览器窗口重新登录一次，绝不能误把登录页当成业务失败。

---

## 4. 断言分层：阻断断言 vs 存量基线观测

实战中一个极易引发死循环的陷阱是：架构师把**非本次需求引入的存量整页性能问题或第三方组件缺陷**（例如页面上已有的外部插件冷启动慢）写成了硬阻塞断言，导致开发反复无效返修。

通用设计规范：
- **阻断断言（Blocking Assertion）**：仅覆盖本次需求直接改动的功能正确性、交互边界与增量回归，失败直接触发 `failureKind: "product"` 回流 Developer 修复。
- **存量观测项（Baseline Observation）**：对依赖外部服务或存量历史债务的指标，先测基线、仅记录观测值入报告，不作为阻断交付的硬门禁。
