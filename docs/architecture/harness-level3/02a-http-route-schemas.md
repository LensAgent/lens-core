<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# 02A HTTP Route Schema

状态：设计参考，不是当前执行基线。本册是 [02 HTTP 与 Access](./02-http-access-contracts.md) 的设计组成部分，记录核心 Route 的请求、响应、分页和错误。实际执行行为以项目源码、migration、配置、脚本和可复核运行结果为准。

## 1. Wire 规则

- JSON 字段使用 `snake_case`。
- ID 是不透明字符串。客户端不得解析 ID。
- 时间使用 UTC RFC 3339 字符串。
- JSON Route 使用 `application/json; charset=utf-8`。
- 普通 JSON 请求默认上限为 4 MiB。`PUT /api/v1/config` 默认上限为 2 MiB。
- 未知字段由 TypeBox Schema 拒绝。可选字段缺失与显式 `null` 不等价。
- Server 创建 `source`、`role`、`authority`、`client_id` 和 Runtime 状态。客户端不得提交这些字段。
- 更新或删除已有可变对象的请求必须携带 `expected_revision` 或配置摘要。带 Idempotency-Key 的创建入口不使用对象 revision。revision 冲突返回 `409 REVISION_CONFLICT`。
- `provider/model` 使用第一个 `/` 分隔 Provider ID 与 Provider 内模型 ID。

`Idempotency-Key` Header 必须且只能出现一次。值区分大小写，不执行 trim，长度为 1 至 128 个 ASCII 字符，并且只允许 `[A-Za-z0-9._:-]`。无效值返回 `400 IDEMPOTENCY_KEY_INVALID`。Session 创建、Message 创建和 Direct Call Route 缺少该 Header 时分别返回 `428 SESSION_REQUEST_KEY_REQUIRED`、`428 MESSAGE_REQUEST_KEY_REQUIRED` 和 `428 DIRECT_REQUEST_KEY_REQUIRED`。CORE-10 至 CORE-12 缺少 Header 时返回 `400 IDEMPOTENCY_KEY_INVALID`。这些 Route 特例必须在 TypeBox 通用缺失字段映射前执行，不能降级为 `SCHEMA_INVALID`。请求摘要使用版本域分隔符和 RFC 8785 JSON Canonicalization Scheme。Session 创建使用 `wire-request-v1`，覆盖已验证的 `client_id`、Route template、`task_id` 和完整 body。Message 使用 `wire-request-v1`，覆盖 `client_id`、目标 Agent ID 和正文。Direct Call 的弃用 Session 兼容请求使用 `wire-request-v1` 并覆盖 `session_id`；无 Session 请求使用 `wire-request-v2`。两者都覆盖 `client_id`、Capability selector、有效 Workspace ID 和原始 arguments。CORE-10 至 CORE-12 的摘要覆盖 `client_id`、Route template、目标 Agent ID 和完整 body。Header 名仍按 HTTP 规则不区分大小写。

### 1.1 共享 TypeBox Schema

实现必须建立以下共享 Schema。示例中的 `maxUtf8Bytes` 是注册到 Ajv 的自定义 keyword。它按 UTF-8 byte 计数。所有 `Type.Object` 都使用 `additionalProperties=false`。`Type.Optional` 只允许字段缺失，不能把显式 `null` 当作缺失。

```ts
const OpaqueIdSchema = Type.String({
  minLength: 1,
  maxLength: 128,
  pattern: '^[A-Za-z0-9._:-]+$'
})

const DigestSchema = Type.String({
  pattern: '^sha256:[0-9a-f]{64}$'
})

const Rfc3339UtcSchema = Type.String({
  format: 'rfc3339-utc'
})

const ShortTextSchema = Type.String({
  minLength: 1,
  maxLength: 256,
  maxUtf8Bytes: 1024
})

const RequestTextSchema = Type.String({
  minLength: 1,
  maxUtf8Bytes: 1048576
})

const ResponseTextSchema = Type.String({
  maxUtf8Bytes: 1048576
})

const ConfigRequestContentSchema = Type.String({
  maxUtf8Bytes: 2097152
})

const ProviderCallIdSchema = Type.String({
  minLength: 1,
  maxUtf8Bytes: 4096,
  pattern: '^[^\\u0000-\\u001F\\u007F]+$'
})

const IdentifierSchema = Type.String({
  minLength: 1,
  maxLength: 64,
  pattern: '^[A-Za-z0-9._:-]+$'
})

const ProviderIdSchema = Type.String({
  minLength: 1,
  maxLength: 128,
  pattern: '^[a-z0-9][a-z0-9._-]*$'
})

const ModelRefSchema = Type.String({
  minLength: 3,
  maxLength: 512,
  maxUtf8Bytes: 512,
  format: 'lens-model-ref'
})

const RevisionSchema = Type.Integer({
  minimum: 0,
  maximum: Number.MAX_SAFE_INTEGER
})

const DecimalRevisionStringSchema = Type.String({
  minLength: 1,
  maxLength: 19,
  pattern: '^(0|[1-9][0-9]*)$',
  format: 'sqlite-int64-decimal'
})

const DecimalByteCountSchema = Type.String({
  minLength: 1,
  maxLength: 20,
  pattern: '^(0|[1-9][0-9]*)$',
  format: 'uint64-decimal'
})

const CollectionRevisionSchema = Type.String({
  minLength: 1,
  maxLength: 256,
  maxUtf8Bytes: 512
})

const EntityIdArraySchema = Type.Array(OpaqueIdSchema, {
  minItems: 1,
  maxItems: 1000,
  uniqueItems: true
})

const CompleteEntityOrderSchema = Type.Array(OpaqueIdSchema, {
  minItems: 1,
  uniqueItems: true
})

const ProjectionStageSchema = Type.Union([
  Type.Literal('tool_result_budget'),
  Type.Literal('snip'),
  Type.Literal('microcompact'),
  Type.Literal('context_collapse')
])

const ProjectionStagesSchema = Type.Array(ProjectionStageSchema, {
  minItems: 1,
  maxItems: 4,
  uniqueItems: true
})

const JsonObjectSchema = Type.Record(Type.String({ minLength: 1 }), Type.Unknown())
```

所有请求和响应字段按名称复用以下规则：

- Harness 生成的 `*_id`、`target_key` 和 `part_id` 使用 `OpaqueIdSchema`。可空字段使用 `Type.Union([OpaqueIdSchema, Type.Null()])`。外部 Provider 生成的 `provider_call_id` 是明确例外，使用 `ProviderCallIdSchema`；Harness 不得把它解释为自身 ID。
- `*_digest` 使用 `DigestSchema`。可空字段显式加入 `Type.Null()`。
- `*_at`、`purge_after` 和 `generated_at` 使用 `Rfc3339UtcSchema`。可空字段显式加入 `Type.Null()`。
- `title`、`name` 和 `policy_preset` 使用 `ShortTextSchema`。`model_reasoning_effort` 使用 `IdentifierSchema`。配置中的 Role 和 Model Harness Profile 也必须使用相同的 reasoning effort 字符集和长度上限。
- 请求中的 `text`、`body_text` 和 `initial_prompt` 使用 `RequestTextSchema`。响应中的 `text` 和 `body_text` 使用允许空字符串的 `ResponseTextSchema`。`ProviderNeutralPart.text`、`MessageDocument.body_text` 和非 null 的 `ResultDocument.text` 都属于响应正文。配置 PUT/validate 请求的 `content` 使用允许空字符串的 `ConfigRequestContentSchema`，使空的无效候选可以进入配置校验并返回 `CONFIG_INVALID`。
- `model` 和 `model_reference` 使用 `ModelRefSchema`。Ajv 的 `lens-model-ref` format 按第一个 `/` 分隔字符串。它使用 `ProviderIdSchema` 校验 Provider ID。其余模型 ID 必须非空，且不得包含 ASCII control 或 whitespace。Provider 内模型 ID 可以包含后续 `/`。Config、Store、Frozen Provider Request 和 Adapter Manifest 必须复用相同校验规则。
- `state_revision` 和 `metadata_revision` 使用 `DecimalRevisionStringSchema`。`sqlite-int64-decimal` format 把值解析为 `BigInt`，并要求 `0 <= value <= 9223372036854775807`。Wire 使用无前导零的规范十进制；Server 和客户端必须按整数比较，不得按字符串或 JavaScript `Number` 比较。
- `collection_revision` 使用 `CollectionRevisionSchema`。它是不透明的一致性令牌，可以是规范十进制、归档 Task 组合值或 digest。客户端只能按完整字符串相等比较，不得解析、排序或假定格式。
- `capability_ids` 和 `turn_group_ids` 使用 `EntityIdArraySchema`。`ordered_turn_group_ids` 必须提交完整集合，因此使用不设 `maxItems` 的 `CompleteEntityOrderSchema`。4 MiB Route 上限仍限制请求总大小。
- Projection reset 的 `stages` 使用 `ProjectionStagesSchema`。
- Direct Call 的 `arguments` 使用 `JsonObjectSchema`。整个请求仍受 4 MiB Route 上限约束。

空字符串不满足普通请求正文 Schema。响应正文和配置请求候选使用上文明确的独立 Schema，不得把它们反向用于 Message、Context 或 Override 写入请求。

成功响应：

```ts
export interface SuccessEnvelope<T> {
  readonly data: T
  readonly correlation_id: string
}
```

错误响应：

```ts
export interface ErrorEnvelope {
  readonly error: {
    readonly code: string
    readonly message: string
    readonly retryable: boolean
    readonly details: Readonly<Record<string, unknown>>
  }
  readonly correlation_id: string
}
```

无响应正文的成功操作仍返回 `SuccessEnvelope<{ readonly ok: true }>`。核心 Route 不返回裸 `204`。

## 2. 分页

历史 Route 使用 keyset pagination：

```ts
export interface PageQuery {
  readonly limit?: number
  readonly cursor?: string
}

export interface Page<T> {
  readonly items: readonly T[]
  readonly next_cursor: string | null
  readonly collection_revision: string
}
```

Path、Query 和 Header 使用以下共享 wire 规则：

- 每个 Route template 中的 path 参数使用同一个 `OpaqueIdSchema`。解码后的值长度为 1 至 128 个 ASCII 字符，只允许 `[A-Za-z0-9._:-]`。缺失、空值、非法 percent encoding 和包含 `/` 的值返回 `400 SCHEMA_INVALID`。
- Query 名区分大小写。未知参数、重复参数、空值和前后空白返回 `400 SCHEMA_INVALID`。Server 不执行 trim。
- Query integer 只接受十进制 `[0-9]+`。转换后必须是 JavaScript safe integer。Query boolean 只接受小写 `true|false`。
- `cursor` 长度为 1 至 4096，只允许 base64url 字符和可选末尾 `=` padding。Server 在 Schema 校验后再验证 cursor 内容和绑定。
- 核心 Header 名按 HTTP 规则不区分大小写。`Idempotency-Key` 和 `Range` 的值不得合并。重复值返回 `400 IDEMPOTENCY_KEY_INVALID` 或 `416 RANGE_NOT_SATISFIABLE`。其他标准 Header 可以存在，不属于 TypeBox 业务字段。
- Route 的 Params Schema 由 template 中的全部 path 参数组成，`additionalProperties=false`。Route 表写“无”时使用空对象 Schema，且不接受业务 Query 字段。

Route 表的 `Request` 列按以下规则解释：GET 列出的 `*Query` 是 Query Schema。DELETE 的 `ExpectedRevisionQuery` 也是 Query Schema。`ArtifactHeaders` 和 `IdempotencyHeaders` 是 Headers Schema。POST、PUT 和 PATCH 的其他类型都是 Body Schema。`A + B` 表示同时应用两个对应位置的 Schema。未列出的 Params、Query 和 Body 使用空对象 Schema。每个 `/api/v1/*` Route 还必须应用 02 定义的 Access Header Schema。

所有名称为 `revision`、`expected_revision`、`expected_agent_revision`、`expected_context_revision` 或 `expected_failed_run_revision` 的请求字段都复用 `RevisionSchema = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })`。该规则同时适用于 Body 和 Query。响应 revision 也必须是非负 safe integer。

Query Schema：

```ts
export interface CapabilityCatalogPageQuery extends PageQuery {
  readonly kind?: 'skill' | 'lsp' | 'tool' | 'function' | 'mcp' | 'command'
  readonly query?: string
}

export interface ContextOverrideTargetPageQuery extends PageQuery {
  readonly turn_group_id: string
  readonly target_kind?: 'turn_group' | 'context_item' | 'message_part' | 'call'
}

export interface TaskPageQuery extends PageQuery {
  readonly archive?: 'active' | 'archived' | 'all'
}

export interface ProjectPageQuery extends PageQuery {
  readonly archive?: 'active' | 'archived' | 'all'
}

export interface TaskAgentPageQuery extends PageQuery {
  readonly parent_agent_id?: string
}

export interface AgentCapabilityPageQuery extends PageQuery {
  readonly view?: 'assigned' | 'loaded' | 'catalog'
}

export interface RunPageQuery extends PageQuery {
  readonly state?: 'READY' | 'RUNNING' | 'WAITING' | 'TERMINAL'
  readonly outcome?: 'success' | 'failed' | 'cancelled' | 'interrupted'
  /** Compatibility filter. It is normalized to state/outcome before Store access. */
  readonly status?: 'READY' | 'RUNNING' | 'WAITING' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'INTERRUPTED'
}

export interface ModelAttemptPageQuery extends PageQuery {
  readonly kind?: 'agent' | 'compaction'
}

export interface ModelAttemptGetQuery {
  readonly diagnostics?: boolean
}

export interface ContextPageQuery extends PageQuery {
  readonly direction?: 'forward' | 'backward'
}

export interface CallPageQuery extends PageQuery {
  readonly source?: 'user' | 'llm'
  readonly state?: 'WAITING' | 'QUEUED' | 'RUNNING' | 'TERMINAL'
    | 'WAITING_REVIEW' | 'WAITING_USER' | 'EXECUTING' | 'COMPLETED' | 'YIELDED'
  readonly wait_reason?: 'user_input' | 'policy_review'
  readonly outcome?: 'success' | 'failed' | 'cancelled' | 'interrupted'
  readonly yielded?: 'true' | 'false'
}

export interface ExpectedRevisionQuery {
  readonly expected_revision: number
}

export interface ExpectedRevisionRequest {
  readonly expected_revision: number
}

export interface IdempotencyHeaders {
  readonly 'idempotency-key': string
}

export interface ArtifactHeaders {
  readonly range?: string
}

export interface EventHeaders {
  readonly 'last-event-id'?: string
}
```

缺省值固定为：`limit=100`、Task `archive=active`、Agent Capability `view=assigned`、Context `direction=backward`、ModelAttempt `diagnostics=false`。其他可选过滤字段缺失时不过滤。Capability Catalog 的 `query` 长度为 1 至 256。`parent_agent_id` 和 `turn_group_id` 使用 `OpaqueIdSchema`。`expected_revision` 是非负 safe integer。Route 实现必须在进入 Handler 前完成上述转换与默认值填充。

Run 查询优先使用 canonical `state`/`outcome`；全局 Call 查询优先使用 canonical `state`、`wait_reason`、`outcome` 和 `yielded`。Run 的 `status` 与 Call 的旧 transition 值仍接受兼容输入，并在进入 Store 前归一化为 canonical 过滤条件：`COMPLETED|FAILED|CANCELLED|INTERRUPTED` 映射为 `state=TERMINAL` 加对应 `outcome`，`WAITING_REVIEW|WAITING_USER` 映射为 `state=WAITING` 加对应 `wait_reason`，`EXECUTING` 映射为 `state=RUNNING`，`COMPLETED|YIELDED` 映射为 `state=TERMINAL` 加 `yielded=false|true`。Store 只按 canonical 列、`yielded_at` 和归一化条件查询。返回的 `RunSummary`、`StepRuntimeSummary`、`ModelAttemptSummary` 和 `CallSummary` 使用 canonical `state`/`outcome`，并显式保留对应 legacy projection。新的客户端不得根据 legacy projection 推导生命周期。

`limit` 默认为 100，最小为 1，最大为 500。cursor 是 opaque base64url 字符串。cursor 绑定 Route、过滤条件摘要、稳定排序键和 collection revision。客户端不得修改 cursor。

归档 Task 的历史集合不可变。活动集合自己的 revision 变化时，Server 返回 `409 PAGE_REVISION_CONFLICT`。无效或不匹配 cursor 返回 `400 PAGE_CURSOR_INVALID`。无关集合的事务不得使 cursor 失效。

`collection_revision` 的来源固定如下：

- Agent Context 使用 `AgentSession.context_revision`。
- 已归档 Task 内的集合使用 `<task revision>:<archived_at>`。受控清理后，Route 返回 `TASK_NOT_FOUND`。
- ContextOverride 集合使用所属 `AgentSession.context_revision`。
- 其他 SQLite 活动集合使用 `collection_revisions` 中与 Route 和 owner 对应的 revision。Project 使用 `projects`。Project Task 使用 `project:<project_id>:tasks`。Task Session 使用 `task:<task_id>:sessions`。Session Agent 使用 `session:<session_id>:agents`。任一返回 item 的 wire 字段、成员、排序或过滤结果变化都递增该值。
- Config 使用配置摘要。pair 文件使用 pair 文件摘要。Live Registry Capability 集合使用本册第 6 节定义的 `catalog_digest`。

整数来源必须序列化为无前导零的规范十进制。归档组合值和 digest 保持上述稳定格式。所有来源都必须满足 `CollectionRevisionSchema`，但客户端只执行完全相等比较。

同一页的对象和 `collection_revision` 必须在同一只读快照中读取。客户端不能跨不同 `collection_revision` 拼接页面。

核心分页 Route 使用以下升序 keyset。反向 Context 读取反转整个排序，不改变 key 定义。

| 集合 | 排序 keyset |
|---|---|
| Project | `(created_at, project_id)` |
| Project Task | `(created_at, task_id)` |
| Task | `(created_at, task_id)` |
| Task Session | `(created_at, session_id)` |
| Task 内 Agent | `(created_seq, agent_id)` |
| Session Agent | `(created_seq, agent_id)` |
| Agent Run | `(created_at, run_id)` |
| Agent 全部 ModelAttempt | `(created_at, attempt_id)` |
| Run Step | `(step_ordinal, step_id)` |
| Step ModelAttempt | `(attempt_ordinal, attempt_id)` |
| Step Partition | `(partition_ordinal, partition_id)` |
| Step Call | `(call_ordinal, call_id)` |
| 全局 Call | `(created_at, call_id)` |
| Agent Context | `(ordinal, context_item_id)` |
| Agent ContextOverride | `(created_at, context_override_id)` |
| Capability 和 Registry | 对应稳定 ID，再使用 definition digest 或 version |

过滤条件是 cursor 绑定摘要的一部分。Server 不得使用 offset pagination，也不得把局部 ordinal 当作跨 Parent 的全局排序键。

## 3. 公共 Snapshot

```ts
export interface Revisioned {
  readonly revision: number
}

export interface ProjectSummary extends Revisioned {
  readonly project_id: string
  readonly name: string
  readonly archived_at: string | null
  readonly created_at: string
  readonly updated_at: string
}

export interface WorkspaceSummary extends Revisioned {
  readonly workspace_id: string
  readonly project_id: string
  readonly name: string
  readonly is_default: boolean
  readonly paths: readonly string[]
  readonly created_at: string
  readonly updated_at: string
}

export interface ProjectDetail {
  readonly project: ProjectSummary
  readonly task_count: number
  readonly active_task_count: number
  readonly session_count: number
}

export interface TaskSummary extends Revisioned {
  readonly task_id: string
  readonly project_id: string
  readonly title: string
  // Task 触碰的 Workspace，按 workspace_id 升序。Task 自己没有 Workspace 字段，绑定在
  // agents.workspace_id 上；一个 Task 可以有多个 Root Agent，因此这里是集合而不是单值，
  // 没有 Agent 的 Task 返回空数组。Server 对整页一次解析，客户端不得按 Task 逐个查询。
  readonly workspace_ids: readonly string[]
  readonly archived_at: string | null
  readonly purge_after: string | null
  readonly created_at: string
  readonly updated_at: string
}

export interface AgentSummary extends Revisioned {
  readonly agent_id: string
  readonly project_id: string
  readonly task_id: string
  readonly session_id: string
  /** Explicit aggregate Session ID; session_id remains a compatibility alias. */
  readonly aggregate_session_id: string
  readonly workspace_id: string | null
  readonly parent_agent_id: string | null
  readonly is_subagent: boolean
  readonly subagent_list: readonly string[]
  readonly name: string
  readonly model_reference: string
  readonly model_reasoning_effort: string
  readonly policy_preset: string
}

export interface SessionSummary extends Revisioned {
  readonly session_id: string
  readonly project_id: string
  readonly task_id: string
  readonly title: string
  readonly root_agent_id: string
  readonly status: 'ready' | 'running' | 'waiting' | 'completed' | 'failed' | 'archived'
  readonly active_run_count: number
  readonly archived_at: string | null
  readonly created_at: string
  readonly updated_at: string
}

export interface RunSummary extends Revisioned {
  readonly run_id: string
  readonly session_id: string
  /** Explicit AgentSession ID; session_id remains a compatibility alias. */
  readonly agent_session_id: string
  readonly retry_of_run_id: string | null
  readonly initial_step_pending: boolean
  readonly tool_continuation_pending: boolean
  readonly state: 'READY' | 'RUNNING' | 'WAITING' | 'TERMINAL'
  readonly outcome: 'success' | 'failed' | 'cancelled' | 'interrupted' | null
  /** Compatibility projection of the physical runs.status column. */
  readonly status: 'READY' | 'RUNNING' | 'WAITING' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'INTERRUPTED'
  readonly created_at: string
  readonly started_at: string | null
  readonly ended_at: string | null
  readonly error_code: string | null
}

export interface TokenEstimateDocument {
  readonly value: number | null
  readonly expected_value: number | null
  readonly safe_value: number | null
  readonly confidence: 'verified' | 'estimated' | 'unknown'
  readonly estimator_id: string
  readonly estimator_version: string
  readonly input_digest: string
}

export interface ModelAttemptSummary extends Revisioned {
  readonly attempt_id: string
  readonly attempt_kind: 'agent' | 'compaction'
  readonly session_id: string
  /** Explicit AgentSession ID; session_id remains a compatibility alias. */
  readonly agent_session_id: string
  readonly step_id: string | null
  readonly operation_id: string | null
  readonly operation_purpose: 'manual' | 'automatic' | 'reactive' | 'fork' | null
  readonly operation_run_id: string | null
  readonly operation_step_id: string | null
  readonly attempt_ordinal: number
  readonly state: 'PREPARED' | 'RUNNING' | 'TERMINAL'
  readonly outcome: 'success' | 'failed' | 'cancelled' | 'interrupted' | null
  /** Compatibility projection of the physical model_attempts.status column. */
  readonly status: 'PREPARED' | 'STREAMING' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'INTERRUPTED'
  readonly reason: 'initial' | 'provider_retry' | 'fallback' | 'reactive_compaction'
  readonly model_reference: string
  readonly model_reasoning_effort: string
  readonly content_started_at: string | null
  readonly provider_input_tokens: number | null
  readonly provider_output_tokens: number | null
  readonly provider_context_window_tokens: number | null
  readonly error_code: string | null
}

export interface CallSummary extends Revisioned {
  readonly call_id: string
  readonly source: 'llm' | 'user'
  /** Effective Workspace for a Direct Call; null for an LLM-owned Agent Call. */
  readonly workspace_id: string | null
  readonly step_id: string | null
  readonly attempt_id: string | null
  readonly partition_id: string | null
  readonly partition_ordinal: number | null
  readonly partition_kind: 'parallel' | 'serial' | null
  readonly call_ordinal: number | null
  readonly requested_capability: string
  readonly capability_id: string | null
  readonly policy_value: 'read_only' | 'workspace_write' | 'external' | 'ask' | 'auto_approve' | 'full_access' | null
  readonly effect_scope: 'read_only' | 'workspace_write' | 'external' | 'full' | null
  readonly parent_call_id: string | null
  readonly state: 'WAITING' | 'QUEUED' | 'RUNNING' | 'TERMINAL'
  readonly wait_reason: 'user_input' | 'policy_review' | null
  /** Compatibility projection of the physical calls.state column. */
  readonly legacy_state: 'WAITING_REVIEW' | 'WAITING_USER' | 'QUEUED' | 'EXECUTING' | 'COMPLETED' | 'YIELDED'
  readonly auto_review_passed: boolean | null
  readonly user_prompt: Readonly<Record<string, unknown>> | null
  readonly outcome: 'success' | 'failed' | 'cancelled' | 'interrupted' | null
  readonly outcome_unknown: boolean
  readonly yielded_at: string | null
  readonly error_code: string | null
}

export interface AgentSessionRuntimeSummary {
  readonly session_id: string
  /** Explicit AgentSession ID; session_id remains a compatibility alias. */
  readonly agent_session_id: string
  readonly agent_id: string
  readonly context_revision: number
  readonly context_high_water: number
  readonly pending_seq_high_water: number
  readonly pending_revision: number
  readonly work_context_revision: number | null
  readonly work_context_digest: string | null
  readonly request_context_frame_digest: string | null
  readonly token_estimate: TokenEstimateDocument | null
}

export interface PendingMessageSummary extends Revisioned {
  readonly pending_message_id: string
  readonly session_id: string
  readonly message_id: string
  readonly pending_seq: number
  readonly created_at: string
}

export interface StepRuntimeSummary extends Revisioned {
  readonly step_id: string
  readonly run_id: string
  readonly step_ordinal: number
  readonly state: 'RUNNING' | 'WAITING' | 'TERMINAL'
  readonly outcome: 'success' | 'failed' | 'cancelled' | 'interrupted' | null
  /** Compatibility projection of the physical steps.status column. */
  readonly status: 'MODEL_STREAMING' | 'WAITING_CALLS' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'INTERRUPTED'
  readonly stream_closed: boolean
  readonly reactive_compaction_attempted: boolean
  readonly assistant_message_id: string | null
  readonly created_at: string
  readonly ended_at: string | null
  readonly error_code: string | null
}

export interface StepHistorySummary extends StepRuntimeSummary {
  readonly input_message_ids: readonly string[]
  readonly goal_message_ids: readonly string[]
  readonly context_revision_at_start: number
  readonly context_high_water: number
}

export interface PartitionRuntimeSummary {
  readonly partition_id: string
  readonly step_id: string
  readonly attempt_id: string
  readonly partition_ordinal: number
  readonly kind: 'parallel' | 'serial'
  readonly is_closed: boolean
  readonly started_at: string | null
  readonly completed_at: string | null
}

export interface AttentionItem {
  readonly code: string
  readonly entity_type: 'task' | 'agent' | 'run' | 'step' | 'model_attempt' | 'call' | 'config'
  readonly entity_id: string
}

export interface CapabilityAssignmentSummary {
  readonly agent_id: string
  readonly capability_id: string
  readonly definition_version: string
  readonly definition_digest: string
  readonly load_mode: 'eager' | 'deferred'
  readonly assigned_by: string
  readonly assigned_at: string
}

export interface LoadedCapabilitySummary extends Revisioned {
  readonly agent_id: string
  readonly capability_id: string
  readonly definition_digest: string
  readonly loaded_by: 'eager' | 'capability_search' | 'user' | 'parent_copy'
  readonly loaded_at: string
}

export interface CapabilityCatalogEntry {
  readonly capability_id: string
  readonly kind: 'skill' | 'lsp' | 'tool' | 'function' | 'mcp' | 'command'
  readonly name: string
  readonly short_description: string
  readonly search_hints: readonly string[]
  readonly load_mode: 'eager' | 'deferred'
  readonly model_surfaces: readonly ('callable_schema' | 'prompt_instruction')[]
  readonly definition_version: string
  readonly definition_digest: string
}

export interface SchemaIssue {
  readonly path: string
  readonly code: string
  readonly message: string
}

export interface AccessContractSummary {
  readonly provider: 'core'
  readonly mode: string
  readonly compatibility_deviations: readonly string[]
}

export interface ContextItemSummary extends Revisioned {
  readonly context_item_id: string
  readonly session_id: string
  readonly ordinal: number
  readonly kind: 'message' | 'result' | 'artifact' | 'compaction'
  readonly source_id: string
  readonly turn_group_id: string
  readonly visible: boolean
  readonly created_at: string
}

export type ProviderNeutralPart =
  | {
      readonly part_id: string
      readonly type: 'text' | 'thinking'
      readonly text: string
    }
  | {
      readonly part_id: string
      readonly type: 'tool_use'
      readonly call_id: string
      readonly provider_call_id: string
      readonly capability_id: string | null
      readonly arguments: Readonly<Record<string, unknown>> | null
    }

export type MessageStructuredData =
  | {
      readonly kind: 'provider_neutral'
      readonly parts: readonly ProviderNeutralPart[]
      readonly incomplete: boolean
      readonly attempt_id: string | null
    }
  | {
      readonly kind: 'compaction'
      readonly metadata: Readonly<Record<string, unknown>>
    }
  | {
      readonly kind: 'side_effect_ledger'
      readonly attempt_id: string
      readonly termination_kind: 'failed' | 'cancelled' | 'interrupted'
      readonly entries: readonly Readonly<Record<string, unknown>>[]
    }
```

## 4. Health

### `ComponentIdentity`

三个 Health Route 共用的组件标识字段。字段值来自安装后的 `package.json`（`version` 与 `lens` 段）和当前进程，不是配置项。

```ts
export interface ComponentIdentity {
  readonly component: 'lens-core'
  readonly software_version: string
  readonly protocols: Readonly<Record<string, number>>
  readonly pid: number
}
```

`protocols` 当前包含 `facet-core-api` 和 `core-executor-rpc` 两个独立整数，由外部管理程序与相邻组件按严格相等比较，不是 SemVer，也没有区间或协商语义。`runtime_contract_digest` 与协议版本无关，不得当作 Facet-Core 协议版本使用。

### `GET /health/live`

不要求客户端白名单。

```ts
export interface LiveResponse extends ComponentIdentity {
  readonly status: 'live'
  readonly instance_epoch: string
}
```

返回：`200 SuccessEnvelope<LiveResponse>`。

### `GET /health/ready`

不要求客户端白名单。该 Route 不创建 `TrustedIngress`，因此 pair 文件无效时仍能返回就绪失败原因。

```ts
export interface ReadyResponse extends ComponentIdentity {
  readonly status: 'ready'
  readonly state_revision: string
  readonly metadata_revision: string
  readonly config_digest: string
  readonly pair_digest: string
  readonly runtime_contract_digest: string
  readonly pending_restart: readonly string[]
  readonly access_contract: AccessContractSummary
}
```

返回：就绪时返回 `200 SuccessEnvelope<ReadyResponse>`。health-only 或运行中失去 readiness 时返回 `503 ErrorEnvelope`。稳定 code 为 `PAIR_FILE_INVALID`、`MIGRATION_FAILED`、`RECOVERY_INCOMPLETE` 或 `STORE_UNAVAILABLE`。Server 必须返回当前首个启动阻断原因，并在 details 中列出其余底层阻断 code。503 的 details 必须同时包含 `ComponentIdentity` 字段：readiness 失败正是外部管理程序需要区分“本组件不健康”和“配置端口被其他程序占用”的时刻，只有成功响应带标识时两种情况无法区分，而据此提供强制终止会终止无关进程。初始配置、TLS 或 listener 在绑定前失败时进程退出，Health Route 不可达；Server 不得为此静默启动另一个 HTTP listener。

### `POST /health/shutdown`

不要求客户端白名单。无 Body、无 Body Schema。

优雅停止是组件自身的控制路径，不是 OS 信号。该 Route 与两个探针一样位于 `/api/v1/` 之外，因此既不经过 readiness 闸门也不经过 pair 白名单：停止一个不就绪的 Core 是主要用例，且调用方是进程管理程序，不是已配对的 Lens 客户端。

```ts
export interface ShutdownResponse extends ComponentIdentity {
  readonly status: 'stopping'
}
```

返回：接受时返回 `202 SuccessEnvelope<ShutdownResponse>`，随后按 [01 分册](./01-stack-and-module-map.md)第 10 节的关闭顺序退出进程。响应必须先写出再开始关闭：管理程序通过轮询观察 Stopped，丢失的确认与“Route 不存在”无法区分。

`listen.host` 可以是 LAN 地址，而该 Route 未被 pair 文件保护，因此必须校验调用方地址：只接受 loopback 远端地址（`127.0.0.0/8`、`::1`，以及双栈监听下的 `::ffff:` 映射形式），其余返回 `403` 且稳定 code 为 `SHUTDOWN_FORBIDDEN`。校验使用原始 socket 远端地址，不使用转发头，否则调用方提供的 header 就能满足这项唯一的检查。非 IP socket 没有远端地址时一律拒绝。

## 5. Runtime Snapshot 与 SSE

### `GET /api/v1/snapshot`

无 query。

```ts
export interface RuntimeSnapshot {
  readonly instance_epoch: string
  readonly state_revision: string
  readonly metadata_revision: string
  readonly config_digest: string
  readonly pair_digest: string
  readonly runtime_contract_digest: string
  readonly generated_at: string
  readonly access_contract: AccessContractSummary
  readonly tasks: readonly TaskSummary[]
  readonly agents: readonly AgentSummary[]
  readonly agent_sessions: readonly AgentSessionRuntimeSummary[]
  readonly pending_messages: readonly PendingMessageSummary[]
  readonly runs: readonly RunSummary[]
  readonly steps: readonly StepRuntimeSummary[]
  readonly model_attempts: readonly ModelAttemptSummary[]
  readonly partitions: readonly PartitionRuntimeSummary[]
  readonly calls: readonly CallSummary[]
  readonly attention: readonly AttentionItem[]
  readonly capability_assignments: readonly CapabilityAssignmentSummary[]
  readonly loaded_capabilities: readonly LoadedCapabilitySummary[]
}
```

`state_revision` 是同一只读事务读取的十进制实例 revision。Snapshot 只包含未归档 Task 和当前运行对象。它不返回完整历史正文。达到 `snapshot.maxRuntimeEntities` 时返回 `413 SNAPSHOT_TOO_LARGE`，并在 details 中返回按类型计数和归档建议。

### `GET /api/v1/events`

Headers 使用 `EventHeaders`。`last-event-id` 长度为 1 至 512，只允许 ASCII visible character，重复值返回 `400 SCHEMA_INVALID`。成功响应为 `text/event-stream`。完整合同见 02 第 8 节和 07 分册。`Last-Event-ID` 不触发回放。

## 6. Config 与 Registry

```ts
export interface ConfigDocument {
  readonly content: string | null
  readonly content_omitted: boolean
  readonly file_size_bytes: string
  readonly file_digest: string
  readonly active_config_digest: string
  readonly file_valid: boolean
  readonly validation_errors: readonly SchemaIssue[]
  readonly applied_hot: readonly string[]
  readonly pending_restart: readonly string[]
}

export interface PutConfigRequest {
  readonly content: string
  readonly expected_file_digest: string
}

export interface ValidateConfigRequest {
  readonly content: string
}

export interface ValidateConfigResponse {
  readonly valid: boolean
  readonly normalized_digest: string | null
  readonly errors: readonly SchemaIssue[]
}
```

PUT 和 validate 请求的 `content` 最多为 2 MiB。Config Runtime 发现外部写入文件超过 2 MiB 时，必须流式计算完整原文的 `file_digest` 和 byte 大小，把候选标记为无效，并添加 `SchemaIssue.code=config_file_too_large`；它不得把文件整体读入常驻内存。`GET /api/v1/config` 对该候选返回 `content=null`、`content_omitted=true` 和实际 `file_size_bytes`。文件不超过上限时返回完整 `content`，包括空字符串，并设置 `content_omitted=false`。`file_size_bytes` 使用 `DecimalByteCountSchema` 的规范 uint64 十进制字符串，客户端不得转为可能丢失精度的 JavaScript `Number`。

| Method | Route | Request | Response |
|---|---|---|---|
| GET | `/api/v1/config` | 无 | `ConfigDocument`；环境变量只返回引用，内联 secret 返回 `<redacted>` 占位符 |
| PUT | `/api/v1/config` | `PutConfigRequest` | `ConfigDocument` |
| POST | `/api/v1/config/validate` | `ValidateConfigRequest` | `ValidateConfigResponse`；校验不写文件 |
| GET | `/api/v1/capabilities` | `CapabilityCatalogPageQuery` | `Page<CapabilityCatalogEntry>` |

`GET /api/v1/capabilities` 读取当前进程的 live Registry Catalog。`kind` 执行精确枚举匹配。`query` 使用 05 分册第 2 节定义的 ASCII 大小写转换、token 匹配和 rank，但不执行加载。存在 `query` 时按 `rank + kind + capability_id + definition_version` 排序，否则按 `kind + capability_id + definition_version` 排序。字符串不使用 locale collation。`catalog_digest` 是对过滤前完整 Catalog Entry wire 数组按无 query 顺序执行 RFC 8785 序列化后计算的 `sha256:` digest。`collection_revision` 使用该 digest。核心 Registry 的任一可见 Catalog 字段变化都会生成新 digest，并使旧 cursor 失效。

`file_digest` 覆盖当前磁盘原文。`active_config_digest` 覆盖当前进程实际使用的 effective config。合法文件中的新 hot 值立即进入 effective config。restart-only 新值只进入 `pending_restart`，直到下次启动成功加载。Runtime Snapshot、SSE 和 ModelAttempt 使用 `active_config_digest`，文中简称 `config_digest`。无效候选文件只改变 `file_digest` 和校验状态，不改变 `active_config_digest`。

`PUT /api/v1/config` 必须先在内存中解析并全量校验 `content`。校验失败时返回 `422 CONFIG_INVALID`，不得写文件，不得改变 `file_digest`、effective config、`active_config_digest`、`pending_restart` 或 `metadata_revision`。合法内容才使用临时文件和原子 rename 写入，再按 01 的 hot/restart 规则更新状态。`POST /api/v1/config/validate` 只验证草稿，始终不写文件。

文件摘要冲突返回 `409 CONFIG_CONFLICT`。无效配置返回 `422 CONFIG_INVALID`。Provider、Runtime Role 或 `provider/model` 无法解析时也返回 `CONFIG_INVALID`。

## 7. Task 与 Agent

```ts
export interface CreateTaskRequest {
  readonly title: string
}

export interface UpdateTaskRequest {
  readonly title: string
  readonly expected_revision: number
}

export interface CreateAgentRequest {
  readonly name: string
  readonly model_reference?: string
  readonly model_reasoning_effort?: string
  readonly policy_preset?: string
  readonly initial_prompt?: string
}

export interface UpdateAgentRequest {
  readonly expected_revision: number
  readonly name?: string
  readonly model_reference?: string
  readonly model_reasoning_effort?: string
  readonly policy_preset?: string
}

export interface EnqueueMessageRequest {
  readonly text: string
}

export interface UpdatePendingMessageRequest {
  readonly text: string
  readonly expected_revision: number
}

export interface ReorderPendingMessagesRequest {
  readonly expected_pending_revision: number
  readonly ordered_pending_message_ids: readonly string[]
}

export interface PendingMessageMutationResponse {
  readonly pending_revision: number
  readonly pending_message: PendingMessageSummary
  readonly message: MessageDocument
}

export interface PendingMessageReorderResponse {
  readonly pending_revision: number
  readonly items: readonly PendingMessageSummary[]
}

export interface SessionTimelineQuery extends PageQuery {
  readonly agent_id?: string
  readonly role?: 'system' | 'user' | 'assistant' | 'tool'
  readonly query?: string
}

export interface SessionTimelineEntry extends MessageDocument {
  readonly agent_name: string
  readonly parent_agent_id: string | null
}

export interface ArchiveTaskRequest {
  readonly expected_revision: number
  readonly purge_after?: string | null
}

export interface RestoreTaskRequest {
  readonly expected_revision: number
}

export interface RetryRunRequest {
  readonly failed_run_id: string
  readonly expected_failed_run_revision: number
}

export interface CancelRunRequest {
  readonly run_id: string
  readonly expected_revision: number
}

export interface TaskDetail {
  readonly task: TaskSummary
  readonly root_agent_count: number
  readonly total_agent_count: number
  readonly active_run_count: number
}

export interface AgentDetail {
  readonly agent: AgentSummary
  readonly session: AgentSessionRuntimeSummary
  readonly active_run: RunSummary | null
}

export interface SessionDetail {
  readonly session: SessionSummary
  readonly root_agent: AgentSummary
  readonly runtime: AgentSessionRuntimeSummary
  readonly active_run: RunSummary | null
  readonly state_revision: string
}

export interface SessionSnapshot {
  readonly state_revision: string
  readonly session: SessionSummary
  readonly agents: readonly AgentSummary[]
  readonly agent_sessions: readonly AgentSessionRuntimeSummary[]
  readonly pending_messages: readonly PendingMessageSummary[]
  readonly runs: readonly RunSummary[]
  readonly steps: readonly StepRuntimeSummary[]
  readonly model_attempts: readonly ModelAttemptSummary[]
  readonly partitions: readonly PartitionRuntimeSummary[]
  readonly calls: readonly CallSummary[]
  readonly messages: readonly MessageDocument[]
  readonly context_items: readonly ContextItemDetail[]
  readonly attention: readonly AttentionItem[]
}

export interface CreateProjectRequest {
  readonly name: string
  readonly workspace_paths: readonly string[]
  readonly create_if_missing?: boolean
}

export interface ProjectBrowseResponse {
  readonly allowed_parent_dir: string
  readonly relative_path: string
  readonly entries: readonly {
    readonly name: string
    readonly is_directory: boolean
  }[]
}

export interface OpenProjectBrowseFolderRequest {
  readonly path?: string
}

export interface OpenInFileManagerResponse {
  readonly opened_path: string
  readonly platform: string
}

export interface ChooseWorkspaceFolderResponse {
  readonly cancelled: boolean
  readonly chosen_path: string
  readonly platform: string
}

export interface CreateWorkspaceRequest {
  readonly name: string
  readonly paths: readonly string[]
  readonly is_default?: boolean
  readonly create_if_missing?: boolean
}

export interface UpdateWorkspaceRequest {
  readonly name: string
  readonly paths: readonly string[]
  readonly expected_revision: number
  readonly create_if_missing?: boolean
}

export interface UpdateProjectRequest {
  readonly name: string
  readonly expected_revision: number
}

export interface UpdateSessionRequest {
  readonly title: string
  readonly expected_revision: number
}

export interface CreateSessionRequest {
  readonly title: string
  readonly model_reference?: string
  readonly model_reasoning_effort?: string
  readonly policy_preset?: string
  readonly workspace_id?: string
  readonly initial_prompt?: string
  readonly initial_message?: string
}

export interface CreateSessionAgentRequest {
  readonly parent_agent_id: string
  readonly name: string
  readonly model_reference?: string
  readonly model_reasoning_effort?: string
  readonly policy_preset?: string
  readonly initial_prompt?: string
}

export interface SessionCreateResponse {
  readonly session: SessionSummary
  readonly agent: AgentSummary
  readonly assignment: AgentCapabilityState
  readonly runtime_session: AgentSessionRuntimeSummary
  readonly run: RunSummary | null
}

export interface SessionAgentCreateResponse {
  readonly agent: AgentSummary
  readonly session: SessionDetail
  readonly assignment: AgentCapabilityState
  readonly run: RunSummary | null
}

export interface EnqueueMessageResponse {
  readonly message_id: string
  readonly pending_seq: number
  readonly run_id: string
}

export interface MessageDocument extends Revisioned {
  readonly message_id: string
  readonly agent_id: string
  readonly role: 'system' | 'user' | 'assistant' | 'tool'
  readonly origin: 'system' | 'user' | 'llm' | 'agent'
  readonly origin_agent_id: string | null
  readonly body_text: string
  readonly structured: MessageStructuredData | null
  readonly created_at: string
  readonly updated_at: string
}
```

| Method | Route | Request | Response |
|---|---|---|---|
| GET | `/api/v1/projects` | `ProjectPageQuery` | `Page<ProjectSummary>` |
| GET | `/api/v1/projects/browse` | `path?: string` query，相对 Executor allowed parent | `ProjectBrowseResponse`。只列出直接子目录，可在 Project 创建前调用 |
| POST | `/api/v1/projects/browse/open` | `OpenProjectBrowseFolderRequest` | `OpenInFileManagerResponse`。在 Executor 所在机器上打开该目录的原生文件管理器（Finder/Explorer/xdg-open）；只在 Executor 有桌面会话时有意义，无桌面会话时返回真实错误而非虚假成功 |
| POST | `/api/v1/projects/choose-folder` | 无 | `ChooseWorkspaceFolderResponse`。显示 Executor 所在机器的原生"选择文件夹"对话框并阻塞等待，直到用户选择或取消（约 10 分钟安全超时，按取消处理）；选中路径必须解析到 EXECUTOR_ALLOWED_PARENT_DIR 之内，否则返回错误 |
| POST | `/api/v1/projects` | `CreateProjectRequest` | `ProjectSummary`，状态 `201`。创建 Project 的默认 Workspace 并导入一个或多个实际目录 |
| GET | `/api/v1/projects/:project_id` | 无 | `ProjectDetail` |
| PATCH | `/api/v1/projects/:project_id` | `UpdateProjectRequest` | `ProjectSummary` |
| POST | `/api/v1/projects/:project_id/archive` | `ExpectedRevisionRequest` | `ProjectSummary` |
| POST | `/api/v1/projects/:project_id/restore` | `ExpectedRevisionRequest` | `ProjectSummary` |
| GET | `/api/v1/projects/:project_id/tasks` | `ProjectPageQuery` | `Page<TaskSummary>` |
| POST | `/api/v1/projects/:project_id/tasks` | `CreateTaskRequest` | `TaskSummary`，状态 `201` |
| GET | `/api/v1/projects/:project_id/workspaces` | `PageQuery` | `Page<WorkspaceSummary>` |
| POST | `/api/v1/projects/:project_id/workspaces` | `CreateWorkspaceRequest` | `WorkspaceSummary`，状态 `201` |
| GET | `/api/v1/projects/:project_id/workspaces/:workspace_id` | 无 | `WorkspaceSummary` |
| PATCH | `/api/v1/projects/:project_id/workspaces/:workspace_id` | `UpdateWorkspaceRequest` | `WorkspaceSummary` |
| DELETE | `/api/v1/projects/:project_id/workspaces/:workspace_id` | `expected_revision` query | `{workspace_id; project_id; deleted:true}`。只能删除空闲的非默认 Workspace |
| GET | `/api/v1/tasks/:task_id/sessions` | `ProjectPageQuery` | `Page<SessionSummary>` |
| POST | `/api/v1/tasks/:task_id/sessions` | `CreateSessionRequest + IdempotencyHeaders` | `SessionCreateResponse`，状态 `201` |
| GET | `/api/v1/sessions/:session_id` | 无 | `SessionDetail` |
| PATCH | `/api/v1/sessions/:session_id` | `UpdateSessionRequest` | `SessionSummary` |
| POST | `/api/v1/sessions/:session_id/archive` | `ExpectedRevisionRequest` | `SessionSummary` |
| POST | `/api/v1/sessions/:session_id/restore` | `ExpectedRevisionRequest` | `SessionSummary` |
| GET | `/api/v1/sessions/:session_id/snapshot` | 无 | `SessionSnapshot` |
| GET | `/api/v1/sessions/:session_id/timeline` | `SessionTimelineQuery` | `Page<SessionTimelineEntry>` |
| GET | `/api/v1/sessions/:session_id/agents` | `PageQuery` | `Page<AgentSummary>` |
| POST | `/api/v1/sessions/:session_id/agents` | `CreateSessionAgentRequest` | `SessionAgentCreateResponse`，状态 `201` |
| GET | `/api/v1/tasks` | `TaskPageQuery` | `Page<TaskSummary>` |
| POST | `/api/v1/tasks` | `CreateTaskRequest` | `TaskSummary`，状态 `201` |
| GET | `/api/v1/tasks/:task_id` | 无 | `TaskDetail` |
| PATCH | `/api/v1/tasks/:task_id` | `UpdateTaskRequest` | `TaskSummary` |
| GET | `/api/v1/tasks/:task_id/agents` | `TaskAgentPageQuery` | `Page<AgentSummary>` |
| POST | `/api/v1/tasks/:task_id/archive` | `ArchiveTaskRequest` | `TaskSummary` |
| POST | `/api/v1/tasks/:task_id/restore` | `RestoreTaskRequest` | `TaskSummary` |
| DELETE | `/api/v1/tasks/:task_id` | `ExpectedRevisionQuery` | `{ ok: true }`；只执行受控清理 |
| POST | `/api/v1/tasks/:task_id/agents` | `CreateAgentRequest` | `AgentSummary`，状态 `201` |
| GET | `/api/v1/agents/:agent_id` | 无 | `AgentDetail` |
| PATCH | `/api/v1/agents/:agent_id` | `UpdateAgentRequest` | `AgentSummary` |
| POST | `/api/v1/agents/:agent_id/messages` | `EnqueueMessageRequest` + `IdempotencyHeaders` | `EnqueueMessageResponse`，状态 `202` |
| GET | `/api/v1/messages/:message_id` | 无 | `MessageDocument` |
| GET | `/api/v1/pending-messages/:pending_message_id` | 无 | `PendingMessageSummary` |
| GET | `/api/v1/agents/:agent_id/pending-messages` | `PageQuery` | `Page<PendingMessageSummary>` |
| PATCH | `/api/v1/pending-messages/:pending_message_id` | `UpdatePendingMessageRequest` | `PendingMessageMutationResponse` |
| DELETE | `/api/v1/pending-messages/:pending_message_id` | `ExpectedRevisionQuery` | `{ ok: true; pending_revision: number }` |
| POST | `/api/v1/agents/:agent_id/pending-messages/reorder` | `ReorderPendingMessagesRequest` | `PendingMessageReorderResponse` |
| POST | `/api/v1/agents/:agent_id/cancel` | `CancelRunRequest` | `RunSummary` |
| POST | `/api/v1/agents/:agent_id/retry` | `RetryRunRequest` | 新 `RunSummary`，状态 `202` |

正式 Project 和 aggregate Session Route 使用同一套 Success/Error envelope。Project 列表默认 `archive=active`。Task Session 列表默认 `archive=active`。所有 cursor 绑定 Route、过滤条件和对应 collection revision。

Project Registry 只定位各 Project 的 SQLite 和 Artifact 存储。`ProjectSummary`、`ProjectDetail`、名称 mutation、归档与恢复都必须读取或修改目标 SQLite 的 `projects` 行；成功提交后可以把 metadata 同步回 Registry cache，但 Registry 写入结果不得改变已提交 Project 事实。`PATCH`、archive 和 restore 都使用 SQLite revision CAS。每个普通请求发送唯一 `X-Lens-Project-Id`；SSE 发送同一 Header 或等价 `project_id` query。

`POST /api/v1/tasks/:task_id/sessions` 在一个 Store 事务中查询 `frontend_ingress_requests`，并在首次请求时创建 aggregate Session、Root Agent、AgentSession、Assignment、可选初始 Context、可选初始 Message/PendingMessage、设置 `initial_step_pending=true` 的 `READY` Run 和完整 `SessionCreateResponse` replay 行。相同键和摘要返回原响应，不重复创建实体或 kick Agent；相同键绑定不同摘要时返回 `409 SESSION_REQUEST_KEY_CONFLICT`。replay 必须在进程重启后仍可用。`POST /api/v1/sessions/:session_id/agents` 当前要求 `parent_agent_id`，只创建复用该 aggregate Session 的 Subagent，并同样设置 `initial_step_pending=true`。两个创建响应都返回 Assignment 状态和 `READY` Run 关联；Server 只在首次提交后 kick 对应 Agent。

`Session` 是用户可见资源。`AgentSessionRuntimeSummary` 是每个 Agent 的内部运行资源。它们使用不同的查询和 ID 语义。`Project` 通过 Project-scoped Workspace 拥有实际工作目录；`Project.root` 不是当前 wire 字段，也不接受客户端作为路径提交。Root Agent 默认使用 Project 默认 Workspace，Subagent/Fork 继承来源 Agent Workspace；Agent metadata mutation 可以在空闲时切换同 Project Workspace。

Task 标题修改要求 Task、Project 均处于活动状态。Agent 修改要求 Task、aggregate Session 和 Project 均处于活动状态，且目标 Agent 没有非终态 Run。Server 使用最终 Model Reference 和 reasoning effort 执行 Profile 校验，并验证最终 Policy preset；成功值只影响后续新 Step 和 ModelAttempt。

PendingMessage 入队、编辑、撤回、重排和 `BeginStep` 消费都递增 AgentSession `pending_revision`。编辑只接受 `origin=user` 的 Message。重排请求必须恰好包含当前 AgentSession 的完整 PendingMessage ID 集合，不能跨 AgentSession、遗漏、重复或增加 ID。所有操作与 `BeginStep` 共享 Store 串行写入边界；对象已经消费时返回 `404 PENDING_MESSAGE_NOT_FOUND`，revision 或集合变化返回 `409 REVISION_CONFLICT` 或 `409 PENDING_MESSAGE_SET_CONFLICT`。

Session timeline 按 `(created_at, message_id)` 排序，使用 `session:<session_id>:timeline` collection revision。`query` 使用确定性的 Unicode lowercase substring 匹配，不执行 locale collation。分页只返回 Message 和 Agent 安全摘要，不内联 Context、Result 或 Artifact bytes。

归档冲突返回 `409 TASK_NOT_ARCHIVABLE`。归档 Task 的修改返回 `409 TASK_ARCHIVED`。清理引用冲突返回 `409 PURGE_REFERENCE_CONFLICT`。

Retry 只接受同一 Agent 最近一个因 Automatic Compaction 失败而终结的 Run。该 Run 必须仍有未消费 PendingMessage 或至少一个 Step pending 标记，且 Agent 不能已有非终态 Run。成功请求创建新的 `READY` Run，复制失败 Run 的目标 Message 列表和两个标记，不复制或新增 Message。其他情况返回 `409 RUN_NOT_RETRYABLE`。

## 8. Capability Assignment

```ts
export interface CapabilitySelectionRequest {
  readonly capability_ids: readonly string[]
  readonly expected_agent_revision: number
}

export interface AgentCapabilityState {
  readonly agent_id: string
  readonly agent_revision: number
  readonly assignment_digest: string
  readonly catalog_digest: string
  readonly assigned_count: number
  readonly loaded_count: number
}
```

| Method | Route | Request | Response |
|---|---|---|---|
| GET | `/api/v1/agents/:agent_id/capabilities` | `AgentCapabilityPageQuery` | 对应 `Page<CapabilityAssignmentSummary>`、`Page<LoadedCapabilitySummary>` 或 `Page<CapabilityCatalogEntry>` |
| POST | `/api/v1/agents/:agent_id/capabilities/refresh` | `{ expected_agent_revision: number }` | `AgentCapabilityState` |
| POST | `/api/v1/agents/:agent_id/capabilities/load` | `CapabilitySelectionRequest` | `AgentCapabilityState` |
| POST | `/api/v1/agents/:agent_id/capabilities/unload` | `CapabilitySelectionRequest` | `AgentCapabilityState` |

Agent 有非终态 Run 时，refresh 返回 `409 AGENT_BUSY`。Assignment 外加载返回 `422 CAPABILITY_NOT_ASSIGNED`。

## 9. 历史读取

```ts
export interface ModelAttemptDetail {
  readonly summary: ModelAttemptSummary
  readonly context_revision: number
  readonly context_high_water: number
  readonly work_context_revision: number | null
  readonly work_context_digest: string | null
  readonly request_context_frame_digest: string | null
  readonly preflight_token_estimate: TokenEstimateDocument | null
  readonly post_projection_token_estimate: TokenEstimateDocument | null
  readonly input_threshold_tokens: number | null
  readonly preparation_metadata_version: 1 | 2
  readonly source_digest: string | null
  readonly profile_id: string | null
  readonly profile_version: number | null
  readonly profile_digest: string | null
  readonly input_digest: string
  readonly provider_request_digest: string | null
  readonly preparation_digest: string | null
  readonly context_projection_digest: string
  readonly context_budget_plan: Readonly<Record<string, unknown>>
  readonly preparation_metadata: Readonly<Record<string, unknown>> | null
  readonly schema_manifest_digest: string | null
  readonly tool_order_digest: string | null
  readonly prompt_prefix_manifest: readonly Readonly<Record<string, unknown>>[]
  readonly provider_cache: Readonly<Record<string, unknown>> | null
  readonly schema_entries: readonly Readonly<Record<string, unknown>>[]
  readonly output: Readonly<Record<string, unknown>> | null
}
```

| Method | Route | Query | Response |
|---|---|---|---|
| GET | `/api/v1/agents/:agent_id/runs` | `RunPageQuery` | `Page<RunSummary>` |
| GET | `/api/v1/agents/:agent_id/model-attempts` | `ModelAttemptPageQuery` | `Page<ModelAttemptSummary>` |
| GET | `/api/v1/runs/:run_id/steps` | `PageQuery` | `Page<StepHistorySummary>` |
| GET | `/api/v1/steps/:step_id/model-attempts` | `PageQuery` | `Page<ModelAttemptSummary>` |
| GET | `/api/v1/steps/:step_id/partitions` | `PageQuery` | `Page<PartitionRuntimeSummary>` |
| GET | `/api/v1/steps/:step_id/calls` | `PageQuery` | `Page<CallSummary>` |
| GET | `/api/v1/model-attempts/:attempt_id` | `ModelAttemptGetQuery` | `ModelAttemptSummary`；`diagnostics=true` 时返回 `ModelAttemptDetail` |

各 Route 使用第 2 节固定的 keyset。Route 不返回完整 Prompt。

## 10. Context

```ts
export interface EditContextRequest {
  readonly expected_revision: number
  readonly body_text: string
}

export interface CreateOverrideRequest {
  readonly agent_id: string
  readonly turn_group_id: string
  readonly target_kind: 'turn_group' | 'context_item' | 'message_part' | 'call'
  readonly target_key: string
  readonly mode: 'replace' | 'append_note'
  readonly body_text: string
  readonly source_digest: string
  readonly expected_context_revision: number
}

export interface UpdateOverrideRequest {
  readonly mode: 'replace' | 'append_note'
  readonly body_text: string
  readonly expected_revision: number
}

export interface SetVisibilityRequest {
  readonly turn_group_ids: readonly string[]
  readonly visible: boolean
  readonly expected_context_revision: number
}

export interface ReorderContextRequest {
  readonly ordered_turn_group_ids: readonly string[]
  readonly expected_context_revision: number
}

export interface CompactContextRequest {
  readonly expected_context_revision: number
  readonly pivot_turn_group_id?: string
}

export interface ResetProjectionRequest {
  readonly expected_context_revision: number
  readonly stages?: readonly ('tool_result_budget' | 'snip' | 'microcompact' | 'context_collapse')[]
}

export interface ForkContextRequest {
  readonly through_turn_group_id: string
  readonly expected_context_revision: number
  readonly name: string
  readonly model_reference?: string
  readonly model_reasoning_effort?: string
}

export interface ContextOverrideDocument extends Revisioned {
  readonly context_override_id: string
  readonly session_id: string
  readonly turn_group_id: string
  readonly target_kind: 'turn_group' | 'context_item' | 'message_part' | 'call'
  readonly target_key: string
  readonly mode: 'replace' | 'append_note'
  readonly body_text: string
  readonly source_digest: string
  readonly created_at: string
  readonly updated_at: string
}

export interface ContextOverrideSourceRef {
  readonly source_kind: 'turn_group' | 'context_item' | 'message' | 'message_part' | 'call' | 'result' | 'artifact'
  readonly source_id: string
  readonly part_id: string | null
  readonly read_route: string
  readonly revision: number | null
  readonly fact_digest: string
}

export interface ContextOverrideTarget {
  readonly agent_id: string
  readonly session_id: string
  readonly context_revision: number
  readonly turn_group_id: string
  readonly target_kind: 'turn_group' | 'context_item' | 'message_part' | 'call'
  readonly target_key: string
  readonly source_digest: string
  readonly source_refs: readonly ContextOverrideSourceRef[]
  readonly overlapping_override_ids: readonly string[]
  readonly can_create: boolean
}

export interface ContextRevisionResponse {
  readonly session_id: string
  readonly context_revision: number
  readonly context_high_water: number
  readonly work_context_revision: number | null
  readonly work_context_digest: string | null
  readonly request_context_frame_digest: string | null
}

export interface ContextBudgetPlanDocument {
  readonly decision: 'reuse' | 'local_project' | 'compact' | 'reject'
  readonly budget_verified: boolean
  readonly context_window_tokens: number | null
  readonly output_reserve_tokens: number
  readonly safety_margin_tokens: number
  readonly input_threshold_tokens: number | null
  readonly preflight_token_estimate: TokenEstimateDocument
  readonly post_projection_token_estimate: TokenEstimateDocument | null
  readonly work_context_source_digest: string
  readonly request_context_frame_digest: string
  readonly stage_summary: Readonly<Record<'tool_result_budget' | 'snip' | 'microcompact' | 'context_collapse', 'not_run' | 'applied' | 'skipped' | 'failed'>>
  readonly diagnostic: string
}

export interface ContextSourceMetadata {
  readonly id: string
  readonly version: string
  readonly input_digest: string
  readonly output_digest: string
}

export interface ContextBuildProfileMetadata {
  readonly id: string
  readonly version: number
  readonly digest: string
}

export interface ContextBuildPreview {
  readonly target_model_reference: string
  readonly profile: ContextBuildProfileMetadata
  readonly session_id: string
  readonly context_revision: number
  readonly context_high_water: number
  readonly pending_seq_high_water: number
  readonly work_context_revision: number
  readonly work_context_digest: string
  readonly request_context_frame_digest: string
  readonly config_digest: string
  readonly registry_digest: string
  readonly context_source: ContextSourceMetadata
  readonly budget_verified: boolean
  readonly budget_decision: 'reuse' | 'local_project' | 'compact' | 'reject'
  readonly preflight_token_estimate: TokenEstimateDocument
  readonly post_projection_token_estimate: TokenEstimateDocument | null
  readonly input_threshold_tokens: number | null
  readonly budget_plan: ContextBudgetPlanDocument
  readonly provider_neutral_segments: readonly Readonly<Record<string, unknown>>[]
  readonly source_map: readonly Readonly<Record<string, unknown>>[]
  readonly projection_decisions: readonly Readonly<Record<string, unknown>>[]
  readonly context_source_map: readonly Readonly<Record<string, unknown>>[]
  readonly diagnostics: readonly Readonly<Record<string, unknown>>[]
}

export interface CompactionResponse {
  readonly changed: boolean
  readonly operation_id: string | null
  readonly model_attempt: ModelAttemptSummary | null
  readonly context: ContextRevisionResponse
}
```

`context_revision` 和 `context_high_water` 在本节始终表示 Full Context。`work_context_revision`、`work_context_digest` 和 `request_context_frame_digest` 只描述本次可替换的 Work Context 及其请求框架。没有活动 Work Context 时，运行摘要和 mutation response 中的 Work 字段为 `null`。

`budget_plan` 必须来自本次 Preview 实际使用的 Context Budget Plan。Preview 和 ModelAttempt detail 必须同时返回 preflight estimate、处理后的 estimate、输入阈值和估算可信度。Tokenizer 或 Context Window 不可靠时，相关 token 字段为 `null`，且 `budget_verified=false`。Server 不得用 byte 或字符数填充 token 字段。`reuse` 表示 preflight estimate 未超过阈值，`local_project` 表示只完成了 Work Context 本地转换，`compact` 表示本地转换后仍超过阈值，`reject` 表示不能安全发送请求。

| Method | Route | Request | Response |
|---|---|---|---|
| GET | `/api/v1/agents/:agent_id/context` | `ContextPageQuery` | `Page<ContextItemSummary>` |
| PATCH | `/api/v1/context/:context_item_id` | `EditContextRequest` | `ContextItemSummary` |
| GET | `/api/v1/agents/:agent_id/context/override-targets` | `ContextOverrideTargetPageQuery` | `Page<ContextOverrideTarget>` |
| GET | `/api/v1/agents/:agent_id/context-overrides` | `PageQuery` | `Page<ContextOverrideDocument>` |
| POST | `/api/v1/context-overrides` | `CreateOverrideRequest` | `ContextOverrideDocument`，状态 `201` |
| GET | `/api/v1/context-overrides/:context_override_id` | 无 | `ContextOverrideDocument` |
| PUT | `/api/v1/context-overrides/:context_override_id` | `UpdateOverrideRequest` | `ContextOverrideDocument` |
| DELETE | `/api/v1/context-overrides/:context_override_id` | `ExpectedRevisionQuery` | `{ ok: true }` |
| POST | `/api/v1/agents/:agent_id/context/visibility` | `SetVisibilityRequest` | `ContextRevisionResponse` |
| POST | `/api/v1/agents/:agent_id/context/reorder` | `ReorderContextRequest` | `ContextRevisionResponse` |
| POST | `/api/v1/agents/:agent_id/context/projection/reset` | `ResetProjectionRequest` | `ContextRevisionResponse` |
| POST | `/api/v1/agents/:agent_id/context/preview` | `{ expected_context_revision: number }` | `ContextBuildPreview` |
| POST | `/api/v1/agents/:agent_id/context/compact` | `CompactContextRequest` | `CompactionResponse`；同步等待 Provider 和提交完成 |
| POST | `/api/v1/agents/:agent_id/context/fork` | `ForkContextRequest` | 新 `AgentSummary`，状态 `201` |

手动 Compaction 请求同步完成。客户端断开连接不取消已经派发的 Compactor 请求。无变化成功返回 `changed=false`，且 `operation_id` 和 `model_attempt` 为 `null`。

Override target Route 是创建前的审计入口。它只接受属于该 Agent 当前 Session 的 `COMPLETE` TurnGroup。它按 `target_kind + target_key` 排序，并使用 Session `context_revision` 作为 `collection_revision`。`source_refs` 按来源原子顺序返回可读取的原事实引用。`source_digest` 是 Server 计算的不透明并发令牌。客户端必须把该值原样提交给 `CreateOverrideRequest`，不得自行重算。来源已被任一现有 Override 覆盖时，Route 返回相交的 Override ID，并设置 `can_create=false`。

锁定范围返回 `409 CONTEXT_LOCKED`。无效 Group 返回 `422 CONTEXT_GROUP_INVALID`。Override 重叠返回 `409 CONTEXT_OVERRIDE_OVERLAP`。

## 11. Call、Result 与 Artifact

```ts
export interface CreateDirectCallRequest {
  readonly capability_id: string
  readonly arguments: Readonly<Record<string, unknown>>
  readonly workspace_id?: string
  /** @deprecated One-release compatibility input. */
  readonly session_id?: string
}

export interface DecideCallRequest {
  readonly expected_revision: number
}

export interface AnswerCallRequest {
  readonly expected_revision: number
  readonly answer: unknown
}

export interface IncludeResultRequest {
  readonly agent_id: string
  readonly expected_context_revision: number
}

export interface ResourceClaimDocument {
  readonly key: string
  readonly access: 'read' | 'write' | 'exclusive'
}

export interface CallDetail {
  readonly summary: CallSummary
  readonly provider_call_id: string | null
  readonly arguments: Readonly<Record<string, unknown>> | null
  readonly concurrency: {
    readonly safe: boolean
    readonly claims: readonly ResourceClaimDocument[]
    readonly reason: string
  }
  readonly user_prompt: Readonly<Record<string, unknown>> | null
  readonly result_id: string | null
  readonly agent_id: string | null
}

export interface CallDecisionResponse {
  readonly call: CallSummary
  readonly result: ResultDocument | null
}

// CALL-08. 预览 revert_call 会对这些 Call 做什么，不实际执行。call_ids 必须属于同一个 Workspace：
// Executor 按 (workspace_id, call_id) 存历史，跨 Workspace 的请求会被拒绝而不是返回"没有历史"。
export interface RevertPreviewRequest {
  readonly call_ids: readonly string[]
}

// revertable 是一个快照，不是承诺：任何后续写入都可能让它失效，revert 自己会重新模拟一遍。
// conflicts 为空且 files 非空时 revertable 为 true。
export interface RevertPreviewResponse {
  readonly revertable: boolean
  // 按将要还原的顺序（sequence 降序，最新的在前）。
  readonly calls: readonly {
    readonly call_id: string
    readonly found: boolean
    readonly status: 'PREPARED' | 'COMMITTED' | 'ABORTED' | 'UNKNOWN' | ''
    readonly sequence: number
    readonly paths: readonly string[]
  }[]
  readonly conflicts: readonly {
    readonly call_id: string
    readonly path: string
    readonly reason: 'content_changed' | 'unresolved' | 'missing_record' | 'no_history' | 'outside_workspace'
  }[]
  // 如果现在执行 revert，每个路径的净效果。
  readonly files: readonly { readonly path: string; readonly action: 'restored' | 'deleted' }[]
}

export interface ResultDocument {
  readonly result_id: string
  readonly call_id: string
  readonly outcome: 'success' | 'failed' | 'cancelled' | 'interrupted'
  readonly text: string | null
  readonly structured: Readonly<Record<string, unknown>> | readonly unknown[] | null
  readonly artifact_ids: readonly string[]
  readonly truncated: boolean
  readonly created_at: string
}

export interface ArtifactMetadata {
  readonly artifact_id: string
  readonly producer_call_id: string | null
  readonly project_id: string | null
  readonly task_id: string | null
  readonly session_id: string | null
  readonly agent_id: string | null
  readonly sha256: string
  readonly byte_length: number
  readonly media_type: string
  readonly created_at: string
}

export interface ArtifactPageQuery extends PageQuery {
  readonly project_id?: string
  readonly task_id?: string
  readonly session_id?: string
  readonly agent_id?: string
  readonly producer_call_id?: string
  readonly media_type?: string
  readonly ownership?: 'owned' | 'direct' | 'all'
}
```

| Method | Route | Request | Response |
|---|---|---|---|
| GET | `/api/v1/calls` | `CallPageQuery` | `Page<CallSummary>` |
| POST | `/api/v1/calls` | `CreateDirectCallRequest` + `IdempotencyHeaders` | `CallSummary`，状态 `202` |
| GET | `/api/v1/calls/:call_id` | 无 | `CallDetail` |
| POST | `/api/v1/calls/:call_id/approve` | `DecideCallRequest` | `CallDecisionResponse`，`result=null` |
| POST | `/api/v1/calls/:call_id/reject` | `DecideCallRequest` | `CallDecisionResponse`，包含取消 Result |
| POST | `/api/v1/calls/:call_id/cancel` | `DecideCallRequest` | `CallDecisionResponse` |
| POST | `/api/v1/calls/:call_id/answer` | `AnswerCallRequest` | `CallDecisionResponse` |
| GET | `/api/v1/results/:result_id` | 无 | `ResultDocument` |
| POST | `/api/v1/results/:result_id/include` | `IncludeResultRequest` | `ContextItemSummary`，状态 `201` |
| GET | `/api/v1/artifacts` | `ArtifactPageQuery` | `Page<ArtifactMetadata>` |
| GET | `/api/v1/artifacts/:artifact_id/metadata` | 无 | `ArtifactMetadata` |
| GET | `/api/v1/artifacts/:artifact_id` | `ArtifactHeaders` | Artifact bytes、`ETag=sha256`；Range 成功返回 `206` |

approve/reject 只接受 `state=WAITING` 且 `wait_reason=user_input` 的 Call。`ask_user` Call 必须使用 `answer`，不能使用 approve。`answer` 同时处理 `ask_user`、Policy `ask` 和 Auto Review 未通过后的 `policy_approval`，要求 `expected_revision` 匹配；答案无效返回 `422 USER_INPUT_INVALID`。批准 Policy Call 后重新进入 `QUEUED`，回答 `ask_user` 后创建 Result 并进入 `TERMINAL`。`state=WAITING` 且 `wait_reason=policy_review` 的 Call 必须等待 Policy Auto Review 完成或被取消。Direct Call 请求键冲突返回 `409 DIRECT_REQUEST_KEY_CONFLICT`。

Direct Call 在当前 ProjectRuntime 中解析 `workspace_id`。缺失时使用 Project 默认 Workspace；跨 Project 或不存在的 Workspace 返回 `404 WORKSPACE_NOT_FOUND`。`session_id` 是一版弃用兼容字段；提供时必须指向同 Project 的活动 aggregate Session，缺失时 Call 的 `session_id=null`。响应与后续 detail 都返回有效 `workspace_id`，并用该 Workspace 确定 Project、执行并发分析和 Adapter。Idempotency digest 覆盖有效 Workspace ID 和兼容请求形状。

当前架构不提供 Direct Call、其 Result 或 Artifact 的删除 Route。这些对象永久保留，以保证相同 Idempotency-Key 可以返回原 Call。Task 的受控清理不得删除它们。存储增长限制见 01 和 Level 2。

SSE、Artifact 下载、CORE-33 OpenAPI document 和 CORE-34 Prometheus text 不使用 `SuccessEnvelope`。Artifact 完整响应返回 `200`、`Content-Type`、`Content-Length`、`Accept-Ranges: bytes` 和带引号的 SHA-256 `ETag`。合法单区间请求返回 `206` 和 `Content-Range`。无效或多区间请求返回 `416 RANGE_NOT_SATISFIABLE`。错误仍使用 `ErrorEnvelope`。

## 12. 完整前端 HTTP Route

本节定义 CORE-01 至 CORE-35，并补充 Call 领域的 CALL-07。除上文明确的 wire 例外外，响应使用 `SuccessEnvelope<T>`。所有读取 Route 都是只读操作。它们不得创建业务对象、推进 `state_revision` 或发布 `entity.changed`。

```ts
export interface ContextItemDetail extends ContextItemSummary {
  readonly source_route: string
  readonly source_kind: 'message' | 'result' | 'artifact' | 'compaction'
  readonly editable: boolean
  readonly locked: boolean
}

export interface DomainErrorSummary {
  readonly code: string
  readonly message: string
}

export interface RunDetail {
  readonly run: RunSummary
  readonly agent_id: string
  readonly session: AgentSessionRuntimeSummary
  readonly active_step_id: string | null
  readonly error: DomainErrorSummary | null
  readonly state_revision: string
}

export interface StepDetail {
  readonly step: StepHistorySummary
  readonly run: RunSummary
  readonly attempts: readonly ModelAttemptSummary[]
  readonly partitions: readonly PartitionRuntimeSummary[]
  readonly calls: readonly CallSummary[]
  readonly goal_message_ids: readonly string[]
  readonly assistant_message_id: string | null
  readonly stream_closed: boolean
  readonly error: DomainErrorSummary | null
  readonly state_revision: string
}

export interface StepOutputSnapshot {
  readonly step_id: string
  readonly attempt_id: string | null
  readonly assistant_message_id: string | null
  readonly text: string
  readonly thinking: string
  readonly incomplete: boolean
  readonly stream_closed: boolean
  readonly last_persisted_stream_sequence: number | null
  readonly attempt_revision: number
  readonly step_revision: number
  readonly source: 'none' | 'partial_attempt' | 'assistant_message'
}

export interface BatchReadResponse<T> {
  readonly items: readonly T[]
  readonly missing_ids: readonly string[]
  readonly state_revision: string
  readonly generated_at: string
}

export interface RunTimelineQuery {
  readonly step_limit?: number
  readonly step_cursor?: string
  readonly call_limit?: number
  readonly call_cursor?: string
  readonly include_calls?: boolean
}

export interface TimelineCallSummary extends CallSummary {
  readonly step_ordinal: number
}

export interface RunTimeline {
  readonly run: RunDetail
  readonly steps: Page<StepDetail>
  readonly current_attempts: readonly ModelAttemptSummary[]
  readonly calls: Page<TimelineCallSummary> | null
  readonly state_revision: string
}

export interface SubagentCreateRequest {
  readonly name: string
  readonly fork_context: 'full' | 'compact' | 'none'
  readonly model_reference?: string
  readonly model_reasoning_effort?: string
  readonly initial_prompt?: string
  readonly initial_message?: string
}

export interface SubagentCreateResponse {
  readonly agent: AgentSummary
  readonly session: AgentSessionRuntimeSummary
  readonly run: RunSummary
  readonly requested_fork_context?: 'full' | 'compact' | 'none'
  readonly effective_fork_context?: 'full' | 'compact' | 'none'
  readonly source_context_revision?: number | null
}

export interface SubagentMessageRequest {
  readonly target_agent_id: string
  readonly message: string
}

export interface SubagentMessageResponse {
  readonly message: MessageDocument
  readonly pending_message: PendingMessageSummary
  readonly run: RunSummary
}

export interface SubagentBroadcastRequest {
  readonly message: string
}

export interface SubagentBroadcastTarget {
  readonly agent_id: string
  readonly message_id: string
  readonly pending_message_id: string
}

export interface SubagentBroadcastResponse {
  readonly delivered: number
  readonly targets: readonly SubagentBroadcastTarget[]
}

export interface CapabilityAdapterDetail {
  readonly adapter_id: string
  readonly adapter_version: string
  readonly platforms: readonly string[]
  readonly runtimes: readonly string[]
  readonly effect_scopes: readonly ('read_only' | 'workspace_write' | 'external' | 'full')[]
  readonly contract_versions: Readonly<Record<string, string>>
}

export interface CapabilityDetail extends CapabilityCatalogEntry {
  readonly input_schema: Readonly<Record<string, unknown>> | null
  readonly output_schema: Readonly<Record<string, unknown>> | null
  readonly static_effect_scope: 'read_only' | 'workspace_write' | 'external' | 'full' | null
  readonly timeout_ms: number
  readonly output_limit_bytes: number
  readonly adapter: CapabilityAdapterDetail
}

export interface AgentCapabilityDetail extends CapabilityDetail {
  readonly assignment: CapabilityAssignmentSummary
  readonly loaded: LoadedCapabilitySummary | null
}

export interface ConfigModelOption {
  readonly model_reference: string
  readonly allowed_reasoning_efforts: readonly string[]
  readonly default_reasoning_effort: string
  readonly harness_profile_id: string
  readonly harness_profile_version: number
  readonly context_window_tokens: number | null
  readonly usage_reliable: boolean | null
  readonly cache_supported: boolean | null
}

export interface ConfigRoleOption {
  readonly role: 'agent' | 'subagent' | 'compactor' | 'auto-review'
  readonly default_model_reference: string
  readonly default_reasoning_effort: string
  readonly fallback_model_references: readonly string[]
  readonly policy_preset: string | null
}

export interface ConfigOptions {
  readonly config_digest: string
  readonly catalog_revision: string
  readonly models: readonly ConfigModelOption[]
  readonly model_profiles: readonly Readonly<Record<string, unknown>>[]
  readonly roles: readonly ConfigRoleOption[]
  readonly policy_presets: readonly Readonly<Record<string, unknown>>[]
  readonly effect_scope_descriptions: Readonly<Record<string, string>>
}

export interface TurnGroupPageQuery extends PageQuery {
  readonly direction?: 'forward' | 'backward'
}

export interface TurnGroupSummary extends Revisioned {
  readonly turn_group_id: string
  readonly session_id: string
  readonly ordinal: number
  readonly kind: string
  readonly state: string
  readonly locked: boolean
  readonly visible: boolean
  readonly item_count: number
  readonly first_item_ordinal: number
  readonly last_item_ordinal: number
  readonly created_at: string
  readonly completed_at: string | null
}

export interface ProjectionDecisionDocument {
  readonly anchor_context_item_id: string
  readonly stage: 'tool_result_budget' | 'snip' | 'microcompact' | 'context_collapse'
  readonly decision_key: string
  readonly full_context_revision: number
  readonly full_context_high_water: number
  readonly work_context_revision: number
  readonly work_context_digest: string
  readonly request_context_frame_digest: string
  readonly source_set_digest: string
  readonly override_set_digest: string | null
  readonly tokenizer_id: string
  readonly estimator_id: string
  readonly estimator_version: string
  readonly stage_version: string
  readonly config_digest: string
  readonly decision: unknown
  readonly created_at: string
}

export interface GoalMessageDocument {
  readonly message_id: string
  readonly origin: string
  readonly origin_agent_id: string | null
  readonly body_byte_length: number
  readonly body_sha256: string
  readonly body_text: string
}

export interface GoalDocument {
  readonly step_id: string
  readonly source_digest: string
  readonly source_byte_length: number
  readonly truncated: boolean
  readonly messages: readonly GoalMessageDocument[]
  readonly excerpt?: {
    readonly head: string
    readonly tail: string
    readonly omitted_body_bytes: number
  }
}

export interface TraceRecord {
  readonly sequence: number
  readonly trace_id: string
  readonly span_id: string
  readonly component: 'http'
  readonly method: string
  readonly route: string
  readonly status: number
  readonly started_at: string
  readonly ended_at: string
  readonly duration_ms: number
  readonly error_code: string | null
}

export interface RuntimeDiagnostics {
  readonly instance_epoch: string
  readonly state_revision: string
  readonly metadata_revision: string
  readonly config_digest: string
  readonly pair_digest: string
  readonly runtime_contract_digest: string
  readonly readiness: {
    readonly status: 'ready' | 'blocked'
    readonly blocker_code: string | null
  }
  readonly pending_restart: readonly string[]
  readonly access_contract: AccessContractSummary
}

export interface RuntimeOperations {
  readonly scheduler: Readonly<Record<string, unknown>>
  readonly recovery: Readonly<Record<string, unknown>>
  readonly active_attempt_ids: readonly string[]
  readonly active_call_ids: readonly string[]
  readonly unconfirmed_attempt_ids: readonly string[]
  readonly unconfirmed_call_ids: readonly string[]
  readonly maintenance: Readonly<Record<string, unknown>>
}

export interface MaintenanceRunRequest {
  readonly confirm: true
}

export interface MaintenanceRunResponse {
  readonly purged_task_count: number
  readonly purged_task_ids: readonly string[]
  readonly deleted_artifact_file_count: number
  readonly skipped_running: boolean
}

export interface RuntimeStorageStats {
  readonly database: {
    readonly size_bytes: string
    readonly entity_counts: Readonly<Record<string, string>>
  }
  readonly artifacts: {
    readonly file_count: string
    readonly referenced_count: string
    readonly pending_count: string
    readonly bytes: string
  }
  readonly retention: {
    readonly purge_mode: string
    readonly purge_archived_after_days: number | null
  }
}
```

| ID | Method | Route | Request | Response |
|---|---|---|---|---|
| CORE-01 | GET | `/api/v1/context/:context_item_id` | 无 | `ContextItemDetail` |
| CORE-02 | GET | `/api/v1/runs/:run_id` | 无 | `RunDetail` |
| CORE-03 | GET | `/api/v1/steps/:step_id` | 无 | `StepDetail` |
| CORE-04 | GET | `/api/v1/steps/:step_id/output` | 无 | `StepOutputSnapshot` |
| CORE-05 | POST | `/api/v1/context-items/batch` | `{ context_item_ids: string[] }` | `BatchReadResponse<ContextItemDetail>` |
| CORE-06 | POST | `/api/v1/messages/batch` | `{ message_ids: string[] }` | `BatchReadResponse<MessageDocument>` |
| CORE-07 | POST | `/api/v1/results/batch` | `{ result_ids: string[] }` | `BatchReadResponse<ResultDocument>` |
| CORE-08 | POST | `/api/v1/calls/batch` | `{ call_ids: string[] }` | `BatchReadResponse<CallDetail>` |
| CORE-09 | GET | `/api/v1/runs/:run_id/timeline` | `RunTimelineQuery` | `RunTimeline` |
| CORE-10 | POST | `/api/v1/agents/:agent_id/subagents` | `SubagentCreateRequest + IdempotencyHeaders` | `SubagentCreateResponse`，状态 `201` |
| CORE-11 | POST | `/api/v1/agents/:agent_id/subagent-messages` | `SubagentMessageRequest + IdempotencyHeaders` | `SubagentMessageResponse`，状态 `202` |
| CORE-12 | POST | `/api/v1/agents/:agent_id/subagent-broadcasts` | `SubagentBroadcastRequest + IdempotencyHeaders` | `SubagentBroadcastResponse`，状态 `202` |
| CORE-13 | GET | `/api/v1/capabilities/:capability_id` | 无 | `CapabilityDetail` |
| CORE-14 | GET | `/api/v1/agents/:agent_id/capabilities/:capability_id` | 无 | `AgentCapabilityDetail` |
| CORE-15 | GET | `/api/v1/config/options` | 无 | `ConfigOptions` |
| CORE-16 | GET | `/api/v1/agents/:agent_id/context/turn-groups` | `TurnGroupPageQuery` | `Page<TurnGroupSummary>` |
| CORE-17 | GET | `/api/v1/agents/:agent_id/context/projection/decisions` | `PageQuery` | `Page<ProjectionDecisionDocument>` |
| CORE-18 | GET | `/api/v1/steps/:step_id/goal` | 无 | `GoalDocument` |
| CORE-19 | GET | `/api/v1/runtime/diagnostics` | 无 | `RuntimeDiagnostics` |
| CORE-20 | GET | `/api/v1/runtime/operations` | 无 | `RuntimeOperations` |
| MAINT-01 | POST | `/api/v1/runtime/maintenance/run` | `MaintenanceRunRequest` | `MaintenanceRunResponse` |
| CORE-21 | GET | `/api/v1/runtime/storage` | 无 | `RuntimeStorageStats` |
| CALL-07 | POST | `/api/v1/calls/:call_id/answer` | `AnswerCallRequest` | `CallDecisionResponse` |
| CALL-08 | POST | `/api/v1/calls/revert-preview` | `RevertPreviewRequest` | `RevertPreviewResponse` |
| CORE-22 | GET | `/api/v1/runtime/logs` | `RuntimeRecordQuery` | `RuntimeRecordWindow<StructuredLogRecord>` |
| CORE-23 | GET | `/api/v1/runtime/agent-ops` | `RuntimeRecordQuery` | `RuntimeRecordWindow<AgentOpsRecord>` |
| CORE-24 | PATCH | `/api/v1/tasks/:task_id` | `UpdateTaskRequest` | `TaskSummary` |
| CORE-25 | PATCH | `/api/v1/agents/:agent_id` | `UpdateAgentRequest` | `AgentSummary` |
| CORE-26 | GET | `/api/v1/agents/:agent_id/pending-messages` | `PageQuery` | `Page<PendingMessageSummary>` |
| CORE-27 | PATCH | `/api/v1/pending-messages/:pending_message_id` | `UpdatePendingMessageRequest` | `PendingMessageMutationResponse` |
| CORE-28 | DELETE | `/api/v1/pending-messages/:pending_message_id` | `ExpectedRevisionQuery` | `{ ok: true; pending_revision: number }` |
| CORE-29 | POST | `/api/v1/agents/:agent_id/pending-messages/reorder` | `ReorderPendingMessagesRequest` | `PendingMessageReorderResponse` |
| CORE-30 | GET | `/api/v1/sessions/:session_id/timeline` | `SessionTimelineQuery` | `Page<SessionTimelineEntry>` |
| CORE-31 | GET | `/api/v1/artifacts` | `ArtifactPageQuery` | `Page<ArtifactMetadata>` |
| CORE-32 | GET | `/api/v1/artifacts/:artifact_id/metadata` | 无 | `ArtifactMetadata` |
| CORE-33 | GET | `/api/v1/openapi.json` | 无 | OpenAPI 3.1 document；不是 `SuccessEnvelope` |
| CORE-34 | GET | `/api/v1/runtime/metrics` | 无 | Prometheus 0.0.4 text；不是 `SuccessEnvelope` |
| CORE-35 | GET | `/api/v1/runtime/traces` | `RuntimeRecordQuery` | `RuntimeRecordWindow<TraceRecord>` |

CORE-05 至 CORE-08 的 ID 数组必须包含 1 至 1,000 个唯一值。Store 在一个 SQLite 只读事务中读取全部对象和 `state_revision`。`items` 按请求 ID 顺序返回。不存在的 ID 按请求顺序进入 `missing_ids`。

CORE-09 的 Step 和 Call 使用独立 cursor。Step 排序键是 `(step_ordinal, step_id)`。Run 中不同 Step 可以有相同 `call_ordinal`，因此 Call 排序键必须是 `(step_ordinal, call_ordinal, call_id)`。`include_calls=false` 时 `calls=null`。

CORE-10 至 CORE-12 使用 `frontend_ingress_requests` 持久化 replay。账本键是 `(client_id, route, request_id)`。相同请求摘要返回原 JSON 响应。摘要冲突返回 `409 MESSAGE_REQUEST_KEY_CONFLICT`。缺少、重复或非法 `Idempotency-Key` 返回 `400 IDEMPOTENCY_KEY_INVALID`。

CORE-16 的 `collection_revision` 使用 Session `context_revision`。CORE-17 使用独立 `agent:<agent_id>:projection-decisions` collection revision。Projection Decision 写入或重置不得改变 Context revision 或实例 `state_revision`，也不得发布业务 `entity.changed`。

CORE-19 至 CORE-21 只返回安全摘要。MAINT-01 是显式维护写操作，只接受正文 `{ "confirm": true }`，使用请求所选 ProjectRuntime，并运行与后台维护相同的互斥 cycle。已有 cycle 运行时返回 `skipped_running=true`；否则返回清理的 Task ID 和两个计数。响应、结构化日志和 RuntimeEvent 都不得包含 Artifact 路径。CORE-22、CORE-23 和 CORE-35 返回有界进程内诊断窗口，不返回 Prompt、Provider 请求、Secret、Pair 文件内容、SQLite 路径、Artifact 根路径或完整参数/结果正文。CORE-22 使用 `StructuredLogRecord` 的白名单字段；CORE-23 使用 `AgentOpsRecord` 的 `sequence`、`event`、`occurredAt`、脱敏 `attributes` 和 `digest`；CORE-35 只返回 HTTP span 的模块、route pattern、method、status、耗时和错误码。三条窗口 Route 都不提供 replay 或 `state_revision` 语义。

CORE-33 必须从当前进程实际注册的非 `HEAD` Route 和请求 Schema 派生 path、method、params、query、headers 和 body；不得维护第二份手写 Route 清单。文档必须把 `/api/v1/*` 标记为普通设备白名单 Access，并把两个 Health Route 标记为无白名单探针；安全描述必须明确客户端 Header 不是强身份认证 secret。CORE-34 只使用固定低基数 label，不得使用 URL 原文、路径、正文、Agent ID、Call ID、client ID 或 correlation ID。

## 13. 状态码与错误

| 情况 | HTTP | code |
|---|---:|---|
| 创建成功 | 201 | 不适用 |
| 异步接受 | 202 | 不适用 |
| Schema 或保留字段错误 | 400 | `SCHEMA_INVALID`、`RESERVED_FIELD_FORBIDDEN` |
| CORE-10 至 CORE-12 缺少或非法 Idempotency-Key | 400 | `IDEMPOTENCY_KEY_INVALID` |
| Session、Message 或 Direct Call 缺少 Idempotency-Key | 428 | `SESSION_REQUEST_KEY_REQUIRED`、`MESSAGE_REQUEST_KEY_REQUIRED`、`DIRECT_REQUEST_KEY_REQUIRED` |
| 客户端未验证 | 403 | `CLIENT_UNVERIFIED` |
| 对象不存在 | 404 | 对应领域的 `*_NOT_FOUND` |
| revision、cursor 或请求键冲突 | 409 | 对应稳定错误码 |
| PendingMessage 完整集合不匹配 | 409 | `PENDING_MESSAGE_SET_CONFLICT` |
| 请求或 Snapshot 过大 | 413 | `REQUEST_TOO_LARGE`、`SNAPSHOT_TOO_LARGE` |
| 同步手动 Compaction 失败 | 502 | `COMPACTION_FAILED` |
| health-only 启动阻断 | 503 | `PAIR_FILE_INVALID`、`MIGRATION_FAILED`、`STORE_UNAVAILABLE`、`RECOVERY_INCOMPLETE` |

Agent Provider 在异步执行中失败。它通过对象状态、attention 和 RuntimeEvent 暴露，不能回写已经返回的 HTTP 响应。Auto Review 的拒绝、无效输出、超时和 Provider 失败都归一为 `auto_review_passed=false`，并把 Call 转为 `state=WAITING`、`wait_reason=user_input`。API 不暴露 Review 请求、响应或错误详情。

每个 Route 还可以返回 02 定义的 Access 错误和 07 定义的领域错误。实现不得为同一失败条件发明新的字符串。
