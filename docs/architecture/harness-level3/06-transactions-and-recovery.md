<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# 06 事务与恢复

本册定义 Store Command、提交顺序、有序分区、Yield、Cancel 和 Recovery。

## 1. Store Command 执行器

Store Actor 使用一个 FIFO 队列和一个 SQLite 写连接。

每个 Command 按以下顺序执行：

1. 校验 Command Schema。
2. 开始短事务。
3. 按固定顺序读取对象。
4. 校验状态、revision 和关系。
5. 写业务状态。
6. 提交事务。
7. 返回提交结果。
8. 发布 RuntimeEvent。
9. 触发提交后动作。

步骤 8 和 9 失败时，Store 不回滚已提交事务。

Store Command 不执行：

- Model Request。
- Worker 或 Adapter。
- Compaction。
- 插件 Hook。
- 配置文件解析。
- Artifact 大文件写入。
- 日志接收器 I/O。

## 2. Command 分类

Command Catalog 不固定数量。核心 Command 分为：

| 分类 | Command |
|---|---|
| Task/Agent | `CreateTask`、`CreateAgent`、`CreateSubagent`、`ForkAgentContext` |
| Message/Context | `EnqueueMessage`、`BroadcastMessage`、`EditContext`、`SetContextOverride`、`DeleteContextOverride`、`SetContextVisibility`、`ReorderContext`、`ResetProjectionDecisions`、`CacheProjectionDecisions`、`CommitCompaction`、`CommitReactiveCompaction` |
| Capability | `RefreshAgentCapabilities`、`LoadAgentCapabilities`、`UnloadAgentCapabilities` |
| Run/Step/Attempt | `BeginStep`、`PrepareModelAttempt`、`StartModelAttempt`、`MarkAttemptContentStarted`、`CloseModelStream`、`FailModelStream`、`FailStepPreparation` |
| Call | `CreateStreamCall`、`ApproveCall`、`RejectCall`、`StartCallExecution`、`CompleteCall` |
| Result | `YieldStepResults`、`IncludeResult` |
| Direct | `CreateDirectCall` |
| Control | `CancelCall`、`CancelRun`、`RecoverRuntime` |
| Maintenance | migration、Artifact 清理和 Snapshot 维护 |

插件可以替换 Store Port。核心 Store 不在事务内执行任意插件 callback。

## 3. 读取顺序

Command 同时修改多个对象时，按以下顺序读取：

1. Task。
2. Agent。
3. AgentSession。
4. Run。
5. Step。
6. ModelAttempt 和 Attempt Capability Schema。
7. CallPartition。
8. Call。
9. Result 和 Artifact。
10. Message、PendingMessage、TurnGroup、ContextItem、ContextOverride 和 Projection Decision。

统一顺序减少逻辑死锁和状态遗漏。SQLite 仍只有一个写事务。

## 4. Task 与 Agent Command

### 4.1 `CreateTask`

输入：title。

事务写入 Task。Task 的 `agent_seq_high_water` 初始为 0。

### 4.2 `CreateAgent`

输入：Task、名称、模型、推理强度、Policy 预设和已解析 Assigned/Loaded Capability 集合。

事务必须：

1. 验证 Task。
2. 递增 `agent_seq_high_water`。
3. 创建 Root Agent。
4. 创建唯一 AgentSession。
5. 写 Assigned Capabilities 和 eager Loaded Capabilities。
6. 创建初始 Message 和 ContextItem。

空的可选初始内容不得创建空 Message。

### 4.3 `CreateSubagent`

Compaction 或 Context 复制计划必须在事务前准备。输入包含 Parent revision、Parent Context revision、Context high-water 和完整复制计划。

`fork_context=none` 且 `initial_prompt` 和 `initial_message` 都为空时，Store 返回 `SUBAGENT_INPUT_REQUIRED`。Store 不得只依赖事务前校验。

事务必须：

1. 验证 Parent 和 Task。
2. 验证 Parent revision。
3. 验证 Context revision 和 high-water。
4. 递增 Task Agent 顺序号。
5. 创建 Child Agent 和 Session。
6. 写复制后的 Message、TurnGroup 和 ContextOverride。
7. 写 Result 和 Artifact 引用 ContextItem。
8. 写 Assigned 和 Loaded Capability 副本。
9. 把 `initial_prompt` 写入初始 Context。
10. 把非空 `initial_message` 写入 PendingMessage。
11. 创建 `READY` Run。

Compact Fork 的缓存输出只作为输入。Store 不写 Parent Compaction。

AgentSession 不保存 `current_run_id`。创建 Run 前，Store 必须依赖 `idx_one_live_run_per_session` 查询并约束唯一非终态 Run；创建 `READY` Run 的事务返回其 `run_id`。

### 4.4 `ForkAgentContext`

输入包含源 Agent、所选 ContextItem、源 revisions 和复制计划。

事务创建新 Agent 和 Session。Root 源创建 Root。Subagent 源创建相同 Parent 的兄弟 Agent。

Message、TurnGroup 和适用 ContextOverride 必须复制并重映射。Result 和 Artifact 只复制 ContextItem 引用。Projection Decision 不复制。

## 5. Message 与 Context Command

### 5.1 `EnqueueMessage`

事务必须：

1. 验证目标 Agent 和 Session。
2. 创建属于目标 Agent 的 Message。
3. 递增 `pending_seq_high_water`。
4. 创建 PendingMessage。
5. 通过 Session ID 查询并复用唯一非终态 Run，或创建 `READY` Run。

### 5.2 `BroadcastMessage`

Runtime 在事务前计算候选目标。Store 在事务中重新验证目标关系。

Store 为每个目标创建独立 Message 和 PendingMessage。Store 按目标 Session 查询并复用唯一非终态 Run。没有非终态 Run 时，Store 创建 `READY` Run。任一目标失败时，整个 Command 回滚。

### 5.3 `EditContext`

Store 查询最近 Compaction ordinal。目标位于该 ordinal 之前时，返回 `CONTEXT_LOCKED`。

Store 只能直接更新普通 Message 正文。结构化 Tool part、Compaction、Side-Effect Ledger、Result、Artifact 和 Call 必须保持事实不变。Store 必须验证完整 TurnGroup、递增被修改对象和 Session Context revision。

`SetContextOverride` 输入包含 `turn_group_id`、`target_kind=turn_group|context_item|message_part|call`、`target_key`、`replace|append_note` 正文和来源摘要。Store 验证 selector 属于该 Group，并计算其来源原子覆盖集；与既有 Override 覆盖范围相交时返回 `CONTEXT_OVERRIDE_OVERLAP`。更新只能修改 mode 和正文，改变 selector 必须删除后重建。`DeleteContextOverride` 按 Override ID 删除目标。`SetContextVisibility` 必须对完整 TurnGroup 原子更新，且不得隐藏 Compaction Group。三个 Command 都拒绝锁定或 `OPEN` Group，并递增 Context revision。

### 5.4 `ReorderContext`

Store 验证完整 TurnGroup ID 集、Group 内部顺序和最近 Compaction 边界。它使用临时 ordinal 处理唯一约束，再按 Group 写最终顺序。

`ResetProjectionDecisions` 删除指定未锁定 ContextItem 或整个 Session 的 Projection Decision，并递增 Context revision。它不得修改 ContextItem、ContextOverride 或 Compaction。

### 5.5 `CommitCompaction`

Compactor 在事务外返回摘要。

Command 输入包含源 Context revision、高水位、摘要正文、Compaction 元数据和 Preserved Segment 复制计划。Store 重新检查 revision、高水位、对象归属和复制计划。

匹配时，Store 在一个事务中：

1. 创建 Compaction Message、完整 TurnGroup 和 ContextItem。
2. 按源 ordinal 和 TurnGroup 复制 Preserved Segment。
3. 为 Message、已有 Compaction 和 ContextOverride 创建正文副本与新映射。
4. 为 Result 和 Artifact 创建指向原对象的 ContextItem。
5. 更新 Context ordinal 高水位。
6. 递增 Context revision。

冲突时，Store 不保存摘要。

### 5.6 `CommitReactiveCompaction`

Runtime 必须先取得 Context preparation lock 和当前 Model stream coordinator gate。Coordinator 在持有 gate 时验证 Provider 尚未返回任何内容事件。它持有 gate，直到 Command 提交或失败。

Command 使用 `CommitCompaction` 的输入，并增加 `step_id`、`attempt_id`、预期 Step revision 和 Attempt revision。Store 必须：

1. 验证 Step 为 `MODEL_STREAMING`。
2. 验证 Attempt 是该 Step 当前的 `STREAMING` Attempt，且 `content_started_at IS NULL`。
3. 验证 `reactive_compaction_attempted=0`。
4. 验证 Attempt 没有 Call。
5. 验证 Context revision 和高水位。
6. 追加 Compaction、Preserved Segment、TurnGroup 和 Override 映射。
7. 把当前 Attempt 设为 `FAILED + MODEL_CONTEXT_LIMIT`。
8. 设置 `reactive_compaction_attempted=1`。
9. 递增 Step revision 和 Context revision。

以上写入必须位于一个事务中。事务失败时，不得写入部分 Compaction 或尝试标记。事务提交后，Runtime 释放 coordinator gate，通过 `PrepareModelAttempt(reason=reactive_compaction)` 创建新 Attempt。它不得重试 Call。

## 6. Capability 刷新与加载

`RefreshAgentCapabilities` 只能由用户入口触发。

Registry 在事务前构造完整 Assignment 和 Catalog Entry。Store 比较 Agent revision，并确认 Agent 没有非终态 Run。然后 Store 在一个事务中替换 `agent_assigned_capabilities`，删除不再匹配的 Loaded 行，并加载全部 eager Definition。Agent 忙碌时，Store 返回 `AGENT_BUSY`。

`LoadAgentCapabilities` 验证每个 ID 和 Definition digest 位于当前 Assignment，再插入或复用 Loaded 行。`UnloadAgentCapabilities` 只允许删除 deferred Loaded 行。两者都递增 Agent revision，但不要求 Agent 空闲，因为已创建 ModelAttempt 绑定独立 Schema Manifest；变化只能由后续 `PrepareModelAttempt(reason=initial|reactive_compaction)` 读取，`provider_retry|fallback` 不读取。模型经 `capability_search` 加载时，Command 还必须验证 ID 来自该 Call 的确定性搜索结果。

## 7. BeginStep

`BeginStep` 必须：

1. 验证 Run 为 `READY`。
2. 验证 Run 属于目标 Session，且是该 Session 唯一的非终态 Run。
3. 固定事务开始时的 PendingMessage 最大 `pending_seq`。
4. 按 FIFO 追加对应 Message ContextItem。
5. 删除已消费 PendingMessage。
6. 创建 `MODEL_STREAMING` Step。
7. 保存 Context revision 和高水位。
8. 把 Run 改为 `RUNNING`。

Agent Runtime 必须在调用 `BeginStep` 前取得 Context preparation lock，并在锁内完成可选 Automatic Compaction。提交后，Runtime 在同一把锁内构造 Prompt，并调用 `PrepareModelAttempt`。Attempt 提交后 Runtime 才释放锁。

### 7.1 `PrepareModelAttempt`

Runtime 在事务外完成 Context Budget Plan、Projection、Manifest 选择、Prompt 物化和 digest 计算。Command 输入只包含 Attempt metadata、完整 Attempt Schema 快照和预期 revisions，不包含完整 Prompt 或 Projection Decision candidates。Runtime 在进程内保留本次输入实际使用的 Decision candidate batch，直到 Attempt 提交后的独立缓存步骤结束。

`reason=provider_retry` 时，Command 还必须验证 Context revision、高水位、Projection digest 和 Schema Manifest digest 与上一 Attempt 相同。`reason=fallback` 必须验证 Context revision、高水位和 Schema ID/digest 集合相同，并允许目标模型产生新的预算、Projection 和 Prefix digest。`reason=reactive_compaction` 必须使用 Compaction 提交后的 revision。Store 不读取这期间新到达的 PendingMessage。

Store 必须：

1. 验证 Step 为 `MODEL_STREAMING`，且没有 `PREPARED` 或 `STREAMING` Attempt。
2. `initial` 和 `reactive_compaction` 验证 Session 当前 Context revision 和 high-water 与输入一致；`provider_retry` 和 `fallback` 改为验证输入与上一 Attempt 的固定来源视图 metadata 一致，不要求当前 Session 仍停留在旧 revision。
3. `initial` 和 `reactive_compaction` 相对于同一事务中读取的集合快照，验证每个 Definition 同时存在于 Assigned 和 Loaded 集合且 digest 匹配；`provider_retry` 和 `fallback` 验证 Definition 集与上一 Attempt 快照一致，不重新读取当前 Loaded 集合。
4. 验证 `capability_search` 位于 Manifest。
5. 递增 `attempt_ordinal_high_water`。
6. 创建 `PREPARED` ModelAttempt 和稳定排序、包含全部实际 model surface 的 `attempt_capability_schemas`；提交后这些行不再依赖当前 Assigned/Loaded 集合。
`PrepareModelAttempt` 事务不得写 Projection Decision。Provider retry 和 fallback 不生成当前 Session 的 Decision candidate batch，也不用旧来源视图覆盖当前 Decision。

### 7.2 `CacheProjectionDecisions`

`PrepareModelAttempt(reason=initial|reactive_compaction)` 成功提交后，Runtime 可以在释放 Context preparation lock 前调用该 best-effort Command。输入包含 `attempt_id`、Attempt 的 Context revision/high-water/Builder 与 Projection digest，以及本次输入实际使用的 candidates。每个 candidate 包含 `anchor_context_item_id`、stage、`decision_key`、`source_set_digest`、`override_set_digest`、tokenizer ID、stage version、config digest 和 `decision_json`。

Store 在独立短事务中验证 Attempt 已存在、来源 metadata 与 Attempt 一致、每个 anchor 属于该 Session 并位于 Attempt high-water 内、键在批内唯一，然后按 `anchor_context_item_id + stage + decision_key` upsert。任一 candidate 无效、约束冲突、Store busy 或写入失败时，Store 回滚整批缓存并返回诊断；它不得修改 Attempt、Step、Run、Context revision 或输入摘要。Runtime 继续执行 `StartModelAttempt`。禁用 Decision 缓存时跳过该 Command。

### 7.3 `StartModelAttempt`

Runtime 在派发 Provider 前调用该 Command。Store 以 revision CAS 把 `PREPARED -> STREAMING` 并写 `started_at`。只有赢得 CAS 的调用者可以发送请求。Provider 派发失败时，Runtime 必须使用 `FailModelStream` 终结 Attempt，不能删除记录。

### 7.4 `MarkAttemptContentStarted`

Model stream gate 在首个 text、thinking 或 Tool part 到达时调用该 Command。Store 只允许 Step 当前的 `STREAMING` Attempt 在 `content_started_at IS NULL` 时写入时间。重复调用幂等返回当前值。终态、旧 Attempt 或 revision 不匹配时返回冲突，事件只能进入诊断。

### 7.5 `FailStepPreparation`

Prompt 构造失败、`PrepareModelAttempt` 返回错误，或 retry/fallback/Reactive Compaction 后无法创建下一 Attempt 时，Runtime 调用该 Command。输入包含 `step_id`、预期 Step/Run revision 和错误。

Store 必须在一个事务中验证 Step 为 `MODEL_STREAMING`、没有 `PREPARED` 或 `STREAMING` Attempt，并且该 Step 没有需要形成 Ledger 的 Call，然后以 CAS 把 Step 和所属 Run 设为 `FAILED`。已经由 `BeginStep` 消费并追加的 Message 和已提交 Compaction 保持不变；不得创建空 ModelAttempt 或 Side-Effect Ledger。竞争失败时调用方重新读取状态，不得覆盖终态。

## 8. CreateStreamCall

同一 ModelAttempt 的 Tool block 由顺序协调器逐个提交。

输入包含：

- Step、ModelAttempt 和 Provider Call ID。
- 原始 selector、Capability ID 和 Definition 摘要。
- 规范化参数或解析错误。
- Policy 值和 Effect Scope。
- Concurrency Analysis。
- 分区决定。

事务必须：

1. 验证 Step 为 `MODEL_STREAMING`，Attempt 是当前 `STREAMING` Attempt。
2. 验证 Provider Call ID 在 Attempt 内尚未使用。
3. 验证 Capability digest 位于该 Attempt Schema Manifest；validation error Call 除外。
4. 递增 Attempt 的 `call_ordinal_high_water`。
5. 验证 Attempt 的开放 Partition。
6. 加入兼容 parallel Partition，或关闭它。
7. 按决定创建 parallel 或 serial Partition。
8. 创建 `WAITING_USER` 或 `QUEUED` Call。Validation error Call 固定为 `QUEUED`。

Call 创建后，Policy 热加载不得改变该 Call。

提交后，Scheduler 检查队首 Partition。它不得在事务内调用 Adapter。

## 9. 模型流结束

### 9.1 `CloseModelStream`

输入包含 `attempt_id`、最终 Assistant 的 Provider-neutral content parts、Provider Cache usage，以及全部存在或全部缺失的可靠 Provider token usage。

顺序协调器必须先等待此前所有 `tool_end` 完成 `CreateStreamCall`。它不等待 Call 执行完成。

事务必须：

1. 验证 Step 为 `MODEL_STREAMING`，Attempt 是当前 `STREAMING` Attempt。
2. 关闭该 Attempt 的开放 parallel Partition。
3. 如果该 Partition 的 Call 均已完成，设置 `completed_at`。
4. 创建 Assistant Message 和 TurnGroup；存在 Call 时 Group 为 `OPEN` 且不创建 ContextItem，否则创建单项 `COMPLETE` Group 和 ContextItem。
5. 把 Attempt 设为 `COMPLETED`，并在 Attempt 保存可靠 token usage 和缓存诊断。
6. 设置 `steps.stream_closed=1`。
7. 没有 Call 时完成 Step。
8. 有 Call 时设置 Step 为 `WAITING_CALLS`，并设置 Run 为 `WAITING`。

如果没有 Call，Store 根据 PendingMessage 决定 Run 为 `READY` 或 `COMPLETED`。

提交后，Runtime 尝试执行 `YieldStepResults`。

### 9.2 `FailModelStream`

对于 Prompt 大小错误，Runtime 必须先排除可执行的 Reactive Compaction。媒体大小错误不能进入 Reactive Compaction。

输入包含 `attempt_id`、错误、已接收的 Provider-neutral content parts 和 `disposition=retry|final`。顺序协调器必须先等待此前所有完整 `tool_end` 完成 `CreateStreamCall`。旧 Attempt 或迟到事件不能调用该 Command 推进状态。

`disposition=retry` 只在 Attempt 的 `content_started_at IS NULL` 且没有 Call 时有效。Store 把 Attempt 设为 `FAILED`，但保持 Step 为 `MODEL_STREAMING` 和 Run 为 `RUNNING`。提交后 Runtime 可以按显式策略执行 `PrepareModelAttempt(reason=provider_retry|fallback)`。

`disposition=final` 的事务：

1. 把当前 Attempt 设为 `FAILED`，关闭其开放 Partition。
2. 保留已 `COMPLETED` 或 `YIELDED` 的 Call 和 Result。
3. 为 `WAITING_USER` 和 `QUEUED` Call 创建取消 Result。
4. 为 `EXECUTING` Call 创建 interrupted Result，并按需设置 `outcome_unknown=true`。
5. 有部分 text 或 thinking 时，创建带 `incomplete=true` 的不可直接编辑 Assistant Message；没有 Call 时同时创建单项完整 TurnGroup 和 ContextItem。
6. Attempt 有 Call 时，以 `attempt_id` 为幂等键按 `call_ordinal` 创建或复用 Failed Attempt Side-Effect Ledger Message、完整 `side_effect_ledger` TurnGroup 和可见单项 ContextItem；Message `structured_json` 保存 Result/Artifact ID 引用，不创建孤立 Result ContextItem，Call 保持 `COMPLETED`。
7. 把 Step 和 Run 设为 `FAILED`。

Ledger 创建必须分配新的 Context ordinal 并递增 Session Context revision。相同 `attempt_id` 的 Message、TurnGroup 和 ContextItem 一起幂等创建；竞争者返回同一组记录。最终失败提交后，Runtime 取消模型和执行中 Adapter。Claim Coordinator 等到底层执行 settled 后，再释放这些执行中 Call 的 `ActiveExecutionLease`，并唤醒两个调度器。失败 Step 不执行正常 Yield，也不自动开始新模型请求。没有 Call 时不得创建空 Ledger。

## 10. 用户决定

### 10.1 `ApproveCall`

Store 验证 Call 为 `WAITING_USER` 和 revision 匹配。然后把 Call 设为 `QUEUED`。

提交后，Scheduler 检查所属 Partition。

### 10.2 `RejectCall`

Store 创建取消 Result，并把 Call 设为：

```text
state=COMPLETED
outcome=cancelled
error_code=user_rejected
```

Store 同时检查 Partition 是否完成。提交后，Scheduler 推进下一 Partition，Runtime 尝试 Yield。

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

Store 提交 `QUEUED -> EXECUTING` 和 `started_at`。

提交后，Execution Runtime 调用 Adapter。只有赢得该状态转换的执行者可以派发。

## 12. CompleteCall

Result normalizer 和 Artifact 文件写入在事务前完成。

Command 输入包含 Call revision、Result、Artifact 元数据、outcome 和 `outcome_unknown`。

事务必须：

1. 验证 Call 为 `EXECUTING`。
2. 创建唯一 Result。
3. 创建 Artifact 元数据和关系。
4. 设置 `state=COMPLETED`。
5. 保存 outcome 和错误码。
6. 对 LLM-owned Call，检查所属 Partition 是否已关闭且全部完成。
7. 对完成的 LLM-owned Partition，设置 `completed_at`。

提交后，Claim Coordinator 释放 `ActiveExecutionLease`，并唤醒 Partition Scheduler 和 Direct Call Coordinator。Runtime 也尝试 Yield。

解析失败等内部屏障仍使用 `StartCallExecution` 和 `CompleteCall`。它不调用外部 Adapter。

## 13. YieldStepResults

该 Command 是唯一的有序 Result 屏障。

Store 必须验证：

- Step 为 `WAITING_CALLS`。
- `stream_closed=1`。
- 所有 Partition 已关闭。
- 所有 Partition 已完成。
- 所有 Call 为 `COMPLETED`。

事务按 `call_ordinal`：

1. 把 Assistant Message ContextItem 写入 response 的 `OPEN` TurnGroup。
2. 按顺序把 Result ContextItem 追加到同一 Group。
3. 把 Call 设为 `YIELDED`。
4. 设置 `yielded_at`。
5. 把 TurnGroup 设为 `COMPLETE`。
6. 完成 Step。
7. 把 Run 设为 `READY`。

提交后，Agent Runtime 启动下一次 Context preparation。Runtime 必须先判断 Automatic Compaction，再调用 `BeginStep`。新 PendingMessage 会在该 Step 中按 FIFO 消费。

## 14. Direct Call

### 14.1 `CreateDirectCall`

输入包含 `client_id`、`client_request_id`、Definition、参数、请求摘要、Effect Scope 和 Concurrency Analysis。

Store 先查询唯一键。相同请求返回原 Call。摘要冲突返回 `DIRECT_REQUEST_KEY_CONFLICT`。

新请求创建带 `concurrency_json` 的独立 `QUEUED` Call。提交后，Direct Call Coordinator 请求 Instance Claim Coordinator 原子检查实例全局上限、Adapter 上限和 Claim，再派发 Call。

### 14.2 Direct Complete

Direct Call 使用 `StartCallExecution` 和 `CompleteCall`。它没有 Partition，也不执行 Yield。

### 14.3 `IncludeResult`

Store 验证 Result、目标 Agent 和 Context revision。然后创建 Result ContextItem。

Include 不复制 Result 或 Artifact。重复 Include 会创建新的 ContextItem。

## 15. Cancel

### 15.1 `CancelCall`

Call 为 `WAITING_USER` 或 `QUEUED` 时，Store 直接创建取消 Result 并设为 `COMPLETED`。

Call 为 `EXECUTING` 时，Store 创建取消 Result，并设为 `COMPLETED + outcome=cancelled`。Capability 可能有副作用时，Store 设置 `outcome_unknown=true`。

对于 LLM-owned Call，Store 同时重新计算 Partition 完成状态。事务提交后，Execution Runtime 发送 AbortSignal，Scheduler 推进后续 Partition，Runtime 尝试 Yield。Claim Coordinator 保留 `ActiveExecutionLease`，直到 Adapter Promise settled 或 Worker 进程退出。释放 Lease 后，Coordinator 唤醒 Partition Scheduler 和 Direct Call Coordinator。

### 15.2 `CancelRun`

Store 把 Run、当前 Step 和当前非终态 ModelAttempt 设为 `CANCELLED`。

Store 关闭当前开放 Partition。

- `WAITING_USER` 和 `QUEUED` Call 形成取消 Result。
- `EXECUTING` Call 形成取消 Result，并按需设置 `outcome_unknown`。
- 已 `COMPLETED` 或 `YIELDED` Call 不变。
- 尚未 Yield 的 `OPEN` TurnGroup 设为 `ABORTED`。存在 Call 时原子追加可见 Failed Attempt Side-Effect Ledger ContextItem，并递增 Context revision。

提交后，Runtime 取消模型和 Worker。Claim Coordinator 保留每个 `ActiveExecutionLease`，直到对应 Adapter Promise settled 或 Worker 进程退出。释放 Lease 后，Coordinator 唤醒 Partition Scheduler 和 Direct Call Coordinator。

## 16. Recovery

启动时，Store 在开放业务请求前执行 `RecoverRuntime`。

`RecoverRuntime` 首先固定所有在扫描开始时处于 `EXECUTING` 的 Call。它不依赖 Call 的 source 或 Step 状态。每个 Call 都形成 `COMPLETED + outcome=interrupted` Result。Call 可能有副作用时，Store 同时设置 `outcome_unknown=true`。

Recovery 随后把所有 `PREPARED` 或 `STREAMING` ModelAttempt 设为 `INTERRUPTED`。启动前已终态 Attempt 不修改。恢复扫描后到达的 Provider 事件因 Attempt fencing 只能写诊断。

### 16.1 `MODEL_STREAMING` Step

- Step 设为 `INTERRUPTED`。
- Run 设为 `INTERRUPTED`。
- 扫描开始时为 `EXECUTING` 的 Call 已按 Recovery 全局规则终结。
- 未执行的 `WAITING_USER` 和 `QUEUED` Call 形成 `outcome=cancelled` Result。
- 已完成 Call 保持不变。
- 尚未 Yield 的 `OPEN` TurnGroup 设为 `ABORTED`。
- Attempt 曾创建 Call 时，Recovery 按终结后的 Call 状态创建或复用可见 Failed Attempt Side-Effect Ledger ContextItem；`attempt_id` 唯一键使 Message、TurnGroup 和 ContextItem 一起防止重复，Call 不进入 `YIELDED`。

### 16.2 `WAITING_CALLS` Step

扫描开始时存在 `EXECUTING` Call 时：

- Step 和 Run 设为 `INTERRUPTED`。
- 执行中 Call 已按 Recovery 全局规则形成 interrupted Result。
- `WAITING_USER` 和 `QUEUED` Call 形成取消 Result。
- 对应 Model stream 已正常关闭的 Attempt 保持 `COMPLETED`；只把 Step 和 Run 设为 `INTERRUPTED`。存在 Call 时追加以该 Attempt 为键的可见 Failed Attempt Side-Effect Ledger ContextItem。
- 尚未 Yield 的 `OPEN` TurnGroup 设为 `ABORTED`。

不存在 `EXECUTING` Call 时：

- `WAITING_USER` 保持等待。
- `QUEUED` Call 可以在 Recovery 完成后继续派发。
- 全部 Call 已 `COMPLETED` 时，Recovery 可以执行 `YieldStepResults`。

继续派发从未执行的 `QUEUED` Call 不是重试。

### 16.3 Direct Call

- 扫描开始时为 `EXECUTING` 的 Direct Call 按 Recovery 全局规则终结。
- `QUEUED` Direct Call 可以在 Recovery 后首次派发。

### 16.4 Recovery 结果

Recovery 不自动重试任何 ModelAttempt 或曾进入 `EXECUTING` 的 Call。用户重试必须创建新 Run、Step、ModelAttempt 或使用新的 Direct Call 请求键。

Recovery 也不恢复 Reactive Compaction 后尚未派发或尚未完成的 ModelAttempt。此类 `MODEL_STREAMING` Step 按 16.1 节进入 `INTERRUPTED`。Reactive retry 是同一进程内创建的新 Attempt，不是可恢复任务。

Recovery 提交完成后，Server 才能启动 Scheduler 和监听业务 Route。

## 17. 提交后动作

每个提交后动作必须携带对象 ID 和已提交 revision。动作开始前必须重新读取当前状态。

如果状态已经变化，动作退出。它不得重复事务或重复外部副作用。

RuntimeEvent 和日志都在提交后发送。发送失败不改变业务状态。
