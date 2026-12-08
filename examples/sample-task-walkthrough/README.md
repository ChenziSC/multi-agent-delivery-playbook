# 端到端全流程黄金样板（Golden Task Walkthrough）

本目录通过一个虚构但贴近真实的全栈小需求——**「为 SaaS 订单列表新增按订单状态筛选（跨 `acme/web-portal` 与 `acme/order-api` 两仓）」**——完整展示一次 `full` 模式交付任务在运行期沉淀的全部结构化 JSON 产物。

---

## 文件流转顺序

```mermaid
flowchart LR
    T["1. task-spec.json<br/>任务初始化与隔离边界"] --> C["2. clarifications.json<br/>3 维预检澄清账本"]
    C --> P["3. case-plan.json<br/>先于开发设计的验收用例<br/>+ 验收后 observations"]
    P --> R1["4. output-review-failed.json<br/>独立 Reviewer 首轮发现 major<br/>自动打回 Developer 修复"]
    R1 --> R2["5. output-review-passed.json<br/>修复后复审清零通过"]
    R2 --> D["6. delivery-report.json<br/>回读验真的最终交付报告"]
```

---

## 本目录文件清单（全部可通过校验脚本离线验证）

| 文件 | 对应阶段 / 契约类型 | 看点 |
|---|---|---|
| [task-spec.json](task-spec.json) | 初始化（`task-spec`） | 展示多仓 `sources`、严格落在 `<root>/workspace/` 内的 `workspaces`、与 `task.id` 强绑定的 `targets[].environment`、`decisionActor` 以及 6 个互异 `botId` |
| [clarifications.json](clarifications.json) | Architecture（`clarifications`） | 展示 3 维预检账本与 1 条高优分歧被人类确认后转为 `status: "resolved"`、`openHighPriority: 0` |
| [case-plan.json](case-plan.json) | Architecture + Validation（`case-plan`） | 展示 `CASE-01`（UI E2E）与 `CASE-02`（API 集成）的完整步骤、清理钩子及验收期回填的 `observations` |
| [output-review-failed.json](output-review-failed.json) | Review 第 1 轮（`stage-output`） | 展示独立 Reviewer 抓住后端未校验非法枚举状态导致 500 的 `major` 缺陷，触发 `failureKind: "product"` 自动回流 |
| [output-review-passed.json](output-review-passed.json) | Review 第 2 轮（`stage-output`） | 展示 Developer 推送新 Commit 修复后，Reviewer 复审通过并锁定最新 `sourceDigest` 与 `revalidationImpact` |
| [delivery-report.json](delivery-report.json) | Report（`delivery-report`） | 展示 1–5 条精简变更、回读文档 SHA-256 `snapshot`、全量 `inventory` 与含封面/时长的 `media` 证据 |

## 一键本地校验全部样板

在仓库根目录执行以下命令，可亲自验证所有样板均满足契约不变量：

```bash
node scripts/validate-contracts.mjs task-spec examples/sample-task-walkthrough/task-spec.json
node scripts/validate-contracts.mjs clarifications examples/sample-task-walkthrough/clarifications.json
node scripts/validate-contracts.mjs case-plan examples/sample-task-walkthrough/case-plan.json
node scripts/validate-contracts.mjs stage-output examples/sample-task-walkthrough/output-review-failed.json
node scripts/validate-contracts.mjs stage-output examples/sample-task-walkthrough/output-review-passed.json
node scripts/validate-contracts.mjs delivery-report examples/sample-task-walkthrough/delivery-report.json
```
