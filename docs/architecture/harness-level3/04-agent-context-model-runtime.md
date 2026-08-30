<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# 04 Agent、Context 与 Model Runtime

状态：设计参考，不是当前执行基线。实际执行行为以项目源码、migration、配置、脚本和可复核运行结果为准。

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
  readonly workspaceId: string | null
  readonly name: string
  readonly modelReference: ModelReference
  readonly modelReasoningEffort: string
  readonly policyPreset: string
  readonly revision: number
}
```

`isSubagent` 来自数据库生成列。`subagentList` 来自 `task_id + parent_agent_id` 查询。

`workspaceId` 必须指向同一 Project 的 Workspace。Root Agent 没有显式选择时使用 Project 默认 Workspace；Subagent、普通 Fork 和 Compact Fork 继承来源 Agent Workspace，不能在创建请求中覆盖。空闲 Agent 可以通过 metadata mutation 切换到同一 Project 的其他 Workspace；提交 `null` 时 Store 解析并保存当前默认 Workspace ID，不建立动态绑定。Agent 有非终态 Run 时，Workspace 切换与其他 Agent metadata 更新一起返回 `AGENT_BUSY`。Workspace 不是新的 Agent 状态机，也不改变 Context、Run 或 Call 的归属。

创建 Parent 关系时，Store 必须验证：

- Parent 存在。
- Parent 与 Child 属于同一 Task。
- 新关系不形成环。

## 2. AgentSession

`Session` 是用户可见的聚合资源。`AgentSession` 是每个 Agent 独有的内部运行资源。聚合 Session 连接 Project、Task、Root Agent 和同 Session 的全部 Agent。它不保存 Context 正文。

每个 Agent 只有一个 AgentSession。AgentSession 保存：

- PendingMessage 顺序号。
- ContextItem 顺序号。
- Context revision。

Session 不保存可变 `current_run_id`。Runtime 通过唯一索引查询该 Session 的非终态 Run。

普通 Context Fork 创建新 Agent 和新 AgentSession。它不在同一个 Agent 下创建第二个 AgentSession。Fork Agent 根据源 Agent 复用或创建对应的聚合 Session。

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
  +---------+----------+------> TERMINAL(outcome=success)
  +---------+----------+------> TERMINAL(outcome=failed)
  +---------+----------+------> TERMINAL(outcome=cancelled)
  +---------+----------+------> TERMINAL(outcome=interrupted)
```

- `READY` 表示存在 PendingMessage、`initial_step_pending=true`、`tool_continuation_pending=true` 或这些条件的组合，可以开始 Step。
- `RUNNING` 表示 Step 正在准备或接收模型流。
- `WAITING` 表示模型流已关闭，Step 正在等待 Review、用户决定、Call 执行或 Yield。

Agent Plan 是 Agent detail 的持久化交互状态，不属于 Context。`update_plan` 与 `update_todo` 接收同一 Schema：最多 100 个 `{ step, status }` 项，状态为 `pending|in_progress|completed`，并可带 `explanation`。两个 Capability 更新同一 `agent_plans` 行，返回新的 Plan revision。

`ask_user`、Policy `ask` 和 Auto Review 未通过都使用 `user-question-v1`。它们在用户回答前保持 `state=WAITING`、`wait_reason=user_input`，不能调用 Adapter。答案通过 `POST /api/v1/calls/:call_id/answer` 的 Store CAS 提交；`ask_user` 生成 Result 并使 Call 进入 `TERMINAL`，Policy approval 则把 Call 重新放入 `QUEUED`。

`subagent_wait` 只能等待同 Task 的 Subagent。Store 反复读取目标活动 Run 和当前 Agent Session 中来自目标的 PendingMessage；任一目标 Run 终结或消息出现即返回。等待只保留进程内 AbortSignal 和超时，不创建新的 Run、Message 或 Result；PendingMessage 仍由后续 `BeginStep` 按正常 FIFO 规则消费。

Call 从 `QUEUED` 进入 `state=RUNNING` 时，Run 保持 `WAITING`。Yield 完成后，Store 设置 `tool_continuation_pending=true`，并把 Run 设为 `READY`。Tool Result 必须通过下一 Step 的模型请求发送。该 Step 不依赖新 PendingMessage。

模型流在没有 Call 时直接完成 Step。有 PendingMessage 时，Run 可以从 `RUNNING` 进入 `READY`。

Run 进入 `state=TERMINAL` 后，新用户 Message 创建新 Run。普通失败或 `state=TERMINAL`、`outcome=interrupted` Run 没有无 Message retry 入口。只有 Automatic Compaction 的 `COMPACTION_FAILED` 可以使用显式 retry Route 创建新 Run，并复用原目标和 Step pending 标记。

## 5. BeginStep

Agent Runtime 准备下一 Step 时，先取得该 Agent 的 Context preparation lock。它持有该锁，直到 Work Context、RequestContextFrame 和 Prompt 完成物化。所有直接修改 Full Context 的操作、Work Context 重建和其他 Step preparation 必须等待该锁。入队 PendingMessage 不需要该锁。

Runtime 在锁内按以下顺序工作：

1. 固定 Full Context、目标 Profile、Strategy、Prompt Cache、Routing/Fallback、token estimator 和 Compaction 配置快照。
2. 从 Full Context 取得或验证 Work Context Snapshot，构造包含当前 Pending 输入的 RequestContextFrame，并计算一次 preflight token estimate；Pending 输入只参与本次预算，尚未进入 Full Context。
3. estimate 超过 `input_threshold` 时，只在 Work Context 上依次执行 Tool Result Budget、`snip`、`microcompact` 和已启用的 Context Collapse，然后再次 estimate。匹配 Full/Work source、配置和算法版本的本地 Projection 可以从进程内缓存复用；若 Full Context 的 Work 段仅追加新尾部，则沿用旧的活动 Work Context 并追加新段；Pending 输入变化只重新计算本次 estimate。
4. 本地转换后仍超阈值时，按第 12 节执行一次 LLM Compaction。Compaction 提交会递增 Full Context revision、失效旧 Work Context，并从新的 Full Context 重建 Work Context；然后重新执行第 2 步。
5. estimate 通过后调用 `BeginStep`，消费事务开始时已经存在的 PendingMessage，并保存新的 Full Context revision/high water。Runtime 必须重新固定消费后的 Full Context Source View，并确认 Work Context/RequestContextFrame 仍与本次 preparation 绑定。
6. 为新 Agent Step 固定 Full Context Source View、Work Context Snapshot、Pending 输入、Capability Catalog、Attempt Schema Manifest 和 Routing/Fallback Plan，形成 input-only Frozen Sampling Round。
7. 选择目标 Model Reference/Profile，执行 Context Strategy，封存 Processed Context，再编译 Agent IR，并按 Manifest canonical order 执行 Tool Materialization。
8. Model Compiler 冻结 RequestContextFrame/Provider Request。Cache Planner 生成 Prefix Manifest、Provider-visible fingerprint、stability/barrier/divergence 与 breakpoint 计划。Runtime 封存 Prepared Model Attempt，再调用 `PrepareModelAttempt` 保存 preparation metadata 和 Schema 快照。
9. 对本次成功使用的 Projection Decision candidates 尝试 `CacheProjectionDecisions`；失败只记录诊断。
10. 释放 Context preparation lock。
11. 以 CAS 启动 ModelAttempt，再为本次派发构造 Transport Envelope 并调用 Provider。

`BeginStep` 使用短事务：

1. 验证 Run 为 `READY`。
2. 读取当前 Full Context revision。
3. 按 FIFO 读取 PendingMessage。
4. 把对应 Message 追加为 ContextItem。
5. 删除已消费 PendingMessage。
6. 把已消费 Message ID 按顺序追加到 Run 的 `goal_message_ids_json`，并把结果保存为 Step 的同名快照。
7. 清除 Run 的 `initial_step_pending` 和 `tool_continuation_pending`。
8. 创建 `state=RUNNING` Step；物理 `MODEL_STREAMING` 只保留为兼容写列。
9. 把 Run 设为 `RUNNING`。
10. 保存 Context ordinal 高水位。

锁不覆盖模型请求。Prompt 构造或 `PrepareModelAttempt` 失败时，Runtime 调用 `FailStepPreparation` 以 CAS 结束 Step 和 Run，不派发 Provider。已经消费并追加到 Context 的 PendingMessage 保持已提交；没有创建 Call 时不生成空 Side-Effect Ledger。Automatic Compaction 在 `BeginStep` 前失败时，Store 把当前 `READY` Run 设为 `state=TERMINAL`、`outcome=failed`，保留尚未消费的 PendingMessage、Run 目标 Message 和两个 Step pending 标记，并返回 `COMPACTION_FAILED`。用户修改 `roles.compactor` 或 Provider 配置后创建新 Run 重试。

Step 保存逻辑轮次开始时的 Full Context revision 和 `context_high_water`。每个 ModelAttempt 把自身 `request_fingerprint` 保存为 `input_digest`，并只保存 Full/Work Context source digest、目标 Model Reference、Agent IR digest、Profile ID/version/digest、Projection/Budget/Strategy/Manifest/Tool order digest、Provider Request/Prefix/Cache metadata 和 preparation digest。Compaction 使用 `status=unsupported` 的 Cache Plan，但仍保存自身 preparation metadata。系统不保存完整 Prompt、Agent IR、Profile、Work Context 正文、Frozen Sampling Round、Frozen Compaction Operation Source、Processed Context、Provider Request 或 Prepared Model Attempt，也不建立 Round 或 operation-source 状态机。Auto Review 属于 Policy，不进入本册的 ModelAttempt 流程。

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

Context Engine 读取 Parent Full Context，并复制用户选择的完整范围。默认范围从最近 Compaction 或第一项到最新项；更早 Full Context 事实不会因为 Work Context 的窗口选择而被删除。

- Message 和 Compaction 创建 Child Message。
- ContextItem 使用新的 ID 和 ordinal。
- TurnGroup 和 ContextOverride 映射为 Child 自己的副本。
- Result 和 Artifact 保留引用。
- Parent PendingMessage 不复制。

### 7.3 `fork_context=compact`

Context Engine 先构造 Parent Full Context 和 Work Context，应用 ContextOverride，再按第 9 节 preflight 规则生成 Work Context。它从 Full Context 末尾选择 Preserved Segment，并只把更旧的 Work Context/Full Context 来源前缀交给 Compactor。选择边界不得拆开 TurnGroup。

```ts
export interface CompactForkCacheKey {
  readonly parentAgentId: string
  readonly contextRevision: number
  readonly contextHighWater: number
  readonly fullContextSourceDigest: string
  readonly workContextDigest: string
  readonly requestContextFrameDigest: string
  readonly contextOverrideDigest: string
  readonly compactionModelReference: ModelReference
  readonly tokenizerId: string | null
  readonly estimatorId: string
  readonly estimatorVersion: string
  readonly projectionConfigDigest: string
  readonly compactionConfigDigest: string
}
```

相同 Key 使用 single-flight 和进程内缓存。并发或连续创建的 Child 共享一次 Compactor 调用。

`fullContextSourceDigest`、`workContextDigest` 和 `requestContextFrameDigest` 使用应用 ContextOverride 后的规范来源计算。`compactionModelReference` 保存完整 `provider/model`。ContextOverride、Full Context revision、Work Context、RequestContextFrame、Model Reference、estimator 或任一摘要变化时，系统不得复用旧 Compaction 输出。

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

Context Source View 是一次 preparation 的 Full Context 只读事实输入。它至少绑定 `session_id`、Full Context `context_revision`、`context_high_water`、有效 Compaction 边界、ContextOverride 摘要、固定 Pending 输入与高水位，以及所有 `system`、`user`、`tool_list`、`tool_choice`、`tool_result`、ContextItem、Message、Result 和 Artifact 的来源摘要。它不包含目标 Model Harness Profile 或 Work Context 正文。

Frozen Sampling Round 仅用于 `kind=agent`。它固定 Full Context Source View、Full Context revision/high water、Attempt Schema Manifest、Pending 输入、配置快照、token estimator 和 Routing/Fallback Plan。它是进程内 input-only 快照，不包含目标 Profile、Work Context Snapshot、Projection、Budget、Processed Context、Agent IR、Tool Materialization、Cache Plan 或 Frozen Provider Request。数据库不建立 Round 表、ID、状态机或当前指针。

Frozen Compaction Operation Source 仅用于 `kind=compaction`。它固定 operation purpose、Full Context revision/high-water、Full Context source digest、Work Context digest、RequestContextFrame/Projection/Prefix digest、Preserved Segment selection、有效 `roles.compactor`、配置快照与 Routing/Fallback Plan。它是进程内 input-only 快照，不包含完整 Profile、Processed Context、Frozen Provider Request 或 Prepared Model Attempt；数据库不建立 operation source 表、ID、状态机或当前指针。

Context Builder 先从最大 ordinal 读取 Full Context，再派生 Work Context：

1. 读取当前最大 Full Context ordinal 和所有可引用的 provider-visible frame 来源。
2. 在全部项中向前查找最近的 `kind=compaction`，确定默认 Work Context boundary；没有 Compaction 时使用 Session 第一项。
3. 在 Full Context 中保留完整事实；仅在派生 Work Context 时选择 boundary 到最新项的默认工作范围。
4. 验证每个 TurnGroup 完整、连续并且没有被部分隐藏。
5. 解析 Message、Result、Artifact、Tool choice/ordinal 和 Tool Result 引用。
6. 应用来源摘要匹配的 ContextOverride。
7. 从目标 Profile、Attempt Schema Manifest 和当前运行输入构造 RequestContextFrame。
8. 验证或创建绑定上述来源的 Work Context Snapshot。

Compaction ContextItem 必须进入有效 Context。它是压缩前历史的替代输入。

Result 和 Artifact 可以来自其他 Agent。Message 必须属于当前 Agent。

Context Builder 不接受被 Fork、隐藏或重排拆开的 TurnGroup。`OPEN` Group 不进入新的 ModelAttempt，并阻止以该 Group 为边界的编辑、Compaction 和 Fork。Store 合同应使这种情况只可能来自损坏或不兼容数据；核心 Builder 必须 fail-closed 返回 `CONTEXT_GROUP_INVALID`，不能自行丢弃缺少 Result 的 Tool part。

### 9.2 Target-specific Processed Context

Runtime 先为目标 Model Reference 选择 Model Harness Profile，再从 Full Context 派生或复用 Work Context Snapshot。Work Context 与 RequestContextFrame 的 preflight 必须遵守以下顺序：

1. 构造包含 `system`、消息、`tool_list`、`tool_choice`、`tool_result` 和 Pending 输入的 RequestContextFrame。
2. 计算一次 `token_estimate`，并记录 `verified|estimated|unknown`、estimator ID/version、输入 digest 和 `input_threshold`。
3. estimate 不超过阈值时直接复用 Work Context，不执行本地裁剪。
4. estimate 超过阈值时，直接在 Work Context Snapshot 上按顺序执行 Tool Result Budget、`snip`、`microcompact` 和可选 Context Collapse。
5. 本地处理完成后再次计算 token estimate。仍超过阈值时，结束本次本地路径并转入 LLM Compaction。
6. estimate 通过后，调用已启用的 Context Processing Strategy，输出完整 Provider-neutral Segment、Full Context source map 和 Work Context digest。

本地转换使用 `TokenizerPort`、版本化 estimator、结构规则和已读取的持久化数据。它们不得调用模型、网络、Worker 或其他外部服务。相同 Full Context source、Work Context source、RequestContextFrame、估算器和配置必须产生相同结果。Universal TEL 同时提供 `expectedValue` 和 `safeValue`；`value` 等于用于预算的 `safeValue`。Universal TEL 不是 Provider exact tokenizer，estimate 必须为 `estimated`，Plan 必须标记 `budgetVerified=false`，不得把 TEL、byte 或字符数记为可靠 token。

Work Context 默认从最近 Compaction 到最新 Full Context item 的范围派生；Full Context 更早历史不被删除。边界不得拆分 TurnGroup。`microcompact` 和 Context Collapse 只处理符合规则的较旧完整 Tool turn；Tool Result Budget 和 `snip` 可以处理 Work Context 中的单个过大内容。所有本地转换直接替换 Work Context，不递增 Full Context `context_revision`。

核心预算规则：

- Tool Result Budget 把每个超过 12,000 token 的 Result 投影到 12,000 token 软预算内。它在必需元数据之后从正文头尾保留等量摘录。
- `snip` 处理超过 16,000 token 的单个文本 part。投影使用 8,000 token 软预算。它在必需元数据之后从头尾各取一半摘录。奇数摘录预算把多一个 token 留在头部。
- `microcompact` 处理超过 8,000 token 的较旧完整 Tool turn。结构化投影使用 2,000 token 软预算。
- Context Collapse 把连续的较旧 Assistant 纯文本 part 组成最大片段。片段超过 12,000 token 时，结构化投影使用 2,000 token 软预算。`user`、`system`、Compaction、Tool turn、Result 和 Artifact 不符合折叠条件。

用户配置可以覆盖这些固定值。预算包含省略标记和临时元数据。必需结构元数据超过投影预算时可以突破软预算，但不得删除必需字段。`microcompact` 必须保留 `call_id`、Capability、目标资源、outcome、错误、`outcome_unknown` 和 Artifact 引用。Context Collapse 必须保留有序来源 ID、role、首尾摘录和省略范围。

每个替换片段必须携带 Work Context 临时元数据：层名称、Full Context 来源对象 ID、替换原因、省略范围和 Artifact 引用。Tool Result Budget 的省略标记必须提供完整 Result 的读取标识。`microcompact` 和 Context Collapse 必须保留 Call outcome、错误、`outcome_unknown` 和 Artifact 引用。所有本地层只能替换 Work Context，不能回写 Full Context。

每个 Work Context 投影单元的 Projection Decision 可以写入 `projection_decisions`。Builder 为同一 anchor 和 stage 内的每个单元生成稳定 `decision_key`，因此一个 Message 中多个可裁剪 part 不会互相覆盖。Decision 必须同时绑定 Full Context source digest、Work Context source digest、RequestContextFrame digest、Override digest、estimator ID/version、阶段版本和配置摘要；`anchor_context_item_id` 只用于归属，不能代替依赖校验。不匹配时重新计算。Runtime 可以在进程内保留有界 Work Context Projection 缓存，以同一组 source/config/settings 复用已经生成的本地投影；如果新 Full Context 能验证为旧 Work source 的追加，则只扩展活动 Work Context，不能把 Full Context 原文重新作为投影输入。进程重启或缓存淘汰后从 Full Context 重建。HTTP Preview 不得填充或修改该活动缓存。用户重置时删除所选 Decision 并清除进程内投影缓存；它不删除 Full Context item，也不移动 Compaction boundary。写入和重置只递增独立 Projection collection revision。它们不得递增 Context revision 或 `state_revision`。

某一层失败时，Context Builder 使用该层之前的 Work Context 继续，并记录 `runtime.notice/context_projection_degraded` 诊断。该诊断不是 `LensError`，不得终止 Context Build 或阻止 Provider 请求。Builder 不得输出失败层的部分结果。Provider 或模型没有可靠 exact tokenizer 时，Runtime 不得把 Universal TEL 估算值标记为已验证硬上限；如果最终无法证明输入可发送，必须返回 `MODEL_CONTEXT_LIMIT` 或进入 Reactive Compaction。

Context Processing Strategy 输入必须是只读、已物化的 Full Context Source View、Work Context Snapshot、RequestContextFrame、Budget Plan、目标 Model Reference/Profile Context Policy、Tokenizer/Estimator 状态、Strategy 配置、Projection Decision 和对象 ID/version/digest。Strategy 不得读取 SQLite、文件、Object Store 或其他 Port，也不得调用模型、网络、Worker 或外部服务。

Strategy 输出必须通过 Schema，并包含完整 Provider-neutral Segment、Full Context source ID/version、Work Context digest、ordinal、处理原因、省略或替换范围、Artifact/Object Reference、token/byte 估计、Strategy ID/version、输入/输出 digest 和诊断。Strategy 失败时，Runtime 只能使用 Strategy 前的完整 Work Context。该基线必须重新通过 Context Window、必需 Prompt、Pending 输入、Capability Schema、输出预留、TurnGroup、Tool Result 和 Profile 语义检查。基线无效时，preparation fail-closed。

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

export interface TokenEstimate {
  readonly value: number | null
  readonly expectedValue: number | null
  readonly safeValue: number | null
  readonly confidence: 'verified' | 'estimated' | 'unknown'
  readonly estimatorId: string
  readonly estimatorVersion: string
  readonly inputDigest: string
}

export interface RequestContextFrame {
  readonly system: readonly Readonly<ProviderNeutralSegment>[]
  readonly messages: readonly Readonly<ProviderNeutralSegment>[]
  readonly toolList: readonly Readonly<ProviderNeutralToolSchema>[]
  readonly toolChoice: Readonly<Record<string, unknown>>
  readonly toolResults: readonly Readonly<ProviderNeutralSegment>[]
  readonly pendingInput: readonly Readonly<ProviderNeutralSegment>[]
  readonly outputReserveTokens: number
  readonly safetyMarginTokens: number
  readonly digest: string
}

export interface WorkContextSnapshot {
  readonly fullContextRevision: number
  readonly fullContextHighWater: number
  readonly compactionBoundary: string | null
  readonly requestContextFrameDigest: string
  readonly workContextRevision: number
  readonly workContextDigest: string
  readonly sourceMap: readonly Readonly<ContextSourceMapEntry>[]
  readonly localTransformDigest: string
  readonly tokenEstimate: Readonly<TokenEstimate>
}

export interface ContextProcessingInput {
  readonly sourceView: Readonly<ContextSourceView>
  readonly workContext: Readonly<WorkContextSnapshot>
  readonly requestContextFrame: Readonly<RequestContextFrame>
  readonly projection: readonly Readonly<ProviderNeutralSegment>[]
  readonly budgetPlan: Readonly<ContextBudgetPlan>
  readonly modelReference: ModelReference
  readonly profileDigest: string
  readonly contextPolicy: Readonly<ModelContextPolicy>
  readonly tokenizer: Readonly<TokenizerAvailability>
  readonly tokenEstimate: Readonly<TokenEstimate>
  readonly strategyConfig: Readonly<Record<string, unknown>>
  readonly strategyVersion: string
  readonly projectionDecisions: readonly Readonly<ProjectionDecision>[]
  readonly materializedObjects: readonly Readonly<MaterializedContextObject>[]
}

export interface ContextProcessingOutput {
  readonly segments: readonly Readonly<ProviderNeutralSegment>[]
  readonly sourceMap: readonly Readonly<ContextSourceMapEntry>[]
  readonly workContextDigest: string
  readonly strategyId: string
  readonly strategyVersion: string
  readonly inputDigest: string
  readonly outputDigest: string
  readonly diagnostics: readonly Readonly<ContextDiagnostic>[]
}
```

当前架构不提供 JSON、Log、Diff、Code、pytest、grep、HTML、CSV 或 YAML 内容类型压缩器，也不根据内容类型自动选择算法。未来 Strategy 只能实现上述 Kernel-internal interface，并通过 Conformance Test 和 Differential Benchmark。需要模型或 I/O 的摘要能力必须使用显式 Runtime operation 和普通 ModelAttempt。

Processed Context 包含目标 Model Reference、Profile digest、有序 Provider-neutral Segment、Full Context source ID/version、来源映射、Work Context digest、Projection Decision、Budget Plan、Strategy ID/version 和 `context_projection_digest`。完整结果通过校验后进入 `Processed Context Ready`。它不包含 Tool Schema、完整 Profile 或 Transport Envelope。

Processed Context Ready 后必须深冻结。Cache miss、Provider usage、Provider Adapter、RuntimeEvent、日志、新 PendingMessage、配置热加载、Capability Catalog 变化、后续 Call 和 `provider_retry` 都不能修改它。用户编辑、LLM Compaction、新 Full Context 输入、Work Context replacement、Reactive Compaction 或从同一 Round 创建 target-specific sibling preparation 只能产生新对象，不能回写旧对象。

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
  readonly workContext: Readonly<WorkContextSnapshot>
  readonly requestContextFrame: Readonly<RequestContextFrame>
  readonly processedContext: Readonly<ProcessedContext>
  readonly contextBudgetPlan: Readonly<ContextBudgetPlan>
  readonly toolMaterialization: Readonly<ToolMaterialization>
  readonly frozenRequest: Readonly<FrozenProviderRequest>
  readonly cachePlan: Readonly<CachePlan>
  readonly digests: Readonly<PreparationDigests>
}
```

Agent IR Compiler 先从固定 Context 来源生成有序 IR。每个单元必须携带来源 ID、版本、事实 digest 和单元 digest。Model Compiler 依次物化 Profile `systemPrompt`、稳定项目与 Agent 指令、Catalog、Agent IR、Tool Materialization、必需动态环境、Processed Context 和本轮输入。Runtime 把冻结的 `model_reasoning_effort` 映射为目标 AI SDK Adapter 的 `providerOptions`。完整 Profile 与 Model Reference、sampling settings、`system`、`prompt` 和 `tools` 一起进入 Frozen Provider Request。Provider Adapter 只把 Provider-neutral 语义映射为 wire 字段，不得改变 Profile 语义。

`agent_ir_digest` 覆盖 Compiler ID/version、有序 IR 单元和来源映射。`context_projection_digest` 覆盖有序 Processed Context Segment 和 Full Context source map。`work_context_digest` 覆盖 Work Context source revision、local transform digest、来源映射和 Work Context 正文。`request_context_frame_digest` 覆盖 `system`、`messages`、`tool_list`、`tool_choice`、`tool_result`、Pending 输入和预算字段。`request_fingerprint` 覆盖完整 Frozen Provider Request，并保存到 `input_digest`。`profile_digest` 覆盖完整 Profile。`provider_request_digest` 覆盖模型实际接收的 Model Reference、`system`、`messages|prompt`、`tools`、Tool choice、reasoning state、response schema、sampling 和 Provider-visible options。`preparation_digest` 覆盖适用的 Agent Round 或 Compaction Operation Source digest、Full/Work Context digest、RequestContextFrame digest、Agent IR digest（仅 Agent）、Profile、Compiler、Manifest（仅 Agent）、Tool order（仅 Agent）、Projection、Budget、Strategy、Provider Request 和 `request_fingerprint`。所有摘要必须使用版本化 canonical serialization。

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

Planner 为每段生成 `fingerprint_version`、`segment_ordinal`、container、类型、来源版本、byte/token 数、段/prefix digest、`stability`、缓存资格、`prefix_reachable`、breakpoint 和原因，形成 metadata-only Prompt Prefix Manifest。`token_count` 使用 Universal TEL `expected` 估算，仅用于 cache 计划和诊断，不得写成 Provider exact tokenizer 或 billing 计数。对于 `pure_prefix|explicit_breakpoint`，第一个 `dynamic|unknown|ineligible` Segment 是 Prefix Barrier。Barrier 之后的 Segment 即使为 `stable`，也必须记录 `prefix_reachable=false`。

Planner 根据 container、类型和正文计算 `providerVisibleFingerprint`，并单独返回 `fingerprintVersion`，再与上一 Manifest 比较首个 Prefix divergence。`unknown` Segment 保留原正文和顺序，只记录 fingerprint，不生成稳定 breakpoint。缓存命中、fingerprint、Plan 和 usage 都不是业务事实，也不得改变 Processed Context。

Cache Plan 是 preflight metadata，只能读取上一已完成 Attempt 的可靠 cache usage。当前 Attempt 的 usage 在 postflight 追加。追加 usage 不得修改 Manifest、fingerprint、breakpoint、Frozen Provider Request 或业务状态。

Cache Planner 必须根据 Provider/模型声明的最小可缓存 token、最大断点数和支持情况确定性选择 breakpoint 计划。当前架构只在 Agent Attempt 保存计划和诊断，固定记录 `hints_applied=false`，不把 breakpoint 映射为 wire 标记，也不提供“移除缓存提示后重试”路径。Planner 不能重排、合并、截断、删除或生成 Prompt 段。Planner 抛错时，Runtime 以 `cache_planner_failed`、当前 fingerprint version、原段 fingerprint 和空 Manifest 降级，仍发送同一 Frozen Provider Request，不得终结 Step。

### 9.5 Context Build Preview

`PreviewContextBuild` 读取 Full Context、Override、`pending_seq_high_water`、配置摘要和 Registry 摘要，但不消费或虚拟追加 PendingMessage。它解析 Agent 当前 Model Reference 和对应 Profile，取得或计算 Work Context Snapshot，构造 RequestContextFrame，执行同一套 preflight estimate 和本地 Work Context 处理路径。响应返回 Full Context revision/high water、Work Context source/work revision、RequestContextFrame digest、目标 Model Reference、Profile ID/version/digest、Provider-neutral 段、来源映射、Projection Decision、token estimate、诊断和 Budget Plan。Preview 不创建 Frozen Sampling Round，不冻结 Provider Request，不调用 `BeginStep`、`PrepareModelAttempt`、Cache Planner、Provider 或 Capability，不修改活动 Work Context，也不写 Projection Decision。响应携带 `context_revision`、`context_high_water`、`pending_seq_high_water`、`config_digest` 和 `registry_digest`；客户端必须在任一输入水位、Work source digest 或配置/Registry/Profile/Manifest 摘要变化时标记 Preview 已过期。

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

`SetContextOverride` 使用 `turn_group_id + target_kind + target_key` 精确选择整个 TurnGroup、单个 ContextItem、Assistant `part_id` 或 `call_id`，支持 `replace` 和 `append_note`。Store 验证 selector 属于该 Group，并以目标来源集合摘要防止把旧 Override 套到变化后的来源。同一来源原子不能同时被多个 Override 覆盖；覆盖范围相交时返回 `CONTEXT_OVERRIDE_OVERLAP`。用户可以更新正文或删除 Override，但不能原地改变 selector。Override 先于 Work Context 派生和本地 Projection 应用；审计视图必须同时显示原事实、selector 和 Override。

用户也可以修改未锁定 TurnGroup 的 `visible`。Store 必须对 Group 中所有 ContextItem 写入相同值。`kind=compaction` 的 Group 必须保持可见。修改正文、Override 或可见性都必须递增 Session Context revision。

修改只影响之后的 Work Context 派生。用户编辑是主动改变 Full Context 来源正文、可见性或顺序语义的入口。提交必须递增 `context_revision`，定位首个受影响来源，并使该来源之后的旧 Work Context Snapshot、Processed Context、Projection Decision 和 Cache metadata 不再用于新请求。旧 ModelAttempt、Result、Artifact、Processed Context 和摘要保持不变。系统不承诺复现修改前的逐字 Prompt。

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

1. Context Engine 固定 Full Context、当前 Work Context Snapshot 和 ContextOverride。
2. Context Engine 从 Full Context 末尾选择 Preserved Segment，并确定不拆分 TurnGroup 的 Compaction prefix。
3. Compactor 在事务外总结绑定 Full Context source digest 和 Work Context digest 的前缀。
4. Context Engine 记录 Full Context revision/high water、Work Context digest 和来源摘要。
6. Store 再次验证 revision 和高水位。
7. Store 创建 Compaction Message 和 ContextItem。
8. Store 在 Compaction 之后复制 Preserved Segment。
9. Store 递增 Full Context `context_revision`，并使旧 Work Context Snapshot 失效。

Context Engine 按完整 TurnGroup 从末尾向前选择 Preserved Segment。Universal TEL 的 `safe` 值用于 `preservedSegmentTokens` 软预算；`preservedSegmentBytes` 只作为明确的 UTF-8 byte 边界规则保留。byte 或 TEL 计数不得记录为 Provider exact token usage。一个完整 TurnGroup 可以超过软预算。边界不得拆开 TurnGroup。

Preserved Segment 已覆盖全部默认 Work Context 历史时，Context Engine 不调用 Compactor，也不创建空 Compaction。手动和 Automatic Compaction 返回无变化成功并保留当前 Work Context。Compact Fork 只复制 Preserved Segment。最终 RequestContextFrame 已知超过模型限制时，Context Build 返回 `MODEL_CONTEXT_LIMIT`。

摘要必须保留当前目标、用户约束、已完成工作、未完成工作、关键对象 ID、路径、错误、Call outcome、`outcome_unknown` 和下一步。Message、已有 Compaction、TurnGroup 和 ContextOverride 复制并映射。Result 和 Artifact 保留引用。Projection Decision 不复制。

Compactor 使用 `roles.compactor` 和普通 Model Gateway。每个摘要 Provider 请求创建 `kind=compaction` ModelAttempt。请求只包含摘要指令、Full Context source digest、Work Context digest 和旧前缀，不包含 Agent Capability Definition 或 Tool。编译完成后必须以 `prompt-frame-budget-v2` 对完整 Provider-visible request 再做 TEL preflight；超限时以 `COMPACTION_FAILED` 结束，不递归启动另一轮 Compaction。Model Gateway 不解析该请求中的 Tool block。

Compactor 只接受非空纯文本，并把 `summaryMaxTokens` 作为 Provider 输出上限。Provider 返回可靠 usage 且确认超限时，Compactor 返回 `COMPACTION_FAILED`。空摘要或 Provider 失败也返回该错误。Compactor 不得截断摘要后提交。

revision 冲突时，Store 不写摘要。调用者可以重新构建。

旧 ContextItem 不删除。最近 Compaction 之前的项在当前 Session 中锁定。

手动 `compact_before(pivot)` 把 pivot TurnGroup 之前的当前有效前缀交给 Compactor，并把 pivot 到最新 Group 固定为 Preserved Segment。pivot 必须是未锁定、已完成 Group 的起点。pivot 之前没有可总结前缀时返回无变化成功。当前架构不实现 `compact_from`。

### 12.2 Automatic Compaction

Automatic Compaction 由当前逻辑请求的 preflight token estimate 触发，不要求上一 ModelAttempt 的 usage 存在。Runtime 在 `BeginStep` 前取得 preparation lock，取得或创建 Work Context Snapshot，并先以空 Context 的 Frozen invocation 估算 system、Profile、Catalog、Skill instruction、Tool Schema、PTC contract、sampling 和 Provider-visible options 等固定开销，再把剩余空间交给 Work Context projection。局部转换后仍超过阈值时创建 `operation_purpose=automatic` 的 Compaction operation。Compaction 成功后递增 Full Context revision，重建 Work Context，再开始 Agent preparation。

最终 Model Compiler 生成完整 Frozen Model Invocation 后，Runtime 必须以 `prompt-frame-budget-v2` 对 `providerVisibleRequestDocument()` 的 canonical JSON 再做一次 full-request TEL preflight。该文档覆盖 Model Reference、system、messages/prompt、完整 Tool description/schema、Tool choice、reasoning state、response schema、sampling、Provider-visible options 和 PTC 配置，而不是只累加 PromptFrame segment。`expected` 只用于诊断，`safe` 与 context window 减去 output reserve/safety margin 的结果决定 admission。最终超限不得 dispatch。

上一 Provider 请求的可靠 usage 仍必须保存并用于 postflight 诊断和 estimator 校准，但不得替代本次 preflight。estimate 为 `estimated|unknown` 时，Plan 必须标记 `budgetVerified=false`；不得用 byte 或字符数伪装可靠 token。最终已知超过模型限制时，Runtime 返回 `MODEL_CONTEXT_LIMIT`，不得发送请求。

### 12.3 Reactive Compaction

Provider 返回 `MODEL_CONTEXT_LIMIT` 时，Runtime 只在以下条件全部满足时尝试 Reactive Compaction：

- Provider 尚未返回任何 text、Tool 或其他内容事件。
- 当前 Step 没有 Call。
- `reactive_compaction_attempted=0`。
- 请求未取消。

Runtime 保留被拒绝请求的 Frozen Work Context、Processed Context 和 Frozen Provider Request。它以 Frozen Compaction Operation Source 从 Full Context 执行一次完整 Compaction。Store 原子提交 Compaction、Preserved Segment 和 Reactive 尝试标记。Runtime 再从新的 Full Context 重建 Work Context，为同一 Step 创建新的 Full Context Source View、Frozen Sampling Round、Processed Context、Prepared Model Attempt 和 `reason=reactive_compaction` ModelAttempt。新 preparation 使用新的 Full Context revision、Work Context digest、RequestContextFrame digest、Projection、Request/preparation digest、Provider-visible fingerprint 和 Cache Plan。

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
  | { readonly kind: 'tool_call'; readonly providerCallId: string; readonly toolOrdinal: number; readonly toolName: string; readonly input: unknown }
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

只有 Step 当前活动且 `state=RUNNING` 的 `kind=agent` ModelAttempt 可以通过 Agent stream gate；物理 `STREAMING` 只保留为兼容写列。旧 Attempt、重复 sequence、终态后的事件、不匹配的 Provider Call ID 和不匹配的 Tool ordinal 只写诊断。它们不得追加 Message、创建 Call、关闭 Partition 或改变状态。

首个 text、thinking 或 Tool part 到达时，Store 以 CAS 写入 `content_started_at`。从该时刻开始，该 Attempt 禁止透明 retry 和 fallback。创建任何 Call 后也禁止该路径。Provider retry、fallback 和 Reactive Compaction retry 都必须先终结当前 Attempt，再通过第 5 节的 preparation 路径创建更高 ordinal 的新 ModelAttempt。

`provider_retry` 创建新的 ModelAttempt，并复用上一 Attempt 的 Prepared Model Attempt、Work Context、Processed Context、RequestContextFrame、Profile、Frozen Provider Request、Prefix Manifest、Cache Plan 和全部 preparation digest。它可以重建 Transport Envelope，但不得重新执行 token estimate、`snip` 或 `microcompact`。`kind=agent` 的 `fallback` 复用同一 Frozen Sampling Round 的 Full Context Source View、revision/high water、Pending 输入、Attempt Schema Manifest、配置和 Routing Plan；`kind=compaction` 的 `fallback` 复用同一 Frozen Compaction Operation Source。两者都为目标模型创建 sibling Prepared Model Attempt。Sibling 可以重新执行适用的目标 Profile Work Context 派生、Projection、Budget、Context Strategy、Tool Materialization、Request 和 Cache Plan，但不得共享可变对象或修改来源 Attempt；不得吸收派发后发生的 Context 编辑、PendingMessage、Loaded 集合、配置或 Compaction selection。

Fallback 按适用 Frozen Sampling Round 或 Frozen Compaction Operation Source 中固定的唯一目标列表串行 preparation。Runtime 每次只构造一个 sibling。目标 preparation 失败必须记录目标和枚举诊断，再按 Routing Plan 进入下一目标。它不得并行构造多个大型 sibling，也不得因某个目标失败而修改来源或已经完成的 sibling metadata。

普通文本只产生 `stream.delta`。它不得触发 Capability。

Model Gateway 在 `tool_end` 后通过紧随其后的 `tool_call` 交付完整 block 和 Attempt Schema Manifest。Provider 没有单独发送 input-end 时，Adapter 必须在完整 `tool_call` 前生成等价的 `tool_end`。Call Coordinator 只有在两个事件都已到达后才创建 Call，不等待 `stream_end`，也不读取此后变化的 Loaded Capabilities。

### 13.1 Compaction

`kind=compaction` ModelAttempt 使用 input-only Frozen Compaction Operation Source、target-specific Prepared Model Attempt、Full/Work Context digest、Model Harness Profile resolver、Provider Adapter、状态、retry/fallback 和 usage 归一化。它不通过 Agent stream gate，不加载 Attempt Schema Manifest，也不产生 Tool Call。`provider_retry` 复用 Prepared Model Attempt。fallback 只能从同一 Operation Source 固定的 purpose、Full Context revision/high-water、Full/Work source、Projection、Prefix digest、Preserved Segment selection、有效 `roles.compactor`、配置和 Routing/Fallback Plan 创建目标 Profile sibling，不得重读 live Context 或配置。Store 只保存 preparation metadata/digest。

## 14. 模型流结束

`stream_end` 到达后，Runtime：

1. 验证事件属于当前活动 ModelAttempt，并等待全部已知 Tool ordinal 写入 `call|incomplete` 顺序账本。
2. 关闭当前开放分区。
3. 保存包含有序 `text`、`thinking` 和已形成 Call 的 `tool_use` part 的最终 Assistant Message。`disposition=incomplete` 不生成 `tool_use` part。存在 Call 时只创建不含 ContextItem 的 `OPEN` TurnGroup；没有 Call 时创建单项 `COMPLETE` TurnGroup 和 ContextItem。
4. 把 ModelAttempt 设为 `state=TERMINAL`、`outcome=success`，保存可靠 Provider usage 和缓存 usage 诊断。
5. 设置 `steps.stream_closed=1`。
6. 没有 Call 时完成 TurnGroup 和 Step。
7. 有 Call 时把 Step 设为 `state=WAITING`，并把 Run 设为 `WAITING`；Yield 时一次性写入 Assistant 与 Result ContextItem、设置根 Call 的 `yielded_at` 并完成 TurnGroup。

如果所有 Call 已经 `state=TERMINAL`，Store 可以立即 Yield。

普通 Call 的 validation error、Adapter 错误、非零退出、超时或 Result normalizer 错误都形成规范化 Result。它们不改变已经 `state=TERMINAL` 的 ModelAttempt，也不把 Step 或 Run 设为失败。Store 等待本 Step 的全部 Call 都进入 `state=TERMINAL`，再按 `call_ordinal` 整批 Yield 成功和失败 Result，并设置 `yielded_at`。

如果 Assistant 没有 Call，且没有新 PendingMessage，Run 进入 `state=TERMINAL`、`outcome=success`。存在新 PendingMessage 时，Run 回到 `READY`。

## 15. 模型流失败

Model Gateway 返回错误时，Runtime 先判断第 12.3 节的 Reactive Compaction 条件。不满足条件或恢复尝试失败时，Runtime 才按普通模型流失败处理。

Provider 尚未返回任何模型内容并且当前 Attempt 没有 Call 时，Runtime 可以依据显式 retry/fallback 配置终结当前 Attempt，再准备新的 ModelAttempt。收到任意 text、thinking 或 Tool part 后禁止该路径。Prompt 大小错误优先按第 12.3 节判断 Reactive Compaction。

最终失败处理先等待此前所有 Tool ordinal 进入顺序账本。Store 在一个事务中把当前 ModelAttempt 设为 `state=TERMINAL`、`outcome=failed`，关闭开放分区，为 `state=WAITING`、`wait_reason=policy_review` 的 Call 写 `auto_review_passed=false`，为 `state=WAITING`、`QUEUED` 的 Call 创建取消 Result，并为 `state=RUNNING` 的 Call 创建 interrupted Result。Store 按需设置 `outcome_unknown=true`。事务提交后，Runtime 取消进程内 Auto Review 和执行中的 Adapter。`ActiveExecutionLease` 必须保留到 Adapter Promise settled 或 Worker 进程退出。

Attempt 已输出部分 text 或 thinking 时，Store 保存带 `incomplete=true` 和 `attempt_id` 的不可直接改写 Assistant Message。没有 Call 时，该 Message 使用单项 `COMPLETE` TurnGroup 和 ContextItem。Attempt 已创建 Call 时，Store 等全部 Call 达到 `state=TERMINAL`，再按 `call_ordinal` 创建 Failed Attempt Side-Effect Ledger Message、`side_effect_ledger` TurnGroup 和可见单项 ContextItem。Ledger 的 `structured_json` 保存 Call selector、outcome、`outcome_unknown`、错误、Result/Artifact ID 和部分 Assistant Message ID；它不创建孤立 Result ContextItem，也不设置失败 Call 的 `yielded_at`。Message、Group 和 ContextItem 以 `attempt_id` 一起幂等创建，并与 Step、Run 设为 `state=TERMINAL`、`outcome=failed` 位于同一事务。

事务提交后，Runtime 取消模型和执行中 Adapter。Claim Coordinator 等到底层 Adapter Promise settled 或 Worker 进程退出后，再释放这些执行中 Call 的 `ActiveExecutionLease`，并唤醒两个调度器。失败 Step 不执行正常 Yield，也不创建 retry 或 continuation 模型请求。没有 Call 时不创建空 Ledger。

新 PendingMessage 保留。失败事务提交时已经存在未消费 PendingMessage，则按 06 分册的终结规则创建只承接这些消息的新 `READY` Run；否则，后续用户 Message 入队时创建新 Run。该路径不复制失败 Run 的目标或 Step pending 标记，也不恢复失败 Step。

## 16. Provider-hosted PTC in Model Runtime

PTC 使用当前 ModelAttempt 的冻结输入，不创建独立 Agent、Run、Step 或 Context 流。Model Compiler 先按 canonical order materialize `programmatic_tool_run` 和当前 Attempt 的 Capability schemas；Model Gateway 再根据 resolved Provider Adapter 判断是否可以 lower 到 Provider-native PTC。

当前 OpenAI lowering 是：Lens `programmatic_tool_run` -> `programmatic_tool_calling`，概念输入 `program` + Frozen `capabilityIds` -> Provider `code`/`fingerprint`，program output -> Provider `result`/`status`。Model Gateway 要求 `code` 和 `fingerprint` 都是 string，丢弃 `fingerprint`，把 `code` 归一化为 `program`，并注入 Frozen `capabilityIds`。Provider-native Call、caller metadata 和 result 由 Model Gateway 归一化为统一 `tool-call`/`tool-result`，再由 AgentRuntime 的普通 Call coordinator 处理。Root program 和全部 nested bridge execution 必须在同一次 Provider request 内完成；Lens 不发送 hosted-program continuation。

PTC bridge 的每个 nested request 必须携带 Provider parent Call ID，并重新查找当前 Attempt Schema Manifest、验证目标输入、计算 Effect/Concurrency、写 nested Call，然后通过 DirectCallRuntime 派发。PTC bridge 不暴露 Store、Adapter、文件系统或凭据。`programmatic_tool_run` 与 `capability_search` 不作为 nested callee；`maxToolCalls` 超限返回规范化失败结果。

Provider-hosted PTC 的中间 Result 不进入 `AgentIr` 或 Work Context。只有根 PTC Result 在全部 nested Call 完成后按 `call_ordinal` Yield，作为下一次独立 ModelAttempt 输入的一个 Result。任何后续 Provider 请求都必须创建新 ModelAttempt；Provider retry 继续使用相同冻结 Manifest，fallback 不扩大 Manifest。进程重启后只有普通 Call/Result Recovery，不存在 hosted program continuation 可恢复。
