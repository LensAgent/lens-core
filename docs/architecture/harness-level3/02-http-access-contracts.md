<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# 02 HTTP 与 Access

本册定义监听方式、客户端标识、pair 文件、HTTP Route、Snapshot 和 SSE。

## 1. 网络绑定

`lens.jsonc` 使用以下结构：

```json
{
  "listen": {
    "host": "127.0.0.1",
    "port": 4317
  },
  "tls": {
    "enabled": false,
    "certFile": null,
    "keyFile": null
  }
}
```

用户可以把 `host` 配置为 loopback、LAN 地址或通配地址。HTTP 和 HTTPS 都允许用于 loopback 和 LAN。

启用 TLS 时，启动器必须在监听前读取证书和私钥。文件无效时，启动失败。Server 不得静默回退到 HTTP。

Lens 不自动生成证书，也不声称 HTTP 可以保护客户端标识或正文。

## 2. 客户端标识 Header

每个 `/api/v1/*` 请求必须包含 `X-Lens-Client-Kind`。

### 2.1 原生客户端

```http
X-Lens-Client-Kind: native
X-Lens-Client-Mac: 00:11:22:33:44:55
X-Lens-Hardware-Id: <client supplied value>
```

Access Server 规范化 MAC 的大小写和分隔符。它删除标识两端的空白，但不得改变硬件 ID 的内部字节。

### 2.2 浏览器客户端

```http
X-Lens-Client-Kind: browser
X-Lens-Browser-Fingerprint: <client supplied value>
```

浏览器负责生成稳定指纹。Server 把指纹当作不透明字符串。具体指纹算法属于客户端合同，不属于强身份认证。

### 2.3 `client_id`

Access Server 使用规范化标识计算：

```text
client_id = sha256(client_kind + "\n" + canonical_identifier_fields)
```

`client_id` 是稳定索引，不是 secret。日志可以记录 `client_id`，但默认不记录 MAC、硬件 ID 或完整浏览器指纹。

## 3. pair 文件

`config/pair.json` 的结构为：

```json
{
  "clients": [
    {
      "client_id": "sha256:...",
      "client_kind": "native",
      "mac": "00:11:22:33:44:55",
      "hardware_id": "example",
      "browser_fingerprint": null,
      "isVerified": false,
      "label": null,
      "first_seen_at": "2026-08-04T00:00:00.000Z",
      "last_seen_at": "2026-08-04T00:00:00.000Z"
    }
  ]
}
```

原生记录必须包含 `mac` 和 `hardware_id`。浏览器记录必须包含 `browser_fingerprint`。其他标识字段必须为 `null`。

### 3.1 未知客户端

1. Access Server 计算 `client_id`。
2. Access Server 在当前有效 pair 文件中查询。
3. 如果记录不存在，Access Server 串行追加 `isVerified=false` 的记录。
4. 写回前，Access Server 重新读取并校验磁盘文件。
5. 文件摘要变化时，Access Server 把未知记录合并到新版本。
6. Access Server 使用临时文件和原子 rename 写回。
7. Access Server 返回 `403 CLIENT_UNVERIFIED`。

未知客户端的首次请求不得进入业务模块。

pair 文件不提供跨进程锁或 compare-and-swap。最后一次重读之后发生的外部修改仍可能被 Server rename 覆盖。并发写入采用最后写入者生效。UI 和 pair 文件文档必须提示用户等待未知记录出现后再修改 `isVerified`。

### 3.2 手动验证

用户手动把 `isVerified` 改为 `true`。pair 文件监听器完整解析文件。解析成功后，它原子替换当前白名单。

解析失败时，Access Server 继续使用最后一次有效白名单，并发送 `runtime.notice`。它不得部分应用文件。

### 3.3 每次请求检查

Server 不创建登录 Session，也不签发 Token。每个请求都重新计算 `client_id` 并检查当前 `isVerified`。

MAC、硬件 ID 和浏览器指纹都由客户端声明。该流程只提供用户维护的设备白名单。

## 4. Fastify 处理顺序

Fastify 按以下顺序处理请求：

1. 分配 `correlation_id`。
2. 应用请求大小限制。
3. 解析客户端标识 Header。
4. 检查 pair 文件。
5. 解析 Route Schema。
6. 删除或拒绝保留字段。
7. 创建 `TrustedIngress`。
8. 调用业务 Port。
9. 规范化错误。
10. 写结构化日志。

```ts
export interface TrustedIngress {
  readonly source: 'user'
  readonly clientId: string
  readonly clientKind: 'native' | 'browser'
  readonly correlationId: string
  readonly transport: 'http' | 'https'
  readonly remoteAddress: string
}
```

业务 Route 只接收 Server 创建的 `TrustedIngress`。请求正文不得提交 `source`、`role`、`authority` 或 `client_id`。

## 5. 通用 HTTP 格式

成功响应：

```json
{
  "data": {},
  "correlation_id": "..."
}
```

错误响应：

```json
{
  "error": {
    "code": "CLIENT_UNVERIFIED",
    "message": "This client is not verified.",
    "retryable": true,
    "details": {}
  },
  "correlation_id": "..."
}
```

修改请求使用 `expected_revision`。发生冲突时，Server 返回 `409 REVISION_CONFLICT`。客户端必须读取新 Snapshot。

Direct Call 必须携带 `Idempotency-Key`。该 Header 只防止请求重放造成重复副作用。它不是登录 Token。

## 6. Route

### 6.1 Health

| Method | Route | 白名单 | 说明 |
|---|---|---|---|
| GET | `/health/live` | 否 | 进程可以响应 |
| GET | `/health/ready` | 是 | migration 和 Recovery 已完成 |

### 6.2 Snapshot 与事件

| Method | Route | 说明 |
|---|---|---|
| GET | `/api/v1/snapshot` | 读取完整实例 Snapshot |
| GET | `/api/v1/events` | 打开 SSE RuntimeEvent 流 |

### 6.3 配置和插件

| Method | Route | 说明 |
|---|---|---|
| GET | `/api/v1/config` | 读取当前配置和摘要 |
| PUT | `/api/v1/config` | 写入 `lens.jsonc` |
| POST | `/api/v1/config/validate` | 只校验候选配置 |
| GET | `/api/v1/plugins` | 读取插件和兼容状态 |
| GET | `/api/v1/capabilities` | 读取当前 Registry |

插件代码和需要重启的字段不能通过 Route 热激活。响应必须返回 `pending_restart`。

### 6.4 Task 与 Agent

| Method | Route | 说明 |
|---|---|---|
| POST | `/api/v1/tasks` | 创建 Task |
| GET | `/api/v1/tasks/:task_id` | 读取 Task 和 Agent 树 |
| POST | `/api/v1/tasks/:task_id/agents` | 创建 Root Agent |
| GET | `/api/v1/agents/:agent_id` | 读取 Agent Snapshot |
| POST | `/api/v1/agents/:agent_id/messages` | 创建 Message 和 PendingMessage |
| GET | `/api/v1/messages/:message_id` | 读取 Message 正文和结构化 part |
| POST | `/api/v1/agents/:agent_id/cancel` | 取消当前 Run |
| GET | `/api/v1/agents/:agent_id/capabilities` | 读取 Assignment、Catalog 和 Loaded 状态 |
| POST | `/api/v1/agents/:agent_id/capabilities/refresh` | 手动刷新 Assignment |
| POST | `/api/v1/agents/:agent_id/capabilities/load` | 加载 Assigned deferred Capability，下个 Attempt 生效 |
| POST | `/api/v1/agents/:agent_id/capabilities/unload` | 卸载 deferred Capability，下个 Attempt 生效 |

### 6.5 Context

| Method | Route | 说明 |
|---|---|---|
| GET | `/api/v1/agents/:agent_id/context` | 读取 ContextItem |
| PATCH | `/api/v1/context/:context_item_id` | 编辑普通 Message；结构化事实不能直接改写 |
| POST | `/api/v1/context-overrides` | 用 TurnGroup 与稳定 selector 创建模型可见 ContextOverride |
| PUT | `/api/v1/context-overrides/:context_override_id` | 替换 Override 正文或模式，不改变 selector |
| DELETE | `/api/v1/context-overrides/:context_override_id` | 删除 ContextOverride |
| POST | `/api/v1/agents/:agent_id/context/visibility` | 原子修改完整 TurnGroup 可见性 |
| POST | `/api/v1/agents/:agent_id/context/reorder` | 按完整 TurnGroup 重排未锁定范围 |
| POST | `/api/v1/agents/:agent_id/context/projection/reset` | 重置 Projection Decision |
| POST | `/api/v1/agents/:agent_id/context/preview` | 只读预览下一次 provider-neutral Context Build |
| POST | `/api/v1/agents/:agent_id/context/compact` | 自动选点或执行 `compact_before(pivot)` |
| POST | `/api/v1/agents/:agent_id/context/fork` | 从完整 TurnGroup 末项创建新 Agent |

### 6.6 Call 与 Result

| Method | Route | 说明 |
|---|---|---|
| POST | `/api/v1/calls` | 创建 Direct Call |
| GET | `/api/v1/calls/:call_id` | 读取 Call |
| GET | `/api/v1/model-attempts/:attempt_id` | 读取 Attempt metadata、预算、Schema 和 Prefix 摘要 |
| POST | `/api/v1/calls/:call_id/approve` | 批准 `WAITING_USER` Call |
| POST | `/api/v1/calls/:call_id/reject` | 拒绝 `WAITING_USER` Call |
| POST | `/api/v1/calls/:call_id/cancel` | 取消 Call |
| GET | `/api/v1/results/:result_id` | 读取规范化 Result |
| POST | `/api/v1/results/:result_id/include` | 在目标 Agent 中追加 Result 引用 |
| GET | `/api/v1/artifacts/:artifact_id` | 下载 Artifact |

Include 只创建 ContextItem。它不得复制 Result 或 Artifact 文件。

## 7. Snapshot

Snapshot Query 必须在一个 SQLite 只读事务中执行。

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

`AgentSnapshot.subagent_list` 通过 `task_id + parent_agent_id` 查询生成。数据库不保存该列表。

Call Snapshot 必须返回 `attempt_id`、`state`、`outcome`、`partition_ordinal`、`call_ordinal` 和 `outcome_unknown`。ModelAttempt Snapshot 必须返回状态、ordinal、reason、Context revision、预算/Schema/Prefix 摘要、内容开始标记、可靠 usage 和缓存诊断，不内联完整 Prompt。

`ContextOverrideSnapshot` 必须返回 `turn_group_id`、`target_kind`、`target_key`、mode、来源摘要和 revision。`AttemptSideEffectLedgerSnapshot` 必须返回 `attempt_id`、`step_id`、`message_id`、`turn_group_id`、`context_item_id` 和 `termination_kind`。

Snapshot 必须列出全部业务对象的 ID、关联键、顺序和状态。可变对象还必须包含 revision。PendingMessage Snapshot 必须包含 `session_id`、`message_id` 和 `pending_seq`。Message、Result 和 Artifact 正文通过对象 Route 按需读取。Snapshot 不需要内联大正文。

## 8. SSE

`GET /api/v1/events` 使用 `text/event-stream`。每个 RuntimeEvent 包含当前 `instance_epoch` 和进程内 `sequence`。

Server 不补发断线事件。客户端连接或重连后必须先读取 Snapshot。

事件订阅缓冲区满时，Server 尝试发送：

```json
{
  "kind": "runtime.notice",
  "code": "snapshot_required"
}
```

随后 Server 关闭订阅。该格式属于暂定合同。

## 9. 明确移除的 Access 机制

实现不得重新加入以下隐式要求：

- Cookie 登录 Session。
- 随机登录 Token。
- Pairing Token。
- CSRF Token。
- Origin 白名单认证。
- LAN 强制 HTTPS。
- Session 空闲期限或绝对期限。
- 登录 Token 轮换。

以上合同适用于核心 AccessPort。受信任插件可以替换 AccessPort 或核心 Route。替换后，插件必须声明自己的 Access 合同和兼容模式。Snapshot 和 Health 必须显示当前 Access 合同由哪个插件提供。
