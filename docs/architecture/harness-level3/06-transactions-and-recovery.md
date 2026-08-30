<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# 06 事务与恢复

状态：设计参考，不是当前执行基线。实际执行行为以项目源码、migration、配置、脚本和可复核运行结果为准。

本册定义 Canonical State 的 Store Command、提交顺序、有序分区、Yield、Cancel 和 Recovery。

本册的生命周期叙述使用 canonical `state`/`outcome`。Migration 008 起 Store 只以 canonical 字段作为业务 authority，canonical-to-legacy trigger 维护 version 1 至 version 6 transition column shadow；文中出现 `MODEL_STREAMING`、`WAITING_CALLS`、`WAITING_REVIEW`、`WAITING_USER`、`EXECUTING`、`COMPLETED` 或 `YIELDED` 时，除非明确标注为物理兼容列，均不得驱动 guard、查询或状态迁移。Call 终态 statement 必须同时 seed 旧 `state='COMPLETED'` 与 outcome，以满足 trigger 运行前的旧 CHECK。

## 1. Store Command 执行器

Store Actor 使用一个 FIFO 队列和一个 SQLite 写连接。

每个 Command 按以下顺序执行：

1. 校验 Command Schema。
2. 开始短事务。
3. 按固定顺序读取对象。
4. 校验状态、revision 和关系。
5. 写业务状态。
6. 任一分页 item 的 wire 表示变化时，递增所有受影响的 `collection_revisions` 行。
7. 客户端可见状态变化时递增 `instance_state.state_revision`。
8. 提交事务。
9. 按提交顺序更新 revision mirror，并把唯一 `entity.changed` 入队。
10. 返回提交结果。
11. 触发提交后动作。

步骤 9 的事件入队或步骤 11 失败时，Store 不回滚已提交事务。入队失败必须记录诊断。Store Actor 仍须先完成步骤 9，再处理下一个 Command。因此，成功入队的 `entity.changed` 顺序与 `state_revision` 提交顺序一致。

`CacheProjectionDecisions` 和 `ResetProjectionDecisions` 是步骤 7 和步骤 9 的例外。它们只递增独立 Projection collection revision，不递增 `state_revision`，也不发布业务 `entity.changed`。Store 仍在同一写队列中串行提交这些 Command。

Store Command 不执行：

- Model Request。
- Worker 或 Adapter。
- Compaction。
- 配置文件解析。
- Artifact 大文件写入。
- 日志接收器 I/O。

## 2. Command 分类

Command Catalog 不固定数量。核心 Command 分为：

| 分类 | Command |
|---|---|
| Project/Workspace/Task/Agent | `CreateProject`、`CreateWorkspace`、`UpdateWorkspace`、`DeleteWorkspace`、`CreateSession`、`CreateSessionAgent`、`CreateTask`、`CreateAgent`、`CreateSubagent`、`ForkAgentContext`、`ArchiveProject`、`RestoreProject`、`ArchiveSession`、`RestoreSession`、`ArchiveTask`、`RestoreTask`、`PurgeArchivedTask`、`RetryFailedRun` |
| Message/Context | `EnqueueMessage`、`BroadcastMessage`、`EditContext`、`SetContextOverride`、`DeleteContextOverride`、`SetContextVisibility`、`ReorderContext`、`ResetProjectionDecisions`、`CacheProjectionDecisions`、`CommitCompaction`、`CommitReactiveCompaction` |
| Capability | `RefreshAgentCapabilities`、`LoadAgentCapabilities`、`UnloadAgentCapabilities` |
| Run/Step/Attempt | `BeginStep`、`PrepareModelAttempt`、`PrepareOperationModelAttempt`、`StartModelAttempt`、`MarkAttemptContentStarted`、`CompleteCompactionAttempt`、`CloseModelStream`、`FailModelStream`、`FailOperationModelAttempt`、`FailStepPreparation`、`FailAutomaticCompactionRun` |
| Call | `CreateStreamCall`、`RecordIncompleteToolOrdinal`、`CompleteAutoReviewPolicy`、`ApproveCall`、`RejectCall`、`StartCallExecution`、`CompleteCall` |
| Result | `YieldStepResults`、`IncludeResult` |
| Direct | `LookupDirectCallRequest`、`CreateDirectCall` |
| Frontend ingress | `LookupFrontendRequest`、CORE-10 至 CORE-12 的业务 Command 和 response replay 写入 |
| Control | `CancelCall`、`CancelRun`、`FinalizeShutdown`、`RecoverRuntime` |
| Maintenance | migration、Artifact 清理和 Snapshot 维护 |

v1 不允许替换 Store Port。核心 Store 不在事务内执行外部 callback。

## 3. 读取顺序

Command 同时修改多个对象时，按以下顺序读取：

1. Project 和其 Workspace。
2. Task。
3. aggregate Session。
4. Agent。
5. AgentSession。
6. Run。
7. Step。
8. ModelAttempt 和 Attempt Capability Schema。
9. CallPartition。
10. Call。
11. Result 和 Artifact。
12. Message、PendingMessage、TurnGroup、ContextItem、ContextOverride 和 Projection Decision。

统一顺序减少逻辑死锁和状态遗漏。SQLite 仍只有一个写事务。

## 4. Project、Task、Session 与 Agent Command

`CreateProject` 接受名称和一个或多个初始 Workspace 路径。HTTP 入口先调用 Executor 校验路径，并由 Project Registry 保存 `initial_workspace_paths`；Store bootstrap 在数据库首次初始化时创建 Project 默认 Workspace 和 `workspace_paths`，之后 SQLite Workspace 记录是事实来源。Store 生成 `project_id`，并把 `root` 固定为 `.`；客户端不能把 `Project.root` 当作工作目录。`create_if_missing` 发生在 Store transaction 之前，因此后续 Registry 或 Store 失败时已创建的空目录可能保留。

`CreateWorkspace`、`UpdateWorkspace` 和 `DeleteWorkspace` 都是 Project-scoped Store Command。创建/更新只接受 Executor 已解析的绝对目录；更新使用 Workspace revision CAS 并要求没有活动 Agent；删除还要求 Workspace 非默认、空闲且没有 Agent 绑定。创建新 Workspace 可以在同一事务中把 Project 默认 Workspace 切换为该 Workspace，但切换前旧默认 Workspace 必须没有活动 Agent 或 Direct Call；既有 Agent 不因默认值变化而自动改绑。

`CreateSession` 接受已有 Task、标题、模型默认值、Policy 预设、可选 Workspace、可选初始 system Prompt 和可选首条 user Message。Store 在一个事务中创建 aggregate Session、Root Agent、该 Agent 的 AgentSession、Assignment、可选初始 Context、首条 Message/PendingMessage 和 `READY` Run，并设置 `initial_step_pending=true`。`initial_prompt` 只进入 system Context；`initial_message` 只进入 PendingMessage，由首个 `BeginStep` 消费。未指定 Workspace 时 Root Agent 绑定 Project 默认 Workspace。响应同时返回 aggregate Session、Root Agent、Assignment、内部 AgentSession 和 Run。

`CreateSessionAgent` 当前要求 `parent_agent_id`。Store 验证 Parent 属于目标 aggregate Session，再在一个事务中创建 Subagent、独立 AgentSession、Assignment、可选初始 Context 和 `READY` Run。它复用 Parent 的 aggregate Session。

### 4.1 `CreateTask`

输入：title。

事务写入 Task。Task 的 `agent_seq_high_water` 初始为 0。

### 4.2 `CreateAgent`

输入：Task、名称、模型、推理强度、Policy 预设、可选同 Project Workspace 和已解析 Assigned/Loaded Capability 集合。

事务必须：

1. 验证 Task。
2. 递增 `agent_seq_high_water`。
3. 创建 Root Agent。
4. 创建唯一 AgentSession。
5. 验证或选择 Project Workspace，并写入 Agent 的 `workspace_id`。
6. 写 Assigned Capabilities 和 eager Loaded Capabilities。
7. 创建初始 Message 和 ContextItem。
8. 正式 Session 创建请求可以创建 `READY` Run，并在响应中返回 Run。

空的可选初始内容不得创建空 Message。

SES-02 的 HTTP 入口必须先在同一 Store 写事务内按 `(client_id, route, request_id)` 查询 `frontend_ingress_requests`。请求摘要覆盖已验证的 client ID、稳定 Route template、Task ID 和完整 body。相同键和摘要直接返回已保存的完整创建响应；相同键绑定不同摘要时返回 `SESSION_REQUEST_KEY_CONFLICT`。首次请求必须把 aggregate Session、Root Agent、AgentSession、Assignment、可选初始 Message/PendingMessage、`READY` Run 和 replay 行一起提交。事务外只在首次提交后 kick Root Agent。崩溃不能留下“Session 已创建但 replay 未登记”的中间状态。

### 4.3 `CreateSubagent`

Compaction 或 Context 复制计划必须在事务前准备。输入包含 Parent revision、Parent Full Context revision/high-water、Work Context source digest 和完整复制计划。

`fork_context=none` 且 `initial_prompt` 和 `initial_message` 都为空时，Store 返回 `SUBAGENT_INPUT_REQUIRED`。Store 不得只依赖事务前校验。

事务必须：

1. 验证 Parent 和 Task。
2. 验证 Parent revision。
3. 验证 Context revision 和 high-water。
4. 递增 Task Agent 顺序号。
5. 创建 Subagent 和独立 AgentSession，并复用 Parent 的 aggregate Session。
6. 从 Parent 解析并写入相同的 Workspace ID；请求不得覆盖。
7. 写复制后的 Message、TurnGroup 和 ContextOverride。
8. 写 Result 和 Artifact 引用 ContextItem。
9. 写 Assigned 和 Loaded Capability 副本。
10. 把 `initial_prompt` 写入初始 Context。
11. 把非空 `initial_message` 写入 PendingMessage。
12. 创建 `READY` Run，并设置 `initial_step_pending=true`。

Compact Fork 的缓存输出只作为输入。Store 不写 Parent Compaction。

CORE-10 的 HTTP 入口在同一事务中先查询 `frontend_ingress_requests`。相同摘要直接返回 `response_json`。首次请求执行以上创建步骤，并在提交前写入完整响应。摘要冲突必须回滚。CORE-11 和 CORE-12 使用相同事务边界。重放不得再次改变 Agent 拓扑、Message、PendingMessage 或 Run。

AgentSession 不保存 `current_run_id`。创建 Run 前，Store 必须依赖 `idx_one_live_run_per_session` 查询并约束唯一非终态 Run；创建 `READY` Run 的事务返回其 `run_id`。

### 4.4 `ForkAgentContext`

输入包含源 Agent、所选 ContextItem、源 revisions 和复制计划。

事务创建新 Agent 和 Session。Root 源创建 Root。Subagent 源创建相同 Parent 的兄弟 Agent。

Message、TurnGroup 和适用 ContextOverride 必须复制并重映射。Result 和 Artifact 只复制 ContextItem 引用。Projection Decision 不复制。

### 4.5 `ArchiveTask`、`RestoreTask` 与 `PurgeArchivedTask`

`ArchiveTask` 输入包含 Task ID、`expected_revision` 和可选 `purge_after`。Store 必须验证 Task 中没有非终态 Run、Step、ModelAttempt 或 Call。事务设置归档字段，并递增 Task revision 和 `state_revision`。

`RestoreTask` 只接受尚未清理的归档 Task。事务清除归档字段，并递增两个 revision。

`ArchiveSession` 必须验证该 aggregate Session 下没有非终态 Run、ModelAttempt、Call 或 PendingMessage。事务设置 Session 归档字段，并递增 Session revision、Task Session collection revision 和 `state_revision`。归档后拒绝 Agent、Capability、Context、Run、Step、Attempt、Call、Compaction 和标题写入。`RestoreSession` 只允许所属 Task 和 Project 活动，并清除 Session 归档字段。

`ArchiveProject` 必须验证没有活动 Task 和运行对象。它只更新 Project 自身，不级联归档 Task 或 Session。`RestoreProject` 只清除 Project 归档字段。

`PurgeArchivedTask` 的文件扫描和引用计划在事务前准备。Store 在事务中重新验证 Task revision、终态条件、跨 Task Result/Artifact 引用和清理计划摘要。任一冲突返回 `PURGE_REFERENCE_CONFLICT`。成功事务必须按 03 分册第 14 节的叶到根顺序删除 Task 图、owner-scoped collection revision 和无引用 metadata。它不得依赖 Task 顶层 cascade 穿过自引用 `RESTRICT`。事务递增 `state_revision` 和仍存在的受影响全局集合 revision。提交后 Artifact 清理任务删除文件。文件删除失败不回滚数据库事务。

后台 cycle 与 MAINT-01 手动 cycle 使用同一个进程内互斥边界。并发请求不得排队触发第二次清理；它返回 `skipped_running=true`。成功响应可以返回被清理的 Task ID 和删除文件数量，但 Artifact 路径只在进程内传给文件协调器，不能进入 HTTP 响应或结构化日志。

### 4.6 `FailAutomaticCompactionRun` 与 `RetryFailedRun`

`FailAutomaticCompactionRun` 只处理 Compaction Attempt 已经 `state=TERMINAL`、`outcome=success` 后的 Context CAS 或 `CommitCompaction` 提交失败。Provider、输出校验和 retry/fallback 耗尽由 `FailOperationModelAttempt(disposition=final)` 处理。输入包含 `operation_id`、已完成 Attempt ID、关联 Run ID、Run revision 和错误。Store 验证 operation 的 `operation_purpose=automatic`、Attempt 是该 operation 当前的成功终态 Attempt，并把关联 `state=READY` Run 设为 `state=TERMINAL`、`outcome=failed`、`error_code=COMPACTION_FAILED`。PendingMessage、Run 目标 Message 和两个 Step pending 标记保持不变。重复或竞争请求只能返回已有终态。

`RetryFailedRun` 只接受同一 Agent 最近一个 `error_code=COMPACTION_FAILED` 的 `state=TERMINAL`、`outcome=failed` Run。Store 必须验证失败 Run revision、没有非终态 Run、该失败 Run 尚无 retry，并且 Session 仍有 PendingMessage 或失败 Run 至少一个 Step pending 标记为 true。成功事务创建新 `state=READY` Run，设置 `retry_of_run_id`，并复制失败 Run 的 `goal_message_ids_json` 和两个标记。该 Command 不创建、复制或消费 Message。

### 4.7 `EnsurePendingRunAfterTerminal`

除 `error_code=COMPACTION_FAILED` 外，任何 Store Command 把 Session 的唯一非终态 Run 改为终态时，都必须在同一事务中查询该 Session 的 PendingMessage。仍有 PendingMessage 时，Store 创建新的 `READY` Run，其 `goal_message_ids_json=[]`、`initial_step_pending=false`、`tool_continuation_pending=false`。新 Run 只承接未消费消息，不复制旧 Run 的目标、Step、Attempt 或 Call，也不设置 `retry_of_run_id`。因此该动作不是 retry。`FailStepPreparation`、最终 `FailModelStream`、`CancelRun`、`FinalizeShutdown` 和 `RecoverRuntime` 都必须执行这项规则。shutdown 期间 Scheduler 已停止，新 Run 不会在关闭过程中启动。

Automatic Compaction 的 `COMPACTION_FAILED` 必须保留原 Run、PendingMessage、目标和两个标记，并等待 `RetryFailedRun`。Store 不得为它自动创建后继 Run。

### 4.8 `UpdateTask` 与 `UpdateAgent`

`UpdateTask` 验证 Task revision、Task 活动状态和 Project 活动状态，再修改标题并递增 Task revision。`UpdateAgent` 验证 Agent revision、Task/Project/aggregate Session 活动状态和不存在非终态 Run，再原子写入最终 name、Model Reference、reasoning effort、Policy preset 与可选 Workspace。Workspace 必须属于同一 Project；显式 `null` 解析并保存当前 Project 默认 Workspace ID。配置、Profile、Policy preset 和 Workspace 路径校验在 Store transaction 前完成；Store 仍验证最终字段非空和运行状态。

## 5. Message 与 Context Command

### 5.1 `EnqueueMessage`

用户 HTTP 入口必须传入 `client_id`、Idempotency-Key 和覆盖目标 Agent 与正文的版本化 wire 请求摘要。Store 首先按 `(client_id, client_request_id)` 查询 `message_ingress_requests`。相同键和摘要直接从该行返回原 `message_id`、`pending_seq` 和 `run_id`。相同键绑定不同摘要时返回 `MESSAGE_REQUEST_KEY_CONFLICT`。重放不要求原 PendingMessage 仍存在。

事务必须：

1. 验证目标 Agent 和 Session。
2. 创建属于目标 Agent 的 Message。
3. 递增 `pending_seq_high_water`。
4. 创建 PendingMessage。
5. 通过 Session ID 查询并复用唯一非终态 Run，或创建 `READY` Run。
6. 写入包含原响应字段的 `message_ingress_requests` 行。

以上步骤位于同一事务。该入口不使用 Agent revision CAS。Store 仍须验证目标存在且 Task 未归档。响应和 `message_ingress_requests.run_id` 表示消息入队时复用或创建的 Run；如果该 Run 后来在消费消息前终结，幂等重放仍返回原响应，实际消费可以发生在 4.7 节创建的后继 Run。

### 5.2 PendingMessage control

`UpdatePendingMessage` 验证 PendingMessage revision 和 Message `origin=user`，再修改 Message 正文和 revision、PendingMessage revision、AgentSession `pending_revision`。`CancelPendingMessage` 删除尚未消费的 PendingMessage、递增 `pending_revision`，并保留原 Message 作为审计事实；如果它使没有 Step pending 标记的 `READY` Run 失去全部工作，Store 同时把该 Run 终结为 `outcome=cancelled`。

`ReorderPendingMessages` 验证 `expected_pending_revision`，并要求请求 ID 集合与当前 AgentSession PendingMessage 集合完全相同。Store 按请求顺序分配大于旧 `pending_seq_high_water` 的新序号，递增每个 PendingMessage revision、AgentSession `pending_revision` 和 high water。以上命令与 `BeginStep` 使用同一 Store 写入队列，因此消费、编辑、撤回和重排只有一个事务能够成功。

### 5.3 `BroadcastMessage`

Runtime 在事务前计算候选目标。Store 在事务中重新验证目标关系。

Store 为每个目标创建独立 Message 和 PendingMessage。Store 按目标 Session 查询并复用唯一非终态 Run。没有非终态 Run 时，Store 创建 `READY` Run。任一目标失败时，整个 Command 回滚。

### 5.4 `EditContext`

Store 查询最近 Compaction ordinal。目标位于该 ordinal 之前时，返回 `CONTEXT_LOCKED`。

Store 只能直接更新普通 Message 正文。结构化 Tool part、Compaction、Side-Effect Ledger、Result、Artifact 和 Call 必须保持事实不变。Store 必须验证完整 TurnGroup、递增被修改对象和 Session Context revision。

`SetContextOverride` 创建输入包含 `turn_group_id`、`target_kind=turn_group|context_item|message_part|call`、`target_key`、`replace|append_note` 正文和来源摘要。Store 在事务中验证 selector 属于该 Group，重新计算来源原子覆盖集和当前摘要，并与请求摘要比较。摘要失配返回 `CONTEXT_OVERRIDE_CONFLICT`。与既有 Override 覆盖范围相交时返回 `CONTEXT_OVERRIDE_OVERLAP`。

更新只能修改 mode 和正文，改变 selector 必须删除后重建。Store 验证 Override revision，并把当前来源摘要与该 Override 保存的 `source_digest` 比较。来源已经变化时返回 `CONTEXT_OVERRIDE_CONFLICT`。`DeleteContextOverride` 按 Override ID 和 revision 删除目标。`SetContextVisibility` 必须对完整 TurnGroup 原子更新，且不得隐藏 Compaction Group。三个 Command 都拒绝锁定或 `OPEN` Group。任何校验失败都不得写入或递增 Context revision。成功提交才递增 Context revision。

### 5.5 `ReorderContext`

Store 验证完整 TurnGroup ID 集、Group 内部顺序和最近 Compaction 边界。它使用临时 ordinal 处理唯一约束，再按 Group 写最终顺序。

`ResetProjectionDecisions` 删除指定未锁定 ContextItem 或整个 Session 的 Work Context Projection Decision，并递增 `agent:<agent_id>:projection-decisions` collection revision。它不得修改 Full Context item、ContextOverride 或 Compaction，也不得递增 Full Context `context_revision` 或 `state_revision`。

### 5.6 `CommitCompaction`

Compactor 在事务外返回摘要。

Command 输入包含已完成的 Compaction `attempt_id`、源 Full Context revision/high water、Work Context digest、Compaction 元数据和 Preserved Segment 复制计划。Store 从 Attempt 读取摘要正文，并重新检查 Attempt owner、Full/Work source、revision、高水位、对象归属和复制计划。Store 不接受调用方重复提交摘要正文。

匹配时，Store 在一个事务中：

1. 创建 Compaction Message、完整 TurnGroup 和 ContextItem。
2. 按源 ordinal 和 TurnGroup 复制 Preserved Segment。
3. 为 Message、已有 Compaction 和 ContextOverride 创建正文副本与新映射。
4. 为 Result 和 Artifact 创建指向原对象的 ContextItem。
5. 更新 Context ordinal 高水位。
6. 递增 Full Context `context_revision`，并使旧 Work Context Snapshot 失效。

冲突时，Store 不保存摘要。

### 5.7 `CommitReactiveCompaction`

Runtime 必须先取得 Context preparation lock 和当前 Model stream coordinator gate。Coordinator 在持有 gate 时验证 Provider 尚未返回任何内容事件。它持有 gate，直到 Command 提交或失败。

Command 使用 `CommitCompaction` 的输入，并增加原 Agent `step_id`、`agent_attempt_id`、预期 Step revision 和 Agent Attempt revision。Compaction Attempt 必须为绑定该 Step 的 `operation_purpose=reactive` 终态 Attempt。Store 必须：

1. 验证 Step 为 `state=RUNNING`（兼容列为 `MODEL_STREAMING`）。
2. 验证 Agent Attempt 是该 Step 当前的 `state=RUNNING` Attempt（兼容列为 `STREAMING`），且 `content_started_at IS NULL`。
3. 验证 `reactive_compaction_attempted=0`。
4. 验证 Attempt 没有 Call。
5. 验证 Full Context revision/high water、Work Context digest 和 Compaction source digest。
6. 追加 Compaction、Preserved Segment、TurnGroup 和 Override 映射。
7. 把当前 Agent Attempt 设为 `state=TERMINAL`、`outcome=failed`、`error_code=MODEL_CONTEXT_LIMIT`。
8. 设置 `reactive_compaction_attempted=1`。
9. 递增 Step revision 和 Full Context `context_revision`，并使旧 Work Context Snapshot 失效。

以上写入必须位于一个事务中。事务失败时，不得写入部分 Compaction 或尝试标记。事务提交后，Runtime 释放 coordinator gate，通过 `PrepareModelAttempt(reason=reactive_compaction)` 创建新 Attempt。它不得重试 Call。

## 6. Capability 刷新与加载

`RefreshAgentCapabilities` 只能由用户入口触发。

Registry 在事务前构造完整 Assignment 和 Catalog Entry。Store 比较 Agent revision，并确认 Agent 没有非终态 Run。然后 Store 在一个事务中替换 `agent_assigned_capabilities`，删除不再匹配的 Loaded 行，并加载全部 eager Definition。Agent 忙碌时，Store 返回 `AGENT_BUSY`。

`LoadAgentCapabilities` 验证每个 ID 和 Definition digest 位于当前 Assignment，再插入或复用 Loaded 行。`UnloadAgentCapabilities` 只允许删除 deferred Loaded 行。两者都递增 Agent revision，但不要求 Agent 空闲，因为已创建 ModelAttempt 绑定独立 Schema Manifest；变化只能由后续 `PrepareModelAttempt(reason=initial|reactive_compaction)` 读取，`provider_retry|fallback` 不读取。模型经 `capability_search` 加载时，Command 还必须验证 ID 来自该 Call 的确定性搜索结果。

`UpdateAgentPlan` 由 `update_plan` 和 `update_todo` 共用。Store 在一个写事务中验证 Agent 和 Task 未归档，upsert `agent_plans`，首次 revision 为 `0`、后续 revision 加一，同时递增 Agent revision。Plan 只出现在 Agent detail 和 Capability Result 中，不追加 ContextItem。

## 7. BeginStep

`BeginStep` 必须：

1. 验证 Run 为 `READY`。
2. 验证 Run 属于目标 Session，且是该 Session 唯一的非终态 Run。
3. 固定事务开始时的 PendingMessage 最大 `pending_seq`。
4. 按 FIFO 追加对应 Message ContextItem。
5. 删除已消费 PendingMessage。
6. 验证至少消费一条 PendingMessage，或 Run 至少一个 Step pending 标记为 true。
7. 把本次 Message ID 追加到 Run 的 `goal_message_ids_json`，并把累计列表保存为 Step 的固定目标快照。
8. 清除 Run 的两个 Step pending 标记。
9. 创建 `state=RUNNING` Step（兼容列为 `MODEL_STREAMING`），并保存按 `pending_seq` 排列的本次 Message ID。
10. 保存 Context revision 和高水位。
11. 把 Run 改为 `RUNNING`。

Agent Runtime 必须在调用 `BeginStep` 前取得 Context preparation lock，并在锁内取得或构造 Work Context、计算 preflight token estimate，按需执行本地 Work Context 转换和 LLM Compaction。提交后，Runtime 在同一把锁内固定 Full Context Source View、Work Context Snapshot、Frozen Sampling Round、构造 target-specific Prepared Model Attempt，并调用 `PrepareModelAttempt`。Attempt 提交后 Runtime 才释放锁。

### 7.1 `PrepareModelAttempt`

Runtime 在事务外完成 Full Context Source View、Work Context Snapshot、RequestContextFrame、preflight token estimate、Frozen Sampling Round、Profile 选择、Work Context Projection、Budget、Context Strategy、Processed Context、Manifest canonical order、Tool Materialization、Model compilation、Cache Plan 和 digest 计算。Command 输入只包含 Attempt metadata、完整 Attempt Schema 快照和预期 revisions，不包含完整 Prompt、Work Context 正文、Processed Context 正文或 Projection Decision candidates。Runtime 在进程内保留 Prepared Model Attempt 和本次实际使用的 Decision candidate batch。

`reason=initial|reactive_compaction` 时，Command 输入必须包含 Frozen Sampling Round 的 `source_digest`、Full/Work Context digest、RequestContextFrame digest、token estimate metadata、Agent IR digest、Profile ID/version/digest、`input_digest`、`provider_request_digest`、`preparation_digest`、Processed Context/Projection/Budget/Strategy metadata、Schema/Tool order digest、Prefix Manifest 和 `provider_cache_json`。Cache metadata 包含 Provider-visible fingerprint、Full/Work Context metadata、Segment stability、Prefix Barrier、prefix divergence、diagnostics、breakpoint 计划和 `hints_applied=false`。Command 不包含完整 Round、Agent IR、Profile、Work Context、Processed Context、Provider Request 或 Prepared Model Attempt。

所有新 Attempt 必须写 `preparation_metadata_version=2`。Store 不接受调用方创建 format 1 行。DDL 只为无损读取保留 format 1 表示。当前 `001-core.sql` 不执行旧数据库升级，也不创建 format 1 业务行。

`reason=provider_retry` 时，Command 必须逐字复制上一 Attempt 的全部 Work Context、RequestContextFrame、preparation 和 Cache metadata，不重新执行本地转换。`reason=fallback` 必须固定 `source_digest`、Full Context revision/high water、Work source digest、Pending 来源、配置快照摘要和 Schema Manifest，同时接受目标 Model Reference/Profile 的 Work Context 派生、Projection、Budget、Strategy、Tool Materialization、Request、Prefix/Cache metadata 和新 digest。Store 必须拒绝覆盖来源 Attempt 或复用不匹配的 target metadata。`reason=reactive_compaction` 必须使用 Compaction 提交后的 Full Context revision、新 Work Context、新 Context Source View 和新 Frozen Sampling Round `source_digest`。Store 不读取这期间新到达的 PendingMessage。

Store 必须：

1. 验证 Step 为 `state=RUNNING`（兼容列为 `MODEL_STREAMING`），且没有 `state=PREPARED` 或 `state=RUNNING` Attempt。
2. `initial` 和 `reactive_compaction` 验证 Session 当前 Full Context revision/high water、Work Context digest 和 RequestContextFrame digest 与输入一致；`provider_retry` 验证全部 Prepared Model Attempt metadata 与上一 Attempt 一致；`fallback` 验证 `source_digest`、固定 Full/Work 来源、Pending/配置和 Schema Manifest 与上一 Attempt 一致，不要求当前 Session 仍停留在旧 revision。
3. `initial` 和 `reactive_compaction` 相对于同一事务中读取的集合快照，验证每个 Definition 同时存在于 Assigned 和 Loaded 集合且 digest 匹配；`provider_retry` 和 `fallback` 验证 Definition 集与上一 Attempt 快照一致，不重新读取当前 Loaded 集合。
4. 验证 `capability_search` 位于 Manifest。
5. 递增 `attempt_ordinal_high_water`。
6. 创建 `state=PREPARED` ModelAttempt，保存全部 preparation metadata，并按 Manifest canonical order 写入包含实际 model surface 的 `attempt_capability_schemas`；提交后这些行不再依赖当前 Assigned/Loaded 集合。
`PrepareModelAttempt` 事务不得写 Projection Decision。Provider retry 和 fallback 不生成当前 Session 的 Decision candidate batch，也不用旧来源视图覆盖当前 Work Context Decision。Cache Plan metadata 随 Attempt 提交，但它不能驱动 Command admission、Policy、Call、Result 或 Recovery。

### 7.2 `CacheProjectionDecisions`

`PrepareModelAttempt(reason=initial|reactive_compaction)` 成功提交后，Runtime 可以在释放 Context preparation lock 前调用该 best-effort Command。输入包含 `attempt_id`、Attempt 的 Full/Work revision/high-water、Work source、RequestContextFrame、Builder 与 Projection digest，以及本次输入实际使用的 candidates。每个 candidate 包含 `anchor_context_item_id`、stage、`decision_key`、Full Context source digest、Work Context source digest、RequestContextFrame digest、`override_set_digest`、tokenizer/estimator ID/version、stage version、config digest 和 `decision_json`。

Store 在独立短事务中验证 Attempt 已存在、来源 metadata 与 Attempt 一致、每个 anchor 属于该 Session 并位于 Attempt high-water 内、键在批内唯一，然后按 `anchor_context_item_id + stage + decision_key` upsert。成功事务只递增 `agent:<agent_id>:projection-decisions` collection revision。任一 candidate 无效、约束冲突、Store busy 或写入失败时，Store 回滚整批缓存并返回诊断；它不得修改 Attempt、Step、Run、Context revision、`state_revision` 或输入摘要，也不得发布业务 `entity.changed`。Runtime 继续执行 `StartModelAttempt`。禁用 Decision 缓存时跳过该 Command。

### 7.3 `StartModelAttempt`

Runtime 在派发 Provider 前调用该 Command。Store 根据 Step 或 operation owner 验证 Attempt 是当前活动 Attempt，再以 revision CAS 把 `state=PREPARED -> state=RUNNING` 并写 `started_at`。只有赢得 CAS 的调用者可以发送请求。Provider 派发失败时，Agent Attempt 使用 `FailModelStream`。Compaction Attempt 使用 `FailOperationModelAttempt`。系统不得删除 Attempt。

### 7.4 `MarkAttemptContentStarted`

Model stream gate 在首个 text、thinking 或 Tool part 到达时调用该 Command。Store 只允许 Step 或 operation 当前的 `state=RUNNING` Attempt（兼容列为 `STREAMING`）在 `content_started_at IS NULL` 时写入时间。重复调用幂等返回当前值。终态、旧 Attempt 或 revision 不匹配时返回冲突，事件只能进入诊断。

### 7.5 `FailStepPreparation`

Prompt 构造失败、`PrepareModelAttempt` 返回错误，或 retry/fallback/Reactive Compaction 后无法创建下一 Attempt 时，Runtime 调用该 Command。输入包含 `step_id`、预期 Step/Run revision 和错误。

Store 必须在一个事务中验证 Step 为 `state=RUNNING`（兼容列为 `MODEL_STREAMING`）、没有 `state=PREPARED` 或 `state=RUNNING` Attempt，并且该 Step 没有需要形成 Ledger 的 Call，然后以 CAS 把 Step 和所属 Run 设为 `state=TERMINAL`、`outcome=failed`。已经由 `BeginStep` 消费并追加的 Message 和已提交 Compaction 保持不变；不得创建空 ModelAttempt 或 Side-Effect Ledger。竞争失败时调用方重新读取状态，不得覆盖终态。

### 7.6 Compaction ModelAttempt

`PrepareOperationModelAttempt` 为 Compaction 创建第一个或后续 Attempt。

输入必须包含 `attempt_kind=compaction`、`operation_id`、`operation_purpose`、owner ID、Model Reference、reason、Frozen Compaction Operation Source 的 `source_digest`、Profile ID/version/digest、全部 Request/preparation digest、Full Context revision/high water、Work Context digest、预算、Strategy、Prefix Manifest 和 Cache Plan metadata。输入不得包含 Capability Schema 或 Tool order，也不得包含完整 Frozen Compaction Operation Source、Profile、Processed Context 或 Provider Request。`provider_retry` 逐字复制同一 Prepared Model Attempt metadata；`fallback` 固定 operation 来源和配置快照，但传入目标 Profile sibling preparation 的完整 metadata。

Store 必须：

1. 验证 operation 没有 `state=PREPARED` 或 `state=RUNNING` Attempt（兼容列分别为 `PREPARED` 和 `STREAMING`）。
2. 验证 Session、Run 或 Step owner 与 `operation_purpose` 匹配。
3. 对 Automatic Compaction 验证 Run 为 `READY`，且存在 PendingMessage 或至少一个 Step pending 标记。
4. 对 Reactive Compaction 验证 Step 为 `state=RUNNING`（兼容列为 `MODEL_STREAMING`），且原 Agent Attempt 尚无内容和 Call。
5. 首个 operation Attempt 必须使用 `reason=initial`。后续 Attempt 只能使用 `provider_retry|fallback`，并验证上一 Attempt 是当前 operation 的 `state=TERMINAL`、`outcome=failed` Attempt、失败允许 retry、`content_started_at IS NULL`。Store 还必须验证固定 operation source、Context、Compaction 输入和配置快照与上一 Attempt 相同。`provider_retry` 无条件复制来源 Prepared Model Attempt metadata，并忽略调用方替代值；`fallback` 要求并保存目标 Model Reference、reasoning effort 和 sibling preparation metadata。operation 已有成功的 `state=TERMINAL` Attempt 时拒绝创建。
6. 分配 operation 内下一个 `attempt_ordinal`，并创建不含 Attempt Schema Manifest 的 `state=PREPARED` ModelAttempt。

`StartModelAttempt` 适用于 `agent|compaction`。它验证对应 Step 或 operation 的当前活动 Attempt，再执行 `state=PREPARED -> state=RUNNING` CAS（兼容列为 `PREPARED -> STREAMING`）。

`MarkAttemptContentStarted` 也适用于 `agent|compaction`。Agent Attempt 通过 Step fencing。Compaction Attempt 通过 `attempt_kind + operation_id` fencing。旧 Attempt 和终态 Attempt 只能写诊断。

`CompleteCompactionAttempt` 只接受当前 `state=RUNNING` Compaction Attempt（兼容列为 `STREAMING`）。Command 验证非空纯文本。Provider 返回 usage 时，Command 还必须验证 usage 可靠并检查输出上限。usage 缺失不阻止有效摘要完成，但不得记录推测 token 数。Command 随后把 Attempt 设为 `state=TERMINAL`、`outcome=success` 并保存输出。该 Command 不修改 Context。`CommitCompaction` 或 `CommitReactiveCompaction` 使用该 Attempt 的已提交输出。

`FailOperationModelAttempt` 输入包含 Attempt revision、错误和 `disposition=retry|final`。Store 只接受当前 Compaction operation 的 `state=PREPARED|RUNNING` Attempt。`retry` 还要求 `content_started_at IS NULL`。它只把当前 Attempt 设为 `state=TERMINAL`、`outcome=failed`，并保持 owner 状态不变。Runtime 可以按固定输入创建更高 ordinal 的 Attempt。`final` 还执行以下转换：

- Automatic Compaction 把关联 `state=READY` Run 改为 `state=TERMINAL`、`outcome=failed`、`error_code=COMPACTION_FAILED`，并保留 PendingMessage、Run 目标 Message 和两个 Step pending 标记。
- Reactive Compaction 按 `FailModelStream(disposition=final)` 终结原 Agent Attempt、Step 和 Run。
- Manual 或 Fork Compaction 只终结请求，不修改 Run。

Server shutdown 开始后，Runtime 不得创建 operation retry 或 fallback。

## 8. CreateStreamCall

同一 ModelAttempt 的 Tool block 由顺序协调器逐个提交。

输入包含：

- Step、ModelAttempt、Provider Call ID 和 Provider Tool ordinal。
- 原始 selector、Capability ID 和 Definition 摘要。
- 规范化参数或解析错误。
- Policy 值和 Effect Scope。
- Concurrency Analysis。
- 分区决定。

事务必须：

1. 验证 Step 为 `state=RUNNING`（兼容列为 `MODEL_STREAMING`），Attempt 是当前 `state=RUNNING` Attempt（兼容列为 `STREAMING`）。
2. 验证 Provider Call ID 和 Tool ordinal 在 Attempt 内尚未使用。
3. 验证 Capability digest 位于该 Attempt Schema Manifest；validation error Call 除外。
4. 验证 Tool ordinal 等于 `call_ordinal_high_water + 1`。
5. 验证 Attempt 的开放 Partition。
6. 加入兼容 parallel Partition，或关闭它。
7. 按决定创建 parallel 或 serial Partition。
8. 创建 `state=WAITING`（按 `wait_reason` 区分 `policy_review|user_input`）或 `QUEUED` Call。Validation error Call 固定为 `QUEUED`。
9. 写入 `attempt_tool_ordinals(disposition=call)`，再更新 `call_ordinal_high_water`。
10. Policy 为 `auto_approve` 时，把 Call 创建为 `state=WAITING`、`wait_reason=policy_review`，并让 `auto_review_passed` 保持 `NULL`。事务不得创建 Review 实体或 ModelAttempt。

Call 创建后，Policy 热加载不得改变该 Call。

提交后，Scheduler 检查队首 Partition。Call 为 `state=WAITING`、`wait_reason=policy_review` 时，Policy Runtime 构造并冻结 Auto Review 输入和有效 Role，再开始进程内判定。Store Command 不接收该输入、Role 正文或 digest。Runtime 不得在事务内调用 Provider Adapter。

### 8.1 `RecordIncompleteToolOrdinal`

顺序协调器在 `stream_end` 或 `stream_error` 确认 Tool block 不完整后调用该 Command。输入包含 Attempt、Provider Call ID、Tool ordinal 和诊断原因。

Store 验证 ordinal 等于 `call_ordinal_high_water + 1`，再写 `attempt_tool_ordinals(disposition=incomplete)` 并推进高水位。Command 不创建 Call、Partition 或 Result。记录缺口后，协调器可以立即提交下一个已经完整的连续 block。

### 8.2 `CompleteAutoReviewPolicy`

Policy Runtime 在事务外完成 Auto Review 归一化。Command 输入只包含 `call_id`、`expected_revision` 和 `passed`。它不得包含 Model Reference、Prompt、响应、reason、错误、usage、Cache、Profile、retry 或 fallback metadata。

Store 验证 Call 仍为 `state=WAITING`、`wait_reason=policy_review` 且 `auto_review_passed IS NULL`。`passed=true` 时，Store 写 `auto_review_passed=1`，并把 Call 改为 `QUEUED`。`passed=false` 时，Store 写 `auto_review_passed=0`，并把 Call 改为 `state=WAITING`、`wait_reason=user_input`。Command 不创建 Result。提交后，Scheduler 重新检查所属 Partition。

Call state 或 revision 不匹配时，Command 返回冲突。Policy Runtime 必须丢弃迟到结果。它不得重放 Review 或覆盖用户、取消、shutdown 或 Recovery 已提交的状态。

## 9. 模型流结束

### 9.1 `CloseModelStream`

输入包含 `attempt_id`、最终 Assistant 的 Provider-neutral content parts、可靠 Provider cache usage 或 `unknown`，以及全部存在或全部缺失的可靠 Provider token usage。

顺序协调器必须先等待全部已知 Tool ordinal 写入 `attempt_tool_ordinals`。完整 block 使用 `CreateStreamCall` 写 `call`，不完整 block 使用 `RecordIncompleteToolOrdinal` 写 `incomplete`。它不等待 Call 执行完成。

事务必须：

1. 验证 Step 为 `state=RUNNING`（兼容列为 `MODEL_STREAMING`），Attempt 是当前 `state=RUNNING` Attempt（兼容列为 `STREAMING`）。
2. 关闭该 Attempt 的开放 parallel Partition。
3. 如果该 Partition 的 Call 均已完成，设置 `completed_at`。
4. 创建 Assistant Message 和 TurnGroup。Message 只包含已经形成 Call 的 `tool_use` part，不包含 `disposition=incomplete` 的伪 part。存在 Call 时 Group 为 `OPEN` 且不创建 ContextItem，否则创建单项 `COMPLETE` Group 和 ContextItem。
5. 把 Attempt 设为 `state=TERMINAL`、`outcome=success`，并在 Attempt 保存可靠 token usage 和缓存诊断。
6. 设置 `steps.stream_closed=1`。
7. 没有 Call 时完成 Step。
8. 有 Call 时设置 Step 为 `state=WAITING`，并设置 Run 为 `state=WAITING`；trigger 分别把兼容 shadow 投影为 `WAITING_CALLS` 和 `WAITING`。

如果没有 Call，Store 根据 PendingMessage 决定 Run 为 `state=READY` 或 `state=TERMINAL`、`outcome=success`。

提交后，Runtime 尝试执行 `YieldStepResults`。

### 9.2 `FailModelStream`

对于 Prompt 大小错误，Runtime 必须先排除可执行的 Reactive Compaction。媒体大小错误不能进入 Reactive Compaction。

输入包含 `attempt_id`、错误、已接收的 Provider-neutral content parts 和 `disposition=retry|final`。顺序协调器必须先等待全部已知 Tool ordinal 写入 `call|incomplete` 顺序账本。旧 Attempt 或迟到事件不能调用该 Command 推进状态。

`disposition=retry` 只在 Attempt 的 `content_started_at IS NULL` 且没有 Call 时有效。Store 把 Attempt 设为 `state=TERMINAL`、`outcome=failed`，但保持 Step 为 `state=RUNNING` 和 Run 为 `state=RUNNING`。提交后 Runtime 可以按显式策略执行 `PrepareModelAttempt(reason=provider_retry|fallback)`。

`disposition=final` 的事务：

1. 把当前 Attempt 设为 `state=TERMINAL`、`outcome=failed`，关闭其开放 Partition。
2. 保留已 `state=TERMINAL` 的 Call 和 Result；若兼容列为 `YIELDED`，也保留其 `yielded_at`。
3. 为 `state=WAITING`、`wait_reason=policy_review` 的 Call 写 `auto_review_passed=0`。Policy Runtime 在提交后取消进程内 Auto Review。
4. 为等待用户或复核以及 `QUEUED` 的 Call 创建取消 Result。
5. 为 `state=RUNNING` 的 Call 创建 `outcome=interrupted` Result，并按需设置 `outcome_unknown=true`。
6. 有部分 text 或 thinking 时，创建带 `incomplete=true` 的不可直接编辑 Assistant Message；没有 Call 时同时创建单项完整 TurnGroup 和 ContextItem。
7. Attempt 有 Call 时，以 `attempt_id` 为幂等键按 `call_ordinal` 创建或复用 Failed Attempt Side-Effect Ledger Message、完整 `side_effect_ledger` TurnGroup 和可见单项 ContextItem；Message `structured_json` 保存 Result/Artifact ID 引用，不创建孤立 Result ContextItem，Call 保持 `state=TERMINAL`。
8. 把 Step 和 Run 设为 `state=TERMINAL`、`outcome=failed`。

Ledger 创建必须分配新的 Context ordinal 并递增 Session Context revision。相同 `attempt_id` 的 Message、TurnGroup 和 ContextItem 一起幂等创建；竞争者返回同一组记录。最终失败提交后，Runtime 取消模型和执行中 Adapter。Claim Coordinator 等到底层执行 settled 后，再释放这些执行中 Call 的 `ActiveExecutionLease`，并唤醒两个调度器。失败 Step 不执行正常 Yield，也不创建 retry 或 continuation 模型请求；4.7 节的新 Run 只处理另行入队且尚未消费的 Message。没有 Call 时不得创建空 Ledger。

## 10. 用户决定

### 10.1 `ApproveCall`

Store 验证 Call 为 `state=WAITING`、`wait_reason=user_input` 和 revision 匹配。然后把 Call 设为 `QUEUED`。Command 不得修改 `auto_review_passed`。Auto Review 未通过后由用户批准的 Call 必须保留 `auto_review_passed=false`。

提交后，Scheduler 检查所属 Partition。

### 10.2 `RejectCall`

Store 创建取消 Result，并把 Call 设为：

```text
state=TERMINAL
outcome=cancelled
error_code=user_rejected
```

Store 同时检查 Partition 是否完成。提交后，Scheduler 推进下一 Partition，Runtime 尝试 Yield。

### 10.3 `AnswerCall`

Store 验证 Call 为 `state=WAITING`、`wait_reason=user_input` 且 `expected_revision` 匹配，再读取 `user_prompt_json`。`kind=ask_user` 必须通过 `allowFreeform`、`multiSelect` 和选项值校验；成功时在同一事务创建唯一 Result，把 Call 设为 `state=TERMINAL`、`outcome=success`。`kind=policy_approval` 只接受 `approve|reject`：批准把 Call 设为 `QUEUED`，拒绝创建 `user_rejected` 取消 Result。事务提交后分别唤醒 Direct Call Coordinator 或所属 Step Scheduler。

答案不执行任意 Adapter，也不能修改已经终态的 Call。revision 冲突返回 `REVISION_CONFLICT`，结构不合法返回 `USER_INPUT_INVALID`。

### 10.4 MCP `input_required`

MCP `InputRequiredResult` 不在 SQLite 事务内执行外部请求。Execution Runtime 先把 Adapter 返回的 elicitation 请求和 continuation 通过 `PauseCallForUser` 持久化：Call 进入 `state=WAITING`、`wait_reason=user_input`，`user_prompt_json` 保存 `mcp-input-required-v1` 与 `inputRequests`，`adapter_state_json` 保存版本化 `requestState` 和已有 `inputResponses`。Store 只保存 JSON continuation，不解析或修改 `requestState`。

`AnswerCall` 在 Store 写事务外校验 MCP response 的 action、form primitive content 和 `requestedSchema`，再进入 revision CAS。事务重新确认 Call 仍为 `state=WAITING`、`wait_reason=user_input`，将当前请求的 response 合并进 continuation，清除 `user_prompt_json`，把 Call 设为 `QUEUED` 并递增 revision。提交后 Direct Call Coordinator 重新取得 Lease 并执行 `tools/call`；MCP Client 必须使用新的 JSON-RPC request ID，并只回显此前存在的 opaque `requestState`。Form `accept` 必须带符合 Schema 的 content；URL response 不得带 content；未知 response key 按 MRTR 规则忽略。

MCP Retry 返回新的 `input_required` 时，旧 continuation 由本次 Adapter 输出替换为新的 request state，同时保留已经收集的 responses。Call 完成、用户取消、shutdown 和 Recovery 都清除 `user_prompt_json` 与 `adapter_state_json`，并且不得自动重试外部 MCP 动作。

## 11. StartCallExecution

Scheduler 为队首 Partition 调用该 Command。Direct Call Coordinator 也使用该 Command，但不检查 Partition。两者必须先通过 Instance Claim Coordinator。

Store 必须验证：

- Call 为 `QUEUED`。
- Call revision 匹配。
- LLM-owned Call 的所属 Partition 没有未完成前置 Partition。
- LLM-owned Call 的 Parallel Partition 已开放或已关闭。
- LLM-owned Call 的 Serial Partition 只包含当前 Call。
- LLM-owned Call 的 Step 未取消或中断。
- Direct Call 的 Step 和 Partition 均为 `null`。

Store 提交 canonical `QUEUED -> RUNNING` 和 `started_at`；trigger 把兼容 Call shadow 投影为 `EXECUTING`。

提交后，Execution Runtime 调用 Adapter。只有赢得该状态转换的执行者可以派发。

## 12. CompleteCall

Result normalizer 和 Artifact 文件写入在事务前完成。

Command 输入包含 Call revision、Result、Artifact 元数据、outcome 和 `outcome_unknown`。

Adapter 错误、validation error、非零退出、超时和 Result normalizer 错误都必须先在事务外转换为可安全序列化的规范化错误 Result。它们使用普通 `CompleteCall`，不能直接把 Step 或 Run 设为失败。

事务必须：

1. 验证 Call 为 `state=RUNNING`（兼容列为 `EXECUTING`）。
2. 创建唯一 Result。
3. 创建 Artifact 元数据和关系。
4. 设置 Call 为 `state=TERMINAL`。
5. 保存 outcome 和错误码。
6. 对 LLM-owned Call，检查所属 Partition 是否已关闭且全部完成。
7. 对完成的 LLM-owned Partition，设置 `completed_at`。

提交后，`CompleteCall` 不直接释放 `ActiveExecutionLease`。没有外部执行的内部屏障可以立即完成。其他 Call 只有在 Adapter Promise settled 或 Worker 进程退出后，Claim Coordinator 才释放 Lease，并唤醒 Partition Scheduler 和 Direct Call Coordinator。超时或取消已经提交 Call 终态但底层执行尚未 settled 时，Lease 必须继续占用 Claim 和并发槽。Runtime 可以尝试 Yield，但冲突 Call 在 Lease 释放前不得开始。

`outcome=failed` 只终结该 Call。Scheduler 必须继续同一分区中的其他 Call 和后续分区。Runtime 只有在本 Step 全部 Call 都进入 `state=TERMINAL` 后才能通过第 13 节整批 Yield。

解析失败等内部屏障仍使用 `StartCallExecution` 和 `CompleteCall`。它不调用外部 Adapter。

## 13. YieldStepResults

该 Command 是唯一的整批有序 Result 屏障。

Store 必须验证：

- Step 为 `state=WAITING`（兼容列为 `WAITING_CALLS`）。
- `stream_closed=1`。
- 所有 Partition 已关闭。
- 所有 Partition 已完成。
- 所有 Call 为 `state=TERMINAL`。

事务按 `call_ordinal`：

1. 把 Assistant Message ContextItem 写入 response 的 `OPEN` TurnGroup。
2. 按顺序把 Result ContextItem 追加到同一 Group。
3. 保持 Call 为 `state=TERMINAL`，并设置 `yielded_at`；trigger 把兼容 shadow 投影为 `YIELDED`。
4. 保留已提交的 `yielded_at` 事实。
5. 把 TurnGroup 设为 `COMPLETE`。
6. 完成 Step。
7. 设置 Run 的 `tool_continuation_pending=true`。
8. 把 Run 设为 `READY`。

提交后，Agent Runtime 启动下一次 Context preparation。Runtime 必须先判断 Automatic Compaction，再调用 `BeginStep`。新 PendingMessage 会在该 Step 中按 FIFO 消费。

## 14. Direct Call

### 14.1 `CreateDirectCall`

`LookupDirectCallRequest` 是只读 Store 查询。输入只包含 `client_id`、`client_request_id` 和版本化 wire 请求摘要。它返回 `hit|miss`。相同键绑定不同摘要时返回 `DIRECT_REQUEST_KEY_CONFLICT`。`hit` 返回原 Call。只有 `miss` 才允许 Runtime 读取当前 Registry、校验 Schema 和计算 Concurrency Analysis。

`CreateDirectCall` 输入包含 `client_id`、`client_request_id`、Capability selector、原始参数、版本化 wire 请求摘要，以及新请求解析后的 Definition、规范化参数、Effect Scope 和 Concurrency Analysis。

Store 在写事务中再次查询唯一键，以处理两个并发 `miss`。相同请求摘要返回竞争者已经创建的原 Call。摘要冲突返回 `DIRECT_REQUEST_KEY_CONFLICT`。只有键仍不存在时才创建新 Call。

新请求创建带 `concurrency_json` 的独立 `QUEUED` Call。提交后，Direct Call Coordinator 请求 Instance Claim Coordinator 原子检查实例全局上限、Adapter 上限和 Claim，再派发 Call。

### 14.2 Direct Complete

Direct Call 使用 `StartCallExecution` 和 `CompleteCall`。它没有 Partition，也不执行 Yield。

### 14.3 `IncludeResult`

Store 验证 Result、目标 Agent 和 Context revision。然后创建 Result ContextItem。

Include 不复制 Result 或 Artifact。重复 Include 会创建新的 ContextItem。

## 15. Cancel

### 15.1 `CancelCall`

Call 为 `state=WAITING` 或 `QUEUED` 时，Store 直接创建取消 Result，并设为 `state=TERMINAL`、`outcome=cancelled`。`wait_reason=policy_review` 的 Call 同时写 `auto_review_passed=0`。事务提交后，Policy Runtime 取消进程内 Auto Review。

Call 为 `state=RUNNING` 时，Store 创建取消 Result，并设为 `state=TERMINAL`、`outcome=cancelled`。Capability 可能有副作用时，Store 设置 `outcome_unknown=true`。

对于 LLM-owned Call，Store 同时重新计算 Partition 完成状态。事务提交后，Execution Runtime 发送 AbortSignal，Scheduler 推进后续 Partition，Runtime 尝试 Yield。Claim Coordinator 保留 `ActiveExecutionLease`，直到 Adapter Promise settled 或 Worker 进程退出。释放 Lease 后，Coordinator 唤醒 Partition Scheduler 和 Direct Call Coordinator。

### 15.2 `CancelRun`

Store 把 Run、当前 Step 和当前非终态 ModelAttempt 设为 `state=TERMINAL`、`outcome=cancelled`。

Store 关闭当前开放 Partition。

- `state=WAITING`、`wait_reason=policy_review` 的 Call 写 `auto_review_passed=0`，再形成取消 Result。事务提交后，Policy Runtime 取消进程内 Auto Review。
- `state=WAITING`、`wait_reason=user_input` 和 `QUEUED` Call 形成取消 Result。
- `state=RUNNING` Call 形成取消 Result，并按需设置 `outcome_unknown`。
- 已 `state=TERMINAL` 的 Call 不变；`yielded_at` 已存在时保留。
- 尚未 Yield 的 `OPEN` TurnGroup 设为 `ABORTED`。存在 Call 时原子追加可见 Failed Attempt Side-Effect Ledger ContextItem，并递增 Context revision。

提交后，Runtime 取消模型、Policy Auto Review 和 Worker。Claim Coordinator 保留每个 `ActiveExecutionLease`，直到对应 Adapter Promise settled 或 Worker 进程退出。释放 Lease 后，Coordinator 唤醒 Partition Scheduler 和 Direct Call Coordinator。

### 15.3 `FinalizeShutdown`

Server shutdown 是普通 Cancel 的例外。关闭协调器先停止 ingress 和新派发，再取消 Policy Auto Review，并发送 Model Provider/Adapter AbortSignal。它在宽限期内收集已确认的完成、错误、abort 和进程退出结果。shutdown 开始后，Runtime 禁止 Provider retry、fallback、Reactive Compaction、Auto Review、新 Step 和新 Call 派发。

宽限期结束后，Store 使用 `FinalizeShutdown` 提交可确认终态：

- 从未派发的 `state=PREPARED` Agent Attempt 没有 Provider Promise。Store 直接把它设为 `state=TERMINAL`、`outcome=cancelled`，关闭所属 Step，并把 Step 与 Run 设为 `state=TERMINAL`、`outcome=cancelled`。该路径不得等待 Recovery。
- 从未派发的 `state=PREPARED` Compaction Attempt 直接进入 `state=TERMINAL`、`outcome=cancelled`。Automatic Compaction 的 owner Run 同时进入 `state=TERMINAL`、`outcome=failed`、`error_code=COMPACTION_FAILED`；Manual/Fork Compaction 只终结请求；Reactive Compaction 按所属 Agent Step 和 Run 的取消规则终结。
- 已确认完成的 Model Provider、Call 和 Worker 按正常完成路径提交。
- 已确认 abort 的 Agent Attempt 保存已有部分输出，并进入 `state=TERMINAL`、`outcome=cancelled`。Store 同时设置所属 Step 的 `stream_closed=1` 和 `stream_closed_at`，关闭开放 Partition，并把尚未 Yield 的 `OPEN` TurnGroup 设为 `ABORTED`。没有 Call 时，部分 Assistant Message 使用 `incomplete=true` 的可见单项 TurnGroup。存在 Call 时，Store 在全部 Call 可确认终结后创建 Side-Effect Ledger。
- 已确认 abort 的 Compaction Attempt 进入 `state=TERMINAL`、`outcome=cancelled`。Automatic Compaction 的 owner Run 同时进入 `state=TERMINAL`、`outcome=failed`、`error_code=COMPACTION_FAILED`，并保留 PendingMessage、Run 目标 Message 和两个 Step pending 标记；Manual/Fork Compaction 只终结请求；Reactive Compaction 跟随所属 Agent Step 和 Run 的取消规则。`state=WAITING`、`wait_reason=policy_review` 的 Call 写 `auto_review_passed=0` 并形成取消 Result。
- `state=WAITING`、`wait_reason=user_input` 和从未派发的 `QUEUED` Call 形成取消 Result。
- 已确认退出但未形成成功 Result 的 `state=RUNNING` Call 形成 `state=TERMINAL`、`outcome=cancelled`。无法确认副作用时设置 `outcome_unknown=true`。
- 正常关闭或已确认 abort 的模型流，只要全部 Call 已终结且相关执行 Lease 已释放，Store 就在同一 `FinalizeShutdown` 事务中把 Step 和 Run 设为 `state=TERMINAL`、`outcome=cancelled`。该规则也适用于从未创建 Call 的 `state=RUNNING` Step（兼容列为 `MODEL_STREAMING`）。

Provider Promise 未 settled、Worker 仍未退出或 Adapter 结果无法确认时，Command 保留对应 Attempt、Call、Step 和 Run 的非终态。它不得伪造终态或提前释放 `ActiveExecutionLease`。Store 关闭后进程结束，下一次启动由 Recovery 终结这些对象。

`FinalizeShutdown` 必须使用 revision CAS。shutdown 期间正常完成路径已经提交的对象不得被覆盖。

## 16. Recovery

启动时，Store 在开放业务请求前执行 `RecoverRuntime`。

`RecoverRuntime` 首先固定所有在扫描开始时处于 `state=RUNNING` 的 Call（兼容列为 `EXECUTING`）。它不依赖 Call 的 source 或 Step 状态。每个 Call 都形成 `state=TERMINAL`、`outcome=interrupted` Result。Call 可能有副作用时，Store 同时设置 `outcome_unknown=true`。

Recovery 随后把所有 `state=PREPARED` 或 `state=RUNNING` ModelAttempt 设为 `state=TERMINAL`、`outcome=interrupted`。启动前已终态 Attempt 不修改。恢复扫描后到达的 Provider 事件因 Attempt fencing 只能写诊断。

仍为 `state=WAITING`、`wait_reason=policy_review` 的 Call 写 `auto_review_passed=0` 并形成取消 Result。进程中已不存在可恢复的 Auto Review。被中断的 Automatic Compaction Attempt 使对应 `state=READY` Run 进入 `state=TERMINAL`、`outcome=failed`、`error_code=COMPACTION_FAILED`，并保留 PendingMessage、Run 目标 Message 和两个 Step pending 标记。Manual/Fork Compaction Attempt 只形成失败请求。

### 16.1 Step `state=RUNNING`（兼容列 `MODEL_STREAMING`）

- Step 设为 `state=TERMINAL`、`outcome=interrupted`。
- Run 设为 `state=TERMINAL`、`outcome=interrupted`。
- 扫描开始时为 `state=RUNNING` 的 Call 已按 Recovery 全局规则终结。
- 未执行的 `state=WAITING` 和 `QUEUED` Call 形成 `outcome=cancelled` Result。
- 已完成 Call 保持不变。
- 尚未 Yield 的 `OPEN` TurnGroup 设为 `ABORTED`。
- Attempt 曾创建 Call 时，Recovery 按终结后的 Call 状态创建或复用可见 Failed Attempt Side-Effect Ledger ContextItem；`attempt_id` 唯一键使 Message、TurnGroup 和 ContextItem 一起防止重复，Call 不设置 `yielded_at`。

### 16.2 Step `state=WAITING`（兼容列 `WAITING_CALLS`）

Recovery 不恢复 `state=WAITING` 的工作流，不区分扫描开始时是否存在 `state=RUNNING` Call：

- Step 和 Run 设为 `state=TERMINAL`、`outcome=interrupted`。
- 扫描开始时为 `state=RUNNING` 的 Call 已按 Recovery 全局规则形成 interrupted Result。
- `state=WAITING` 和 `QUEUED` Call 形成取消 Result；`wait_reason=policy_review` 的 Call 同时写 `auto_review_passed=0`。
- 已经 `state=TERMINAL` 的 Call 保持不变。Recovery 不执行 `YieldStepResults`。
- 对应 Model stream 已正常关闭的 Attempt 保持 `state=TERMINAL`；只把 Step 和 Run 设为 `state=TERMINAL`、`outcome=interrupted`。存在 Call 时追加以该 Attempt 为键的可见 Failed Attempt Side-Effect Ledger ContextItem。
- 尚未 Yield 的 `OPEN` TurnGroup 设为 `ABORTED`。

### 16.3 Direct Call

- 扫描开始时为 `state=RUNNING` 的 Direct Call 按 Recovery 全局规则终结。
- `QUEUED` Direct Call 可以在 Recovery 后首次派发。

### 16.4 Recovery 结果

Recovery 不自动重试任何 ModelAttempt 或曾进入 `state=RUNNING` 的 Call。普通 Agent 重试必须由新用户 Message 创建新 Run 和 Step。Recovery 不提供无 Message retry Route。Direct Call 重试必须使用新的请求键。

Recovery 不恢复 Frozen Sampling Round、Prepared Model Attempt、Processed Context 或 Frozen Provider Request。完整对象只保留在原进程。重启后即使数据库中存在全部 digest 和 metadata，也不得创建 `provider_retry|fallback` Attempt。系统不得从 partial stream 推断 Provider 最终结果或成本。后续合法新 Run 创建的是新 Round，不是旧 Round 的 exact resume。

Recovery 也不恢复 Reactive Compaction 后尚未派发或尚未完成的 ModelAttempt。此类 `state=RUNNING` Step 按 16.1 节进入 `state=TERMINAL`、`outcome=interrupted`。Reactive retry 是同一进程内创建的新 Attempt，不是可恢复任务。

Recovery 提交完成后，Server 才能启动 Scheduler 和监听业务 Route。

## 17. 提交后动作

每个提交后动作必须携带对象 ID 和已提交 revision。动作开始前必须重新读取当前状态。

如果状态已经变化，动作退出。它不得重复事务或重复外部副作用。

RuntimeEvent 和日志都在提交后发送。发送失败不改变业务状态。

## 18. Provider-hosted PTC transactions and recovery

Provider-hosted PTC 不拥有 Store transaction 或独立执行状态。Root `programmatic_tool_run` Call 和 nested Call 都通过 `CreateStreamCall` 写入同一个 Attempt、Step、ordinal ledger 和 Partition。nested Call 的 `parent_call_id` 只能指向同一 Attempt 的 root PTC Call；该关系在 Store transaction 内验证。

Root PTC Call 的 Provider-native `tool-call` 先持久化，再等待 Provider-native `tool-result`。nested Capability Call 通过 `DirectCallRuntime` 的现有 `QUEUED -> RUNNING` CAS、Claim admission、Adapter、Result 和 completion callback。nested Call 的 partition admission 只忽略其仍在 `RUNNING` 的直接 root PTC 父分区，避免父 Call 等待子 Result 与顺序门禁形成循环；其他更早 Partition、nested Partition 顺序和 Instance Claim 仍正常阻断。Store 在存在非终态 nested Call 时拒绝完成 root PTC Call。`state=WAITING` 的 `user_input`/`policy_review` Policy 不允许 hosted program 暂停，nested Call 以 `POLICY_REQUIRES_DIRECT_CALL` 的 failed Result 终结。

Provider 结束流而没有 program result 时，Runtime 在提交可确认的终态后以 `MODEL_STREAM_FAILED` 完成 root Call；该失败不自动重试当前 program。当前 Adapter 不保存、传递或恢复 Provider continuation token，所有 root/nested bridge execution 都属于同一次 Provider request。Recovery 把执行中的 root/nested Call 按普通 Call 规则终结，保留 `outcome_unknown` 和副作用账本，不重新派发任何 nested Call。

## 19. Worker 与 Artifact 协议收敛

Worker 使用 version `1.0.0` 的 length-prefixed JSON frame。Server 发送 `callId`、`command`、`args`、`cwd`、显式 `env`、Artifact path 列表以及 stdout/stderr/total limit；该 `env` 只包含固定启动 allowlist 与 Call 显式覆盖，不得包含完整 Server `process.env`。Runner 返回 exit code、signal、UTF-8 stdout/stderr、耗时、三项截断标记和 Artifact 元数据。单 frame 最大 64 MiB，Artifact 列表最多 128 项。Runner 只读取请求的 regular file，并根据扩展名生成 media type；Server 收集这些文件时以 total limit 作为累计预读取预算。该协议不提供 OS Sandbox。

Capability Adapter 的 Artifact 输出遵循：

```text
Adapter output -> temporary file -> regular-file/size/SHA-256/media-type validation
                -> Store CompleteCall transaction -> stable Artifact reference
```

`ArtifactCoordinator` 在临时路径和已验证稳定路径写入期间持有 pending 标记；稳定路径直到 `CompleteCall` 成功或失败清理完成前仍保持 pending。Store 事务失败时删除稳定文件并解除 pending，清理任务在同一 Coordinator 锁内跳过 pending 路径。Artifact metadata 只在 Store 提交后成为可引用事实。

Worker timeout 或用户 cancel 必须终止可见的进程树，并等待直接 Worker 退出或 Adapter Promise settled。Call 可以先提交终态，但底层执行 Lease 直到实际结束仍然占用资源；无法确认副作用时写 `outcome_unknown=true`，不自动重试该 Call。
