<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# 04 Agent、Context 与 Model Runtime

本册定义 Task、Agent、PendingMessage、Run、Step、ModelAttempt、Context、Fork、Compaction 和模型流。

## 1. Task 与 Agent

Task 是 Agent 树的容器。一个 Task 可以有多个 Root Agent。

Root Agent 和 Subagent 使用同一个 `AgentRuntime`。实现不得根据 `is_subagent` 选择另一套状态机。

三个 HTTP Subagent Route 必须调用本分册定义的同一 Runtime 和 Store 路径。HTTP 与模型 Tool 使用相同的 fork、Assignment、Context 复制、消息复制、广播拓扑和 `READY` Run 语义。HTTP 的持久化 replay 只阻止重复 mutation。它不得改变拓扑或复制规则。

```ts
export interface AgentRecord {
  readonly agentId: string
  readonly taskId: string
  readonly parentAgentId: string | null
  readonly isSubagent: boolean
  readonly name: string
  readonly modelReference: ModelReference
  readonly modelReasoningEffort: string
  readonly policyPreset: string
  readonly revision: number
}
```

`isSubagent` 来自数据库生成列。`subagentList` 来自 `task_id + parent_agent_id` 查询。

创建 Parent 关系时，Store 必须验证：

- Parent 存在。
- Parent 与 Child 属于同一 Task。
- 新关系不形成环。

## 2. AgentSession

每个 Agent 只有一个 AgentSession。Session 保存：

- PendingMessage 顺序号。
- ContextItem 顺序号。
- Context revision。

Session 不保存可变 `current_run_id`。Runtime 通过唯一索引查询该 Session 的非终态 Run。

普通 Context Fork 创建新 Agent 和新 AgentSession。它不在同一个 Agent 下创建第二个 Session。

源 Agent 是 Root 时，Fork Agent 也是 Root。源 Agent 是 Subagent 时，Fork Agent 使用相同 Parent。

## 3. PendingMessage

用户消息、`subagent_message` 和 `subagent_broadcast` 都写入目标 Session 的 PendingMessage。

Store 在一个事务中：

1. 递增目标 Session 的 `pending_seq_high_water`。
2. 创建属于目标 Agent 的 Message。
3. 创建 PendingMessage。
4. 创建或复用非终态 Run。

`BeginStep` 按 `pending_seq` 消费事务开始时已经存在的全部 PendingMessage。新到达的消息保留到下一 Step。

已经发送给模型的输入不得因为新消息而变化。

## 4. Run

每个 AgentSession 最多有一个非终态 Run。

```text
READY -> RUNNING -> WAITING -> READY
  |         |          |        |
  +---------+----------+------> COMPLETED
  +---------+----------+------> FAILED
  +---------+----------+------> CANCELLED
  +---------+----------+------> INTERRUPTED
```

- `READY` 表示存在 PendingMessage、`initial_step_pending=true`、`tool_continuation_pending=true` 或这些条件的组合，可以开始 Step。
- `RUNNING` 表示 Step 正在准备或接收模型流。
- `WAITING` 表示模型流已关闭，Step 正在等待 Review、用户决定、Call 执行或 Yield。

Call 从 `QUEUED` 进入 `EXECUTING` 时，Run 保持 `WAITING`。Yield 完成后，Store 设置 `tool_continuation_pending=true`，并把 Run 设为 `READY`。Tool Result 必须通过下一 Step 的模型请求发送。该 Step 不依赖新 PendingMessage。

模型流在没有 Call 时直接完成 Step。有 PendingMessage 时，Run 可以从 `RUNNING` 进入 `READY`。

Run 终态后，新用户 Message 创建新 Run。普通失败或 `INTERRUPTED` Run 没有无 Message retry 入口。只有 Automatic Compaction 的 `COMPACTION_FAILED` 可以使用显式 retry Route 创建新 Run，并复用原目标和 Step pending 标记。

## 5. BeginStep

Agent Runtime 准备下一 Step 时，先取得该 Agent 的 Context preparation lock。它持有该锁，直到 Prompt 完成物化。所有直接修改 ContextItem 的操作和其他 Step preparation 必须等待该锁。入队 PendingMessage 不需要该锁。

Runtime 在锁内按以下顺序工作：

1. 固定 Context、Profile、Strategy、Prompt Cache、Routing/Fallback 和 Compaction 配置快照。
2. 根据上一 Step 的可靠 usage 判断是否需要 Automatic Compaction。
3. 按第 12 节完成可选 Compaction。
4. 调用 `BeginStep`。
5. 为新 Agent Step 固定 Context Source View、Pending 输入、Capability Catalog、Attempt Schema Manifest 和 Routing/Fallback Plan，形成 input-only Frozen Sampling Round。
6. 选择目标 Model Reference/Profile，执行 target-specific Projection、Budget 和 Context Strategy，封存 Processed Context，再编译 Agent IR，并按 Manifest canonical order 执行 Tool Materialization。
7. Model Compiler 冻结 Provider Request。Cache Planner 生成 Prefix Manifest、Provider-visible fingerprint、stability/barrier/divergence 与 breakpoint 计划。Runtime 封存 Prepared Model Attempt，再调用 `PrepareModelAttempt` 保存 preparation metadata 和 Schema 快照。
8. 对本次成功使用的 Projection Decision candidates 尝试 `CacheProjectionDecisions`；失败只记录诊断。
9. 释放 Context preparation lock。
10. 以 CAS 启动 ModelAttempt，再为本次派发构造 Transport Envelope 并调用 Provider。

`BeginStep` 使用短事务：

1. 验证 Run 为 `READY`。
2. 读取当前 Context revision。
3. 按 FIFO 读取 PendingMessage。
4. 把对应 Message 追加为 ContextItem。
5. 删除已消费 PendingMessage。
6. 把已消费 Message ID 按顺序追加到 Run 的 `goal_message_ids_json`，并把结果保存为 Step 的同名快照。
7. 清除 Run 的 `initial_step_pending` 和 `tool_continuation_pending`。
8. 创建 `MODEL_STREAMING` Step。
9. 把 Run 设为 `RUNNING`。
10. 保存 Context ordinal 高水位。

锁不覆盖模型请求。Prompt 构造或 `PrepareModelAttempt` 失败时，Runtime 调用 `FailStepPreparation` 以 CAS 结束 Step 和 Run，不派发 Provider。已经消费并追加到 Context 的 PendingMessage 保持已提交；没有创建 Call 时不生成空 Side-Effect Ledger。Automatic Compaction 在 `BeginStep` 前失败时，Store 把当前 `READY` Run 设为 `FAILED`，保留尚未消费的 PendingMessage、Run 目标 Message 和两个 Step pending 标记，并返回 `COMPACTION_FAILED`。用户修改 `roles.compactor` 或 Provider 配置后创建新 Run 重试。

Step 保存逻辑轮次开始时的 `context_revision_at_start` 和 `context_high_water`。每个 ModelAttempt 把自身 `request_fingerprint` 保存为 `input_digest`，并只保存 source kind/digest、目标 Model Reference、Agent IR digest、Profile ID/version/digest、Projection/Budget/Strategy/Manifest/Tool order digest、Provider Request/Prefix/Cache metadata 和 preparation digest。Compaction 使用 `status=unsupported` 的 Cache Plan，但仍保存自身 preparation metadata。系统不保存完整 Prompt、Agent IR、Profile、Frozen Sampling Round、Frozen Compaction Operation Source、Processed Context、Provider Request 或 Prepared Model Attempt，也不建立 Round 或 operation-source 状态机。Auto Review 属于 Policy，不进入本册的 ModelAttempt 流程。

## 6. Agent Capability 分配、发现与加载

创建 Agent 时，Capability Registry 计算 Assigned Capabilities。输入包括：

- 核心默认 Capability。
- 用户配置。
- Parent Assigned Capabilities。该项只用于 Subagent。

Subagent 默认复制 Parent 的 Assigned 和 Loaded 集合。创建 Subagent 不得增加 Parent Assignment 之外的核心 Capability。

系统把最终 Definition 写入 `agent_assigned_capabilities`，为 eager Definition 写入 `agent_loaded_capabilities`，并从 Assignment 构造稳定 Capability Catalog。`capability_search` 是不可卸载的核心 eager Definition。搜索只返回 Catalog 中的匹配项；加载请求必须再次验证目标仍位于 Assignment。

`kind=agent` 的 `PrepareModelAttempt(reason=initial|reactive_compaction)` 从同一事务中验证的 Assigned/Loaded 集合快照生成 Attempt Schema Manifest，并按 `kind + capability_id + definition_version` 固定 canonical tool order。Store 按该顺序复制包含全部 model surface 的 Definition 到 `attempt_capability_schemas`。Tool Materialization 只保序，不得再次排序。Agent `provider_retry|fallback` 复制 Frozen Sampling Round 的固定 Manifest，不读取当前 Loaded 集合。Deferred Definition 从下一次 eligible `initial|reactive_compaction` Round 生效。创建后，Manifest 是独立历史快照；`kind=compaction` 不加载或保存 Manifest。

配置、核心 Registry 或环境变化后，既有 Agent 不自动刷新 Assignment 或 Loaded 集合。用户只能在 Agent 没有非终态 Run 时调用 `RefreshAgentCapabilities`。刷新后的下一次 `reason=initial` ModelAttempt 使用新集合。加载不等同于刷新，不得新增 Assignment 外 Definition。

## 7. Subagent Tool

### 7.1 `subagent_create`

```ts
export interface SubagentCreateInput {
  readonly name: string
  readonly forkContext: 'full' | 'compact' | 'none'
  readonly modelReference?: ModelReference
  readonly modelReasoningEffort?: string
  readonly initialPrompt?: string
  readonly initialMessage?: string
}
```

Task 和 Parent 从调用 Call 推导。模型和推理强度未提供时，Child 使用 Parent 当前值。

Child 取得 Parent 当前 Policy 预设、Assigned Capabilities 和 Loaded Capabilities 的副本。之后的配置热加载按普通 Agent 规则处理。

`initial_prompt` 作为初始 Context Message。`initial_message` 作为首个 PendingMessage。创建 Child 时必须创建 `READY` Run，并设置 `initial_step_pending=true`。缺失的可选项不创建空 Message。

`fork_context=none` 时，`initial_prompt` 和 `initial_message` 至少有一项必须是非空字符串。否则 `subagent_create` 返回 `SUBAGENT_INPUT_REQUIRED`，并且不创建 Agent 或 Run。

### 7.2 `fork_context=full`

Context Engine 构造 Parent 当前有效 Context。它复制从最近 Compaction 或第一项到最新项的范围。

- Message 和 Compaction 创建 Child Message。
- ContextItem 使用新的 ID 和 ordinal。
- TurnGroup 和 ContextOverride 映射为 Child 自己的副本。
- Result 和 Artifact 保留引用。
- Parent PendingMessage 不复制。

### 7.3 `fork_context=compact`

Context Engine 先构造 Parent 当前有效 Context，应用 ContextOverride，再按第 9 节前四层生成 Context Projection。它从末尾选择 Preserved Segment，并只把更旧的投影前缀交给 Compactor。选择边界不得拆开 TurnGroup。

```ts
export interface CompactForkCacheKey {
  readonly parentAgentId: string
  readonly contextRevision: number
  readonly contextHighWater: number
  readonly projectionInputDigest: string
  readonly contextOverrideDigest: string
  readonly compactionModelReference: ModelReference
  readonly tokenizerId: string
  readonly projectionConfigDigest: string
  readonly compactionConfigDigest: string
}
```

相同 Key 使用 single-flight 和进程内缓存。并发或连续创建的 Child 共享一次 Compactor 调用。

`projectionInputDigest` 使用应用 ContextOverride 后、投影前的规范 Provider-neutral 输入计算。`compactionModelReference` 保存完整 `provider/model`。ContextOverride、Model Reference、tokenizer 或任一摘要变化时，系统不得复用旧 Compaction 输出。

Compactor 返回后，Context Engine 必须重新读取 Parent Context revision 和 high-water。任一值变化时，结果失效。系统必须重新构建或返回冲突。

存在摘要时，每个 Child 创建自己的 Compaction Message。每个 Child 都复制 Preserved Segment。Message、已有 Compaction、TurnGroup 和 ContextOverride 复制并映射。Result 和 Artifact 保留引用。Projection Decision 不复制。缓存只复用 Compaction 输出字节，不共享 Child Message。

Compact Fork 不向 Parent 追加 Compaction ContextItem。Server 重启后允许重新压缩。

### 7.4 `fork_context=none`

Child 初始 Context 只包含：

- Child 系统配置。
- `initial_prompt`。

`initial_message` 只进入 PendingMessage。它在首个 `BeginStep` 中加入 Context。缺失的可选项不创建空 Message。

## 8. Agent 消息

### 8.1 `subagent_message`

```ts
export interface SubagentMessageInput {
  readonly targetAgentId: string
  readonly message: string
}
```

目标必须是同一 Task 中的 Subagent。Store 为目标创建新的 Message 和 PendingMessage。

### 8.2 `subagent_broadcast`

Root 调用时，目标是全部直接 Child。

Subagent 调用时，目标是 Parent 和全部兄弟 Agent。调用者不在目标中。

Store 先固定目标列表，再在一个事务中为每个目标创建：

- 新 `message_id`。
- Message 正文副本。
- 独立 `pending_seq`。
- PendingMessage。
- 目标没有非终态 Run 时，创建 `READY` Run。

一个目标失败时，整个 Broadcast 回滚。

## 9. Context Build

### 9.1 Context Source View 与 Frozen Sampling Round

Context Source View 是一次 preparation 的只读事实输入。它至少绑定 `session_id`、`context_revision`、`context_high_water`、有效 Compaction 边界、ContextOverride 摘要、固定 Pending 输入与高水位，以及 ContextItem、Message、Result 和 Artifact 的来源摘要。它不包含目标 Model Harness Profile。

Frozen Sampling Round 仅用于 `kind=agent`。它固定 Context Source View、Context revision/high water、Attempt Schema Manifest、Pending 输入、配置快照和 Routing/Fallback Plan。它是进程内 input-only 快照，不包含目标 Profile、Projection、Budget、Processed Context、Agent IR、Tool Materialization、Cache Plan 或 Frozen Provider Request。数据库不建立 Round 表、ID、状态机或当前指针。

Frozen Compaction Operation Source 仅用于 `kind=compaction`。它固定 operation purpose、Context revision/high-water、Context Source/Projection/Prefix digest、Preserved Segment selection、有效 `roles.compactor`、配置快照与 Routing/Fallback Plan。它是进程内 input-only 快照，不包含完整 Profile、Processed Context、Frozen Provider Request 或 Prepared Model Attempt；数据库不建立 operation source 表、ID、状态机或当前指针。

Context Builder 先从最大 ordinal 向前读取有效 Context：

1. 读取当前最大 ordinal。
2. 在全部项中向前查找最近的 `kind=compaction`。
3. 如果没有 Compaction，则使用 Session 第一项作为边界。
4. 在边界到最大 ordinal 的范围内过滤不可见项。
5. 反转结果。
6. 验证每个 TurnGroup 完整、连续并且没有被部分隐藏。
7. 解析 Message、Result 和 Artifact 引用。
8. 应用来源摘要匹配的 ContextOverride。
9. 从 Assistant Message 的 Provider-neutral part 和 Result 引用构造 Tool transcript。

Compaction ContextItem 必须进入有效 Context。它是压缩前历史的替代输入。

Result 和 Artifact 可以来自其他 Agent。Message 必须属于当前 Agent。

Context Builder 不接受被 Fork、隐藏或重排拆开的 TurnGroup。`OPEN` Group 不进入新的 ModelAttempt，并阻止以该 Group 为边界的编辑、Compaction 和 Fork。Store 合同应使这种情况只可能来自损坏或不兼容数据；核心 Builder 必须 fail-closed 返回 `CONTEXT_GROUP_INVALID`，不能自行丢弃缺少 Result 的 Tool part。

### 9.2 Target-specific Processed Context

Runtime 先为目标 Model Reference 选择 Model Harness Profile。随后 Runtime 根据目标 Context Policy、Provider 窗口、输出预留、安全余量和各段成本生成 target-specific Context Projection 与 Context Budget Plan：

1. Tool Result Budget 替换超过输入预算的 Result 正文。
2. `snip` 裁剪单个过长文本 part 的低价值范围。
3. `microcompact` 按 `call_id` 压缩较旧的完整 Tool turn。
4. Context Collapse 折叠符合配置的较旧完整片段。
5. 调用已启用的 Context Processing Strategy，输出完整 Provider-neutral Segment 和来源映射。
6. `TokenizerPort` 可用时计算最终输入 token，并检查输出预留和安全余量后的硬上限。当前架构默认返回 unavailable。

Tokenizer 可用时，Plan 使用 `proceed|project|compact|reject`。Tokenizer 不可用时，Plan 设置 `budgetVerified=false` 和 `tokenCount=null`。Builder 跳过依赖 token 阈值的投影决定，但可以应用显式结构规则。Runtime 可以发送未被确认超限的输入，并在 Provider 拒绝时进入 Reactive Compaction。

前四步生成 Context Projection。Strategy 读取完整 Projection 和 Budget Plan。每一层接收上一层的输出。`snip` 和 `microcompact` 可以在同一次构建中同时生效。四层计算本身是纯函数，不得修改或创建持久化业务对象；`PREPARED` Attempt 提交后，Runtime 可以通过独立 best-effort `CacheProjectionDecisions` 缓存成功使用的 Decision，Preview 不执行该写入。

四层只使用 `TokenizerPort`、结构规则和已读取的持久化数据。它们不得调用模型、网络、Worker 或其他外部服务。Tokenizer 可用时，相同输入、tokenizer 和配置必须产生相同投影。Tokenizer 不可用时，阶段必须跳过 token 阈值规则并记录诊断。

Context Builder 先从应用 Override 后的有效 Context 末尾按完整 TurnGroup 选择 32,000 token 近期片段。配置可以覆盖该值。边界不得拆分 TurnGroup。`microcompact` 和 Context Collapse 只处理该片段之前的内容。Tool Result Budget 和 `snip` 可以处理近期片段中的单个过大内容。

核心预算规则：

- Tool Result Budget 把每个超过 12,000 token 的 Result 投影到 12,000 token 软预算内。它在必需元数据之后从正文头尾保留等量摘录。
- `snip` 处理超过 16,000 token 的单个文本 part。投影使用 8,000 token 软预算。它在必需元数据之后从头尾各取一半摘录。奇数摘录预算把多一个 token 留在头部。
- `microcompact` 处理超过 8,000 token 的较旧完整 Tool turn。结构化投影使用 2,000 token 软预算。
- Context Collapse 把连续的较旧 Assistant 纯文本 part 组成最大片段。片段超过 12,000 token 时，结构化投影使用 2,000 token 软预算。`user`、`system`、Compaction、Tool turn、Result 和 Artifact 不符合折叠条件。

用户配置可以覆盖这些固定值。预算包含省略标记和临时元数据。必需结构元数据超过投影预算时可以突破软预算，但不得删除必需字段。`microcompact` 必须保留 `call_id`、Capability、目标资源、outcome、错误、`outcome_unknown` 和 Artifact 引用。Context Collapse 必须保留有序来源 ID、role、首尾摘录和省略范围。

每个替换片段必须携带临时元数据：层名称、来源对象 ID、替换原因、省略范围和 Artifact 引用。Tool Result Budget 的省略标记必须提供完整 Result 的读取标识。`microcompact` 和 Context Collapse 必须保留 Call outcome、错误、`outcome_unknown` 和 Artifact 引用。

每个投影单元的 Projection Decision 可以写入 `projection_decisions`。Builder 为同一 anchor 和 stage 内的每个单元生成稳定 `decision_key`，因此一个 Message 中多个可裁剪 part 不会互相覆盖。单来源 Decision 使用该来源摘要；跨多个 ContextItem 的 Decision 必须对全部有序依赖项计算 `source_set_digest` 和 `override_set_digest`，`anchor_context_item_id` 只用于归属，不能代替依赖校验。复用前必须逐项匹配键、来源集合摘要、Override 集合摘要、tokenizer ID、阶段版本和配置摘要。不匹配时重新计算。用户重置时删除所选 Decision；它不删除 ContextItem，也不移动 Compaction 边界。写入和重置只递增独立 Projection collection revision。它们不得递增 Context revision 或 `state_revision`。

某一层失败时，Context Builder 使用该层之前的投影继续，并记录 `runtime.notice/context_projection_degraded` 诊断。该诊断不是 `LensError`，不得终止 Context Build 或阻止 Provider 请求。Builder 不得输出失败层的部分结果。Provider 或模型没有可靠 tokenizer 时，Runtime 不得用字符数判断是否触发 Automatic Compaction，也不得把估算值标记为已验证硬上限。

Context Processing Strategy 输入必须是只读、已物化的 Context Source View、Projection、Budget Plan、目标 Model Reference/Profile Context Policy、Tokenizer 状态、Strategy 配置、Projection Decision 和对象 ID/version/digest。Strategy 不得读取 SQLite、文件、Object Store 或其他 Port，也不得调用模型、网络、Worker 或外部服务。

Strategy 输出必须通过 Schema，并包含完整 Provider-neutral Segment、source ID/version、ordinal、处理原因、省略或替换范围、Artifact/Object Reference、token/byte 估计、Strategy ID/version、输入/输出 digest 和诊断。Strategy 失败时，Runtime 只能使用 Strategy 前的完整 Projection。该基线必须重新通过 Context Window、必需 Prompt、Pending 输入、Capability Schema、输出预留、TurnGroup、Tool Result 和 Profile 语义检查。基线无效时，preparation fail-closed。

```ts
export interface ContextProcessingStrategy {
  readonly id: string
  readonly version: string
  process(input: Readonly<ContextProcessingInput>): Readonly<ContextProcessingOutput>
}

export interface TokenizerAvailability {
  readonly available: boolean
  readonly tokenizerId: string | null
  readonly digest: string
}

export interface ContextProcessingInput {
  readonly sourceView: Readonly<ContextSourceView>
  readonly projection: readonly Readonly<ProviderNeutralSegment>[]
  readonly budgetPlan: Readonly<ContextBudgetPlan>
  readonly modelReference: ModelReference
  readonly profileDigest: string
  readonly contextPolicy: Readonly<ModelContextPolicy>
  readonly tokenizer: Readonly<TokenizerAvailability>
  readonly strategyConfig: Readonly<Record<string, unknown>>
  readonly strategyVersion: string
  readonly projectionDecisions: readonly Readonly<ProjectionDecision>[]
  readonly materializedObjects: readonly Readonly<MaterializedContextObject>[]
}

export interface ContextProcessingOutput {
  readonly segments: readonly Readonly<ProviderNeutralSegment>[]
  readonly sourceMap: readonly Readonly<ContextSourceMapEntry>[]
  readonly strategyId: string
  readonly strategyVersion: string
  readonly inputDigest: string
  readonly outputDigest: string
  readonly diagnostics: readonly Readonly<ContextDiagnostic>[]
}
```

当前架构不提供 JSON、Log、Diff、Code、pytest、grep、HTML、CSV 或 YAML 内容类型压缩器，也不根据内容类型自动选择算法。未来 Strategy 只能实现上述 Kernel-internal interface，并通过 Conformance Test 和 Differential Benchmark。需要模型或 I/O 的摘要能力必须使用显式 Runtime operation 和普通 ModelAttempt。

Processed Context 包含目标 Model Reference、Profile digest、有序 Provider-neutral Segment、来源 ID/version、来源映射、Projection Decision、Budget Plan、Strategy ID/version 和 `context_projection_digest`。完整结果通过校验后进入 `Processed Context Ready`。它不包含 Tool Schema、完整 Profile 或 Transport Envelope。

Processed Context Ready 后必须深冻结。Cache miss、Provider usage、Provider Adapter、RuntimeEvent、日志、新 PendingMessage、配置热加载、Capability Catalog 变化、后续 Call 和 `provider_retry` 都不能修改它。用户编辑、新 Context 输入、Reactive Compaction 或从同一 Round 创建 target-specific sibling preparation 只能产生新对象，不能回写旧对象。

大对象使用可逆 Context Object 投影：Canonical Result/Artifact 保留完整内容，Processed Context 只携带模型可见摘要、Object Reference、来源版本和 digest。Projection 或 Strategy 不得删除原始 Result、Artifact 或 Message。按需 Retrieval 必须通过显式 Capability 读取对象，形成普通 Call/Result，并遵守 Policy、Resource Claim 和 Side-Effect Ledger。

Working Memory 和 Checkpoint Projection 只能来自可见 Message、Artifact、Capability 输入或带来源的 Executive Runtime 派生结果。它们必须进入 Context Build Preview、Prefix Manifest 和 Processed Context 来源映射。系统不得从隐藏 Memory Store 注入模型输入。

### 9.3 Tool Materialization、Model Compiler 与摘要

Attempt Schema Manifest 创建时必须按 `kind + capability_id + definition_version` 固定 canonical tool order。Tool Materialization 按该顺序生成 `callable_schema` Tool 和 `prompt_instruction`，并计算 `schema_manifest_digest` 与 `tool_order_digest`。它不得重新排序，也不得读取当前 Capability Registry。

```ts
export interface ToolMaterialization {
  readonly schemaManifestDigest: string
  readonly tools: readonly Readonly<ProviderNeutralToolSchema>[]
  readonly instructions: readonly Readonly<ProviderNeutralInstruction>[]
  readonly toolOrderDigest: string
}

export interface ModelRequestBuildInput {
  readonly agentIr: Readonly<AgentIr>
  readonly processedContext: Readonly<ProcessedContext>
  readonly toolMaterialization: Readonly<ToolMaterialization>
  readonly profile: Readonly<ModelHarnessProfile>
  readonly modelReference: ModelReference
  readonly samplingSettings: Readonly<ProviderNeutralSamplingSettings>
}

export interface PreparationDigests {
  readonly agentIrDigest: string
  readonly requestFingerprint: string
  readonly providerRequestDigest: string
  readonly profileDigest: string
  readonly preparationDigest: string
}

export interface PreparedModelAttempt {
  readonly sourceKind: 'agent_round' | 'compaction_operation'
  readonly sourceDigest: string
  readonly modelReference: ModelReference
  readonly profile: Readonly<ModelHarnessProfile>
  readonly agentIr: Readonly<AgentIr>
  readonly processedContext: Readonly<ProcessedContext>
  readonly contextBudgetPlan: Readonly<ContextBudgetPlan>
  readonly toolMaterialization: Readonly<ToolMaterialization>
  readonly frozenRequest: Readonly<FrozenProviderRequest>
  readonly cachePlan: Readonly<CachePlan>
  readonly digests: Readonly<PreparationDigests>
}
```

Agent IR Compiler 先从固定 Context 来源生成有序 IR。每个单元必须携带来源 ID、版本、事实 digest 和单元 digest。Model Compiler 依次物化 Profile `systemPrompt`、稳定项目与 Agent 指令、Catalog、Agent IR、Tool Materialization、必需动态环境、Processed Context 和本轮输入。Runtime 把冻结的 `model_reasoning_effort` 映射为目标 AI SDK Adapter 的 `providerOptions`。完整 Profile 与 Model Reference、sampling settings、`system`、`prompt` 和 `tools` 一起进入 Frozen Provider Request。Provider Adapter 只把 Provider-neutral 语义映射为 wire 字段，不得改变 Profile 语义。

`agent_ir_digest` 覆盖 Compiler ID/version、有序 IR 单元和来源映射。`context_projection_digest` 覆盖有序 Processed Context Segment 和来源映射。`request_fingerprint` 覆盖完整 Frozen Provider Request，并保存到 `input_digest`。`profile_digest` 覆盖完整 Profile。`provider_request_digest` 覆盖模型实际接收的 Model Reference、`system`、`messages|prompt`、`tools`、Tool choice、reasoning state、response schema、sampling 和 Provider-visible options。`preparation_digest` 覆盖适用的 Agent Round 或 Compaction Operation Source digest、Agent IR digest（仅 Agent）、Profile、Compiler、Manifest（仅 Agent）、Tool order（仅 Agent）、Projection、Budget、Strategy、Provider Request 和 `request_fingerprint`。所有摘要必须使用版本化 canonical serialization。

Authorization、临时凭据、request/trace ID、deadline、连接头和 AbortSignal 属于 per-dispatch Transport Envelope。Envelope 不进入 Frozen Provider Request 或任何 Request digest。`provider_retry` 可以重建 Envelope。

### 9.4 Cache Planner

```ts
export interface CachePlanner {
  plan(input: Readonly<CachePlanningInput>): Readonly<CachePlan>
}

export interface CachePlanningInput {
  readonly providerVisibleSegments: readonly Readonly<ProviderVisibleSegment>[]
  readonly cachePolicy: Readonly<ModelCachePolicy>
  readonly providerCapabilities: Readonly<ProviderCacheCapabilities>
  readonly previousManifest: readonly Readonly<PromptPrefixManifestEntry>[]
  readonly previousReliableUsage: Readonly<ProviderCacheUsage> | null
}
```

每个 Provider-visible Segment 必须带 `stability=stable|dynamic|unknown`。声明只能来自 Context Compiler、Model Harness Profile、Runtime Schema 或用户配置。系统不得扫描正文检测时间戳、UUID、JWT、Hash、随机 ID、变化频率或历史命中率。Fingerprint 只能检测内容是否变化，不能改变 stability。

Cache Planner 读取完整、有序、已经固定的 Provider-visible Segment。输入至少覆盖 `system`、`messages` 和 `tools`。Provider 把 Tool choice、Structured Output Schema 或 reasoning configuration 纳入 cache key 时，Adapter capability 必须声明这些组件。Planner 必须纳入 fingerprint，或返回 `indeterminate|unsupported`。

Planner 为每段生成 `fingerprint_version`、`segment_ordinal`、container、类型、来源版本、byte/token 数、段/prefix digest、`stability`、缓存资格、`prefix_reachable`、breakpoint 和原因，形成 metadata-only Prompt Prefix Manifest。对于 `pure_prefix|explicit_breakpoint`，第一个 `dynamic|unknown|ineligible` Segment 是 Prefix Barrier。Barrier 之后的 Segment 即使为 `stable`，也必须记录 `prefix_reachable=false`。

Planner 根据 container、类型和正文计算 `providerVisibleFingerprint`，并单独返回 `fingerprintVersion`，再与上一 Manifest 比较首个 Prefix divergence。`unknown` Segment 保留原正文和顺序，只记录 fingerprint，不生成稳定 breakpoint。缓存命中、fingerprint、Plan 和 usage 都不是业务事实，也不得改变 Processed Context。

Cache Plan 是 preflight metadata，只能读取上一已完成 Attempt 的可靠 cache usage。当前 Attempt 的 usage 在 postflight 追加。追加 usage 不得修改 Manifest、fingerprint、breakpoint、Frozen Provider Request 或业务状态。

Cache Planner 必须根据 Provider/模型声明的最小可缓存 token、最大断点数和支持情况确定性选择 breakpoint 计划。当前架构只在 Agent Attempt 保存计划和诊断，固定记录 `hints_applied=false`，不把 breakpoint 映射为 wire 标记，也不提供“移除缓存提示后重试”路径。Planner 不能重排、合并、截断、删除或生成 Prompt 段。Planner 抛错时，Runtime 以 `cache_planner_failed`、当前 fingerprint version、原段 fingerprint 和空 Manifest 降级，仍发送同一 Frozen Provider Request，不得终结 Step。

### 9.5 Context Build Preview

`PreviewContextBuild` 读取当前可见 Context、Override、`pending_seq_high_water`、配置摘要和 Registry 摘要，但不消费或虚拟追加 PendingMessage。它解析 Agent 当前 Model Reference 和对应 Profile，再调用真实 Builder 的纯计算路径。响应返回目标 Model Reference、Profile ID/version/digest、Context Source metadata、Provider-neutral 段、来源映射、Projection Decision、诊断和 Budget Plan。Preview 不创建 Frozen Sampling Round，不冻结 Provider Request，不调用 `BeginStep`、`PrepareModelAttempt`、Cache Planner、Provider 或 Capability，也不写 Projection Decision。响应携带 `context_revision`、`context_high_water`、`pending_seq_high_water`、`config_digest` 和 `registry_digest`；客户端必须在任一输入水位或摘要变化时标记 Preview 已过期。

## 10. Context 编辑

### 10.1 编辑

用户可以修改当前 Agent 的 Message。Store 必须验证：

- ContextItem 属于目标 Session。
- ContextItem 引用 Message。
- Message 属于目标 Agent。
- ContextItem 不在最近 Compaction 之前。
- ContextItem 所属 TurnGroup 已 `COMPLETE`。
- `expected_revision` 匹配。

Store 可以直接更新 Message 的普通正文和 revision。系统不保存 MessageRevision 历史。Assistant Message 的结构化 Tool part、Compaction、Failed Attempt Side-Effect Ledger、Result、Artifact 和 Call 不能直接改写；用户使用 ContextOverride 控制它们在后续 ModelAttempt 中的可见表示。Assistant Provider-neutral `text`、`thinking` 和 `tool_use` part 都必须有 Message 内唯一且复制时稳定的 `part_id`。

`SetContextOverride` 使用 `turn_group_id + target_kind + target_key` 精确选择整个 TurnGroup、单个 ContextItem、Assistant `part_id` 或 `call_id`，支持 `replace` 和 `append_note`。Store 验证 selector 属于该 Group，并以目标来源集合摘要防止把旧 Override 套到变化后的来源。同一来源原子不能同时被多个 Override 覆盖；覆盖范围相交时返回 `CONTEXT_OVERRIDE_OVERLAP`。用户可以更新正文或删除 Override，但不能原地改变 selector。Override 先于四层 Projection 应用；审计视图必须同时显示原事实、selector 和 Override。

用户也可以修改未锁定 TurnGroup 的 `visible`。Store 必须对 Group 中所有 ContextItem 写入相同值。`kind=compaction` 的 Group 必须保持可见。修改正文、Override 或可见性都必须递增 Session Context revision。

修改只影响之后的 Context Build。用户编辑是唯一可以主动改变 Context 来源正文、可见性或顺序语义的入口。提交必须递增 `context_revision`，定位首个受影响来源，并使该来源之后的旧 Processed Context、Projection Decision 和 Cache metadata 不再用于新请求。旧 ModelAttempt、Result、Artifact、Processed Context 和摘要保持不变。系统不承诺复现修改前的逐字 Prompt。

### 10.2 重排

最近 Compaction ContextItem 是固定边界。用户只能重排该项之后已经 `COMPLETE` 的完整 TurnGroup。

Store 在一个事务中：

1. 验证输入 TurnGroup ID 完整且没有重复。
2. 验证所有 Group 位于未锁定范围并保持内部次序。
3. 把目标 Group 的 ContextItem 移动到临时 ordinal。
4. 按 Group 顺序写入新的连续 ordinal。
5. 递增 Context revision。

## 11. 普通 Fork

用户选择一个已完成 TurnGroup 的末项。Context Engine 从该项向前读取到 Session 第一项。选择 Group 中间、开放 Group 或不存在的项时返回 `CONTEXT_GROUP_INVALID`。

Store 创建同一 Task 中的新 Agent 和 Session。新 Agent 复制源 Agent 的模型、推理强度、Policy 预设、Assigned Capabilities 和 Loaded Capabilities。

复制规则：

- 每个 Message 和 Compaction 正文取得新的 `message_id`。
- 每个 TurnGroup、ContextItem 和适用的 ContextOverride 取得新的 ID、映射和 ordinal。
- Result 和 Artifact 保留引用。
- Projection Decision 不复制。
- 所选项之后的内容不复制。

如果选择位置位于最近 Compaction 之前，新 Agent 不包含该 Compaction。复制后的 Message 可以独立编辑。

## 12. Compaction

### 12.1 完整 Compaction

普通 Compaction 不使用独立持久化任务。

1. Context Engine 构造当前有效 Context，并应用 ContextOverride。
2. Context Engine 按第 9 节前四层生成 Context Projection。
3. Context Engine 从末尾选择 Preserved Segment。
4. Compactor 在事务外总结 Preserved Segment 之前的投影前缀。
5. Context Engine 记录源 Context revision 和高水位。
6. Store 再次验证 revision 和高水位。
7. Store 创建 Compaction Message 和 ContextItem。
8. Store 在 Compaction 之后复制 Preserved Segment。
9. Store 递增 Context revision。

Context Engine 按完整 TurnGroup 从末尾向前选择 Preserved Segment。Tokenizer 可用时，它使用 `preservedSegmentTokens` 软预算。Tokenizer 不可用时，它稳定序列化每个候选 TurnGroup，并使用 UTF-8 `preservedSegmentBytes` 软预算。byte 计数不得记录为 token 计数。一个完整 TurnGroup 可以超过软预算。边界不得拆开 TurnGroup。

Preserved Segment 已覆盖全部有效 Context 时，Context Engine 不调用 Compactor，也不创建空 Compaction。手动和 Automatic Compaction 返回无变化成功。Compact Fork 只复制 Preserved Segment。Reactive Compaction 不可用，并保留原 Provider 大小错误。最终输入已知超过模型限制时，Context Build 返回 `MODEL_CONTEXT_LIMIT`。

摘要必须保留当前目标、用户约束、已完成工作、未完成工作、关键对象 ID、路径、错误、Call outcome、`outcome_unknown` 和下一步。Message、已有 Compaction、TurnGroup 和 ContextOverride 复制并映射。Result 和 Artifact 保留引用。Projection Decision 不复制。

Compactor 使用 `roles.compactor` 和普通 Model Gateway。每个摘要 Provider 请求创建 `kind=compaction` ModelAttempt。请求只包含摘要指令和投影后的旧前缀，不包含 Agent Capability Definition 或 Tool。Model Gateway 不解析该请求中的 Tool block。

Compactor 只接受非空纯文本，并把 `summaryMaxTokens` 作为 Provider 输出上限。Provider 返回可靠 usage 且确认超限时，Compactor 返回 `COMPACTION_FAILED`。空摘要或 Provider 失败也返回该错误。Compactor 不得截断摘要后提交。

revision 冲突时，Store 不写摘要。调用者可以重新构建。

旧 ContextItem 不删除。最近 Compaction 之前的项在当前 Session 中锁定。

手动 `compact_before(pivot)` 把 pivot TurnGroup 之前的当前有效前缀交给 Compactor，并把 pivot 到最新 Group 固定为 Preserved Segment。pivot 必须是未锁定、已完成 Group 的起点。pivot 之前没有可总结前缀时返回无变化成功。当前架构不实现 `compact_from`。

### 12.2 Automatic Compaction

该 Session 最近一个已完成 Step 的最终成功 ModelAttempt 同时满足以下条件时，Runtime 才检查 Automatic Compaction：

- Step 已完成，且全部 Call 已按 `call_ordinal` Yield。
- Run 为 `READY`。
- ModelAttempt 的 `provider_input_tokens`、`provider_output_tokens` 和 `provider_context_window_tokens` 都存在。
- `(provider_input_tokens + provider_output_tokens) / provider_context_window_tokens >= 0.90`。

Tokenizer 可用时，Runtime 在下一次 `BeginStep` 前生成四层 Context Projection。投影输入低于窗口 90% 时，Runtime 跳过完整 Compaction。投影输入仍达到 90% 时，Runtime 执行完整 Compaction。Tokenizer 不可用时，Runtime 根据上一成功 Agent ModelAttempt 的可靠 Provider usage 直接执行完整 Compaction。

usage 或窗口大小缺失时，Runtime 不得猜测并自动执行完整 Compaction。用户仍可以手动执行。Context Build 确认投影输入超过模型限制时，它返回 `MODEL_CONTEXT_LIMIT`，不得发送已知过长的请求。

### 12.3 Reactive Compaction

Provider 返回 `MODEL_CONTEXT_LIMIT` 时，Runtime 只在以下条件全部满足时尝试 Reactive Compaction：

- Provider 尚未返回任何 text、Tool 或其他内容事件。
- 当前 Step 没有 Call。
- `reactive_compaction_attempted=0`。
- 请求未取消。

Context Engine 重新生成四层 Context Projection，并以 Frozen Compaction Operation Source 执行一次完整 Compaction。Store 原子提交 Compaction、Preserved Segment 和 Reactive 尝试标记。Runtime 再使用新 Context 为同一 Step 创建新的 Agent Context Source View、Frozen Sampling Round、Processed Context、Prepared Model Attempt 和 `reason=reactive_compaction` ModelAttempt。新 preparation 使用新的 Context revision、适用 source digest、Projection、Request/preparation digest、Provider-visible fingerprint 和 Cache Plan。

一个 Step 最多尝试一次 Reactive Compaction。第二次大小错误、Compaction 失败或 Provider 已返回内容时，Runtime 按模型流失败终结 Step。该流程只重试模型请求。它不得创建或重试 Call。

`MODEL_MEDIA_TOO_LARGE` 不触发 Reactive Compaction。Runtime 直接按模型流失败终结 Step。

## 13. Model Gateway

Model Gateway 把 Provider 流转换为统一事件：

```ts
export type ModelStreamPayload =
  | { readonly kind: 'text_delta'; readonly text: string }
  | { readonly kind: 'thinking_delta'; readonly text: string }
  | { readonly kind: 'tool_start'; readonly providerCallId: string; readonly toolOrdinal: number }
  | { readonly kind: 'tool_delta'; readonly providerCallId: string; readonly toolOrdinal: number; readonly bytes: string }
  | { readonly kind: 'tool_end'; readonly providerCallId: string; readonly toolOrdinal: number }
  | { readonly kind: 'stream_end'; readonly usage?: ProviderUsage }
  | { readonly kind: 'stream_error'; readonly error: LensError }

export interface ModelStreamEvent {
  readonly attemptId: string
  readonly sequence: number
  readonly payload: ModelStreamPayload
}

export interface ProviderUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly contextWindowTokens: number
  readonly cacheReadInputTokens?: number
  readonly cacheWriteInputTokens?: number
}
```

Provider Adapter 必须在构造 `ModelStreamEvent` 前验证每个 `providerCallId` 非空、UTF-8 不超过 4096 byte，且不含 ASCII control。start/delta/end 任一事件违反规则，或同一 ordinal 的 ID 不一致时，Adapter 只生成规范化 `stream_error(code=MODEL_TOOL_BLOCK_INVALID)`，不得把无效 ID 放入统一事件、日志正文或 RuntimeEvent。顺序协调器先提交此前已经接受的连续 ordinal，再执行最终 `FailModelStream`；无效 ID 对应的 block 不是已接受 ordinal，不写 `incomplete` 账本项。

Model Gateway 只在 Provider Adapter 确认三个值可靠时返回 `usage`。部分值或估算值必须省略。

Provider Adapter 必须按 LLM 返回的 Tool choice 逻辑顺序分配从 1 开始的 `toolOrdinal`。交错 Tool block 的所有事件保留各自 ordinal。Adapter 必须按 ordinal 向 Call Coordinator 交付完整 block。较晚 block 先完成时，Adapter 只缓冲该 block，不得重新编号。连续 ordinal 的完整 block 必须立即交付，不能等待后续 block。

Model stream coordinator gate 必须按 `attempt_id + sequence` 串行处理内容事件、`stream_end`、`stream_error` 和 Reactive Compaction admission。`tool_end` 引发的 Call 持久化也在该顺序内登记。该 gate 必须防止首个内容事件与 retry、fallback 或 Reactive Compaction 同时通过。

只有 Step 当前活动且状态为 `STREAMING` 的 `kind=agent` ModelAttempt 可以通过 Agent stream gate。旧 Attempt、重复 sequence、终态后的事件、不匹配的 Provider Call ID 和不匹配的 Tool ordinal 只写诊断。它们不得追加 Message、创建 Call、关闭 Partition 或改变状态。

首个 text、thinking 或 Tool part 到达时，Store 以 CAS 写入 `content_started_at`。从该时刻开始，该 Attempt 禁止透明 retry 和 fallback。创建任何 Call 后也禁止该路径。Provider retry、fallback 和 Reactive Compaction retry 都必须先终结当前 Attempt，再通过第 5 节的 preparation 路径创建更高 ordinal 的新 ModelAttempt。

`provider_retry` 创建新的 ModelAttempt，并复用上一 Attempt 的 Prepared Model Attempt、Processed Context、Profile、Frozen Provider Request、Prefix Manifest、Cache Plan 和全部 preparation digest。它可以重建 Transport Envelope。`kind=agent` 的 `fallback` 复用同一 Frozen Sampling Round 的 Context Source View、revision/high water、Pending 输入、Attempt Schema Manifest、配置和 Routing Plan；`kind=compaction` 的 `fallback` 复用同一 Frozen Compaction Operation Source。两者都为目标模型创建 sibling Prepared Model Attempt。Sibling 可以重新执行适用的目标 Profile Projection、Budget、Context Strategy、Tool Materialization、Request 和 Cache Plan，但不得共享可变对象或修改来源 Attempt；不得吸收派发后发生的 Context 编辑、PendingMessage、Loaded 集合、配置或 Compaction selection。

Fallback 按适用 Frozen Sampling Round 或 Frozen Compaction Operation Source 中固定的唯一目标列表串行 preparation。Runtime 每次只构造一个 sibling。目标 preparation 失败必须记录目标和枚举诊断，再按 Routing Plan 进入下一目标。它不得并行构造多个大型 sibling，也不得因某个目标失败而修改来源或已经完成的 sibling metadata。

普通文本只产生 `stream.delta`。它不得触发 Capability。

Model Gateway 在 `tool_end` 后把完整 block 和 Attempt Schema Manifest 交给 Call Coordinator。Call Coordinator 不等待 `stream_end`，也不读取此后变化的 Loaded Capabilities。

### 13.1 Compaction

`kind=compaction` ModelAttempt 使用 input-only Frozen Compaction Operation Source、target-specific Prepared Model Attempt、Model Harness Profile resolver、Provider Adapter、状态、retry/fallback 和 usage 归一化。它不通过 Agent stream gate，不加载 Attempt Schema Manifest，也不产生 Tool Call。`provider_retry` 复用 Prepared Model Attempt。fallback 只能从同一 Operation Source 固定的 purpose、revision/high-water、Context Source、Projection、Prefix digest、Preserved Segment selection、有效 `roles.compactor`、配置和 Routing/Fallback Plan 创建目标 Profile sibling，不得重读 live Context 或配置。Store 只保存 preparation metadata/digest。

## 14. 模型流结束

`stream_end` 到达后，Runtime：

1. 验证事件属于当前活动 ModelAttempt，并等待全部已知 Tool ordinal 写入 `call|incomplete` 顺序账本。
2. 关闭当前开放分区。
3. 保存包含有序 `text`、`thinking` 和已形成 Call 的 `tool_use` part 的最终 Assistant Message。`disposition=incomplete` 不生成 `tool_use` part。存在 Call 时只创建不含 ContextItem 的 `OPEN` TurnGroup；没有 Call 时创建单项 `COMPLETE` TurnGroup 和 ContextItem。
4. 把 ModelAttempt 设为 `COMPLETED`，保存可靠 Provider usage 和缓存 usage 诊断。
5. 设置 `steps.stream_closed=1`。
6. 没有 Call 时完成 TurnGroup 和 Step。
7. 有 Call 时把 Step 设为 `WAITING_CALLS`，并把 Run 设为 `WAITING`；Yield 时一次性写入 Assistant 与 Result ContextItem 并完成 TurnGroup。

如果所有 Call 已经 `COMPLETED`，Store 可以立即 Yield。

普通 Call 的 validation error、Adapter 错误、非零退出、超时或 Result normalizer 错误都形成规范化 Result。它们不改变已经 `COMPLETED` 的 ModelAttempt，也不把 Step 或 Run 设为失败。Store 等待本 Step 的全部 Call 都进入 `COMPLETED`，再按 `call_ordinal` 整批 Yield 成功和失败 Result。

如果 Assistant 没有 Call，且没有新 PendingMessage，Run 进入 `COMPLETED`。存在新 PendingMessage 时，Run 回到 `READY`。

## 15. 模型流失败

Model Gateway 返回错误时，Runtime 先判断第 12.3 节的 Reactive Compaction 条件。不满足条件或恢复尝试失败时，Runtime 才按普通模型流失败处理。

Provider 尚未返回任何模型内容并且当前 Attempt 没有 Call 时，Runtime 可以依据显式 retry/fallback 配置终结当前 Attempt，再准备新的 ModelAttempt。收到任意 text、thinking 或 Tool part 后禁止该路径。Prompt 大小错误优先按第 12.3 节判断 Reactive Compaction。

最终失败处理先等待此前所有 Tool ordinal 进入顺序账本。Store 在一个事务中把当前 ModelAttempt 设为 `FAILED`，关闭开放分区，为 `WAITING_REVIEW` Call 写 `auto_review_passed=false`，为 `WAITING_REVIEW`、`WAITING_USER` 和 `QUEUED` Call 创建取消 Result，并为 `EXECUTING` Call 创建 interrupted Result。Store 按需设置 `outcome_unknown=true`。事务提交后，Runtime 取消进程内 Auto Review 和执行中的 Adapter。`ActiveExecutionLease` 必须保留到 Adapter Promise settled 或 Worker 进程退出。

Attempt 已输出部分 text 或 thinking 时，Store 保存带 `incomplete=true` 和 `attempt_id` 的不可直接改写 Assistant Message。没有 Call 时，该 Message 使用单项 `COMPLETE` TurnGroup 和 ContextItem。Attempt 已创建 Call 时，Store 等全部 Call 达到 `COMPLETED`，再按 `call_ordinal` 创建 Failed Attempt Side-Effect Ledger Message、`side_effect_ledger` TurnGroup 和可见单项 ContextItem。Ledger 的 `structured_json` 保存 Call selector、outcome、`outcome_unknown`、错误、Result/Artifact ID 和部分 Assistant Message ID；它不创建孤立 Result ContextItem，也不把 Call 标为 `YIELDED`。Message、Group 和 ContextItem 以 `attempt_id` 一起幂等创建，并与 Step、Run 转 `FAILED` 位于同一事务。

事务提交后，Runtime 取消模型和执行中 Adapter。Claim Coordinator 等到底层 Adapter Promise settled 或 Worker 进程退出后，再释放这些执行中 Call 的 `ActiveExecutionLease`，并唤醒两个调度器。失败 Step 不执行正常 Yield，也不创建 retry 或 continuation 模型请求。没有 Call 时不创建空 Ledger。

新 PendingMessage 保留。失败事务提交时已经存在未消费 PendingMessage，则按 06 分册的终结规则创建只承接这些消息的新 `READY` Run；否则，后续用户 Message 入队时创建新 Run。该路径不复制失败 Run 的目标或 Step pending 标记，也不恢复失败 Step。
