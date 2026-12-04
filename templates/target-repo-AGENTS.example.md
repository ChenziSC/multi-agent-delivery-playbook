# `<PROJECT_NAME>` Agent 工作指南（`AGENTS.md` 白板项目最小模板）

> **使用说明**：将本文件复制为目标业务仓库根目录的 `AGENTS.md`，替换所有 `<...>` 占位符。写完这份文件（约 30–60 分钟），即可让多机器人交付体系的 Architect / Developer / Reviewer / Validator 立刻准确理解你的仓库，无需任何事前自定义业务 Skill。

---

## 1. 项目概览与仓库职责

- **产品/服务名称**：`<例如：Acme SaaS 订单工作台>`
- **技术栈**：`<例如：React 18 + TypeScript + Vite + pnpm / Go 1.23 + Gin + PostgreSQL>`
- **核心入口目录**：
  - 前端页面与路由：`<例如：apps/web/src/pages/**>`
  - 后端 API 与业务层：`<例如：services/api/internal/**>`
  - 共享类型 / 接口契约：`<例如：packages/contracts/openapi.yaml>`
- **多仓关联（如为单仓可删除）**：
  - 依赖的上游/下游仓库：`<例如：acme/order-api（通过 OpenAPI 生成客户端）>`

---

## 2. 非交互式确定性命令（必须可直接运行，禁止依赖 `/dev/tty` 人工输入）

```bash
# 安装依赖（必须支持幂等与缓存复用）
<例如：pnpm install --frozen-lockfile>

# 类型检查
<例如：pnpm typecheck>

# 代码风格检查
<例如：pnpm lint>

# 单元测试（定向运行单个文件示例一并写出，加速任务闭环）
<例如：pnpm test -- --run>
<定向单测示例：pnpm test -- --run src/modules/order/__tests__/filter.test.ts>

# 生产构建验证
<例如：pnpm build>
```

> **受管流水线声明**：若本仓库存在面向单人开发的交互式 Git Hook 或脚本，在 `CI=true` 或多 Agent 受管回合中必须以非交互模式运行，不得阻塞等待终端输入。

---

## 3. 代码与工程规范（Architect 写方案 / Developer 编码 / Reviewer 审查共同依据）

### 目录与文件约定
- 单元测试存放位置：`<例如：统一置于受测模块同级 __tests__/ 目录>`
- 组件/模块组织方式：`<例如：每个业务组件独立目录 ComponentName/index.tsx + index.module.scss>`
- UI 组件库与样式：`<例如：优先复用 src/components/ui/ 基础组件，禁止私造平行弹窗或遮罩>`

### 提交与分支规范
- 分支命名：`<例如：feat/<task-id>、fix/<task-id>、chore/<task-id>>`
- Commit 规范：`<例如：Conventional Commits — feat(scope): subject>`
- **硬红线**：
  - 严禁直接向 `<main / master>` 分支 Push 或合并代码；
  - 严禁使用 `--no-verify` 跳过 Lint / Typecheck 门禁；
  - 严禁将任何明文密钥、Token、Cookie、生产数据库凭据写入代码、测试或日志。

---

## 4. 关键业务不变量与高频避坑清单

> 把团队最容易踩的 3–5 条隐性规则写在这里，后续每踩一次新坑就补充一条（复杂规程再升级为独立 Skill）：

1. `<例：所有写接口必须校验租户 ID 归属，禁止仅凭主键更新数据>`
2. `<例：金额计算一律使用整数分（cents），禁止使用浮点数直接相加>`
3. `<例：修改 OpenAPI 契约后必须同步执行 pnpm run gen:api 更新生成类型>`

---

## 5. 预览环境与验收约定（Phase 2 启用时填写，Phase 1 可留空）

- **预览环境地址规则**：`<例如：https://pr-<id>.preview.example.com>`
- **运行身份探针路径/载体**：`<例如：GET /_runtime/identity 或 index.html#runtime-static-identity>`
- **测试账号与数据清理**：`<例如：使用隔离测试账号 TEST_USER_A，所有自动化用例创建的记录须带 [E2E] 前缀并在 afterEach 中清理>`
