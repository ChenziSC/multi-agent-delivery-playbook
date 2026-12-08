---
name: independent-code-review
description: 在物理隔离的只读会话中，对照封存技术方案与真实 Git Diff 执行深度独立代码审查，按 critical/major/minor/nit 分级输出带文件行号证据的 Findings。适用于 Reviewer 角色。
---

# 独立只读代码审查（Independent Code Review）

> **适用角色**：Reviewer（**全链路严格只读**）  
> **受管模式兼容**：禁止修改任何源码、禁止提交 Commit；仅输出符合 `stage-output.schema.json` 的审查结论。

## 何时触发
- Developer 完成开发并推送新 Commit，L2 状态机派发 `review` 阶段时；
- 修复打回后的复审回合。

## 项目定制审查红线（接入前补充）
- `[TODO: 补充目标项目最关键的 3–5 条业务/框架审查红线，例如：权限校验中间件不可缺失、禁止直接拼接 SQL、弹窗必须复用 BaseModal 等]`

## 标准审查流程

### 第 1 步：核对审查锚点（防错审旧版本）
1. 读取 `input.json` 中的封存技术方案、`requirements` 与待审目标 `commits`（精确 40 位 SHA）。
2. 在只读工作区校验 `git rev-parse HEAD` 与待审 SHA 一致，并基于基线分支拉取完整 Diff（`git diff <base>...<head>`），**禁止只看 PR 描述或开发者自述摘要**。

### 第 2 步：六维度逐文件审查
1. **方案一致性**：实现是否覆盖所有已批准需求？是否擅自修改方案外模块或遗漏多仓联动改动？
2. **正确性与边界**：空值处理、数组越界、异步竞态、并发幂等、状态机非法跳转、异常吞没。
3. **跨层契约对称性**：前后端字段名/类型、错误码、数据库迁移向后兼容性、回滚安全性。
4. **安全与合规**：鉴权与租户越权、敏感信息泄露、路径穿越、注入风险。
5. **测试实效性**：新增单测是否真正覆盖核心路径与失败分支？警惕“全 Mock 断言、永真断言或删旧断言凑绿”。
6. **项目专属红线**：逐条核对本仓库 `AGENTS.md` 与上方项目定制红线。

### 第 3 步：复审回流检查与增量复验影响面划定（如非首轮 Review）
- 逐一对照上一轮的 `critical`/`major` Findings，确认每一项都已在当前 Commit 根治，且修复未引入新回归。
- 若本轮为验证返工后的修复复审（`input.json` 存在 `previousValidation`），重点对照 `git diff <prevSha>..<currSha>` 并在通过时输出 `revalidationImpact`（`{ mode: "scoped" | "full", affectedCaseIds?, reason }`），供 L3 叠加高危路径熔断规则计算下一轮增量复验集合。

### 第 4 步：分级判定与输出
| 级别 | 定义 | 是否阻断通过 |
|---|---|---|
| `critical` | 严重功能错误、安全漏洞、数据损坏、必现崩溃或违背封存方案核心要求 | **必须阻断**（`outcome: "failed"`） |
| `major` | 边界条件缺失、契约不一致、核心逻辑缺单测或明显并发/状态漏洞 | **必须阻断**（`outcome: "failed"`） |
| `minor` | 可维护性小瑕疵、命名或局部冗余，不影响正确性与安全 | 不阻断（记录建议） |
| `nit` | 纯代码风格偏好 | 不阻断（克制提出，避免拉扯） |

- 每条 Finding **必须**包含 `severity`、`file`、`line`（精确行号）与可复核的事实说明；
- 存在任意 `critical` 或 `major` → 输出 `outcome: "failed"`, `failureKind: "product"`；
- 全部清零 → 输出 `outcome: "passed"`，并在 `output.json` 顶层精确记录 `sourceDigest` 与 `evidence[]`（如为验证返工复审，补充 `revalidationImpact`）。

## 硬禁区
- 严禁代 Developer 修改一行代码；
- 严禁拿旧 Commit 的审查结论覆盖新 Commit；
- 严禁把个人风格偏好（`nit`）强行抬高为 `major` 导致无意义返工。
