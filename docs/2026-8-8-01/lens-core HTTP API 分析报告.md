# lens-core HTTP API 分析报告

> **历史分析快照，不是当前规范。** 快照日期：2026-08-06。适用基线：文中记录的当时 `server.ts`、`launch.ts`、contracts、插件实现和 Architecture 工作树；未记录可复核 commit。当前 Route、Schema、错误码和插件范围已经变化，本文不得作为当前 API 合同。分类规则见 [文档生命周期](../DOCUMENT-LIFECYCLE.md)。

> 分析日期：2026-08-06
> 分析方法：静态阅读（不启动服务、不运行构建/测试）。契约基准为 `docs/architecture/harness-level3/02-http-access-contracts.md`（下文简称 **02**）与 `docs/architecture/harness-level3/02a-http-route-schemas.md`（下文简称 **02A**），代码实现为准。
> 覆盖范围：`apps/server/src/http/server.ts`、`apps/lens/src/launch.ts`、`apps/lens/src/entry/{node,bun}.ts`、`packages/contracts`、`packages/plugin-sdk` 及 `apps/server/src/modules/*` 中与 HTTP 相关的实现。`waste/`、`dist/`、`node_modules/` 未分析。
> 结论标注约定：**已确认**（代码/文档原文可查）、**与文档不一致**（契约与实现相悖）、**推测**（静态推断，需动态验证）。

---

## 一页摘要

| 指标 | 数值 | 说明 |
|---|---:|---|
| API 总数 | **57 条**（55 条 `/api/v1` + 2 条 `/health/*`） | 全部注册于 `createServer`（server.ts:104-685）；`createHealthOnlyServer`（server.ts:687-726）另行重复注册 2 条 health，代码共 59 处注册 |
| Route 组数 | **8 组** | Health、Snapshot/SSE、Config/Plugin/Registry、Task/Agent、Capability Assignment、历史读取、Context/Override、Call/Result/Artifact |
| 文档↔代码差异 | **14 项**（D1-D14） | 见 1.9 与各节；无"文档有而代码无"的 Route 级缺失，差异集中在 Schema、错误码、一致性语义 |
| 关键风险 | **高 1 / 中 6 / 低 6（共 13 项）** | 见第 4 节风险汇总表 |
| 待运行验证 | **7 项**（V1-V7） | 见第 5 节，未擅自执行任何动态验证 |

最重要结论：

1. Route 全集与 02A 第 4-11 节逐条对上（含 `/api/v1/calls/:call_id/cancel`，代码在 server.ts:630 循环注册 `approve|reject|cancel` 三条），**没有 Route 级缺失**；差异全部在行为层。
2. 最大行为差异集中在：`/api/v1/events` 无 Schema（D1）、超限请求被吞成 500 而非 413（D2）、404/405 非 ErrorEnvelope（D3）、Idempotency 428 特例顺序（D4）、`maxUtf8Bytes` 等自定义 keyword 未实现（D5-D7）、Snapshot 无 metadata 锁（D8-D9）、分页为内存 offset 而非 keyset（D10）、Config 超限整读（D11）、ModelAttempt budget 常量（D12）。
3. 架构层面，仓库实际是**单包源码级相对导入**（全仓仅根 `package.json`），与"pnpm monorepo / Port 边界"文档表述不符（D13-D14）。
4. 安全面上正面项较多：SQL 全参数化、pair 白名单每请求校验 + SSE 吊销（launch.ts:95-102）、cursor 带 checksum、`withinWorkspace` 防 symlink 逃逸、Worker 输出限制与进程树终结。高危项是 Direct Call 绕过 Policy 的设计面（S1）。

---

## 1. 接口契约清单

### 1.0 全局规则（所有 `/api/v1` Route 通用）

| 项 | 契约（02/02A） | 实现（server.ts 等） | 差异 |
|---|---|---|---|
| 访问头 | `x-lens-client-kind`；native 需 `x-lens-client-mac`+`x-lens-hardware-id`，browser 需 `x-lens-browser-fingerprint`；长度 ≤1024 UTF-8 byte；MAC 规范化为 6 octet（02:54） | onRequest 每请求解析+校验（server.ts:127-146；client-identity.ts:22-84）；健康 Route 豁免 | 已确认一致 |
| 白名单 | 未验证客户端 403 `CLIENT_UNVERIFIED`（02A:1031） | `pair.authorize`（pair-store.ts:76-87），未知客户端先 append 再抛 403 | 已确认一致（含 append 副作用，见 S13） |
| 保留字段 | `source/role/authority/client_id` 禁止写入（02A:1029） | preValidation Hook（server.ts:148-156）→ 400 `RESERVED_FIELD_FORBIDDEN` | 已确认一致 |
| 请求大小 | 普通 JSON 默认 4 MiB；`PUT/validate /config` 上限 2 MiB（02A:13） | `bodyLimit: 4 * 1024 * 1024`（server.ts:107）全局生效；config content 用 `maxLength: 2097152`（字符数，server.ts:211,218） | **D2/D5**：超限走 errorHandler fallback 返回 500 而非 413；2 MiB 为字符数非 UTF-8 字节 |
| Envelope | 成功 `{data, correlation_id}`；失败 `{error:{code,message,retryable,details}, correlation_id}`（02A:152-164） | `success()`（server.ts:757-759）、`errorEnvelope()`（server.ts:871-879） | 已确认一致 |
| 404/405 | 领域对象缺失返回 `*_NOT_FOUND`；未匹配 Route 未明说（02A:1032） | 对象级 404 正常；**未注册 `setNotFoundHandler`**（rg 全仓无命中），Fastify 默认裸 404/405 | **D3**：非 ErrorEnvelope |
| 幂等 | `Idempotency-Key` 1-128 ASCII `[A-Za-z0-9._:-]`，仅 Message/Direct Call 必填（02A:19） | `idempotencyKey()`（server.ts:886-896）在 Handler 内调用（server.ts:311,617）；正则正确 | **D4**：428 特例未先于 TypeBox 校验 |
| 分页 | keyset；`limit`/`cursor`；同一只读快照；cursor 绑定 filter（02A:177-305） | `paginatePage()`（server.ts:775-823）在**全量 items 上 findIndex+slice**；cursor 含 route/filter_digest/collection_revision/checksum | **D10** |
| SSE | `Last-Event-ID` 1-512 可见 ASCII、重复 400；不触发回放（02A:610） | `app.get('/api/v1/events')` **未注册 querystring/headers Schema**（server.ts:202） | **D1**：未校验 |

### 1.1 Health（2 条）

| Method | Path | 参数 | 成功 | 状态码 / 稳定错误码 | 备注 |
|---|---|---|---|---|---|
| GET | `/health/live` | 无（querystring `Empty`） | 200 `{status:'live', instance_epoch}`（server.ts:160-163） | 200 | 不经过 Access（server.ts:127 以 `/api/v1/` 过滤） |
| GET | `/health/ready` | 无 | 200 `{status, state_revision, metadata_revision, config_digest, pair_digest, runtime_contract_digest, pending_restart, incompatible_plugins, access_contract}`（server.ts:165-186） | 200 / 503 `STARTUP_PENDING`（health-only 或 blocker 存在） | health-only 分支对所有非 health 路径直接 503（server.ts:115-125, 700-709） |

### 1.2 Snapshot 与 SSE（2 条）

| Method | Path | 参数 | 成功 | 状态码 / 稳定错误码 | 特殊语义 |
|---|---|---|---|---|---|
| GET | `/api/v1/snapshot` | querystring `Empty` | 200 `{instance_epoch, state_revision, metadata_revision, 3 digest, generated_at, access_contract, tasks, agents, agent_sessions, pending_messages, runs, steps, model_attempts, partitions, calls, attention, capability_assignments, loaded_capabilities}`（server.ts:188-200；store.ts:3888-3953） | 200 / 413 `SNAPSHOT_TOO_LARGE`（store.ts:3930-3933） | **D8**：metadata 锁缺失（02:210-212）；**D9**：details 只有 `entity_count/max_entities`，缺按类型计数与归档建议（02:218） |
| GET | `/api/v1/events` | **无 Schema**（任意 query 被接受） | 200 `text/event-stream; charset=utf-8`，`Cache-Control: no-cache`、`X-Accel-Buffering: no`、无 Content-Length、不压缩（server.ts:906-911；02:222） | 握手前失败为 ErrorEnvelope；握手后失败尝试 `runtime.notice/snapshot_required` 后关连接 | **D1**：无 headers/query Schema；`Last-Event-ID` 未校验也不回放；订阅序列 `instance_epoch:subscription_id:sequence`（server.ts:918）；缓冲上限触发 `snapshot_required`+关闭（event-bus.ts:147-160） |

SSE 握手按 02:243-258：客户端打开连接即缓冲 → Event Bus 在互斥临界区注册订阅并分配 sequence 1 给 `runtime.notice/subscription.ready`（event-bus.ts:87-117）→ 客户端收到 ready 后**另行** GET `/api/v1/snapshot`（实现不在 SSE 内推送 snapshot，server.ts:898-925，与 02 第 7 步一致）。

### 1.3 Config / Plugin / Registry（5 条）

| Method | Path | 参数 | 成功 | 状态码 / 稳定错误码 | 差异标注 |
|---|---|---|---|---|---|
| GET | `/api/v1/config` | querystring `Empty` | 200 `ConfigDocument`（server.ts:209；runtime.ts:83-95） | 200 | 返回全文 `content`（≤2 MiB 时）——见 S4；超限时 `content=null, content_omitted=true, file_size_bytes`（runtime.ts:85-87）符合 02A:643 |
| POST | `/api/v1/config/validate` | body `{content}`（maxLength 2097152） | 200 `{valid, normalized_digest, errors}`（server.ts:210-215） | 200 / 400 | 不写文件（runtime.ts:120-160），符合 02A:657 |
| PUT | `/api/v1/config` | body `{content, expected_file_digest}` | 200 `ConfigDocument`（server.ts:216-225） | 200 / 409 `CONFIG_CONFLICT`（runtime.ts:163-165）/ 422 `CONFIG_INVALID`（runtime.ts:166-171） | 原子写：临时文件+rename（runtime.ts:172-176）；符合 02A:657 |
| GET | `/api/v1/plugins` | querystring `Empty` | 200 `PluginSnapshot[]`（server.ts:226） | 200 | 含 incompatible 状态（server.ts:753-755） |
| GET | `/api/v1/capabilities` | query `limit/cursor/kind/query` | 200 `Page<CapabilityEntry>`，`collection_revision = registry.digest`（server.ts:227-239） | 200 / 400 `SCHEMA_INVALID` | 排序 `rank+kind+capability_id+definition_version`（server.ts:238-239；02A:653） |

### 1.4 Task 与 Agent（14 条）

| Method | Path | 参数（必填/默认） | 成功 | 状态码 / 稳定错误码 | 特殊语义/差异 |
|---|---|---|---|---|---|
| GET | `/api/v1/tasks` | query `archive=active(default)/archived/all`, `limit/cursor` | 200 `Page<TaskSummary>`，keyset `(created_at, task_id)`（server.ts:241-250） | 200 | 分页实现见 D10 |
| POST | `/api/v1/tasks` | body `title`（1-256） | 201 `TaskSummary`（server.ts:251-254） | 201 | 无 Idempotency-Key 要求（02A:19 仅 Message/Direct Call） |
| GET | `/api/v1/tasks/:task_id` | path `task_id` | 200 `TaskDetail`（server.ts:255-257） | 200 / 404 `TASK_NOT_FOUND` | |
| GET | `/api/v1/tasks/:task_id/agents` | query `parent_agent_id?`, `limit/cursor` | 200 `Page<AgentSummary>`，keyset `(created_seq, agent_id)`（server.ts:258-268） | 200 | cursor 键由 `taskAgentCursorKey` 提供 |
| POST | `/api/v1/tasks/:task_id/agents` | body `name`(必填), `model?/model_reasoning_effort?/policy_preset?/initial_prompt?`（默认取 config，server.ts:269-283） | 201 `AgentSummary` | 201 | `model` 无 `lens-model-ref` format（D5） |
| POST | `/api/v1/tasks/:task_id/archive` | body `expected_revision`(必填), `purge_after?` | 200（server.ts:284-289） | 200 / 404 / 409 `REVISION_CONFLICT` | `purge_after` 用 `format:'date-time'` 无 `Z$` 约束（**D7**，02A:36-39,140 要求 `Rfc3339UtcSchema`） |
| POST | `/api/v1/tasks/:task_id/restore` | body `expected_revision` | 200（server.ts:290-292） | 200 / 404 / 409 | |
| DELETE | `/api/v1/tasks/:task_id` | query `expected_revision` | 200 `{ok:true}`（server.ts:293-305） | 200 / 409 `PURGE_REFERENCE_CONFLICT` 等 | 同时按 `purged.artifact_paths` 删除 artifact 文件（server.ts:300-303） |
| GET | `/api/v1/agents/:agent_id` | path | 200 `AgentDetail`（server.ts:307-309） | 200 / 404 `AGENT_NOT_FOUND` | |
| POST | `/api/v1/agents/:agent_id/messages` | header `Idempotency-Key`(必填)；body `text`（1-1048576） | 202（server.ts:310-327） | 202 / 428 `MESSAGE_REQUEST_KEY_REQUIRED` / 400 `IDEMPOTENCY_KEY_INVALID` / 409 `MESSAGE_REQUEST_KEY_CONFLICT` / 404 | **D4**：428 在 Handler 内（server.ts:311），缺 key+body 无效时先 400；摘要 `wire-request-v1` 覆盖 client_id/agent_id/text（server.ts:317-322） |
| POST | `/api/v1/agents/:agent_id/cancel` | body `run_id, expected_revision` | 200 `Run`（server.ts:328-339） | 200 / 409 | abort ModelAttempt + cancel 执行中 Call（server.ts:336-337） |
| POST | `/api/v1/agents/:agent_id/retry` | body `failed_run_id, expected_failed_run_revision` | 202（server.ts:340-350） | 202 / 409 | 显式 Run retry（AGENTS.md 硬约束） |
| GET | `/api/v1/messages/:message_id` | path | 200 `MessageDocument`（server.ts:351-353） | 200 / 404 `MESSAGE_NOT_FOUND` | |
| GET | `/api/v1/pending-messages/:pending_message_id` | path | 200（server.ts:354-356） | 200 / 404 | |

### 1.5 Capability Assignment（4 条）

| Method | Path | 参数 | 成功 | 状态码 / 稳定错误码 | 备注 |
|---|---|---|---|---|---|
| GET | `/api/v1/agents/:agent_id/capabilities` | query `view?(assigned/loaded/catalog，默认 assigned)`, `limit/cursor` | 200 `Page`（server.ts:358-370） | 200 | `collection_revision = digestJson({agent, revision, view})`（store.ts:3844） |
| POST | `/api/v1/agents/:agent_id/capabilities/refresh` | body `expected_agent_revision` | 200（server.ts:371-381） | 200 / 409 `REVISION_CONFLICT` | Assignment 只在 Agent 空闲时刷新（AGENTS.md） |
| POST | `/api/v1/agents/:agent_id/capabilities/load` | body `capability_ids`（+expected_agent_revision） | 200（server.ts:382-386） | 200 / 409 | 只影响下一次 eligible `initial/reactive_compaction` Attempt |
| POST | `/api/v1/agents/:agent_id/capabilities/unload` | body 同上 | 200（server.ts:387-392） | 200 / 409 | |

### 1.6 历史读取（7 条，全部分页）

| Method | Path | 排序 keyset（02A:290-303） | 实现 | 差异 |
|---|---|---|---|---|
| GET | `/api/v1/agents/:agent_id/runs` | `(created_at, run_id)` | server.ts:393-408 | D10 |
| GET | `/api/v1/runs/:run_id/steps` | `(step_ordinal, step_id)` | server.ts:409-414 | D10 |
| GET | `/api/v1/agents/:agent_id/model-attempts` | `(created_at, attempt_id)` | server.ts:415-427 | D10 |
| GET | `/api/v1/steps/:step_id/model-attempts` | `(attempt_ordinal, attempt_id)` | server.ts:428-434 | D10 |
| GET | `/api/v1/steps/:step_id/partitions` | `(partition_ordinal, partition_id)` | server.ts:435-441 | D10 |
| GET | `/api/v1/steps/:step_id/calls` | `(call_ordinal, call_id)` | server.ts:442-448 | D10 |
| GET | `/api/v1/model-attempts/:attempt_id` | 详情（非分页） | server.ts:449-455 | — |

实现侧 Page 方法返回全量行（如 `callsPage` store.ts:2244-2256、`taskPage` store.ts:3733），`paginatePage` 用 `findIndex` 定位 cursor 后 `slice`（server.ts:802-807），并在 `collection_revision` 不匹配时抛 409 `PAGE_REVISION_CONFLICT`（server.ts:799-801）。cursor 编码含 route、filter_digest、collection_revision、last_key 与 checksum（server.ts:813-827）——checksum 部分符合 02A:199、305，但**不是 SQL keyset**，与 02A:179、286、305 不一致。

### 1.7 Context 与 Override（14 条）

| Method | Path | 参数 | 成功 | 状态码 / 稳定错误码 | 备注 |
|---|---|---|---|---|---|
| GET | `/api/v1/agents/:agent_id/context` | query `direction?(forward/backward，默认 backward)`, `limit/cursor` | 200 `Page<ContextItem>`，反向 keyset `(ordinal, context_item_id)`（server.ts:456-468） | 200 | `collection_revision = context_revision`（store.ts:3823） |
| PATCH | `/api/v1/context/:context_item_id` | body `{expected_revision, body_text}` | 200（server.ts:469-474） | 200 / 404 / 409 `REVISION_CONFLICT` | 带 Context 锁（store.ts:2336） |
| GET | `/api/v1/agents/:agent_id/context/override-targets` | query `limit/cursor` | 200（server.ts:475-492） | 200 | 创建前审计入口；`can_create=false` 时返回相交 Override（02A:946） |
| GET | `/api/v1/agents/:agent_id/context-overrides` | query `limit/cursor` | 200 `Page`，keyset `(created_at, context_override_id)` | 200 | |
| POST | `/api/v1/context-overrides` | body Override 请求（含 `source_refs/source_digest`） | 201（server.ts:502-511） | 201 / 409 `CONTEXT_OVERRIDE_CONFLICT` | |
| GET | `/api/v1/context-overrides/:context_override_id` | path | 200（server.ts:524-528） | 200 / 404 | |
| PUT | `/api/v1/context-overrides/:context_override_id` | body | 200（server.ts:529-537） | 200 / 404 / 409 | |
| DELETE | `/api/v1/context-overrides/:context_override_id` | body `expected_revision` | 200（server.ts:538-543） | 200 / 404 / 409 | |
| POST | `/api/v1/agents/:agent_id/context/visibility` | body | 200（server.ts:544-549） | 200 / 409 | |
| POST | `/api/v1/agents/:agent_id/context/reorder` | body `ordered_turn_group_ids` | 200（server.ts:550-555） | 200 / 409 | 完整集合提交（02A:146） |
| POST | `/api/v1/agents/:agent_id/context/projection/reset` | body `stages`（4 层枚举） | 200（server.ts:556-563） | 200 | 本地确定性转换（AGENTS.md） |
| POST | `/api/v1/agents/:agent_id/context/preview` | body | 200（server.ts:564-572） | 200 | 本地预览，不调外部服务 |
| POST | `/api/v1/agents/:agent_id/context/compact` | body `expected_context_revision`, `pivot_turn_group_id?` | 200（server.ts:573-582；runtime.ts:143-200） | 200 / 502 `COMPACTION_FAILED`（runtime.ts:199） | **同步**等待 Provider；失败终结当前 READY Run（AGENTS.md） |
| POST | `/api/v1/agents/:agent_id/context/fork` | body | 201（server.ts:583-601） | 201 | 新 Session |

### 1.8 Call / Result / Artifact（9 条）

| Method | Path | 参数 | 成功 | 状态码 / 稳定错误码 | 特殊语义 |
|---|---|---|---|---|---|
| GET | `/api/v1/calls` | query `source?(user/llm)`, `state?`, `limit/cursor` | 200 `Page<CallSummary>`，keyset `(created_at, call_id)` | 200 | 全局 Call 列表 |
| POST | `/api/v1/calls` | header `Idempotency-Key`(必填)；body `{capability_id, arguments}` | 202 `CallSummary`（server.ts:616-626） | 202 / 428 `DIRECT_REQUEST_KEY_REQUIRED` / 400 / 409 `DIRECT_REQUEST_KEY_CONFLICT` / 404 | **D4** 顺序问题同 messages；摘要 `wire-request-v1` 覆盖 client_id/capability_id/arguments（direct-call-runtime.ts:88-93）；**绕过 Policy（S1）** |
| GET | `/api/v1/calls/:call_id` | path | 200 `CallDetail`（server.ts:627-629） | 200 / 404 `CALL_NOT_FOUND` | |
| POST | `/api/v1/calls/:call_id/approve` | body `expected_revision` | 200 `CallDecisionResponse`（server.ts:630-646） | 200 / 404 / 409 `CALL_STATE_CONFLICT` | 只接受 `WAITING_USER`（02A:1017）；approve 后 kick（server.ts:637） |
| POST | `/api/v1/calls/:call_id/reject` | body 同上 | 200，含取消 Result（server.ts:638-643） | 同上 | |
| POST | `/api/v1/calls/:call_id/cancel` | body 同上 | 200（server.ts:630-646） | 同上 | 用于 `WAITING_REVIEW`/执行中取消；reject/cancel 后若属 Step 则 `yieldStepIfReady`（server.ts:640-642） |
| GET | `/api/v1/results/:result_id` | path | 200 `ResultDocument`（server.ts:647-649） | 200 / 404 | |
| POST | `/api/v1/results/:result_id/include` | body `{agent_id, expected_context_revision}` | 201 `ContextItemSummary`（server.ts:650-655） | 201 / 404 / 409 | 跨 Agent 引用 Result（AGENTS.md） |
| GET | `/api/v1/artifacts/:artifact_id` | path；header `Range?` | 200 完整 / 206 单区间（server.ts:656-682） | 200 / 206 / 416 `RANGE_NOT_SATISFIABLE` | **非 Envelope 例外**（02A:1021）：`Accept-Ranges: bytes`、`ETag="sha256"`、`Content-Length`、`Content-Range`；多区间或非法区间 416（server.ts:661-668）；`Last-Event-ID`/Range 重复值规则见 02A:200 |

### 1.9 文档↔代码差异清单（D1-D14）

| # | 差异 | 契约位置 | 代码位置 | 状态 |
|---|---|---|---|---|
| D1 | `/api/v1/events` 无 querystring/headers Schema；`Last-Event-ID` 未校验 | 02A:610（1-512 可见 ASCII、重复 400） | server.ts:202 | 与文档不一致 |
| D2 | 超 bodyLimit 请求返回 500 `INTERNAL_ERROR`，非 413 `REQUEST_TOO_LARGE` | 02A:1034；02A:13 | server.ts:107, 742 | 与文档不一致 |
| D3 | 404/405 非 ErrorEnvelope（无 `setNotFoundHandler`） | 02A:1025-1040（ErrorEnvelope 体系） | rg 全仓无命中 | 与文档不一致 |
| D4 | 428 幂等特例在 Handler 内，未先于 TypeBox 校验 | 02A:19（"必须在 TypeBox 通用缺失字段映射前执行"） | server.ts:311, 617（Handler）；body schema 在 preValidation 前） | 与文档不一致 |
| D5 | `maxUtf8Bytes`/`lens-model-ref`/`sqlite-int64-decimal`/`uint64-decimal` 自定义 keyword/format 未注册 | 02A:23, 44, 49, 53, 57, 62, 81, 93, 100, 106 | 全仓 rg 无命中；server 用 `maxLength`（字符数）：server.ts:39, 211, 218 | 与文档不一致 |
| D6 | `title/name/policy_preset` 上限为 256 字符，缺 1024 UTF-8 byte 约束 | 02A:41-45, 141 | server.ts:51-53, 56 | 与文档不一致 |
| D7 | `purge_after` 仅 `format:'date-time'`，无 `pattern:'Z$'` | 02A:36-39, 140 | server.ts:286 | 与文档不一致 |
| D8 | Snapshot 未按固定顺序取 metadata 只读锁；digest 在 SQLite 事务外拼接 | 02:210-212 | server.ts:188-199；store.ts:3888-3953 仅 SQLite 单事务 | 与文档不一致 |
| D9 | `SNAPSHOT_TOO_LARGE` details 缺按对象类型计数与归档建议 | 02:218；02A:606 | store.ts:3930-3933 | 与文档不一致 |
| D10 | 分页为内存全量加载 + offset 定位，非 SQL keyset；items 与 revision 非显式同一只读快照 | 02A:179, 286, 305 | store.ts:2244-2256, 3733；server.ts:802-807 | 与文档不一致 |
| D11 | Config 超 2 MiB 时整文件读入内存（`readFile(this.#path)`），未流式算 digest | 02A:643（"不得把文件整体读入常驻内存"） | config/runtime.ts:181-188 | 与文档不一致 |
| D12 | ModelAttempt budget plan 固定常量、context preview 用零哈希 digest | 02A/04 分册要求真实 digest/budget | store.ts:786（`{budget_verified:false, decision:'proceed'}`）、store.ts:663-668 | 推测（静态推断，需 V4 验证） |
| D13 | `StorePort/ConfigPort/EventPort/BusinessRequest` 定义了但全仓无消费方 | 01 分册 Port 边界 | packages/contracts/src/ports.ts:1-10；rg 无其他命中 | 已确认 |
| D14 | 无独立包边界：全仓仅根 `package.json`，`apps/*` 与 `packages/*` 之间为源码级相对导入 | 01 分册"pnpm monorepo"表述 | launch.ts:10-22；plugin-sdk/src/index.ts:1；`rg --files -g package.json` 仅根 1 个 | 与文档不一致 |

---

## 2. 调用链与运行流

### 2.1 通用请求链（所有 `/api/v1` Route）

```mermaid
flowchart TD
  A["HTTP 请求进入"] --> B["onRequest: health_only 检查<br/>(server.ts:115-125)"]
  B --> C{"路径以 /api/v1/ 开头?"}
  C -- "否(health)" --> D["schema(querystring Empty)<br/>(server.ts:160-186)"]
  C -- "是" --> E["Access: 解析客户端标识<br/>identifyClient + pair.authorize<br/>(server.ts:127-137; client-identity.ts:58-84)"]
  E --> F["403 CLIENT_UNVERIFIED<br/>或 400 CLIENT_ID_INVALID<br/>(pair-store.ts:76-87)"]
  E --> G["preValidation: 保留字段检查<br/>source/role/authority/client_id<br/>(server.ts:148-156)"]
  G --> H["TypeBox/Ajv Schema 校验<br/>params/query/body/headers<br/>(Fastify + TypeBox, server.ts:38-72)"]
  H -- "失败" --> I["400 SCHEMA_INVALID<br/>(server.ts:734-740)"]
  H -- "通过" --> J["Handler<br/>(server.ts 各 Route)"]
  J --> K["Store #write 单事务<br/>collection_revision + state_revision<br/>(store.ts:5211-5241)"]
  K --> L["提交后更新 EventBus mirror 并发布 entity.changed<br/>(store.ts:5230-5238)"]
  L --> M["成功 Envelope 或 201/202<br/>(server.ts:757-759)"]
```

错误路径：Handler 抛 `lensError` → `setErrorHandler` 按 `httpStatus` 返回 ErrorEnvelope（server.ts:729-733）；未知错误一律 500 `INTERNAL_ERROR`（server.ts:742）。

### 2.2 `POST /api/v1/agents/:agent_id/messages`（异步 Run 链）

```mermaid
sequenceDiagram
  participant C as "客户端"
  participant S as "Fastify (server.ts)"
  participant ST as "LensStore (store.ts)"
  participant AR as "AgentRuntime (runtime.ts)"
  participant EB as "EventBus (event-bus.ts)"
  participant AI as "AI Provider (ai sdk)"
  participant DC as "DirectCallRuntime"

  C->>S: "POST /agents/:agent_id/messages + Idempotency-Key"
  S->>S: "idempotencyKey() 校验 (server.ts:311,886-896)"
  S->>ST: "enqueueMessage: 幂等重放检查 (store.ts:183-200)"
  ST-->>S: "409 MESSAGE_REQUEST_KEY_CONFLICT (store.ts:189-191)"
  ST->>ST: "写 messages + pending_messages + READY Run (store.ts:208-235)"
  S->>AR: "kick(agentId) (server.ts:325)"
  S-->>C: "202 (server.ts:326)"
  AR->>AR: "#run: 单 Agent 互斥锁, readyRunForAgent (runtime.ts:521-525)"
  AR->>ST: "#maybeAutomaticCompaction (runtime.ts:526,278)"
  AR->>ST: "withContextPreparationLock: beginStep + prepareAgentAttempt + startModelAttempt (runtime.ts:536-554)"
  AR->>AI: "streamText (runtime.ts:636-643)"
  AI-->>AR: "stream parts: text/reasoning/tool-call (runtime.ts:644-678)"
  AR->>EB: "publish stream.delta (runtime.ts:653-662)"
  AR->>ST: "persistCall: 完整 Tool block 创建 Call (runtime.ts:589-597, #createCall 794)"
  AR->>DC: "kick(callId) (runtime.ts:597; direct-call-runtime.ts:115)"
  AR->>ST: "finalizeToolOrdinals: 不完整 block 保留 ordinal 账本 (runtime.ts:608-620)"
  AR->>ST: "step 完成 -> yieldStepIfReady (store.ts:1358)"
  ST->>EB: "entity.changed 发布 (store.ts:5233-5238)"
```

异步与错误路径：Provider 失败按 `provider_retry|fallback` 计划重试（runtime.ts:577-586）；reactive compaction 每 Step 至多一次（store.ts:2837, 3401）；`auto_approve` 创建 `WAITING_REVIEW` Call 与 Auto Review Attempt（runtime.ts:831；store.ts:960-961），仅 `approve` 进入 `QUEUED`。

### 2.3 `POST /api/v1/calls`（Direct Call）

```mermaid
sequenceDiagram
  participant C as "客户端"
  participant S as "Fastify (server.ts:616-626)"
  participant DC as "DirectCallRuntime (direct-call-runtime.ts)"
  participant RG as "CapabilityRegistry"
  participant ST as "LensStore"
  participant W as "Worker 子进程 (worker.ts)"

  C->>S: "POST /api/v1/calls + Idempotency-Key + {capability_id, arguments}"
  S->>S: "idempotencyKey() (server.ts:617)"
  S->>DC: "create() (direct-call-runtime.ts:81)"
  DC->>DC: "wire-request-v1 摘要 (direct-call-runtime.ts:88-93)"
  DC->>ST: "directCallReplay 幂等重放 (direct-call-runtime.ts:94-95)"
  DC->>RG: "resolve + validateArguments (direct-call-runtime.ts:96-97)"
  DC->>DC: "effectScope = staticEffectScope ?? 'full' (direct-call-runtime.ts:98)"
  DC->>ST: "createDirectCall: WAITING_USER/QUEUED + concurrency 分析 (direct-call-runtime.ts:100-109)"
  ST-->>S: "CallSummary"
  S-->>C: "202 (server.ts:625)"
  DC->>DC: "kick: 并发限制 + claim 冲突检查 (direct-call-runtime.ts:115-140)"
  DC->>W: "spawn 子进程 (worker.ts:30-60)"
  W-->>DC: "stdout/stderr 受 outputLimitBytes 限制 (worker.ts:66)"
  DC->>ST: "completeCall -> Result + Artifact (store.ts:2094)"
```

注意：该链**不经过 Policy**（`command_run` 等命令能力可直接被已授权客户端调用），见 S1。

### 2.4 `GET /api/v1/events`（SSE 握手）

```mermaid
sequenceDiagram
  participant C as "客户端"
  participant S as "Fastify (server.ts:898-925)"
  participant EB as "EventBus (event-bus.ts)"
  participant ST as "LensStore"

  C->>S: "GET /api/v1/events (Access 已通过, 无 Schema 校验)"
  S->>EB: "subscribe(clientId) (server.ts:904; event-bus.ts:87-117)"
  EB->>EB: "互斥临界区: 注册订阅 + sequence 1 = subscription.ready (event-bus.ts:88-107)"
  S-->>C: "200 text/event-stream 头 (server.ts:906-911)"
  EB-->>S: "subscription.ready 事件 (server.ts:916-919)"
  S-->>C: "id: instance_epoch:subscription_id:sequence (server.ts:918)"
  C->>C: "收到 ready 后另行 GET /api/v1/snapshot (02:251)"
  C->>ST: "GET /api/v1/snapshot (server.ts:188-200)"
  loop "业务事件/心跳"
    EB-->>C: "entity.changed / stream.delta / runtime.notice/heartbeat (event-bus.ts:127-160)"
  end
  alt "缓冲达到 maxBufferedEvents/maxBufferedBytes"
    EB->>S: "snapshot_required 后关闭 (event-bus.ts:147-160)"
  end
  alt "pair 变更吊销客户端"
    S->>EB: "events.closeClient(clientId) (launch.ts:95-102; event-bus.ts:119-125)"
  end
```

### 2.5 `POST /api/v1/agents/:agent_id/context/compact`（同步 Compaction）

```mermaid
flowchart TD
  A["POST .../context/compact<br/>(server.ts:573-582)"] --> B["AgentRuntime.compact (runtime.ts:143)"]
  B --> C{"manualCompactionSource<br/>有变化? (runtime.ts:160)"}
  C -- "否" --> D["200 changed=false (runtime.ts:161-170)"]
  C -- "是" --> E["prepareManualCompactionAttempt<br/>(runtime.ts:174-184)"]
  E --> F["#runCompactionOperation (runtime.ts:396)"]
  F --> G["resolveLanguageModel + streamModel (runtime.ts:432-440)"]
  G --> H["store.completeCompactionAttempt<br/>summary + usage (runtime.ts:450-455)"]
  H --> I["store.commitManualCompaction (runtime.ts:190-197)"]
  I --> J["200 成功"]
  F -- "失败" --> K["throw COMPACTION_FAILED 502 (runtime.ts:198-200)"]
  K --> L["store.failStepPreparation / failOperationModelAttempt (runtime.ts:418-422, 557-563)"]
  L --> M["终结当前 READY Run; 保留 PendingMessage 与 Step pending 标记 (AGENTS.md)"]
```

### 2.6 `GET /api/v1/artifacts/:artifact_id`（Range / ETag）

```mermaid
flowchart TD
  A["GET /artifacts/:artifact_id (server.ts:656)"] --> B["store.artifactFile (store.ts:2281-2294)"]
  B --> C{"Range header?"}
  C -- "无" --> D["200 + Content-Length + ETag + Accept-Ranges (server.ts:670-675)"]
  C -- "数组/多区间" --> E["416 RANGE_NOT_SATISFIABLE (server.ts:661-663)"]
  C -- "单值" --> F["parseByteRange (server.ts:947-961)"]
  F -- "非法" --> G["416 + Content-Range: bytes */N (server.ts:666-668)"]
  F -- "合法" --> H["206 + Content-Range + 局部 stream (server.ts:677-681)"]
  D --> I["createReadStream(artifact.path) (server.ts:675)"]
  H --> I
```

### 2.7 错误 / 超时 / 断连路径小结

| 场景 | 路径 | 证据 |
|---|---|---|
| Schema/校验失败 | `setErrorHandler` → 400 `SCHEMA_INVALID`（issue_count 计数） | server.ts:734-740 |
| 领域错误 | `lensError` → 按 `httpStatus` 返回稳定 code | server.ts:729-733；contracts/src/errors.ts |
| 未知异常/超限 body | 500 `INTERNAL_ERROR` | server.ts:742（D2） |
| 未匹配路径/方法 | Fastify 默认裸 404/405 | 无 `setNotFoundHandler`（D3） |
| SSE 断连 | `request.raw.once('close')` → abort → `subscription.close()` → `reply.raw.end()` | server.ts:912-924 |
| SSE 缓冲满 | `snapshot_required` 后删除订阅、关闭连接 | event-bus.ts:147-160 |
| Provider 超时/失败 | 按 retry/fallback 计划；Auto Review 失败置 `review_error_code` | runtime.ts:459-469；02A:1038 |
| Worker 超时/取消 | `setTimeout` + 进程树 `taskkill /T`（Windows）/ `process.kill(-pid)`（POSIX） | worker.ts:56-130 |
| 客户端吊销 | pair 变更 → `closeClient` 关闭该客户端全部 SSE 订阅 | launch.ts:95-102；event-bus.ts:119-125 |

---

## 3. 模块依赖

### 3.1 依赖方向

```mermaid
flowchart TD
  E["apps/lens/src/entry/node.ts / bun.ts"] --> L["apps/lens/src/launch.ts (launch.ts:30)"]
  L --> S["apps/server/src/http/server.ts"]
  L --> M["apps/server/src/modules/* (pair-store, runtime, store, plugins, ...)"]
  S --> C["packages/contracts (相对导入 ../../../../../packages/contracts/src/index.js)"]
  M --> C
  PS["packages/plugin-sdk (重导出 contracts 类型, index.ts:1-3)"] --> C
  PL["插件目录 plugins/* (外部)"] --> PS
  C --> TB["@sinclair/typebox + fastify + better-sqlite3 + ai sdk (根 package.json)"]
  S --> DB["SQLite (WAL, 唯一 Store Adapter, database.ts:8-28)"]
  M --> W["Worker 子进程 (唯一子进程 Adapter, worker.ts)"]
```

### 3.2 依赖与边界审计

| 项 | 事实 | 证据 | 与文档一致性 |
|---|---|---|---|
| 包结构 | 全仓只有 1 个 `package.json`（根）；`apps/*`、`packages/*` 无独立 manifest | `rg --files -g package.json` 仅根 1 个 | 与文档"pnpm monorepo"多包表述不一致（D14） |
| `apps/lens → apps/server` | 直接相对导入 `../../server/src/...`（HTTP + 全部 modules） | launch.ts:10-22 | 与 01 Port 边界表述不一致（D13/D14） |
| `packages/plugin-sdk → contracts` | 重导出 `../../contracts/src/index.js` 类型 | plugin-sdk/src/index.ts:1-3 | 无独立包边界（D14） |
| Port 实际使用 | `AccessPort`（server.ts:128-137）、`ExecutionRegistryPort` 实际被消费；`StorePort/ConfigPort/EventPort/BusinessRequest` 仅定义无消费 | contracts/src/ports.ts:1-10；rg 无命中 | 部分未落地（D13） |
| Store 唯一 SQLite Adapter | 所有 SQL 集中在 store.ts + database.ts | database.ts:8-28；AGENTS.md 代码规则 | 已确认一致 |
| Execution 唯一子进程 Adapter | Worker 仅在 execution/worker.ts 创建 | worker.ts:40 | 已确认一致 |
| 循环依赖 | 未发现 import 环（apps/server 与 packages 均不反向导入 apps/lens） | 全仓 import 扫描 | 已确认 |
| 插件替换 Port | 插件可替换 AccessPort，incompatible 必须声明 deviations，重复替换报 `PLUGIN_LOAD_FAILED` | plugins/runtime.ts:218-234 | 已确认一致；Snapshot/Health 暴露 `access_contract`（server.ts:184,198） |
| 代码存在但文档未覆盖 | `closeClient` 吊销（launch.ts:101）、保留字段 Hook（server.ts:148-156）、cursor checksum（server.ts:826）、artifact 文件随 Task purge 删除（server.ts:300-303） | 上述行 | 部分为文档未明说的实现细节 |

---

## 4. 安全审计

风险分级：高 = 需要决策或补偿控制；中 = 建议修复；低 = 防御性改进。

### 4.1 认证与客户端白名单（`CLIENT_UNVERIFIED` 判定路径）

- 判定链：`onRequest`（server.ts:127-146）→ `identifyClient` 解析 `x-lens-client-kind` 等头（client-identity.ts:58-84）→ `pair.authorize`（pair-store.ts:76-87）。`isVerified !== true` 时抛 403 `CLIENT_UNVERIFIED`；未知客户端**先追加未验证记录再拒绝**（pair-store.ts:84）。
- 正面：每次请求都重读磁盘 pair 文件并与缓存 digest 比对（pair-store.ts:78-81），热更新 50ms 防抖（pair-store.ts:101-110）；吊销即刻关闭对应 SSE（launch.ts:95-102）。
- **中**（S13）：无速率限制。攻击者可无限伪造指纹/硬件 ID 触发 403 并追加记录，直到 pair 文件达到 4096 条/1 MiB 上限（pair-store.ts:25-26,131-133），形成可用性面。建议：对未知 client_id 追加频率限流、记录容量告警。
- 机制定位：这是设备白名单而非强认证（AGENTS.md 硬约束），本报告不再展开。

### 4.2 越权 / IDOR（跨 Task/Agent 访问）

- 对象 Route 均以 `Id` 参数（1-128 `[A-Za-z0-9._:-]`）查询，Store 层直接按 ID 定位（如 `taskDetail`、`agentDetail`、`callDetail`），**未发现按 `client_id` 归属过滤**（如 server.ts:255-257, 307-309, 627-629）。客户端一旦通过设备白名单，即对全部 Task/Agent/Call 数据可见。
- 结论：这是白名单模型的既定结果（02:54"设备白名单，不是强身份认证"），但**无对象级 ACL**。若未来多用户共享 LAN，将直接暴露全部数据。风险等级：**中（设计内，需明确边界）**。建议：文档明示"单用户/单设备域"，或按 client_id 增加可选归属过滤。

### 4.3 注入面

| 面 | 评估 | 证据 | 风险 |
|---|---|---|---|
| SQL 注入 | 全部查询参数化（`prepare().run(params)`），未发现字符串拼接 SQL | store.ts 全量检索（如 3890-3927） | 低（已确认） |
| 路径遍历（config/artifact） | `withinWorkspace` 用 `realpath` + 逐级 ENOENT 回溯校验，拒绝解析到 root 外的路径 | capability/core.ts:345-368；`CALL_ARGUMENTS_INVALID` 422 | 低（已确认） |
| artifact 下载路径 | `artifactFile` 直接返回 DB 中 `file_path`（store.ts:2287-2293），未在 handler 内再做 `withinWorkspace`；文件写入路径由 Worker/artifact-coordinator 控制 | server.ts:656-682 | 低（推测：若 DB 被篡改则风险上升） |
| Config 原子写入 | 临时文件 + `rename` 原子替换（runtime.ts:172-176）；`expected_file_digest` CAS（runtime.ts:163-165） | 符合 02A:657 | 低（已确认） |
| Header 注入（artifact media_type） | `reply.type(artifact.mediaType)` 未净化（server.ts:672）；`media_type` 来源为 Worker 返回/DB | 02A:1021 | 低（推测，见 V6） |
| Command 执行 | `command_run` 能力：`command/args/cwd/env` 显式参数，无 shell 拼接（capability/core.ts:144-158）；但**不经 Policy** 可直接被客户端调用 | direct-call-runtime.ts:96-109 | 见 S1 |

### 4.4 敏感字段泄露（secret 是否只返回环境变量引用）

- 配置 Schema 中 `ProviderSchema.options = Intersect[{apiKey?: SecretReference}, Record<string, unknown>]`（schema.ts:30-33）：只有名为 `apiKey` 的字段被约束为 `{env, optional}`，**其余任意 options 字段可携带明文值**。
- `GET /api/v1/config` 返回 `ConfigDocument.content`（≤2 MiB 时即配置文件原文，runtime.ts:83-95），任何已授权客户端可读全部配置，包括上述潜在明文 secret。
- 风险等级：**中**（S4）。建议：options 改为逐字段白名单 + `SecretReference` 强制；或 GET /config 对含 secret 字段返回脱敏视图。

### 4.5 请求大小 / 限流 / 分页滥用面

- `bodyLimit` 4 MiB（server.ts:107），超限 → 500 而非 413（D2）；config `maxLength: 2097152` 是字符数（多字节字符可突破 2 MiB 字节上限，D5）。
- 分页全量加载：历史 Route 先取全量行再内存 slice（store.ts:2244-2256；server.ts:802-807），`limit` 最大 `min(500, pageSizeMax)`（server.ts:783-790）。大数据集合下内存随行数线性增长——**中**（S5）。
- `cursor` 上限 4096 且带 checksum/filter_digest 绑定（server.ts:44, 792-803），可防篡改——正面。
- 无 IP/客户端级速率限制（S13）。

### 4.6 错误信息泄露

- `lensError` 使用 `safeMessage`（server.ts:731）；未知异常只返回固定 `INTERNAL_ERROR` 文案，不带堆栈（server.ts:742）——正面。
- 例外：`CONFIG_INVALID` details 含 `issue_count`，validate 返回 `errors` 数组含 path/message（runtime.ts:148-152），属契约设计，非泄露。
- 404/405 裸响应（D3）信息量低但格式不一致，会破坏客户端统一解析——**低**（S3）。

### 4.7 监听绑定 / TLS / CORS

- 绑定地址/端口来自 `config.listen`（schema.ts:49-51），默认 loopback 与否取决于配置文件；TLS 由 `tls.enabled/certFile/keyFile` 决定，代码 `https` option（server.ts:108），无静默 HTTP 回退（AGENTS.md 硬约束；02:147）。
- 未发现 CORS 中间件或 `Access-Control-*` 响应头：浏览器跨源读取默认被阻止——正面；但对 native 客户端无影响。
- `request.ip` 依赖 Fastify 默认（不信任代理头），`remoteAddress` 进入 `TrustedIngress`（server.ts:144）。

### 4.8 风险汇总

| # | 风险 | 等级 | 证据 | 建议 |
|---|---|---|---|---|
| S1 | Direct Call `command_run` 绕过 Policy：任意已授权客户端可 `POST /api/v1/calls` 全权限执行命令 | 高（设计内） | direct-call-runtime.ts:96-109；capability/core.ts:135-159 | 文档明示权限面；按 client_id/能力白名单二次门控；默认 `command_run` 仅 LAN/受信设备 |
| S2 | 超限请求 413 缺失 → 500（D2） | 中 | server.ts:107,742 | 在 errorHandler 识别 `FST_ERR_CTP_BODY_TOO_LARGE` → 413 `REQUEST_TOO_LARGE` |
| S3 | 404/405 非 ErrorEnvelope（D3） | 低 | 无 setNotFoundHandler | 注册 `setNotFoundHandler`/方法限制，返回统一 Envelope |
| S4 | Config options 明文 secret + GET 全文返回（D5/D11 相关） | 中 | schema.ts:30-33；runtime.ts:83-95；server.ts:209 | options 白名单/SecretReference；GET 脱敏 |
| S5 | 分页全量内存加载 + offset（D10） | 中 | store.ts:2244-2256；server.ts:802-807 | SQL keyset + 同一只读事务 |
| S6 | Auto Review 输入仅内存，重启后 `WAITING_REVIEW` 可能永久卡住 | 中（推测） | runtime.ts:91,878-897；store.ts:960-961 | reviewInput 持久化或恢复时终止 WAITING_REVIEW |
| S7 | Snapshot 无 metadata 锁，摘要与 SQLite 状态可能瞬时不一致（D8） | 中（低概率） | server.ts:188-199 | 按 02:212 固定锁顺序读取 |
| S8 | SSE `Last-Event-ID`/query 未校验（D1） | 低 | server.ts:202 | 补 headers/query Schema |
| S9 | `purge_after` 非严格 RFC3339 UTC（D7） | 低 | server.ts:286 | 加 `Z$` pattern |
| S10 | `title/name` 字符数替代 UTF-8 字节上限（D6） | 低 | server.ts:51-53 | 注册 `maxUtf8Bytes` keyword |
| S11 | artifact `media_type` 未净化直入响应头 | 低（推测） | server.ts:672 | 白名单或 `encodeURIComponent`；V6 验证 |
| S12 | 无速率限制 → pair 文件 append 滥用（S13） | 中 | pair-store.ts:119-133 | 未知 client 限流 + 容量告警 |
| S13 | 无对象级 ACL（跨 Task/Agent 全可见） | 中（设计内） | server.ts:255-257,307-309,627-629 | 文档明示单用户域；如需多用户再加归属过滤 |

---

## 5. 待运行验证（V1-V7）

以下各项需要动态验证，本任务按约束未执行：

| # | 验证点 | 预期/疑问 | 关联差异 |
|---|---|---|---|
| V1 | 发送 >4 MiB 请求体，确认实际响应 | 预期 500 `INTERNAL_ERROR`（与 02A:1034 的 413 不符） | D2 |
| V2 | 缺 Idempotency-Key 且 body 无效（如空 text），确认返回码顺序 | 预期 400 `SCHEMA_INVALID` 而非 428 | D4 |
| V3 | 重启后存在 `WAITING_REVIEW` Call，观察是否卡死 | `#runAutoReview` 唯一入口是 `#createCall`（runtime.ts:880），`#reviewInputs` 仅存内存（runtime.ts:91,879）；重启后无恢复路径，Call 预期永久 `WAITING_REVIEW`（只能手动 reject/cancel，approve 只接受 `WAITING_USER`，02A:1017）；若同进程内 reviewInput 丢失，`runtime.ts:897` 抛 TypeError 被外层空 catch（runtime.ts:968-970）吞掉 | S6 |
| V4 | ModelAttempt `budget_verified=false, decision='proceed'` 常量对 Provider cache/预算的真实影响 | 文档要求真实 budget 计划 | D12 |
| V5 | 磁盘 config >2 MiB 时 `GET /api/v1/config` 与 reload 的内存峰值 | 预期整读（runtime.ts:181-188）峰值 >2 MiB | D11 |
| V6 | artifact `media_type` 含 CRLF 时响应头行为 | 验证 Fastify 是否转义/拒绝，确认 header 注入面 | S11 |
| V7 | SSE 缓冲超限时 `snapshot_required` wire frame 的实际字节与关闭时序 | 验证 02:282 契约 | D1 |

---

## 6. 自查清单

- [x] 全部 Route 与行号来自实际文件读取（server.ts 961 行逐段复核；store.ts 关键方法、runtime.ts、config、direct-call、pair-store、event-bus 等已抽样核对）。
- [x] 无编造 Route：55 条 `/api/v1` + 2 条 health 与 `rg -n "app.(get|post|put|patch|delete)"` 输出及 02A 第 4-11 节 Route 表逐条比对，含 `approve/reject/cancel` 三条（server.ts:630 循环）。
- [x] 文档/代码差异已全部列出（D1-D14），每项含契约位置与代码位置；无法静态确认的已标"推测"并归入 V 清单。
- [x] Mermaid 图全部独立成块、节点文字加引号、无未引号括号（图内用 `<br/>` 与全角括号，语法可渲染）。
- [x] 安全审计每项含风险等级、证据位置与修复建议；结论标注"已确认/与文档不一致/推测"。
- [x] 未启动服务、未运行构建/测试；需要动态验证的点只列入第 5 节。
