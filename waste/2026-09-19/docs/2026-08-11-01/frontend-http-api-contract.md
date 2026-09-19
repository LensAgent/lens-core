# Lens Core 前端 HTTP API 契约（静态代码审计）

> 审计日期：2026-08-11
>
> 事实来源：当前仓库的可执行代码、类型、Schema、migration、配置、manifest、锁文件，以及锁定 Fastify 版本中与自动 Route 直接相关的实现。
>
> 验证边界：本次未启动服务、未安装依赖、未构建、未运行测试、脚本、数据库或 migration。所有运行时行为均为**待运行验证**。

## 1. 范围、方法和限制

本报告从 Node/Bun 入口追踪到唯一 HTTP 注册模块，再从每条 Route 追踪到 Store、Runtime、Access、Config、EventBus 和文件流实现。反向检查覆盖 Store/Runtime 公开读取路径、代码中生成的 `read_route`、测试调用和所有 `/api/v1/`、`/health/` 字面量。Node 与 Bun 入口调用同一个 `launch()`；实际 Server 由 `createServer()` 创建并在配置的 host/port 上监听。证据：`apps/lens/src/entry/node.ts:3`、`apps/lens/src/entry/bun.ts:3`、`apps/lens/src/launch.ts:47`、`apps/lens/src/launch.ts:66`、`apps/lens/src/launch.ts:80`。

排除项：`README.md`、Architecture、其他说明文档、注释和 docstring 不作为契约证据；`waste/`、`dist/` 和生成物不参与路由发现。测试代码只用于反向发现调用差异，不用于证明生产行为。

本报告影响是新增分析文档，不改变 Level 1、Level 2、Level 3、业务代码、Schema 或运行时行为。

### 1.1 证据等级

| 标记 | 含义 |
|---|---|
| 已证实 | 当前机器可读实现直接定义，且引用真实 `文件路径:行号`。 |
| 推断 | 多处实现组合后得到，已明确写出推断链。 |
| 源码证据不足 | 当前实现没有定义该合同，前端不能假设。 |
| 待运行验证 | 必须启动真实 Server、浏览器、文件系统或网络环境才能确认。 |

## 2. API 总览和路由统计

`createServer()` 显式注册 56 个唯一 `method + path`：54 个 `/api/v1` Route 和 2 个 health Route。代码未设置 `exposeHeadRoutes`；锁定的 `fastify@5.11.2` 默认值为 `true`，并为每个没有显式 HEAD 的 GET 同步注册 HEAD。因此实际注册面为 **84 个唯一 `method + path`**：56 个显式 Route和 28 个派生 HEAD Route。证据：`package.json:27`、`apps/server/src/http/server.ts:155`、`node_modules/fastify/lib/config-validator.js:69`、`node_modules/fastify/lib/route.js:223`、`node_modules/fastify/lib/route.js:449`。

| 分类 | 显式 | Fastify 派生 HEAD | 实际方法路由 | 可用性 |
|---|---:|---:|---:|---|
| Health | 2 | 2 | 4 | `FRONTEND_USABLE` |
| Runtime、Config、Capability Catalog | 6 | 4 | 10 | `/api/v1` 均为 `CONDITIONAL` |
| Task | 8 | 3 | 11 | `CONDITIONAL` |
| Agent、Message、Capability Assignment | 10 | 4 | 14 | `CONDITIONAL` |
| Run、Step、ModelAttempt、Partition | 7 | 7 | 14 | `CONDITIONAL` |
| Context | 14 | 4 | 18 | `CONDITIONAL` |
| Call、Result、Artifact | 9 | 4 | 13 | `CONDITIONAL` |
| **合计** | **56** | **28** | **84** | 4 个 health 方法路由可直接访问；80 个 `/api/v1` 方法路由有条件访问 |

`createHealthOnlyServer()` 只注册相同的 `/health/live` 和 `/health/ready`（以及框架派生 HEAD），没有新增唯一路径；主启动路径实际创建 `createServer()`，在业务组件完成前由 `readiness.mode='health_only'` 阻止其他路径。证据：`apps/server/src/http/server.ts:775`、`apps/server/src/http/server.ts:805`、`apps/server/src/http/server.ts:809`、`apps/lens/src/launch.ts:66`、`apps/lens/src/launch.ts:126`。

### 2.1 前端接口索引

下表中的 `GET/HEAD` 表示两个实际注册方法。除特别说明外，HEAD 复用 GET 的 Schema、Hook 和 Handler，由 Fastify 移除正常响应正文；HEAD 的状态码和响应头应与 GET 对齐。证据：`node_modules/fastify/lib/route.js:449`、`node_modules/fastify/lib/head-route.js:8`。

| 编号 | 方法和最终路径 | 分类 | 注册证据 |
|---|---|---|---|
| H-01 | `GET/HEAD /health/live` | `FRONTEND_USABLE` | `apps/server/src/http/server.ts:216` |
| H-02 | `GET/HEAD /health/ready` | `FRONTEND_USABLE` | `apps/server/src/http/server.ts:221` |
| RT-01 | `GET/HEAD /api/v1/snapshot` | `CONDITIONAL` | `apps/server/src/http/server.ts:243` |
| RT-02 | `GET/HEAD /api/v1/events` | `CONDITIONAL` | `apps/server/src/http/server.ts:259` |
| CFG-01 | `GET/HEAD /api/v1/config` | `CONDITIONAL` | `apps/server/src/http/server.ts:266` |
| CFG-02 | `POST /api/v1/config/validate` | `CONDITIONAL` | `apps/server/src/http/server.ts:267` |
| CFG-03 | `PUT /api/v1/config` | `CONDITIONAL` | `apps/server/src/http/server.ts:275` |
| CAP-01 | `GET/HEAD /api/v1/capabilities` | `CONDITIONAL` | `apps/server/src/http/server.ts:285` |
| TASK-01 | `GET/HEAD /api/v1/tasks` | `CONDITIONAL` | `apps/server/src/http/server.ts:299` |
| TASK-02 | `POST /api/v1/tasks` | `CONDITIONAL` | `apps/server/src/http/server.ts:309` |
| TASK-03 | `GET/HEAD /api/v1/tasks/:task_id` | `CONDITIONAL` | `apps/server/src/http/server.ts:313` |
| TASK-04 | `GET/HEAD /api/v1/tasks/:task_id/agents` | `CONDITIONAL` | `apps/server/src/http/server.ts:316` |
| TASK-05 | `POST /api/v1/tasks/:task_id/agents` | `CONDITIONAL` | `apps/server/src/http/server.ts:327` |
| TASK-06 | `POST /api/v1/tasks/:task_id/archive` | `CONDITIONAL` | `apps/server/src/http/server.ts:350` |
| TASK-07 | `POST /api/v1/tasks/:task_id/restore` | `CONDITIONAL` | `apps/server/src/http/server.ts:356` |
| TASK-08 | `DELETE /api/v1/tasks/:task_id` | `CONDITIONAL` | `apps/server/src/http/server.ts:359` |
| AG-01 | `GET/HEAD /api/v1/agents/:agent_id` | `CONDITIONAL` | `apps/server/src/http/server.ts:373` |
| AG-02 | `POST /api/v1/agents/:agent_id/messages` | `CONDITIONAL` | `apps/server/src/http/server.ts:376` |
| AG-03 | `POST /api/v1/agents/:agent_id/cancel` | `CONDITIONAL` | `apps/server/src/http/server.ts:394` |
| AG-04 | `POST /api/v1/agents/:agent_id/retry` | `CONDITIONAL` | `apps/server/src/http/server.ts:407` |
| MSG-01 | `GET/HEAD /api/v1/messages/:message_id` | `CONDITIONAL` | `apps/server/src/http/server.ts:418` |
| MSG-02 | `GET/HEAD /api/v1/pending-messages/:pending_message_id` | `CONDITIONAL` | `apps/server/src/http/server.ts:421` |
| AG-05 | `GET/HEAD /api/v1/agents/:agent_id/capabilities` | `CONDITIONAL` | `apps/server/src/http/server.ts:425` |
| AG-06 | `POST /api/v1/agents/:agent_id/capabilities/refresh` | `CONDITIONAL` | `apps/server/src/http/server.ts:440` |
| AG-07 | `POST /api/v1/agents/:agent_id/capabilities/load` | `CONDITIONAL` | `apps/server/src/http/server.ts:457` |
| AG-08 | `POST /api/v1/agents/:agent_id/capabilities/unload` | `CONDITIONAL` | `apps/server/src/http/server.ts:462` |
| HIST-01 | `GET/HEAD /api/v1/agents/:agent_id/runs` | `CONDITIONAL` | `apps/server/src/http/server.ts:468` |
| HIST-02 | `GET/HEAD /api/v1/runs/:run_id/steps` | `CONDITIONAL` | `apps/server/src/http/server.ts:483` |
| HIST-03 | `GET/HEAD /api/v1/agents/:agent_id/model-attempts` | `CONDITIONAL` | `apps/server/src/http/server.ts:490` |
| HIST-04 | `GET/HEAD /api/v1/steps/:step_id/model-attempts` | `CONDITIONAL` | `apps/server/src/http/server.ts:504` |
| HIST-05 | `GET/HEAD /api/v1/steps/:step_id/partitions` | `CONDITIONAL` | `apps/server/src/http/server.ts:511` |
| HIST-06 | `GET/HEAD /api/v1/steps/:step_id/calls` | `CONDITIONAL` | `apps/server/src/http/server.ts:518` |
| HIST-07 | `GET/HEAD /api/v1/model-attempts/:attempt_id` | `CONDITIONAL` | `apps/server/src/http/server.ts:525` |
| CTX-01 | `GET/HEAD /api/v1/agents/:agent_id/context` | `CONDITIONAL` | `apps/server/src/http/server.ts:532` |
| CTX-02 | `PATCH /api/v1/context/:context_item_id` | `CONDITIONAL` | `apps/server/src/http/server.ts:547` |
| CTX-03 | `GET/HEAD /api/v1/agents/:agent_id/context/override-targets` | `CONDITIONAL` | `apps/server/src/http/server.ts:553` |
| CTX-04 | `GET/HEAD /api/v1/agents/:agent_id/context-overrides` | `CONDITIONAL` | `apps/server/src/http/server.ts:571` |
| CTX-05 | `POST /api/v1/context-overrides` | `CONDITIONAL` | `apps/server/src/http/server.ts:580` |
| CTX-06 | `GET/HEAD /api/v1/context-overrides/:context_override_id` | `CONDITIONAL` | `apps/server/src/http/server.ts:602` |
| CTX-07 | `PUT /api/v1/context-overrides/:context_override_id` | `CONDITIONAL` | `apps/server/src/http/server.ts:607` |
| CTX-08 | `DELETE /api/v1/context-overrides/:context_override_id` | `CONDITIONAL` | `apps/server/src/http/server.ts:616` |
| CTX-09 | `POST /api/v1/agents/:agent_id/context/visibility` | `CONDITIONAL` | `apps/server/src/http/server.ts:622` |
| CTX-10 | `POST /api/v1/agents/:agent_id/context/reorder` | `CONDITIONAL` | `apps/server/src/http/server.ts:628` |
| CTX-11 | `POST /api/v1/agents/:agent_id/context/projection/reset` | `CONDITIONAL` | `apps/server/src/http/server.ts:634` |
| CTX-12 | `POST /api/v1/agents/:agent_id/context/preview` | `CONDITIONAL` | `apps/server/src/http/server.ts:642` |
| CTX-13 | `POST /api/v1/agents/:agent_id/context/compact` | `CONDITIONAL` | `apps/server/src/http/server.ts:648` |
| CTX-14 | `POST /api/v1/agents/:agent_id/context/fork` | `CONDITIONAL` | `apps/server/src/http/server.ts:658` |
| CALL-01 | `GET/HEAD /api/v1/calls` | `CONDITIONAL` | `apps/server/src/http/server.ts:688` |
| CALL-02 | `POST /api/v1/calls` | `CONDITIONAL` | `apps/server/src/http/server.ts:702` |
| CALL-03 | `GET/HEAD /api/v1/calls/:call_id` | `CONDITIONAL` | `apps/server/src/http/server.ts:713` |
| CALL-04 | `POST /api/v1/calls/:call_id/approve` | `CONDITIONAL` | `apps/server/src/http/server.ts:716` |
| CALL-05 | `POST /api/v1/calls/:call_id/reject` | `CONDITIONAL` | `apps/server/src/http/server.ts:716` |
| CALL-06 | `POST /api/v1/calls/:call_id/cancel` | `CONDITIONAL` | `apps/server/src/http/server.ts:716` |
| RES-01 | `GET/HEAD /api/v1/results/:result_id` | `CONDITIONAL` | `apps/server/src/http/server.ts:734` |
| RES-02 | `POST /api/v1/results/:result_id/include` | `CONDITIONAL` | `apps/server/src/http/server.ts:737` |
| ART-01 | `GET/HEAD /api/v1/artifacts/:artifact_id` | `CONDITIONAL` | `apps/server/src/http/server.ts:743` |

## 3. 全局 HTTP 协议

### 3.1 Scheme、Host、Port、Base URL 和运行入口

- Base URL 为 `${scheme}://${listen.host}:${listen.port}`，没有额外 mount prefix；业务前缀固定为 `/api/v1`。证据：`apps/lens/src/launch.ts:80`、`apps/lens/src/launch.ts:128`、`apps/lens/src/launch.ts:131`。
- 当前仓库配置文件写明 `http://127.0.0.1:4317`（`tls.enabled=false`）。这是 checkout 中的配置值，不证明已运行实例仍使用它。证据：`config/lens.jsonc:2`、`config/lens.jsonc:3`。
- `listen.host` 可为非 loopback 字符串，端口范围 `1..65535`；代码没有按 loopback/LAN 分叉路由。证据：`apps/server/src/modules/config/schema.ts:94`、`apps/server/src/modules/config/schema.ts:96`。
- TLS 开启时读取证书和私钥并把 `https` 选项传给 Fastify；文件缺失或读取失败会在监听前抛错，没有 HTTP 回退分支。证据：`apps/lens/src/launch.ts:56`、`apps/lens/src/launch.ts:77`、`apps/lens/src/launch.ts:311`。
- Server 未配置 `http2`，使用 Node/Fastify HTTP/HTTPS 默认 Server；**推断：实现面是 HTTP/1.1，HTTP/2 源码证据不足且待运行验证**。证据：`apps/server/src/http/server.ts:155`、`apps/server/src/http/server.ts:781`。
- Node 和 Bun 入口复用完全相同的 `launch()` 和 HTTP Server 业务代码。证据：`apps/lens/src/entry/node.ts:3`、`apps/lens/src/entry/bun.ts:3`。

### 3.2 Content-Type、字符集和正文限制

- 有请求体的 Route 应发送 `Content-Type: application/json`。Fastify 锁定实现注册 JSON parser；业务 Schema 均要求 JSON object。`text/plain` 虽有框架 parser，但会因 object Schema 不匹配而返回 `400 SCHEMA_INVALID`。证据：`node_modules/fastify/lib/content-type-parser.js:33`、`apps/server/src/http/server.ts:102`、`apps/server/src/http/server.ts:117`。
- 普通对象响应由 Fastify 设置 `application/json; charset=utf-8`。证据：`node_modules/fastify/lib/reply.js:43`、`node_modules/fastify/lib/reply.js:213`。
- SSE 固定 `text/event-stream; charset=utf-8`；Artifact 使用数据库中的 `media_type`，不强制字符集。证据：`apps/server/src/http/server.ts:1125`、`apps/server/src/http/server.ts:759`。
- 主 Server 全局 body limit 为 4 MiB。超过限制映射为 `413 REQUEST_TOO_LARGE`。证据：`apps/server/src/http/server.ts:156`、`apps/server/src/http/server.ts:158`、`apps/server/src/http/server.ts:859`。
- `Text` 为非空 UTF-8 字符串，字符数和 UTF-8 byte 数均最多 1,048,576；`ShortText` 为 1..256 字符且最多 1,024 UTF-8 bytes。证据：`apps/server/src/http/server.ts:46`、`apps/server/src/http/server.ts:49`、`apps/server/src/http/server.ts:65`。
- Config `content` 最多 2,097,152 字符且最多 2 MiB UTF-8；Config Runtime再次按 byte 检查 2 MiB。证据：`apps/server/src/http/server.ts:267`、`apps/server/src/http/server.ts:275`、`apps/server/src/modules/config/runtime.ts:31`、`apps/server/src/modules/config/runtime.ts:153`。

### 3.3 ID、时间、revision、digest、枚举和 null

| 类型 | Wire 约束 | 证据 |
|---|---|---|
| `Id` | `^[A-Za-z0-9._:-]+$`，1..128 字符；但 Fastify 默认动态 path segment 最大 100，故 path 实际有效上限为 100，101..128 可能在 Schema 前落入 404，待运行验证。 | `apps/server/src/http/server.ts:45`、`node_modules/fastify/lib/config-validator.js:6` |
| 新对象 ID | `${prefix}:${randomUUID()}`。 | `apps/server/src/shared/codec.ts:8` |
| `Revision` | JSON safe integer，`0..9007199254740991`。DELETE query revision 为无前导符号的十进制字符串，最多 16 位，再转为 safe integer。 | `apps/server/src/http/server.ts:51`、`apps/server/src/http/server.ts:114`、`apps/server/src/http/server.ts:1158` |
| `state_revision` / `metadata_revision` | SSE、Snapshot/Ready 中为十进制字符串；实体自身 `revision` 为 JSON number。 | `packages/contracts/src/events.ts:37`、`apps/server/src/modules/store/store.ts:4508` |
| 时间 | 生成值为 `new Date().toISOString()`；请求中的 `purge_after` 只接受可解析且以 `Z` 结尾的 RFC 3339 UTC 字符串或 `null`。 | `apps/server/src/shared/codec.ts:4`、`apps/server/src/http/server.ts:85`、`apps/server/src/http/server.ts:350` |
| Digest | 规范形式通常为 `sha256:` 加 64 个小写十六进制字符；由 canonical JSON 或原始 bytes 计算。 | `apps/server/src/shared/codec.ts:16`、`apps/server/src/shared/codec.ts:20`、`apps/server/src/http/server.ts:278` |
| Model Reference | 总 UTF-8 最多 512 bytes；Provider ID 为小写 `[a-z0-9][a-z0-9._-]{0,127}`；第一个 `/` 后模型部分非空且不能含 ASCII space/control/DEL。 | `apps/server/src/http/server.ts:47`、`packages/contracts/src/adapter.ts:184` |
| 可空性 | 只有 Schema 明确使用 `Type.Null()` 或映射器返回 `null` 的字段可空；可选字段省略时不是 `null`。 | `apps/server/src/http/server.ts:102`、`apps/server/src/http/server.ts:121` |

### 3.4 未知字段、重复字段和非法格式

- 所有 Route 的顶层 Params、Query、Body object 均设置 `additionalProperties:false`；未知顶层字段返回 `400 SCHEMA_INVALID`。AJV 不移除字段、不做类型转换并收集全部错误。证据：`apps/server/src/http/server.ts:52`、`apps/server/src/http/server.ts:102`、`apps/server/src/http/server.ts:160`。
- Body 顶层出现 `source`、`role`、`authority` 或 `client_id` 时，在 Schema 前返回 `400 RESERVED_FIELD_FORBIDDEN`。嵌套 `arguments` 不受该顶层检查，但仍受 Capability 自身 input Schema。证据：`apps/server/src/http/server.ts:206`、`apps/server/src/http/server.ts:208`、`apps/server/src/modules/capability/registry.ts:83`。
- 重复 query 通常被 parser 表示为非字符串值，因禁用 coercion 而 Schema 失败；**具体 parser 表示是待运行验证**。只有 `Last-Event-ID` 使用 raw header 显式检测重复。证据：`apps/server/src/http/server.ts:161`、`apps/server/src/http/server.ts:203`、`apps/server/src/http/server.ts:1109`。
- JSON 重复 key 没有应用层检测；最终 parser 语义为**源码证据不足/待运行验证**，前端不得发送重复 key。
- 未知 Content-Type 的框架错误没有专门映射，可能落入通用 `500 INTERNAL_ERROR`；这是静态实现风险，不应把 415 当作已定义合同。证据：`apps/server/src/http/server.ts:845`、`apps/server/src/http/server.ts:859`、`apps/server/src/http/server.ts:866`。

### 3.5 CORS、CSRF、Cookie、Host 和浏览器限制

- 依赖清单没有 CORS 插件，Server 也没有注册 `Access-Control-Allow-*` 响应头或 OPTIONS Route。证据：`package.json:19`、`apps/server/src/http/server.ts:155`、`apps/server/src/http/server.ts:771`。
- 所有 `/api/v1/*` 请求在 Route 匹配前要求自定义客户端身份头；跨源浏览器预检 OPTIONS 通常不会携带实际身份头，因此会先得到 `401 CLIENT_ID_REQUIRED`，且没有 CORS allow headers。**结论：浏览器前端只有在同源、反向代理同源或外层另行提供 CORS 时才可直接调用；真实浏览器行为待运行验证。**证据：`apps/server/src/http/server.ts:168`、`apps/server/src/http/server.ts:182`、`apps/server/src/modules/access/client-identity.ts:58`。
- 没有 Cookie、Bearer Token、API Key、Session、CSRF token、Origin、Referer 或 Host 校验。设备 pair 白名单是唯一 HTTP admission；这不是用户身份认证或权限分级。证据：`apps/server/src/http/server.ts:182`、`packages/contracts/src/ports.ts:21`、`packages/contracts/src/domain.ts:50`。
- 未匹配路径返回 `404 ROUTE_NOT_FOUND`；已知 pathname 的其他方法尝试返回 `405 METHOD_NOT_ALLOWED` 和 `Allow`。动态参数路径能否被 `app.hasRoute()` 的 literal pathname 正确识别为 405 是**待运行验证**。证据：`apps/server/src/http/server.ts:870`。

### 3.6 Request ID、Envelope 和通用 Header

```ts
interface SuccessEnvelope<T> {
  data: T;
  correlation_id: string;
}

interface ErrorEnvelope {
  error: {
    code: ErrorCode;
    message: string;
    retryable: boolean;
    details: Record<string, unknown>;
  };
  correlation_id: string;
}
```

普通 JSON Route 使用上述 Envelope。`correlation_id` 来自 Fastify `request.id`；Server没有配置可信入站 request-id header，也没有显式响应 `X-Request-ID`。Artifact 和已建立的 SSE 不使用 Envelope。证据：`apps/server/src/http/server.ts:166`、`apps/server/src/http/server.ts:928`、`apps/server/src/http/server.ts:1082`、`node_modules/fastify/lib/config-validator.js:6`。

通用请求头：

| 客户端类型 | 必填 Header | 约束 |
|---|---|---|
| Native | `X-Lens-Client-Kind: native`、`X-Lens-Client-Mac`、`X-Lens-Hardware-Id` | MAC 规范化为小写冒号格式；Hardware ID 去首尾 OWS 后为 1..1024 UTF-8 bytes且无 ASCII control。 |
| Browser | `X-Lens-Client-Kind: browser`、`X-Lens-Browser-Fingerprint` | 指纹去首尾 OWS 后为 1..1024 UTF-8 bytes且无 ASCII control。 |

证据：`apps/server/src/modules/access/client-identity.ts:34`、`apps/server/src/modules/access/client-identity.ts:42`、`apps/server/src/modules/access/client-identity.ts:58`。

### 3.7 分页、排序和过滤

```ts
interface Page<T> {
  items: T[];
  next_cursor: string | null;
  collection_revision: string;
}
```

- `limit` 是 query string，1 到 `min(500, snapshot.pageSizeMax)`；省略时使用夹在该范围内的 `snapshot.pageSizeDefault`。当前配置为 default 100、max 500。`limit` 最多 3 位，允许前导零但运行时按 number 解释。证据：`apps/server/src/http/server.ts:56`、`apps/server/src/http/server.ts:950`、`config/lens.jsonc:57`。
- `cursor` 最长 4096，必须为 Base64URL 形式。其 payload 包含 version、route、filter digest、collection revision、last key 和 checksum；前端必须把它当不透明值。证据：`apps/server/src/http/server.ts:58`、`apps/server/src/http/server.ts:932`、`apps/server/src/http/server.ts:1036`。
- Cursor route/filter/checksum/key 不匹配返回 `400 PAGE_CURSOR_INVALID`；collection revision 变化返回 `409 PAGE_REVISION_CONFLICT`。证据：`apps/server/src/http/server.ts:961`、`apps/server/src/http/server.ts:966`、`apps/server/src/modules/store/store.ts:6222`。
- 所有排序均为稳定 keyset 排序，具体 key 在各 Route 表中列出；没有 offset pagination。没有通用 `sort` 参数。

### 3.8 缓存、条件请求、超时、取消、压缩和重试

- 普通 JSON Route 未设置 `Cache-Control`、`ETag`、`Last-Modified` 或条件请求处理。Artifact 是唯一带 `ETag` 的资源，SSE 是唯一带 `Cache-Control: no-cache` 的 Route。证据：`apps/server/src/http/server.ts:757`、`apps/server/src/http/server.ts:1125`。
- Artifact 不处理 `If-None-Match`/`If-Match`，因此没有代码定义的 `304`/`412`。Config PUT、revision mutation 和分页 cursor分别提供应用级 CAS。
- Fastify app 未配置 request/handler timeout；锁定默认值均为 0。普通 Handler 不监听 HTTP disconnect；SSE 在 socket close 时 abort 等待。证据：`apps/server/src/http/server.ts:155`、`node_modules/fastify/lib/config-validator.js:6`、`apps/server/src/http/server.ts:1131`。
- 未注册压缩插件，没有显式 `Content-Encoding`。传输层代理是否压缩为源码证据不足。
- 只有 AG-02 和 CALL-02 定义 `Idempotency-Key`；其他 mutation 依靠 revision CAS、Config digest CAS或没有重复提交保护。证据：`apps/server/src/http/server.ts:195`、`apps/server/src/http/server.ts:1097`。

## 4. 认证与授权流程

```mermaid
flowchart TD
    A["前端请求"] --> B{"路径是否以 /api/v1/ 开头"}
    B -- "否" --> H["Health 或 NotFound Handler"]
    B -- "是" --> C["identifyClient 解析身份 Header"]
    C --> D["计算 sha256 client_id"]
    D --> E["PairStore.authorize 重新读取 pair 文件摘要"]
    E --> F{"记录存在且 isVerified=true"}
    F -- "否" --> G["必要时追加 isVerified=false 记录，然后 403 CLIENT_UNVERIFIED"]
    F -- "是" --> I["创建 TrustedIngress"]
    I --> J["preValidation 与 Route Handler"]
```

图中每条边对应 `apps/server/src/http/server.ts:168`、`apps/server/src/http/server.ts:182`、`apps/server/src/modules/access/client-identity.ts:54`、`apps/server/src/modules/access/pair-store.ts:76`、`apps/server/src/modules/access/pair-store.ts:82`、`apps/server/src/http/server.ts:185`。

身份与授权结论：

- 未知客户端会先以 `isVerified:false` 原子写入 `config/pair.json`，随后收到 `403 CLIENT_UNVERIFIED`，`retryable:true`。pair 文件最多 1 MiB、4096 条。证据：`apps/server/src/modules/access/pair-store.ts:25`、`apps/server/src/modules/access/pair-store.ts:84`、`apps/server/src/modules/access/pair-store.ts:131`。
- 已验证客户端拥有所有 `/api/v1` Route，包括 Config 写入、Task purge 和 Direct Call；没有角色/Route 权限差异。前端必须把服务地址视为本地高权限控制面，而不是多用户 API。
- Pair 记录被撤销时，启动装配会关闭该 `client_id` 的现有 SSE subscription。证据：`apps/lens/src/launch.ts:98`、`apps/lens/src/launch.ts:104`、`apps/server/src/modules/events/event-bus.ts:133`。
- Health Route 不创建 `TrustedIngress`，也不要求身份 Header。证据：`apps/server/src/http/server.ts:171`、`apps/server/src/http/server.ts:182`。

## 5. 通用请求、响应和领域类型

以下 TypeScript 类型由实际 response mapper 汇总；`unknown` 表示实现原样输出嵌套 JSON，当前代码没有更窄的 HTTP response Schema。

```ts
type Id = string;
type Digest = `sha256:${string}`;
type Rfc3339Utc = string;
type Revision = number;

type RunStatus =
  | 'READY' | 'RUNNING' | 'WAITING'
  | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'INTERRUPTED';
type StepStatus =
  | 'MODEL_STREAMING' | 'WAITING_CALLS'
  | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'INTERRUPTED';
type AttemptStatus =
  | 'PREPARED' | 'STREAMING' | 'COMPLETED'
  | 'FAILED' | 'CANCELLED' | 'INTERRUPTED';
type CallState =
  | 'WAITING_REVIEW' | 'WAITING_USER' | 'QUEUED'
  | 'EXECUTING' | 'COMPLETED' | 'YIELDED';

interface TaskSummary {
  task_id: Id; title: string; archived_at: Rfc3339Utc | null;
  purge_after: Rfc3339Utc | null; created_at: Rfc3339Utc;
  updated_at: Rfc3339Utc; revision: Revision;
}
interface AgentSummary {
  agent_id: Id; task_id: Id; parent_agent_id: Id | null;
  is_subagent: boolean; subagent_list: Id[]; name: string;
  model_reference: string; model_reasoning_effort: string;
  policy_preset: string; revision: Revision;
}
interface SessionSummary {
  session_id: Id; agent_id: Id; context_revision: Revision;
  context_high_water: number; pending_seq_high_water: number;
}
interface RunSummary {
  run_id: Id; session_id: Id; retry_of_run_id: Id | null;
  initial_step_pending: boolean; tool_continuation_pending: boolean;
  status: RunStatus; created_at: Rfc3339Utc; started_at: Rfc3339Utc | null;
  ended_at: Rfc3339Utc | null; error_code: string | null; revision: Revision;
}
interface StepSummary {
  step_id: Id; run_id: Id; step_ordinal: number; status: StepStatus;
  stream_closed: boolean; reactive_compaction_attempted: boolean;
  assistant_message_id: Id | null; created_at: Rfc3339Utc;
  ended_at: Rfc3339Utc | null; error_code: string | null; revision: Revision;
}
interface StepHistorySummary extends StepSummary {
  input_message_ids: Id[]; goal_message_ids: Id[];
  context_revision_at_start: Revision; context_high_water: number;
}
interface AttemptSummary {
  attempt_id: Id; attempt_kind: 'agent' | 'compaction'; session_id: Id;
  step_id: Id | null; operation_id: Id | null; operation_purpose: string | null;
  operation_run_id: Id | null; operation_step_id: Id | null;
  attempt_ordinal: number; status: AttemptStatus;
  reason: 'initial' | 'provider_retry' | 'fallback' | 'reactive_compaction';
  model_reference: string; model_reasoning_effort: string;
  content_started_at: Rfc3339Utc | null;
  provider_input_tokens: number | null; provider_output_tokens: number | null;
  provider_context_window_tokens: number | null; error_code: string | null;
  revision: Revision;
}
interface PartitionSummary {
  partition_id: Id; step_id: Id; attempt_id: Id; partition_ordinal: number;
  kind: 'parallel' | 'serial'; is_closed: boolean;
  started_at: Rfc3339Utc | null; completed_at: Rfc3339Utc | null;
}
interface CallSummary {
  call_id: Id; source: 'user' | 'llm'; step_id: Id | null;
  attempt_id: Id | null; partition_id: Id | null;
  partition_ordinal: number | null; partition_kind: 'parallel' | 'serial' | null;
  call_ordinal: number | null; requested_capability: string;
  capability_id: string | null; policy_value: string | null;
  effect_scope: 'read_only' | 'workspace_write' | 'external' | 'full' | null;
  state: CallState; auto_review_passed: boolean | null;
  outcome: 'success' | 'failed' | 'cancelled' | 'interrupted' | null;
  outcome_unknown: boolean; error_code: string | null; revision: Revision;
}
interface ContextItemSummary {
  context_item_id: Id; session_id: Id; ordinal: number;
  kind: 'message' | 'result' | 'artifact' | 'compaction'; source_id: Id;
  turn_group_id: Id; visible: boolean; created_at: Rfc3339Utc; revision: Revision;
}
interface PendingMessageSummary {
  pending_message_id: Id; session_id: Id; message_id: Id;
  pending_seq: number; created_at: Rfc3339Utc;
}
interface MessageDocument {
  message_id: Id; agent_id: Id; role: 'system' | 'user' | 'assistant' | 'tool';
  origin: 'system' | 'user' | 'llm' | 'agent'; origin_agent_id: Id | null;
  body_text: string; structured: unknown | null;
  created_at: Rfc3339Utc; updated_at: Rfc3339Utc; revision: Revision;
}
interface ContextOverrideDocument {
  context_override_id: Id; session_id: Id; turn_group_id: Id;
  target_kind: 'turn_group' | 'context_item' | 'message_part' | 'call';
  target_key: Id; mode: 'replace' | 'append_note'; body_text: string;
  source_digest: Digest; created_at: Rfc3339Utc;
  updated_at: Rfc3339Utc; revision: Revision;
}
interface ResultDocument {
  result_id: Id; call_id: Id;
  outcome: 'success' | 'failed' | 'cancelled' | 'interrupted' | null;
  text: string | null; structured: unknown | null; artifact_ids: Id[];
  truncated: boolean; created_at: Rfc3339Utc;
}
```

类型证据：`packages/contracts/src/domain.ts:1`、`apps/server/src/modules/store/store.ts:5933`、`apps/server/src/modules/store/store.ts:5945`、`apps/server/src/modules/store/store.ts:5961`、`apps/server/src/modules/store/store.ts:5971`、`apps/server/src/modules/store/store.ts:5987`、`apps/server/src/modules/store/store.ts:6003`、`apps/server/src/modules/store/store.ts:6025`、`apps/server/src/modules/store/store.ts:6049`、`apps/server/src/modules/store/store.ts:6062`、`apps/server/src/modules/store/store.ts:6087`、`apps/server/src/modules/store/store.ts:6104`、`apps/server/src/modules/store/store.ts:6114`、`apps/server/src/modules/store/store.ts:6129`、`apps/server/src/modules/store/store.ts:2605`。

补充响应类型：

```ts
interface CapabilityCatalogEntry {
  capability_id: Id;
  kind: 'command' | 'function' | 'tool' | 'mcp' | 'skill' | 'lsp';
  name: string; short_description: string; search_hints: string[];
  load_mode: 'eager' | 'deferred';
  model_surfaces: ('callable_schema' | 'prompt_instruction')[];
  definition_version: string; definition_digest: Digest;
}
interface CapabilityState {
  agent_id: Id; agent_revision: Revision; assignment_digest: Digest;
  catalog_digest: Digest; assigned_count: number; loaded_count: number;
}
interface ContextRevision {
  session_id: Id; context_revision: Revision; context_high_water: number;
}
interface CallDetail {
  summary: CallSummary; provider_call_id: string | null;
  arguments: Record<string, unknown> | null;
  concurrency: { safe: boolean; claims: { key: string; access: 'read' | 'write' | 'exclusive' }[]; reason: string };
  result_id: Id | null; agent_id: Id | null;
}
```

证据：`packages/contracts/src/capability.ts:30`、`apps/server/src/modules/store/store.ts:5555`、`apps/server/src/modules/store/store.ts:5671`、`apps/server/src/modules/store/store.ts:2558`。

## 6. 通用错误模型和状态码

所有普通 Handler 的意外异常最终映射为 `500 INTERNAL_ERROR`，safe message 固定，不暴露原始 cause。LensError 保留其显式 status、code、retryable 和 details；Schema 错误只返回 `issue_count`。证据：`apps/server/src/http/server.ts:845`。

| HTTP | Code | 主要触发条件 | Retry |
|---:|---|---|---|
| 400 | `CLIENT_ID_INVALID` | 身份 Header 非法。 | false |
| 400 | `SCHEMA_INVALID` | Params/Query/Header/Body、limit、cursor或 revision格式非法。 | false |
| 400 | `RESERVED_FIELD_FORBIDDEN` | Body 顶层包含保留字段。 | false |
| 400 | `IDEMPOTENCY_KEY_INVALID` | Key 重复或不符合 `[A-Za-z0-9._:-]{1,128}`。 | false |
| 401 | `CLIENT_ID_REQUIRED` | `/api/v1` 缺少身份 Header。 | false |
| 403 | `CLIENT_UNVERIFIED` | pair 中未验证；代码显式设置 retryable。 | true |
| 404 | `*_NOT_FOUND` | Task、Agent、Run、Step、Attempt、Message、PendingMessage、ContextItem、Override、Call、Result、Artifact 不存在。 | false |
| 404 | `ROUTE_NOT_FOUND` | 没有 Route。 | false |
| 405 | `METHOD_NOT_ALLOWED` | pathname 有其他已注册方法；返回 `Allow`。 | false |
| 409 | `REVISION_CONFLICT` | object/context revision CAS 失败。 | false |
| 409 | `PAGE_REVISION_CONFLICT` | 分页集合已变化。 | false |
| 409 | 各状态冲突 code | Task/Run/Call/Context/Override/Fork 状态不允许操作。 | false |
| 409 | `MESSAGE_REQUEST_KEY_CONFLICT` / `DIRECT_REQUEST_KEY_CONFLICT` | 相同 client+key 绑定到不同 wire 内容。 | false |
| 413 | `REQUEST_TOO_LARGE` | 超过 4 MiB body limit。 | false |
| 413 | `SNAPSHOT_TOO_LARGE` | Runtime entity 数超过配置上限。 | false |
| 416 | `RANGE_NOT_SATISFIABLE` | 多 Range、格式错误、空文件 Range 或越界。 | false |
| 422 | `CONFIG_INVALID` / `CAPABILITY_*` / `CALL_ARGUMENTS_INVALID` / `CONTEXT_*` | 语义无效。 | false |
| 428 | `MESSAGE_REQUEST_KEY_REQUIRED` / `DIRECT_REQUEST_KEY_REQUIRED` | 缺少 `Idempotency-Key`，且在 Body Schema 前返回。 | false |
| 500 | `CONTEXT_BUILD_FAILED` / `INTERNAL_ERROR` | Preview 内部构建或未映射异常。 | false |
| 502 | `COMPACTION_FAILED` | 同步 Manual Compaction 失败。 | false |
| 503 | Startup/pair/store/adapter codes | Server health-only、pair 容量/格式、Store shutdown或启动组件失败。 | 仅显式设置者为 true |

错误全集定义于 `packages/contracts/src/errors.ts:1`；未在生产实现中抛出的声明 code 不能据此视为某条 Route 的可达错误。

### 6.1 错误产生位置索引

接口表中的错误引用本索引。每个引用行均直接包含对应 `lensError` code 或 ErrorEnvelope 映射；同族中未列出的声明 code 不视为HTTP可达。

| 错误 code 或错误族 | 实际产生/映射位置 |
|---|---|
| `CLIENT_ID_REQUIRED` | `apps/server/src/modules/access/client-identity.ts:61`、`apps/server/src/modules/access/client-identity.ts:67`、`apps/server/src/modules/access/client-identity.ts:77` |
| `CLIENT_ID_INVALID` | `apps/server/src/modules/access/client-identity.ts:25`、`apps/server/src/modules/access/client-identity.ts:37`、`apps/server/src/modules/access/client-identity.ts:45`、`apps/server/src/modules/access/client-identity.ts:83` |
| `CLIENT_UNVERIFIED` | `apps/server/src/modules/access/pair-store.ts:85` |
| `PAIR_FILE_INVALID` / `PAIR_FILE_CAPACITY` | `apps/server/src/modules/access/pair-store.ts:68`、`apps/server/src/modules/access/pair-store.ts:122`、`apps/server/src/modules/access/pair-store.ts:132`、`apps/server/src/modules/access/pair-store.ts:194` |
| `SCHEMA_INVALID` | `apps/server/src/http/server.ts:204`、`apps/server/src/http/server.ts:833`、`apps/server/src/http/server.ts:854`、`apps/server/src/http/server.ts:956`、`apps/server/src/http/server.ts:1057`、`apps/server/src/http/server.ts:1161` |
| `RESERVED_FIELD_FORBIDDEN` | `apps/server/src/http/server.ts:210` |
| `MESSAGE_REQUEST_KEY_REQUIRED` / `DIRECT_REQUEST_KEY_REQUIRED` | `apps/server/src/http/server.ts:199`、`apps/server/src/http/server.ts:201`、`apps/server/src/http/server.ts:1102` |
| `IDEMPOTENCY_KEY_INVALID` | `apps/server/src/http/server.ts:1104` |
| `REQUEST_TOO_LARGE` / `INTERNAL_ERROR` | `apps/server/src/http/server.ts:862`、`apps/server/src/http/server.ts:866` |
| `ROUTE_NOT_FOUND` / `METHOD_NOT_ALLOWED` | `apps/server/src/http/server.ts:878`、`apps/server/src/http/server.ts:884` |
| `PAGE_CURSOR_INVALID` / `PAGE_REVISION_CONFLICT` | `apps/server/src/http/server.ts:964`、`apps/server/src/http/server.ts:967`、`apps/server/src/modules/store/store.ts:6225`、`apps/server/src/modules/store/store.ts:6236` |
| `SNAPSHOT_TOO_LARGE` | `apps/server/src/modules/store/store.ts:4499` |
| `CONFIG_CONFLICT` / `CONFIG_INVALID` | `apps/server/src/modules/config/runtime.ts:194`、`apps/server/src/modules/config/runtime.ts:198` |
| `POLICY_PRESET_MISSING` | `apps/server/src/http/server.ts:334` |
| `TASK_NOT_FOUND` / `TASK_ARCHIVED` | `apps/server/src/modules/store/store.ts:5577`、`apps/server/src/modules/store/store.ts:5725` |
| `TASK_NOT_ARCHIVABLE` / `PURGE_REFERENCE_CONFLICT` | `apps/server/src/modules/store/store.ts:1817`、`apps/server/src/modules/store/store.ts:1944`、`apps/server/src/modules/store/store.ts:1990` |
| `AGENT_NOT_FOUND` / `AGENT_PARENT_INVALID` / `AGENT_BUSY` | `apps/server/src/modules/store/store.ts:5583`、`apps/server/src/modules/store/store.ts:196`、`apps/server/src/modules/store/store.ts:4071` |
| `RUN_NOT_FOUND` / `RUN_TERMINAL` / `RUN_NOT_RETRYABLE` | `apps/server/src/modules/store/store.ts:2228`、`apps/server/src/modules/store/store.ts:2230`、`apps/server/src/modules/store/store.ts:1892` |
| `STEP_NOT_FOUND` / `MODEL_ATTEMPT_NOT_FOUND` | `apps/server/src/modules/store/store.ts:5607`、`apps/server/src/modules/store/store.ts:5613` |
| `MESSAGE_NOT_FOUND` / `PENDING_MESSAGE_NOT_FOUND` | `apps/server/src/modules/store/store.ts:4267`、`apps/server/src/modules/store/store.ts:4293` |
| `MESSAGE_REQUEST_KEY_CONFLICT` / `DIRECT_REQUEST_KEY_CONFLICT` | `apps/server/src/modules/store/store.ts:265`、`apps/server/src/modules/store/store.ts:2356` |
| `CAPABILITY_UNAVAILABLE` / `CALL_ARGUMENTS_INVALID` / `CAPABILITY_NOT_ASSIGNED` | `apps/server/src/modules/capability/registry.ts:78`、`apps/server/src/modules/capability/registry.ts:86`、`apps/server/src/modules/capability/registry.ts:89`、`apps/server/src/modules/store/store.ts:4114` |
| eager unload的 `CALL_STATE_CONFLICT` | `apps/server/src/modules/store/store.ts:4125` |
| `CONTEXT_ITEM_NOT_FOUND` / `CONTEXT_GROUP_INVALID` / `CONTEXT_LOCKED` | `apps/server/src/modules/store/store.ts:2682`、`apps/server/src/modules/store/store.ts:2689`、`apps/server/src/modules/store/store.ts:5642` |
| `CONTEXT_ORDER_INVALID` / `REVISION_CONFLICT` | `apps/server/src/modules/store/store.ts:3921`、`apps/server/src/modules/store/store.ts:5730` |
| `CONTEXT_OVERRIDE_NOT_FOUND` / `CONTEXT_OVERRIDE_CONFLICT` / `CONTEXT_OVERRIDE_OVERLAP` | `apps/server/src/modules/store/store.ts:2759`、`apps/server/src/modules/store/store.ts:2785`、`apps/server/src/modules/store/store.ts:2788` |
| `FORK_SOURCE_CHANGED` | `apps/server/src/modules/store/store.ts:349` |
| `CONTEXT_BUILD_FAILED` / `COMPACTION_FAILED` | `apps/server/src/modules/agent/runtime.ts:266`、`apps/server/src/modules/agent/runtime.ts:362` |
| `MODEL_ATTEMPT_CONFLICT` | `apps/server/src/modules/store/store.ts:3703` |
| `CALL_NOT_FOUND` / Call decision的 `CALL_STATE_CONFLICT` | `apps/server/src/modules/store/store.ts:2569`、`apps/server/src/modules/store/store.ts:2524`、`apps/server/src/modules/store/store.ts:2535` |
| `RESULT_NOT_FOUND` / `ARTIFACT_NOT_FOUND` / `RANGE_NOT_SATISFIABLE` | `apps/server/src/modules/store/store.ts:2607`、`apps/server/src/modules/store/store.ts:5625`、`apps/server/src/http/server.ts:750`、`apps/server/src/http/server.ts:755` |
| `STORE_UNAVAILABLE` | `apps/server/src/modules/execution/direct-call-runtime.ts:98` |
| Startup blocker codes | `apps/lens/src/launch.ts:185`、`apps/lens/src/launch.ts:192`、`apps/lens/src/launch.ts:195`、`apps/lens/src/launch.ts:264`、`apps/lens/src/launch.ts:266`、`apps/lens/src/launch.ts:269` |

## 7. 普通 HTTP 请求处理和事务

```mermaid
flowchart TD
    A["HTTP request"] --> B["onRequest: readiness 与 Access"]
    B --> C["preValidation: Idempotency、Last-Event-ID、保留字段"]
    C --> D["TypeBox/AJV Params Query Headers Body 校验"]
    D --> E["Inline Route Handler"]
    E --> F{"是否 Store mutation"}
    F -- "否" --> G["读取或 Runtime 本地计算"]
    F -- "是" --> H["Store write mutex"]
    H --> I["单个 SQLite transaction 更新对象、collection revision、state revision"]
    I --> J["commit"]
    J --> K["发布 entity.changed"]
    G --> L["SuccessEnvelope 或特殊流"]
    K --> L
    B --> M["ErrorEnvelope"]
    C --> M
    D --> M
    E --> M
```

证据映射：Hook 为 `apps/server/src/http/server.ts:168`、`apps/server/src/http/server.ts:195`；Route Handler 从 `apps/server/src/http/server.ts:216` 开始；Store事务、revision和 commit 后事件为 `apps/server/src/modules/store/store.ts:5767`。

通用事务规则：绝大多数 Store mutation 原子更新 SQLite 状态，失败全部回滚；commit 后 EventBus 失败不能改变已提交结果。例外边界：TASK-08 在数据库 purge commit 后删除 Artifact 文件；CFG-03 先 rename 配置文件再更新 metadata；CTX-13 在外部 Provider 调用前后使用多个 Store transaction；异步 AG-02/CALL-02 先持久化再 kick。证据：`apps/server/src/http/server.ts:362`、`apps/server/src/http/server.ts:366`、`apps/server/src/modules/config/runtime.ts:202`、`apps/server/src/http/server.ts:281`、`apps/server/src/modules/agent/runtime.ts:323`、`apps/server/src/modules/agent/runtime.ts:353`。

## 8. 接口详情

本节每条 Route 都继承第 3、4、5、6 节的 Header、身份、Envelope、Schema、未知字段和全局错误。`Errors` 只列该 Handler/Store 的额外显式错误；所有普通 JSON Route 还可能得到通用 `400/401/403/413/500/503`。所有 JSON body 顶层字段均必填，除非标记 `?`；未标记 nullable 的字段不接受 `null`。

### 8.1 Health、Runtime、Config、Capability Catalog

| ID | 请求契约 | 成功响应 | 额外错误、状态变化、并发与证据 |
|---|---|---|---|
| H-01 | `GET/HEAD /health/live`；无 Query/Body/Auth。 | `200 SuccessEnvelope<{status:'live'; instance_epoch:Id}>`；HEAD 无正文。 | 只读。即使组件未 ready 也返回 live。注册/Handler：`apps/server/src/http/server.ts:216`。 |
| H-02 | `GET/HEAD /health/ready`；无 Query/Body/Auth。 | full mode 时 `200 SuccessEnvelope<{status:'ready'; state_revision:string; metadata_revision:string; config_digest:Digest; pair_digest:Digest; runtime_contract_digest:Digest; pending_restart:string[]; access_contract:{provider:'core';mode:'device_allowlist';compatibility_deviations:string[]}}>`。 | health-only 时 `503`，可为 `STARTUP_PENDING`、`PAIR_FILE_INVALID`、`MIGRATION_FAILED`、`STORE_UNAVAILABLE`、`RECOVERY_INCOMPLETE`、`ADAPTER_INCOMPATIBLE`、`CONFIG_INVALID` 或 `INTERNAL_ERROR`。Handler：`apps/server/src/http/server.ts:221`；blocker来源：`apps/lens/src/launch.ts:181`、`apps/lens/src/launch.ts:260`。 |
| RT-01 | `GET/HEAD /api/v1/snapshot`；无 Query/Body。 | `200 SuccessEnvelope<RuntimeSnapshot>`；字段为 `instance_epoch`、Snapshot各数组、`state_revision`、`metadata_revision`、三个 digest、`generated_at`、`access_contract`。详细数组使用第5节 summary类型。 | `413 SNAPSHOT_TOO_LARGE`，details 含各 entity count、max和 archive advice。读取在 SQLite transaction + metadata mutex内，无截断。Handler：`apps/server/src/http/server.ts:243`；shape：`apps/server/src/modules/store/store.ts:4440`。 |
| RT-02 | `GET/HEAD /api/v1/events`；Query 必须为空；可选 `Last-Event-ID` 为 1..512 printable ASCII，最多一次。 | GET 建连成功为 `200 text/event-stream`，不使用 Envelope。HEAD 的派生 Handler 会进入相同 hijack/循环，行为风险见第9节。 | 建连前 Access/Schema错误使用 ErrorEnvelope。`Last-Event-ID` 只校验，不参与 replay。Handler：`apps/server/src/http/server.ts:259`、`apps/server/src/http/server.ts:203`、`apps/server/src/http/server.ts:1117`。 |
| CFG-01 | `GET/HEAD /api/v1/config`；无 Query/Body。 | `200 SuccessEnvelope<ConfigDocument>`，字段：`content:string\|null`、`content_omitted:boolean`、`file_size_bytes:string`、`file_digest`、`active_config_digest`、`file_valid`、`validation_errors:SchemaIssue[]`、`applied_hot:string[]`、`pending_restart:string[]`。 | 只读；大于2 MiB的磁盘候选只返回摘要并置 `content=null`。Handler：`apps/server/src/http/server.ts:266`；shape：`apps/server/src/modules/config/runtime.ts:17`、`apps/server/src/modules/config/runtime.ts:99`。 |
| CFG-02 | `POST /api/v1/config/validate`；Body `{content:string}`，允许空字符串，最多2 MiB。 | 始终 `200 SuccessEnvelope<{valid:boolean; normalized_digest:Digest\|null; errors:SchemaIssue[]}>`；invalid不是HTTP错误。 | 纯内存 JSONC parse、TypeBox和语义校验，无写入。Handler：`apps/server/src/http/server.ts:267`；校验：`apps/server/src/modules/config/runtime.ts:147`。 |
| CFG-03 | `PUT /api/v1/config`；Body `{content:string; expected_file_digest:Digest}`。 | `200 SuccessEnvelope<ConfigDocument>`。 | `409 CONFIG_CONFLICT`、`422 CONFIG_INVALID`。先写临时文件并 rename，再应用 hot字段；`listen/tls/database/artifacts` 只进入 `pending_restart`。metadata 更新在 replace之后，极端失败可能已写文件但返回500。Handler：`apps/server/src/http/server.ts:275`；CAS/rename：`apps/server/src/modules/config/runtime.ts:192`；restart字段：`apps/server/src/modules/config/runtime.ts:31`。 |
| CAP-01 | `GET/HEAD /api/v1/capabilities`；Query `limit?`、`cursor?`、`kind?='skill'\|'lsp'\|'tool'\|'function'\|'mcp'\|'command'`、`query?:string(1..256)`。 | `200 SuccessEnvelope<Page<CapabilityCatalogEntry>>`；排序为 rank、kind、capability_id、definition_version；cursor key为 `[kind,capability_id,definition_version]`。 | whitespace-only query通过HTTP Schema后可能 `422 CALL_ARGUMENTS_INVALID`。collection revision为 Registry digest。Handler：`apps/server/src/http/server.ts:285`；catalog/search：`apps/server/src/modules/capability/registry.ts:134`、`apps/server/src/modules/capability/registry.ts:184`。 |

### 8.2 Task

| ID | 请求契约 | 成功响应 | 额外错误、状态变化、并发与证据 |
|---|---|---|---|
| TASK-01 | `GET/HEAD /api/v1/tasks`；Query `limit?`、`cursor?`、`archive?='active'\|'archived'\|'all'`，默认 `active`。 | `200 SuccessEnvelope<Page<TaskSummary>>`；排序/游标 key `[created_at,task_id]`。 | 分页错误见第3.7节。只读 SQLite transaction。Handler：`apps/server/src/http/server.ts:299`；查询：`apps/server/src/modules/store/store.ts:4185`。 |
| TASK-02 | `POST /api/v1/tasks`；Body `{title:string}`，1..256字符、最多1024 UTF-8 bytes。 | `201 SuccessEnvelope<TaskSummary>`。 | 单事务创建 Task、递增 `tasks` collection和 state revision。没有 Idempotency-Key，重复提交可创建多个 Task。Handler：`apps/server/src/http/server.ts:309`；写入：`apps/server/src/modules/store/store.ts:159`。 |
| TASK-03 | `GET/HEAD /api/v1/tasks/:task_id`。 | `200 SuccessEnvelope<{task:TaskSummary; root_agent_count:number; total_agent_count:number; active_run_count:number}>`。 | `404 TASK_NOT_FOUND`。只读，count与详情不是显式同一 transaction，可能与并发写形成非原子组合。Handler：`apps/server/src/http/server.ts:313`；shape：`apps/server/src/modules/store/store.ts:4209`。 |
| TASK-04 | `GET/HEAD /api/v1/tasks/:task_id/agents`；Query `limit?`、`cursor?`、`parent_agent_id?:Id`。 | `200 SuccessEnvelope<Page<AgentSummary>>`；排序/游标 key `[created_seq,agent_id]`。 | `404 TASK_NOT_FOUND`；提供 parent时只返回直接匹配项，没有 parent存在性单独校验。Handler：`apps/server/src/http/server.ts:316`；查询：`apps/server/src/modules/store/store.ts:4229`。 |
| TASK-05 | `POST /api/v1/tasks/:task_id/agents`；Body `{name:ShortText; model_reference?:ModelRef; model_reasoning_effort?:Identifier; policy_preset?:ShortText; initial_prompt?:Text}`。 | `201 SuccessEnvelope<AgentSummary>`。省略 model/effort/policy时取当前 `roles.agent`。 | `404 TASK_NOT_FOUND`、`409 TASK_ARCHIVED`、`409 POLICY_PRESET_MISSING`、`400 SCHEMA_INVALID`（模型/effort组合不合法）。单事务创建 Agent、Session、Assignment及可选 system Context。无幂等键。Handler：`apps/server/src/http/server.ts:327`；写入：`apps/server/src/modules/store/store.ts:175`。 |
| TASK-06 | `POST /api/v1/tasks/:task_id/archive`；Body `{expected_revision:Revision; purge_after?:Rfc3339Utc\|null}`。 | `200 SuccessEnvelope<TaskSummary>`。 | `404 TASK_NOT_FOUND`、`409 REVISION_CONFLICT`、`409 TASK_NOT_ARCHIVABLE`。只有所有 Run/Step/Attempt/Call 均终态时在单事务归档。Handler：`apps/server/src/http/server.ts:350`；检查/写入：`apps/server/src/modules/store/store.ts:1791`。 |
| TASK-07 | `POST /api/v1/tasks/:task_id/restore`；Body `{expected_revision:Revision}`。 | `200 SuccessEnvelope<TaskSummary>`。 | `404 TASK_NOT_FOUND`、`409 REVISION_CONFLICT`；未归档也返回该冲突。单事务清空 archive字段。Handler：`apps/server/src/http/server.ts:356`；写入：`apps/server/src/modules/store/store.ts:1832`。 |
| TASK-08 | `DELETE /api/v1/tasks/:task_id?expected_revision=<decimal>`；query必填，无Body。 | `200 SuccessEnvelope<{ok:true}>`。 | `404 TASK_NOT_FOUND`、`409 REVISION_CONFLICT`、`409 TASK_NOT_ARCHIVABLE`、`409 PURGE_REFERENCE_CONFLICT`。数据库对象在单事务删除；commit后逐个删除Artifact文件。文件删除失败会落入500，但数据库不会恢复，属于部分成功。Handler：`apps/server/src/http/server.ts:359`；purge约束：`apps/server/src/modules/store/store.ts:1936`；文件删除：`apps/server/src/modules/execution/artifact-coordinator.ts:33`。 |

### 8.3 Agent、Message 和 Capability Assignment

| ID | 请求契约 | 成功响应 | 额外错误、状态变化、并发与证据 |
|---|---|---|---|
| AG-01 | `GET/HEAD /api/v1/agents/:agent_id`。 | `200 SuccessEnvelope<{agent:AgentSummary; session:SessionSummary; active_run:RunSummary\|null}>`。 | `404 AGENT_NOT_FOUND`。多次只读查询不是显式同一 transaction。Handler：`apps/server/src/http/server.ts:373`；shape：`apps/server/src/modules/store/store.ts:4253`。 |
| AG-02 | `POST /api/v1/agents/:agent_id/messages`；Header `Idempotency-Key` 必填；Body `{text:Text}`。 | `202 SuccessEnvelope<{message_id:Id; pending_seq:number; run_id:Id}>`。 | `428 MESSAGE_REQUEST_KEY_REQUIRED` 在Body Schema前；`400 IDEMPOTENCY_KEY_INVALID`；`409 MESSAGE_REQUEST_KEY_CONFLICT`、`404 AGENT_NOT_FOUND`、`409 TASK_ARCHIVED`。同一 verified client+key+相同 wire digest返回原响应；不同内容冲突。单事务创建 Message/PendingMessage和必要的 READY Run，commit后 kick Agent。Handler：`apps/server/src/http/server.ts:376`；幂等账本：`apps/server/src/modules/store/store.ts:251`。 |
| AG-03 | `POST /api/v1/agents/:agent_id/cancel`；Body `{run_id:Id; expected_revision:Revision}`。 | `200 SuccessEnvelope<RunSummary>`。 | `404 RUN_NOT_FOUND`（含Agent不匹配）、`409 REVISION_CONFLICT`、`409 RUN_TERMINAL`。单事务取消 Run及关联活跃对象并写必要 Result/ledger，commit后向 Provider/AutoReview/Worker发 abort。Handler：`apps/server/src/http/server.ts:394`；事务：`apps/server/src/modules/store/store.ts:2223`。 |
| AG-04 | `POST /api/v1/agents/:agent_id/retry`；Body `{failed_run_id:Id; expected_failed_run_revision:Revision}`。 | `202 SuccessEnvelope<RunSummary>`。 | `404 AGENT_NOT_FOUND\|RUN_NOT_FOUND`、`409 REVISION_CONFLICT\|RUN_NOT_RETRYABLE`。只允许最新、尚未重试、错误为 `COMPACTION_FAILED` 且仍有 pending work的失败Run；新建 READY sibling并kick。Handler：`apps/server/src/http/server.ts:407`；事务：`apps/server/src/modules/store/store.ts:1883`。 |
| MSG-01 | `GET/HEAD /api/v1/messages/:message_id`。 | `200 SuccessEnvelope<MessageDocument>`。 | `404 MESSAGE_NOT_FOUND`。Handler：`apps/server/src/http/server.ts:418`；mapper：`apps/server/src/modules/store/store.ts:4265`。 |
| MSG-02 | `GET/HEAD /api/v1/pending-messages/:pending_message_id`。 | `200 SuccessEnvelope<PendingMessageSummary>`。 | `404 PENDING_MESSAGE_NOT_FOUND`；Message被消费后该对象可消失，前端应按404移除本地项。Handler：`apps/server/src/http/server.ts:421`；查询：`apps/server/src/modules/store/store.ts:4289`。 |
| AG-05 | `GET/HEAD /api/v1/agents/:agent_id/capabilities`；Query `limit?`、`cursor?`、`view?='assigned'\|'loaded'\|'catalog'`，默认 `assigned`。 | `200 SuccessEnvelope<Page<AssignedCapabilitySummary\|LoadedCapabilitySummary\|CapabilityCatalogEntry>>`；cursor key `[capability_id,definition_digest或version]`。 | `404 AGENT_NOT_FOUND`；分页错误。`catalog`实际读取 assignment 表中的冻结 catalog JSON。Handler：`apps/server/src/http/server.ts:425`；查询：`apps/server/src/modules/store/store.ts:4323`。 |
| AG-06 | `POST /api/v1/agents/:agent_id/capabilities/refresh`；Body `{expected_agent_revision:Revision}`。 | `200 SuccessEnvelope<CapabilityState>`。 | `404 AGENT_NOT_FOUND`、`409 REVISION_CONFLICT\|AGENT_BUSY\|TASK_ARCHIVED`。只允许 idle Agent；Subagent结果与Parent当前 Assignment取交集；清空现有 loaded后替换 assignment。Handler：`apps/server/src/http/server.ts:440`；事务：`apps/server/src/modules/store/store.ts:4061`。 |
| AG-07 | `POST /api/v1/agents/:agent_id/capabilities/load`；Body `{capability_ids:Id[1..1000,unique]; expected_agent_revision:Revision}`。 | `200 SuccessEnvelope<CapabilityState>`。 | `404 AGENT_NOT_FOUND`、`409 REVISION_CONFLICT\|TASK_ARCHIVED`、`422 CAPABILITY_NOT_ASSIGNED`。单事务，重复load为DB no-op但仍递增Agent revision。Handler：`apps/server/src/http/server.ts:453`、`apps/server/src/http/server.ts:457`；事务：`apps/server/src/modules/store/store.ts:4098`。 |
| AG-08 | 与AG-07相同，路径 `/unload`。 | `200 SuccessEnvelope<CapabilityState>`。 | AG-07错误加 `409 CALL_STATE_CONFLICT`（eager Capability不能unload）。单事务。Handler：`apps/server/src/http/server.ts:462`；检查：`apps/server/src/modules/store/store.ts:4124`。 |

### 8.4 Run、Step、ModelAttempt 和 Partition 历史

所有下列列表均使用第3.7节 cursor合同，且只读 Store transaction会在读取前比较 collection revision。

| ID | Query、排序和成功响应 | 额外错误与证据 |
|---|---|---|
| HIST-01 | `GET/HEAD /api/v1/agents/:agent_id/runs`；`status?:RunStatus`；`Page<RunSummary>`；key `[created_at,run_id]`。 | `404 AGENT_NOT_FOUND`。`apps/server/src/http/server.ts:468`、`apps/server/src/modules/store/store.ts:4347`。 |
| HIST-02 | `GET/HEAD /api/v1/runs/:run_id/steps`；`Page<StepHistorySummary>`；key `[step_ordinal,step_id]`。 | `404 RUN_NOT_FOUND`；`apps/server/src/http/server.ts:483`、`apps/server/src/modules/store/store.ts:4368`。 |
| HIST-03 | `GET/HEAD /api/v1/agents/:agent_id/model-attempts`；`kind?:'agent'\|'compaction'`；`Page<AttemptSummary>`；key `[created_at,attempt_id]`。 | `404 AGENT_NOT_FOUND`；`apps/server/src/http/server.ts:490`、`apps/server/src/modules/store/store.ts:1719`。 |
| HIST-04 | `GET/HEAD /api/v1/steps/:step_id/model-attempts`；`Page<AttemptSummary>`；key `[attempt_ordinal,attempt_id]`。 | `404 STEP_NOT_FOUND`；`apps/server/src/http/server.ts:504`、`apps/server/src/modules/store/store.ts:4385`。 |
| HIST-05 | `GET/HEAD /api/v1/steps/:step_id/partitions`；`Page<PartitionSummary>`；key `[partition_ordinal,partition_id]`。 | `404 STEP_NOT_FOUND`；`apps/server/src/http/server.ts:511`、`apps/server/src/modules/store/store.ts:4403`。 |
| HIST-06 | `GET/HEAD /api/v1/steps/:step_id/calls`；`Page<CallSummary>`；key `[call_ordinal,call_id]`。 | `404 STEP_NOT_FOUND`；`apps/server/src/http/server.ts:518`、`apps/server/src/modules/store/store.ts:4421`。 |
| HIST-07 | `GET/HEAD /api/v1/model-attempts/:attempt_id?diagnostics=true\|false`；默认false时 `AttemptSummary`；true时 `{summary,context_revision,context_high_water,preparation_metadata_version,source_digest,profile_id,profile_version,profile_digest,input_digest,provider_request_digest,preparation_digest,context_projection_digest,context_budget_plan,preparation_metadata,schema_manifest_digest,tool_order_digest,prompt_prefix_manifest,provider_cache,schema_entries,output}`，多个嵌套值为 `unknown`。 | `404 MODEL_ATTEMPT_NOT_FOUND`。Diagnostics可能包含完整Schema和模型输出，Access层没有更细授权。`apps/server/src/http/server.ts:525`、`apps/server/src/modules/store/store.ts:1759`。 |

### 8.5 Context

| ID | 请求契约 | 成功响应 | 额外错误、状态变化、并发与证据 |
|---|---|---|---|
| CTX-01 | `GET/HEAD /api/v1/agents/:agent_id/context`；Query `limit?`、`cursor?`、`direction?='forward'\|'backward'`，默认backward。 | `200 SuccessEnvelope<Page<ContextItemSummary>>`；key `[ordinal,context_item_id]`，方向同时改变比较与排序；collection revision为Session context revision。 | `404 AGENT_NOT_FOUND`；分页错误。Handler：`apps/server/src/http/server.ts:532`；查询：`apps/server/src/modules/store/store.ts:4297`。 |
| CTX-02 | `PATCH /api/v1/context/:context_item_id`；Body `{expected_revision:Revision; body_text:Text}`。 | `200 SuccessEnvelope<ContextItemSummary>`。 | `404 CONTEXT_ITEM_NOT_FOUND`、`409 REVISION_CONFLICT\|CONTEXT_LOCKED`、`422 CONTEXT_GROUP_INVALID`。只有非assistant、非structured的普通 Message Context可直接编辑；单事务同时递增Message、ContextItem、Session context revision。Handler：`apps/server/src/http/server.ts:547`；写入：`apps/server/src/modules/store/store.ts:2680`。 |
| CTX-03 | `GET/HEAD /api/v1/agents/:agent_id/context/override-targets`；Query `turn_group_id:Id`必填、`target_kind?='turn_group'\|'context_item'\|'message_part'\|'call'`及分页参数。 | `200 SuccessEnvelope<Page<OverrideTarget>>`；`OverrideTarget` 含 `agent_id,session_id,context_revision,turn_group_id,target_kind,target_key,source_digest,source_refs,overlapping_override_ids,can_create`；cursor key `[target_kind,target_key,source_digest]`。 | `404 AGENT_NOT_FOUND`、`409 CONTEXT_LOCKED`、`422 CONTEXT_GROUP_INVALID`。source refs含读取Route和fact digest。Handler：`apps/server/src/http/server.ts:553`；shape：`apps/server/src/modules/store/store.ts:5225`。 |
| CTX-04 | `GET/HEAD /api/v1/agents/:agent_id/context-overrides`；分页参数。 | `200 SuccessEnvelope<Page<ContextOverrideDocument>>`；key `[created_at,context_override_id]`。 | `404 AGENT_NOT_FOUND`；分页错误。Handler：`apps/server/src/http/server.ts:571`；查询：`apps/server/src/modules/store/store.ts:2730`。 |
| CTX-05 | `POST /api/v1/context-overrides`；Body `{agent_id,turn_group_id,target_kind,target_key,mode,body_text,source_digest,expected_context_revision}`；枚举见类型。 | `201 SuccessEnvelope<ContextOverrideDocument>`。 | `404 AGENT_NOT_FOUND`、`409 REVISION_CONFLICT\|CONTEXT_LOCKED\|CONTEXT_OVERRIDE_CONFLICT\|CONTEXT_OVERRIDE_OVERLAP`、`422 CONTEXT_GROUP_INVALID`。单事务创建Override并递增Session context revision；source digest实现乐观并发。Handler：`apps/server/src/http/server.ts:580`；事务：`apps/server/src/modules/store/store.ts:2763`。 |
| CTX-06 | `GET/HEAD /api/v1/context-overrides/:context_override_id`。 | `200 SuccessEnvelope<ContextOverrideDocument>`。 | `404 CONTEXT_OVERRIDE_NOT_FOUND`。`apps/server/src/http/server.ts:602`、`apps/server/src/modules/store/store.ts:2753`。 |
| CTX-07 | `PUT /api/v1/context-overrides/:context_override_id`；Body `{mode:'replace'\|'append_note'; body_text:Text; expected_revision:Revision}`。 | `200 SuccessEnvelope<ContextOverrideDocument>`。 | `404 CONTEXT_OVERRIDE_NOT_FOUND`、`409 REVISION_CONFLICT\|CONTEXT_LOCKED\|CONTEXT_OVERRIDE_CONFLICT`、`422 CONTEXT_GROUP_INVALID`。单事务更新Override并递增Session context revision。`apps/server/src/http/server.ts:607`、`apps/server/src/modules/store/store.ts:2816`。 |
| CTX-08 | `DELETE /api/v1/context-overrides/:context_override_id?expected_revision=<decimal>`。 | `200 SuccessEnvelope<{ok:true}>`。 | 与CTX-07相同但无source revalidation；单事务删除并递增Session context revision。`apps/server/src/http/server.ts:616`、`apps/server/src/modules/store/store.ts:2859`。 |
| CTX-09 | `POST /api/v1/agents/:agent_id/context/visibility`；Body `{turn_group_ids:Id[>=1,unique]; visible:boolean; expected_context_revision:Revision}`；数组无显式maxItems。 | `200 SuccessEnvelope<ContextRevision>`。 | `404 AGENT_NOT_FOUND`、`409 REVISION_CONFLICT\|CONTEXT_LOCKED`、`422 CONTEXT_GROUP_INVALID`；Compaction group不能隐藏。全部Group在单事务处理，任一失败全部回滚。`apps/server/src/http/server.ts:622`、`apps/server/src/modules/store/store.ts:3868`。 |
| CTX-10 | `POST /api/v1/agents/:agent_id/context/reorder`；Body `{ordered_turn_group_ids:Id[>=1,unique]; expected_context_revision:Revision}`；无显式maxItems。 | `200 SuccessEnvelope<ContextRevision>`。 | `404 AGENT_NOT_FOUND`、`409 REVISION_CONFLICT`、`422 CONTEXT_ORDER_INVALID\|CONTEXT_GROUP_INVALID`。必须提供完整未锁定Group集合；单事务原子重排。`apps/server/src/http/server.ts:628`、`apps/server/src/modules/store/store.ts:3902`。 |
| CTX-11 | `POST /api/v1/agents/:agent_id/context/projection/reset`；Body `{expected_context_revision:Revision; stages?:('tool_result_budget'\|'snip'\|'microcompact'\|'context_collapse')[1..4,unique]}`。 | `200 SuccessEnvelope<ContextRevision>`。 | `404 AGENT_NOT_FOUND`、`409 REVISION_CONFLICT`。省略stages删除Session全部Projection Decision；否则只删指定stage；单事务。`apps/server/src/http/server.ts:634`、`apps/server/src/modules/store/store.ts:3948`。 |
| CTX-12 | `POST /api/v1/agents/:agent_id/context/preview`；Body `{expected_context_revision:Revision}`。 | `200 SuccessEnvelope<ContextPreview>`；含 `target_model_reference,profile,session_id,context_revision,context_high_water,pending_seq_high_water,config_digest,registry_digest,context_source,budget_verified,budget_decision,budget_plan,provider_neutral_segments,source_map,projection_decisions,context_source_map,diagnostics`。嵌套结构没有HTTP response Schema，应按 `unknown` 防御解析。 | `404 AGENT_NOT_FOUND`、`409 REVISION_CONFLICT`、`500 CONTEXT_BUILD_FAILED`。只读计算，不调用Provider。`apps/server/src/http/server.ts:642`、`apps/server/src/modules/agent/runtime.ts:242`、`apps/server/src/modules/store/store.ts:2887`。 |
| CTX-13 | `POST /api/v1/agents/:agent_id/context/compact`；Body `{expected_context_revision:Revision; pivot_turn_group_id?:Id}`。 | `200 SuccessEnvelope<{changed:boolean; operation_id:Id\|null; model_attempt:AttemptSummary\|null; context:ContextRevision}>`。 | `404 AGENT_NOT_FOUND`、`409 REVISION_CONFLICT\|AGENT_BUSY\|MODEL_ATTEMPT_CONFLICT\|CONTEXT_LOCKED`、`422 CONTEXT_GROUP_INVALID\|CONFIG_INVALID`、`502 COMPACTION_FAILED`。该HTTP请求同步调用普通Model Gateway；无HTTP disconnect取消；prepare Attempt、外部Provider、commit Context是多阶段，不是单事务。`apps/server/src/http/server.ts:648`、`apps/server/src/modules/agent/runtime.ts:270`、`apps/server/src/modules/store/store.ts:3680`。 |
| CTX-14 | `POST /api/v1/agents/:agent_id/context/fork`；Body `{through_turn_group_id:Id; expected_context_revision:Revision; name:ShortText; model_reference?:ModelRef; model_reasoning_effort?:Identifier}`。 | `201 SuccessEnvelope<AgentSummary>`。 | `404 AGENT_NOT_FOUND`、`409 TASK_ARCHIVED\|FORK_SOURCE_CHANGED\|CONTEXT_LOCKED`、`422 CONTEXT_GROUP_INVALID`、`400 SCHEMA_INVALID`（模型选择）。单事务创建同Task derived Agent/Session并复制到指定完整Group；无幂等键。`apps/server/src/http/server.ts:658`、`apps/server/src/modules/store/store.ts:335`。 |

### 8.6 Call、Result 和 Artifact

| ID | 请求契约 | 成功响应 | 额外错误、状态变化、并发与证据 |
|---|---|---|---|
| CALL-01 | `GET/HEAD /api/v1/calls`；Query `limit?`、`cursor?`、`source?='user'\|'llm'`、`state?:CallState`。 | `200 SuccessEnvelope<Page<CallSummary>>`；key `[created_at,call_id]`。 | 分页错误。只读。`apps/server/src/http/server.ts:688`、`apps/server/src/modules/store/store.ts:2581`。 |
| CALL-02 | `POST /api/v1/calls`；Header `Idempotency-Key`必填；Body `{capability_id:Id; arguments:Record<string,unknown>}`，arguments key非空，未知嵌套字段由Capability input Schema决定。 | `202 SuccessEnvelope<CallSummary>`；新Direct Call初始为 `source='user', state='QUEUED'`。 | `428 DIRECT_REQUEST_KEY_REQUIRED`、`400 IDEMPOTENCY_KEY_INVALID`、`409 DIRECT_REQUEST_KEY_CONFLICT`、`422 CAPABILITY_UNAVAILABLE\|CALL_ARGUMENTS_INVALID`、`503 STORE_UNAVAILABLE`。同client+key+相同digest重放原Call；持久化后异步kick，202不表示执行完成。`apps/server/src/http/server.ts:702`、`apps/server/src/modules/execution/direct-call-runtime.ts:92`、`apps/server/src/modules/store/store.ts:2340`。 |
| CALL-03 | `GET/HEAD /api/v1/calls/:call_id`。 | `200 SuccessEnvelope<CallDetail>`。 | `404 CALL_NOT_FOUND`。可通过 `result_id` 继续读取Result。`apps/server/src/http/server.ts:713`、`apps/server/src/modules/store/store.ts:2558`。 |
| CALL-04 | `POST /api/v1/calls/:call_id/approve`；Body `{expected_revision:Revision}`。 | `200 SuccessEnvelope<{call:CallSummary; result:null}>`。 | `404 CALL_NOT_FOUND`、`409 REVISION_CONFLICT\|CALL_STATE_CONFLICT`。仅 `WAITING_USER` 可approve；单事务转 `QUEUED`，commit后异步kick。`apps/server/src/http/server.ts:716`、`apps/server/src/modules/store/store.ts:2514`。 |
| CALL-05 | `POST /api/v1/calls/:call_id/reject`；Body同CALL-04。 | `200 SuccessEnvelope<{call:CallSummary; result:ResultDocument}>`。 | `404 CALL_NOT_FOUND`、`409 REVISION_CONFLICT\|CALL_STATE_CONFLICT`。仅 `WAITING_USER` 可reject；单事务完成取消Result，之后可能推进所属Step。`apps/server/src/http/server.ts:716`、`apps/server/src/http/server.ts:727`、`apps/server/src/modules/store/store.ts:2523`。 |
| CALL-06 | `POST /api/v1/calls/:call_id/cancel`；Body同CALL-04。 | `200 SuccessEnvelope<{call:CallSummary; result:ResultDocument}>`。 | `404 CALL_NOT_FOUND`、`409 REVISION_CONFLICT\|CALL_STATE_CONFLICT`。允许取消 `WAITING_REVIEW\|WAITING_USER\|QUEUED\|EXECUTING`；EXECUTING时 `outcome_unknown=true`；commit后发Worker取消。`apps/server/src/http/server.ts:716`、`apps/server/src/modules/store/store.ts:2534`。 |
| RES-01 | `GET/HEAD /api/v1/results/:result_id`。 | `200 SuccessEnvelope<ResultDocument>`。 | `404 RESULT_NOT_FOUND`。`apps/server/src/http/server.ts:734`、`apps/server/src/modules/store/store.ts:2605`。 |
| RES-02 | `POST /api/v1/results/:result_id/include`；Body `{agent_id:Id; expected_context_revision:Revision}`。 | `201 SuccessEnvelope<ContextItemSummary>`。 | `404 RESULT_NOT_FOUND\|AGENT_NOT_FOUND`、`409 REVISION_CONFLICT\|TASK_ARCHIVED`。单事务创建singleton TurnGroup和Result ContextItem。`apps/server/src/http/server.ts:737`、`apps/server/src/modules/store/store.ts:2643`。 |
| ART-01 | `GET/HEAD /api/v1/artifacts/:artifact_id`；可选 `Range` Header，只支持单个 bytes range。 | GET无Range为 `200 <artifact media_type>`；合法Range为 `206`；响应头 `Accept-Ranges: bytes`、`ETag: \"<sha256>\"`、`Content-Length`，206另有 `Content-Range`。不使用Envelope。HEAD行为见第10节。 | `404 ARTIFACT_NOT_FOUND`；非法/多Range为 `416 RANGE_NOT_SATISFIABLE` 且 `Content-Range: bytes */<length>`。流开始后的文件错误无法再保证ErrorEnvelope；无Content-Disposition、文件名、If-Range或完整性重试协议。`apps/server/src/http/server.ts:743`、`apps/server/src/http/server.ts:1166`、`apps/server/src/modules/store/store.ts:2628`。 |

## 9. SSE、流式通信和实时更新

### 9.1 SSE wire contract

```ts
type RuntimeEventPublication =
  | { kind: 'stream.delta'; step_id: Id; attempt_id: Id; stream_sequence: number;
      delta_type: 'text'|'thinking'|'tool'|'progress'; text?: string;
      provider_call_id?: string; occurred_at: Rfc3339Utc }
  | { kind: 'entity.changed'; state_revision: string;
      changes: ChangedEntityRef[]; occurred_at: Rfc3339Utc }
  | { kind: 'attention.required'; code: string; entity_type: string;
      entity_id: Id; occurred_at: Rfc3339Utc }
  | { kind: 'runtime.notice'; code: string; config_digest?: Digest;
      pair_digest?: Digest; runtime_contract_digest?: Digest;
      details?: Record<string,string|number|boolean|null>; occurred_at: Rfc3339Utc };

type RuntimeEvent = RuntimeEventPublication & {
  instance_epoch: Id;
  subscription_id: Id;
  sequence: number;
  state_revision: string;
  metadata_revision: string;
};
```

证据：`packages/contracts/src/events.ts:3`、`packages/contracts/src/events.ts:37`。

每个 frame严格为：

```text
id: <instance_epoch>:<subscription_id>:<sequence>\n
event: <kind>\n
data: <single-line compact JSON>\n
\n
```

证据：`apps/server/src/http/server.ts:1137`。

### 9.2 建连、顺序、心跳、溢出和重连

```mermaid
sequenceDiagram
    participant F as "Frontend"
    participant A as "Access/SSE Handler"
    participant E as "EventBus"
    participant S as "Store"
    F->>A: "GET /api/v1/events + identity headers"
    A->>E: "subscribe(client_id)"
    E-->>F: "sequence=1 runtime.notice subscription.ready"
    F->>A: "GET /api/v1/snapshot"
    S-->>F: "committed state + revisions"
    S->>E: "commit 后 entity.changed"
    E-->>F: "连续 sequence 的 SSE frame"
    E-->>F: "heartbeat runtime.notice"
    E-->>F: "overflow 时 snapshot_required 后关闭"
```

图证据：订阅首事件 `apps/server/src/modules/events/event-bus.ts:101`；Snapshot `apps/server/src/http/server.ts:243`；Store commit后发布 `apps/server/src/modules/store/store.ts:5787`；heartbeat `apps/server/src/modules/events/event-bus.ts:63`；overflow `apps/server/src/modules/events/event-bus.ts:160`。

- 首事件固定为 `runtime.notice`，`code='subscription.ready'`，sequence从1开始。每个subscription独立递增。证据：`apps/server/src/modules/events/event-bus.ts:103`、`apps/server/src/modules/events/event-bus.ts:114`、`apps/server/src/modules/events/event-bus.ts:154`。
- `Last-Event-ID` 仅校验，Handler未把值传给EventBus，没有历史 replay。断线必须创建新subscription，收到ready后重新读Snapshot并用 revision/instance_epoch对账。证据：`apps/server/src/http/server.ts:259`、`apps/server/src/http/server.ts:1117`。
- heartbeat间隔来自配置，范围1,000..60,000 ms，当前文件15,000 ms；heartbeat是 `runtime.notice`，携带三个digest。证据：`apps/server/src/modules/config/schema.ts:215`、`config/lens.jsonc:58`、`apps/server/src/modules/events/event-bus.ts:63`。
- 缓冲上限同时按事件数和完整UTF-8 frame bytes计算，当前文件为1024 events/1 MiB。满时清空队列，发送最后一个 `snapshot_required`，标记closed并结束连接。证据：`apps/server/src/modules/events/event-bus.ts:160`、`config/lens.jsonc:58`。
- Socket close会abort等待并关闭subscription；pair revoke也会关闭对应client的所有subscription。证据：`apps/server/src/http/server.ts:1131`、`apps/server/src/modules/events/event-bus.ts:133`。
- 已建连后没有 ErrorEnvelope。EventBus结束或客户端断开会直接结束raw response。代码没有 `retry:` SSE字段。
- **派生 `HEAD /api/v1/events` 风险**：Fastify自动注册HEAD，但Handler调用 `reply.hijack()` 并进入事件循环，绕过正常onSend body剥离路径。HEAD是否持续占用连接、是否写出raw frame为**待运行验证**；前端不得调用该HEAD。证据：`node_modules/fastify/lib/route.js:449`、`apps/server/src/http/server.ts:1123`。

## 10. 文件上传、下载、其他流和 WebSocket

### 10.1 Artifact 下载

```mermaid
flowchart TD
    A["GET /api/v1/artifacts/:artifact_id"] --> B["Access + Id Schema"]
    B --> C["Store.artifactFile 读取 path sha256 byteLength mediaType"]
    C --> D{"Range Header"}
    D -- "无" --> E["200 + 完整 createReadStream"]
    D -- "单个合法 bytes range" --> F["206 + Content-Range + 有界 createReadStream"]
    D -- "非法 多Range 越界" --> G["416 ErrorEnvelope + bytes */length"]
```

图证据：`apps/server/src/http/server.ts:743`、`apps/server/src/modules/store/store.ts:2628`、`apps/server/src/http/server.ts:747`、`apps/server/src/http/server.ts:760`、`apps/server/src/http/server.ts:765`。

- 支持 `bytes=start-end`、`bytes=start-` 和 `bytes=-suffixLength`；请求end超过文件时截到最后一个byte。空文件不接受Range。证据：`apps/server/src/http/server.ts:1166`。
- `ETag` 值是加双引号的Artifact SHA-256字段；代码没有校验文件读取时内容仍匹配该digest。完整性保证依赖持久化时事实，下载时校验为源码证据不足。
- 没有 `Content-Disposition`，因此没有服务器提供的下载文件名。没有多Range/multipart响应、`If-Range`、断点续传会话或应用级重试。
- **派生 HEAD**：普通Fastify HEAD会消费/取消stream并保留headers；Artifact Handler仍创建read stream。状态码和header是否完全符合GET、是否触发不必要I/O为待运行验证。证据：`node_modules/fastify/lib/head-route.js:8`、`apps/server/src/http/server.ts:762`。

### 10.2 不存在的协议入口

静态扫描生产代码和依赖注册未发现：

- `multipart/form-data` 或其他文件上传 Route；
- NDJSON、长轮询或除SSE/Artifact之外的流式HTTP Route；
- 静态资源 mount；
- WebSocket Upgrade、子协议、消息Schema、close code或heartbeat；
- GraphQL、RPC或Decorator自动Controller。

正面边界证据：唯一 Server注册文件从 `apps/server/src/http/server.ts:155` 到 `apps/server/src/http/server.ts:772`；唯一流实现是 `apps/server/src/http/server.ts:743` 和 `apps/server/src/http/server.ts:1117`；依赖清单见 `package.json:19`。负面结论为当前代码静态扫描结果，新增插件或运行时外层代理不在本报告事实范围。

## 11. 前端缓存、重试、取消和状态同步建议

以下是基于已证实合同的前端实现建议，不是服务端新增保证：

1. 启动顺序使用 `GET /health/live`、`GET /health/ready`，ready成功后建立SSE；收到 `subscription.ready` 后读取Snapshot，再消费后续事件。
2. 把 `instance_epoch`、`subscription_id`、`sequence`、`state_revision`、`metadata_revision` 当作精确字符串/整数语义处理。sequence gap、epoch变化、`snapshot_required` 或本地无法解释的 revision前进时重新握手。
3. 对 `entity.changed.changes` 使用 `read_route` 局部刷新；但 `pending_message` 读取可能404，应删除本地项。对第13节的 Context `read_route` 缺口不得发GET。
4. 不缓存普通JSON GET为HTTP资源；使用应用状态缓存，并由SSE change/digest、mutation响应和分页 revision失效。Artifact可按ETag做客户端内容缓存，但服务端不支持条件GET。
5. AG-02/CALL-02在网络不确定时必须复用同一个 `Idempotency-Key` 和完全相同的请求内容。其他mutation发生响应丢失时，先读取当前对象revision/状态，不要盲目重放。
6. 对 `409 REVISION_CONFLICT`、`409 PAGE_REVISION_CONFLICT` 重新读取对象或第一页；不要自动覆盖。对 `403 CLIENT_UNVERIFIED` 展示pair等待状态，并有限退避重试。
7. 仅对 `retryable:true` 或明确幂等读取做自动重试。`500`、`502`、`503` 可能包含已提交后续动作或外部调用边界，先重读状态。
8. 普通HTTP取消只会停止客户端等待，不会被Handler显式传播到Store/Compactor。CTX-13尤其不能把浏览器Abort等同于Compaction取消。
9. Range下载中断后可使用新的单Range GET续传；前端应以最终byte长度和已知ETag核对，服务端没有应用级完整性回执。
10. 浏览器部署优先同源反向代理；不要依赖直接跨源请求，因为当前Server没有CORS/OPTIONS合同。

建议依据：SSE顺序和overflow见 `apps/server/src/modules/events/event-bus.ts:148`；幂等实现见 `apps/server/src/modules/store/store.ts:259`、`apps/server/src/modules/store/store.ts:2351`；revision冲突见 `apps/server/src/modules/store/store.ts:5728`；Range见 `apps/server/src/http/server.ts:1166`。

## 12. INTERNAL_ONLY 路由清单

**无。** 当前注册的所有唯一路径都位于health或Access Server前端表面；没有只供Worker、Store或内部进程调用的已注册HTTP Route。Worker使用普通子进程入口而不是HTTP：`apps/worker-runner/src/main.ts:1`。内部Store/Runtime公开方法不等于HTTP Handler，未计入路由。

## 13. UNRESOLVED 路由、差异和待运行验证项

### 13.1 已注册 Route 分类

没有已注册但无法分类的 Route：4个health方法路由为 `FRONTEND_USABLE`，80个`/api/v1`方法路由为 `CONDITIONAL`。条件是 Server处于full mode、客户端身份合法、pair记录已验证；浏览器还需要同源或外层CORS能力。

### 13.2 代码引用但未注册的读取路径

Context Projection 的 Tool Result Budget metadata生成 `/api/v1/context/${id}` 作为 `read_route`，语义上是读取引用；Server只注册 `PATCH /api/v1/context/:context_item_id`，没有GET。证据：`apps/server/src/modules/context/projection.ts:244` 对比 `apps/server/src/http/server.ts:547`。这是“代码生成的前端读取路径但服务端没有注册”的不一致；前端必须改用 `GET /api/v1/agents/:agent_id/context` 定位ContextItem，或等待服务端补充明确读取Route。

### 13.3 三向交叉核对结果

| 核对方向 | 结果 | 证据 |
|---|---|---|
| Route注册 -> Handler | 56个显式Route全部有inline Handler；Call decision模板生成3条；28条HEAD由Fastify派生。没有注册但无Handler。 | `apps/server/src/http/server.ts:216` 至 `apps/server/src/http/server.ts:769`、`node_modules/fastify/lib/route.js:449` |
| Handler/Controller -> Route | 生产HTTP Handler全部位于`createServer`/`createHealthOnlyServer`；没有第二个Controller或Decorator注册入口。 | `apps/server/src/http/server.ts:155`、`apps/server/src/http/server.ts:775` |
| 前端/SDK/测试调用 -> Route | 仓库没有前端或SDK源码；HTTP integration test只调用注册面子集。唯一未注册业务引用是第13.2节的Context read_route。测试中的 `/api/v1/unknown`、`/health/other` 是故意的NotFound检查。 | `test/http/server.integration.test.ts:39`、`test/http/server.integration.test.ts:109`、`test/http/server.integration.test.ts:494` |
| 不同运行入口 | Node/Bun共用`launch`，无Route差异。`createHealthOnlyServer`仅在测试直接构造；主launch用full Server加readiness gate。 | `apps/lens/src/entry/node.ts:3`、`apps/lens/src/entry/bun.ts:3`、`apps/lens/src/launch.ts:66` |
| 重复注册/条件覆盖 | health在两个Server factory中重复定义，但不会装到同一实例；主Server内部无相同method+path重复。 | `apps/server/src/http/server.ts:216`、`apps/server/src/http/server.ts:805` |

### 13.4 待运行验证

1. Fastify派生HEAD的真实Wire行为，特别是SSE hijack和Artifact stream。
2. 动态参数路径错误方法是否稳定返回405而不是404。
3. 浏览器真实预检、同源代理、证书信任和外层网络设备行为。
4. Node与Bun、Windows 11 x64与Linux x64上的HTTP header合并、重复query和socket close行为。
5. Artifact流中断、文件被并发替换/删除、ETag与实际bytes一致性。
6. 实际部署配置、host/port、TLS文件、reverse proxy、压缩和额外headers。
7. 所有未执行的状态机、事务竞争、分页并发和SSE gap行为。

## 14. 路由覆盖矩阵

| 分组 | 显式Route | 派生HEAD | 已分类 | 本文有请求/响应/错误/副作用契约 | 特殊缺口 |
|---|---:|---:|---:|---:|---|
| Health | 2 | 2 | 4/4 | 4/4 | ready取决于启动状态 |
| Runtime/Config/Catalog | 6 | 4 | 10/10 | 10/10 | SSE HEAD待运行验证 |
| Task | 8 | 3 | 11/11 | 11/11 | purge文件删除在DB commit后 |
| Agent/Message/Capability | 10 | 4 | 14/14 | 14/14 | 无 |
| History/ModelAttempt | 7 | 7 | 14/14 | 14/14 | diagnostics嵌套值无HTTP response Schema |
| Context | 14 | 4 | 18/18 | 18/18 | 生成了未注册Context GET read_route |
| Call/Result/Artifact | 9 | 4 | 13/13 | 13/13 | Artifact HEAD/流错误待运行验证 |
| **合计** | **56** | **28** | **84/84** | **84/84** | 1个未注册引用，0个未分类已注册Route |

主 `createServer()` 的显式Route数量来自 `apps/server/src/http/server.ts:216` 至 `apps/server/src/http/server.ts:743` 的53次静态字符串注册，以及 `apps/server/src/http/server.ts:716` 的三值动态注册，共56个；`createHealthOnlyServer()` 在 `apps/server/src/http/server.ts:805`、`apps/server/src/http/server.ts:809` 重复定义两个health路径，不增加唯一路径。Fastify再为主Server的28个GET派生HEAD，依据 `node_modules/fastify/lib/route.js:449` 得到84个实际方法路由。

## 15. 自检清单

- [x] 已检查Node、Bun、launch、full Server和health-only Server入口。
- [x] 已从全部Route注册到inline Handler，再到Access、Config、Store、Runtime、EventBus和文件流。
- [x] 已核验Fastify自动HEAD注册，统计56个显式、28个派生、84个实际方法路由。
- [x] 每条已注册Route均已分类并出现在索引与详情中。
- [x] 已覆盖Scheme、Host、Port、Base URL、Content-Type、字符集、CORS、身份、Header、Envelope、ID、时间、null、body limit和超时边界。
- [x] 已覆盖分页、cursor、排序、过滤、缓存、幂等、revision CAS和事务/部分成功。
- [x] 已覆盖SSE event/id/data、顺序、heartbeat、重连、overflow和终止。
- [x] 已覆盖Artifact 200/206/416、Range、Content-Range、ETag和流中断缺口。
- [x] 已确认没有上传、NDJSON、静态资源、GraphQL、RPC或WebSocket Upgrade注册。
- [x] 已完成Route->Handler、Handler->Route、调用/测试->Route三向核对。
- [x] 已记录1个代码生成但未注册的Context读取路径差异。
- [x] 所有动态结论均标记“待运行验证”；代码不足项均标记“源码证据不足”。
- [x] Mermaid节点文字均使用引号，并映射到代码证据。
- [x] 文档没有未解释的待办标记或虚构字段/错误码。
- [ ] 服务启动、真实浏览器、Node/Bun、Windows/Linux、TLS、SSE、Range和并发行为未运行验证，这是本次权限边界要求。
