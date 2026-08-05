<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# 07 错误、事件和监控

状态：本册中的 RuntimeEvent、日志、指标和 Trace 设计暂定。

本册定义当前错误合同、Snapshot、RuntimeEvent、结构化日志和健康检查。业务状态仍以 SQLite 为准。

## 1. LensError

模块必须把外部错误转换为 `LensError`。

```ts
export interface LensError {
  readonly code: ErrorCode
  readonly safeMessage: string
  readonly retryable: boolean
  readonly httpStatus: number
  readonly details?: Readonly<Record<string, string | number | boolean | null>>
  readonly cause?: unknown
}
```

`cause` 只供进程内诊断。HTTP、Result、Context 和 RuntimeEvent 不得包含原始异常对象。

## 2. 错误码

### 2.1 Access

| Code | HTTP | 含义 |
|---|---:|---|
| `CLIENT_ID_REQUIRED` | 401 | 缺少客户端标识 Header |
| `CLIENT_ID_INVALID` | 400 | 客户端标识格式无效 |
| `CLIENT_UNVERIFIED` | 403 | pair 文件中的记录未验证 |
| `PAIR_FILE_INVALID` | 503 | 当前没有可用的 pair 文件 |
| `REQUEST_TOO_LARGE` | 413 | 请求超过大小限制 |
| `RESERVED_FIELD_FORBIDDEN` | 400 | 请求提交 Runtime 保留字段 |

### 2.2 Config 与 Plugin

| Code | HTTP | 含义 |
|---|---:|---|
| `CONFIG_INVALID` | 422 | 配置不能通过 Schema |
| `CONFIG_CONFLICT` | 409 | 文件摘要已经变化 |
| `CONFIG_RESTART_REQUIRED` | 202 | 变化已保存，但需要重启 |
| `PLUGIN_LOAD_FAILED` | 503 | 插件无法加载 |
| `PLUGIN_RUNTIME_UNSUPPORTED` | 422 | 插件不支持当前运行时 |
| `CAPABILITY_UNAVAILABLE` | 422 | 已绑定的 Capability Definition 或 Adapter 无法解析 |
| `CAPABILITY_NOT_ASSIGNED` | 422 | 加载请求不在 Agent Assignment 中 |
| `CAPABILITY_NOT_LOADED` | 422 | Call selector 不在当前 Attempt Schema Manifest 中 |

### 2.3 Task、Agent 与 Context

| Code | HTTP | 含义 |
|---|---:|---|
| `TASK_NOT_FOUND` | 404 | Task 不存在 |
| `AGENT_NOT_FOUND` | 404 | Agent 不存在 |
| `AGENT_PARENT_INVALID` | 422 | Parent 不存在、跨 Task 或形成环 |
| `AGENT_BUSY` | 409 | Agent 有非终态 Run，不能刷新 Capability |
| `RUN_TERMINAL` | 409 | Run 已经终结 |
| `REVISION_CONFLICT` | 409 | 对象 revision 已变化 |
| `CONTEXT_LOCKED` | 409 | 目标位于最近 Compaction 之前 |
| `CONTEXT_ORDER_INVALID` | 422 | 重排列表不完整或包含重复项 |
| `CONTEXT_GROUP_INVALID` | 422 | 操作拆分、引用或遇到不完整 TurnGroup |
| `CONTEXT_OVERRIDE_CONFLICT` | 409 | Override 的来源摘要已经变化 |
| `CONTEXT_OVERRIDE_OVERLAP` | 409 | 新 Override 与同一 TurnGroup 中的既有来源覆盖范围相交 |
| `FORK_SOURCE_CHANGED` | 409 | Fork 构建期间源 Context 已变化 |
| `SUBAGENT_TARGET_INVALID` | 422 | 消息目标不满足同 Task Subagent 规则 |
| `SUBAGENT_INPUT_REQUIRED` | 422 | `fork_context=none` 缺少非空初始内容 |

### 2.4 Call 与 Policy

| Code | HTTP | 含义 |
|---|---:|---|
| `CALL_NOT_FOUND` | 404 | Call 不存在 |
| `CALL_STATE_CONFLICT` | 409 | Call state 或 revision 已变化 |
| `CALL_ARGUMENTS_INVALID` | 422 | Tool 参数不能解析或不符合 Schema |
| `CALL_WAITING_USER` | 409 | Call 等待用户决定 |
| `POLICY_PRESET_MISSING` | 409 | 当前预设或 Capability policy 不存在 |
| `DIRECT_REQUEST_KEY_REQUIRED` | 428 | Direct Call 缺少 Idempotency-Key |
| `DIRECT_REQUEST_KEY_CONFLICT` | 409 | 同一请求键绑定不同内容 |
| `PARTITION_CONFLICT` | 409 | Call 不能加入预期分区 |

### 2.5 Model、Worker 与 Result

| Code | HTTP | 含义 |
|---|---:|---|
| `MODEL_STREAM_FAILED` | 502 | Provider 流失败 |
| `MODEL_ATTEMPT_CONFLICT` | 409 | ModelAttempt 已终态、不是当前 Attempt 或 revision 已变化 |
| `MODEL_CONTEXT_LIMIT` | 413 | 模型输入超过 Provider 上下文限制 |
| `MODEL_MEDIA_TOO_LARGE` | 413 | 模型输入中的媒体超过 Provider 限制 |
| `MODEL_TOOL_BLOCK_INVALID` | 422 | Tool block 不完整或无效 |
| `COMPACTION_FAILED` | 502 | 完整 Compaction 请求或提交失败 |
| `WORKER_START_FAILED` | 503 | 子进程不能启动 |
| `WORKER_TIMEOUT` | 504 | Call 超时 |
| `WORKER_CANCELLED` | 409 | Call 已取消 |
| `RESULT_NORMALIZATION_FAILED` | 422 | 输出不能规范化 |
| `RESULT_TOO_LARGE` | 413 | 输出超过上限 |
| `ARTIFACT_NOT_FOUND` | 404 | Artifact 文件不存在 |
| `OUTCOME_UNKNOWN` | 409 | Call 可能已经产生副作用 |

### 2.6 Store 与 Recovery

| Code | HTTP | 含义 |
|---|---:|---|
| `STORE_BUSY` | 503 | Store 队列暂时不可用 |
| `STORE_CONSTRAINT_FAILED` | 409 | 数据关系或唯一约束失败 |
| `MIGRATION_FAILED` | 503 | migration 失败 |
| `RECOVERY_INCOMPLETE` | 503 | Recovery 尚未完成 |
| `INTERNAL_ERROR` | 500 | 未分类内部错误 |

## 3. Snapshot

Snapshot 是客户端读取当前状态的唯一完整入口。

```ts
export interface SnapshotEnvelope {
  readonly instanceEpoch: string
  readonly snapshotRevision: string
  readonly generatedAt: string
  readonly tasks: readonly TaskSnapshot[]
  readonly agents: readonly AgentSnapshot[]
  readonly agentSessions: readonly AgentSessionSnapshot[]
  readonly runs: readonly RunSnapshot[]
  readonly steps: readonly StepSnapshot[]
  readonly modelAttempts: readonly ModelAttemptSnapshot[]
  readonly attemptCapabilitySchemas: readonly AttemptCapabilitySchemaSnapshot[]
  readonly partitions: readonly PartitionSnapshot[]
  readonly calls: readonly CallSnapshot[]
  readonly messages: readonly MessageSnapshot[]
  readonly pendingMessages: readonly PendingMessageSnapshot[]
  readonly contextItems: readonly ContextItemSnapshot[]
  readonly turnGroups: readonly TurnGroupSnapshot[]
  readonly contextOverrides: readonly ContextOverrideSnapshot[]
  readonly attemptSideEffectLedgers: readonly AttemptSideEffectLedgerSnapshot[]
  readonly capabilityAssignments: readonly CapabilityAssignmentSnapshot[]
  readonly loadedCapabilities: readonly LoadedCapabilitySnapshot[]
  readonly results: readonly ResultSnapshot[]
  readonly artifacts: readonly ArtifactSnapshot[]
  readonly attention: readonly AttentionItem[]
}
```

Store 在一个 SQLite 只读事务中生成 Snapshot。`snapshotRevision` 只标识本次读取结果。写入仍使用各可变对象的 `revision`。Snapshot 列出状态发现所需的全部对象 ID、关联键和顺序，但不内联大正文。

`AttemptSideEffectLedgerSnapshot` 返回 `attemptId`、`stepId`、`messageId`、`turnGroupId`、`contextItemId` 和 `terminationKind`。客户端由此可以把异常终结、可见 Ledger Message 和 Context 位置稳定关联。

`StepSnapshot` 必须包含 `reactiveCompactionAttempted`、逻辑轮次状态和当前 Attempt 关联。Provider usage 属于 `ModelAttemptSnapshot`。ModelAttempt Snapshot 还必须包含 Attempt ordinal、reason、Context revision、高水位、预算摘要、Schema/Prefix digest、内容开始标记、缓存 usage、状态和错误码；三个 Provider token usage 字段必须同时有值或同时为空。

`CallSnapshot` 至少包含：

```ts
export interface CallSnapshot {
  readonly callId: string
  readonly attemptId: string | null
  readonly state: 'WAITING_USER' | 'QUEUED' | 'EXECUTING' | 'COMPLETED' | 'YIELDED'
  readonly outcome: 'success' | 'failed' | 'cancelled' | 'interrupted' | null
  readonly callOrdinal: number | null
  readonly partitionOrdinal: number | null
  readonly outcomeUnknown: boolean
  readonly errorCode: string | null
  readonly revision: number
}
```

## 4. RuntimeEvent

当前事件合同只有四个 kind：

```ts
export type RuntimeEvent =
  | StreamDeltaEvent
  | EntityChangedEvent
  | AttentionRequiredEvent
  | RuntimeNoticeEvent
```

通用字段：

```ts
export interface RuntimeEventBase {
  readonly instanceEpoch: string
  readonly sequence: number
  readonly occurredAt: string
  readonly kind: string
}
```

### 4.1 `stream.delta`

用于模型文本、Tool 参数和短进度通知。

```ts
export interface StreamDeltaEvent extends RuntimeEventBase {
  readonly kind: 'stream.delta'
  readonly stepId: string
  readonly attemptId: string
  readonly streamSequence: number
  readonly deltaType: 'text' | 'thinking' | 'tool' | 'progress'
  readonly text?: string
  readonly providerCallId?: string
}
```

`stream.delta` 可以丢失。最终 Assistant、Call 和 Result 必须从 Snapshot 或对象 Route 读取。

### 4.2 `entity.changed`

```ts
export interface EntityChangedEvent extends RuntimeEventBase {
  readonly kind: 'entity.changed'
  readonly entityType: 'task' | 'agent' | 'run' | 'step' | 'model_attempt' | 'call' | 'context' | 'result' | 'capability'
  readonly entityId: string
  readonly revision: number | null
}
```

事件只告诉客户端重新读取对象。

### 4.3 `attention.required`

用于 `WAITING_USER` Call、无效配置和其他需要用户处理的状态。

```ts
export interface AttentionRequiredEvent extends RuntimeEventBase {
  readonly kind: 'attention.required'
  readonly code: string
  readonly entityType: string
  readonly entityId: string
}
```

### 4.4 `runtime.notice`

用于启动、Recovery、配置热加载、插件状态和 SSE 控制提示。

```ts
export interface RuntimeNoticeEvent extends RuntimeEventBase {
  readonly kind: 'runtime.notice'
  readonly code: string
  readonly details?: Readonly<Record<string, string | number | boolean | null>>
}
```

Context Projection 层降级使用 `runtime.notice`，固定诊断 code 为 `context_projection_degraded`。该 code 不是 `LensError`，没有 HTTP status，也不得使 Context Build 或 Provider 请求失败。Automatic Compaction 跳过、完整 Compaction 提交和 Reactive Compaction 结果也可以使用 `runtime.notice`。事件只携带对象 ID、计数、触发原因和诊断 code。它不得携带被裁剪正文或 Compaction 摘要。

## 5. Event Bus 与 SSE

Event Bus 在进程内为事件分配单调 sequence。Server 重启时生成新的 `instanceEpoch`，并从 1 开始计数。

系统不持久化 RuntimeEvent，也不补发断线事件。

订阅者缓冲区满时，Event Bus 尝试发送 `runtime.notice/snapshot_required`，然后关闭订阅。客户端必须读取 Snapshot。

RuntimeEvent 的发布失败不得回滚业务状态。

## 6. 结构化日志

当前基线使用结构化日志。日志分为：

- `operation`：HTTP、模型、Call、Worker 和 Store 操作。
- `audit`：配置修改、插件加载、用户批准、Context 编辑/Override/重排、Projection 重置和 Capability 刷新/加载。
- `diagnostic`：内部错误、性能和调试信息。

`audit` 是日志类别。它不是 SQLite 事务记录。日志失败不得回滚业务状态。

```ts
export interface LogFields {
  readonly timestamp: string
  readonly level: 'debug' | 'info' | 'warn' | 'error'
  readonly class: 'operation' | 'audit' | 'diagnostic'
  readonly event: string
  readonly component: string
  readonly correlationId?: string
  readonly clientId?: string
  readonly taskId?: string
  readonly agentId?: string
  readonly runId?: string
  readonly stepId?: string
  readonly attemptId?: string
  readonly callId?: string
  readonly state?: string
  readonly outcome?: string
  readonly durationMs?: number
  readonly errorCode?: string
  readonly configDigest?: string
  readonly contextRevision?: number
  readonly contextHighWater?: number
  readonly contextWindowTokens?: number
  readonly outputReserveTokens?: number
  readonly safetyMarginTokens?: number
  readonly contextBudgetDecision?: 'proceed' | 'project' | 'compact' | 'reject'
  readonly capabilityCatalogDigest?: string
  readonly schemaManifestDigest?: string
  readonly schemaCount?: number
  readonly promptPrefixDigest?: string
  readonly promptSegmentTokenCounts?: string
  readonly providerCacheStatus?: 'disabled' | 'unsupported' | 'miss' | 'write' | 'hit' | 'unknown'
  readonly providerCacheReadTokens?: number
  readonly providerCacheWriteTokens?: number
  readonly inputBytes?: number
  readonly outputBytes?: number
  readonly providerInputTokens?: number
  readonly providerOutputTokens?: number
  readonly providerContextWindowTokens?: number
  readonly projectedInputTokens?: number
  readonly projectionStagesApplied?: string
  readonly projectionTokensRemoved?: number
  readonly compactionTrigger?: 'manual' | 'automatic' | 'reactive' | 'fork'
  readonly preservedItemCount?: number
  readonly reactiveCompactionAttempted?: boolean
}
```

Context Projection 和 Compaction 日志必须区分“层未启用”“低于阈值”“执行成功”“降级继续”和“请求失败”。usage 缺失时不得记录推测值。省略范围只记录长度和来源 ID，不记录正文。

每个 ModelAttempt 至少记录 preparation、CAS 派发、首个内容、正常结束或失败。日志必须包含 Attempt ordinal/reason、Context revision、高水位、预算决定、Schema/Prefix digest、各段 token 数、Provider usage、缓存 usage 和错误码。迟到事件记录原 `attempt_id`、sequence、当前 Attempt ID 和丢弃原因。日志不得用缓存命中推断业务成功。

日志可以引用同一 Agent 中的 Message ID。日志不得通过共享 Message 引用连接多个 Agent。

默认日志不得保存：

- 完整 Prompt。
- 完整 Message 或 Result 正文。
- MAC、硬件 ID 或浏览器指纹。
- 配置 Schema 标记为 secret 的字段。
- Worker 完整环境变量。

诊断模式是否允许正文属于待定项。

## 7. 日志输出

以下内容尚未固定：

- stdout 或文件是否为默认接收器。
- 文件轮转方式。
- 保留期和磁盘配额。
- 慢接收器的丢弃策略。
- 插件日志接收器合同。

无论采用哪种接收器，日志 I/O 都不得阻塞 Store transaction 或 Result 终结。

## 8. 指标与 Trace

指标和 Trace 不属于当前稳定合同。首发实现可以记录以下类别：

- HTTP 延迟和错误。
- Store 队列深度和事务耗时。
- Model stream 耗时。
- Provider input、output 和 context window token。
- Context Projection 各层的执行数、失败数和 token 减少量。
- Context Budget 的 `proceed|project|compact|reject` 数量和预留不足次数。
- Capability Catalog、Loaded 集合和 Attempt Schema token 数。
- Provider Prompt Cache 的命中、写入、未命中和节省 token；未提供可靠 usage 时记为 unknown。
- ModelAttempt retry、fallback、Reactive retry、迟到事件和 fencing 拒绝。
- Automatic Compaction 的触发、投影后跳过、成功和失败。
- Reactive Compaction 的尝试、成功、第二次大小错误和失败。
- Partition 等待和并发数。
- Worker 耗时、超时和取消。
- Result 大小。
- RuntimeEvent 和日志丢弃数。
- Recovery 结果。

指标标签不得使用正文、路径、URL、Agent ID 或 Call ID 等高基数字段。

Trace 默认关闭。启用时，它只记录模块、状态、耗时和错误码。

## 9. Health

| Route | 条件 |
|---|---|
| `GET /health/live` | JavaScript 事件循环可以响应 |
| `GET /health/ready` | 配置、pair 文件、migration、Store 和 Recovery 已就绪 |

Provider、MCP、LSP 或单个插件 Capability 故障不自动使整个 Server 未就绪。核心 Plugin Runtime 启动失败可以使 Server 未就绪。

## 10. 待定项

- RuntimeEvent 是否需要更多专用 kind。
- `stream.delta` 是否发送 Tool 参数正文。
- SSE 慢订阅者的最终控制格式。
- 日志默认接收器。
- 日志轮转、保留和磁盘配额。
- 诊断正文开关。
- 指标名称、Bucket 和导出协议。
- Trace Exporter 和采样策略。

这些内容固定前，插件不得把暂定字段作为长期兼容接口。
