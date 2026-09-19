# Lens Core 2026-09-01 完整重写实现记录

## 1. 状态与边界

本文记录 2026-09-01 完整重写后的实际代码。它面向维护者和后续 AI 重构，所有行为结论以本文列出的源码、直接 SQLite Schema、配置和运行结果为依据。

- 重写参考 revision `016af7f6d29df3360ead85427ebfbac429326b74` 的流程、合同和架构组成，但源码为重新实现。
- 当前版本不读取旧数据库，不运行 migration，不保留 wire 或存储兼容层。
- 当前阶段没有测试套件。验证使用仓库脚本和临时受控进程，不把静态门禁描述为外部系统证明。
- `docs/architecture/` 仍是设计和验收参考。与当前源码冲突时，本文件只记录源码实际行为。

## 2. 代码规模与所有权

当前生产 TypeScript 共 49 个文件、约 8,500 行，分为五个所有权区域。

| 区域 | 当前职责 | 主要入口 |
|---|---|---|
| `apps/lens/src/core` | Composition root、Access、通用 codec 和错误 | `host.ts`、`access.ts`、`codec.ts` |
| `apps/lens/src/http` | 118 个实际注册 Route、请求 Schema、OpenAPI、SSE、Artifact 下载 | `server.ts` |
| `apps/lens/src/store` | 唯一 SQLite Adapter、直接 Schema、事务、Recovery、分页和 Event Log | `schema.ts`、`store.ts`、`database.ts`、`event-log.ts` |
| `apps/lens/src/runtime` | Agent、Context、Model、Policy、Scheduler、Call、Result、Artifact 和 ProjectRuntime | `agent.ts`、`context.ts`、`calls.ts`、`projects.ts` |
| `apps/lens/src/adapters` | Executor gRPC、MCP request-scoped HTTP、LSP stdio | `executor.ts`、`mcp.ts`、`lsp.ts` |
| `apps/execution` | 普通子进程和 LSP frame 进程控制 | `process.ts`、`lsp-process.ts` |
| `apps/executor` | Workspace 文件边界和独立 gRPC Executor | `main.ts`、`filesystem.ts` |
| `packages/contracts` | 无 I/O 的共享只读合同和 Port version | `domain.ts`、`capability.ts`、`model.ts`、`adapter.ts`、`ports.ts` |

`apps/lens/src/core/host.ts` 是唯一装配点。启动顺序为：

```text
Config -> Adapter target/manifests -> PairStore -> EventLog -> SQLite/Store
       -> Recovery -> default Project -> Executor health -> Scheduler
       -> ArtifactStore -> ModelGateway -> AutoReviewer -> LSP/MCP discovery
       -> ProjectRuntimes -> Fastify -> pair/config watchers -> retention timer
```

关闭顺序先停止 HTTP ingress，再停止 watcher 和维护任务，等待 ProjectRuntime 中的 Agent/Call 收敛，随后关闭 Scheduler、EventBus、LSP、Executor、Observability 和 Store。

## 3. 直接 SQLite Schema

`apps/lens/src/store/schema.ts` 在空库上直接创建 28 张表。`apps/lens/src/store/database.ts` 固定启用 `foreign_keys`、WAL、`synchronous=NORMAL` 和 5 秒 busy timeout。

| 分组 | 表 |
|---|---|
| 实例与导航 | `instance`、`projects`、`workspaces`、`workspace_paths`、`tasks`、`sessions` |
| Agent 执行 | `agents`、`messages`、`pending_messages`、`runs`、`steps`、`model_attempts` |
| Attempt 与 Call | `attempt_capabilities`、`attempt_tool_ordinals`、`call_partitions`、`calls`、`results` |
| 内容 | `artifacts`、`result_artifacts`、`context_turn_groups`、`context_items`、`context_overrides`、`projection_decisions` |
| 控制与恢复 | `capability_assignments`、`capability_loads`、`agent_plans`、`ingress_requests`、`side_effect_ledgers` |

关键数据库不变量：

- 每个 Project 最多一个默认 Workspace。
- 每个 Agent 最多一个非终态 Run。
- 每个 Attempt 的 `call_ordinal` 唯一；Provider Call ID 在同一 Attempt 内唯一。
- 每个 Call 最多一个 Result。
- Artifact identity 由 Project、SHA-256、名称和 media type 决定；文件路径另有索引。
- Call 保存独立 `revision`，用户决策和 answer 使用 revision CAS。
- `Store.#write` 包围单个同步 SQLite transaction；成功后只递增一次 `instance.state_revision`，然后追加可选 Event Log 并发布 RuntimeEvent。

不存在 Store transaction 内网络、Provider、MCP、LSP、Executor 或大文件操作。Artifact 文件先写入稳定路径，SQLite 只保存 metadata 和引用。

## 4. HTTP 与 Access

`apps/lens/src/http/server.ts` 使用 Fastify。116 个静态/模板声明展开动态 Call decision 后实际注册 118 个 Route，其中 health Route 不经过 Access。

所有 `/api/v1/*` 请求执行：

```text
readiness -> PairStore.authorize -> resolve Project -> load ProjectRuntime
          -> reject reserved fields -> Route schema -> handler
```

原生客户端提交 MAC 与 hardware ID；浏览器提交 fingerprint。`PairStore` 将未知身份有界写入 pair 文件，只有 `isVerified=true` 才创建 `TrustedIngress`。pair 热撤销会关闭该 client 的现有 SSE subscription。

普通成功响应为 `{ data, meta? }`，普通错误为 `{ error: { code, message, details }, request_id? }`。OpenAPI 由同一个 Route 声明集合在运行时生成。Session、Message、Direct Call 和 Subagent ingress 使用 `(client_id, Idempotency-Key)` 持久 replay；同 key 不同 digest 返回冲突。

Artifact 下载是例外：完整内容返回 `200`、`Content-Length`、`Accept-Ranges` 和带引号的 SHA-256 `ETag`；单一合法 `Range` 返回 `206` 和 `Content-Range`；无效或多 Range 返回 `416 RANGE_NOT_SATISFIABLE`。

## 5. Agent 主工作流

Message 入队事务同时创建 Message、PendingMessage 和 READY Run；同一 Agent 已有 live Run 时，新 Message 合并到该 Run 的有序目标 ID。

```text
READY Run
  -> claimRun: RUNNING Run + RUNNING Step + OPEN TurnGroup
  -> ContextEngine.prepare
  -> Automatic Compaction when safe estimate exceeds input limit
  -> consume claimed PendingMessage set
  -> create/start ModelAttempt
  -> Provider stream
  -> no tools: append Assistant Message, finish Step/Run
  -> tools: persist blocks/ordinals, create partitions/Calls
            execute Calls, Yield Results by call_ordinal
            continue same Run with next Step
```

一个 Run 的 `goal_message_ids` 是有序去重数组。快速连续消息进入同一 live Run，并在后续 Step 消费。普通模型失败终结当前 Run；已经到达的新 PendingMessage 会得到新的 READY Run。Automatic Compaction 失败以 `COMPACTION_FAILED` 终结当前 Run并保留 PendingMessage，只有显式 `/agents/:agent_id/retry` 创建新 Run。

Subagent 与 Root Agent 共用 `agents` 表。`parent_agent_id` 决定层级，查询生成 `is_subagent` 和 `subagent_list`。Subagent 可以从来源 Context 执行 `full`、`compact` 或 `none` fork；只有 initial prompt、没有 initial Message 时仍创建 `initial_step_pending=true` 的 READY Run。

## 6. Context、Override、Projection 与 Fork

Full Context 由 `context_turn_groups` 和有序 `context_items` 表示。Context Build 顺序固定为：

```text
visible items after latest Compaction boundary
  -> Context Override
  -> loaded Skill prompt
  -> Model Harness system prompt
  -> token estimate
  -> tool result budget -> snip -> microcompact -> context collapse
```

本地 projection 只生成本次 Prepared Context 和 `projection_decisions`，不修改持久正文。LLM Compaction 追加 summary ContextItem，并锁定 boundary 前的 ContextItem。Context Fork 只复制最近 Compaction boundary 之后、截至完整 TurnGroup 的可见 Context；跨 Agent Message 会复制正文，Result 引用保持引用。

所有可编辑 Context mutation 使用 Agent `context_revision` 或对象 revision CAS。Preview、manual Compaction、projection reset、visibility、reorder、Fork 和 Result Include 都读取相同 revision 语义。

## 7. Provider、Profile 与 Capability

`AiModelGateway` 是唯一 AI SDK 使用点，支持 `@ai-sdk/openai`、`@ai-sdk/anthropic` 和 `@ai-sdk/openai-compatible`。Model Reference 固定为 `provider/model`。每个请求使用 resolved Model Harness Profile、reasoning effort 和 `maxRetries=0`；Harness 自己按 Runtime Role 的 routing 创建独立 retry/fallback ModelAttempt。

Capability Registry 在注册时验证 AdapterManifest、input schema 和可选 output schema。Agent 分别保存 Assignment 和 Loaded 集合；ModelAttempt 固化当次 schema manifest。`capability_search` 加载 deferred Capability，只影响下一个 eligible Attempt。

当前核心 Capability 来自三处：

- Kernel：Capability search、hosted PTC、echo、plan/todo、ask_user、compact、Subagent 和 slash command。
- Executor：read/write/edit/glob/grep、terminal、Git、internet search 和 file manager。
- 配置发现：MCP tools、LSP request 和 Workspace `.agents/skills/*/SKILL.md`。

## 8. Policy、Scheduler、Call 与 Result

Policy 值为 `read_only|workspace_write|external|ask|auto_approve|full_access`。`ask` 进入 `WAITING/user_input`；`auto_approve` 进入 `WAITING/policy_review`，AutoReviewer 只返回批准或升级，不创建 ModelAttempt。`full_access` 仍只对已分配 Capability 生效。

LLM Tool block 只有完整结构化输入才能创建 Call。原始 `call_ordinal` 持久化在 Attempt 账本。Scheduler 同时限制实例、Adapter、Step 槽，并用读写 Resource Claim 阻止冲突；Claim admission 和 `QUEUED -> RUNNING` 在同一个进程内临界区执行。

Call 状态机为：

```text
WAITING(policy_review|user_input) -> QUEUED -> RUNNING -> TERMINAL
WAITING|QUEUED|RUNNING -> TERMINAL(cancelled)
```

用户 approve/reject/cancel/answer 必须提交当前 Call revision。`ask_user` 不能用 approve；answer 后重新排队并通过同一 Adapter 路径产生 Result。运行中的有副作用 Call 被取消或 Recovery 中断时设置 `outcome_unknown=true`。

Result normalizer执行总 byte budget；超限 content 变为 `null` 并设置 `truncated=true`。LLM-owned Calls 全部终态后按 `call_ordinal` 把 Result 加入 Context。失败 Call 也是正常 Result，不单独终结整个 Run。

## 9. MCP、LSP、Executor 与进程

MCP Client 使用 request-scoped HTTP POST，支持 JSON 和 request-scoped SSE response、`tools/list` cursor、JSON-RPC request ID、协议 metadata、文本/结构化内容、resource link、image/audio/resource Artifact 和 outputSchema。`input_required` 将 prompt 与 opaque `requestState` 放进 WAITING Call；answer 后使用新 request ID 和已收集 response 重发 `tools/call`。

LSP 以 `(server, project path, session)` 复用普通子进程。首次请求完成 `initialize -> initialized`，只允许显式 method 集合并验证所有 file URI 在 Workspace 内。AbortSignal 发送 `$/cancelRequest`；frame/header/buffer 超限终结 session；close 执行 `shutdown -> exit` 后终止进程。

Executor 是独立 gRPC 进程。`proto/executor.proto` 定义 14 个 RPC。WorkspaceFiles 负责 realpath containment，Execution 负责无 shell 子进程、显式环境、timeout、取消、stdout/stderr 限制和 Windows process tree 终止。它不承诺 OS Sandbox。

## 10. SSE、Recovery 与维护

EventBus 为每个 client/project 建立有界队列。SSE 先订阅，再发送 `subscription.ready`，之后发送 `entity.changed`、`attention.required`、`config.changed` 和 heartbeat。每个 envelope 携带 sequence、subscription ID、instance epoch、state revision 和 metadata revision。缓冲溢出发送 `snapshot.required` 并关闭。

启动 Recovery 扫描 PREPARED/RUNNING ModelAttempt、非终态 Agent workflow Call、Step 和 Run。RUNNING Call 形成 `interrupted` Result；未执行 Call 形成 `cancelled` Result；存在 Call 的中断 Step 追加 Side-Effect Ledger。系统不重新派发已开始的副作用。

ProjectRuntime 按 Project 懒创建，默认 Project 固定常驻，其他无活动对象的 runtime 在 30 分钟闲置后关闭。`historyRetention=after_days` 每小时先完整收集 Project ID，再逐 Project purge，避免写入使分页 cursor 失效。

## 11. 2026-09-01 运行证据

验证环境为 Windows x64、Node.js 24、loopback HTTP、独立 Executor、受控 OpenAI-compatible Provider、受控 MCP HTTP Server 和受控 LSP stdio Server。

已实际验证：

- 118 Route 注册与 OpenAPI 关键状态码。
- native/browser pair、SSE ready/overflow、pair 热撤销。
- 两条快速消息合并为一个 Run、顺序 Step 和有序目标 Message。
- initial-only Subagent、full/compact/none Context、manual/automatic Compaction 和 Context Fork。
- ordinary model failure 后新 PendingMessage 接续。
- Automatic Compaction failure 保留 PendingMessage并显式 retry 成功。
- deferred Capability 加载、full_access Workspace 外执行、ask_user attention/answer。
- parallel/serial Call、projection reset、Result 总预算 truncation。
- MCP 分页 discovery、tools/call、elicitation continuation、Artifact 和 outputSchema。
- LSP initialize、复用、取消、frame limit、shutdown。
- Artifact `200/206/416`、ETag、Result Include Context CAS。
- 主动取消、进程崩溃 Recovery、优雅 shutdown/restart。

未声称验证：真实云 Provider 凭据、真实第三方 MCP/LSP、LAN/TLS、Linux、macOS、Bun、性能和长期压力。当前阶段按用户要求没有新增测试套件。

## 12. 后续 AI 修改入口

| 修改目标 | 首先读取 | 必须同时检查 |
|---|---|---|
| Route 或 wire | `http/server.ts` | Store method、OpenAPI helpers、Access header、status code |
| 数据字段或状态 | `store/schema.ts`、`store/store.ts` | Recovery、Snapshot、Event Log rebuild；直接改新 Schema，不加 migration |
| Agent/Compaction | `runtime/agent.ts`、`runtime/context.ts` | Pending consumption、Run retry、Attempt fencing、Context revision |
| Capability/Policy | `runtime/capabilities.ts`、`runtime/policy.ts` | manifest、Assignment/Loaded/Attempt manifest、Scheduler claim |
| Call 执行 | `runtime/calls.ts`、`runtime/scheduler.ts` | Result 唯一性、Call revision、cancel/recovery、lease release |
| Provider/PTC | `runtime/model.ts`、`runtime/profile.ts` | frozen request、ordinal、nested parent Call、retry/fallback |
| MCP/LSP | `adapters/mcp.ts`、`adapters/lsp.ts`、`execution/lsp-process.ts` | timeout、AbortSignal、output schema、continuation/frame |
| Executor/文件 | `adapters/executor.ts`、`apps/executor` | Workspace realpath、full_access、process tree、output limit |
| SSE/配置 | `runtime/events.ts`、`config/runtime.ts` | state/metadata revision、digest、hot/restart-only boundary |

修改完成后至少运行 `pnpm run typecheck`、`pnpm run lint`、`pnpm run build`、`pnpm run secret-scan` 和 `git diff --check`。运行行为改变时，再执行直接受影响的真实进程路径。
