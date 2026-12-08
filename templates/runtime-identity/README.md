# 五栈最小运行身份探针参考片段（`X-Runtime-Identity`）

本目录提供符合 [specs/runtime-identity-spec.md](../../specs/runtime-identity-spec.md) 与 [runtime-identity-manifest.schema.json](../../specs/schemas/runtime-identity-manifest.schema.json) 的 5 类常见技术栈拷贝即用探针片段，供 Phase 2（`full` 模式）接入参考：

| 文件 | 适用技术栈 | 传输载体 |
|---|---|---|
| [go-middleware.go](go-middleware.go) | Go HTTP / Gin / Echo 服务 | `X-Runtime-Identity` 响应头 + `GET /_runtime/identity` 端点 |
| [rpc-middleware-probe.go](rpc-middleware-probe.go) | 非 HTTP 的 Go RPC（gRPC / Thrift / 内部 RPC 中间件） | 响应元数据 `x-runtime-identity`（Base64 JSON）或网关透传头 |
| [node-middleware.mjs](node-middleware.mjs) | Node.js / Express / Fastify / BFF 服务 | `X-Runtime-Identity` 响应头 + `GET /_runtime/identity` 端点 |
| [vite-static-identity-plugin.mjs](vite-static-identity-plugin.mjs) | Vite / React / Vue 静态 SPA | 构建期注入 `<script type="application/json" id="runtime-static-identity">` |
| [webpack-rspack-manifest-plugin.mjs](webpack-rspack-manifest-plugin.mjs) | Webpack / Rspack 微前端（宿主 + 动态子应用清单） | 构建期输出 `/runtime-identity-manifest.json`（含 `host` + `subapps[]`） |

> **生产安全提示**：请仅在非生产预览环境，或当请求携带受控内部探针令牌时对外返回完整 `instance_id` / `process_generation`。
