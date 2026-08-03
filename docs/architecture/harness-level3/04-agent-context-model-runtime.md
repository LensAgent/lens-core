# 04 Agent、Context 与 Model Runtime

本文中的 Session 是指 Agent Session。浏览器认证 Session 只在 02 分册中使用。

本册说明消息如何进入下一次 Step，以及 Agent、Context、Model 和 Scheduler 如何协作。Run 记录 Agent 的一次连续任务，Step 记录其中一次模型请求。先读组件和状态。再按 `BeginStep`、PendingMessage、Subagent、PromptBuilder、Compaction 和 Model Gateway 的顺序阅读。所有业务状态变更都必须通过 Store Command 完成。

#### 一个 Step 的执行顺序

```mermaid
flowchart LR
    MSG["PendingMessage"] --> BEGIN["BeginStep"]
    BEGIN --> STEP["Step snapshot"]
    STEP --> MODEL["Model Gateway"]
    MODEL --> COMMIT["CommitModelOutput"]
    COMMIT --> CALL["Call 或 Finalizer"]
```

消息先进入 PendingMessage。`BeginStep` 冻结本次消费的消息和执行快照。然后，`CommitModelOutput` 在同一事务中提交 Assistant、Call 和下一步所需的状态。

## 1. 组件

| 组件 | 责任 |
|---|---|
| `AgentService` | 处理 Agent、Run、消息、暂停、取消和 Retry 命令 |
| `Scheduler` | 查找可派发的 Run 和 Call，并管理进程内执行槽 |
| `StepCoordinator` | 调用 `BeginStep`、Model Gateway 和 `CommitModelOutput` |
| `SubagentService` | Create、Send、Broadcast、深度和未结束数量限制 |
| `ContextEditor` | 编辑、排除、恢复或重排未锁定的 ContextEntry |
| `PromptBuilder` | 生成 Effective Context、Prompt manifest 和摘要值 |
| `CompactionService` | 生成摘要候选并提交 `CommitCompaction` |
| `ModelGateway` | 按顺序选择 Provider、检查 Provider 可以接收的数据、失败后重试和统一输出格式 |

这些组件不得自行保存业务状态。每次状态变更都必须调用 Store Command。

## 2. Agent 与 Session

每个 Agent 只有一个 Session。Agent 不保存当前 Run。只有 Session 的 `current_run_id` 可以指定当前 Run。

Root Agent 的 `parent_agent_id` 为 null。Store 从 Parent 链计算 Child 的 depth。Store 必须检测 Parent 环和最大深度。

Agent 使用稳定的 `agent_resource_id`。`BeginStep` 在事务内解析该 Resource 当前生效的版本。既有 Agent 的 `capability_snapshot_id` 只能在 Compaction 成功或用户刷新可用 Capability 集合后变化。

## 3. Run 与 Step 状态

```ts
export type RunStatus =
  | 'READY'
  | 'RUNNING'
  | 'WAITING'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'
  | 'INTERRUPTED'

export type SchedulingState = 'ACTIVE' | 'PAUSED'

export type StepStatus =
  | 'MODEL_RUNNING'
  | 'WAITING_CALLS'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'
  | 'INTERRUPTED'
```

Run 主状态与 `SchedulingState` 相互独立。`PAUSED` 不修改主状态。暂停只阻止下一次外部派发。

一个 Run 同时最多有一个当前 Step。一个 Step 同时最多有一个 Model Request。一个 Step 可以有多个并行 Call。

## 4. Scheduler

Scheduler 不持久保存待执行队列。它从 SQLite 查询以下记录：

- `READY + ACTIVE` Run。
- `WAITING` Run 中可执行的 `READY` Call。
- 到期的 `WAITING_USER` Call。

Store 提交后通过 Event Bus 发送对象 ID。Scheduler 收到事件后重新查询对象。事件只用于降低延迟，不得包含调度决定。

Scheduler 会定期重新查询 SQLite。收到事件或存在可执行记录时，查询间隔为 1 秒。连续空闲后，间隔逐步增加到 10 秒。即使内存事件丢失，该查询也能让任务继续执行。查询不得更新心跳，也不得写数据库。

调度顺序：

1. 先处理到期 Approval。
2. 再按 Agent 轮转处理 `READY` Run。
3. 再按 Step 和 `call_ordinal` 处理可执行 Call。
4. 同一 Agent 每轮最多取得一个新外部派发机会。
5. 达到 Runtime 配置或 Provider 并发上限时，不修改数据库状态。

调度公平性只影响性能，不得影响状态机。重启后，轮转顺序可以改变。

## 5. BeginStep

`StepCoordinator` 执行以下流程：

1. 查询候选 Run 和预期版本号。
2. 调用 PromptBuilder 预估预算和资源需求。
3. 对 Subagent Run 预留一个并发槽。
4. 调用 `BeginStep`。
5. Store 在事务内记录当前最大的 PendingMessage 序号。
6. Store 按 `pending_seq` 追加 ContextEntry。
7. Store 删除已消费 PendingMessage。
8. Store 解析 Agent 版本、Context 配置和 Model 路由。
9. Store 创建 Step 快照。
10. Store 提交 `Step=MODEL_RUNNING` 和 `Run=RUNNING`。
11. PromptBuilder 根据已提交 Step 构建最终 Prompt。
12. Model Gateway 发起请求。

步骤 2 只用于拒绝明显超限的请求。PromptBuilder 必须根据步骤 10 提交后的 Step 快照构建最终 Prompt。

如果 `BeginStep` CAS 失败，Coordinator 必须释放预留槽并重新查询。Coordinator 不得在内存中修补状态。

## 6. PendingMessage

同一 Agent Session 的全部输入使用一个 `pending_seq`：

- 用户消息。
- `subagent_send_input`。
- 每个 broadcast 接收项。
- Run 尚未结束时到达的新消息。

Store 使用 `MAX(pending_seq) + 1` 分配序号。单写事务保证序号不重复。消费者只能删除本次记录的最大序号以内的 PendingMessage。

Enqueue 与模型输出竞争时，SQLite 提交顺序决定结果：

- 如果 Enqueue 先提交，`CommitModelOutput` 必须看到 PendingMessage。
- 如果模型输出先完成终态 Run，后到 Enqueue 必须创建新 `READY` Run。
- 任何顺序都不得丢失或重复消费消息。

显式 Include 不使用 PendingMessage，只追加 ContextEntry。

## 7. Subagent

### 7.1 默认限制

```ts
export interface SubagentLimits {
  readonly maxDepth: 2
  readonly maxConcurrentRuns: 5
  readonly maxLiveGlobal: 10
  readonly maxLivePerTree: 5
}
```

Store 根据 Agent、Session 和 current Run 关系计算尚未结束的 Subagent 数量。系统不保存计数列。

Subagent Run 从首次 Model 或 Capability 实际派发开始占用一个并发槽。它的全部请求结束后，系统释放该槽。并行 sibling Call 共用该槽。

`READY`、等待 Review、等待用户和没有执行中请求的 `PAUSED` Run 不占槽，但计入未结束数量上限。

### 7.2 Create 快照

LLM Create 固定使用调用 Agent 当前 Step 的 `step_config_snapshot_id` 和 `capability_snapshot_id`。请求中的 `parent_agent_id` 必须拒绝。

Direct Create 在 `CreateSubagent` 事务开始时读取目标 Parent Agent 的版本和快照。并发刷新可用 Capability 集合时，刷新和 Create 必须通过版本号 CAS 确定提交顺序。Create 成功后，后提交的刷新不得影响 Child。

Child Agent 的最大执行范围由以下三项共同决定：

1. Parent 执行快照。
2. Create Call Policy 版本。
3. Child role 和 `subagent_profile` 版本。

该交集覆盖 Capability、Access、Policy、Runtime、Model、Context、Compaction、Postprocess 和凭据引用。如果交集为空，系统必须拒绝创建。

### 7.3 完整 Context 继承

`inherit_full_context=true` 时，Store 在一个事务快照中读取：

- Parent 已提交 ContextEntry。
- Parent Session 本地 Compaction 关系。
- Parent 已提交 PendingMessage，按 `pending_seq` 排序。

Child 创建新的 ContextEntry 和 Session 关系。它复用 Message、Call、PreparedResult、Compaction 和 Content。系统把 PendingMessage 追加为 Child ContextEntry，但不得从 Parent 删除该消息。

复制必须保留来源、`ingress_trust`、`effective_trust`、生成者和内容来源记录。复制不得把 Agent 或 broadcast 消息改成 user 消息。

`inherit_full_context=false` 时，只写 Child role/system Context 和可选 `input`。

### 7.4 通信

LLM send 只允许 Policy 许可的同一 Agent tree。Direct send 可以指定任意 Agent。

LLM broadcast 冻结发送者的活跃 sibling。Root Agent 没有 sibling，因此该调用失败。Direct broadcast 冻结指定 Parent 的活跃 Child。

一次 broadcast 只能创建一个 Message 和一个 Content。系统为每个接收 Session 创建独立的 PendingMessage，并分配各自的 `pending_seq`。

Child 进入终态时不得生成 Parent Result。Child 必须通过 `subagent_send_input` 汇报。

## 8. Context

ContextEntry 分为消息、调用、memory 和 compaction。系统必须连续保存同一个 Step 生成的 Assistant、Call Request 和 Call Result。

Request 与 Result 都按 `call_ordinal` 排序。完成时间不得改变顺序。用户可以修改未锁定条目，但 Provider 校验器可以拒绝不支持的顺序。

只有 `source=user` Context 编辑可以改变 role、trust 或 system 属性。普通模型文本、Result、Include 和 Compaction 都不得提升信任。

## 9. PromptBuilder

PromptBuilder 输入以下不可变引用：

```ts
export interface PromptBuildInput {
  readonly sessionId: SessionId
  readonly stepId: StepId
  readonly contextRevision: number
  readonly stepConfigSnapshotId: ConfigSnapshotId
  readonly capabilitySnapshotId: ConfigSnapshotId
}
```

输出为 `PromptManifest`：

```ts
export interface PromptManifest {
  readonly orderedEntries: readonly PromptEntryRef[]
  readonly capabilityDefinitions: readonly CapabilityPromptRef[]
  readonly trustSummary: TrustSummary
  readonly tokenEstimate: number
  readonly digest: string
}
```

Prompt manifest 必须先保存到 Content Store。Step 只保存 `prompt_manifest_content_id`、ordinal 范围和摘要值。Provider Adapter 可以临时渲染正文，但不得再保存一份可供后续执行使用的 Prompt。

## 10. Compaction

CompactionService 必须先在事务外生成摘要候选。候选包含以下前置条件：

- Session Context 版本。
- 截止顺序号。
- 来源范围摘要。
- Compaction 配置版本。
- 当前 Capability 快照。

`CommitCompaction` 使用 Session 和 Agent 版本号 CAS。事务成功时，它创建 Compaction、ContextEntry 和 Session 本地关系，并更新 `last_compaction_id`。

Root Agent 的可用 Capability 集合可以刷新为当前生效的集合。Child 只能在委派给它的最大执行范围内刷新。如果 CAS 失败，系统不得留下摘要条目。

用户不得编辑最后一次有效 Compaction 的 cutoff 范围。如需修改该范围，用户必须从 cutoff 前创建新的 Root Agent 和 Session。

## 11. Model Gateway

Model Gateway 只能使用 Step 快照中的有序 `model_route`。每一项定义 Provider、Model、该 Provider 可以接收的数据、凭据引用、超时和重试上限。

每次尝试 Provider 前必须检查：

1. Prompt 数据分类是否允许发送。
2. Provider 获准接收的数据是否符合路由要求。
3. 凭据允许的目标是否匹配 Provider 和 Model。
4. 当前 Step 和 Run 是否仍允许完成。

未获准 Provider 不得收到任何 Prompt 字节。

Streaming token、用量估计和临时错误只能保存在内存中。Model Gateway 只在最终成功或所有路由项都失败后返回一个统一格式的结果。

```ts
export type NormalizedModelOutput =
  | {
      readonly kind: 'success'
      readonly assistant: ContentRef
      readonly calls: readonly NormalizedCallRequest[]
      readonly providerReceipt: ProviderReceipt
    }
  | {
      readonly kind: 'terminal_error'
      readonly safeError: SafeModelError
    }
```

如果 Provider 输出无法转换为统一格式，Model Gateway 返回 `terminal_error`。StepCoordinator 随后调用 `FailStepAndRun`。它不得提交部分 Assistant 或部分 Call。

## 12. CommitModelOutput

成功输出先完成以下事务外工作：

1. 保存 Assistant Content。
2. 保存每个 Call 的原始参数 Content。
3. 解析 Step 可用的 Capability 版本。
4. 构造每个 Call 的初始执行前检查输入。
5. 为非法 Call 构造安全 Result 和 PreparedResult Content。

随后，系统调用一次 `CommitModelOutput`。该事务一次提交 Assistant、全部 Request、全部 Call、顺序号和 Postprocess 版本。

如果有 Call，事务先设置 `Step=WAITING_CALLS + Run=WAITING`。非法或直接拒绝的 Call 在同一事务中进入终态。事务最后调用一次 Finalizer。

如果没有 Call，事务根据 PendingMessage 把 Run 设置为 `READY` 或 `COMPLETED`。

## 13. Model 取消

Model 请求使用 `AbortSignal`。Cancel 事务必须先提交。随后，Coordinator 触发 AbortSignal。

迟到的 Model 输出必须再次匹配 `Run=RUNNING`、current Step、`Step=MODEL_RUNNING` 和版本号。如果匹配失败，系统只能释放内存资源，不得写入 Assistant、Call 或 Context。
