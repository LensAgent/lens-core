# AI 重构不变量与验收矩阵

本文件中的 **MUST** 是当前代码已实现或其 contracts/migration 已固定的行为。除非新需求明确改变合同并附带数据/API 迁移，重写后必须保持。**MUST NOT** 禁止用“更简洁”实现删除当前必要语义。

## A. 版本与输入完整性

- MUST 以 `ai-reconstruction-source-index.json.revision` 对应的 Git tree 为基准；哈希不匹配时，先更新基线包或停止等价重写结论。
- MUST 读取 14 个 migration 的 SQL 正文和 `openDatabase()` 顺序；不能只使用 `CREATE TABLE` 名称清单。
- MUST 将 config 以 `ai-reconstruction-config-schema.json` 的 TypeBox schema 校验；不得仅接受“看起来像 JSON”的配置。
- MUST 将 Executor RPC 以 `proto/executor.proto` 和 executor catalog 复写；不得以临时 HTTP/stdio 接口替换而不做兼容层。

## B. 所有权与隔离

| 规则 | 当前约束 | 证据 |
| --- | --- | --- |
| SQLite ownership | MUST 只有 LensStore 访问 SQLite；其他层经 Store command/read 接口。 | `store/store.ts:260-296`, `:9594-9668` |
| 执行 ownership | MUST 只有 execution/Executor/Worker Adapter 启动普通 OS 子进程。 | `execution/worker.ts`; `worker-runner/main.ts` |
| ingress ownership | MUST 只有 Access Server 构造 TrustedIngress。 | `http/server.ts:457-519`; `contracts/domain.ts:53-60` |
| Project scope | MUST 在 HTTP request 已解析 Project 后才取得 scoped components；ProjectScoped Store/EventBus 不可降级为全局查询/通知。 | `http/server.ts:500-519`; `project/context.ts`; `project/scoped-event-bus.ts` |
| shared resources | MUST 只共享 raw Store/SQLite、artifact/content、LSP pool、maintenance 和进程 EventBus；CapabilityRegistry、DirectCallRuntime、AgentRuntime 是每 Project 实例。 | `project/runtime-manager.ts:58-198`, `:409-474` |
| contracts | MUST 保持 `packages/contracts` 无 I/O；Kernel 不直接导入具体 Provider/MCP/LSP/Worker SDK。 | `packages/contracts/src/*`; module graph |

## C. 事实源、事务与事件

1. SQLite 已提交记录是唯一业务事实。MUST NOT 从 SSE、RuntimeEvent、structured log、metrics、trace、projection/cache metadata 或可选 event log 推导并写回业务状态。
2. 每个 Store write MUST 在 SQLite transaction 内完成事实改变、collection revision 和 `instance_state.state_revision` 增长。
3. EventBus revision 更新与 entity.changed 发布 MUST 发生在成功 commit 后；rollback/失败 transaction 不得通知成功变更。
4. Store transaction MUST NOT 等待网络、Provider stream、MCP、LSP、Executor、Worker、Compaction 或大文件 I/O。
5. Artifact 文件操作 MUST 与 Store metadata 事务区分：先保存可确认的关系，再在适当的事务后执行文件 I/O；purge 先做 Store 引用检查。
6. CAS 命令的 expected revision mismatch MUST 保持可观察错误，不能自动重试并覆盖用户更新。

来源：`apps/server/src/modules/store/store.ts:9594-9685`，`database.ts:65-160`，`maintenance/controller.ts:33-103`，`contracts/domain.ts:62-92`。

## D. 状态机

| 实体 | 规范状态 | 必须保留的转换语义 |
| --- | --- | --- |
| Run | `READY`, `RUNNING`, `WAITING`, `TERMINAL` | Pending work 进入 READY；Step 执行进入 RUNNING；取消/失败/成功进入 TERMINAL。 |
| Step | `RUNNING`, `WAITING`, `TERMINAL` | `beginStep()` 消费指定 Run 的待处理输入；Call/stream 完成后才可 yield/终结。 |
| ModelAttempt | `PREPARED`, `RUNNING`, `TERMINAL` | 必须先持久化 PREPARED snapshot，再 CAS start；旧 Attempt 终态后不能继续接受流事件。 |
| Call | `WAITING`, `QUEUED`, `RUNNING`, `TERMINAL` | policy/user input 进入 WAITING；admission 进入 QUEUED；Store.startCall 允许 RUNNING；complete/cancel/reject 进入 TERMINAL。 |
| legacy calls.state | `WAITING_REVIEW`, `WAITING_USER`, `QUEUED`, `EXECUTING`, `COMPLETED`, `YIELDED` | 是 migration 013 的同步兼容表示，MUST NOT 成为与 lifecycle_state 竞争的第二状态机。 |

Call 的 `wait_reason` 只允许 `user_input` 或 `policy_review`。`outcome_unknown` 对已开始外部副作用的取消/中断有意义；不得为追求整洁而把它一律改成 `false`。

来源：`packages/contracts/src/domain.ts:1-40`，`migrations/013-sessionless-direct-calls.sql:11-185`，`store/store.ts:4554-4908`、`:4266-4466`。

## E. Agent / ModelAttempt 不变量

- MUST 在 Provider 调用前生成独立 ModelAttempt 和冻结 request/manifest/profile/context 相关快照。
- MUST 保留 provider/model 的完整 Model Reference；不可只存 provider-local model id。
- MUST 在每个 stream event 前/时通过 Attempt identity/revision 保护旧 stream 影响当前 state 的风险。
- MUST 只在完整 Tool block 创建 Call；不完整 block 仍保留原始 `tool_ordinal` 账本。
- MUST 让 `call_ordinal` 代表 Provider 的工具选择顺序；Call partition 和 Result yield 不得重新排序。
- MUST 每次 Provider retry/fallback/compaction 都创建新的 Attempt，不得覆写原 Attempt。
- MUST 让 Automatic Compaction failure 保持失败事实和 Pending/Run/Step 语义，不自动伪造成功或无限重试。
- MUST 将 Provider usage 作为诊断/估算信息，不让它逆向改写已冻结请求。

来源：`agent/runtime.ts:1451-2328`，`model/model-profile.ts:261-389`，`model/model-gateway.ts:92-258`，`store/store.ts:2954-3623`、`:5897-6329`。

## F. Capability、Policy 与并发不变量

- MUST 从同一 Agent 的 persisted assignment/loaded state 解析可见 capability；Registry 全局刷新不能让其它 Agent 提前获得新定义。
- MUST 让 `CapabilityRegistry.validateArguments()` 在 Adapter 之前执行；Adapter 不接受未验证的模型 arguments。
- MUST 将 effect scope 和 concurrency safety 作为独立判断。无法可靠分析 effect 时使用 `full`；无法确认并发安全时串行/拒绝，而非乐观并行。
- MUST 先持久化 LLM Call、policy 结果、partition 与 ordinal，再调度 Adapter。
- MUST 依生成顺序约束 partition。`Store.startCall()` 的 queue-to-running CAS 与 admission 位于同一进程临界路径。
- MUST 为每个 Call 保存至多一个规范化 Result；Result/Artifact 写入由 Store 保证。
- MUST 对 `auto_approve` 先建立 `WAITING(policy_review)` Call；只有明确 approve 或保存的 policy review pass 才转 QUEUED。
- MUST 把 `ask_user`/MCP elicitation 的答案验证与 Call 状态转换分开；不能把任意 answer 当执行成功。

来源：`capability/registry.ts:25-428`，`capability/effects.ts`，`scheduler/concurrency.ts`，`policy/policy.ts`，`execution/direct-call-runtime.ts:120-422`，`store/store.ts:3019-3424`、`:4554-4908`。

## G. Access、Snapshot 与 SSE 不变量

- MUST 先验证 pair identity，再提供被保护的 API 和 EventBus subscription。pair unknown record 会持久化为未验证项，但请求仍拒绝。
- MUST 将 `project_id` 解析、Project runtime 构建和 AsyncLocalStorage 绑定放在 handler 之前。
- MUST 使用 `instance_epoch`、`subscription_id`、`sequence`、`state_revision`、`metadata_revision` 传递 SSE envelope 语义。
- MUST 在订阅建立后先发送 `subscription.ready`；buffer 溢出时发送 `snapshot_required` 并关闭，而非无界内存排队。
- MUST 让 Snapshot 从 Store 已提交状态读取，并与 EventBus metadata snapshot 配对；SSE 只是补充同步通知。
- MUST 在 pair reload 撤销 client 后关闭该 client 的现有 SSE subscription。

来源：`access/pair-store.ts:70-239`，`http/server.ts:457-606`、`:2611-2655`，`events/event-bus.ts:33-233`。

## H. Context、Subagent 与消息不变量

- MUST 将 ContextItem、TurnGroup、Override、Compaction boundary 与 Context revision 作为持久化对象，而不是仅存在于 Prompt builder 内存中。
- MUST 经 Context lock + expected revision 执行 edit/reorder/override/fork/compact；最近 compaction 之前的锁定边界不可被静默绕过。
- MUST 创建 Subagent 的 Agent、Session、Context、Run 和 capability assignment 持久化事实；不要引入没有 Store 记录的 child runtime。
- MUST 复制跨 Agent Message 正文到目标 PendingMessage；Result/Artifact 可用持久引用。
- MUST 在 parent/child 运行状态和 workspace ownership 检查后执行创建、广播与定向消息。

来源：`http/server.ts:1328-1459`、`:1732-1785`，`agent/runtime.ts:482-801`，`store/store.ts:5109-6750`、`:8354-9058`。

## I. 外部适配器与安全边界

| 适配器 | MUST 保留 |
| --- | --- |
| Provider | AI SDK 流式接口、model credential 检查、AbortSignal、structured Tool event 规范化。 |
| MCP | 2026-07-28 transport/header/data contracts、tools/list 发现、Result/elicitation continuation。 |
| LSP | Process lifecycle、workspace containment、allowed method/effect mapping、frame/buffer 上限、shutdown 后 exit。 |
| Executor | gRPC proto、pair metadata 身份、workspace_paths/allowed parent 验证、timeout/cancel/error 映射。 |
| Worker | framed protocol、`shell: false`、输出/Artifact 限制、普通 OS 进程而非 sandbox。 |
| Config reload | 无效候选配置不可成为 active config；热更新和 restart-only 语义不可混淆。 |

来源：`model/model-gateway.ts`，`mcp/client.ts`、`mcp/adapter.ts`，`capability/lsp-client.ts`，`executor/client.ts`，`proto/executor.proto`，`worker-runner/main.ts`，`config/runtime.ts`、`config/schema.ts`。

## J. Recovery、cancel 与 shutdown 不变量

- MUST 在 cancel 时先持久化可确认的 Run/Step/Attempt/Call 终态和 side-effect accounting，再 abort in-process controller/Worker。
- MUST 把执行中的 Call 取消记录为可能 `outcome_unknown`；不能因进程重启假设外部操作没有发生。
- MUST 在启动 recovery 时处理 RUNNING、WAITING、QUEUED 的中断对象，保留需要用户显式重试的状态。
- MUST 在 shutdown 时先停止 ingress/new dispatch，再关闭/取消 Project runtime，最后释放 Executor/Store 等资源。
- MUST 让 maintenance 在 Store purge 成功后删除 artifact 文件；删除失败应记录并允许后续重试，不回滚已提交历史 purge。

来源：`store/store.ts:4266-4466`、`:7689-7740`，`launch.ts:183-207`，`project/runtime-manager.ts:532-590`，`maintenance/controller.ts:33-103`。

## K. 交付验收矩阵

| 验收层 | 等价重写必须证明 | 最小证据 |
| --- | --- | --- |
| Source baseline | 输入文件未漂移。 | source index SHA-256 对比。 |
| Type/config | contracts、TypeBox、strict ESM 仍成立。 | `pnpm run typecheck` 与 config Schema 验证。 |
| Database | 全部 migration 可从空库执行，DDL/trigger/index/PRAGMA 一致。 | 临时空库 migration + schema 对比。 |
| HTTP | method/path/schema/status/idempotency/Project 绑定保持。 | route catalog 对比 + contract tests。 |
| State | Run/Step/Attempt/Call 的 CAS、终态、yield、cancel、recovery 相同。 | focused Store/Runtime tests。 |
| Event | Store commit 后 revision/SSE/project filtering/overflow 语义相同。 | Snapshot+SSE integration test。 |
| External | Provider/MCP/LSP/Executor/Worker 的超时、取消、错误与 containment 不被弱化。 | 分别使用真实或受控 fake 的 integration test。 |
| Shutdown | 不再接收 ingress 后再取消/关闭执行，Recovery 可处理遗留。 | process-level shutdown/restart test。 |

静态 typecheck、lint 或图表校验不能替代最后四行的运行时证据。
