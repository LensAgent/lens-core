# AI 重构工作流合同

本文中的箭头表示当前代码的控制与提交顺序。`[TX]` 表示 LensStore SQLite transaction；`[IO]` 表示必须在 transaction 外进行的 Provider、网络、文件或子进程工作；`[EV]` 表示提交后 RuntimeEvent/SSE 通知。除非明确标记为推断，每步均可从所列源码复查。

## 1. 启动、ready 与关闭

```text
Node/Bun entry
  -> launch()
  -> ConfigRuntime.loadInitial()
  -> validate core Adapter manifests + optional HTTP TLS
  -> PairStore / Executor identity / ExecutorClient / ProjectRegistry load
  -> create ProjectRuntimeManager
  -> create Fastify server, EventBus.start(), server.listen()
  -> buildEagerly(project:default)
  -> start config/pair/project watchers + background maintenance + idle eviction
  -> readiness.mode = full
```

若 pair 文件或 project registry 初始加载失败，Server 仍监听，但 ready 处于 blocker 状态而不是 full。默认 Project 构建失败也写入 readiness blocker。`close()` 先停止 watcher 和 ingress，停止 EventBus，关闭所有 Project runtime，再关闭 Executor 和 log sink；不能反过来先断开 Store 后仍允许 HTTP handler 进入。

来源：`apps/lens/src/launch.ts:38-207`，`apps/server/src/http/server.ts:429-457`。

## 2. HTTP ingress、身份和 Project 解析

```text
HTTP request
  -> Fastify onRequest
  -> correlation id + route classification
  -> identifyClient(headers)
  -> PairStore.authorize(identity)                         [IO: pair file read/write]
  -> choose project_id: path | x-lens-project-id | events query | project:default
  -> ProjectRuntimeManager.get(project_id)
  -> AsyncLocalStorage.run(BuiltComponents)
  -> TypeBox-validated route handler
```

身份允许后才创建 `TrustedIngress`。未见过的 identity 会写入未验证 pair record 后返回拒绝；pair 机制不是 token/session/OAuth。`/api/v1/events` 可用 query `project_id`，因为浏览器 EventSource 不能发定制 header。非 Project scoped route 在 full readiness 时也获得选定 Project 的 components。

重写时保留以下事实：

- Handler 不得自行 open SQLite、构造 raw EventBus 或绕过 `currentProjectComponents()`。
- 任何 route 所有权检查由 Store/Project runtime 执行；Project header 不是授权本身。
- `/health/live` 和 `/health/ready` 的语义不同；ready 受启动 blocker 影响。

来源：`apps/server/src/http/server.ts:457-545`、`:579-606`；`packages/contracts/src/domain.ts:53-60`。

## 3. Project runtime 建造、复用与驱逐

```text
ProjectRuntimeManager.get(projectId)
  -> return cache if open
  -> await closing promise if same Project is closing
  -> single-flight #build(projectId)
       -> #ensureResources()                               [one process-wide resource set]
       -> ProjectRegistry.get(projectId)
       -> Store.bootstrapProject / ensureProject            [TX]
       -> createProjectScopedStore(rawStore, projectId)
       -> CapabilityRegistry
       -> DirectCallRuntime(scoped Store, registry)
       -> AgentRuntime(scoped Store, registry, direct calls, scoped EventBus)
       -> register core Capability + MCP Capability          [IO: discovery may occur]
       -> validate Adapter manifests/config references
       -> await Store.recoverRuntime()                       [TX]
       -> cache, publish metadata, activate ready agents/calls
```

共享资源只创建一份：raw SQLite/LensStore、ArtifactCoordinator、ContentAddressedStore、LspClientPool、MaintenanceController、可选 SqliteEventLog。闲置非默认 Project 只有在 Store 没有 active object、AgentRuntime 没有 active operation、DirectCallRuntime 没有 unconfirmed Call 时才可驱逐。关闭时由 `#closing` fence 防止同 Project 重建与并发关闭交错。

来源：`apps/server/src/modules/project/runtime-manager.ts:82-198`、`:265-408`、`:409-590`。

## 4. 创建 Task、Session、Agent 与用户消息

Task/Session/Agent 的 CRUD route 都进入 ProjectScoped Store。新 Agent 必须得到角色对应的 capability assignment snapshot；Root Agent 用 `roles.agent`，Subagent 用 `roles.subagent`。创建消息的主要路径如下：

```text
POST /api/v1/agents/:agent_id/messages
  -> Store.enqueueMessage(...)                              [TX]
       insert Message + PendingMessage
       create/reuse READY Run for agent/session as required
       increment revisions + emit changed entities
  -> AgentRuntime.kick(agent_id)                             [process scheduler]
  -> HTTP 202
```

Ingress replay/idempotency 是 Store 责任，不得只在 HTTP 进程内 Map 中实现。Task/Session/Agent/Workspace 的 update/archive/restore/delete 全部带 `expected_revision` 或由相关 Store command 做 revision/ownership checks；不应把版本冲突吞成成功响应。

来源：`apps/server/src/http/server.ts:860-1175`，`apps/server/src/modules/store/store.ts:1170-2350`。

## 5. Agent Run：从 PendingMessage 到 ModelAttempt

```text
AgentRuntime.kick(agentId)
  -> deduplicate active run loop
  -> Store.readyRunForAgent(agentId)
  -> Store.withContextPreparationLock(agentId)
       -> maybeAutomaticCompaction(agentId, runId)
       -> Store.beginStep(runId)                             [TX]
            consume pending message set
            create Step and update Run
       -> load Agent/Session/config/capability snapshots
       -> build Context source + Work Context projection
       -> compile Agent IR, prompt frame, tool schema, cache plan
       -> freeze request/model invocation
       -> Store.prepareAgentAttempt(...)                     [TX: PREPARED snapshot]
  -> Store.startModelAttempt(attemptId, revision)            [TX: RUNNING]
  -> ModelGateway.stream(...)                                [IO]
```

`prepareAgentAttempt` 是重写时必须保留的冻结点：当前 Full/Work Context、token estimate、schema manifest、model profile、request digest、cache metadata、tool order 等作为该 Attempt 的诊断/执行快照保存。Provider request 进入 stream 前不能被 config reload 或 capability reload 改写。

发生自动 compaction 时，先做本地 Context 处理和估算；仍无法满足预算才发起 compaction Attempt。compaction 失败使当前 run/step 终态失败，保留可重试所需事实；不会把失败悄悄变为新普通尝试。

来源：`apps/server/src/modules/agent/runtime.ts:1451-1558`、`:2005-2155`；`apps/server/src/modules/context/builder.ts:262-740`；`apps/server/src/modules/store/store.ts:2242-2308`、`:5897-6329`。

## 6. Model stream、Tool block 与 Attempt retry

```text
for await ModelGateway stream event                            [IO]
  text/thinking/tool chunk -> markAttemptContentStarted        [TX once]
  complete tool_call -> ordered pending Tool map
  complete ordinal -> flushCompleteCalls()
    -> Store.createStreamCall(...)                              [TX]
    -> policy + concurrency snapshot/partition persisted        [TX]
    -> auto-review / DirectCallRuntime.kick() outside TX
stream_end -> Store.closeModelStream(...)                       [TX]
-> kick queued Calls
-> Store.yieldStepIfReady(stepId)                               [TX]
```

只在完整结构化 Tool block 时创建 Call。未完成 block 仍通过 `recordIncompleteToolOrdinal()` 记录 ordinal 账本；普通文本不能执行 Adapter。每个 Provider Tool choice 使用自身 ordinal，不能在 Result yield 或重试后重新编号。

若 Provider failure 发生在 content start 之前，源码可走 provider retry/fallback；若失败条件满足，也可能走 reactive compaction。所有 retry/fallback Attempt 都是新 ModelAttempt；旧 Attempt 先转终态，不能继续接受 stream event。stream 已含输出的不可恢复失败通过 Store 落 partial output、终结相关 calls/partitions/step/run。

来源：`apps/server/src/modules/agent/runtime.ts:1575-2188`、`:2191-2328`；`apps/server/src/modules/store/store.ts:2954-3018`、`:3019-3623`。

## 7. LLM Call 的 policy、分区与执行

```text
complete Tool block
  -> registry resolve + arguments validation
  -> effect analysis + policy decision
  -> concurrency analysis / partition
  -> Store.createStreamCall                                  [TX]
       canonical lifecycle WAITING | QUEUED
       auto_approve starts WAITING(policy_review)
  -> if eligible: DirectCallRuntime.kick(callId)
```

`Call.lifecycle_state` 是当前 canonical state：`WAITING | QUEUED | RUNNING | TERMINAL`。SQL 中的旧 `calls.state` 由 migration 013 trigger 同步，是兼容表示；重写不能把两个字段分别当作真相。Call 的 `wait_reason` 仅为 `user_input | policy_review | null`。

`DirectCallRuntime.kick()` 在执行前读取最新 detail，检查全实例/per-adapter/per-step limit 与 admission fence，然后 `Store.startCall()`。后者同时检查前序 partition、parent PTC Call 以及 CAS revision，才允许 `QUEUED -> RUNNING`。Adapter I/O 在 Store transaction 外；其结果由 `normalizeAdapterResult()` 后交给 `Store.completeCall()`，后者插入规范化 Result/Artifact、终结 Call、必要时关闭 partition。

来源：`apps/server/src/modules/execution/direct-call-runtime.ts:120-422`；`apps/server/src/modules/store/store.ts:4554-4753`；`packages/contracts/src/domain.ts:23-52`。

## 8. 用户 Direct Call、审核与用户输入

```text
POST /api/v1/calls
  -> DirectCallRuntime.create()
       assert Project/session access, resolve Workspace
       directCallReplay(clientId, idempotencyKey, requestDigest)
       registry resolve + schema validation
       Store.createDirectCall(...)                            [TX]
  -> DirectCallRuntime.kick(callId)                           [process]
  -> 202

POST /calls/:id/approve | reject | cancel
  -> Store.decideCall(...)                                    [TX]
  -> approve => kick; reject/cancel => abort/release/yield

POST /calls/:id/answer
  -> Store.answerCall(...)                                    [TX]
  -> kick or yield based on returned state
```

Direct Call 与 LLM Call 共用 Call/Result state machine，但 Direct Call 带 `client_id`、`client_request_id`、request digest 和 Workspace 归属；其 source 为 `user`，没有 LLM `step_id/attempt_id/partition_id/call_ordinal`。不要将二者拆成不兼容的结果或审核模型。

Adapter 返回 `input_required` 时，Call 转 `WAITING(user_input)`；用户 answer 可能排队继续 MCP continuation，也可能产生规范化 Result。`auto_approve` 的审核不是独立 Agent/ModelAttempt 持久化系统；Store 仅保存审核结果。

来源：`apps/server/src/http/server.ts:1499-1568`；`apps/server/src/modules/execution/direct-call-runtime.ts:120-422`；`apps/server/src/modules/store/store.ts:4471-4911`。

## 9. Programmatic Tool Calling（PTC）

Model stream 中 Provider 可能发起 programmatic caller 的嵌套 tool event。AgentRuntime 用 Provider Call ID map 和 mutex 保留父子关系、限制嵌套数量、记录 first-class Call，并等待结果回桥到 Provider。根 PTC Call 不满足 policy/direct-call admission 时，返回结构化 `POLICY_REQUIRES_DIRECT_CALL` 或对应错误，不能绕过 Policy 直接让 Provider 执行。

实现锚点：`apps/server/src/modules/agent/runtime.ts:1575-1807`、`:2191-2317`；冻结 PTC contract：`packages/contracts/src/ports.ts:66-88`。

## 10. Context 编辑、Override、Compaction 与 Fork

Context route surface包含：读取、编辑、override CRUD、visibility、reorder、projection reset/preview、manual compact、fork，以及 turn group/projection decision 查询。所有改变持久 Context 的命令经 Store context lock 和 revision check；不能在仅有前端局部状态时宣称 Context 已改变。

```text
context command
  -> validate owning agent/session and expected revision
  -> Store context lock + [TX] mutate ContextItem/Override/TurnGroup/session revision
  -> emit changed entities
  -> later model preparation rebuilds Work Context
```

Fork/Subagent 的 Context 是 Store 创建的新 Agent/Session/Context 事实；不能实现成同一个 Agent 上的 in-memory child array。Compaction 的输出追加/替换 Context 事实并增加 revision；旧 Work Context snapshot 不能继续作为新 Attempt 输入。

来源：`apps/server/src/http/server.ts:1328-1459`、`:1732-1785`；`apps/server/src/modules/store/store.ts:5109-6750`；`apps/server/src/modules/agent/runtime.ts:482-681`。

## 11. Subagent 创建、定向消息与广播

```text
subagent_create capability / HTTP command
  -> AgentRuntime.createSubagent()
  -> validate parent state, role/capability intersection, Workspace/Context fork choice
  -> Store creates child Agent + Session + Context + initial Run facts      [TX]
  -> child AgentRuntime.kick()

subagent message/broadcast
  -> Store copies Message body into target PendingMessage                    [TX]
  -> target agent kick after commit
```

父子关系来自持久 Agent/session 字段，消息正文是复制而非共享 mutable buffer。Result/Artifact 可通过持久关系引用。重写时不得创建另一种“Subagent runtime-only”实体。

来源：`apps/server/src/http/server.ts:1732-1785`，`apps/server/src/modules/agent/runtime.ts:482-681`，`apps/server/src/modules/store/store.ts:8354-9058`。

## 12. Snapshot、SSE 和 resynchronization

```text
client subscribes /api/v1/events
  -> EventBus.subscribe(clientId, projectId)
  -> queue subscription.ready carrying digests/revisions
  -> client reads Snapshot
  -> Store committed change -> updateCommittedRevision + publish entity.changed
  -> EventBus filters Project tag and adds sequence/instance_epoch/revisions
  -> bounded queue overflow -> snapshot_required then close
```

Snapshot 只读 Store 已提交状态，并由 EventBus metadata snapshot 包围。SSE 不回放 SQLite 业务事实；它通知客户端是否需要按 state revision/Snapshot 重新同步。EventBus 的 global fields 不能代替 Project-specific revision/digest。

来源：`apps/server/src/http/server.ts:579-606`、`:2611-2655`；`apps/server/src/modules/events/event-bus.ts:33-233`；`apps/server/src/modules/store/store.ts:7561-7688`、`:9594-9668`。

## 13. Config、pair 与 project registry reload

```text
ConfigRuntime watcher -> validate replacement -> publish config metadata refresh
PairStore watcher -> reload pair digest -> close revoked client subscriptions -> metadata refresh
ProjectRegistry watcher -> reload registry -> runtime access uses current record
```

只配置热更新支持的字段立即影响运行时；Project runtime 已构建的 DirectCallRuntime 并在 `startBackground()` 时更新并发限制。Pair 删除 verified client 后，EventBus 关闭该 client 的现有订阅。任一 watcher reload 失败发 `runtime.notice`，不将未验证文件静默当作有效配置。

来源：`apps/lens/src/launch.ts:151-177`；`apps/server/src/modules/project/runtime-manager.ts:321-344`；`apps/server/src/modules/access/pair-store.ts:70-189`。

## 14. Cancel、recovery、maintenance 与 shutdown

```text
cancel route
  -> Store.cancelRun()                                      [TX]
       terminalize Run/Step/Attempt and affected Calls
       preserve outcome_unknown for executing side effects
  -> abort Agent model controllers / auto-review
  -> DirectCallRuntime.cancel(executing calls)               [process]

startup recovery
  -> Store.recoverRuntime()                                  [TX]
       find RUNNING calls and WAITING/QUEUED records
       convert interrupted active work to recoverable terminal facts
  -> ProjectRuntimeManager activates READY agents/queued Direct Calls

maintenance
  -> find due archived tasks
  -> Store.purgeTask reference checks                         [TX]
  -> ArtifactCoordinator deletes files after commit           [IO]
```

Server shutdown first blocks new ingress then asks Project runtimes to close. A rewriter must not claim exact in-flight stream resume unless it adds new durable semantics; the current implementation preserves interruption/accounting facts and recovers by normal state handling.

来源：`apps/server/src/http/server.ts:1150-1162`；`apps/server/src/modules/store/store.ts:4266-4466`、`:7689-7740`；`apps/server/src/modules/project/runtime-manager.ts:532-590`；`apps/server/src/modules/maintenance/controller.ts:33-103`。

## 15. Transaction and I/O rule

Every workflow above relies on this split:

```text
validate inputs -> [TX persist canonical state + revisions + changes]
               -> [EV publish committed change]
               -> [IO schedule Provider / Adapter / Worker / file action]
               -> [TX persist outcome]
```

`LensStore.#write()` serializes writes, executes the SQLite transaction, increments collection revisions and instance state revision only for committed changes, then publishes EventBus changes and best-effort observability outside the transaction. A rewrite that publishes before commit, waits on I/O inside the transaction, or permits adapters to write SQLite directly is not behaviorally equivalent.

来源：`apps/server/src/modules/store/store.ts:9594-9685`。
