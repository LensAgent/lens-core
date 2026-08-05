<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R5 V4 -->

# Lens 统一语境

本文定义 `lens-core` 的统一术语、状态和对象关系。本文用于检索，不替代 Architecture。

## 规范来源

| 优先级 | 文档 | 作用 |
|---:|---|---|
| 1 | [Level 2 架构](./docs/architecture/harness-level2-architecture.md) | 定义系统行为、不变量和验收范围 |
| 2 | [Level 3 架构](./docs/architecture/harness-level3-architecture.md) | 定义 TypeScript、HTTP、数据库、事务、测试和交付方法 |
| 3 | [Level 1 架构](./docs/architecture/harness-level1-architecture.md) | 解释端到端主路径 |

Level 3 或 Level 1 与 Level 2 冲突时，采用 Level 2。`waste/` 只保存历史资料。

## 产品与进程

**Lens**：在单台设备上为一个用户运行的可编辑 Agent 执行系统。

**lens-core**：本仓库。它承载 Lens Harness 的架构和后端核心实现，不包含客户端界面。

**Lens Harness**：协调 Task、Agent、Context、Model、Capability、Result、持久化和恢复的系统。

**Lens 实例**：一套本地配置、数据和运行进程。一个实例只服务一个用户。

**客户端**：访问 Access Server 的 Web UI、CLI 或 Extension。客户端通过 Snapshot 读取已提交状态。

**Access Server**：处理 HTTP、HTTPS、客户端标识、pair 文件、Route、Snapshot 和 SSE 的模块。

**TrustedIngress**：Access Server 在客户端通过 pair 文件检查后创建的请求对象。它携带 `source=user`、`client_id`、传输类型和关联 ID。

**Store Actor**：持有唯一 SQLite 连接并按 FIFO 执行 Store Command 的模块。其他模块不得直接访问 SQLite。

## Access

**客户端标识**：客户端在每个请求中提交的设备信息。原生客户端使用 MAC 和硬件 ID。浏览器使用浏览器指纹。

**`client_id`**：Access Server 从规范化客户端标识计算的稳定摘要。它是索引，不是 secret。

**pair 文件**：`config/pair.json`。它保存客户端标识和 `isVerified`。未知客户端先以 `isVerified=false` 写入。用户必须手动验证。外部编辑与 Server rename 并发时，最后写入者生效。

**设备白名单**：pair 文件提供的访问机制。它不提供强身份认证。Server 不创建登录 Session，也不签发随机 Token。

**HTTP/HTTPS**：loopback 和 LAN 都可以使用 HTTP 或 HTTPS。启用 TLS 时，证书错误会阻止启动。

## 配置与插件

**Harness 配置**：`config/lens.jsonc`。UI 和配置 Skill 都修改该文件。

**热加载**：Config Runtime 在完整文件通过 Schema 校验后原子替换当前配置。新 Policy 只影响尚未完成判定的 Call。

**重启加载**：监听地址、TLS 文件、数据库位置、Artifact 目录、插件代码和 migration 只能在重启时应用。

**Harness Plugin**：启动时加载的受信任扩展。插件可以提供或替换 Port、Route、Migration、Adapter、Context Hook、Capability 和配置 Schema。Harness 不隔离插件代码。

**Capability**：Lens 可以调用的 Skill、LSP、Tool、Function、MCP 或 Command。

**Capability Definition**：Capability 的版本化名称、Schema、Adapter、Policy 范围和并发分析合同。

**Agent Assigned Capabilities**：用户刷新后固定给 Agent 的 Capability Definition 全集。配置、插件或环境变化不会自动修改既有 Agent。用户只能在 Agent 空闲时刷新。

**Capability Catalog**：从 Assigned Capabilities 生成的轻量、确定性目录。它只包含发现所需的名称、类型、短描述、搜索提示、加载模式和 Definition 摘要。Prompt 可以只放入预算视图；`capability_search` 始终搜索完整 Catalog。

**Loaded Capabilities**：Assigned Capabilities 中已经为当前 AgentSession 按需加载的子集。加载不改变 Assignment，也不绕过 Policy。

**Attempt Schema Manifest**：一次 ModelAttempt 真正发送给 Provider 的有序 Capability Definition 输入清单。每项声明 `callable_schema`、`prompt_instruction` 或两种 model surface；Callable surface 提供 Schema，Skill 等 instruction surface 提供完整指令正文。它必须在该 Attempt 创建时来自当时的 Loaded Capabilities 快照，创建后不随当前 Loaded 或 Assigned 集合变化。

## Task 与 Agent

**Task**：Agent 的容器。一个 Task 可以有多个 Root Agent。

**Agent**：Lens 管理的执行主体。Root Agent 和 Subagent 使用同一个实体和状态机。

**Root Agent**：`parent_agent_id=null` 的 Agent。

**Subagent**：`parent_agent_id` 指向同一 Task 中 Parent 的 Agent。

**`is_subagent`**：从 `parent_agent_id` 生成的只读值。它不得独立持久化或修改。

**`subagent_list`**：Snapshot 中按 `task_id + parent_agent_id` 查询生成的直接 Child 列表。

**AgentSession**：每个 Agent 唯一的 Session。它保存 PendingMessage 顺序、Context 顺序和 Context revision。当前非终态 Run 通过 Session 上的唯一性查询取得。

**Run**：Agent 的一次连续执行。每个 AgentSession 最多有一个非终态 Run。

**Step**：Run 中的一次逻辑模型轮次及其 Call。Provider retry、fallback 或 Reactive Compaction retry 分别创建独立 ModelAttempt。

**ModelAttempt**：Step 中一次不可变输入快照对应的 Provider 请求尝试。它保存输入 revision、预算、Schema 和 Prefix 摘要；已经派发后不受 Context 编辑影响。

**PendingMessage**：下一次 `BeginStep` 按 FIFO 消费的消息。所有入队路径都会创建或复用目标 Agent 的 `READY` Run。

## Subagent Tool

**`subagent_create`**：创建 Child。它接受 `fork_context=full|compact|none`、`model`、`model_reasoning_effort` 和初始内容。

**`fork_context=full`**：复制 Parent 当前有效 Context。Message 和 Compaction 创建副本。Result 和 Artifact 保留引用。

**`fork_context=compact`**：先为 Parent 当前有效 Context 生成 Context Projection，再总结 Preserved Segment 之前的前缀。相同 Context revision、高水位、模型和配置使用 single-flight。每个 Child 保存自己的 Preserved Segment 正文副本。存在摘要时，Child 也保存自己的 Compaction 副本。

**`fork_context=none`**：不复制 Parent Context。Child 只取得系统配置和显式初始内容。`initial_prompt` 和 `initial_message` 至少有一项必须非空。

**`subagent_message`**：向同一 Task 中的指定 Subagent 发送 PendingMessage。目标保存独立 Message 正文。

**`subagent_broadcast`**：Root 向全部直接 Child 发送消息。Subagent 向 Parent 和全部兄弟 Agent 发送消息，并排除自己。每个目标保存正文副本。

## Context

**ContextItem**：AgentSession 中的有序项。类型为 `message`、`result`、`artifact` 或 `compaction`。

**有效 Context**：从最近 Compaction 到最新项的可见范围。没有 Compaction 时，范围从第一项开始。

**Context Build**：Context Builder 从最新项向前扫描到最近 Compaction 或第一项，再按正序构造模型输入。

**Context Build Preview**：使用同一纯计算管线预览下一次 provider-neutral 输入、来源映射、Override、预算、Projection、Capability 和 Prompt 分段的只读操作。它不消费消息、创建 Attempt 或调用外部服务。

**TurnGroup**：不能被 Context Projection、Compaction 或 Fork 拆开的模型协议单元。它包含同一 Assistant response 的 text、thinking、全部 `tool_use` part 及其 Result。

**ContextOverride**：用户为不能直接改写的 TurnGroup、ContextItem、Assistant Message part 或 Call 指定的模型可见替代内容或注释。Override 归属于一个 TurnGroup，并用稳定 selector 精确定位来源；Assistant Provider-neutral part 必须有稳定 `part_id`。它不修改原 Message、Result、Artifact 或 Call，并在 Context Projection 前应用。

**Context Budget Plan**：一次 Context Build 对窗口、输出预留、安全余量、Prompt 分段和各 Projection 层预算的确定性计划。它输出 `proceed|project|compact|reject` 诊断，但 Automatic Compaction 仍使用可靠 Provider usage 的 90% 触发条件。

**Context Projection**：Context Builder 在 ContextOverride 之后，为一次模型请求生成的本地确定性输入视图。它可以裁剪或折叠低价值内容，但不得修改 Message、Result、Artifact 或 ContextItem，也不得调用外部服务。

**Projection Decision**：对一个或多个来源内容作出的可检查投影决定。Decision 可以通过独立 best-effort 缓存写入持久化以稳定后续 Prompt；写入失败不得影响 ModelAttempt 或其他业务状态。多来源 Decision 必须使用全部依赖的聚合来源摘要和聚合 Override 摘要。只有来源、Override、tokenizer、阶段版本和配置摘要全部匹配时才能复用。用户可以重置。

**Tool Result Budget**：Context Projection 的第一层。它把过大的 Result 转成带来源 ID、省略标记和 Artifact 引用的模型输入片段。完整 Result 保持不变。

**`snip`**：Context Projection 的第二层。它对单个过长文本 part 做局部裁剪，并保留来源和省略范围。

**`microcompact`**：Context Projection 的第三层。它按完整 TurnGroup 压缩较旧 Tool turn，同时保留 Call、outcome、错误和 Artifact 引用。

**Context Collapse**：Context Projection 的第四层。它把符合条件的较旧完整片段折叠为结构化视图。该视图不持久化。

**Compaction**：把较旧 Context 前缀总结为普通 `kind=compaction` ContextItem 的持久化操作。它没有独立状态机或当前指针。

**Preserved Segment**：完整 Compaction 后复制到新 Compaction boundary 之后的近期完整 Context 片段。它不得拆开 TurnGroup。

**`compact_before(pivot)`**：在未锁定完整 TurnGroup 起点前执行手动 Compaction，并把 pivot 到最新项作为 Preserved Segment。v1 不提供 `compact_from`。

**Automatic Compaction**：上一 Provider 请求的可靠 `input_tokens + output_tokens` 达到上下文窗口 90% 后，在下一次 `BeginStep` 前按条件执行的 Compaction。

**Reactive Compaction**：Provider 在输出任何 text、thinking 或 Tool part 前拒绝过长 Prompt 时，系统每 Step 最多执行一次的恢复性 Compaction。它为同一 Step 创建新的 ModelAttempt，但不得重试 Call。媒体过大错误不进入该流程。

**锁定范围**：最近 Compaction 之前的 ContextItem。原 AgentSession 不能编辑或重排该范围。

**Context Fork**：从完整 TurnGroup 末项向前复制到新 AgentSession。Message、Compaction、TurnGroup 和适用 ContextOverride 映射为新副本。Result 和 Artifact 保留引用。新 Session 可以独立编辑复制内容。

**Prompt Prefix Manifest**：ModelAttempt 的 metadata-only 有序段摘要。它保存来源版本、字节数、token 数、digest 和缓存资格，不保存完整 Prompt，也不阻止 Context 编辑。

**Provider Cache Adapter**：只为已构造的模型输入增加 Provider 缓存提示的 Adapter。它不得改变正文、Context、Policy、Call 或 Recovery。

**Session Memory**：可选插件或 Compactor 生成的长期信息。v1 没有隐藏 Memory 事实层；持久 Memory 必须表现为可见 Message、Artifact 或 Capability 输入。

**Failed Attempt Side-Effect Ledger**：ModelAttempt 或其所属 Step 在失败、取消或 Recovery 中非正常终结且已经创建 Call 时追加的可见 Message。它按 `call_ordinal` 记录 Call、Result、`outcome_unknown` 和错误，使下一次 Context Build 不会遗忘已发生的副作用。即使模型流已完成、Step 在等待 Call 时才中断，也使用该 Ledger。

**Message 引用范围**：Message 只能在所属 Agent 内引用。跨 Agent 发送或 Fork 必须复制正文。

## Policy 与 Call

**Policy preset**：`Capability ID -> policy` 的映射。预设名称不代表权限，用户可以修改或新建预设。

**Policy**：每个 Capability 保存的单值。可选值为 `read_only`、`workspace_write`、`external`、`ask` 或 `auto_approve`。

**Effect scope**：调用的实际影响范围。顺序为 `read_only < workspace_write < external < full`。无法可靠判断时使用 `full`。

**Call**：一次持久化的 Capability 调用。Call 必须先提交，再派发 Adapter。

**LLM-owned Call**：从 Provider 的完整结构化 Tool block 创建的 `source=llm` Call。普通模型文本不能创建 Call。

**Direct Call**：已验证客户端发起的 `source=user` Call。它不属于 Step 或 Partition，也不经过 Agent Policy。

**validation error Call**：完整 Tool block 的 selector、参数或 Schema 无效时创建的失败 Call。它占用原始 `call_ordinal`，并形成串行屏障。

## 有序并行执行

**Resource Claim**：并发分析器根据操作、目标资源和读写行为生成的资源占用描述。

**`isConcurrencySafe`**：根据当前 Call 和开放分区的 Claim 判断能否并发。分析失败、目标不明或 Claim 不完整时返回不安全。

**Parallel Partition**：包含互不冲突 Call 的有序分区。区内 Call 可以并发执行。

**Serial Partition**：只包含一个不安全或冲突 Call 的顺序屏障。

**ActiveExecutionLease**：一次已经派发但底层执行尚未结束的进程内记录。它同时占用 Resource Claim、实例并发槽、Adapter 并发槽和可选的每 Step 并发槽。

**Instance Claim Coordinator**：在一个临界区中检查并保留 ActiveExecutionLease，再执行 `StartCallExecution` CAS。强制终结的 Call 在底层执行结束前仍保留 Lease。释放 Lease 时，Coordinator 唤醒 Partition Scheduler 和 Direct Call Coordinator。

**Yield**：模型流关闭且全部 Call 完成后，Store 按 `call_ordinal` 把 Result 加入 Context，并把 Call 设为 `YIELDED`。

## 状态

| 对象 | 状态 |
|---|---|
| Run | `READY`、`RUNNING`、`WAITING`、`COMPLETED`、`FAILED`、`CANCELLED`、`INTERRUPTED` |
| Step | `MODEL_STREAMING`、`WAITING_CALLS`、`COMPLETED`、`FAILED`、`CANCELLED`、`INTERRUPTED` |
| ModelAttempt | `PREPARED`、`STREAMING`、`COMPLETED`、`FAILED`、`CANCELLED`、`INTERRUPTED` |
| Call | `WAITING_USER`、`QUEUED`、`EXECUTING`、`COMPLETED`、`YIELDED` |

**Call outcome**：与 Call state 分离的执行结果。值为 `success`、`failed`、`cancelled` 或 `interrupted`。

**`outcome_unknown`**：Call 已派发，但 Harness 无法确认副作用结果。系统不得自动重试该 Call。

## Result、事件与恢复

**Result**：Call 的唯一规范化结果。它可以包含文本、结构化数据和 Artifact 引用。

**Artifact**：Result 或 Context 引用的文件内容。多个 Agent 可以引用同一个 Result 或 Artifact。

**Worker**：进程类 Capability 使用的普通 OS 子进程。它支持固定工作目录、超时、取消和输出限制。Harness 不承诺 OS 隔离。

**Snapshot**：客户端在 SQLite 只读事务中读取的已提交状态。

**RuntimeEvent**：内存中的临时通知。它不持久化，也不补发。事件合同仍是暂定设计。

**结构化日志**：记录组件、对象 ID、状态、耗时、配置摘要、错误码和输出大小的诊断记录。日志不是业务事实。

**Recovery**：Server 启动时终结中断对象的过程。`PREPARED` 或 `STREAMING` ModelAttempt 进入 `INTERRUPTED`；执行中的 Call 形成 `COMPLETED + outcome=interrupted` Result。相关 Step 和 Run 进入 `INTERRUPTED`。系统不自动重试。

## 核心关系

```text
Task 1 -- N Agent
Agent 0..1 parent -- N direct child Agent
Agent 1 -- 1 AgentSession
AgentSession 1 -- N Run
Run 1 -- N Step
Step 1 -- N ModelAttempt
Step 1 -- N LLM-owned Call
ModelAttempt 1 -- N LLM-owned Call
Call 1 -- 0..1 Result
AgentSession 1 -- N ContextItem
AgentSession 1 -- N PendingMessage
```

## 命名规则

- 使用 `Task`，不要使用 `Thread`、`Plan` 或 `Conversation` 指代同一对象。
- 使用 `AgentSession` 指代 Agent 的唯一 Session。Access 不存在登录 Session。
- 使用 `Root Agent` 和 `Subagent` 描述关系，不要把它们写成两种实体。
- 使用 `ContextItem`，不要使用旧术语 `ContextEntry`。
- 使用 `ModelAttempt` 表示一次 Provider 请求，不要把 retry 或 fallback 写成覆盖原 Step 输入。
- 使用 `Agent Assigned Capabilities`、`Loaded Capabilities` 和 `Attempt Schema Manifest` 区分分配、加载和实际发送。
- 使用 `Result`，不要使用 `Raw Result` 或 `PreparedResult`。
- 使用 `Policy`，不要引入独立 `Review` 或 `Approval mode`。
- 使用 `RuntimeEvent` 表示临时通知。不要把它描述为状态或可回放历史。
