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
| Message/Context | `EnqueueMessage`、`BroadcastMessage`、`EditContext`、`ReorderContext`、`CommitCompaction` |
| Capability | `RefreshAgentCapabilities` |
| Run/Step | `BeginStep`、`CloseModelStream`、`FailModelStream` |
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
6. CallPartition。
7. Call。
8. Result 和 Artifact。
9. Message、PendingMessage 和 ContextItem。

统一顺序减少逻辑死锁和状态遗漏。SQLite 仍只有一个写事务。

## 4. Task 与 Agent Command

### 4.1 `CreateTask`

输入：title。

事务写入 Task。Task 的 `agent_seq_high_water` 初始为 0。

### 4.2 `CreateAgent`

输入：Task、名称、模型、推理强度、Policy 预设和已解析 Capability 暴露集合。

事务必须：

1. 验证 Task。
2. 递增 `agent_seq_high_water`。
3. 创建 Root Agent。
4. 创建唯一 AgentSession。
5. 写 Capability 暴露集合。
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
6. 写复制后的 Message。
7. 写 Result 和 Artifact 引用 ContextItem。
8. 写 Capability 暴露集合。
9. 把 `initial_prompt` 写入初始 Context。
10. 把非空 `initial_message` 写入 PendingMessage。
11. 创建 `READY` Run。

Compact Fork 的缓存输出只作为输入。Store 不写 Parent Compaction。

### 4.4 `ForkAgentContext`

输入包含源 Agent、所选 ContextItem、源 revisions 和复制计划。

事务创建新 Agent 和 Session。Root 源创建 Root。Subagent 源创建相同 Parent 的兄弟 Agent。

Message 必须复制。Result 和 Artifact 只复制 ContextItem 引用。

## 5. Message 与 Context Command

### 5.1 `EnqueueMessage`

事务必须：

1. 验证目标 Agent 和 Session。
2. 创建属于目标 Agent 的 Message。
3. 递增 `pending_seq_high_water`。
4. 创建 PendingMessage。
5. 复用当前非终态 Run，或创建 `READY` Run。

### 5.2 `BroadcastMessage`

Runtime 在事务前计算候选目标。Store 在事务中重新验证目标关系。

Store 为每个目标创建独立 Message 和 PendingMessage。Store 复用目标的非终态 Run。没有非终态 Run 时，Store 创建 `READY` Run。任一目标失败时，整个 Command 回滚。

### 5.3 `EditContext`

Store 查询最近 Compaction ordinal。目标位于该 ordinal 之前时，返回 `CONTEXT_LOCKED`。

Store 可以更新 Message 正文或 ContextItem 可见性。Compaction ContextItem 必须保持可见。Store 必须递增被修改对象和 Session Context revision。

### 5.4 `ReorderContext`

Store 验证完整 ID 集和最近 Compaction 边界。它使用临时 ordinal 处理唯一约束，再写最终顺序。

### 5.5 `CommitCompaction`

Compactor 在事务外返回摘要。

Command 输入包含源 Context revision、高水位和摘要正文。Store 重新检查两项值。匹配时，它创建 Compaction Message 和 ContextItem。

冲突时，Store 不保存摘要。

## 6. Capability 刷新

`RefreshAgentCapabilities` 只能由用户入口触发。

Registry 在事务前构造完整暴露集合。Store 比较 Agent revision，并确认 Agent 没有非终态 Run。然后 Store 在一个事务中替换 `agent_capabilities`。Agent 忙碌时，Store 返回 `AGENT_BUSY`。

## 7. BeginStep

`BeginStep` 必须：

1. 验证 Run 为 `READY`。
2. 验证 Session 的 `current_run_id`。
3. 固定事务开始时的 PendingMessage 最大 `pending_seq`。
4. 按 FIFO 追加对应 Message ContextItem。
5. 删除已消费 PendingMessage。
6. 创建 `MODEL_STREAMING` Step。
7. 保存 Context revision 和高水位。
8. 把 Run 改为 `RUNNING`。

提交后，Runtime 在该 Agent 的 Context 构建锁内构造 Prompt。Prompt 完成物化后，Runtime 释放构建锁并调用 Model Gateway。

## 8. CreateStreamCall

同一 Step 的 Tool block 由顺序协调器逐个提交。

输入包含：

- Step 和 Provider Call ID。
- 原始 selector、Capability ID 和 Definition 摘要。
- 规范化参数或解析错误。
- Policy 值和 Effect Scope。
- Concurrency Analysis。
- 分区决定。

事务必须：

1. 验证 Step 为 `MODEL_STREAMING`。
2. 验证 Provider Call ID 尚未使用。
3. 递增 `call_ordinal_high_water`。
4. 验证开放 Partition。
5. 加入兼容 parallel Partition，或关闭它。
6. 按决定创建 parallel 或 serial Partition。
7. 创建 `WAITING_USER` 或 `QUEUED` Call。Validation error Call 固定为 `QUEUED`。

Call 创建后，Policy 热加载不得改变该 Call。

提交后，Scheduler 检查队首 Partition。它不得在事务内调用 Adapter。

## 9. 模型流结束

### 9.1 `CloseModelStream`

输入包含最终 Assistant 的 Provider-neutral content parts。

顺序协调器必须先等待此前所有 `tool_end` 完成 `CreateStreamCall`。它不等待 Call 执行完成。

事务必须：

1. 验证 Step 为 `MODEL_STREAMING`。
2. 关闭开放 parallel Partition。
3. 如果该 Partition 的 Call 均已完成，设置 `completed_at`。
4. 创建 Assistant Message 和 ContextItem。
5. 设置 `stream_closed=1`。
6. 没有 Call 时完成 Step。
7. 有 Call 时设置 Step 为 `WAITING_CALLS`，并设置 Run 为 `WAITING`。

如果没有 Call，Store 根据 PendingMessage 决定 Run 为 `READY` 或 `COMPLETED`。

提交后，Runtime 尝试执行 `YieldStepResults`。

### 9.2 `FailModelStream`

顺序协调器必须先等待此前所有 `tool_end` 完成 `CreateStreamCall`。事务随后：

1. 关闭开放 Partition。
2. 保留已 `COMPLETED` 或 `YIELDED` 的 Call 和 Result。
3. 为 `WAITING_USER` 和 `QUEUED` Call 创建取消 Result。
4. 为 `EXECUTING` Call 创建 interrupted Result，并按需设置 `outcome_unknown=true`。
5. 把 Step 和 Run 设为 `FAILED`。

提交后，Runtime 取消模型和执行中 Adapter。Claim Coordinator 等到底层执行 settled 后，再释放这些执行中 Call 的 `ActiveExecutionLease`，并唤醒两个调度器。失败 Step 不执行 Yield，也不自动开始新模型请求。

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

1. 创建 Result ContextItem。
2. 把 Call 设为 `YIELDED`。
3. 设置 `yielded_at`。
4. 完成 Step。
5. 把 Run 设为 `READY`。

提交后，Agent Runtime 开始下一 Step。新 PendingMessage 会在该 Step 中按 FIFO 消费。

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

Store 把 Run 和当前 Step 设为 `CANCELLED`。

Store 关闭当前开放 Partition。

- `WAITING_USER` 和 `QUEUED` Call 形成取消 Result。
- `EXECUTING` Call 形成取消 Result，并按需设置 `outcome_unknown`。
- 已 `COMPLETED` 或 `YIELDED` Call 不变。

提交后，Runtime 取消模型和 Worker。Claim Coordinator 保留每个 `ActiveExecutionLease`，直到对应 Adapter Promise settled 或 Worker 进程退出。释放 Lease 后，Coordinator 唤醒 Partition Scheduler 和 Direct Call Coordinator。

## 16. Recovery

启动时，Store 在开放业务请求前执行 `RecoverRuntime`。

`RecoverRuntime` 首先固定所有在扫描开始时处于 `EXECUTING` 的 Call。它不依赖 Call 的 source 或 Step 状态。每个 Call 都形成 `COMPLETED + outcome=interrupted` Result。Call 可能有副作用时，Store 同时设置 `outcome_unknown=true`。

### 16.1 `MODEL_STREAMING` Step

- Step 设为 `INTERRUPTED`。
- Run 设为 `INTERRUPTED`。
- 扫描开始时为 `EXECUTING` 的 Call 已按 Recovery 全局规则终结。
- 未执行的 `WAITING_USER` 和 `QUEUED` Call 形成 `outcome=cancelled` Result。
- 已完成 Call 保持不变。

### 16.2 `WAITING_CALLS` Step

扫描开始时存在 `EXECUTING` Call 时：

- Step 和 Run 设为 `INTERRUPTED`。
- 执行中 Call 已按 Recovery 全局规则形成 interrupted Result。
- `WAITING_USER` 和 `QUEUED` Call 形成取消 Result。

不存在 `EXECUTING` Call 时：

- `WAITING_USER` 保持等待。
- `QUEUED` Call 可以在 Recovery 完成后继续派发。
- 全部 Call 已 `COMPLETED` 时，Recovery 可以执行 `YieldStepResults`。

继续派发从未执行的 `QUEUED` Call 不是重试。

### 16.3 Direct Call

- 扫描开始时为 `EXECUTING` 的 Direct Call 按 Recovery 全局规则终结。
- `QUEUED` Direct Call 可以在 Recovery 后首次派发。

### 16.4 Recovery 结果

Recovery 不自动重试任何曾进入 `EXECUTING` 的 Call。用户重试必须创建新 Run 或使用新的 Direct Call 请求键。

Recovery 提交完成后，Server 才能启动 Scheduler 和监听业务 Route。

## 17. 提交后动作

每个提交后动作必须携带对象 ID 和已提交 revision。动作开始前必须重新读取当前状态。

如果状态已经变化，动作退出。它不得重复事务或重复外部副作用。

RuntimeEvent 和日志都在提交后发送。发送失败不改变业务状态。
