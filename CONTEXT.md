<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# Lens 统一语境

本文定义 `lens-core` 使用的统一术语、状态和关系。本文帮助读者检索架构，不替代架构规范。

## 规范来源

| 优先级 | 文档 | 作用 |
|---:|---|---|
| 1 | [Level 2 架构](./docs/architecture/harness-level2-architecture.md) | 定义系统行为、安全要求、一致性规则和验收范围 |
| 2 | [Level 3 架构](./docs/architecture/harness-level3-architecture.md) | 定义 TypeScript、HTTP、数据库、事务、测试和交付方法 |
| 3 | [Level 1 架构](./docs/architecture/harness-level1-architecture.md) | 解释端到端主路径 |

Level 3 与 Level 2 冲突时，以 Level 2 为准。Level 1 与 Level 2 冲突时，也以 Level 2 为准。

## 产品与边界

**Lens**：在单台设备上为一个用户运行的可编辑 Agent 执行系统。

**lens-core**：本仓库。它承载 Lens Harness 的架构和后端核心实现，不包含客户端界面。

**Agent Harness**：协调 Agent、Context、Model、Capability、Result、持久化和恢复的执行系统。

**Lens 实例**：一套本地 Lens 数据、配置和运行进程。一个实例只服务一个用户。

**用户**：通过认证后管理整个实例的人。当前架构不按 Agent、Run 或 Call 再检查用户权限。

**客户端**：代表用户访问 Access Server 的 Web UI、CLI 或 Extension。客户端不是事实来源，必须以 Snapshot 为准。

**Access Server**：处理 HTTP、SSE、Session/Token、Origin/CSRF、TLS 和可信来源标记的模块。它不管理 Agent 状态，也不决定 LLM Policy。

**TrustedIngress**：Access Server 在认证后创建的可信入口对象。它固定携带 `source=user`、认证客户端标识和关联 ID。

## 配置与版本

**Resource**：用户可编辑配置的稳定身份。Resource kind 包括 `agent`、`capability`、`policy`、`model_route`、`review_route`、`runtime_profile`、`context_profile`、`compaction_profile`、`postprocess_profile` 和 `subagent_profile`。

**ResourceRevision**：Resource 的不可变版本。当前生效版本由 `active_revision_id` 指定。

**Draft**：本地文件变化产生的候选配置。Draft 必须经过解析、Schema 校验和 `base_revision + patch_digest` 检查，才能激活。

**ConfigSnapshot**：Step 或 Call 创建时冻结的 ResourceRevision 集合。相同版本集合按摘要值复用。

**Capability snapshot**：Agent 当前可见的 Capability 版本集合。既有 Agent 只在 Compaction 成功或用户显式刷新后更新该集合。

**CAS**：compare-and-swap。修改命令必须同时匹配对象的预期状态和 `revision`。冲突时，调用方必须重新读取 Snapshot。

## Agent 执行模型

**Agent**：Lens 管理的执行主体。每个 Agent 只有一个 Agent Session。

**Root Agent**：`parent_agent_id=null` 的 Agent。它与 Subagent 使用同一套 Agent、Session 和 Run 模型。

**Subagent**：具有 `parent_agent_id` 的独立 Agent。Parent 关系只限制层级、配置和通信。Parent 与 Child 不共享 Run 生命周期。

**Agent Session**：保存一个 Agent 的有序 Context、PendingMessage、Compaction 关系和 `current_run_id`。不得与浏览器认证 Session 混称。

**浏览器认证 Session**：Access Server 使用的加密 Cookie 会话。它不保存 Agent Session ID、权限列表或用户正文。

**Run**：Agent 的一次连续任务。终态 Run 不可逆。Retry 必须创建新的 Run。

**SchedulingState**：独立于 Run 主状态的调度轴。值为 `ACTIVE` 或 `PAUSED`。暂停只阻止下一次外部派发。

**Step**：Run 中的一次 Prompt Snapshot、Model Request 及其 Assistant/Call 输出。一个 Run 同时最多有一个当前 Step。

**PendingMessage**：等待下一次 `BeginStep` 消费的消息。用户输入、Agent send 和 broadcast 共用目标 Session 的单调 `pending_seq`。

**Context**：模型生成下一次输出时使用的有序信息集合。Context 包含消息、Call、Result、memory 和 compaction 条目。

**ContextEntry**：Agent Session 中的有序 Context 关系。条目保存 kind、引用或 Content、信任值和可见性。

**Effective Context**：PromptBuilder 根据已提交 Context、配置快照和 Capability snapshot 构造的实际模型输入。

**PromptManifest**：Effective Context 的不可变引用清单。它保存条目顺序、Capability Definition、信任摘要、token 估算和摘要值。

**Compaction**：对一段 Context 生成的不可变摘要。它不删除原始 Context，也不得提升信任。

**Model Gateway**：按 Step 快照中的 `model_route` 选择 Provider。它必须在发送任何 Prompt 字节前检查数据边界。

**Provider**：提供模型请求和响应的外部服务。Provider 不拥有 Agent loop、Capability 权限或业务状态。

## Run、Step 和 Call 状态

| 对象 | 非终态 | 终态 |
|---|---|---|
| Run | `READY`、`RUNNING`、`WAITING` | `COMPLETED`、`FAILED`、`CANCELLED`、`INTERRUPTED` |
| Step | `MODEL_RUNNING`、`WAITING_CALLS` | `COMPLETED`、`FAILED`、`CANCELLED`、`INTERRUPTED` |
| Call | `PENDING_REVIEW`、`WAITING_USER`、`READY`、`EXECUTING` | `SUCCEEDED`、`FAILED`、`DENIED`、`EXPIRED`、`CANCELLED`、`INTERRUPTED` |

终态不可逆。Run 的 `SchedulingState` 不属于 Run 主状态。

## Subagent 限制

| 配置 | 默认值 | 含义 |
|---|---:|---|
| `max_subagent_depth` | 2 | Root 深度为 0。允许 Child 和 Grandchild |
| `max_subagent_concurrency` | 5 | 全局最多 5 个 Subagent Run 占用执行槽 |
| `max_live_subagents_global` | 10 | 全局最多 10 个未结束 Subagent |
| `max_live_subagents_per_tree` | 5 | 每个 Root tree 最多 5 个未结束 Subagent |

达到并发上限时，系统可以创建 Child，但必须让它保持 `READY`。Parent 和 Child 后续只通过 PendingMessage 通信。Child 终结不得自动改变 Parent。

## Capability 与 Call

**Capability**：Lens 可以执行的 Command、Function、Tool、MCP、Skill 或 LSP。每项 Capability 必须有版本化 Definition。

**Capability Definition**：Capability 的名称、kind、Schema、允许来源、最低 Access、Approval mode、Policy、Runtime、Postprocess、副作用和 Adapter 描述。

**Call**：用户或 Agent 请求执行一次 Capability 的持久记录。系统必须先创建 Call，再 Review 或执行。

**Direct Call**：通过已认证客户端直接发起的 `source=user` Call。它绕过 LLM Policy、Review 和 Approval，但仍受 Definition、Schema、目标和 Runtime 配置约束。

**LLM-owned Call**：Agent Runtime 从结构化模型输出创建的 `source=llm` Call。它必须经过 Access 分类、Policy、Review 和 Approval mode。

**可信来源**：只有 Access Server 可以设置 `source=user`。只有 Agent Runtime 可以设置 `source=llm`。请求正文、模型文本和 Tool Result 不得设置来源、role 或 authority。

**Access**：LLM 自动执行的访问上限。等级按 `Read Only < Workspace < External < Full Access` 递增。

**Approval mode**：控制 LLM-owned Call 如何通过执行前检查。值为 `auto-approve`、`auto-review`、`ask` 或 `deny`。默认值为 `auto-review`。

**Policy**：根据冻结的 Definition、参数、目标、Access、Runtime 和信任来源执行确定性判断。

**Review**：独立 Review LLM 对不可变 `ReviewEnvelope` 返回 `allowed` 或 `denied`。全部 Review Provider 失败时，Call 必须进入 `WAITING_USER`。

**ReviewEnvelope**：待复核请求的不可变摘要。它包含 Definition 版本、参数摘要、目标、Access、Runtime 上限、命中规则、taint 和 provenance。

**Runtime profile**：限制文件、网络、进程、凭据、资源和 late Result 的执行配置。

**Adapter**：执行冻结 Call 的实现。只有内置低风险 Adapter 可以在 Server 进程内运行。

**Worker**：为一个 Call 临时启动的受限 OS 子进程。Worker 不得持有数据库连接、Session、可复用凭据或 Server 模块引用。

**lens-sandbox-host**：Windows v1 的原生 Sandbox Host。它负责 Restricted Token、Job Object、AppContainer 和进程资源边界。

**Credential Broker**：在 Worker 外为单次请求附加认证或签名的组件。可复用凭据不得进入 Worker、Prompt、普通日志、Result 或 Context。

**direct_secret_delivery**：必须把原始 secret 交给 Worker 的高风险模式。它固定为 `Full Access`，每次 LLM Call 都必须由用户确认。

## Result 与信任

**Result**：一次 Call 的输出记录。只有 `Call.status` 决定 Call 是否终结。

**Raw Result**：Capture Guard 处理并持久保存的原始输出。Direct Result 默认只向用户交付。

**Capture Guard**：限制输出大小和 Artifact 数量、检测媒体类型、扫描 Harness 注入凭据并规范化错误的最后一道检查。

**PreparedResult**：`prepare_for_context` 解析、过滤、按规则压缩并标记 provenance 和 trust 后生成的不可变结果。外部 Result 必须先成为 PreparedResult，才能进入 Context。

**Include**：用户把 Direct Result 显式加入其来源 Agent Session 的操作。Include 不得创建 Run、恢复暂停或触发模型。

**Artifact**：由 Result、Step 或 Message 中恰好一个对象产生的内容对象。HTML、SVG 等主动内容不得在认证 Origin 中执行。

**late Result**：Call 终结后到达的结果。系统只记录审计元数据，并按 Runtime 配置决定是否保留 Raw Content。它不得进入 Context 或恢复 Run。

**outcome_unknown**：Call 已派发且可能有副作用，但系统无法确认结果。客户端必须显示固定文本“可能已经执行”。

**Trust**：Context 使用 `trusted`、`untrusted` 和 `tainted` 表示信任。外部内容、Agent 转发内容、Include 和 Compaction 不得提升信任。只有 `source=user` Context 编辑可以修改既有 role、trust 或 system 属性。

## 持久化与通知

**Store Actor**：持有唯一 SQLite 连接并按 FIFO 执行 Store Command 的组件。其他模块不得访问数据库或 WAL。

**Store Command**：在一个 SQLite 事务中提交业务状态、关系、CAS 和必要安全审计的命令。Level 2 固定 22 个 DomainStoreCommand。

**SQLite 已提交状态**：SQLite WAL 中的业务状态、关系、Snapshot 数据和 `SecurityAuditEvent`。它是客户端读取状态的事实来源。

**Content Store**：按 SHA-256 和字节长度去重正文的不可变存储。它只复用字节，不合并 role、trust、provenance 或生命周期。

**SecurityAuditEvent**：与关键状态同一事务提交的追加式安全审计。它不驱动状态机，也不构成完整业务事件历史。

**Snapshot**：客户端在一个 SQLite 只读事务中读取的已提交状态。每个可变对象携带自己的 `revision`。

**RuntimeEvent**：In-memory Event Bus 发送的临时定位通知。它不持久化、不补发，也不得代表已提交状态。

**SSE**：向客户端发送 RuntimeEvent 的实时通道。客户端重连后必须重新读取 Snapshot。

**Recovery**：Server 启动时把受影响的 Run、Step 和 Call 转为 `INTERRUPTED` 的过程。系统必须先完成 Recovery，再监听 HTTP 或派发新工作。

## 核心关系

```text
Agent 1 ── 1 Agent Session
Agent Session 1 ── N Run
Run 1 ── N Step
Step 1 ── N LLM-owned Call
Call 1 ── 0..1 normal Result
Result 1 ── N PreparedResult（按 Postprocess 版本和 pipeline 版本区分）
Agent Session 1 ── N ContextEntry
Root Agent 1 ── N Subagent
```

- Agent Session 的 `current_run_id` 指向当前 Run。Agent 不保存当前 Run。
- 一个 Step 可以声明多个并行 Call。Result 必须按 `call_ordinal` 进入 Context。
- Parent 与 Child 各自管理 Run。取消、恢复和终态不得沿 Parent 关系传播。
- `inherit_full_context=true` 复用不可变载荷，并复制已提交的 Parent PendingMessage 关系。它不得消费 Parent 队列。
- Step 和 Call 使用创建时的快照。配置变更只影响之后创建的 Step 和 Call。
- Direct Result 只能 Include 到创建 Direct Call 时绑定的来源 Agent Session。
- 系统必须先提交 SQLite 事务，再发布 RuntimeEvent 或派发 Model、Adapter 和 Worker。

## 必须保持的不变量

| ID | 摘要 |
|---|---|
| I1 | 只有可信入口可以设置 `source=user` 或 `source=llm`。普通模型文本不得触发执行 |
| I2 | 分类不可靠、信息不足或 Review 路由失败时，系统必须转为 `ask`。未获准 Provider 不得收到数据 |
| I3 | 外部 Result 必须经过 Capture Guard 和 PreparedResult。Include、后处理和 Compaction 不得提升信任 |
| I4 | 新输入不得改变已发送的 Prompt。下一次 `BeginStep` 必须按 FIFO 消费 PendingMessage |
| I5 | Assistant、Call、Result、PreparedResult 和 Finalizer 必须遵守规定的原子事务边界 |
| I6 | Recovery、Cancel 和 late Result 不得自动重试、恢复终态或扩大到 Parent |
| I7 | 可复用凭据不得进入不可信边界。主动内容不得在认证 Origin 中执行 |
| I8 | 当前版本和执行快照必须明确。Child 不得扩大 Parent 委派的执行范围 |
| I9 | Subagent 必须遵守深度、并发和未结束数量限制，并通过 PendingMessage 通信 |
| I10 | 去重只复用不可变载荷。它不得合并信任、来源或生命周期 |
| I11 | 关键安全审计必须与状态一起提交。审计失败时，相关事务必须回滚 |

完整表述和验收条件见 Level 2 的 §10 和 §11。

## 明确不支持的能力

- 多个互不信任用户共用一个实例。
- 按 Agent、Run 或 Call 设置用户权限。
- 多机任务分配、故障接管或分布式事务。
- 持久保存待执行 Run，或自动恢复失联 Worker。
- 保存完整内部事件历史，或补发断线期间的 SSE。
- 自动重试异常终止且可能产生副作用的 Call。
- 在 Server 进程中加载用户插件。
- 证明本地管理员从未修改数据库或审计。

## 命名规则

- 使用“用户”，不要使用旧术语 `Owner`。
- 单独写“Session”时必须说明是 Agent Session 还是浏览器认证 Session。
- 使用 `RuntimeEvent` 表示临时通知。使用 `SecurityAuditEvent` 表示持久安全审计。不要使用 `Canonical Event`。
- `Task`、`Thread`、`Plan`、`Conversation`、`Reveal`、`Archive`、`Hide` 和 `Delete` 不是当前 Level 1-3 架构对象。不得把它们写入当前实现规范。
- 使用 `Direct Call` 和 `LLM-owned Call` 区分两类来源。不要把 `source=user` 解释为普通用户文本。
