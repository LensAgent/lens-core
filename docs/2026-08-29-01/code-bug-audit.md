# 2026-08-29 代码 Bug 审计

## 1. 范围

- 审计对象：`lens-core` 当前 `HEAD=96c1bec206506db58f5588dce8fb2be0ba7be44c`。
- 覆盖范围：逻辑错误、工作流阻塞、并发与时序、HTTP Route、恢复、归档和运行时行为。
- 排除范围：安全问题和测试问题。
- 审计方式：源码和 Architecture 对照、现有质量脚本、最小运行复现。
- 本文件只记录本轮确认的问题。后续每确认一项，立即追加到本文件。

## 2. 当前结论

| ID | 严重度 | 确认状态 | 问题 |
|---|---|---|---|
| F01 | P1 | 运行确认 | Lease 释放时的补调度顺序会让 Call 永久停在 `QUEUED` |
| F02 | P1 | 静态确认 | 历史 ModelAttempt 可以执行同 ID 的新 Capability Definition |
| F03 | P1 | 运行确认 | Direct Call 的 Session 绑定使 Task 归档检查失真，并永久阻塞 Task 清理 |
| F04 | P1 | 运行确认 | Executor 命令超时丢失 `WORKER_TIMEOUT` 和 `outcome_unknown` 语义 |
| F05 | P1 | 静态确认，需进程复现 | shutdown 在 Fastify 完成请求排空前关闭 Runtime 和 Store |
| F06 | P1 | 静态确认 | 非默认 Workspace 刷新会替换整个 Project Skill Registry |
| F07 | P2 | 运行确认 | Config CAS 未串行化，同一 digest 的并发写入可以同时成功 |
| F08 | P2 | 运行确认 | 待重启 MCP Secret 会被旧 effective config 覆盖 |
| F09 | P2 | 静态确认 | 未知 Project 的 `PROJECT_NOT_FOUND` 被错误映射为 HTTP 503 |
| F10 | P2 | 静态确认 | `grep` 遇到一个截断文件后停止扫描后续文件 |
| F11 | P2 | 运行确认 | `/reject` 错误接受 `ask_user` Call |
| F12 | P1 | 运行确认 | 多个 HTTP Route 绕过 Project-scoped Store ownership 检查 |
| F13 | P2 | 运行确认 | Health Route 被错误纳入 Project Runtime 选择流程 |
| F14 | P1 | 运行确认 | Project SSE 过滤会在全局 revision 中制造永久不可见的缺口 |
| F15 | P1 | 静态确认 | SSE 发送循环忽略 socket backpressure，使订阅缓冲上限失效 |
| F16 | P2 | 运行确认 | Workspace 路径去重失败会留下请求创建的目录 |
| F17 | P2 | 运行确认 | Executor 输入错误被统一映射为 `502 EXECUTOR_UNAVAILABLE` |
| F18 | P2 | 运行确认 | Project-scoped Batch 把外部 ID 变成整批 404 |
| F19 | P1 | 运行确认 | Artifact GC 使用过期数据库引用集，会删除刚提交的 Artifact 文件 |
| F20 | P1 | 运行确认 | CAS Artifact 的 pending 集合没有引用计数，会提前释放共享路径 |
| F21 | P1 | 运行确认 | AgentRuntime mutation Route 可以用当前 Project Runtime 修改其他 Project |
| F22 | P2 | 静态确认 | Manual Compaction 把提交阶段的 409 冲突改写为 502 |
| F23 | P2 | 运行确认 | 已取消的 LSP 调用仍会启动子进程并进入 initialize |
| F24 | P1 | 运行确认 | Capability 被刷新移除后，既有 Call 会永久停在 `QUEUED` |

## 3. 问题分类

分类口径：每项问题按最直接、最主要的根因归入一个主类；问题 ID 在本表中只出现一次。严重度和确认状态仍以“当前结论”表为准。`C01-C02` 是架构与实现冲突，单独记录，不计入以下 24 项 Bug。

| 主类 | 数量 | 问题 ID | 归类范围 |
|---|---:|---|---|
| Project / HTTP ownership 与作用域 | 7 | F03、F06、F09、F12、F13、F18、F21 | Project 选择、Store ownership、Route 状态码和 Batch 作用域 |
| 执行调度与状态机 | 5 | F01、F02、F04、F11、F24 | Lease、Capability Definition、超时结果、Call 状态和 `QUEUED` 推进 |
| 并发、顺序与取消时序 | 7 | F05、F07、F14、F19、F20、F22、F23 | shutdown 顺序、CAS、SSE revision、Artifact 竞态、Compaction 冲突和取消传播 |
| 配置与 Runtime 生命周期 | 1 | F08 | restart-only 配置与 effective config 的收敛 |
| 文件系统与 Artifact 生命周期 | 1 | F16 | Workspace 目录创建、规范化和失败清理 |
| 协议与 HTTP 错误契约 | 2 | F15、F17 | SSE backpressure 和 Executor 错误映射 |
| 本地发现与工具控制流 | 1 | F10 | 截断输入导致后续文件未扫描 |

合计 24 项：P1 13 项、P2 11 项；每项只归入一个主类，便于后续按责任模块制定修复批次。

## 4. 详细问题

### F01 Lease 释放时的补调度顺序会让 Call 永久停在 `QUEUED`

**事实**

`DirectCallRuntime.#execute()` 在当前 Lease 仍位于 `#leases` 时扫描全部 `QUEUED` Call，并调用 `kick()`。`kick()` 会先检查 `instanceMax`、`perAdapterMax` 和 Claim 冲突。当前 Lease 因此仍占用额度。Runtime 直到所有补调度请求都已发出后，才删除当前 Lease。

- [`direct-call-runtime.ts`](../../apps/server/src/modules/execution/direct-call-runtime.ts#L172) 执行并发额度检查。
- [`direct-call-runtime.ts`](../../apps/server/src/modules/execution/direct-call-runtime.ts#L398) 在 Lease 仍存在时扫描并补调度。
- [`direct-call-runtime.ts`](../../apps/server/src/modules/execution/direct-call-runtime.ts#L415) 最后才删除 Lease。
- [`harness-level2-architecture.md`](../architecture/harness-level2-architecture.md#L707) 要求释放 Lease 时唤醒调度器。

**影响**

当 `instanceMax=1`、`perAdapterMax=1` 或当前 Claim 冲突时，后续 Call 的所有 `kick()` 都会再次判定额度已满。Lease 删除后没有新的唤醒。Call 会永久停在 `QUEUED`，直到其他无关事件偶然触发调度或进程重启。

**运行复现**

使用两个内存 Call 和 `instanceMax=1` 调用当前编译产物。第一个 Call 完成后进入 `TERMINAL`。第二个 Call 在 100 ms 后仍为 `QUEUED`，revision 仍为 `0`。

### F02 历史 ModelAttempt 可以执行同 ID 的新 Capability Definition

**事实**

ModelAttempt 已把实际发送的 Definition 和 digest 保存到 `attempt_capability_schemas`。但是，Agent Runtime 创建 Call 时只用 Manifest 检查 Capability ID，然后从当前 Registry 重新解析 Definition 和参数 Schema。执行阶段再次按 ID 从当前 Registry 解析 Adapter。两处都不比较历史 Manifest digest 或 Call 保存的 `capability_definition_digest`。

- [`runtime.ts`](../../apps/server/src/modules/agent/runtime.ts#L2208) 只按 ID 检查 Attempt Manifest。
- [`runtime.ts`](../../apps/server/src/modules/agent/runtime.ts#L2212) 从当前 Registry 重新读取 Definition。
- [`direct-call-runtime.ts`](../../apps/server/src/modules/execution/direct-call-runtime.ts#L243) 执行时再次读取当前 Registry。
- [`store.ts`](../../apps/server/src/modules/store/store.ts#L2714) 已保存 Attempt Definition 和 digest。
- [`05-invocation-execution-result.md`](../architecture/harness-level3/05-invocation-execution-result.md#L241) 要求从 `attempt_capability_schemas` 读取该 Attempt 实际发送的 Definition。

**影响**

Workspace Skill 刷新或 Registry 替换 Definition 后，旧 Attempt 可以按旧 Schema 产生 Tool block，但系统会按新 Definition 校验并执行。新旧 Definition 的参数、Effect、并发分析、超时或 Adapter 可以不同。历史 Attempt 的冻结输入因此失效。

### F03 Direct Call 的 Session 绑定使 Task 归档检查失真，并永久阻塞 Task 清理

**事实**

当前 HTTP Route 强制 Direct Call 提交 `session_id`。Store 把该值写入 `calls.session_id`。外键使用 `ON DELETE RESTRICT`。`ArchiveSession`、`ArchiveTask` 和 `ArchiveProject` 的运行对象检查只检查 Agent Step 下的 Call，没有检查 `step_id IS NULL` 的 Direct Call。`purgeTask()` 保留 Direct Call，但最终删除 Task。删除 Task 会级联删除 aggregate Session，并被 Direct Call 外键阻止。

- [`server.ts`](../../apps/server/src/http/server.ts#L209) 把 `session_id` 设为必填字段。
- [`store.ts`](../../apps/server/src/modules/store/store.ts#L4401) 把 Direct Call 写入 aggregate Session。
- [`001-core.sql`](../../migrations/001-core.sql#L255) 为 `calls.session_id` 定义 `ON DELETE RESTRICT`。
- [`store.ts`](../../apps/server/src/modules/store/store.ts#L1249) 的 Session 归档检查只连接 Agent Runtime Call。
- [`store.ts`](../../apps/server/src/modules/store/store.ts#L3699) 的 Task 归档检查只连接 Agent Runtime Call。
- [`store.ts`](../../apps/server/src/modules/store/store.ts#L4145) 最后删除 Task。

**影响**

系统可以在 Direct Call 为 `QUEUED`、`WAITING` 或 `RUNNING` 时归档其 Session 和 Task。该 Call 随后从默认 Runtime Snapshot 消失，但仍可继续执行。只要 Task 的 Session 曾创建 Direct Call，该 Task 就无法物理清理。

**运行复现**

使用临时 SQLite 创建 Project、Task、aggregate Session 和一个 `QUEUED` Direct Call。`archiveSession()` 和 `archiveTask()` 都成功。随后 `purgeTask()` 返回 `SQLITE_CONSTRAINT_TRIGGER: FOREIGN KEY constraint failed`。

### F04 Executor 命令超时丢失 `WORKER_TIMEOUT` 和 `outcome_unknown` 语义

**事实**

Executor 的超时计时器只启动进程树终止。`CommandResult` 不保存 `timedOut`。进程退出后，Adapter 只能把结果识别为非零退出。Server 的 gRPC deadline 与子进程 timeout 使用相同值。deadline 先到时，ExecutorClient 返回 `CALL_TIMEOUT`。Direct Call Runtime 只对 `WORKER_TIMEOUT` 设置 `outcome_unknown=true`。

- [`commands.ts`](../../apps/executor/src/commands.ts#L54) 超时只触发进程终止。
- [`commands.ts`](../../apps/executor/src/commands.ts#L96) 返回值不含超时原因。
- [`executor-adapters.ts`](../../apps/server/src/modules/capability/executor-adapters.ts#L304) 把命令结果映射为 Adapter Result。
- [`executor-adapters.ts`](../../apps/server/src/modules/capability/executor-adapters.ts#L316) 把超时后的非零结果归类为 `WORKER_EXIT_NONZERO`。
- [`client.ts`](../../apps/server/src/modules/executor/client.ts#L190) 把 gRPC deadline 映射为 `CALL_TIMEOUT`。
- [`direct-call-runtime.ts`](../../apps/server/src/modules/execution/direct-call-runtime.ts#L386) 只对 `WORKER_TIMEOUT` 设置未知结果。
- [`07-errors-events-observability.md`](../architecture/harness-level3/07-errors-events-observability.md#L134) 区分 `CALL_TIMEOUT` 和 `WORKER_TIMEOUT`。

**运行复现**

直接调用当前 `runCommand()`，让 Node 子进程运行 500 ms，并设置 `timeoutMs=50`。返回结果为 `exitCode=1`、`signal=null`，且没有超时字段。实际耗时约 332 ms。Adapter 会把该结果写成 `WORKER_EXIT_NONZERO`。

### F05 shutdown 在 Fastify 完成请求排空前关闭 Runtime 和 Store

**事实**

关闭流程先调用 `server.close()`，但不立即等待该 Promise。流程随后停止 EventBus，并调用 `projectRuntimeManager.closeAll()`。Runtime Manager 会 fenced Runtime、终结关闭状态并关闭共享 Store。流程最后才等待 `server.close()` 完成。

- [`launch.ts`](../../apps/lens/src/launch.ts#L194) 启动 Fastify close。
- [`launch.ts`](../../apps/lens/src/launch.ts#L196) 在等待 Fastify close 前关闭全部 Runtime。
- [`runtime-manager.ts`](../../apps/server/src/modules/project/runtime-manager.ts#L705) 关闭共享 Store。
- [`launch.ts`](../../apps/lens/src/launch.ts#L197) 最后才等待 Fastify close。

**影响**

`server.close()` 会停止新 ingress，但在途 handler 仍可能运行。在途 handler 访问 Store 或 Runtime 时，目标可能已经 fenced 或关闭。请求可能得到 `STORE_UNAVAILABLE`、底层 SQLite closed 错误或连接中断，而不是完成已进入的事务。

**运行验证缺口**

源码顺序已确认。尚未用一个受控的慢 HTTP handler 复现该竞争窗口。

### F06 非默认 Workspace 刷新会替换整个 Project Skill Registry

**事实**

更新任意 Workspace 后，Runtime Manager 把该 Workspace 的路径传给 `refreshWorkspaceSkills()`。该函数先注销 Registry 中全部 Skill，再只注册这组路径发现的 Skill。它同时只刷新绑定该 Workspace 的 Agent Assignment。

- [`runtime-manager.ts`](../../apps/server/src/modules/project/runtime-manager.ts#L370) 对任意 Workspace 调用全局刷新函数。
- [`runtime-manager.ts`](../../apps/server/src/modules/project/runtime-manager.ts#L378) 只刷新绑定目标 Workspace 的 Agent。
- [`core.ts`](../../apps/server/src/modules/capability/core.ts#L130) 先注销全部 Skill。
- [`core.ts`](../../apps/server/src/modules/capability/core.ts#L136) 只注册本次路径发现的 Skill。

**影响**

更新非默认 Workspace 会让整个 Project Registry 改为该 Workspace 的 Skill 集合。其他 Workspace 的 Agent 仍保存旧 Assignment，但执行时 Registry 已变化。该问题也会触发 F02 的历史 Definition 漂移。

### F07 Config CAS 未串行化，同一 digest 的并发写入可以同时成功

**事实**

`ConfigRuntime.replace()` 在内存中检查 `expected_file_digest`，随后异步写入固定的 `<path>.<pid>.tmp`。该流程没有 Mutex。两个请求可以在任一请求更新 `#fileDigest` 前同时通过检查。

- [`runtime.ts`](../../apps/server/src/modules/config/runtime.ts#L201) 在异步写入前执行 CAS 检查。
- [`runtime.ts`](../../apps/server/src/modules/config/runtime.ts#L212) 对所有请求使用同一个临时文件名。
- [`runtime.ts`](../../apps/server/src/modules/config/runtime.ts#L215) 在 rename 后才更新内存状态。

**影响**

两个使用同一 digest 的 PUT 都可能成功。后提交者覆盖前一个写入。两个客户端都认为自己的 CAS 成功，但磁盘只保留一个结果。并发写入还可能因临时文件竞争返回底层文件错误，而不是 `CONFIG_CONFLICT`。

**运行复现**

对一个临时 ConfigRuntime 并发调用两次 `replace()`。两个 Promise 都为 `fulfilled`。磁盘只保留第二个 `pageSizeDefault` 值。

### F08 待重启 MCP Secret 会被旧 effective config 覆盖

**事实**

Config GET 把 MCP Header 值替换为 `<redacted>`。PUT 使用 `#effective` 恢复占位符。`mcpServers` 是 restart-only 字段，因此保存新 MCP Header 后，`#effective.mcpServers` 仍保留旧值。

- [`runtime.ts`](../../apps/server/src/modules/config/runtime.ts#L37) 把 `mcpServers` 定义为 restart-only。
- [`runtime.ts`](../../apps/server/src/modules/config/runtime.ts#L205) 从 `#effective` 恢复 Secret。
- [`runtime.ts`](../../apps/server/src/modules/config/runtime.ts#L245) 对 restart-only 字段保留旧 effective 值。
- [`runtime.ts`](../../apps/server/src/modules/config/runtime.ts#L320) 用 current MCP Header 替换 `<redacted>`。

**影响**

用户保存一个新的 MCP Header 后，如果在重启前再次提交 Config GET 返回的文档，系统会把磁盘中的新值改回旧值。`pending_restart` 中的 `mcpServers` 也会被清除。用户可能在重启后仍使用旧凭据。

**运行复现**

临时配置先把 MCP Header 从旧值改为新值。第一次 PUT 正确记录 `pending_restart=mcpServers`。第二次 PUT 原样提交 redacted 文档。磁盘 Header 恢复为旧 effective 值，且待重启标记消失。

### F09 未知 Project 的 `PROJECT_NOT_FOUND` 被错误映射为 HTTP 503

**事实**

Project Registry 对未知 ID 抛出 `PROJECT_NOT_FOUND` 和 HTTP 404。Runtime Manager 把所有 build blocker 重新包装为 HTTP 503，并保留原 error code。

- [`registry.ts`](../../apps/server/src/modules/project/registry.ts#L75) 为未知 Project 定义 404。
- [`runtime-manager.ts`](../../apps/server/src/modules/project/runtime-manager.ts#L301) 取得 Project build 结果。
- [`runtime-manager.ts`](../../apps/server/src/modules/project/runtime-manager.ts#L303) 固定使用 HTTP 503 重新抛出 blocker。

**影响**

使用不存在的 `X-Lens-Project-Id`，或访问不存在的 `/api/v1/projects/:project_id` 时，响应 body 是 `PROJECT_NOT_FOUND`，但 HTTP status 是 503。客户端会把永久的资源不存在误判为临时服务故障，并执行错误的重试或 readiness 处理。

### F10 `grep` 遇到一个截断文件后停止扫描后续文件

**事实**

Executor 使用同一个 `truncated` 变量表示两种状态：当前文件只读取了前缀，以及全局结果达到 `maxResults`。任何文件的 `fileResult.truncated=true` 都会设置该变量。当前文件扫描结束后，外层循环只要看到该变量为 true 就直接退出。

- [`server.ts`](../../apps/executor/src/server.ts#L397) 创建全局 `truncated` 标记。
- [`server.ts`](../../apps/executor/src/server.ts#L407) 用文件前缀截断设置同一标记。
- [`server.ts`](../../apps/executor/src/server.ts#L413) 也用该标记表示结果数量达到上限。
- [`server.ts`](../../apps/executor/src/server.ts#L419) 只要标记为 true 就停止扫描 Workspace。

**影响**

如果排序靠前的文件超过 `maxBytesPerFile`，`grep` 只扫描该文件的前缀，然后跳过所有后续文件。响应虽然标记为 `truncated`，但遗漏了本可在其他文件中找到的结果。`maxBytesPerFile` 因此意外变成 Workspace 扫描终止条件。

### F11 `/reject` 错误接受 `ask_user` Call

**事实**

`decideCall()` 对 `approve` 和 `reject` 只检查 Call 是否为 `WAITING` 和 `wait_reason=user_input`。`approve` 会额外拒绝 `ask_user` 和 MCP input-required Call，但 `reject` 没有对应的 prompt 类型检查。`reject` 随后把任意这类 Call 终结为 `outcome=cancelled` 和 `error_code=user_rejected`。

- [`store.ts`](../../apps/server/src/modules/store/store.ts#L4655) 对 `approve` 和 `reject` 只检查等待状态。
- [`store.ts`](../../apps/server/src/modules/store/store.ts#L4660) 只在 `approve` 分支拒绝 `ask_user`。
- [`store.ts`](../../apps/server/src/modules/store/store.ts#L4685) 在 `reject` 分支取消 Call。
- [`02a-http-route-schemas.md`](../architecture/harness-level3/02a-http-route-schemas.md#L1400) 要求 `ask_user` 使用 `answer`，不能使用 approve 或 reject。

**影响**

客户端可以对 `ask_user` 问题调用策略拒绝 Route。Store 会接受该请求，并把普通用户问答记录为策略拒绝。HTTP Command 合同和持久状态语义因此不一致。需要取消 `ask_user` 时，客户端应使用 `/cancel`。

**运行复现**

在临时 SQLite 中创建 `WAITING`、`wait_reason=user_input` 的 `ask_user` Direct Call。调用 `decideCall(callId, revision, 'reject')` 成功。Call 进入 `TERMINAL`，结果为 `outcome=cancelled` 和 `error_code=user_rejected`。

### F12 多个 HTTP Route 绕过 Project-scoped Store ownership 检查

**事实**

共享 Store 通过 `createProjectScopedStore()` 为当前 `X-Lens-Project-Id` 增加实体 ownership 检查。Proxy 已登记大部分实体方法，但漏掉 `sessionPage`、`runTimeline`、`turnGroups`、`editContext`、`contextOverrideTargets` 和 `createContextOverride`。这些方法会直接调用共享 Store，不验证目标实体是否属于当前 Project。

- [`store.ts`](../../apps/server/src/modules/store/store.ts#L10013) 定义 Project-scoped 方法登记表。
- [`store.ts`](../../apps/server/src/modules/store/store.ts#L10155) 对未登记方法直接调用共享 Store。
- [`server.ts`](../../apps/server/src/http/server.ts#L876) 的 Session 列表使用未登记的 `sessionPage`。
- [`server.ts`](../../apps/server/src/http/server.ts#L1323) 的 Context 编辑使用未登记的 `editContext`。
- [`server.ts`](../../apps/server/src/http/server.ts#L1329) 的 Override target 列表使用未登记的 `contextOverrideTargets`。
- [`server.ts`](../../apps/server/src/http/server.ts#L1366) 的 Override 创建使用未登记的 `createContextOverride`。
- [`server.ts`](../../apps/server/src/http/server.ts#L1686) 的 Run Timeline 使用未登记的 `runTimeline`。
- [`server.ts`](../../apps/server/src/http/server.ts#L1821) 的 TurnGroup 列表使用未登记的 `turnGroups`。

**影响**

客户端选择 Project A 后，如果 Route 参数使用 Project B 的实体 ID，上述 Route 会读取或修改 Project B 的对象。响应内容和 mutation 事件与当前 Project 不一致。前端可能在一个 Project 视图中显示另一个 Project 的 Session、Run 或 Context，或把 Context 修改提交到错误的 Project。

**运行复现**

在一个临时共享 SQLite 中创建 Project A 和 Project B。使用 `createProjectScopedStore(store, 'project:a')` 调用 `sessionPage(taskB)`。调用成功，并返回 Project B 的 Session。对照调用 `taskDetail(taskB)` 会按预期返回 `PROJECT_NOT_FOUND`。

### F13 Health Route 被错误纳入 Project Runtime 选择流程

**事实**

full mode 的全局 `onRequest` Hook 会为所有非 `/api/v1/projects` Route 选择 Project Runtime。该条件没有排除 `/health/live` 和 `/health/ready`。Hook 会读取 `X-Lens-Project-Id`，并在进入 Health handler 前调用 `projectRuntimeManager.get()`。

- [`server.ts`](../../apps/server/src/http/server.ts#L463) 取得当前请求路径。
- [`server.ts`](../../apps/server/src/http/server.ts#L494) 对 Health Route 也执行 Project 选择。
- [`server.ts`](../../apps/server/src/http/server.ts#L503) 在 handler 前构建目标 Project Runtime。
- [`server.ts`](../../apps/server/src/http/server.ts#L544) 定义固定 liveness 响应。
- [`02a-http-route-schemas.md`](../architecture/harness-level3/02a-http-route-schemas.md#L634) 要求 `/health/live` 返回 200，且不要求客户端白名单。

**影响**

Health 探针携带不存在或不可构建的 Project ID 时，`/health/live` 会返回 Project 错误或 503，而不是 `status=live`。探针也会意外触发惰性 Project Runtime 构建。容器或服务管理器可能因此把仍存活的进程判定为死亡。

**运行复现**

使用 full-mode Server 和空 Project Registry 请求 `/health/live`，并设置 `X-Lens-Project-Id: project:missing`。响应为 HTTP 503，Health handler 没有返回固定的 200 liveness body。

### F14 Project SSE 过滤会在全局 revision 中制造永久不可见的缺口

**事实**

共享 Store 的每个业务事务递增同一个实例级 `state_revision`。EventBus 则按 Project 过滤 `entity.changed`。另一个 Project 的事务会占用全局 revision，但当前 Project 的订阅不会收到该事件。当前 Project 的下一条事件仍携带新的全局 revision，因此订阅内会出现业务 revision 跳号。

- [`event-bus.ts`](../../apps/server/src/modules/events/event-bus.ts#L102) 把每次提交的实例 revision 同时保存为全局和 Project mirror。
- [`event-bus.ts`](../../apps/server/src/modules/events/event-bus.ts#L184) 丢弃其他 Project 的 publication。
- [`event-bus.ts`](../../apps/server/src/modules/events/event-bus.ts#L203) 保留 `entity.changed` publication 中的全局 revision。
- [`store.ts`](../../apps/server/src/modules/store/store.ts#L7558) 的 Project-filtered Snapshot 仍返回实例级 `state_revision`。
- [`02-http-access-contracts.md`](../architecture/harness-level3/02-http-access-contracts.md#L273) 要求客户端检查连续的业务 revision，并在发现缺口时重新握手。

**影响**

Project A 完成 Snapshot 后，只要 Project B 先提交，Project A 的下一条可见事件就会跳过 B 占用的 revision。客户端无法区分该跳号是 Project 过滤还是事件丢失，只能重新读取 Snapshot 和重建 SSE。多个 Project 持续交错提交时，前端会反复进入 Resynchronizing，无法稳定使用增量同步。

**运行复现**

在一个临时共享 SQLite 中创建 Project A 和 Project B，并订阅 Project A。Project A 的 Snapshot 基线为 `4`。随后先提交 Project B，再提交 Project A。Project A 订阅收到的下一条 `entity.changed.state_revision` 为 `6`，预期连续值为 `5`，确认形成永久不可见的 revision 缺口。

### F15 SSE 发送循环忽略 socket backpressure，使订阅缓冲上限失效

**事实**

`streamEvents()` 从 EventBus 取得事件后直接调用 `reply.raw.write()`。代码不检查返回值，也不等待 `drain`。当 socket 发送速度低于事件产生速度时，Node 会返回 `false`，并把后续 frame 留在 `ServerResponse` 的待发送缓冲。发送循环仍继续从 EventBus 取出事件，因此 EventBus 的事件数和字节上限看不到这些尚未发送的 frame。

- [`server.ts`](../../apps/server/src/http/server.ts#L2566) 连续读取订阅事件。
- [`server.ts`](../../apps/server/src/http/server.ts#L2570) 忽略 `reply.raw.write()` 的 backpressure 返回值。
- [`event-bus.ts`](../../apps/server/src/modules/events/event-bus.ts#L208) 只统计仍在 EventBus queue 中的 frame。
- [`event-bus.ts`](../../apps/server/src/modules/events/event-bus.ts#L209) 只有该 queue 达到上限时才发送 `snapshot_required`。
- [`02-http-access-contracts.md`](../architecture/harness-level3/02-http-access-contracts.md#L301) 要求 `sse.maxBufferedBytes` 覆盖尚未写入 socket 的完整 frame。

**影响**

慢客户端或暂时阻塞的网络连接可以让 `ServerResponse` 待发送缓冲持续增长。`sse.maxBufferedEvents` 和 `sse.maxBufferedBytes` 不会切断该连接，也不会触发 `snapshot_required`。高事件率下，单个订阅可以持续占用内存，并最终阻塞或终止整个 Server 进程。

### F16 Workspace 路径去重失败会留下请求创建的目录

**事实**

`ValidateWorkspacePaths` 先对原始路径执行并行 preflight，再逐个创建缺失目录。代码直到全部目录创建后，才对 `realpath` 结果去重。两个不同字符串可以解析到同一路径，例如 `target` 和 `target/.`。去重失败时，handler 直接抛错，没有删除本次请求已经创建的目录。

- [`server.ts`](../../apps/executor/src/server.ts#L520) 先把原始路径解析为词法目标。
- [`server.ts`](../../apps/executor/src/server.ts#L528) 在真实路径去重前完成全部 preflight。
- [`server.ts`](../../apps/executor/src/server.ts#L532) 创建所有缺失目录。
- [`server.ts`](../../apps/executor/src/server.ts#L551) 最后才比较规范化真实路径。
- [`server.ts`](../../apps/executor/src/server.ts#L553) 发现重复后直接返回错误。

**影响**

启用 `create_if_missing` 时，一个最终失败的 Project 或 Workspace 请求仍会修改文件系统。用户重试、改名或放弃请求后，空目录会继续存在。批量路径中的后续 `mkdir` 或 `realpath` 失败也会留下此前已经创建的目录。

**运行复现**

启动临时 Executor，并调用 `ValidateWorkspacePaths([target, target + '/.'], true)`。RPC 返回错误，但检查结果为 `targetExistsAfterFailure=true`。复现后已终止临时 Executor，并删除临时根目录。

### F17 Executor 输入错误被统一映射为 `502 EXECUTOR_UNAVAILABLE`

**事实**

Executor 把 `ExecutorError` 映射为 gRPC `INVALID_ARGUMENT`，但没有传递稳定错误码。Executor Client 只单独识别 `UNAUTHENTICATED` 和 deadline。其他状态，包括 `INVALID_ARGUMENT`，都被包装为 `EXECUTOR_UNAVAILABLE` 和 HTTP 502。

- [`server.ts`](../../apps/executor/src/server.ts#L209) 开始转换 Executor 错误。
- [`server.ts`](../../apps/executor/src/server.ts#L211) 把 `CALL_ARGUMENTS_INVALID` 只转换为 gRPC `INVALID_ARGUMENT`。
- [`client.ts`](../../apps/server/src/modules/executor/client.ts#L194) 把非认证错误统一包装。
- [`client.ts`](../../apps/server/src/modules/executor/client.ts#L195) 为 `INVALID_ARGUMENT` 也选择 `EXECUTOR_UNAVAILABLE`。
- [`07-errors-events-observability.md`](../architecture/harness-level3/07-errors-events-observability.md#L113) 把 `CALL_ARGUMENTS_INVALID` 定义为 HTTP 422。

**影响**

无效 Workspace 路径、文件参数、Git 参数或其他 Executor 输入会被客户端误报为 Executor 服务不可用。HTTP Route 返回 502，而不是可纠正的 4xx。前端会把用户输入错误显示为基础设施故障，并可能执行没有意义的服务重试。

**运行复现**

F16 的同一临时 Executor 请求在服务端触发 `INVALID_ARGUMENT`。`ExecutorClient.validateWorkspacePaths()` 最终抛出的稳定错误码为 `EXECUTOR_UNAVAILABLE`，确认错误语义已经丢失。

### F18 Project-scoped Batch 把外部 ID 变成整批 404

**事实**

`createProjectScopedStore()` 为四个 Batch 方法注册 `batchCheck()`。该函数在 Batch 查询前逐个调用 `assertProjectAccess()`。如果一个 ID 存在但属于其他 Project，Proxy 会立即抛出 `PROJECT_NOT_FOUND`。Store 因此没有机会按 Batch 合同把该 ID 放入 `missing_ids`。

- [`store.ts`](../../apps/server/src/modules/store/store.ts#L10061) 为 Message Batch 注册 Project ownership 前置检查。
- [`store.ts`](../../apps/server/src/modules/store/store.ts#L10075) 至 [`store.ts`](../../apps/server/src/modules/store/store.ts#L10083) 对 ContextItem、Result 和 Call Batch 使用相同检查。
- [`store.ts`](../../apps/server/src/modules/store/store.ts#L10178) 逐个检查全部 Batch ID。
- [`store.ts`](../../apps/server/src/modules/store/store.ts#L591) 的原始 Batch 方法会按合同返回 `missing_ids`。
- [`02a-http-route-schemas.md`](../architecture/harness-level3/02a-http-route-schemas.md#L1741) 要求不存在的 ID 不得使整批请求失败。

**影响**

前端在 Project 切换、缓存合并或批量补读时，只要请求中混入一个其他 Project 的 ID，整批有效对象也无法返回。客户端不能使用 `missing_ids` 清理失效引用，只会得到全局 404。四条 Batch Route 的部分成功语义因此失效。

**运行复现**

在临时共享 SQLite 中创建 Project A 和 Project B，并在 Project B 创建 Message。通过 Project A scoped Store 调用 `messagesBatch([messageB])`，结果为 `PROJECT_NOT_FOUND`。对照调用原始 Store 的 `messagesBatch(['message:missing'])` 会成功返回 `missing_ids=['message:missing']`。

### F19 Artifact GC 使用过期数据库引用集，会删除刚提交的 Artifact 文件

**事实**

Maintenance Controller 在调用 Artifact Coordinator 前读取数据库引用，并把引用列表作为参数传入。Artifact Coordinator 进入 `removeUnreferenced()` 后才取得互斥锁。引用读取与取得锁之间可以提交新的 Artifact；GC 随后仍使用旧引用集扫描和删除文件，也没有在删除候选前重新读取数据库。

- [`controller.ts`](../../apps/server/src/modules/maintenance/controller.ts#L90) 在取得 Artifact Coordinator 锁前调用 `artifactFilePaths()`。
- [`artifact-coordinator.ts`](../../apps/server/src/modules/execution/artifact-coordinator.ts#L74) 接收调用方提前读取的引用列表。
- [`artifact-coordinator.ts`](../../apps/server/src/modules/execution/artifact-coordinator.ts#L75) 进入方法后才取得 Coordinator 锁。
- [`artifact-coordinator.ts`](../../apps/server/src/modules/execution/artifact-coordinator.ts#L79) 使用固定引用集直接扫描并删除文件。
- [`03-sqlite-schema-and-content-store.md`](../architecture/harness-level3/03-sqlite-schema-and-content-store.md#L1076) 要求先取得锁，并在删除候选前使用[新的数据库读取](../architecture/harness-level3/03-sqlite-schema-and-content-store.md#L1080)重新检查。

**影响**

Artifact 创建可以在 GC 的引用读取后、加锁前完成并提交。GC 会把这个已由数据库引用的稳定文件当作孤立文件删除。数据库仍保留有效 Artifact metadata，但下载、预览或后续 Result 消费会因文件不存在而失败。

**运行复现**

在临时 SQLite 和临时 Artifact 目录中，先取得空引用集，再提交一条指向新文件的 Artifact metadata，最后用旧引用集调用 `removeUnreferenced()`。结果为 `staleReferenceCount=0`、`currentReferenceCount=1`、`deletedCount=1`、`fileExistsAfterGc=false`。

### F20 CAS Artifact 的 pending 集合没有引用计数，会提前释放共享路径

**事实**

`content_addressed` 模式把相同内容映射到同一个 digest 路径。Artifact Coordinator 使用 `Set<string>` 保存 pending 路径。两个并发 Artifact 写入相同内容时，两次 `register()` 只产生一个 Set 成员；其中任一流程调用 `unregister()`，都会删除该成员，即使另一个流程仍未提交 metadata。

- [`content-store.ts`](../../apps/server/src/modules/store/content-store.ts#L46) 为每次 `put()` 登记最终路径。
- [`content-store.ts`](../../apps/server/src/modules/store/content-store.ts#L100) 在 `content_addressed` 模式下只使用内容 digest 生成稳定路径。
- [`artifact-coordinator.ts`](../../apps/server/src/modules/execution/artifact-coordinator.ts#L15) 使用 Set 保存 pending 路径，没有持有者计数。
- [`artifact-coordinator.ts`](../../apps/server/src/modules/execution/artifact-coordinator.ts#L42) 的重复登记不会增加计数。
- [`artifact-coordinator.ts`](../../apps/server/src/modules/execution/artifact-coordinator.ts#L48) 任意一次释放都会删除共享路径。
- [`direct-call-runtime.ts`](../../apps/server/src/modules/execution/direct-call-runtime.ts#L371) 每个 Artifact 流程在自己的 Store 提交结束后独立释放路径。
- [`03-sqlite-schema-and-content-store.md`](../architecture/harness-level3/03-sqlite-schema-and-content-store.md#L1072) 要求创建流程在数据库事务完成前持续保留 pending 路径。

**影响**

当两个 Call 并发生成相同内容时，一个 Call 的完成、失败或 fencing 可以提前清除另一个 Call 的 pending 保护。如果此时数据库还没有该 CAS 路径的有效引用，GC 会删除共享文件；剩余 Call 随后仍可提交指向已删除文件的 Artifact metadata。F19 当前还会扩大这个窗口，但修复 F19 本身不能修复 pending 所有权丢失。

**运行复现**

在临时 CAS 目录中连续写入两份相同内容，两个 `put()` 返回同一路径。此时 pending 集合只有一个成员。模拟第一个流程释放后，`pendingAfterOneRelease=0`；用空数据库引用集执行 GC，结果为 `deletedCount=1`、`secondFileExists=false`。

### F21 AgentRuntime mutation Route 可以用当前 Project Runtime 修改其他 Project

**事实**

普通请求先用 `X-Lens-Project-Id` 选择一个 Project 的 `AgentRuntime`。Subagent 创建 Route 和 Context Compaction Route 随后把 URL 中的 `agent_id` 直接交给该 Runtime。Project-scoped Store 没有为 `createSubagent()`、`manualCompactionSource()`、`prepareManualCompactionAttempt()` 或 `commitManualCompaction()` 登记 ownership 检查。

当 `fork_context=none` 时，Subagent Runtime 不会先调用已受保护的 `agentDetail()`，而是直接调用未受保护的 `createSubagent()`。Context Compaction 也直接从未受保护的 `manualCompactionSource()` 开始。因此，header 选择 Project A、URL 使用 Project B Agent ID 的请求会由 A 的 Runtime、配置和 Capability Registry 处理 B 的对象。

- [`server.ts`](../../apps/server/src/http/server.ts#L1429) 把 Context Compaction 直接交给当前 `AgentRuntime`。
- [`server.ts`](../../apps/server/src/http/server.ts#L1725) 把 Subagent 创建直接交给当前 `AgentRuntime`。
- [`runtime.ts`](../../apps/server/src/modules/agent/runtime.ts#L388) 的 Compaction 首次读取使用 `manualCompactionSource()`，此前没有 Agent ownership 检查。
- [`runtime.ts`](../../apps/server/src/modules/agent/runtime.ts#L520) 在 `fork_context=none` 时跳过 `agentDetail()`。
- [`runtime.ts`](../../apps/server/src/modules/agent/runtime.ts#L544) 随后直接调用 `createSubagent()`。
- [`store.ts`](../../apps/server/src/modules/store/store.ts#L10013) 的 Project-scoped 方法登记表没有上述四个 Compaction/Subagent 方法。
- [`harness-level2-architecture.md`](../architecture/harness-level2-architecture.md#L831) 要求每个受 Project 影响的请求由唯一 header 选择 Project Runtime。

**影响**

用户在 Project A 视图中提交 no-context Subagent 创建请求，可以在 Project B 的 Task 中创建 Agent，再由 Project A Runtime 尝试调度。Context Compaction 还可能用 Project A 的模型、Profile、配置和 Registry 读取并改写 Project B 的 Context。响应和后续事件归属会与当前 Project 不一致，并可能让 B 的 Agent 进入由错误 Runtime 驱动的状态。

**运行复现**

在临时共享 SQLite 中创建 Project B 的 Root Agent，再通过 `createProjectScopedStore(store, 'project:default')` 调用 `createSubagent({ parentAgentId: parentB, forkContext: 'none', ... })`。调用成功；结果为 `selectedProject=project:default`，但 `createdProject=project:b`。为遵守离线边界，没有执行 Context Compaction 的 Provider 阶段。

### F22 Manual Compaction 把提交阶段的 409 冲突改写为 502

**事实**

Manual Compaction 在 Provider 完成后调用 `commitManualCompaction()`。Store 会重新检查来源 Context revision 和 high water，并在 Context 已变化时抛出 `409 REVISION_CONFLICT`。Runtime 把 Provider 调用和 Store commit 放在同一个 `try/catch` 中；catch 不保留已有 LensError，而是把所有错误重新包装为 `502 COMPACTION_FAILED`。

- [`runtime.ts`](../../apps/server/src/modules/agent/runtime.ts#L455) 用同一个 try block 包围 Provider 执行和 Store commit。
- [`runtime.ts`](../../apps/server/src/modules/agent/runtime.ts#L466) 在 Provider 成功后执行 `commitManualCompaction()`。
- [`runtime.ts`](../../apps/server/src/modules/agent/runtime.ts#L475) 无条件把捕获的错误改写为 `COMPACTION_FAILED`。
- [`store.ts`](../../apps/server/src/modules/store/store.ts#L6266) 在提交时检测 Context revision 或 high water 变化。
- [`store.ts`](../../apps/server/src/modules/store/store.ts#L6268) 为该竞争返回 `409 REVISION_CONFLICT`。
- [`02a-http-route-schemas.md`](../architecture/harness-level3/02a-http-route-schemas.md#L1764) 要求 revision 冲突返回 409。

**影响**

Compactor 执行期间只要用户编辑、重排或追加 Context，最终 CAS 冲突就会被客户端误报为上游 Compaction 服务失败。客户端不能识别这是可刷新 Context 后重试的并发冲突，可能转而检查 Provider、执行无效的基础设施重试或显示错误的故障原因。

**运行验证缺口**

异常边界和状态码改写已由源码确认。为遵守离线边界，本轮没有调用 Provider 来制造 commit 前的 Context 竞争。

### F23 已取消的 LSP 调用仍会启动子进程并进入 initialize

**事实**

`LspClientPool.execute()` 在检查 `signal.aborted` 前选择或创建 Session。新 Session 的 constructor 会立即 `spawn()` LSP 子进程。初始化流程随后为上游 signal 注册 abort listener，但没有处理 signal 在注册前已经 aborted 的状态；`AbortSignal` 不会重放已经发生的 abort 事件，因此内部 controller 保持未取消并发送 `initialize`。

初始化完成后的 `textDocument/did*` notification 还有同类问题：该分支直接调用 `notify()`，没有再次检查 signal。Call 在等待 key mutex 或 Session 初始化时取消，仍可能发送 document sync notification。

- [`lsp-client.ts`](../../apps/server/src/modules/capability/lsp-client.ts#L309) 的 `execute()` 入口没有预取消检查。
- [`lsp-client.ts`](../../apps/server/src/modules/capability/lsp-client.ts#L328) 在取得 Session 后才进入初始化。
- [`lsp-client.ts`](../../apps/server/src/modules/capability/lsp-client.ts#L341) 的 notification 分支不读取 signal。
- [`lsp-client.ts`](../../apps/server/src/modules/capability/lsp-client.ts#L60) 的 Session constructor 立即启动子进程。
- [`lsp-client.ts`](../../apps/server/src/modules/capability/lsp-client.ts#L407) 只注册 abort listener，没有同步检查 `signal.aborted`。
- [`05-invocation-execution-result.md`](../architecture/harness-level3/05-invocation-execution-result.md#L119) 要求 LSP Adapter 消费 AbortSignal，并在取消时发送 `$/cancelRequest`。

**影响**

已经取消的 Call 仍会启动 LSP 进程，并可能等待最多 10 秒的 initialize timeout。取消发生在 Session 准备期间时，document sync notification 还可能在 Call 已终态后修改复用 Session 的文档状态。后续诊断、hover 或 edit 请求会基于调用方以为没有发生的 LSP 状态运行。

**运行复现**

用预先 aborted 的 signal 调用 `LspClientPool.execute()`，并把 LSP command 设置为只写临时 marker 后退出的本地 Node 进程。结果为 `signalAbortedBeforeExecute=true`、`childSpawned=true`，最终错误码是 `LSP_SERVER_UNAVAILABLE`。复现没有连接网络，临时目录已删除。

### F24 Capability 被刷新移除后，既有 Call 会永久停在 `QUEUED`

**事实**

Direct Call Coordinator 在取得 Lease 和执行 Store CAS 前，从当前 Capability Registry 解析 Call 保存的 `capability_id`。如果该 ID 已被 Workspace Skill 刷新移除，`resolve()` 直接抛出 `CAPABILITY_UNAVAILABLE`。该异常发生在 `startCall()` 的保护块之外，因此 Coordinator 不会把 Call 终结为失败，也不会修改 revision。

后续的全量 `QUEUED` 扫描仍会对同一个 Call 调用 `kick()`，但每次都会在相同位置失败。Capability 重新出现之前，没有任何路径可以推进或形成 Result。

- [`direct-call-runtime.ts`](../../apps/server/src/modules/execution/direct-call-runtime.ts#L176) 先读取仍为 `QUEUED` 的 Call。
- [`direct-call-runtime.ts`](../../apps/server/src/modules/execution/direct-call-runtime.ts#L180) 在 Lease 和 Store CAS 之前解析当前 Registry。
- [`direct-call-runtime.ts`](../../apps/server/src/modules/execution/direct-call-runtime.ts#L200) 只有更晚的 `startCall()` 失败才会被局部 catch 处理。
- [`registry.ts`](../../apps/server/src/modules/capability/registry.ts#L139) 对不存在的 Capability 抛出 `CAPABILITY_UNAVAILABLE`。
- [`core.ts`](../../apps/server/src/modules/capability/core.ts#L132) 的 Workspace Skill 刷新会先注销全部 Skill。
- [`05-invocation-execution-result.md`](../architecture/harness-level3/05-invocation-execution-result.md#L241) 要求 Call 使用 Attempt 实际发送并冻结的 Definition，而不是依赖当前 Registry 的 ID 是否仍存在。

**影响**

一个等待 Policy、等待并发槽或尚未派发的 Skill Call，只要在 Workspace 刷新时失去对应 Registry 条目，就会永久停在 `QUEUED`。所属 Step 和 Run 也无法 Yield 或继续。F06 会让刷新非默认 Workspace 时更容易大批量触发该状态。

**运行复现**

在临时 SQLite 中创建一个引用 `removed_skill` 的 `QUEUED` Direct Call，再使用不包含该 ID 的 Registry 调用 `DirectCallRuntime.kick()`。结果为 `kickError=CAPABILITY_UNAVAILABLE`、`stateAfterKick=QUEUED`、`revisionAfterKick=0`，且没有 Result。

## 5. 架构与实现冲突

以下冲突会影响 Bug 的最终修复方案。当前证据不足以静默选择任一合同。

### C01 Project 存储模型未同步

当前 Runtime 使用一个进程级共享 SQLite 和一个 Artifact 根，并忽略 Registry 记录中的 `db_path` 和 `artifacts_dir`。Level 2、Level 3 02A 和 `CONTEXT.md` 仍把 Registry 定义为每个 Project SQLite 和 Artifact 存储的 locator。`docs/2026-08-28-01/bug-fix-decisions.md` 则选择单一 SQLite 和单一 Artifact 根。

该冲突影响 Project 隔离、Runtime 生命周期、Registry 修复、发布声明和验收方法。

### C02 Direct Call ownership 和 HTTP Schema 未同步

当前 Route 强制 `session_id`，Store 也保存 aggregate Session。Level 2 和 Level 3 02A 仍声明 Direct Call 不属于 Task、aggregate Session 或 Agent，且 `CreateDirectCallRequest` 没有 `session_id`。`docs/2026-08-28-01/bug-fix-decisions.md` 则选择 aggregate Session ownership。

该冲突已经产生 F03。修复前必须先统一 Direct Call 的归档、清理、Artifact ownership、事件 ownership 和 Idempotency digest 合同。

## 6. 已知例外

- B25 仍延期。本轮不重新分类 Linux 或 macOS 文件管理器的 spawn-success 语义。
- B39 仍为已接受风险。本轮不把跨 Project Workspace Claim 和进程级 `instanceMax` 重新列为新 Bug。

## 7. 验证记录

- `pnpm run typecheck`：通过。
- `pnpm run lint`：通过。
- `pnpm run build`：通过。
- `pnpm run secret-scan`：通过。
- F01、F03、F04、F07、F08、F11、F12、F13、F14、F16、F17、F18、F19、F20、F21、F23 和 F24 已执行最小运行复现。
- 质量脚本通过只证明静态门禁通过，不证明上述运行逻辑正确。
