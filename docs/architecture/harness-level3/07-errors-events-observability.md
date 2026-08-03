# 07 错误、事件和监控

本册说明模块如何传递错误，以及 Snapshot、内存事件、日志、指标和审计分别保存什么。先读错误格式和错误码。再读 Snapshot 与内存事件。最后读日志、审计、指标、Trace 和健康检查。任何客户端可见错误都必须先转换为统一的 `LensError`。

#### 错误和通知出口

```mermaid
flowchart LR
    MODULE["模块错误"] --> NORMALIZE["LensError<br>code · safeMessage · retryable"]
    NORMALIZE --> HTTP["HTTP / Result 安全响应"]
    NORMALIZE --> LOG["脱敏日志分类"]
    STATE["权威状态提交"] --> SNAPSHOT["Snapshot"]
    STATE --> EVENT["In-memory Event"]
```

内存事件只用于降低通知延迟。客户端断线或遗漏事件后，必须通过 Snapshot 重新读取已提交状态。`cause` 只能用于进程内日志分类，不得进入响应、Result、Context 或 `SecurityAuditEvent`。

## 1. 统一错误格式

所有模块都必须返回 `LensError`。模块不得把 Provider SDK、SQLite、Node 或 Bun 的原始错误直接放入 HTTP 响应。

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

`cause` 只供进程内日志分类。响应、Result、Context 和 SecurityAuditEvent 不得保存它。

## 2. 错误码

### 2.1 Access

| Code | HTTP | Retryable | 含义 |
|---|---:|---|---|
| `AUTH_REQUIRED` | 401 | false | 请求缺少有效认证 |
| `AUTH_FAILED` | 401 | false | 请求提供的凭据无效 |
| `SESSION_EXPIRED` | 401 | false | Session 已达到空闲期限或绝对期限 |
| `PAIRING_TOKEN_EXPIRED` | 401 | false | Token 到期 |
| `PAIRING_TOKEN_REVOKED` | 401 | false | Token 已撤销 |
| `ORIGIN_DENIED` | 403 | false | Origin 未获准 |
| `CSRF_INVALID` | 403 | false | CSRF 校验失败 |
| `TRUSTED_PROXY_REQUIRED` | 403 | false | Forwarded Header 来源不可信 |
| `SOURCE_FIELD_FORBIDDEN` | 400 | false | 请求尝试设置保留来源字段 |
| `RATE_LIMITED` | 429 | true | 内存限流生效 |

### 2.2 Resource 与 Context

| Code | HTTP | Retryable | 含义 |
|---|---:|---|---|
| `RESOURCE_NOT_FOUND` | 404 | false | Resource 不存在 |
| `RESOURCE_SCHEMA_INVALID` | 422 | false | Resource 内容不合法 |
| `RESOURCE_REVISION_CONFLICT` | 409 | true | 当前生效的版本已经变化 |
| `PATCH_DIGEST_MISMATCH` | 409 | false | patch 与批准内容不一致 |
| `EXPECTED_REVISION_REQUIRED` | 428 | false | 修改请求缺少预期版本号 |
| `CONTEXT_REVISION_CONFLICT` | 409 | true | Context 已变化 |
| `CONTEXT_RANGE_LOCKED` | 409 | false | Compaction 锁定目标范围 |
| `CONTEXT_ORDER_UNSUPPORTED` | 422 | false | Provider 不接受当前顺序 |

### 2.3 Agent 与 Run

| Code | HTTP | Retryable | 含义 |
|---|---:|---|---|
| `AGENT_NOT_FOUND` | 404 | false | Agent 不存在 |
| `RUN_NOT_FOUND` | 404 | false | Run 不存在 |
| `RUN_REVISION_CONFLICT` | 409 | true | Run 已变化 |
| `RUN_TERMINAL` | 409 | false | 当前操作不得修改终态 Run |
| `RUN_PAUSED` | 409 | true | 调度已暂停 |
| `SUBAGENT_DEPTH_EXCEEDED` | 422 | false | 超过深度上限 |
| `SUBAGENT_LIVE_LIMIT` | 429 | true | 达到未结束 Subagent 数量上限 |
| `SUBAGENT_TARGET_DENIED` | 403 | false | Agent tree Policy 拒绝目标 |
| `SUBAGENT_ROLE_INVALID` | 422 | false | role 不是有效 Agent Resource |

### 2.4 Call 与 Policy

| Code | HTTP | Retryable | 含义 |
|---|---:|---|---|
| `CALL_NOT_FOUND` | 404 | false | Call 不存在 |
| `CALL_REVISION_CONFLICT` | 409 | true | Call 已变化 |
| `CALL_TERMINAL` | 409 | false | Call 已经终结 |
| `DIRECT_REQUEST_KEY_REQUIRED` | 428 | false | Direct Call 缺少用于识别重复请求的键 |
| `DIRECT_REQUEST_KEY_CONFLICT` | 409 | false | 相同 key 绑定了不同请求 |
| `CAPABILITY_NOT_EXPOSED` | 422 | false | Capability 不在 Step 快照的可用集合中 |
| `CAPABILITY_SCHEMA_INVALID` | 422 | false | 参数不符合冻结 Schema |
| `TARGET_RESOLUTION_FAILED` | 422 | false | 无法安全解析目标 |
| `POLICY_DENIED` | 403 | false | 确定性规则拒绝 |
| `APPROVAL_REQUIRED` | 409 | false | Call 正在等待用户 |
| `APPROVAL_EXPIRED` | 410 | false | 确认期限到达 |
| `REVIEW_ROUTE_EXHAUSTED` | 409 | true | 所有 Review Provider 都失败，Call 转为等待用户 |
| `REVIEW_DATA_BOUNDARY_DENIED` | 403 | false | Provider 无权处理待复核请求中的数据 |

### 2.5 Runtime 与 Result

| Code | HTTP | Retryable | 含义 |
|---|---:|---|---|
| `RUNTIME_PROFILE_DENIED` | 403 | false | Runtime 配置不允许该操作 |
| `WORKER_START_FAILED` | 503 | true | Worker 无法启动 |
| `WORKER_PROTOCOL_INVALID` | 502 | false | Worker 输出不符合协议 |
| `WORKER_TIMEOUT` | 504 | true | Worker 到达期限 |
| `CREDENTIAL_SCOPE_DENIED` | 403 | false | 凭据不允许用于该目标 |
| `RAW_SECRET_APPROVAL_REQUIRED` | 409 | false | 原始 secret 交付需要逐次确认 |
| `RESULT_TOO_LARGE` | 413 | false | Result 超过冻结上限 |
| `RESULT_PROCESSING_FAILED` | 422 | false | 后处理失败。系统已生成安全结果 |
| `RESULT_SESSION_MISMATCH` | 403 | false | Include 目标不是来源 Session |
| `LATE_RESULT_RECORDED` | 202 | false | 迟到的 Result 只保存摘要、长度和审计信息 |
| `OUTCOME_UNKNOWN` | 409 | false | 副作用可能已经执行 |

### 2.6 Store 与 Recovery

| Code | HTTP | Retryable | 含义 |
|---|---:|---|---|
| `STORE_BUSY` | 503 | true | Store 队列等待时间超过配置上限 |
| `STORE_PRESSURE` | 503 | true | WAL 达到硬阈值，暂停新的普通写入 |
| `STORE_CONSTRAINT_FAILED` | 409 | false | 关系或唯一约束失败 |
| `AUDIT_WRITE_FAILED` | 503 | true | 安全审计失败，状态已回滚 |
| `CONTENT_NOT_FOUND` | 500 | false | 业务引用指向缺失 Content |
| `CONTENT_DIGEST_MISMATCH` | 500 | false | Content 字节不匹配 |
| `RECOVERY_INCOMPLETE` | 503 | true | 启动恢复未完成 |
| `MIGRATION_FAILED` | 503 | false | 数据库 Schema 升级失败 |
| `INTERNAL_ERROR` | 500 | false | 未分类内部错误 |

## 3. 安全错误内容

错误响应、Result 和日志不得包含以下内容：

- Authorization、Cookie 或 CSRF 值。
- Pairing Token、Session ID 或 secret。
- 完整 Prompt、参数、Result 或 Artifact 正文。
- OS keystore key 名称。
- 用户目录之外的绝对路径。
- Provider 原始响应正文。

文件错误只能返回配置中的目标名称和稳定目标摘要。Provider 错误只能返回 Provider ID、分类、retryable 和 correlation ID。

## 4. Snapshot

客户端断线或遗漏事件后，只能通过 Snapshot 重新读取状态。

```ts
export interface SnapshotEnvelope {
  readonly instanceEpoch: string
  readonly snapshotRevision: string
  readonly generatedAt: string
  readonly agents: readonly AgentSnapshot[]
  readonly runs: readonly RunSnapshot[]
  readonly calls: readonly CallSnapshot[]
  readonly pendingApprovals: readonly ApprovalSnapshot[]
}
```

`snapshotRevision` 是本次只读事务看到的整体版本摘要。它不得用于写入 CAS。每个可变对象仍返回自己的版本号。

Call Snapshot 必须包含：

```ts
export interface CallSnapshot {
  readonly callId: string
  readonly source: 'user' | 'llm'
  readonly status: CallStatus
  readonly requiredAccess: AccessLevel | null
  readonly approvalExpiresAt: string | null
  readonly outcomeUnknown: boolean
  readonly outcomeLabel: '可能已经执行' | null
  readonly revision: number
}
```

如果 `outcomeUnknown=true`，`outcomeLabel` 必须固定为“可能已经执行”。

Snapshot Query 必须在一个 SQLite 只读事务内执行。它不得通过多个 HTTP 内部请求拼接状态。

## 5. 内存事件

```ts
export interface RuntimeEvent {
  readonly instanceEpoch: string
  readonly sequence: number
  readonly occurredAt: string
  readonly kind: RuntimeEventKind
  readonly subjectType: string
  readonly subjectId: string
  readonly revision: number | null
}
```

事件正文只能包含定位信息。`sequence` 只在当前进程内递增。Server 重启时必须生成新的 `instanceEpoch`，并从 1 开始计数。

Event Bus 的订阅缓冲区有固定大小。如果订阅者读取过慢导致缓冲区填满，Server 发送 `snapshot_required`，然后关闭该订阅。系统不得把事件写入 SQLite 或文件。

事件类型至少包括：

- `agent.changed`
- `run.changed`
- `step.changed`
- `call.changed`
- `result.available`
- `approval.required`
- `context.changed`
- `resource.activated`
- `recovery.completed`
- `snapshot_required`

## 6. 日志

Pino 把日志输出到 stdout。生产默认级别为 `info`。Lens 不得直接创建普通日志文件。默认发布宿主也不得持久化 stdout。如果用户启用文件接收器，宿主负责轮转、保留期和磁盘配额。

Node 和 Bun 共用日志字段、敏感字段删除规则和限速规则。v1 不使用 Pino Transport Worker。两个运行时可以使用不同的 stdout 实现，但不得改变日志内容或安全过滤规则。

日志使用最大 1 MiB 的内存缓冲区。持续输出上限默认为 256 KiB/s。缓冲区满时，系统依次丢弃 `debug` 和 `info`，并增加内存计数器。日志输出过慢不得阻塞 Store 或状态终结。SecurityAuditEvent 不使用该缓冲区。

允许字段：

```ts
export interface LogFields {
  readonly timestamp: string
  readonly level: string
  readonly event: string
  readonly correlationId?: string
  readonly subjectType?: string
  readonly subjectId?: string
  readonly state?: string
  readonly durationMs?: number
  readonly errorCode?: string
  readonly providerId?: string
  readonly capabilityRevisionId?: string
}
```

Pino 必须删除 `authorization`、`cookie`、`set-cookie`、`csrf`、`token`、`secret`、`password`、`args`、`prompt`、`result` 和 `content` 字段中的敏感内容。系统不得把未知对象直接作为日志字段。

## 7. SecurityAuditEvent

SecurityAuditEvent 与普通日志分离。它只能记录二级架构要求的安全事件及其结果。

- 普通日志失败不回滚业务状态。
- 必填安全审计失败必须回滚相关状态。
- 审计不驱动状态机或 Snapshot。
- 审计 Query 只供诊断和导出。
- 审计导出必须再次执行敏感字段过滤。

## 8. 指标

指标保存在内存中。认证的 `/api/v1/metrics` 或进程外采集器可以读取这些指标。系统默认不把指标写入磁盘。

核心指标：

| Metric | 类型 | 用途 |
|---|---|---|
| `runtime_start_info` | gauge | 运行时种类、版本和发布构建 |
| `http_request_duration_ms` | histogram | HTTP 延迟 |
| `store_queue_depth` | gauge | Store 拥塞 |
| `store_transaction_duration_ms` | histogram | 事务时间 |
| `event_loop_lag_ms` | histogram | 主线程阻塞 |
| `store_queue_wait_ms` | histogram | Store 排队时间 |
| `store_command_total` | counter | Command 频率和结果 |
| `sqlite_wal_bytes` | gauge | checkpoint 决策 |
| `sqlite_checkpoint_busy_frames` | gauge | 长读者与 checkpoint 压力 |
| `content_put_total` | counter | Content 命中和新增 |
| `content_orphan_total` | counter | 无引用 Content 的发现与删除结果 |
| `model_request_duration_ms` | histogram | Model route 延迟 |
| `review_attempt_total` | counter | Review Provider 尝试次数和无权处理数据的拒绝次数 |
| `worker_duration_ms` | histogram | Worker 执行时间 |
| `worker_termination_total` | counter | 超时和协议失败 |
| `subagent_live` | gauge | 尚未结束的 Subagent 数量 |
| `subagent_slots_used` | gauge | 并发槽 |
| `event_subscriber_dropped_total` | counter | 慢订阅者 |
| `log_dropped_total` | counter | 日志输出过慢时丢弃的条数 |
| `recovery_transaction_total` | counter | 启动恢复结果 |

指标标签不得包含 Agent ID、Call ID、文件路径、URL 或用户输入。取值数量可能持续增长的字段只能进入受限日志。

## 9. Trace

OpenTelemetry 是可选运行功能，默认关闭。启用后，它只能导出 span 名称、稳定模块名、耗时、状态和 error code。

Trace 不得记录 Prompt、参数、Result、Token、Cookie、Artifact 内容或完整目标。Exporter 失败不得影响业务事务。

## 10. 健康检查

| Route | 认证 | 判定 |
|---|---|---|
| `GET /health/live` | 无 | 当前 JavaScript 运行时的事件循环仍响应 |
| `GET /health/ready` | loopback 或认证 | 数据库升级和 Recovery 已完成，Store 与 Content Store 可用 |

`ready` 在以下情况返回失败：

- 数据库升级未完成。
- Recovery 未完成。
- Content Store 根目录不可写或不可读。
- SQLite integrity quick check 失败。
- Store 队列超过硬上限。

`ready` 只能读取启动时和运行时维护的健康状态。它不得为每次探测创建文件或写数据库。

Provider、MCP 或外部网络故障不得使整个 Server 进入未就绪状态。此类故障只影响对应的路由或 Call。

## 11. 维护诊断

用户或维护程序必须显式触发维护接口。系统不得持续执行高频后台任务。

- WAL checkpoint。
- Content 引用扫描。
- SQLite quick check。
- 审计导出。
- 在线备份。

维护命令必须使用小批次和速率限制。它们不得与长时间业务事务并行执行。
