# RFC-003：验证侧多槽并行扇出、前置环境铺底与跨域头隔离

> **状态**：`Proposed`（远期演进工程规格 · **暂未在 `v1.1.0` 实现**）
> **目标优先级**：P1
> **挂载层级**：L4 验证执行层（扩展 `templates/e2e/playwright-slot-lock-and-routing.mjs` 与验证调度器）
> **是否修改 L2 状态机语义**：**否**（对 L2 仍呈现为单一 `validation` 阶段，产出单一标准 `validation-report.json` 与不可变 SHA-256 证据清单）

---

## 1. 背景与待解决的痛点

当前稳定版已具备多槽持久化可信 Chrome 池（含 `enabled/priority` 排序、RMW 冷却锁、全局登录节流与严格账号 UID 校验）及运行身份探针。当单需求验收规模上升至 50–80+ 条用例时，会暴露三类工程瓶颈：

1. **大用例集串行墙钟耗时过长**：无浏览器单测、匿名页面检查与多角色登录真机用例全部串行执行；
2. **环境/基础数据缺失引发批量 `blocked`**：测试环境部署后若缺基础种子数据或主链路配置未打通，数十条用例挨个撞墙消耗数小时；
3. **全局请求头污染第三方跨域请求**：把敏感鉴权头无差别塞进 Playwright `extraHTTPHeaders`，会带到第三方静态资源或外部域名触发 CORS 预检 `403`。

---

## 2. 精确数据契约与分片结构（向后兼容 `v1.1.0`）

### 2.1 `CasePlan` 可选分片元数据扩展

不破坏既有 `specs/schemas/case-plan.schema.json`，仅在每条用例上增加可选 `execution` 字段（未填时默认归入单槽串行组，保证 100% 向后兼容）：

```ts
export type ExecutionTier =
  | 'L0_unit'          // 纯代码/契约单测（无浏览器）
  | 'L1_headless_anon' // 公开/匿名页面检查（独立无头 Chromium 进程，管道控制不占调试端口）
  | 'L2_trusted_slot'; // 强登录/风控业务用例（必须通过 acquireBrowserSlotLock 独占持久化槽位）

export interface CaseExecutionMeta {
  tier: ExecutionTier;
  /** 仅 L2_trusted_slot 使用：逻辑账号角色名（如 'creator' | 'viewer'），同角色归同一粘性槽位 */
  accountGroup?: string;
  /** 是否依赖前置 Pre-Seed 铺底完成，默认 true */
  requiresPreSeed?: boolean;
}
```

### 2.2 分片产物与 Fan-In 汇总契约

```ts
export interface ShardResult {
  shardId: string;
  tier: ExecutionTier;
  slotId?: string;          // 仅 L2_trusted_slot 填充
  runtimeIdentityVerified: boolean;
  commitShaObserved?: string;
  cases: Array<{
    caseId: string;
    status: 'pass' | 'fail' | 'blocked' | 'skipped';
    evidenceFiles: string[]; // 相对 <task-root>/evidence/ 路径
    failureReason?: string;
  }>;
  durationMs: number;
}
```

---

## 3. 核心算法与确定性门禁

### 3.1 前置环境与数据铺底（Pre-Seed + 主链路冒烟）

在任意 Fan-Out 分片启动前，先串行执行 1 次轻量 `preSeed`（硬超时默认 `180s`）：

1. **运行身份前置验真**：校验目标预览环境 `X-Runtime-Identity` 命中本次目标 `commitSha`（未命中直接熔断，避免跑出一堆旧代码结果）；
2. **幂等基础造数**：执行项目声明的幂等造数脚本/接口（产出写入 `<task-root>/work/seed-manifest.json` 供后续分片只读消费）；
3. **主链路 1 分钟冒烟**：验证核心入口可渲染、核心读/写 API 状态正常；
4. **快速失败熔断**：`preSeed` 任一步失败，立即终止全量扇出并产出明确的 `environment_blocked` 验证报告，绝不让 50 条用例继续空跑；
5. **用例级数据去中心化**：`preSeed` 只负责全局公共基础数据；单用例特有的边界 Mock 状态由各分片自行按需构造或局部拦截，避免形成单一写瓶颈。

### 3.2 Fan-Out / Fan-In 并发调度与判定真值表

- **并发调度规则**：
  - `L0_unit` 与 `L1_headless_anon`（管道启动 Chromium，**禁止**指定固定 `--remote-debugging-port`）各自并发执行，互不占槽；
  - `L2_trusted_slot` 按 `accountGroup` 分片，每个分片复用 `templates/e2e/playwright-slot-lock-and-routing.mjs` 的 `acquireBrowserSlotLock()` 与 `withGlobalLoginThrottle()`，严格遵守**单槽单写者**与**冷却跳过**；
  - 所有分片落盘路径按 `evidence/shards/<shardId>/` 隔离，杜绝并发写覆盖同名截图/录屏。
- **Fan-In 汇总判定真值表**（对合并后的全部 `cases` 求值）：

| 条件 | 汇总结论 | 允许局部复跑？ |
|---|---|---|
| 任一分片 `runtimeIdentityVerified === false` | `fail`（`runtime_identity_mismatch`） | 否，须检查部署环境 |
| `CasePlan` 存在遗漏未执行的 `caseId`（且不在 `carried_forward`） | `fail`（`incomplete_case_coverage`） | 仅补跑缺失分片后重新 Fan-In |
| 任一用例 `status === 'fail'`（且不在有效未过期的 `known-red-baseline` 中） | `fail` | 修复后按 L2 增量复验规则重跑受影响分片 |
| 存在未获豁免的 `status === 'blocked'` | `blocked`（阻断交付） | 排除环境问题后复跑对应分片 |
| 全部用例 `pass` 或合法 `carried_forward` / `skipped`（需带原因） | `pass` → 计算合并后全部证据 SHA-256 交付 L2 | — |

### 3.3 Playwright 敏感请求头域名隔离锚点（防 CORS 403 与鉴权泄漏）

扩展 `templates/e2e/playwright-slot-lock-and-routing.mjs` 的路由注入，将请求头拆为低敏 `headers` 与按域名受控的 `hostHeaders`：

```js
/**
 * 构建域名匹配器（在启动浏览器前同步 Fail-Fast 校验，防止冲突配置）。
 * @param {{ hosts?: string[], excludeHosts?: string[] }} cfg
 */
export function createScopedHostMatcher({ hosts = [], excludeHosts = [] } = {}) {
  const excluded = new Set(excludeHosts.map(h => h.trim().toLowerCase()).filter(Boolean));
  const normalizedHosts = hosts.map(h => h.trim().toLowerCase()).filter(Boolean);

  if (normalizedHosts.length === 0) {
    throw new Error('host_headers_require_explicit_hosts_allowlist');
  }
  const conflicts = normalizedHosts.filter(h => excluded.has(h));
  if (conflicts.length > 0) {
    throw new Error(`hosts_conflict_with_exclude_hosts:${conflicts.join(',')}`);
  }

  return hostname => {
    const h = String(hostname || '').trim().toLowerCase();
    if (!h || excluded.has(h)) return false;
    return normalizedHosts.some(rule => (rule.startsWith('.') ? h.endsWith(rule) : h === rule));
  };
}

/**
 * 仅向命中的业务域名请求注入 hostHeaders（如鉴权 Token），避免污染第三方跨域预检。
 */
export async function attachScopedHostHeaders(context, { hostHeaders, hosts, excludeHosts }) {
  if (!hostHeaders || Object.keys(hostHeaders).length === 0) return;
  const match = createScopedHostMatcher({ hosts, excludeHosts });
  await context.route(
    url => match(url.hostname),
    route => route.continue({ headers: { ...route.request().headers(), ...hostHeaders } }),
  );
}
```

---

## 4. 反模式清单（Must NOT Do）

- **禁止**为了并行验证而修改 L2 状态机为多节点 DAG（并行完全收敛在 `validation` 阶段内部，对外保持单一契约）；
- **禁止**让多个并发分片共享同一个持久化 Chrome 槽位或同一份截图输出目录；
- **禁止**把敏感鉴权头（如 `Authorization` / `Cookie` / 业务 JWT）放入全局 `context.extraHTTPHeaders`（必须走 `attachScopedHostHeaders` 白名单 + `excludeHosts` 排除列表）；
- **禁止**在 `L1_headless_anon` 中硬编码 `--remote-debugging-port=9222`（并发进程会立刻抢端口崩溃）；
- **禁止**跳过 `preSeed` 失败熔断继续执行其余 50 条用例。

---

## 5. 验收测试用例矩阵（未来实现必过）

| 用例 ID | Given（前置） | When（触发） | Then（期望断言） |
|---|---|---|---|
| `T3-1` | `hosts: ['app.example.com']`、`excludeHosts: ['app.example.com']` | 调用 `createScopedHostMatcher` | 同步抛出 `hosts_conflict_with_exclude_hosts:app.example.com`（Fail-Fast） |
| `T3-2` | `hosts: ['.example.com']`、`excludeHosts: ['control.example.com']` | 匹配 `api.example.com`、`control.example.com`、`cdn.other.org` | 仅 `api.example.com` 返回 `true`；后两者均返回 `false` |
| `T3-3` | `preSeed` 运行身份探针返回旧 commit SHA | 启动验证调度器 | 立即熔断返回 `runtime_identity_mismatch`，0 个业务分片被派发 |
| `T3-4` | 3 个分片并发（1 个 L1 无头 + 2 个 L2 持久化槽位） | 并发执行并 Fan-In | 2 个 L2 分片分别独占不同槽位锁；产物互不覆盖；合并报告含全部 `caseId` 与 SHA-256 |
| `T3-5` | Fan-In 时分片结果漏掉 `CasePlan` 中 1 条必测 `caseId` | 执行 Fan-In 判定 | 判定必须返回 `fail`（`incomplete_case_coverage`），不得放行 |
| `T3-6` | 旧版 `CasePlan` 完全不含 `execution` 字段 | 交给新验证调度器 | 自动回退默认单分片顺序执行，100% 向后兼容 `v1.1.0` |
