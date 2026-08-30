# lens-core 当前代码架构证据索引

## 结论

这份索引和同目录的 `lens-core-current-architecture.html` 一起构成后续完整重构的当前代码基线。图用于阅读主边界；本文件保留其不能承载的模块、合同、数据与协议细节。

**事实**：当前实现是 TypeScript/ESM 模块化单体。`apps/lens/src/launch.ts` 装配进程级基础设施，`ProjectRuntimeManager` 以 Project 为粒度延迟构建运行时；SQLite 已提交状态由 `LensStore` 维护，`RuntimeEvent`/SSE/日志/指标是通知或派生面。

**基线**：Git `016af7f6d29df3360ead85427ebfbac429326b74`（`016af7f docs: update architecture and audit records`，2026-08-30 09:55:43 +0800）。此结论来自该工作树中的源码、合同、migration、`package.json` 和 `proto/executor.proto`，不是 `docs/architecture/` 的设计声明。

**运行时缺口**：本次没有启动 Server、Executor、Provider、MCP 或 LSP，也没有改动业务代码。下面的运行路径是源码可证明的控制流，不是一次真实外部服务联调的结果。

## 范围与读法

- 覆盖 `apps/` 的生产 TypeScript、`packages/contracts/`、`migrations/`、`proto/`、启动配置和脚本。
- 不把 `waste/`、`dist/`、`node_modules/` 或历史 Architecture 文档当成当前行为依据。
- `事实` 指向本仓库当前源文件；`推断` 是为重构分层而作的结构性归纳，不能替代接口合同。
- 图中的每个节点均有至多三个源码定位；本文件补足全部生产模块目录及主要对象群。

## 进程与启动

| 面 | 当前实现 | 证据 |
| --- | --- | --- |
| Node 入口 | `apps/lens/src/entry/node.ts` 调用共享 `launch()`；`pnpm run dev` 使用该入口，`pnpm start` 使用构建后入口。 | `package.json`; `apps/lens/src/entry/node.ts` |
| Bun 入口 | `apps/lens/src/entry/bun.ts` 是同一业务启动面的另一入口。 | `apps/lens/src/entry/bun.ts` |
| 启动装配 | `launch()` 加载 Config、Adapter Manifest、TLS、PairStore、EventBus、ExecutorClient、ProjectRegistry、ProjectRuntimeManager、Fastify Server，并启动监听。 | `apps/lens/src/launch.ts:38-188` |
| 默认 Project | 通过 ProjectRegistry 载入或 seed `project:default`；ready 后对默认 Project 预构建。 | `apps/lens/src/launch.ts:102-119`, `:139-170` |
| 关闭顺序 | 停止 config/pair/project watcher，关闭 HTTP ingress，停止 EventBus，关闭全部 Project runtime，再关闭 Executor 与日志 sink。 | `apps/lens/src/launch.ts:183-207` |
| 支持目标 | Manifest 平台选择仅接受 `windows-x64`、`linux-x64`、`darwin-x64`、`darwin-arm64`。 | `apps/lens/src/launch.ts:211-218`; `packages/contracts/src/adapter.ts:5-6` |

启动的进程级共享对象是 ConfigRuntime、PairStore、EventBus、ExecutorClient、ProjectRegistry、日志/指标/trace recorder，以及由 `ProjectRuntimeManager` 首次使用时创建的 SQLite、LensStore、ArtifactCoordinator、ContentAddressedStore、LspClientPool 和 MaintenanceController。

## 请求与 Project 路由

1. Fastify 在 `onRequest` 中生成/保留 correlation context，解析客户端标识，并由 `PairStore.authorize()` 进行设备白名单判断。
2. 请求选择的 `project_id` 经 `ProjectRuntimeManager.get()` 取得已缓存或新构建的 Project runtime。
3. Server 用 `AsyncLocalStorage` 的 `projectComponentsContext.run()` 将该 `BuiltComponents` 设为本次请求的依赖来源；既有 route handler 通过 getter 使用当前 Project 的 Store、Registry、DirectCallRuntime 与 AgentRuntime。
4. handler 对已提交 Store 状态做命令或读取；Store 提交后再发布 RuntimeEvent。Snapshot 和 SSE 从 Access Server 返回给客户端。

证据：`apps/server/src/http/server.ts:433-519`，其中身份识别在 `:484`、pair 授权在 `:485`、runtime 取得在 `:509`、上下文绑定在 `:519`。`apps/server/src/modules/project/context.ts` 定义 `projectComponentsContext` 和 `currentProjectComponents()`。

`apps/server/src/http/server.ts` 中以 `app.get/post/put/patch/delete` 形式声明了 118 条路由（该原始计数包含源码中的重复 health 声明，不能当作唯一 HTTP operation 数）。可按以下合同面分组：

- 健康、ready、Snapshot、SSE、OpenAPI：`/health/*`、`/api/v1/snapshot`、`/api/v1/events`、`/api/v1/openapi.json`。
- Config、Capability 与 Project/Workspace：`/api/v1/config*`、`/api/v1/capabilities*`、`/api/v1/projects*`。
- Task、Session、Agent、Message 和 PendingMessage：`/api/v1/tasks*`、`/sessions*`、`/agents*`、`/messages*`。
- Run、Step、ModelAttempt、Context、TurnGroup、Call、Result 和 Artifact：相应的 `/api/v1/<entity>*` 分页、详情和命令路由。
- Subagent、runtime diagnostics/logs/metrics/traces/operations、maintenance/storage：`/api/v1/agents/:agent_id/subagents*` 与 `/api/v1/runtime/*`。

完整路由字面量以 `apps/server/src/http/server.ts:552-1963` 为准；HTTP 线缆 Schema 由同文件 TypeBox 定义，OpenAPI 由 `apps/server/src/http/openapi.ts` 注册。

## 运行时所有权

| 范围 | 当前对象与职责 | 证据 |
| --- | --- | --- |
| 进程共享 | 原始 `LensStore`/SQLite、ArtifactCoordinator、ContentAddressedStore、LspClientPool、MaintenanceController 和恢复操作只创建一组。 | `apps/server/src/modules/project/runtime-manager.ts:58-81`, `:409-474` |
| Project 选择与缓存 | `ProjectRuntimeManager` 管理 `#cache`、`#building`、`#closing`，支持 single-flight build、background metadata refresh、idle eviction 与 closeAll。 | `runtime-manager.ts:265-408`, `:489-590` |
| Project 构建 | 建立 ProjectScoped Store、CapabilityRegistry、DirectCallRuntime、AgentRuntime 和 ProjectScopedEventBus；注册 core/MCP capability，并校验 Manifest。 | `runtime-manager.ts:82-198` |
| 运行时激活 | 对恢复后 READY Agent 执行 `kick()`，对已排队 Direct Call 执行 `kick()`。 | `runtime-manager.ts:532-545` |
| Project 事件 | ProjectScopedEventBus 为所有 publish/updateCommittedRevision 补充 project id，不让下游模块直接拿全局 Bus。 | `apps/server/src/modules/project/scoped-event-bus.ts` |

**推断（重构切割基准）**：ProjectRuntimeManager 是“进程资源”与“Project 资源”之间最关键的装配边界。拆分任何 Agent、Capability 或 Store 模块时，应保持这个工厂边界，而不是把共享 SQLite、LSP 或 maintenance 复制到每个 Project。

## Agent、Context 与模型路径

`AgentRuntime` 是 Project 内 Kernel 主循环。它的构造依赖为 ProjectScoped Store、ConfigRuntime、CapabilityRegistry、DirectCallRuntime、ProjectScoped EventPublisher、Project ID、ModelGateway、AgentOps 与 StructuredLog。见 `apps/server/src/modules/agent/runtime.ts:201-239`。

源码中的主要对象与转换如下：

- `PendingMessage`、Run、Step 和 ModelAttempt 在 Store 中维护；Run 状态为 `READY | RUNNING | WAITING | TERMINAL`，Step 为 `RUNNING | WAITING | TERMINAL`，ModelAttempt 为 `PREPARED | RUNNING | TERMINAL`。见 `packages/contracts/src/domain.ts:1-29`。
- Context 模块由 `builder.ts`、`projection.ts`、`universal-tel-tokenizer.ts` 组成。`prepareWorkContext()` 位于 `apps/server/src/modules/context/builder.ts:532`；投影和 token estimate 是本地计算面。
- `agent/ir.ts` 和 `agent/executive-runtime.ts` 生成 Agent IR、派生 executive/verification 诊断；它们不引入另一套持久化事实源。
- `model/compiler.ts` 组合 Agent Prompt、Provider-neutral request、tool descriptor 和能力指令；`model-profile.ts` 解析 profile 并冻结 Provider request。
- `model/cache-planner.ts`、`prompt-frame.ts`、`prompt-budget.ts` 计算 prompt 段、预算、cache metadata 与 fingerprint。
- `createModelGateway()` 在 `apps/server/src/modules/model/model-gateway.ts:92` 实现 `ModelGatewayPort`；其 `streamText()` 调用在 `:225`，Provider 构造覆盖 `@ai-sdk/openai`、`@ai-sdk/anthropic` 与 `@ai-sdk/openai-compatible`（`:287-305`）。

`packages/contracts/src/ports.ts:58-224` 定义冻结 Provider request、ModelGateway request/stream 以及流事件。模型流中携带 `text_delta`、`thinking_delta`、tool start/delta/end/call/result、stream end/error；运行时据完整 Tool block 形成后续 Call。

## Capability、Policy、调度与执行

Capability 类型为 `command | function | tool | mcp | skill | lsp`，其只读定义和 Adapter 输入输出位于 `packages/contracts/src/capability.ts:5-74`。

| 模块 | 当前职责 |
| --- | --- |
| `capability/registry.ts` | `CapabilityRegistry` 注册 definition、adapter、manifest，构建 catalog view，支持搜索与预算。`CapabilityRegistry` 定义于 `:25`。 |
| `capability/core.ts` | 注册核心 Capability，包括 subagent/用户问题等内核操作；入口 `registerCoreCapabilities()` 位于 `:93`。 |
| `capability/effects.ts` | 从 capability 输入分析 Effect scope。 |
| `capability/executor-adapters.ts` | 将文件、Git、命令、检索等 capability 映射到 Executor RPC。 |
| `capability/lsp-client.ts` | `LspClientPool` 管理本地 LSP 子进程、协议和 Project path；类位于 `:303`。 |
| `capability/skill-loader.ts` | 在 Workspace 范围加载 Skill definition。 |
| `mcp/client.ts` / `mcp/adapter.ts` | `McpHttpClient` 以 fetch 发起 MCP HTTP，Adapter 把 discovery/tool 转为 Capability。fetch 路径见 `mcp/client.ts:158`。 |
| `policy/policy.ts` | 根据 policy value 和实际 effect 判断 Call 是否可进入队列或等待审核/用户输入。 |
| `scheduler/concurrency.ts` | 将 resource claim 的冲突判断转为并行或串行分区；无法保证安全时走 fail-closed 分区。 |
| `execution/direct-call-runtime.ts` | 执行用户 Direct Call、Call admission、CAS start/complete、等待用户输入与结果归一化；类位于 `:51`。 |
| `execution/worker.ts` / `worker-protocol.ts` | 普通子进程 Worker 的启动与帧协议；`apps/worker-runner/src/main.ts` 实现实际 `spawn(..., shell: false)`。 |
| `execution/artifact-coordinator.ts` / `result-normalizer.ts` | 协调 artifact 文件与生成规范化 Result。 |

Call 的规范状态为 `WAITING | QUEUED | RUNNING | TERMINAL`；等待原因是 `user_input | policy_review`，而 policy 值为 `read_only | workspace_write | external | ask | auto_approve | full_access`。见 `packages/contracts/src/domain.ts:23-40`。

**事实**：Project build 将 `DirectCallRuntime` 传给 AgentRuntime，并为其设置 Agent ready callback；这连接了 LLM Call 与 Direct Call 两条执行入口。见 `runtime-manager.ts:123-145`。

## 持久化、内容与恢复

`openDatabase()` 使用 `better-sqlite3`，启动时设置 WAL、foreign keys、synchronous、busy timeout、temp store，并按固定顺序应用 001–013 migration。见 `apps/server/src/modules/store/database.ts:65-160`。

核心 DDL（`migrations/001-core.sql`）建立：

`instance_state`、`collection_revisions`、`tasks`、`agents`、`agent_sessions`、`messages`、`pending_messages`、`runs`、`steps`、`message_ingress_requests`、`model_attempts`、`attempt_capability_schemas`、`call_partitions`、`calls`、`attempt_tool_ordinals`、`results`、`artifacts`、`result_artifacts`、`context_turn_groups`、`context_items`、`context_overrides`、`attempt_side_effect_ledgers`、`projection_decisions`、`agent_assigned_capabilities`、`agent_loaded_capabilities`、`schema_migrations`。

后续 migration 增量：

- 002：frontend ingress idempotency 表。
- 003：ModelAttempt 与 projection 的 Work Context/token estimate 字段。
- 004：Call 用户输入与 `agent_plans`。
- 005：MCP adapter continuation state。
- 006：Call parent 引用。
- 007/008：规范生命周期状态与历史兼容列。
- 009：`projects`、`sessions` 和实体 project 归属；另有旧 Workspace 兼容迁移。
- 010：control-surface revision 字段。
- 011：`workspaces`、`workspace_paths` 和 Agent Workspace 归属。
- 012：Call Workspace 归属完整性。
- 013：重建 `calls` 表以支持 sessionless Direct Call、lifecycle/wait/Workspace 约束和索引。

`LensStore` 位于 `apps/server/src/modules/store/store.ts:260`。所有写入通过 `#write()`（`:9594`）序列化，并在提交后调用 `updateCommittedRevision()`/`publish()`（`:9639-9640`）；`recoverRuntime()` 位于 `:7689`。`createProjectScopedStore()`（`:10126`）为 Project 过滤同一底层 Store。

持久化周边：

- `ContentAddressedStore` 处理 filesystem 内容存储，受 ArtifactCoordinator 协调。
- 可选 `SqliteEventLog` 记录已提交 SQL mutation 以供回放，不能成为业务状态写入入口。
- `MaintenanceController` 根据归档 Task 保留策略执行受引用检查的 purge，并在提交后删除 artifact 文件。见 `maintenance/controller.ts:33-103`。

**推断（重构切割基准）**：任何存储重构必须将“事实写入、revision 提升、变更发布”保持在同一个提交后顺序。将 EventBus 或 event log 提升为独立事实源会改变当前语义。

## SSE、日志和指标

`EventBus` 保存 process-wide subscriber；`state_revision` 与 digests 可按 Project 保存。订阅创建时先入队 `subscription.ready`，缓冲超过上限时以 `snapshot_required` 关闭订阅。见 `apps/server/src/modules/events/event-bus.ts:33-233`。

Store 提交的 ProjectScopedEventBus publish 会携带 Project tag；SSE 订阅从 HTTP route 进入 `EventBus.subscribe(clientId, projectId)`。因此 SSE 是 Project 过滤的通知流，但 Store 的 snapshot/read 仍是已提交状态读取面。

观察模块：

- `observability/metrics.ts`：HTTP/Store/ModelAttempt/Call metrics，Prometheus 文本输出。
- `observability/http-trace.ts`：有界进程内 HTTP trace。
- `observability/agent-ops.ts`：Agent operation recorder。
- `observability/structured-log.ts`：有界记录器，异步 sink 失败只计数，不改变业务结果。
- `observability/rotating-jsonl-sink.ts`：可选轮转文件 sink。

## Executor 与外部边界

Executor 是单独的 `apps/executor` 服务；lens-core 使用 `ExecutorClient`（`apps/server/src/modules/executor/client.ts:110`）通过 gRPC 调用。Executor server 在 `apps/executor/src/server.ts:286` 创建 gRPC Server，并根据配置使用 loopback/insecure 或 TLS transport。

`proto/executor.proto` 是 RPC 合同，覆盖：Health、Read/Write/EditFile、Glob、Grep、BrowseProject、RunCommand、GitRun、InternetSearch、ListAllowedParent、ValidateWorkspacePaths、OpenInFileManager、ChooseWorkspaceFolder。文件/子进程 RPC 带 `workspace_paths`，Executor 根据 `EXECUTOR_ALLOWED_PARENT_DIR` 解析并验证路径；gRPC metadata 使用同一 Pair/device allowlist 概念。

其他外部边界：

- 模型 Provider：AI SDK stream；密钥/Model Reference 由 config/schema 和 Model Gateway 解析。
- MCP：`McpHttpClient` 使用 Stateless Streamable HTTP fetch；MCP 合同版本/对象在 `packages/contracts/src/mcp.ts`。
- LSP：Project build 只创建一个共享 LspClientPool；每个请求以 Workspace path 限定。
- Worker Runner：普通 OS 子进程；当前代码没有把它表述为 OS sandbox。
- 文件 artifact：内容地址存储在配置的 artifact root，而关系及 metadata 在 Store 中。

## 只读 contracts

`packages/contracts/src/` 是无 I/O 的合同面：

| 文件 | 关键内容 |
| --- | --- |
| `adapter.ts` | Adapter platform/runtime、Manifest、ModelReference 与兼容检查。 |
| `capability.ts` | Capability definition、Adapter input/output、Artifact candidate。 |
| `domain.ts` | 状态机、Policy/Effect、TrustedIngress、ChangedEntityRef、分页。 |
| `errors.ts` | 稳定 ErrorCode 和 LensError。 |
| `events.ts` | RuntimeEvent publication/envelope。 |
| `mcp.ts` | MCP 2026-07-28 的 client/transport data contract。 |
| `ports.ts` | Access、Config、Store、Event、ModelGateway、MCP、Execution Registry Port 的版本化只读合同。 |
| `index.ts` | 合同再导出入口。 |

## 完整生产模块清单

以下清单记录当前生产源码的文件归属，供重构时建立替换矩阵。测试位于 `apps/server/test/`，未作为当前运行时模块列入。

```text
apps/lens/src/
  entry/node.ts, entry/bun.ts, launch.ts, storage-rebuild.ts
apps/server/src/http/
  openapi.ts, server.ts
apps/server/src/modules/access/
  client-identity.ts, pair-store.ts
apps/server/src/modules/adapters/
  manifests.ts
apps/server/src/modules/agent/
  executive-runtime.ts, ir.ts, runtime.ts
apps/server/src/modules/capability/
  core.ts, effects.ts, executor-adapters.ts, lsp-client.ts, registry.ts, skill-loader.ts
apps/server/src/modules/config/
  runtime.ts, schema.ts
apps/server/src/modules/context/
  builder.ts, projection.ts, universal-tel-tokenizer.ts
apps/server/src/modules/events/
  event-bus.ts
apps/server/src/modules/execution/
  artifact-coordinator.ts, direct-call-runtime.ts, process-environment.ts,
  result-normalizer.ts, worker-protocol.ts, worker.ts
apps/server/src/modules/executor/
  client.ts, identity.ts
apps/server/src/modules/maintenance/
  controller.ts
apps/server/src/modules/mcp/
  adapter.ts, client.ts
apps/server/src/modules/model/
  cache-planner.ts, compiler.ts, model-gateway.ts, model-profile.ts,
  prompt-budget.ts, prompt-frame.ts
apps/server/src/modules/observability/
  agent-ops.ts, http-trace.ts, metrics.ts, rotating-jsonl-sink.ts, structured-log.ts
apps/server/src/modules/policy/
  policy.ts
apps/server/src/modules/project/
  context.ts, registry.ts, runtime-manager.ts, scoped-event-bus.ts, types.ts
apps/server/src/modules/scheduler/
  concurrency.ts
apps/server/src/modules/store/
  content-store.ts, database.ts, event-log.ts, store.ts
apps/server/src/shared/
  codec.ts, json-schema.ts, mutex.ts
apps/executor/src/
  commands.ts, process-tree.ts, project-fs.ts, search.ts, server.ts
apps/worker-runner/src/
  main.ts
packages/contracts/src/
  adapter.ts, capability.ts, domain.ts, errors.ts, events.ts, index.ts, mcp.ts, ports.ts
```

## 重构时必须复核的事实

1. `ProjectRuntimeManager` 的 shared/per-Project 生命周期、eviction、recovery 和 shutdown。
2. Access 的 pair 授权、Project context 绑定、pagination/Snapshot/SSE 的 state revision 语义。
3. LensStore 单一 SQLite Adapter、事务提交后事件顺序、migration 001–013 与 Project/Workspace FK 约束。
4. Agent Context/ModelAttempt 的冻结点、完整 Tool block 到 Call 的转换、Direct Call 与 PTC 路径。
5. Policy effect 与 concurrency partition 的不确定性处理、Call 生命周期、Result/Artifact 归一化。
6. Provider/MCP/LSP/Executor/Worker 的协议边界、取消、超时和身份/路径约束。
7. RuntimeEvent/SSE、JSONL/event log、metrics/trace 的“非事实源”定位。

这些是从当前代码归纳的重构验收检查表，不是实现改造方案；任何拟议替换都需要回到对应源码、数据库 migration 和真实运行路径重新验证。
