<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# 02 HTTP 与 Access

状态：设计参考，不是当前执行基线。实际执行行为以项目源码、migration、配置、脚本和可复核运行结果为准。

本册定义监听方式、客户端标识、pair 文件、HTTP Route、Snapshot 和 SSE。

## 1. 网络绑定

`config/lens.jsonc` 使用以下结构：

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

`X-Lens-Hardware-Id` 和 `X-Lens-Browser-Fingerprint` 的 UTF-8 长度上限均为 1024 byte。超过上限时返回 `CLIENT_ID_INVALID`。MAC Header 只接受规范格式可归一化为 6 个 octet 的值。

### 2.3 `client_id`

Access Server 使用规范化标识计算：

```text
native_payload =
  "lens-client-id-v1\nkind=native\nmac=" + canonical_mac
  + "\nhardware_id_b64=" + base64url(utf8(trim_ascii_ows(hardware_id)))

browser_payload =
  "lens-client-id-v1\nkind=browser\nbrowser_fingerprint_b64="
  + base64url(utf8(trim_ascii_ows(browser_fingerprint)))

client_id = "sha256:" + lowercase_hex(sha256(payload))
```

`canonical_mac` 使用小写十六进制和冒号分隔的 6 个 octet。`trim_ascii_ows` 只删除两端的 SP 和 HTAB。Server 不执行 Unicode normalization，也不改变标识内部字符。标识必须是有效 Unicode scalar sequence，且不能包含 CR、LF、NUL 或其他 ASCII control。空标识无效。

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

核心 pair 文件上限为 1 MiB 和 4096 条记录。达到任一上限时，Server 不再追加未知记录，并返回 `503 PAIR_FILE_CAPACITY`。用户必须删除不需要的未验证记录后重试。`label` 的 UTF-8 长度上限为 256 byte。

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

热加载使已连接 SSE 客户端变为未验证时，Access Server 必须立即关闭该客户端的全部订阅。后续 HTTP 请求仍按当前 pair 文件重新检查。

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

该顺序适用于 `/api/v1/*`。`GET /health/live`、`GET /health/ready` 和 `POST /health/shutdown` 是无白名单 Route：它们都不解析客户端标识，不检查 pair 白名单，也不创建 `TrustedIngress`。两个探针只分配 `correlation_id`、校验空 Params/Query/Body、读取 HealthPort 并规范化响应；`POST /health/shutdown` 同样不进入业务处理链，触发的是组件自身的关闭控制路径。这三个 Route 只能返回 02A 定义的状态摘要、组件标识和稳定错误码，不得返回 Secret、路径或原始异常；`ComponentIdentity` 的 `component`、`software_version`、`protocols` 和 `pid` 描述本进程，不是调用方客户端标识。

`POST /health/shutdown` 不受 pair 文件保护，因此它自己校验调用方地址，只接受 loopback 远端地址，其余返回 `403 SHUTDOWN_FORBIDDEN`。这项检查不能由 pair 白名单代替：停止一个 pair 文件无效的 Core 是该 Route 的主要用例。详见 [02A](./02a-http-route-schemas.md)。

01 分册定义的 health-only 模式位于上述业务处理链之前。该模式只把三个无白名单 Route 交给 HealthPort 和组件控制路径；所有其他请求直接返回当前 `/health/ready` 的 `503 ErrorEnvelope`，不解析客户端标识、不执行业务 Route Schema，也不创建 `TrustedIngress`。Recovery 成功且 Scheduler 启动后，Server 才原子切换到完整处理链。初始配置、TLS 初始化或端口绑定失败发生在 listener 可用前，进程退出，不能静默建立备用 HTTP listener。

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

核心 Web UI 必须与 API 同源。核心 Access Server 不发送 `Access-Control-Allow-Origin`，也不为跨源请求提供 `OPTIONS` 预检。v1 不支持跨源浏览器访问。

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

更新或删除已有可变对象的请求使用 `expected_revision`。发生冲突时，Server 返回 `409 REVISION_CONFLICT`。带 Idempotency-Key 的创建入口不使用对象 revision。客户端必须重新读取发生冲突的对象或集合 Route。只有 Runtime 视图、`state_revision` 或关联对象集合失配时才重新读取 Snapshot。

Session 创建、Direct Call、用户 Message 入队和 CORE-10 至 CORE-12 的 HTTP Subagent mutation 必须携带 `Idempotency-Key`。02A 定义 Header 字符集、长度、重复 Header 和请求摘要规则。该 Header 只防止响应丢失后的请求重放。它不是登录 Token。Session 创建缺少 Header 时返回 `428 SESSION_REQUEST_KEY_REQUIRED`；Subagent mutation 缺少、重复或非法 Header 时统一返回 `400 IDEMPOTENCY_KEY_INVALID`。

完整前端读取面包含 CORE-01 至 CORE-09 和 CORE-13 至 CORE-23；CALL-07 提交等待中的用户回答。Batch、Timeline、TurnGroup 和 Projection Decision Route 使用有界分页或请求上限。Runtime diagnostics、operations 和 storage 只返回安全摘要；logs 和 AgentOps 使用有界进程内窗口。它们不得返回 Prompt、Secret、Pair 文件内容、Provider 请求、本地路径、完整参数/结果正文或维护写操作。

## 6. Route

核心 Route 的请求、响应、分页、状态码和稳定错误码见 [02A HTTP Route Schema](./02a-http-route-schemas.md)。本册只记录传输和 Access 设计。02A 是本册的设计参考组成部分。

| 领域 | 入口 |
|---|---|
| Health 与组件控制 | `/health/live`、`/health/ready`、`/health/shutdown` |
| Runtime 状态 | `/api/v1/snapshot`、`/api/v1/events` |
| 配置和 Capability | `/api/v1/config`、`/api/v1/capabilities` |
| Project、Task、Session 和 Agent | `/api/v1/projects/*`、`/api/v1/tasks/*`、`/api/v1/sessions/*`、`/api/v1/agents/*`、`/api/v1/messages/*`、`/api/v1/pending-messages/*` |
| Context | `/api/v1/agents/:agent_id/context/*`、`/api/v1/context/*`、`/api/v1/context-overrides/*` |
| Call 和历史 | `/api/v1/calls/*`、`/api/v1/model-attempts/*`、`/api/v1/results/*`、`/api/v1/artifacts/*` |
| Runtime diagnostics 与维护 | `/api/v1/runtime/diagnostics`、`/api/v1/runtime/operations`、`/api/v1/runtime/storage`、`/api/v1/runtime/logs`、`/api/v1/runtime/agent-ops`、`/api/v1/runtime/maintenance/run` |
| API description | `/api/v1/openapi.json` |
| Metrics 与 Trace | `/api/v1/runtime/metrics`、`/api/v1/runtime/traces` |

### 6.1 Runtime diagnostics window

`GET /api/v1/runtime/logs` 和 `GET /api/v1/runtime/agent-ops` 都要求普通 API Access。Query 使用 `limit` 和 `after_sequence`：缺省 `limit=100`，最大 `200`，缺省 `after_sequence=0`。响应为：

```ts
interface RuntimeRecordWindow<T> {
  readonly items: readonly T[]
  readonly next_sequence: number | null
  readonly has_more: boolean
}
```

窗口只读取当前进程内最近记录，不是 SSE replay、事件日志或 Canonical State。记录可能因容量淘汰而无法从旧 `after_sequence` 连续读取；客户端需要把它当作诊断快照。Structured Log 只返回 07 分册定义的白名单字段。AgentOps 的 `attributes` 只允许诊断摘要和 digest，正文、Prompt、program、完整 arguments/result、凭据、环境变量和路径必须脱敏或省略。

需要重启的字段不能通过 Route 热激活。配置响应必须返回 `pending_restart`。

## 7. Runtime Snapshot

`GET /api/v1/snapshot` 必须在一个 SQLite 只读事务中读取 `state_revision` 和运行状态。它还在 metadata lock 内读取进程级 `metadata_revision`。`GET /health/ready` 在 full 模式下必须使用请求 Header 选择的 ProjectRuntime，缺失 Header 时使用默认 Project；它与该 Project 的 `subscription.ready`、heartbeat 和 Snapshot 使用同一摘要范围。Snapshot 只包含未归档 Task、Agent 摘要、Session revision 和高水位、PendingMessage、非终态 Run、当前 Step、关联 ModelAttempt、Partition、Call、attention 和 Capability 摘要。

Access Server 必须先按 Config 和 pair 的固定顺序取得只读 metadata lock，再开始 SQLite 只读事务。Snapshot 在这些锁内读取三个 digest、Access 合同和非 SQLite attention。SQLite 事务结束后，Server 释放 metadata lock。Config 和 pair 热加载必须等待该短读取，因此一个 Snapshot 内的 runtime metadata 与摘要一致。

Runtime Snapshot 不返回全部终态历史，也不内联大正文。客户端通过 02A 定义的分页 Route 读取历史，通过对象 Route 读取 Message、Result 和 Artifact 正文。

`subagent_list` 必须按 `task_id + parent_agent_id` 查询生成。数据库不得保存该列表。

Snapshot 达到配置的实体上限时，Server 返回 `413 SNAPSHOT_TOO_LARGE`。响应必须按对象类型返回计数和归档建议。Server 不得截断 Snapshot，也不得返回缺少关联对象的局部状态。

## 8. SSE

`GET /api/v1/events` 成功时返回 `200`、`Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-cache` 和 `X-Accel-Buffering: no`。响应不得设置 `Content-Length`，也不得压缩。`Last-Event-ID` 只用于诊断，不触发回放。

每个事件使用 UTF-8 和 LF 序列化为一个完整 frame：

```text
id: <instance_epoch>:<subscription_id>:<sequence>
event: <kind>
data: <single-line compact RuntimeEvent JSON>

```

`data` JSON 不包含字面换行。Server 不使用多行 `data:`，也不使用 SSE comment 作为 heartbeat。Header 尚未发送时，Access 或 Schema 失败返回普通 `ErrorEnvelope`。Header 已发送后发生的不可恢复错误只能尝试发送 `runtime.notice/snapshot_required`，然后关闭连接。无法发送 notice 时直接关闭。客户端把没有完整空行终止的尾部 frame 丢弃。

浏览器客户端必须使用带 `X-Lens-Client-Kind` 和 `X-Lens-Browser-Fingerprint` Header 的 `fetch()` 打开流，并自行解析 SSE frame。标准 `EventSource` 不能设置这些 Header，因此不属于核心浏览器合同。

每个 SSE `data` 是 07 分册定义的 RuntimeEvent JSON。每个事件携带 `instance_epoch`、`subscription_id`、该订阅内的 `sequence` 和提交时可见的十进制 `state_revision`。SSE `id` 使用 `<instance_epoch>:<subscription_id>:<sequence>`。Server 重启后生成新的 `instance_epoch`。每次连接生成新的 `subscription_id`，并把该连接的 `sequence` 从 1 重新计数。

SQLite 业务事务递增 `state_revision`。Config 和 pair 文件不递增该值。Access Runtime 在每次可见 metadata 状态变化时递增进程级 `metadata_revision`。这包括无效配置候选、未验证 pair 记录、label 和诊断变化。`config_digest` 只覆盖当前进程的 effective config。无效候选文件不改变该摘要。`pair_digest` 只覆盖按 `client_id` 排序的 `isVerified=true` 授权集合，不包含未验证记录、label 或时间。`runtime_contract_digest` 覆盖核心 Access 合同、Port contract version 和核心 Registry digest。`subscription.ready` 和心跳必须携带 `metadata_revision` 和三个摘要。客户端使用它们检测已应用运行状态变化。

### 8.1 订阅握手

客户端必须按以下顺序建立状态视图：

1. 客户端打开 SSE，并立即开始缓冲事件。
2. Event Bus 在 subscription admission 临界区生成 `subscription_id` 并注册订阅者。
3. Event Bus 在同一临界区把该订阅的 sequence 1 分配给 `subscription.ready`。
4. Event Bus 读取最近提交的 `state_revision` mirror、`metadata_revision` mirror 和三个运行摘要。
5. Event Bus 把 `runtime.notice/subscription.ready` 作为订阅者的第一个事件。
6. Event Bus 激活订阅者。之后写入该订阅的事件必须使用连续且更大的 `sequence`。
7. 客户端收到 `subscription.ready` 后读取 Runtime Snapshot，同时继续缓冲该订阅的事件。
8. 客户端验证 Snapshot 与 SSE 的 `instance_epoch` 相同。Snapshot 的两个 revision 必须分别大于或等于 ready 中的 revision。
9. 如果 Snapshot 的 `metadata_revision` 等于 ready 中的值，三个摘要也必须相同。Snapshot 的 `metadata_revision` 更大时，以 Snapshot 的 revision 和摘要为新基线。
10. 客户端从 sequence 2 开始检查全部缓冲事件的连续性。它丢弃 `state_revision` 小于或等于 Snapshot `state_revision` 的 `entity.changed`，并按顺序应用其余 `entity.changed`。
11. 客户端可以幂等丢弃 `metadata_revision` 小于或等于 Snapshot 基线的 metadata notice。缓冲事件或心跳显示更大的 `metadata_revision` 时，客户端重新读取 Snapshot。
12. `stream.delta`、`attention.required` 和其他临时事件不推进 revision。客户端按 sequence 处理这些事件，并从对象 Route 或 Snapshot 校准最终状态。

Snapshot revision 小于 ready revision、相同 metadata revision 对应不同摘要、sequence 缺口或后续 `entity.changed.state_revision` 缺口都表示客户端不能证明视图完整。客户端必须重新执行握手。正常的连续 `entity.changed` 只触发引用对象读取，不触发完整握手。

业务事件先进入 Event Bus publication 队列，再为每个活动订阅者封装独立 wire sequence。`subscription.ready`、`snapshot_required` 和其他单播控制事件只消耗目标订阅的 sequence。它们不得在其他订阅者的序列中制造缺口。

Store 必须在业务事务提交后、发布 RuntimeEvent 前更新 Event Bus 的 `state_revision` mirror。Config 和 pair Runtime 修改可见 metadata 时，必须持有对应 metadata write lock。它们先原子替换可见状态，再在释放锁前递增 `metadata_revision`，更新相关摘要 mirror，并把 notice publication 入队。Snapshot 和 subscription admission 使用相同锁顺序读取状态、revision 和摘要。订阅注册前提交的状态由 Snapshot 覆盖。订阅激活后提交的状态由缓冲事件或 Snapshot 覆盖。事件发布失败时，后续 revision gap、metadata revision 变化、摘要变化或心跳必须使客户端重新读取 Snapshot。

`entity.changed` 是状态提交的通知，不是状态补丁。每个客户端可见业务事务最多发布一个 `entity.changed`。该事件列出本次事务修改的全部实体引用。客户端只有在读取并应用全部引用后，才能把本地已应用 revision 推进到该事件的 `state_revision`。

`stream.delta`、`attention.required` 和 `runtime.notice` 不得推进客户端的已应用 revision。它们只提供临时内容或用户界面提示。

### 8.2 漏失和重连

Server 必须按 `sse.heartbeatIntervalMs` 发送 `runtime.notice/heartbeat`。心跳携带当前 `state_revision` 和 `metadata_revision`。以下任一条件成立时，客户端必须丢弃未确认的增量状态并重新执行完整握手：

- 业务事件的 `sequence` 不连续。
- `entity.changed.state_revision` 大于本地已应用 revision 加 1。
- 心跳的 `state_revision` 高于本地已应用 revision，且客户端没有可完成该 revision 的 `entity.changed`。
- 心跳的 `metadata_revision` 高于本地已应用 metadata revision。
- Snapshot、事件或 SSE 连接的 `instance_epoch` 不一致。
- `config_digest`、`pair_digest` 或 `runtime_contract_digest` 不一致。
- 对象 Route 返回 revision 冲突或引用对象不存在。

重新执行握手时，客户端必须清空所有历史分页缓存。客户端也可以保留归档历史页，但必须在复用前用新的 `collection_revision` 重新验证。

订阅缓冲区达到配置的事件数或字节上限时，Server 尝试发送 `runtime.notice/snapshot_required`，然后关闭连接。客户端必须重新执行完整握手。若缓冲区无法容纳该 notice，Server 可以直接关闭连接。`sse.maxBufferedBytes` 统计该订阅尚未写入 socket 的完整 UTF-8 frame byte 数，包含 `id:`、`event:`、`data:`、换行和 Event Bus 添加的 wire 字段。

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

以上合同是 v1 唯一 AccessPort 合同。v1 不允许替换 AccessPort 或核心 Route。
