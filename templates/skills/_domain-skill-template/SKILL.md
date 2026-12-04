---
name: replace-with-your-domain-skill-name
description: "[TODO: 用 1-2 句话精确描述这个业务 Skill 解决什么问题，并列出高频触发词（例如：当需要把页面 URL 映射到源码路径、校验某业务 JSON 协议、或造特定业务测试数据时使用）。]"
---

# `[TODO: 业务专属 Skill 中文标题]`

> **适用角色**：`[TODO: 明确限定角色，例如 Architect / Developer / Reviewer / Validator]`  
> **权限边界**：`[TODO: 只读查询 / 仅限隔离 Worktree 内读写]`  
> **受管模式兼容声明**：本 Skill 仅提供领域知识与辅助查证能力；在多 Agent 受管阶段内，状态机 `input.json` / `output.json` 契约优先级高于本 Skill，严禁在本 Skill 中引入“停等人工确认再提交”或擅自越权合入主干的指令。

---

## 1. 适用场景与不适用场景
- **何时使用**：
  - `[TODO: 场景 1]`
  - `[TODO: 场景 2]`
- **何时不要使用**：
  - `[TODO: 明确边界，避免与其他 Skill 冲突]`

---

## 2. 核心规则 / 领域事实（Single Source of Truth）
- **权威代码/契约位置**：`[TODO: 例如 packages/contracts/order.proto 或 apps/web/src/routes/]`
- **必须遵守的业务不变量**：
  1. `[TODO: 不变量 1]`
  2. `[TODO: 不变量 2]`

---

## 3. 标准操作步骤（SOP）
1. **第一步**：`[TODO: 给出可直接执行的非交互命令或检索方式]`
2. **第二步**：`[TODO: 给出校验规则与判断标准]`
3. **第三步**：`[TODO: 给出预期输出格式或落盘位置]`

---

## 4. 常见反模式与历史踩坑记录
| 错误做法（禁止） | 正确做法（必须） | 根因说明 |
|---|---|---|
| `[TODO: 曾经踩过的坑 1]` | `[TODO: 标准正确做法]` | `[TODO: 简述原因]` |
| `[TODO: 曾经踩过的坑 2]` | `[TODO: 标准正确做法]` | `[TODO: 简述原因]` |
