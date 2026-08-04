<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# 04 Agent、Context 与 Model Runtime

本册定义 Task、Agent、PendingMessage、Run、Step、Context、Fork、Compaction 和模型流。

## 1. Task 与 Agent

Task 是 Agent 树的容器。一个 Task 可以有多个 Root Agent。

Root Agent 和 Subagent 使用同一个 `AgentRuntime`。实现不得根据 `is_subagent` 选择另一套状态机。

```ts
export interface AgentRecord {
  readonly agentId: string
  readonly taskId: string
  readonly parentAgentId: string | null
  readonly isSubagent: boolean
  readonly name: string
  readonly model: string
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

- 当前 Run。
- PendingMessage 顺序号。
- ContextItem 顺序号。
- Context revision。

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
READY -> RUNNING -> WAITING -> RUNNING
  |         |          |
  +-------> COMPLETED
  +-------> FAILED
  +-------> CANCELLED
  +-------> INTERRUPTED
```

- `READY` 表示可以开始 Step。
- `RUNNING` 表示模型流或当前分区正在执行。
- `WAITING` 表示 Call 等待用户或执行结果。

Run 终态后，新用户消息创建新 Run。用户重试也创建新 Run。

## 5. BeginStep

`BeginStep` 使用短事务：

1. 验证 Run 为 `READY`。
2. 读取当前 Context revision。
3. 按 FIFO 读取 PendingMessage。
4. 把对应 Message 追加为 ContextItem。
5. 删除已消费 PendingMessage。
6. 创建 `MODEL_STREAMING` Step。
7. 把 Run 设为 `RUNNING`。
8. 保存 Context ordinal 高水位。

事务提交后，Context Builder 构造模型输入。Agent Runtime 从 `BeginStep` 开始持有该 Agent 的 Context 构建锁，直到模型输入完成物化。Context 编辑、重排和 Compaction 在构建锁释放后执行。构建锁不覆盖模型请求。构造失败时，Runtime 使用 Store Command 结束 Step 和 Run。

Step 保存 `context_revision_at_start` 和 `context_high_water`。它不保存不可变 PromptManifest。

## 6. Agent Capability 暴露

创建 Agent 时，Capability Registry 计算暴露集合。输入包括：

- 核心默认 Capability。
- 插件自动分配。
- 用户配置。
- Parent 暴露集合。该项只用于 Subagent。

Subagent 默认复制 Parent 暴露集合。插件自动分配不能借创建 Subagent 绕过 Parent 集合。

系统把最终 Definition 写入 `agent_capabilities`。Context Builder 只向模型提供这些 Definition。

配置、插件或环境变化后，既有 Agent 不自动刷新。用户只能在 Agent 没有非终态 Run 时调用 `RefreshAgentCapabilities`。刷新后的下一 Step 使用新集合。

## 7. Subagent Tool

### 7.1 `subagent_create`

```ts
export interface SubagentCreateInput {
  readonly name: string
  readonly forkContext: 'full' | 'compact' | 'none'
  readonly model?: string
  readonly modelReasoningEffort?: string
  readonly initialPrompt?: string
  readonly initialMessage?: string
}
```

Task 和 Parent 从调用 Call 推导。模型和推理强度未提供时，Child 使用 Parent 当前值。

Child 取得 Parent 当前 Policy 预设和 Capability 暴露集合。之后的配置热加载按普通 Agent 规则处理。

`initial_prompt` 作为初始 Context Message。`initial_message` 作为首个 PendingMessage。创建 Child 时必须创建 `READY` Run。缺失的可选项不创建空 Message。

`fork_context=none` 时，`initial_prompt` 和 `initial_message` 至少有一项必须是非空字符串。否则 `subagent_create` 返回 `SUBAGENT_INPUT_REQUIRED`，并且不创建 Agent 或 Run。

### 7.2 `fork_context=full`

Context Engine 构造 Parent 当前有效 Context。它复制从最近 Compaction 或第一项到最新项的范围。

- Message 和 Compaction 创建 Child Message。
- ContextItem 使用新的 ID 和 ordinal。
- Result 和 Artifact 保留引用。
- Parent PendingMessage 不复制。

### 7.3 `fork_context=compact`

Context Engine 先构造 Parent 当前有效 Context，再调用 Compactor。

```ts
export interface CompactForkCacheKey {
  readonly parentAgentId: string
  readonly contextRevision: number
  readonly contextHighWater: number
  readonly compactionModel: string
  readonly compactionConfigDigest: string
}
```

相同 Key 使用 single-flight 和进程内缓存。并发或连续创建的 Child 共享一次 Compactor 调用。

Compactor 返回后，Context Engine 必须重新读取 Parent Context revision 和 high-water。任一值变化时，结果失效。系统必须重新构建或返回冲突。

每个 Child 创建自己的 Compaction Message。缓存只复用输出字节，不共享 Child Message。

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

Context Builder 从最大 ordinal 向前读取 ContextItem：

1. 读取当前最大 ordinal。
2. 在全部项中向前查找最近的 `kind=compaction`。
3. 如果没有 Compaction，则使用 Session 第一项作为边界。
4. 在边界到最大 ordinal 的范围内过滤不可见项。
5. 反转结果。
6. 解析 Message、Result 和 Artifact 引用。
7. 从 Assistant Message 的 Provider-neutral part 和 Result 引用构造 Tool transcript。
8. 为当前 Provider 映射 Tool Call ID 和内容块格式。
9. 加入 Agent Capability Definition。
10. 应用模型输入限制。

Compaction ContextItem 必须进入有效 Context。它是压缩前历史的替代输入。

Result 和 Artifact 可以来自其他 Agent。Message 必须属于当前 Agent。

如果 Fork 在一组 Tool turn 中间截断，Prompt Builder 只输出已经同时具有 `tool_use` 和 Result 的完整 Tool turn。它保留该 Assistant Message 中的普通 text part，但不向 Provider 发送缺少 Result 的 `tool_use` part。

## 10. Context 编辑

### 10.1 编辑

用户可以修改当前 Agent 的 Message。Store 必须验证：

- ContextItem 属于目标 Session。
- ContextItem 引用 Message。
- Message 属于目标 Agent。
- ContextItem 不在最近 Compaction 之前。
- `expected_revision` 匹配。

Store 直接更新 Message 正文和 revision。系统不保存 MessageRevision 历史。

用户也可以修改未锁定 ContextItem 的 `visible`。`kind=compaction` 的项必须保持可见。修改正文或可见性都必须递增 Session Context revision。

修改只影响之后的 Context Build。系统不承诺复现修改前的逐字 Prompt。

### 10.2 重排

最近 Compaction ContextItem 是固定边界。用户只能重排该项之后的 ContextItem。

Store 在一个事务中：

1. 验证输入 ID 完整且没有重复。
2. 验证所有项位于未锁定范围。
3. 把目标项移动到临时 ordinal。
4. 写入新的连续 ordinal。
5. 递增 Context revision。

## 11. 普通 Fork

用户选择一个 ContextItem。Context Engine 从该项向前读取到 Session 第一项。

Store 创建同一 Task 中的新 Agent 和 Session。新 Agent 复制源 Agent 的模型、推理强度、Policy 预设和 Capability 暴露集合。

复制规则：

- 每个 Message 和 Compaction 正文取得新的 `message_id`。
- 每个 ContextItem 取得新的 ID 和 ordinal。
- Result 和 Artifact 保留引用。
- 所选项之后的内容不复制。

如果选择位置位于最近 Compaction 之前，新 Agent 不包含该 Compaction。复制后的 Message 可以独立编辑。

## 12. Compaction

普通 Compaction 不使用独立持久化任务。

1. Context Engine 构造当前有效 Context。
2. Compactor 在事务外生成摘要。
3. Context Engine 记录源 Context revision 和高水位。
4. Store 再次验证 revision 和高水位。
5. Store 创建 Compaction Message。
6. Store 追加 `kind=compaction` ContextItem。
7. Store 递增 Context revision。

revision 冲突时，Store 不写摘要。调用者可以重新构建。

旧 ContextItem 不删除。最近 Compaction 之前的项在当前 Session 中锁定。

## 13. Model Gateway

Model Gateway 把 Provider 流转换为统一事件：

```ts
export type ModelStreamEvent =
  | { readonly kind: 'text_delta'; readonly text: string }
  | { readonly kind: 'tool_start'; readonly providerCallId: string }
  | { readonly kind: 'tool_delta'; readonly providerCallId: string; readonly bytes: string }
  | { readonly kind: 'tool_end'; readonly providerCallId: string }
  | { readonly kind: 'stream_end' }
  | { readonly kind: 'stream_error'; readonly error: LensError }
```

普通文本只产生 `stream.delta`。它不得触发 Capability。

Model Gateway 在 `tool_end` 后把完整 block 交给 Call Coordinator。Call Coordinator 不等待 `stream_end`。

## 14. 模型流结束

`stream_end` 到达后，Runtime：

1. 等待此前所有 `tool_end` 完成 Call 持久化。
2. 关闭当前开放分区。
3. 保存包含有序 `text` 和 `tool_use` part 的最终 Assistant Message。
4. 设置 `steps.stream_closed=1`。
5. 没有 Call 时完成 Step。
6. 有 Call 时把 Step 设为 `WAITING_CALLS`，并把 Run 设为 `WAITING`。

如果所有 Call 已经 `COMPLETED`，Store 可以立即 Yield。

如果 Assistant 没有 Call，且没有新 PendingMessage，Run 进入 `COMPLETED`。存在新 PendingMessage 时，Run 回到 `READY`。

## 15. 模型流失败

Model Gateway 失败时，Runtime 先等待此前所有 `tool_end` 完成 Call 持久化。Store 再关闭开放分区。已完成 Result 保持不变。Store 为 `WAITING_USER` 和 `QUEUED` Call 创建取消 Result，并为 `EXECUTING` Call 创建 interrupted Result。Store 按需设置 `outcome_unknown=true`，最后把 Step 和 Run 设为 `FAILED`。

事务提交后，Runtime 取消模型和执行中 Adapter。Claim Coordinator 等到底层 Adapter Promise settled 或 Worker 进程退出后，再释放这些执行中 Call 的 `ActiveExecutionLease`，并唤醒两个调度器。失败 Step 不执行 Yield，也不自动启动下一次模型请求。

新 PendingMessage 保留。用户可以创建新 Run 重试。
