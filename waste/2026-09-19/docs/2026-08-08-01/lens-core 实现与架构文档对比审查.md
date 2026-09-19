# lens-core 实现与架构文档对比审查

> **历史审查快照，不是当前规范。** 快照日期：2026-08-08。适用基线：本文记录的 33 个生产 TypeScript、17 个测试文件和当时 Architecture 工作树；未记录可复核 commit。文中的冲突、文件数量和行号不得视为当前状态。当前结论必须重新对照实际代码与 Level 1/2/3。分类规则见 [文档生命周期](../DOCUMENT-LIFECYCLE.md)。

> 审查基线：`docs/lens-core 代码架构与运行流分析报告.md`（378 行）为待审对象；规范基准为 `CONTEXT.md`、Level 1/2/3 主文档与 8 个 Level 3 分册；源码为 33 个非测试 TypeScript 源文件 + `migrations/001-core.sql`（`git ls-files '*.ts'` 口径 50 个，其中 33 源 + 17 测试）。
> 引用约定：`路径:行号` 均为当前工作树实测；未标注「推测」的结论为直接读码确认（已确认）。
> 审查方式：只读，未修改任何源码；`docs/` 仅作为报告与文档存放处，不作为规范来源。

## 摘要

实现与架构文档在**行为/合同层面高度一致**，报告的核心结论全部成立；但不能简单判定"无异"——存在 3 处文档-实现差异（均非行为冲突）和报告自身的约 8 处行号漂移。

差异清单：

1. **Level 3 §3 代码组织过时**：文档列出的 `apps/server/src/bootstrap/`、`modules/{task,result,observability}/`、`apps/worker-runner/` 在仓库中不存在，职责已被 `store/execution/events` 吸收。
2. **插件扩展面声明大于实现**：Level 3 主文档称插件可注册 Route/UI 扩展，实际 SDK 只提供 Capability 注册、migration、AccessPort 替换。
3. **部分配置为 schema 占位**：`capabilityInput`、`providerPromptCache`、`effectAnalyzerId`、`resultNormalizerId` 全库无读取点，文档热加载列表却包含其中部分项。

---

## 1. 已确认与文档一致（核心机制 + 引用）

### 1.1 启动 / 关闭顺序

- 入口统一走 `launch()`（`apps/lens/src/launch.ts:30`）；Node 入口注册 `SIGINT/SIGTERM`（`apps/lens/src/entry/node.ts:9-13`），Bun 入口无信号处理（`apps/lens/src/entry/bun.ts:3-4`）。
- 顺序为 **listen → recoverRuntime → kick → full readiness**（`launch.ts:73, 81, 127-133`）；build 失败只开 health-only 服务（`launch.ts:42-58, 69-70`、`server.ts:698-726`）。
- 关闭顺序为 watcher/订阅停止 → `server.close` + `events.stop` → 两个 runtime 并行 shutdown → `finalizeShutdown`（保留 unconfirmed）→ `store.close`（`launch.ts:139-163`）。

### 1.2 HTTP / Access / SSE

- 单一 `onRequest` 做 health-only 门控 + Access 白名单 + `TrustedIngress` 构造（`server.ts:113-146`）；错误信封三路分类（`server.ts:728-744, 871-879`）；keyset 分页含 route/filter_digest/collection_revision/checksum 校验（`server.ts:775-869`）。
- SSE：`subscription.ready` 为每订阅 sequence 1（`event-bus.ts:87-117`）；心跳（`event-bus.ts:58-70`）；缓冲超限发 `snapshot_required` 并关闭订阅（`event-bus.ts:134-175`）；wire id 为 `<instance_epoch>:<subscription_id>:<sequence>`（`server.ts:898-925`）。与 Level 2 I11、02 分册握手协议一致。

### 1.3 Store 串行化与"SQLite 已提交状态是事实来源"

- `#write` 在 `#writeMutex` 内同步事务，先递增 collection/state revision，**提交成功后才 publish `entity.changed`**（`store.ts:5211-5242`）——对应 I11 不变量。
- `snapshot` 只含未归档 Task 与当前运行对象，超限抛 `SNAPSHOT_TOO_LARGE`（`store.ts:3888-3954`）。

### 1.4 Agent 运行流主链

- 每 Agent 一个 `Mutex` + `queueMicrotask` 串行循环（`agent/runtime.ts:111-120, 521-533`）；`for(;;)` 消费 READY Run。
- 每次 Provider 请求独立 ModelAttempt；`provider_retry|fallback` 复制源 Attempt 的固定 Manifest/输入摘要（`store.ts:705-724, 742-760`）；`capability_search` 必须在 Manifest（`store.ts:735-737`）；`budget_verified:false`（`store.ts:786`）、`provider_cache_json={status:'unsupported'}`（`store.ts:789`）。
- Tool ordinal 账本连续校验（`store.ts:901-903`）；完整 block 才建 Call，不完整 block 只写账本（`store.ts:1029-1061`）；Call 先持久化再 `kick`（`agent/runtime.ts:597, 789`）。
- 重试条件：无内容输出、无 Call、`#acceptsRetry`（`agent/runtime.ts:704-749`）；Reactive Compaction 每 Step 至多一次（`store.ts:2837, 3400-3402`）。

### 1.5 Call 执行 / 顺序 Yield

- 准入临界区：lease + instance/perAdapter/perStep 三上限 + Claim 冲突 + `startCall` CAS 同 Mutex（`direct-call-runtime.ts:115-152`）；`QUEUED→EXECUTING` 后脱离锁执行（`direct-call-runtime.ts:159-227`）。
- 分区按生成顺序，后置分区必须等前置完成（`store.ts:905-952, 2064-2080`）；Result 按 `call_ordinal` 统一 Yield（`store.ts:1358-1411`）。
- 失败路径：`failModelStream` 保存部分文本、取消同 Attempt 的 Auto Review、追加 Side-Effect Ledger、Run/Step→FAILED 并补建 READY Run（`store.ts:1281-1356, 4827-4913`）。

### 1.6 Compaction / Auto Review / Policy

- Automatic Compaction 90% 可靠 usage 阈值（`store.ts:2813-2815`）；失败终结 READY Run 为 `COMPACTION_FAILED`（`store.ts:3198-3232`），只有显式 `retryRun` 可恢复且要求存在 pending work（`store.ts:1534-1585`）。
- `auto_approve` → `WAITING_REVIEW` + 同事务创建 `auto_review` Attempt（`store.ts:955-1013`）；仅 approve 进 `QUEUED`，失败/拒绝降级 `WAITING_USER`（`store.ts:1217-1251, 1252-1279`）；Policy 决策逻辑（`policy/policy.ts:10-17`）。
- ContextOverride 在四层投影之前应用（`context/builder.ts:183-203` → `projection.ts:143-212`）；tokenizer 不可用时各层跳过、`budget_verified:false`（`projection.ts:151-167`）。

### 1.7 恢复 / 关闭状态机

- `recoverRuntime`：EXECUTING Call→interrupted+`outcome_unknown`、Attempt→INTERRUPTED、Automatic Compaction Run→`COMPACTION_FAILED`、有 PendingMessage 的 Session 补建 READY Run，且不自动重试（`store.ts:3956-4072, 4990-4997`）。
- `finalizeShutdown`：unconfirmed 对象保留，其余置 CANCELLED（`store.ts:4074-4315`）——与 Level 2 关闭合同一致。

### 1.8 DDL / 合同 / 依赖

- 表与索引行号全部核实：runs 84、steps 101、model_attempts 139、attempt_capability_schemas 211、calls 234、results 321、artifacts 330、context_turn_groups 348、context_items 358、7 个 partial unique 索引 465-474（含 `idx_one_live_run_per_session` 469、`idx_one_live_attempt_per_step` 471）。
- `TrustedIngress`/`ChangedEntityRef`/`Page`（`contracts/domain.ts:26-34, 50-57, 59-82, 94-98`）；`LensError`（`contracts/errors.ts:92-110`）。
- 无静态导入环：`direct-call-runtime.ts` 不 import agent（实测 import 列表只有 contracts/shared/registry/scheduler/store/artifact），静态环结论成立；运行期组合环存在且仅经 `launch.ts:87` 回调互驱。

---

## 2. 文档-实现差异（如实列出）

| # | 差异 | 文档位置 | 实现事实（已确认） | 影响 |
|---|---|---|---|---|
| D1 | Level 3 §3 目录组织与实际不符 | `harness-level3-architecture.md:64-101`（`bootstrap/`、`modules/{task,result,observability}/`、`worker-runner/`） | 实际为 `apps/server/src/http/server.ts` + `modules/{access,agent,capability,config,context,events,execution,maintenance,model,plugins,policy,scheduler,store}/` + `shared/`；worker 在 `modules/execution/worker.ts`；task/result/observability 职责被 store/execution/events 吸收 | 文档目录树不可直接用于代码导航；**行为合同无冲突**（01 分册 §2 的 Port 职责均能找到对应实现） |
| D2 | 插件扩展面声明大于实现 | `harness-level3-architecture.md:60`（"插件也可以注册 Route、migration、UI 扩展和 Capability"） | SDK 仅 `LensPluginManifest{id,version,engines,entry,capabilities,migrations}` + `registerCapability` + `replaceAccessPort`（`plugin-sdk/src/index.ts:10-56`、`ports.ts:5-35`）；无 Route/Hook/UI 端口 | 插件能做的只有能力、migration、AccessPort 替换；文档需缩小声明或标注为 v1 范围外 |
| D3 | 部分配置为占位 | `01-stack-and-module-map.md:142-143`（热加载含 Provider Prompt Cache 提示、Capability 搜索结果预算） | `capabilityInput`（`config/schema.ts:107`）、`providerPromptCache`（`config/schema.ts:116`）、`effectAnalyzerId`/`resultNormalizerId`（`contracts/capability.ts:21,23`）全库仅声明、无读取 | 这些配置当前接受但不生效；报告 §4.5 已正确标注为占位/推测 |

其余合同项（Run/Step/ModelAttempt/Call 状态机、`auto_approve`、ordinal 账本、Recovery 不重试、SSE 握手、`COMPACTION_FAILED` 显式 retry、每 Call 单一 Result、插件不隔离等）与代码全部一致。

---

## 3. 报告自身的引用精度（约 8 处行号漂移）

报告结论内容未发现实质性错误，但 §5 自查"全部行号逐一核对"的声明偏乐观——以下引用行号存在但指向的内容与语义差 2~30 行（均已回查确认）：

| 报告引用 | 实际位置（已确认） | 说明 |
|---|---|---|
| `launch.ts:78-80`（§2.4/§3.3 组合环） | `launch.ts:87` | `setAgentReadyHandler` 在 87 行 |
| `agent/runtime.ts:591`（同上） | `agent/runtime.ts:597` | 591 是 `callIds.push`，597 才是 `execution.kick` |
| `store.ts:1023-1075`（§2.2 Auto Review 同事务创建） | `store.ts:984-1013` | 实际创建块 |
| `store.ts:765-769`（§4.5 `budget_verified:false`） | `store.ts:786` | 765-769 是 INSERT 语句头 |
| `store.ts:771`（§4.5 `provider_cache unsupported`） | `store.ts:789` | 771 只是列名 |
| `config/runtime.ts:143-147`（§4.4 TLS 缺证书失败） | `config/runtime.ts:251-252` + `launch.ts:255-256` | 143-147 是 JSONC 解析错误路径 |
| `package.json:10-17`（§3.2 依赖区） | `package.json:19-30` | 10-17 是 scripts 区 |
| `registry.ts:90-98`（§4.5 `defaultAssignment` 被消费） | `registry.ts:72` | 过滤在 72 行 |

另有 2 处边界性措辞（不构成错误）：`domain.ts:50-60`/`62-82` 实际接口止于 57/82 行；`model-gateway.ts:30-67` 的归一化函数实际从 22 行开始。

---

## 4. 结论

- **行为一致性：通过。** 报告描述的主链（入口 → 装配 → Fastify 路由 → Store 串行事务 → Agent 互斥循环 → AI SDK 流 → Tool 解析 → DirectCall 准入 → 按 ordinal Yield）、状态机、恢复/关闭、SSE 握手、Compaction 与 Policy/Call 边界，均与 Level 2/3 文档和源码一致；报告中标注"已确认"的结论均可复核。
- **不能宣称"完全无异"**：§2 的 D1（目录组织）、D2（插件扩展面）、D3（占位配置）是真实差异；报告对这些差异大多已有覆盖（如 §4.5 占位、§3.3 风险），但目录树一节未显式标注与 Level 3 §3 的组织差异。
- **建议的后续动作（供决策，非本次执行）**：更新 `harness-level3-architecture.md` §3 目录树；将插件 Route/UI 扩展声明标注为规划项；修正报告中上述 8 处行号；`capabilityInput`/`providerPromptCache` 要么实现要么从 schema/文档移除，避免"配置存在但不生效"的歧义。

本次为只读审查，未修改任何源码；行号以当前工作树为准，报告中「推测」项（未消费字段的意图）保持推测。
