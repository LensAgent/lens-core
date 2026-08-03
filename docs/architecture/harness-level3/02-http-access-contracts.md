# 02 HTTP 与 Access

本册说明 HTTP、认证、可信来源和 Snapshot/SSE。Snapshot 是客户端读取的 SQLite 已提交状态。先读第 1-7 节，确认请求如何成为 `TrustedIngress`。再读第 8-10 节，确认 HTTP Route、修改请求和 Snapshot。最后用第 11 节核对 Access 审计。浏览器认证 Session 和 Agent Session 是不同概念，必须按各自章节理解。

## 1. HTTP 请求如何进入业务模块

Node 和 Bun 共用同一套 Fastify Route。Fastify 只接受通过 TypeBox Schema 编译并校验的请求。系统默认拒绝未知字段。请求正文、查询参数和 Header 都不得设置 `source`、`role`、`authority`、`actor_ref` 或内部版本号。

Access Module 必须在认证后创建 `TrustedIngress`。业务模块只能接收该对象，不得接收原始 Fastify Request。

```ts
export interface TrustedIngress {
  readonly source: 'user'
  readonly authenticatedClientId: AuthenticatedClientId
  readonly authMethod: 'session' | 'pairing_token'
  readonly correlationId: CorrelationId
  readonly origin: string | null
}
```

只有 Agent Runtime 可以创建 `source=llm`。Access Module 必须拒绝客户端请求该来源。

#### 业务模块只能接收 TrustedIngress

原始 HTTP 请求必须先经过 Access Module。业务模块只能接收已认证且带可信来源的 `TrustedIngress`。

```mermaid
flowchart LR
    REQUEST["HTTP Request"] --> ACCESS["Access Module<br>认证 · CSRF · Schema"]
    ACCESS --> INGRESS["TrustedIngress<br>source=user · clientId"]
    INGRESS --> SERVICE["Application Service"]
    FORBIDDEN["客户端保留字段"] --> REJECT["拒绝请求"]
```

请求正文、查询参数和 Header 不得设置 `source`、`role`、`authority`、`actor_ref` 或内部版本号。如果认证或 Schema 校验失败，系统不得创建业务记录。

## 2. Fastify 插件顺序

1. 建立 correlation ID。
2. 限制 Header、URL 和正文大小。
3. 解析可信代理地址和 TLS 状态。
4. 执行连接级内存限流。
5. 执行 Host 和 Origin 粗检。
6. 执行结构化日志脱敏。
7. 验证 Session Cookie 或 Pairing Token。
8. 执行 CSRF 校验。
9. 编译并执行 Route Schema。
10. 构造 `TrustedIngress`。
11. 调用应用服务。
12. 统一序列化响应和错误。

认证失败的请求不得进入业务 Route handler。Schema 校验失败的请求不得创建业务记录。

连接级限流在凭据解析前生效。被限流请求没有执行认证，因此系统不创建认证失败审计。限流指标和窗口摘要只能保存在内存日志中。

## 3. 网络绑定

- 默认只绑定 loopback。
- loopback HTTP 不得同时监听 LAN 地址。
- loopback HTTP Cookie 必须为 host-only。
- 非 loopback 连接必须使用 TLS。
- 可信反向代理后端只能绑定 loopback、本地 IPC 或代理允许列表中的地址。
- Server 只信任允许列表中连接传入的 Forwarded Header。
- Host Header 必须匹配配置的 Origin 允许列表。

网络配置变更后必须重启 Listener。运行中的请求不得读取可变网络配置。

## 4. 浏览器 Session

浏览器 Session 使用 `@fastify/secure-session` 加密 Cookie。OS keystore 保存加密密钥。Cookie 只能保存以下字段：

Node 和 Bun 必须使用相同的 `@fastify/secure-session` 配置、Cookie 格式和密钥轮换规则。依赖升级后，两个运行时必须能读取对方签发的 Cookie。如果任一方向失败，对应版本组合不得发布。系统不得增加运行时专用 Cookie 格式。

```ts
export interface BrowserSessionClaims {
  readonly sessionId: string
  readonly authenticatedClientId: string
  readonly authenticatedAt: number
  readonly lastSeenBucket: number
  readonly csrfSecret: string
  readonly authRevision: number
}
```

Cookie 规则：

- TLS Origin 的名称固定为 `__Host-lens_session`。
- loopback HTTP 的名称固定为 `lens_loopback_session`。
- Path 固定为 `/`。
- 设置 `HttpOnly` 和 `SameSite=Strict`。
- TLS Origin 必须设置 `Secure`。
- loopback HTTP 不设置 `Secure`，但必须使用 host-only Cookie。
- 不设置 Domain。
- 绝对期限为认证时间后 7 天。
- 空闲期限为 12 小时。

Server 在认证和重新认证后生成新的 256-bit `sessionId` 和新的 `csrfSecret`。同一事务必须递增 `authenticated_clients.auth_revision`。事务提交后，旧 Cookie 中的版本号立即失效。

每个 Cookie 认证请求都必须读取 `authenticated_clients`，并比较 `authRevision`。该查询只读，不产生磁盘写入。退出登录时，Server 必须先递增版本号，再清除 Cookie。

Server 按 15 分钟时间桶更新 `lastSeenBucket`。同一时间桶内不得重发 Cookie。该策略不产生服务端磁盘写入。空闲期限按 Cookie 中的桶起点计算。因此，重启后最多可以提前 15 分钟要求重新认证，但不得延后过期。

Session Cookie 不保存 Agent Session ID、Pairing Token、权限列表或用户正文。

## 5. 配对 Token

Pairing Token 的格式为 `lns1.<token_id>.<secret>`。`secret` 是 256-bit 随机值。Server 只能在创建响应中返回一次明文。

SQLite 只保存 `token_id`、HMAC verifier、创建时间、到期时间、撤销时间和说明。OS keystore 保存 HMAC pepper。Server 不得保存明文，也不得记录 Authorization Header。

每个 Pairing Token 绑定一个 `authenticated_client_id`。Direct 请求使用该 ID 构造 `TrustedIngress`。创建者和 Token 所代表的客户端可以是不同记录。

验证顺序：

1. 解析固定前缀和长度。
2. 按 `token_id` 读取记录。
3. 读取绑定的 `authenticated_clients` 记录。
4. 拒绝已撤销、已到期或 client 已撤销的记录。
5. 使用 pepper 计算 HMAC verifier。
6. 使用恒定时间比较。
7. 创建 `TrustedIngress`。

Server 不得缓存成功验证结果。撤销 Token 时，Server 还必须递增客户端认证版本号。Token 和已派生 Browser Session 都必须在下一次请求失效。失败限流只能保存在内存中，不得创建新的认证记录。

Pairing Token 默认在 30 天后到期。创建或撤销 Token 时，系统必须在同一 SQLite 事务中提交 SecurityAuditEvent。

## 6. CSRF 与 Origin

Cookie 认证的状态修改请求必须同时满足：

- Origin 精确匹配允许列表。
- `X-Lens-CSRF` 存在。
- Header 值与 `csrfSecret` 派生值恒定时间匹配。
- Content-Type 符合 Route Schema。

Pairing Token 请求不使用 Cookie，因此不要求 CSRF Header。系统仍必须执行 Host、TLS、Schema 和目标校验。

GET、HEAD 和 SSE 不修改状态，但仍需认证。任何跨 Origin 响应都不得启用宽泛 CORS。

## 7. 所有 HTTP Route 共用的格式

API 前缀固定为 `/api/v1`。JSON 使用 UTF-8。时间在 API 中使用 RFC 3339 UTC，在 SQLite 中使用 Unix epoch milliseconds。

成功响应：

```json
{
  "data": {},
  "correlation_id": "uuid",
  "revision": 4
}
```

失败响应：

```json
{
  "error": {
    "code": "CALL_REVISION_CONFLICT",
    "message": "The call changed before this request was committed.",
    "retryable": true,
    "details": {}
  },
  "correlation_id": "uuid"
}
```

`message` 不得包含 secret、原始 Provider 正文、完整参数或文件内容。`details` 只能包含 Schema 明确允许的字段。

## 8. HTTP Route 清单

### 8.1 认证

| Method | Path | 作用 |
|---|---|---|
| POST | `/auth/sessions` | 验证 Pairing Token，创建 Browser Session，并轮换 Session ID |
| POST | `/auth/reauthenticate` | 重新验证 Pairing Token，然后轮换 Session ID |
| DELETE | `/auth/session` | 先递增认证版本号使当前 Cookie 失效，再清除 Cookie |
| POST | `/pairing-tokens` | 创建 Pairing Token，明文只返回一次 |
| DELETE | `/pairing-tokens/:tokenId` | 撤销 Token，下一请求生效 |
| GET | `/pairing-tokens` | 返回元数据，不返回 verifier 或明文 |

首次 Pairing Token 由本机启动命令创建。该命令只能在 loopback 和当前 OS 用户身份下执行。它必须调用相同的 Store Command，并按相同规则写入审计。

### 8.2 Resource

| Method | Path | Store Command 或 Query |
|---|---|---|
| GET | `/resources` | `ListResources` |
| GET | `/resources/:id` | `GetResource` |
| PUT | `/resources/:id/draft` | 保存或更新草稿文件 |
| POST | `/resources/:id/activate` | `ActivateResource` |
| POST | `/resources/validate` | 只解析和校验，不激活 |

激活请求必须包含 `base_revision` 和 `patch_digest`。

### 8.3 Agent、Run 与 Context

| Method | Path | Store Command 或 Query |
|---|---|---|
| POST | `/agents` | `CreateAgent` |
| GET | `/agents/:id/snapshot` | `GetAgentSnapshot` |
| POST | `/agents/:id/messages` | `EnqueuePendingMessage` |
| POST | `/agents/:id/subagents` | `CreateSubagent` |
| POST | `/agents/:id/broadcast` | `EnqueuePendingMessage` broadcast variant |
| PATCH | `/sessions/:id/context` | `EditContextEntry` |
| POST | `/sessions/:id/compactions` | `CommitCompaction` |
| POST | `/agents/:id/exposure/refresh` | `RefreshAgentExposure` |
| POST | `/runs/:id/retry` | `RetryRun` |
| PUT | `/runs/:id/scheduling` | `SetSchedulingState` |
| DELETE | `/runs/:id` | `CancelRun` |

所有修改现有记录的请求都必须包含预期版本号。缺少该字段时，Server 返回 `EXPECTED_REVISION_REQUIRED`。

### 8.4 Call 与 Result

| Method | Path | Store Command 或 Query |
|---|---|---|
| POST | `/calls` | `CreateDirectCall` |
| GET | `/calls/:id` | `GetCall` |
| POST | `/calls/:id/decision` | 用户通过 `AdvanceCallGate` 提交决定 |
| DELETE | `/calls/:id` | 只允许 `CancelDirectCall`。LLM-owned Call 必须取消所属 Run |
| GET | `/results/:id` | `GetResult` |
| POST | `/results/:id/include` | `IncludeResult` |
| GET | `/artifacts/:id` | 返回元数据或安全下载流 |

Direct Call 必须带 `Idempotency-Key`。Server 将该值与 `authenticatedClientId` 组合成唯一客户端请求键。系统不得把该 Header 写入普通日志。

## 9. 修改请求字段

| 操作 | 必填字段 |
|---|---|
| Activate Resource | `base_revision`、`patch_digest`、草稿 ID |
| Create Agent | `agent_resource_id`，可选初始内容或 Fork 说明 |
| Enqueue Message | `content`、`declared_media_type`、预期 Session 版本号 |
| Create Subagent | `role_resource_id`、`inherit_full_context`、预期 Parent 版本号，可选 input |
| Edit Context | `expected_context_revision`、有序 `operations` |
| Request Compaction | `expected_context_revision`、配置版本。服务生成摘要后内部调用 `CommitCompaction` |
| 刷新可用 Capability 集合 | 预期 Agent 版本号、目标快照摘要 |
| Retry Run | 预期 Run 版本号和 Session 版本号 |
| Set Scheduling | 预期 Run 版本号、`ACTIVE|PAUSED` |
| Cancel Run | 预期 Run 版本号 |
| Create Direct Call | `Idempotency-Key`、Capability selector、args、target、可选来源 Session |
| Decide Call | 预期 Call 状态、版本号、待复核请求摘要、`approved|rejected`，按需确认接收原始 secret |
| Cancel Direct Call | 预期 Call 版本号 |
| Include Result | `session_id`、预期 Context 版本号 |

Context `operations` 只允许 `exclude`、`include`、`move`、`replace_content` 和 `set_trust`。`set_trust` 只接受用户来源。服务端必须按列表顺序在同一事务中执行这些操作。

## 10. Snapshot 与 SSE

`GET /api/v1/snapshot` 返回调用方可见的 SQLite 已提交状态。客户端可以按 Agent、Run 或 Call 过滤结果。响应包含 `snapshot_revision` 和 `instance_epoch`。

`GET /api/v1/events` 建立 SSE。事件只存在于当前进程。Server 不接受客户端提交的历史事件位置，也不补发断线期间遗漏的事件。

连接建立后，Server 先发送：

```text
event: snapshot_required
data: {"instance_epoch":"uuid"}
```

后续事件只能包含对象 ID、状态、版本号和变更类型，不得包含正文。重连后，客户端必须读取 Snapshot。

## 11. 哪些 Access 结果必须写入审计

以下结果必须写 SecurityAuditEvent：

- 认证成功和失败。
- Pairing Token 创建和撤销。
- 来源字段伪造。
- Origin、CSRF、Host 或可信代理拒绝。
- `direct_secret_delivery` 决定。

建立 Browser Session、重新认证或首次绑定 Pairing Token 都属于认证成功事件。对已有 Browser Session 或 paired client 的常规逐请求校验不属于新的认证事件，因此不得重复写入成功审计。任何凭据校验失败都必须写入失败审计。

如果审计 Schema 缺少必填字段，相关状态修改必须回滚。认证失败且没有业务状态时，Server 必须先成功写入审计，再返回失败响应。如果审计不可用，Server 必须拒绝认证和状态修改请求。
