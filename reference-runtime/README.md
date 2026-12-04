# Clean-Room Reference Runtime（零依赖 L2 确定性状态机内核）

本目录是一套 **100% 平台无关、零外部 npm 依赖、可直接运行并通过单测的 L2 状态机参考实现**（基于 Node.js 22+ 原生 `node:sqlite`）。

任何白板项目都可以直接把它当作 L2 编排内核，配上一份实现了 [specs/adapter-contract.md](../specs/adapter-contract.md) 的 L3 Adapter（参考 [templates/adapter-skeleton/adapter.ts](../templates/adapter-skeleton/adapter.ts)）和一个实现 [specs/gateway-primitives.md](../specs/gateway-primitives.md) 的 L1 网关（如开源 `deepcoldy/botmux` 或 Slack Bolt），即可快速搭出一套生产级多机器人交付系统。

---

## 模块一览

| 文件 | 核心职责 |
|---|---|
| [src/store.mjs](src/store.mjs) | SQLite WAL 三表事务引擎（`tasks` / `work` / `operations`）、50 KB 快照硬上限、单次消费锁、`dispatch_unknown` 显式恢复解锁、`revise` 与有界 `retry/repair` 分账计数 |
| [src/evidence.mjs](src/evidence.mjs) | `sourcesDigest`、防路径穿越与符号链接逃逸的 `readEvidence`（SHA-256 验签）、`assertCasePlan / assertDecision / assertReview / assertDeployments / assertValidation（含 `carried_forward` 溯源门禁）/ assertReport` |
| [src/runtime.mjs](src/runtime.mjs) | `DeliveryRuntime` 核心编排器：三模式流水线（`full` / `commit` / `ui-human`）、不可变 `input.json` 派发、外部写 `operation()` 幂等对账、验证返工 `validation-baseline.json` 归集与增量复验注入 |
| [src/task-queue.mjs](src/task-queue.mjs) | `TaskQueue`（按任务串行、跨任务并行、支持 `:admission` 全局准入锁）与 `ErrorDebouncer`（2-Tick 瞬时传输错误防抖 vs 确定性业务错误零延迟告警） |
| [src/index.mjs](src/index.mjs) | 统一导出入口 |

---

## 快速本地运行测试（零 `npm install`）

要求 **Node.js ≥ 22.13**（推荐 24 LTS，原生支持 `node:sqlite`）：

```bash
cd reference-runtime
npm test
# 或直接执行：
node --test src/__tests__/*.test.mjs
```
