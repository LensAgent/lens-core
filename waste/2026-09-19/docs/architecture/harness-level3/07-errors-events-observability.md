<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# 07 错误、事件和监控

状态：设计参考，不是当前执行基线。RuntimeEvent 基础字段、Snapshot/SSE 握手、漏失检测、轮转 JSONL 结构化日志、Prometheus 文本指标和有界进程内 HTTP Trace 是本文记录的设计意图；实际执行行为以项目源码、migration、配置、脚本和可复核运行结果为准。

本册定义当前错误合同、Snapshot、RuntimeEvent、结构化日志目标和健康检查。SQLite 已提交 Canonical State 仍是唯一业务事实源。Lens 不使用 Event Sourcing；事件与日志不能重建或推进业务状态。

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
| `PAIR_FILE_CAPACITY` | 503 | pair 文件达到记录数或 byte 上限 |
| `REQUEST_TOO_LARGE` | 413 | 请求超过大小限制 |
| `ROUTE_NOT_FOUND` | 404 | 请求路径没有对应 Route |
| `METHOD_NOT_ALLOWED` | 405 | 路径存在，但请求方法不受支持 |
| `RESERVED_FIELD_FORBIDDEN` | 400 | 请求提交 Runtime 保留字段 |
| `SCHEMA_INVALID` | 400 | Route 参数、query 或正文不符合 Schema |
| `STARTUP_PENDING` | 503 | listener 已绑定，但完整 Runtime 尚未就绪 |

### 2.2 Config 与 Capability

| Code | HTTP | 含义 |
|---|---:|---|
| `CONFIG_INVALID` | 422 | 配置不能通过 Schema |
| `CONFIG_CONFLICT` | 409 | 文件摘要已经变化 |
| `ADAPTER_INCOMPATIBLE` | 503 | AdapterManifest 缺失、重复或与 Port、平台、运行时、Effect scope 或合同版本不兼容 |
| `CAPABILITY_DEFINITION_INVALID` | 503 | Capability Definition 不满足 Registry 合同 |
| `CAPABILITY_CONFLICT` | 503 | Registry 出现重复 `capability_id` |
| `CAPABILITY_UNAVAILABLE` | 422 | 已绑定的 Capability Definition 或 Adapter 无法解析 |
| `CAPABILITY_NOT_ASSIGNED` | 422 | 加载请求不在 Agent Assignment 中 |
| `CAPABILITY_NOT_LOADED` | 422 | Call selector 不在当前 Attempt Schema Manifest 中 |
| `SLASH_COMMAND_NOT_FOUND` | 422 | slash command 未注册或命令名无效 |

### 2.3 Task、Agent 与 Context

| Code | HTTP | 含义 |
|---|---:|---|
| `PROJECT_NOT_FOUND` | 404 | Project 不存在 |
| `PROJECT_ARCHIVED` | 409 | 归档 Project 不接受该修改 |
| `PROJECT_NOT_ARCHIVABLE` | 409 | Project 仍有活动 Task 或运行对象 |
| `WORKSPACE_NOT_FOUND` | 404 | Workspace 不存在或不属于目标 Project |
| `WORKSPACE_NAME_INVALID` | 422 | Workspace 名称为空或超过 256 UTF-8 bytes |
| `WORKSPACE_PATH_INVALID` | 422 | Workspace 路径为空、重复、不是绝对目录或超过数量/长度上限 |
| `WORKSPACE_BUSY` | 409 | Workspace 仍被活动 Agent 或非终态 Direct Call 使用 |
| `WORKSPACE_NOT_DELETABLE` | 409 | 默认 Workspace、仍被 Agent 绑定或被 Direct Call 历史引用的 Workspace 不能删除 |
| `SESSION_NOT_FOUND` | 404 | aggregate Session 不存在 |
| `SESSION_ARCHIVED` | 409 | 归档 Session 不接受该修改 |
| `SESSION_NOT_ARCHIVABLE` | 409 | aggregate Session 仍有活动运行对象或 PendingMessage |
| `TASK_NOT_FOUND` | 404 | Task 不存在 |
| `AGENT_NOT_FOUND` | 404 | Agent 不存在 |
| `RUN_NOT_FOUND` | 404 | Run 不存在 |
| `STEP_NOT_FOUND` | 404 | Step 不存在 |
| `MODEL_ATTEMPT_NOT_FOUND` | 404 | ModelAttempt 不存在 |
| `MESSAGE_NOT_FOUND` | 404 | Message 不存在 |
| `PENDING_MESSAGE_NOT_FOUND` | 404 | PendingMessage 不存在或已经被消费 |
| `PENDING_MESSAGE_SET_CONFLICT` | 409 | PendingMessage 重排没有提交当前完整集合 |
| `CONTEXT_ITEM_NOT_FOUND` | 404 | ContextItem 不存在 |
| `AGENT_PARENT_INVALID` | 422 | Parent 不存在、跨 Task 或形成环 |
| `AGENT_BUSY` | 409 | Agent 有非终态 Run，不能刷新 Capability |
| `RUN_TERMINAL` | 409 | Run 已经终结 |
| `RUN_NOT_RETRYABLE` | 409 | Run 不满足显式重试条件 |
| `REVISION_CONFLICT` | 409 | 对象 revision 已变化 |
| `TASK_ARCHIVED` | 409 | 归档 Task 不接受该修改 |
| `TASK_NOT_ARCHIVABLE` | 409 | Task 仍有非终态运行对象 |
| `PURGE_REFERENCE_CONFLICT` | 409 | 受控清理仍存在运行对象或跨 Task 引用 |
| `PAGE_CURSOR_INVALID` | 400 | cursor 无效或不匹配 Route 和过滤条件 |
| `PAGE_REVISION_CONFLICT` | 409 | 分页集合已变化 |
| `SNAPSHOT_TOO_LARGE` | 413 | Runtime Snapshot 超过实体上限 |
| `CONTEXT_LOCKED` | 409 | 目标位于最近 Compaction 之前 |
| `CONTEXT_ORDER_INVALID` | 422 | 重排列表不完整或包含重复项 |
| `CONTEXT_GROUP_INVALID` | 422 | 操作拆分、引用或遇到不完整 TurnGroup |
| `CONTEXT_BUILD_FAILED` | 500 | 未分类的 Context Build 内部错误 |
| `CONTEXT_OVERRIDE_CONFLICT` | 409 | Override 的来源摘要已经变化 |
| `CONTEXT_OVERRIDE_OVERLAP` | 409 | 新 Override 与同一 TurnGroup 中的既有来源覆盖范围相交 |
| `CONTEXT_OVERRIDE_NOT_FOUND` | 404 | ContextOverride 不存在 |
| `FORK_SOURCE_CHANGED` | 409 | Fork 构建期间源 Context 已变化 |
| `SUBAGENT_TARGET_INVALID` | 422 | 消息目标不满足同 Task Subagent 规则 |
| `SUBAGENT_INPUT_REQUIRED` | 422 | `fork_context=none` 缺少非空初始内容 |
| `SESSION_REQUEST_KEY_REQUIRED` | 428 | Session 创建缺少 Idempotency-Key |
| `SESSION_REQUEST_KEY_CONFLICT` | 409 | 同一 Session 创建请求键绑定不同 Task 或正文 |
| `MESSAGE_REQUEST_KEY_REQUIRED` | 428 | 用户 Message 缺少 Idempotency-Key |
| `MESSAGE_REQUEST_KEY_CONFLICT` | 409 | 同一 Message 请求键绑定不同目标或正文 |
| `IDEMPOTENCY_KEY_INVALID` | 400 | Idempotency-Key 重复、长度或字符集无效 |

### 2.4 Call 与 Policy

| Code | HTTP | 含义 |
|---|---:|---|
| `CALL_NOT_FOUND` | 404 | Call 不存在 |
| `CALL_STATE_CONFLICT` | 409 | Call state 不允许当前操作；`expected_revision` 失配仍使用 `REVISION_CONFLICT` |
| `CALL_ARGUMENTS_INVALID` | 422 | Tool 参数不能解析或不符合 Schema |
| `CALL_WAITING_USER` | 409 | Call 等待用户决定 |
| `USER_INPUT_INVALID` | 422 | 用户答案缺失、结构不匹配或不在可选值中 |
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
| `MODEL_TOOL_BLOCK_INVALID` | 422 | Provider Tool block 或 Provider Call ID 无效；正常流结束时确认的不完整 block 只写 ordinal 账本，不使用该错误 |
| `COMPACTION_FAILED` | 502 | 完整 Compaction 请求或提交失败 |
| `MCP_SERVER_UNAVAILABLE` | 502/503 | MCP Server 不可达、拒绝请求或必需环境变量缺失 |
| `MCP_PROTOCOL_ERROR` | 502 | MCP JSON-RPC、Streamable HTTP、JSON Schema、MRTR 或内容块无效 |
| `MCP_TOOL_EXECUTION_FAILED` | 502 | MCP Server 返回 `isError=true` 的工具结果 |
| `CALL_TIMEOUT` | 504 | 非 Worker Capability Adapter 的 Call 超时 |
| `WORKER_START_FAILED` | 503 | 子进程不能启动 |
| `WORKER_EXIT_NONZERO` | 422 | Worker 以非零退出码或 signal 结束 |
| `WORKER_TIMEOUT` | 504 | Worker 子进程 Call 超时 |
| `WORKER_CANCELLED` | 409 | Call 已取消 |
| `RESULT_NORMALIZATION_FAILED` | 422 | 输出不能规范化 |
| `RESULT_TOO_LARGE` | 413 | 输出超过上限 |
| `ARTIFACT_NOT_FOUND` | 404 | Artifact 文件不存在 |
| `RESULT_NOT_FOUND` | 404 | Result 不存在 |
| `RANGE_NOT_SATISFIABLE` | 416 | Artifact Range 无效或不受支持 |
| `OUTCOME_UNKNOWN` | 409 | Call 可能已经产生副作用 |

### 2.6 Store 与 Recovery

| Code | HTTP | 含义 |
|---|---:|---|
| `STORE_BUSY` | 503 | Store 队列暂时不可用 |
| `STORE_UNAVAILABLE` | 503 | Store 尚未启动或已经关闭 |
| `STORE_CONSTRAINT_FAILED` | 503 | Store 已提交状态违反内部关系或 Result 不变量 |
| `MIGRATION_FAILED` | 503 | migration 失败 |
| `RECOVERY_INCOMPLETE` | 503 | Recovery 尚未完成 |
| `INTERNAL_ERROR` | 500 | 未分类内部错误 |

## 3. Snapshot

Runtime Snapshot 是客户端建立当前运行视图的入口。它不是完整历史导出。

Store 在一个 SQLite 只读事务中读取有界运行状态和十进制 `state_revision`。全局 Snapshot 只包含 02A 定义的未归档 Task、Agent、内部 AgentSession、PendingMessage、非终态运行对象、attention 和 Capability 摘要。Project、aggregate Session 和 Session Agent Tree 使用正式 Route，Session Snapshot 读取 Session 范围内的有界对象。Config、pair 和核心运行时合同分别使用 `config_digest`、`pair_digest` 和 `runtime_contract_digest`。

Workspace 列表和详情不进入 Runtime Snapshot，使用 Project-scoped Workspace Route 读取。Workspace 的 `collection_revision` 只因该 Project 的 Workspace 成员、排序或 wire 字段变化而递增；Workspace 更新事件不会替代 Agent detail 读取。Agent detail 返回 `workspace_id`，客户端据此重新读取绑定 Workspace。

终态 Run、Step、ModelAttempt、Partition、Call、Message、Context、Result 和 Artifact 通过 02A 的对象或分页 Route 读取。客户端不得假定 Snapshot 能替代历史 Route。

Snapshot 不得静默截断。达到实体上限时，Access Server 返回 `SNAPSHOT_TOO_LARGE`。客户端必须使用 Task Route 归档不再运行的 Task，再重新读取 Snapshot。

每个允许客户端更新的可变对象仍使用自己的 `revision` 执行 CAS。只通过 owner-scoped 分页 Route 暴露的派生或内部对象可以没有独立 revision。`state_revision` 只用于标识 SQLite 客户端可见事务和检测 SSE 漏失。它不能替代对象 revision。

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
  readonly instance_epoch: string
  readonly subscription_id: string
  readonly sequence: number
  readonly state_revision: string
  readonly metadata_revision: string
  readonly occurred_at: string
  readonly kind: string
}
```

`state_revision` 和 `metadata_revision` 使用 02A 的 `DecimalRevisionStringSchema`。它们是规范的非负 SQLite int64 十进制字符串。实现必须以 `BigInt` 或等价精确整数比较，不得转为 JavaScript `Number` 或执行字典序比较。

`RuntimeEventBase` 是 SSE wire envelope。Event Bus 入队前使用下列 publication 类型：

```ts
type RuntimeDeliveryKey = 'instance_epoch' | 'subscription_id' | 'sequence'
type RuntimeRevisionKey = 'state_revision' | 'metadata_revision'

type WithoutRuntimeEnvelope<T> = T extends RuntimeEventBase
  ? Omit<T, RuntimeDeliveryKey | RuntimeRevisionKey>
  : never

export type RuntimeEventPublication =
  | Omit<EntityChangedEvent, RuntimeDeliveryKey | 'metadata_revision'>
  | WithoutRuntimeEnvelope<Exclude<RuntimeEvent, EntityChangedEvent>>
```

Store 创建 `entity.changed` publication，并提供该事务提交的 `state_revision`。Model Gateway 和其他生产者创建的 publication 不含 revision。Event Bus 入队时从 mirror 为非业务事件补齐两个 revision，并为 `entity.changed` 补齐 `metadata_revision`。Event Bus fanout 时再为每个订阅者加入 `instance_epoch`、`subscription_id` 和连续 `sequence`，形成 `RuntimeEvent`。生产者不得预分配 wire sequence，也不得自行读取 revision mirror。

### 4.1 `stream.delta`

用于模型文本、Tool 参数和短进度通知。

```ts
export interface StreamDeltaEvent extends RuntimeEventBase {
  readonly kind: 'stream.delta'
  readonly project_id: string
  readonly task_id: string
  readonly session_id: string
  readonly agent_id: string
  readonly run_id: string
  readonly step_id: string
  readonly attempt_id: string
  readonly stream_sequence: number
  readonly delta_type: 'text' | 'thinking' | 'tool' | 'progress'
  readonly text?: string
  readonly provider_call_id?: string
}
```

`stream.delta` 可以丢失。最终 Assistant、Call 和 Result 必须从对象 Route 或分页 Route 读取。该事件不能推进客户端的已应用 `state_revision`。

### 4.2 `entity.changed`

```ts
export interface ChangedEntityRef {
  readonly entity_type: 'project' | 'workspace' | 'task' | 'agent' | 'session' | 'pending_message' | 'run' | 'step' | 'model_attempt' | 'partition' | 'call' | 'message' | 'context_item' | 'context_override' | 'result' | 'artifact' | 'capability_assignment' | 'loaded_capability'
  readonly entity_id: string
  readonly owner_id: string | null
  readonly read_route: string
  readonly revision: number | null
  readonly change: 'created' | 'updated' | 'deleted'
  readonly project_id?: string
  readonly task_id?: string
  readonly session_id?: string
  readonly agent_id?: string
}

export interface EntityChangedEvent extends RuntimeEventBase {
  readonly kind: 'entity.changed'
  readonly changes: readonly ChangedEntityRef[]
}
```

每个客户端可见 SQLite 事务发布一个 `entity.changed`。`changes` 必须列出该事务修改的全部客户端可见实体。删除项保留已删除 ID，并使用 `change=deleted`。事件只告诉客户端重新读取对象或使本地缓存失效。它不携带状态补丁。

Projection Decision cache 的写入和重置不是业务提交。它们只推进独立 Projection collection revision，不推进 `state_revision`，也不发布 `entity.changed`。客户端在 CORE-17 cursor 冲突后从第一页重读。

`entity_id` 是实体自己的主 ID。Capability Assignment 和 Loaded Capability 使用 `capability_id`，并把 `agent_id` 放入 `owner_id`。Session 使用 `session_id`，并把 `agent_id` 放入 `owner_id`。PendingMessage 使用 `pending_message_id`，并把 `session_id` 放入 `owner_id`。Partition 使用 `partition_id`，并把 `step_id` 放入 `owner_id`。ContextItem 和 ContextOverride 使用自己的 ID，并把 `agent_id` 放入 `owner_id`。其他实体的 `owner_id` 可以为空。

`read_route` 是已替换 path 参数的相对核心 Route。aggregate Session 指向 `/api/v1/sessions/:session_id`。内部 AgentSession 事件继续指向 Agent 运行 Route。PendingMessage 指向 `/api/v1/pending-messages/:pending_message_id` 对象 Route，并携带对象 revision；对象已经被消费时返回 `404 PENDING_MESSAGE_NOT_FOUND`。Partition 指向 Step partition page，且 `revision=null`。Capability 指向 Agent capability page。ContextItem 指向 Agent Context page。ContextOverride 指向其对象 Route。删除事件的 Route 可以返回 `404`，客户端仍须使本地项失效。

Store 从 Canonical State 推导 `project_id`、`task_id`、aggregate `session_id` 和 `agent_id`。这些字段只表示失效范围，不替代对象读取。Direct Call 没有 Agent、Task 或 Project 归属。Direct Call 的事件可以省略 ownership 字段，Server 不得伪造归属。

### 4.3 `attention.required`

用于 `state=WAITING`、`wait_reason=user_input` 的 Call、无效配置和其他需要用户处理的状态。`CALL_WAITING_USER` 是保留的 HTTP 错误码名称，不是当前生命周期枚举。

```ts
export interface AttentionRequiredEvent extends RuntimeEventBase {
  readonly kind: 'attention.required'
  readonly code: string
  readonly entity_type: string
  readonly entity_id: string
  readonly project_id?: string
  readonly task_id?: string
  readonly session_id?: string
  readonly agent_id?: string
  readonly run_id?: string
  readonly step_id?: string
  readonly attempt_id?: string
}
```

`attention.required` 是界面提示。它不能推进客户端的已应用 `state_revision`。对应状态必须能从 Snapshot 或对象 Route 读取。

### 4.4 `runtime.notice`

用于启动、Recovery、配置热加载和 SSE 控制提示。

```ts
export interface ContextRuntimeNoticeDetails {
  readonly full_context_revision?: number
  readonly full_context_high_water?: number
  readonly work_context_revision?: number
  readonly work_context_digest?: string
  readonly request_context_frame_digest?: string
  readonly token_estimate?: number | null
  readonly token_estimate_confidence?: 'verified' | 'estimated' | 'unknown'
  readonly token_estimator_id?: string
  readonly token_estimator_version?: string
  readonly token_estimate_input_digest?: string
  readonly input_threshold_tokens?: number | null
  readonly budget_decision?: 'reuse' | 'local_project' | 'compact' | 'reject'
  readonly projection_stages?: readonly ('tool_result_budget' | 'snip' | 'microcompact' | 'context_collapse')[]
  readonly compaction_operation_id?: string
}

export interface RuntimeNoticeEvent extends RuntimeEventBase {
  readonly kind: 'runtime.notice'
  readonly code: string
  readonly config_digest?: string
  readonly pair_digest?: string
  readonly runtime_contract_digest?: string
  readonly context?: Readonly<ContextRuntimeNoticeDetails>
  readonly details?: Readonly<Record<string, string | number | boolean | null>>
}
```

`subscription.ready` 和 `heartbeat` 必须同时包含 `metadata_revision` 和三个 digest。其他 notice 可以省略。Config 和 pair Runtime 的每次可见状态变化都递增进程级 `metadata_revision`，但不递增 `state_revision`。

Context Projection 层降级使用 `runtime.notice`，固定诊断 code 为 `context_projection_degraded`。该 code 不是 `LensError`，没有 HTTP status，也不得使 Context Build 或 Provider 请求失败。Automatic Compaction 跳过、完整 Compaction 提交和 Reactive Compaction 结果也可以使用 `runtime.notice`。Context notice 可以携带 Full/Work revision、Work digest、RequestContextFrame digest、estimate、阈值、预算决定、阶段列表和 operation ID。事件不得携带被裁剪正文、完整 Work Context 或 Compaction 摘要。`context` 字段只描述本次诊断，不是 Canonical State。

Cache Planner、Context Strategy 或 fallback sibling preparation 降级可以使用 `runtime.notice`。notice 只携带 Attempt ID、目标 Model Reference、Profile/Strategy ID/version 和枚举诊断，不得携带 Prompt、Profile 正文、Schema、Secret 或 breakpoint 计划。诊断不改变 Canonical State。当前架构不应用 Provider wire hints，因此没有 hint-rejection retry notice。

## 5. Event Bus 与 SSE

Event Bus 为每个订阅连接生成 `subscription_id`，并独立分配连续递增的 wire `sequence`。每个连接的 `subscription.ready` 固定为 sequence 1。Server 重启时生成新的 `instance_epoch`。系统不持久化 RuntimeEvent，也不补发断线事件。

Store Actor 必须按提交顺序执行以下动作：

1. 提交客户端可见业务事务和新 `state_revision`。
2. 更新 Event Bus 的 committed revision mirror。
3. 把该事务唯一的 `entity.changed` publication 入队。
4. 完成 Store Command Promise。
5. 处理下一个 Store Command。

事件入队失败只记录诊断。它不得回滚业务事务。下一业务事件的 revision gap 或心跳必须使客户端重新读取 Snapshot。

Event Bus 在 subscription admission 临界区生成 `subscription_id`、注册订阅者、把 sequence 1 分配给 `subscription.ready`、读取 committed state revision、metadata revision 和三个运行摘要 mirror，并把 ready event 放入空缓冲区。激活订阅者后，写入该订阅的事件依次取得更大的 sequence。业务 publication 在 fanout 时为每个订阅者封装各自的 wire sequence。单播控制事件不得消耗其他订阅的 sequence。02 分册定义完整客户端握手。

Event Bus 必须按 `sse.heartbeatIntervalMs` 发送 `runtime.notice/heartbeat`。心跳包含当前 `state_revision`、`metadata_revision`、`config_digest`、`pair_digest` 和 `runtime_contract_digest`。

每个订阅者分别使用 `sse.maxBufferedEvents` 和 `sse.maxBufferedBytes`。达到任一上限时，Event Bus 尝试发送 `runtime.notice/snapshot_required`，然后关闭订阅。缓冲区无法容纳 notice 时可以直接关闭。客户端必须重新执行握手。

RuntimeEvent 的发布失败不得回滚业务状态。`entity.changed` 以外的事件不能推进客户端的已应用 `state_revision`。

## 6. 结构化日志

结构化日志使用独立于 Fastify logger 的 `StructuredLogRecorder`。Fastify 可以继续使用 `logger: false`。Server、Store、Model Runtime、Execution 和 Worker 必须共享同一个 recorder。日志分为：

- `operation`：HTTP、模型、Call、Worker 和 Store 操作。
- `audit`：配置修改、用户批准、Context 编辑/Override/重排、Projection 重置和 Capability 刷新/加载。
- `diagnostic`：内部错误、性能和调试信息。

`audit` 是日志类别。它不是 SQLite 事务记录。日志失败不得回滚业务状态。

```ts
export interface LogFields {
  readonly timestamp: string
  readonly level: 'debug' | 'info' | 'warn' | 'error'
  readonly class: 'operation' | 'audit' | 'diagnostic'
  readonly event: string
  readonly component: string
  readonly method?: string
  readonly route?: string
  readonly httpStatus?: number
  readonly correlationId?: string
  readonly clientId?: string
  readonly taskId?: string
  readonly agentId?: string
  readonly runId?: string
  readonly stepId?: string
  readonly attemptId?: string
  readonly attemptKind?: 'agent' | 'compaction'
  readonly attemptOrdinal?: number
  readonly attemptReason?: 'initial' | 'provider_retry' | 'fallback' | 'reactive_compaction'
  readonly callId?: string
  readonly capabilityId?: string
  readonly adapterId?: string
  readonly modelReference?: ModelReference
  readonly state?: string
  readonly outcome?: string
  readonly durationMs?: number
  readonly errorCode?: string
  readonly stateRevision?: string
  readonly configDigest?: string
  readonly contextRevision?: number
  readonly contextHighWater?: number
  readonly workContextRevision?: number
  readonly workContextDigest?: string
  readonly requestContextFrameDigest?: string
  readonly tokenEstimate?: number
  readonly postProjectionTokenEstimate?: number
  readonly tokenEstimateConfidence?: 'verified' | 'estimated' | 'unknown'
  readonly tokenEstimatorId?: string
  readonly tokenEstimatorVersion?: string
  readonly inputThresholdTokens?: number
  readonly contextWindowTokens?: number
  readonly outputReserveTokens?: number
  readonly safetyMarginTokens?: number
  readonly contextBudgetDecision?: 'reuse' | 'local_project' | 'compact' | 'reject'
  readonly capabilityCatalogDigest?: string
  readonly schemaManifestDigest?: string
  readonly schemaCount?: number
  readonly modelHarnessProfileId?: string
  readonly modelHarnessProfileVersion?: number
  readonly modelHarnessProfileDigest?: string
  readonly sourceDigest?: string
  readonly contextProjectionDigest?: string
  readonly providerRequestDigest?: string
  readonly preparationDigest?: string
  readonly contextStrategyId?: string
  readonly contextStrategyVersion?: string
  readonly toolOrderDigest?: string
  readonly promptPrefixDigest?: string
  readonly requestFingerprint?: string
  readonly providerVisibleFingerprint?: string
  readonly cacheFirstDivergentOrdinal?: number
  readonly cacheDivergenceReason?: 'segment_added' | 'segment_removed' | 'segment_identity_changed' | 'content_changed' | 'cache_eligibility_changed'
  readonly cacheStableSegmentCount?: number
  readonly cacheDynamicSegmentCount?: number
  readonly cacheUnknownSegmentCount?: number
  readonly cachePrefixBarrierOrdinal?: number
  readonly promptSegmentTokenCounts?: string
  readonly providerCacheStatus?: 'disabled' | 'unsupported' | 'miss' | 'write' | 'hit' | 'unknown'
  readonly providerCacheReadTokens?: number
  readonly providerCacheWriteTokens?: number
  readonly inputBytes?: number
  readonly outputBytes?: number
  readonly changeCount?: number
  readonly purgedTaskCount?: number
  readonly deletedArtifactFileCount?: number
  readonly providerInputTokens?: number
  readonly providerOutputTokens?: number
  readonly providerContextWindowTokens?: number
  readonly projectionStagesApplied?: string
  readonly projectionTokensRemoved?: number
  readonly compactionTrigger?: 'manual' | 'automatic' | 'reactive' | 'fork'
  readonly preservedItemCount?: number
  readonly reactiveCompactionAttempted?: boolean
}
```

`modelReference` 必须使用完整 `provider/model`。结构化日志、RuntimeEvent、诊断和指标不得用裸模型名，也不得用独立 `providerId + model` 作为模型标识。Provider Adapter 可以在进程内拆分 Model Reference，但不得把拆分结果作为公共标识输出。

Auto Review 日志只能引用 Call ID 和已提交的 `auto_review_passed`。它不得包含 Review 的 Model Reference、Prompt、响应、reason、错误、usage、retry 或 fallback 信息。

Context Projection 和 Compaction 日志必须区分“层未启用”“低于阈值”“执行成功”“降级继续”和“请求失败”。每次 preparation 必须记录本次 preflight estimate、估算可信度、estimator ID/version、输入阈值、Work revision/digest 和 RequestContextFrame digest；执行本地转换后必须记录 post-projection estimate。可靠 Provider usage 只用于 postflight 诊断和 estimator 校准，不决定本次 preflight admission。省略范围只记录长度和来源 ID，不记录正文。

每个 Agent ModelAttempt 必须按实际到达的生命周期阶段记录 `model_attempt.prepared`、`model_attempt.dispatch_committed`、`model_attempt.provider_dispatch_started`、`model_attempt.first_content`，并以 `model_attempt.success|failed|cancelled|interrupted` 记录真实终态 outcome。Compaction Attempt 的 Store 阶段使用 `context.compaction.prepared|dispatch_committed|first_content|success|failed|cancelled|interrupted`，Provider 调用开始使用 `context.compaction.provider_dispatch_started`。未到达的阶段不得补写。`dispatch_committed` 表示 `state=PREPARED -> state=RUNNING` 已提交；日志 state 使用 canonical `RUNNING`，不得写物理兼容值 `STREAMING`。

`prepared` 和 Store 状态日志必须记录当前可用的 Attempt kind/ordinal/reason、Full Context revision/high water、Work Context revision/digest、RequestContextFrame digest、`source_digest`、Profile ID/version/digest、Projection/Schema/Tool order/Provider Request/preparation digest、preflight/post-projection estimate、预算决定、Provider/cache usage 和错误码。其他阶段可以只记录关联 ID、Model Reference、state 和该阶段新增的可靠字段。缺失值必须省略，不得推测。日志不得保存完整 Frozen Sampling Round、Frozen Compaction Operation Source、Profile、Processed Context 或 Provider Request。Planner 抛错记录 `cache_planner_failed`，但不得记录成 Step preparation 或模型流失败。

`provider_retry` 日志必须证明 Prepared Model Attempt metadata 相同，并区分重新构造的 Transport Envelope。`fallback` 必须记录固定 `source_digest` 和目标 sibling 的 Profile、Projection、Budget、Strategy、Request 与 Cache metadata。Provider Adapter 解析与 Profile resolver 结果必须分开记录。迟到事件记录原 `attempt_id`、sequence、当前 Attempt ID 和丢弃原因。日志不得用缓存命中推断业务成功。

Call 日志使用 `call.execution.started|success|failed|cancelled|interrupted`、`call.waiting.policy_review|user_input`、`call.review.auto_approved|approved|user_required` 和 `call.result.yielded`。记录至少包含 Call ID、parent/provider Call ID、`call_ordinal`、Capability ID、canonical state/outcome、wait reason、`outcome_unknown`、yielded、Auto Review 结果、错误码和 state revision。它不得把单个 Call 的 `outcome=failed` 记录成 Step 或 Run 失败。模型流失败、Cancel、shutdown 和 Recovery 使用各自终结事件。

HTTP 必须在响应完成后记录成功或失败。成功的 `POST|PUT|PATCH|DELETE` Route 必须另写 `audit` 记录。Store 必须在事务提交、`state_revision` 更新和 `entity.changed` 发布后记录 `store.transaction.committed`。Call 必须记录已提交的 `QUEUED -> RUNNING` 和终态；物理 `EXECUTING` 只作为兼容写列出现。Capability Adapter 与 Worker 必须分别记录开始、完成或失败。

日志可以引用同一 Agent 中的 Message ID。日志不得通过共享 Message 引用连接多个 Agent。

默认日志不得保存：

- 完整 Prompt。
- 完整 Message 或 Result 正文。
- MAC、硬件 ID 或浏览器指纹。
- 配置 Schema 标记为 secret 的字段。
- Worker 完整环境变量。

诊断模式是否允许正文属于待定项。

## 7. 日志输出

`StructuredLogRecorder` 默认保存最近 4096 条记录。每条记录包含进程内单调 `sequence` 和内容 `digest`。`records()` 返回不可变快照。recorder 只接受 `LogFields` 白名单字段。未知字段必须丢弃，因此 Prompt、正文、凭据和 Worker 环境不能通过误传进入记录。

进程内 sink 使用异步 microtask。sink 抛错或 Promise rejection 只递增 `droppedSinkWrites`。它不得改变 HTTP 响应、Store 事务、ModelAttempt、Call、Adapter 或 Worker 结果。`tryWriteLog` 必须吞掉 recorder 故障。Store transaction 内不得调用 sink。

`AgentOpsRecorder` 是独立的 Agent preparation 诊断记录。它默认保存最近 1024 条记录。它不替代 `StructuredLogRecorder`，也不进入 Canonical State。`GET /api/v1/runtime/agent-ops` 只返回该有界窗口，使用 `sequence`/`after_sequence` 读取当前进程快照，不提供 replay 保证。

AgentOps attributes 只能包含 digest、计数、状态、版本和兼容诊断。Recorder 对 secret/token、Prompt、program、arguments、result、content、message、request/response、路径、cwd、环境等字段做 `[REDACTED]` 处理；调用方不得把这些正文作为诊断输入。`GET /api/v1/runtime/logs` 同样只返回 `LogFields` 白名单字段，缺省 100 条、最大 200 条。

默认文件 sink 写入 `<project>/data/logs/lens.jsonl`。配置固定 `enabled`、相对路径、单文件 byte 上限、总文件数和保留天数。达到 byte 上限时，sink 在自己的串行异步队列中把现有文件轮转为 `.1`，依次向更大序号移动，并删除超过文件数或保留天数的旧文件。每条记录使用单行 UTF-8 JSON 和 LF。启动、轮转或写入失败只增加 sink drop 诊断；不得改变业务结果。

文件 sink 的路径和容量配置是 restart-only。日志文件不通过 HTTP 下载，Route 只读取 `StructuredLogRecorder` 的有界内存窗口。外部日志接收器合同仍不属于 v1。

无论采用哪种接收器，日志 I/O 都不得阻塞 Store transaction 或 Result 终结。

## 8. 指标与 Trace

Prometheus Route 使用 0.0.4 文本格式。首发实现记录以下类别：

- HTTP 延迟和错误。
- Store 队列深度和事务耗时。
- Model stream 耗时。
- Provider input、output 和 context window token。
- Context Projection 各层的执行数、失败数和 token 减少量。
- Context Budget 的 `reuse|local_project|compact|reject` 数量、preflight/post-projection estimate 和预留不足次数。
- Capability Catalog、Loaded 集合和 Attempt Schema token 数。
- Cache Planner 的 Request/Provider-visible fingerprint、Segment stability、Prefix Barrier、首个 divergence、breakpoint 计划和降级。
- Provider Prompt Cache 的命中、写入、未命中和节省 token；未提供可靠 usage 时记为 unknown。
- Model Harness Profile 选择、Adapter wire 兼容、模型行为兼容和 fallback 目标跳过。
- ModelAttempt retry、fallback、Reactive retry、迟到事件和 fencing 拒绝。
- Automatic Compaction 的 preflight 触发、本地转换后跳过、成功和失败。
- Reactive Compaction 的尝试、成功、第二次大小错误和失败。
- Partition 等待和并发数。
- Worker 耗时、超时和取消。
- Result 大小。
- 普通 Call 失败、整批 Yield 等待时间，以及包含失败 Result 的 continuation。
- RuntimeEvent 和日志丢弃数。
- Recovery 结果。
- Prepared Model Attempt build latency、sibling isolation、Context Strategy 降级和无有效基线拒绝。
- Agent IR、User Intent Ledger、Evidence Receipt、Evidence Gain、Zero-Gain Streak、Progress Guard、Verification 和 Completion Gate 诊断。指标必须携带来源摘要，不能成为业务事实。
- Adapter Conformance Test、Port version 不匹配、Worktree/Write Lease 冲突和 AgentOps 兼容结果。

指标标签不得使用正文、路径、URL、Agent ID 或 Call ID 等高基数字段。

指标名称和 label 集合必须固定。HTTP 指标只使用 method、注册 route pattern 和 status class；不得使用 URL 原文、ID、路径、正文、client ID 或 correlation ID。进程 gauge 可以在 scrape 时读取 uptime、活动 ModelAttempt、活动 Call、日志 sink drop 和 Trace drop。指标没有 replay 或 Canonical State 语义。

Trace 使用有界进程内 recorder。它只记录 HTTP span 的 sequence、trace/span ID、注册 route pattern、method、status、开始/结束时间、耗时和稳定错误码。Trace Route 使用 `after_sequence` 窗口读取，不提供 replay。Trace 不记录 URL 原文、query、headers、body、client ID、correlation ID 或本地路径。v1 不提供 Trace Exporter、采样或 OTLP。

## 9. Health

CORE-19 `/api/v1/runtime/diagnostics`、CORE-20 `/api/v1/runtime/operations` 和 CORE-21 `/api/v1/runtime/storage` 是只读安全摘要。diagnostics 可以返回 readiness、revision、digest、pending restart 和 Access contract。operations 可以返回活动或未确认对象 ID 与组件状态。storage 可以返回实体计数和十进制 byte 数。CORE-22 `/api/v1/runtime/logs`、CORE-23 `/api/v1/runtime/agent-ops` 和 CORE-35 `/api/v1/runtime/traces` 是有界进程内诊断窗口。CORE-33 `/api/v1/openapi.json` 返回派生 API 描述，CORE-34 `/api/v1/runtime/metrics` 返回 Prometheus 0.0.4 文本。以上 Route 都要求普通 API Access，且不得返回日志正文、Prompt、Provider 请求、Secret、Pair 文件内容、数据库路径、Artifact 根路径或维护写操作；logs/AgentOps 也不得返回完整参数、结果、program 或环境。

| Route | 条件 |
|---|---|
| `GET /health/live` | JavaScript 事件循环可以响应 |
| `GET /health/ready` | 配置、pair 文件、migration、Store 和 Recovery 已就绪 |

Provider、MCP、LSP 或单个 Capability 故障不自动使整个 Server 未就绪。MCP discovery、单个 Server 的网络/协议失败和单个工具拒绝只写 `mcp.server.discovery_failed` 或 `mcp.tool.rejected` 诊断；已注册的 MCP Call 仍按普通 Call 的 Result、错误码和 `outcome_unknown` 合同处理。

## 10. 待定项

- RuntimeEvent 是否增加更多专用 kind。新增 kind 不得改变现有四个 kind 的语义。
- `stream.delta` 是否发送 Tool 参数正文。
- 诊断正文开关。
- Histogram bucket 的扩展集合。
- 外部指标协议、Trace Exporter 和采样策略。

Snapshot/SSE 握手、`state_revision`、四个现有 kind、`subscription.ready`、`heartbeat` 和 `snapshot_required` 不属于待定项。

## 11. PTC errors and observability

PTC 复用普通 ModelAttempt、Call、Result 和 RuntimeEvent 合同。结构化日志记录 `programmatic_tool_run` Capability ID、Provider Call ID、parent Call ID、nested Call ID、`call_ordinal`、canonical state/outcome、`outcome_unknown`、Yield 和终态错误码。当前合同没有 Provider continuation 字段；日志不得推测或保存 continuation，也不得记录 program source、Provider credential、完整 nested arguments 或 Result 正文。

以下错误语义固定：

- Provider/Model 不支持 hosted PTC，或 Adapter 没有可用 native tool：`ADAPTER_INCOMPATIBLE`。
- nested Policy 需要用户交互：`POLICY_REQUIRES_DIRECT_CALL`，并形成 failed Result，不创建长期等待状态。
- Provider 返回无效 Tool block、缺失 ordinal 或无效 parent：`MODEL_TOOL_BLOCK_INVALID` 或 `CALL_STATE_CONFLICT`。
- Provider 结束 hosted program 而没有规范化 `result/status`：root Call 使用 `MODEL_STREAM_FAILED`。
- nested Call 超过 `maxToolCalls`：使用规范化 Call argument failure，且不得创建更多 nested Call。

Root PTC Result 才能产生普通 `tool_continuation_pending` 和 Context 输入；nested Result 只产生 Call/Result/partition 变更。SSE 仍只发布已提交的 `entity.changed`、delta 或 attention 引用，不能把 Provider event 当作 Canonical State。
