<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R5 V4 -->

# Lens 统一语境

本文汇总 `lens-core` 的统一术语、状态和对象关系，用于检索和沟通。本文不是实现合同；当前执行行为以项目源码、`src/store/schema.ts`、配置和可复核运行结果为准。2026-09-01 完整重写直接创建新 Schema，不读取旧 migration；本文件保留的更细设计术语只作为设计语境。

## 执行基线与文档角色

| 文档 | 作用 |
|---|---|
| 项目源码、`src/contracts/` 合同、`src/store/schema.ts`、配置、脚本和运行结果 | 当前执行基线，以项目代码为根 |
| [Level 1 架构](./docs/architecture/harness-level1-architecture.md)、[Level 2 架构](./docs/architecture/harness-level2-architecture.md)、[Level 3 架构](./docs/architecture/harness-level3-architecture.md) | 设计意图和验收参考，不是执行基线 |
| `CONTEXT.md` | 术语索引，不替代代码或 Architecture |

Architecture 与代码冲突时，以代码确认当前行为，并记录文档偏差。`waste/` 只保存历史资料。

## 产品与进程

**Lens**：在单台设备上为一个用户运行的可编辑 Agent 执行系统。

**lens-core**：本仓库。它承载 Lens Harness 的架构和后端核心实现，不包含客户端界面。

**Lens Harness**：协调 Task、Agent、Context、Model、Capability、Result、持久化和恢复的系统。

**Lens Kernel**：Lens Harness 的核心运行系统。Kernel 解释 Canonical State，并负责状态机、事务、调度、Policy、Recovery 和一致性。Kernel 不依赖具体 AI SDK、MCP SDK、LSP 实现、HTTP 框架或 Worker 实现。

**Port**：Kernel 与外围实现之间的版本化只读合同或命令合同。Port 定义输入、输出、错误、取消、超时、Effect scope、并发和兼容语义，但不暴露 SQLite 连接、SDK 对象或内部可变状态。

**Adapter**：Port 的外围实现。Adapter 连接模型、Capability、执行环境、协议、持久化或观测系统。Adapter 不得直接创建 Call、修改 Run、写 SQLite 或绕过 Policy。

**AdapterManifest**：Adapter 的版本化兼容声明。它固定 Adapter ID/version、Port version、Capability 或 Model Reference、平台和运行时、Effect scope、并发、错误、取消、超时、Recovery、配置 Schema 和 Conformance Test version。v1 在 Capability 注册、Provider 解析和启动装配时校验，并把完整集合摘要纳入 `runtime_contract_digest`。缺失、重复或不兼容的声明必须以 `ADAPTER_INCOMPATIBLE` 拒绝加载。

**Strategy**：Kernel 内的可替换本地算法接口，不是 Port 或 Adapter 替换点。Strategy 不拥有 Canonical State。Context Strategy 必须是同步、确定性的纯计算，不得调用模型、网络、Worker 或其他外部服务。

**Lens 实例**：一套本地配置、数据和运行进程。一个实例只服务一个用户。当前架构不提供进程级单实例互斥。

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

## 配置与扩展边界

**Harness 配置**：`config/lens.jsonc`。UI 和配置 Skill 都修改该文件。

**`active_config_digest`**：当前进程实际使用的 effective config 摘要。它包含已经应用的新 hot 值和仍在使用的旧 restart-only 值。待重启值不进入该摘要。Runtime Snapshot、SSE、ModelAttempt 和缓存键中的 `config_digest` 都指该摘要。`file_digest` 覆盖磁盘原文。无效候选文件只改变 `file_digest` 和校验诊断。

**Provider**：由 Provider Adapter 通过 AI SDK Provider 包连接模型服务的配置实例。Kernel 不导入 AI SDK。v1 核心适配器包括 `@ai-sdk/openai-compatible`、`@ai-sdk/openai` 和 `@ai-sdk/anthropic`。

**Model Reference**：模型的稳定引用，格式为 `provider/model`。第一个 `/` 分隔 Provider ID 与 Provider 内模型 ID。Provider 配置的 `models` map 使用 Provider 内部模型 ID；核心通过完整引用定位 Provider 和该 key。不同 Provider 可以使用相同模型名称。除该 Provider-local map key 外，配置 Role、Store、HTTP、RuntimeEvent、日志和诊断中的模型标识都必须使用完整 Model Reference。Provider Adapter 再把已解析的内部模型 ID 映射为 wire model ID。

**Runtime Role**：配置中的完整角色模板。`roles.agent`、`roles.subagent`、`roles.compactor` 和 `roles.auto-review` 使用同一 Schema。模板包含 Model Reference、reasoning effort、Policy preset、Capability、Context Strategy 和 Provider Routing。Root Agent 从 `roles.agent` 取得创建默认值。Subagent 从 `roles.subagent` 取得创建默认值。v1 的 Agent、Subagent 和 Compactor 只接受 `contextStrategy=default`。Compactor 和 Auto Review 必须把不适用字段设为 `null` 或空数组。空字段不得授予权限。Auto Review 仍属于 Policy，不创建 Agent、Session、Run、Step 或 ModelAttempt。

**Model Harness Profile**：版本化的 Provider-neutral 模型行为合同。它包含 System Prompt Policy、Context 段顺序、Reasoning Codec、Tool Dialect、Model Effort Policy、Context Policy、Cache Policy 和 Model-visible Semantic Policy。具体字段覆盖 Segment stability、reasoning state、Tool Result 顺序、thinking continuation、Structured Output、effort 和 recovery constraints。Profile 作为完整结构进入 Frozen Provider Request，并以 ID、版本和 digest 进入 ModelAttempt 诊断快照。Profile 不包含 Provider 凭据、Policy、Capability 权限、执行权限或 retry/fallback 规则。Provider Adapter 兼容只说明 wire 映射能力；Profile resolver 按 Model Reference 单独选择模型行为合同。没有显式 `harnessProfile` 时，resolver 使用核心内置、版本化的 `generic` Profile；显式引用不存在或不通过 Schema 时，配置无效。

**Universal TEL**：v1 永久使用的零依赖、Unicode-aware、按 run 分类的本地 token length estimator。它同时返回 `expected` 和 `safe`：前者用于 UI/诊断，后者用于预算、裁剪、chunking 和 Compaction。它是模型无关的近似算法，不是任何 Provider 的 exact tokenizer，不能用于 billing accuracy。

**Tokenizer Port**：Context 使用的版本化本地估算合同。当前实现是 Universal TEL，不启动外部 tokenizer。因为它不是 Provider exact tokenizer，Runtime 必须把结果标记为 `estimated`，并把预算标记为未验证。

**热加载**：Config Runtime 在完整文件通过 Schema 校验后原子替换当前配置。新 Policy 只影响尚未完成判定的 Call。

**重启加载**：监听地址、TLS 文件、数据库位置、Artifact 目录、`persistence`、`mcpServers`、`lspServers` 和 migration 只能在重启时应用。

**SQLite-first 持久化**：SQLite/WAL、Store Actor、短事务、分页索引和 Recovery 是 v1 默认主路径及业务事实源。`persistence.eventLog` 是可选的提交后 hash-chained SQL 兼容日志，只用于 replay/rebuild、迁移和诊断，不是 Event Sourcing；`persistence.contentStore.mode=content_addressed` 只复用相同 Artifact bytes，不改变 Artifact metadata、引用或清理所有权。PostgreSQL/MySQL Server 不是本地默认依赖。

**v1 扩展边界**：v1 不包含 Plugin Runtime、Plugin SDK、插件配置、插件 Route、插件 migration 或 `Context Build Hook`。v1 只加载仓库内注册的核心 Adapter 和 Capability。插件属于 v2+ 候选能力，不能作为当前配置或运行时合同。

**Capability**：Lens 可以调用的 Skill、LSP、Tool、Function、MCP 或 Command。

**Capability Definition**：Capability 的版本化名称、Schema、Adapter、Policy 范围和并发分析合同。

**Agent Assigned Capabilities**：用户刷新后固定给 Agent 的 Capability Definition 全集。Root Agent 取得所有 `defaultAssignment=all_new_agents` Definition，以及 `roles.agent.capabilities` 选中的 `defaultAssignment=configured` Definition。Subagent 使用 `roles.subagent` 的相同选择，再与 Parent 当前 Assignment 取交集。`defaultAssignment=none` 不通过 Runtime Role 自动分配。配置或核心 Registry 变化不会自动修改既有 Agent。用户只能在 Agent 空闲时刷新。Subagent 刷新也不得扩大 Parent Assignment。

**Capability Catalog**：从 Assigned Capabilities 生成的轻量、确定性目录。它只包含发现所需的名称、类型、短描述、搜索提示、加载模式和 Definition 摘要。Prompt 可以只放入预算视图；`capability_search` 始终搜索完整 Catalog。

**Loaded Capabilities**：Assigned Capabilities 中已经为当前 AgentSession 按需加载的子集。加载不改变 Assignment，也不绕过 Policy。

**Attempt Schema Manifest**：一次 ModelAttempt 真正发送给 Provider 的有序 Capability Definition 输入清单。每项声明 `callable_schema`、`prompt_instruction` 或两种 model surface；Callable surface 提供 Schema，Skill 等 instruction surface 提供完整指令正文。它必须在该 Attempt 创建时来自当时的 Loaded Capabilities 快照，创建后不随当前 Loaded 或 Assigned 集合变化。

**Project Skill**：从 Project 默认 Workspace 的有序路径中，按每个路径内 `skills`、`.agents/skills`、`.codex/skills` 的固定优先级发现的 `SKILL.md` instruction surface。Discovery 只读取有界 metadata 前缀；完整正文只在合法 `capability_search.load` 时读取。正文 digest 变化会刷新对应 Agent 的 Definition，并只影响下一次 eligible ModelAttempt。Skill 路径和加载时重新解析的真实路径都必须留在对应 Workspace 路径内。Workspace 切换不会热刷新已构造的 Registry；需要显式重建运行时或后续的 Workspace-scoped Skill 合同。

**LSP Server Definition**：`lspServers.<server_id>` 中由用户配置的 command、args、project、initialization options 和 frame/buffer limits。该配置为 restart-only。模型只能选择 `server_id`、受允许的方法和参数，不能提供 executable、args 或 cwd；initialize、shutdown、exit 和 cancellation 由 Adapter 管理。Pool 关闭已初始化 session 时先发送有界 `shutdown` 请求，再发送 `exit` 通知；超时或协议失败后才终止普通 OS 子进程。

## Task 与 Agent

**Project**：用户可见的资源容器。它包含 Task，并拥有一个或多个 Workspace。每个 Project 恰有一个不可删除的默认 Workspace。每个 Project 的 SQLite `projects` 行是名称、归档状态和 revision 的唯一事实来源；Project Registry 只保存数据库和 Artifact 定位信息、初始 Workspace 路径及可重建的 metadata cache。初始路径导入 SQLite 后以 Workspace 记录为准。`projects.root` 仅是迁移兼容列，固定为 `.`，不是 HTTP API 的文件系统工作目录。

**Workspace**：Project 拥有的工作环境资源。它保存一个或多个按 ordinal 排序的、由 Executor 校验过的实际操作系统目录绝对路径。第一个路径是相对路径操作的 primary path。Agent 通过 `workspace_id` 绑定 Project 内 Workspace；Root Agent 默认绑定 Project 默认 Workspace，Subagent 和 Fork 继承来源 Agent 的 Workspace。Workspace 不是 OS Sandbox，也不改变 Project、Task 或 Session 的持久化归属。

**Project 默认 Workspace**：Project 创建时由 `workspace_paths` 初始化的 Workspace。创建另一个 `is_default=true` Workspace 可以切换默认值，但不会自动改绑既有 Agent。新 Root Agent、未显式提交 `workspace_id` 的 Direct Call、Project-scoped Capability discovery 和没有 Agent 归属的执行使用当前默认 Workspace。Agent 可以在空闲时通过 Agent metadata Route 绑定 Project 内的其他 Workspace；提交 `workspace_id=null` 时，Store 解析并保存当前默认 Workspace ID，而不是建立随默认值变化的动态绑定。

**Active Project Context**：每个受 Project 影响的 HTTP 请求使用唯一 `X-Lens-Project-Id`，SSE 使用相同 Header 或 `project_id` query。Server 根据该值选择 ProjectRuntime；Facet 切换 Project 时必须取消旧请求、清理 Project-scoped cache，并重新执行 SSE -> Snapshot 握手。路径中已有 `project_id` 的 Project 管理 Route 仍验证并直接打开该 Project。

**Direct Call Workspace**：Direct Call 不属于 Task、aggregate Session 或 Agent，但属于当前请求选择的 ProjectRuntime。请求可以提交该 Project 内的 `workspace_id`；缺失时解析为默认 Workspace。Store 把有效 Workspace ID 保存到 `calls.workspace_id`，并用同一 Workspace 的路径完成并发分析和实际执行。

**Task**：Project 中的工作容器。一个 Task 可以有多个用户可见的聚合 Session 和多个 Root Agent。

**Session**：用户可见的聚合资源。它连接一个 Project、一个 Task、一个 Root Agent 和同一 Session 中的全部 Agent。它不是 Agent 的 Context 存储。

**Agent**：Lens 管理的执行主体。Root Agent 和 Subagent 使用同一个实体和状态机。

**Root Agent**：`parent_agent_id=null` 的 Agent。

**Subagent**：`parent_agent_id` 指向同一 Task 中 Parent 的 Agent。

**`is_subagent`**：从 `parent_agent_id` 生成的只读值。它不得独立持久化或修改。

**`subagent_list`**：Snapshot 中按 `task_id + parent_agent_id` 查询生成的直接 Child 列表。

**AgentSession**：每个 Agent 唯一的内部运行 Session。它保存 PendingMessage 顺序、Full Context 顺序和 Full Context revision。当前非终态 Run 通过 AgentSession 上的唯一性查询取得。它不是用户可见的聚合 `Session`。

**Session wire ID**：兼容字段 `AgentSummary.session_id` 表示 aggregate Session，兼容字段 `AgentSessionRuntimeSummary.session_id` 和 `RunSummary.session_id` 表示 AgentSession。新响应同时返回 `aggregate_session_id` 或 `agent_session_id`；新客户端必须优先使用显式字段。

**`pending_revision`**：AgentSession 的 PendingMessage 集合 revision。入队、编辑、撤回、重排和 `BeginStep` 消费都会递增。分页 cursor 和重排 CAS 使用该值，不使用 Full Context `context_revision`。

**Run**：Agent 的一次连续执行。每个 AgentSession 最多有一个非终态 Run。Run 累计本次执行已经消费的目标 Message，并保存两个 Step pending 标记。

**Step**：Run 中的一次逻辑模型轮次及其 Call。Provider retry、fallback 或 Reactive Compaction retry 分别创建独立 ModelAttempt。

**ModelAttempt**：Model Runtime 的一次 Provider 请求尝试。`kind=agent` 绑定 Step，`kind=compaction` 绑定 Compaction operation。每次 Agent 或 Compaction Provider 请求创建独立 ModelAttempt。`provider_retry` 复用同一 Prepared Model Attempt；Agent fallback 从同一 Frozen Sampling Round、Compaction fallback 从同一 Frozen Compaction Operation Source 创建目标模型 sibling Prepared Model Attempt。Reactive Compaction 使用新 Context 创建新 Round。Auto Review 属于 Policy，不创建 ModelAttempt。

**Agent IR**：Kernel 在进程内使用的 Provider-neutral Agent 语义表示。它可以表达 UserIntent、TaskConstraint、Decision、Observation、ArtifactReference、ToolInvocation、ToolReceipt、Mutation、Verification、Checkpoint、Failure、AgentSpawn、AgentMessage 和 AgentResult。Agent IR 是带来源映射的派生视图，不替代 Canonical State，也不是外部 DSL。

**Executive Runtime**：从带来源的输入派生 Intent、Evidence、Progress、Checkpoint 和 Verification 诊断的 Kernel Runtime。User Intent Ledger 只来自用户 Message；v1 Verification Contract 只来自显式 `executive.verification` 配置。Result、Artifact、ModelAttempt 与 Project Receipt 只能补充 Evidence、Progress、Checkpoint 或诊断，不能增加用户要求或验收条件。

**Evidence Receipt**：Executive Runtime 从已提交 Result、Artifact、ModelAttempt 或 Project Receipt 派生的证据记录。它必须携带来源 ID/version/digest，不能成为隐藏事实或驱动 Canonical State。

**Project Receipt**：由 `effect_scope=workspace_write|full` 的终态 Call、Result 和 Artifact 派生的 Evidence Receipt。它只记录来源和 digest，不建立第二份工作区事实。

**Working Checkpoint**：Executive Runtime 对当前 Evidence Receipt 来源和 digest 的派生汇总。它不是 Message、ContextItem 或持久化业务状态。

**User Intent Ledger**：从用户可见输入和显式配置派生的目标与约束视图。它必须保存来源 ID/version/digest，不得从模型输出或隐藏 Memory 增加用户意图。

**Verification Contract**：`executive.verification` 中显式声明的验收条件。每项有唯一 ID、描述、来源版本和 digest。当前 Completion Gate 只记录未配置或待验证诊断且不阻止完成。系统不能从普通 Message、模型输出或隐藏 Memory 推断新的要求。

**Progress Guard**：根据 Evidence Gain、Zero-Gain Streak 和 Verification Contract 生成的进度诊断。它必须先只记录诊断。只有显式 Context 输入或已声明的 Completion Gate 可以影响后续执行。

**Subagent Barrier**：直接 Child Agent 非终态 Run 的来源化诊断。v1 只记录 `clear|waiting`，并固定 `blocking=false`。它不得阻止 Parent Agent 完成。

**Worktree / Write Lease**：Capability 执行使用的工作区与写入占用语义。Write Lease 必须映射为 Resource Claim，并复用 Instance Claim Coordinator 的 admission 与 CAS，不建立第二套锁。

**PendingMessage**：下一次 `BeginStep` 按 FIFO 消费的消息。所有入队路径都会复用目标 Agent 的唯一非终态 Run；只有不存在非终态 Run 时才创建 `READY` Run。入队不得改变既有 Run 的状态。普通 Run 终结时，如果仍有尚未消费的 PendingMessage，Store 在同一事务中创建只承接这些消息的新 `READY` Run；它不恢复旧 Run。`COMPACTION_FAILED` 例外，必须等待显式 retry。

**PendingMessage 管理**：用户可以在消费前编辑 `origin=user` 的 Message 正文、撤回 PendingMessage，或原子替换同一 AgentSession 的完整待处理顺序。操作使用对象 revision 和 AgentSession `pending_revision`；消费后不得改写已经进入 Full Context 的事实。

**`initial_step_pending`**：新 Subagent 需要从初始或复制 Context 开始首个 Step 时的持久化 Run 标记。

**`tool_continuation_pending`**：Tool Result 已经 Yield，但还没有通过下一次模型请求发送时的持久化 Run 标记。该标记可以在没有 PendingMessage 时触发 `BeginStep`。

## Subagent Tool

**`subagent_create`**：创建 Child。它接受 `fork_context=full|compact|none`、完整 Model Reference `model`、`model_reasoning_effort` 和初始内容。

**`fork_context=full`**：复制 Parent 选定的 Full Context 范围。Message 和 Compaction 创建副本。Result 和 Artifact 保留引用。不得把 Parent Work Context 的本地裁剪结果写成 Child Full Context 事实。

**`fork_context=compact`**：先构造 Parent Full Context 和 Work Context。只有 preflight estimate 超过阈值时，才按顺序在 Work Context 上执行本地转换。然后总结 Preserved Segment 之前的 Full Context 前缀。相同 Full Context、Work Context、RequestContextFrame、estimator、模型和配置使用 single-flight。每个 Child 保存自己的 Preserved Segment 正文副本。存在摘要时，Child 也保存自己的 Compaction 副本。

**`fork_context=none`**：不复制 Parent Context。Child 只取得系统配置和显式初始内容。`initial_prompt` 和 `initial_message` 至少有一项必须非空。

**`subagent_message`**：向同一 Task 中的指定 Subagent 发送 PendingMessage。目标保存独立 Message 正文。

**`subagent_broadcast`**：Root 向全部直接 Child 发送消息。Subagent 向 Parent 和全部兄弟 Agent 发送消息，并排除自己。每个目标保存正文副本。

## Context

**ContextItem**：AgentSession 中的有序项。类型为 `message`、`result`、`artifact` 或 `compaction`。

**完整上下文（Full Context）**：AgentSession 的 Canonical Context 流。它保留该 Session 的全部上下文事实和来源关系，不因为模型窗口而删除或覆盖历史。逻辑上至少包含 `system`、`user`、`tool_list`、`tool_choice`、`tool_result`、`artifact`、`compaction` 和必要的运行输入。它可以由多个规范化表联合物化，但任何一类 Provider-visible 事实都不得只存在于临时 Prompt 中。

**工作上下文（Work Context）**：从 Full Context 派生的、用于下一次 LLM 请求的可替换快照。它通常包含当前 `system`、最近 Compaction 之后的消息、当前 `tool_list`、`tool_choice`、`tool_result` 和本地裁剪结果。Work Context 不是 Canonical State，不拥有独立事实；它可以被丢弃并从 Full Context 重建。

**RequestContextFrame**：一次目标模型请求的完整 Provider-neutral 输入框架。它明确承载 `system`、`messages`、`tool_list`、`tool_choice`、`tool_result`、输出预留和必要动态输入。Frozen Provider Request 必须从固定的 RequestContextFrame 派生；Provider retry 不得重新裁剪或修改该框架。

**Full Context revision**：Session 完整上下文的事实版本，使用现有 `context_revision` 表示。追加、编辑、Override、可见性、TurnGroup 重排或 LLM Compaction 提交都会递增它。`snip`、`microcompact`、Tool Result Budget 和其他本地 Work Context 转换不得递增它。

**Work Context Snapshot**：一次 Work Context 派生结果。它至少绑定 Full Context revision/high water、最近 Compaction boundary、RequestContextFrame digest、目标 Profile/Schema digest、本地处理规则版本、Work digest、估算 token 信息和来源映射。活动 Runtime 可以用新 Snapshot 替换旧 Snapshot，但已冻结的 Processed Context 和 Frozen Provider Request 不得原地修改。

**有效 Full Context 范围**：从最近 Compaction 到最新项的默认模型历史范围。它是 Work Context 的默认来源范围，不是 Full Context 的存储范围。没有 Compaction 时，默认范围从第一项开始。

**Context Build**：Context Builder 读取 Full Context 和 RequestContextFrame，验证 TurnGroup、Override 和来源关系，并取得或派生 Work Context Snapshot。它不把 Full Context 截断为最近范围后再保存。

**Context Build Preview**：使用同一纯计算管线预览 Full Context 摘要、Work Context Snapshot、RequestContextFrame、来源映射、Override、预算和 Prompt 分段的只读操作。它不消费消息、创建 Attempt、修改 Work Context 或调用外部服务。

**TurnGroup**：不能被 Context Projection、Compaction 或 Fork 拆开的模型协议单元。它包含同一 Assistant response 的 text、thinking、全部 `tool_use` part 及其 Result。

**ContextOverride**：用户为不能直接改写的 TurnGroup、ContextItem、Assistant Message part 或 Call 指定的模型可见替代内容或注释。Override 归属于一个 TurnGroup，并用稳定 selector 精确定位来源；Assistant Provider-neutral part 必须有稳定 `part_id`。它不修改原 Message、Result、Artifact 或 Call，但本身是 Full Context 的可见事实，并在派生 Work Context 前应用。

**Context Budget Plan**：一次请求前置处理对上下文窗口、输出预留、安全余量、RequestContextFrame 和 Work Context 的确定性计划。它包含本次请求前的 token estimate、阈值、估算可信度、本地转换结果和最终决定。决定使用 `reuse|local_project|compact|reject`。它不以历史 Provider usage 代替本次预估。

**Context Projection**：Work Context 上的本地确定性转换。它可以裁剪或折叠低价值内容，但不得修改 Full Context 中的 Message、Result、Artifact、ContextItem 或其他事实，也不得调用外部服务。每次请求只有在 preflight estimate 超过阈值时才执行这些阶段。

**Projection Decision**：对 Work Context 中一个或多个来源内容作出的可检查本地转换决定。Decision 可以通过独立 best-effort 缓存写入以复用工作快照；写入失败不得影响 ModelAttempt 或其他业务状态。多来源 Decision 必须使用全部依赖的 Full Context 来源摘要、Work Context source digest 和 Override 摘要。只有来源、工作快照、估算器、阶段版本和配置摘要全部匹配时才能复用。用户可以重置。

**Tool Result Budget**：Context Projection 的第一层。它把过大的 Result 转成带来源 ID、省略标记和 Artifact 引用的模型输入片段。完整 Result 保持不变。

**`snip`**：Work Context Projection 的局部转换。它对单个过长文本 part 做局部裁剪，并保留来源和省略范围。它只替换当前 Work Context，不修改 Full Context。

**`microcompact`**：Work Context Projection 的局部转换。它按完整 TurnGroup 压缩较旧 Tool turn，同时保留 Call、outcome、错误和 Artifact 引用。它只替换当前 Work Context，不修改 Full Context。

**Context Collapse**：Context Projection 的第四层。它把符合条件的较旧完整片段折叠为结构化视图。该视图不持久化。

**Compaction**：使用 LLM 把 Full Context 的较旧前缀总结为普通 `kind=compaction` ContextItem 的持久化操作。它是唯一可以向 Full Context 写入摘要并产生新 Full Context revision 的上下文缩减操作；提交后必须从新的 Full Context 重建 Work Context。它没有独立的历史指针。

**Preserved Segment**：完整 Compaction 后复制到新 Compaction boundary 之后的近期完整 Context 片段。它不得拆开 TurnGroup。Universal TEL 的 `safe` token 估算用于 token 软预算；它不代表 Provider exact usage。

**`compact_before(pivot)`**：在未锁定完整 TurnGroup 起点前执行手动 Compaction，并把 pivot 到最新项作为 Preserved Segment。当前架构不提供 `compact_from`。

**Automatic Compaction**：请求前置 token estimate 在本次局部 Work Context 转换后仍超过输入阈值时，在 Provider 请求前执行的 Compaction。可靠 Provider usage 仍用于 postflight 诊断和校准，不替代本次 preflight estimate。

**Reactive Compaction**：Provider 在输出任何 text、thinking 或 Tool part 前拒绝过长 Work Context 时，系统每 Step 最多执行一次的恢复性 LLM Compaction。它写入 Full Context、重建 Work Context，并为同一 Step 创建新的 ModelAttempt；不得重试 Call。媒体过大错误不进入该流程。

**锁定范围**：最近 Compaction 之前的 ContextItem。原 AgentSession 不能编辑或重排该范围。

**Context Fork**：从完整 TurnGroup 末项向前复制到新 AgentSession。Message、Compaction、TurnGroup 和适用 ContextOverride 映射为新副本。Result 和 Artifact 保留引用。新 Session 可以独立编辑复制内容。

**Prompt Prefix Manifest**：ModelAttempt 的 metadata-only 有序段摘要。它保存来源版本、字节数、token 数、digest 和缓存资格，不保存完整 Prompt，也不阻止 Context 编辑。

**Context Source View**：Context Builder 在一次 preparation 开始时读取的 Full Context 持久化事实视图。它绑定 Session、Full Context revision/high water、Compaction 边界、ContextOverride、Pending 输入和全部来源摘要，但不包含目标 Model Harness Profile、Work Context、Projection、Budget 或 Processed Context。

**Processed Context**：从一个固定 Work Context Snapshot 和 RequestContextFrame 完成 Processing 后得到的不可变、目标模型特定的 Provider-neutral Context。它包含有序 Segment、来源映射、Projection Decision、Budget Plan、Strategy ID/version、Work Context digest 和 `context_projection_digest`。Harness 只能通过新的 Work Context source 或 sibling preparation 产生新对象，不能回写已完成对象。

**Prepared Model Attempt**：Runtime 从一个 Frozen Sampling Round 或 Frozen Compaction Operation Source 为一个目标 Model Reference/Profile 派生的不可变 preparation package。它包含 Processed Context、Tool Materialization（仅 Agent）、Frozen Provider Request、Cache Plan 和摘要。它不是 Canonical State、新 ModelAttempt 实体或独立状态机。

**Tool Materialization**：把固定 Attempt Schema Manifest 按其 canonical order 转换为 Provider-neutral Tool Schema 和 instruction 的过程。它不得重新排序，也不得读取当前 Capability Registry。

**Transport Envelope**：Provider Adapter 每次派发时构造的 Authorization、临时凭据、request/trace ID、deadline、连接头和 AbortSignal。它不属于 Frozen Provider Request，也不进入 Request 摘要。`provider_retry` 可以重建 Envelope。

**Segment stability**：Provider-visible Segment 的显式稳定性声明。值为 `stable`、`dynamic` 或 `unknown`。声明只能来自 Context Compiler、Model Harness Profile、Runtime Schema 或用户配置。系统不得扫描正文猜测稳定性。

**Prefix Barrier**：纯 Prefix Cache 中第一个 `dynamic|unknown|ineligible` Segment。Barrier 之后的 Segment 即使为 `stable`，也必须标记 `prefix_reachable=false`。

**Provider-visible fingerprint**：Cache Planner 根据有序 Provider-visible 段的容器、类型和正文计算的版本化稳定摘要。Cache Plan 保存 `provider_visible_fingerprint_version`，每个 Prefix Manifest entry 保存 `fingerprint_version`。它们只用于区分算法版本和解释摘要，不能作为业务状态或输入授权。

**Cache Planner**：在进程内读取已经固定的 Provider-visible 段、显式 Segment stability 和 Provider cache policy。它输出 metadata-only Prompt Prefix Manifest、Provider-visible fingerprint、Prefix Barrier、首个 prefix divergence、cache usage 诊断和 breakpoint 计划。它不得扫描或改变正文，也不得改变 Schema、Policy、Call、Result、Recovery 或输出顺序。Planner 抛错时，Runtime 生成 `cache_planner_failed` 降级 metadata，并继续发送未加 cache hint 的 Frozen Provider Request。当前架构只记录计划，不把 breakpoint 映射到 Provider wire。

**Provider Cache Adapter**：Provider Adapter 内读取可靠 cache usage 的兼容边界。当前架构不应用 Provider wire hints，并在使用 Cache Planner 的 Agent Attempt 中固定记录 `hints_applied=false`。Adapter 不得重写、重排、合并、截断或删除模型输入。

**Frozen Sampling Round**：`kind=agent` 一次逻辑采样的进程内 Provider-neutral input-only 来源快照。它固定 Full Context Source View、Full Context revision/high water、Attempt Schema Manifest、Pending 输入、token estimator、配置快照和 Routing/Fallback Plan。它不包含目标 Profile、Work Context Snapshot、Projection、Budget、Processed Context、Tool Materialization、Cache Plan 或 Frozen Provider Request。`provider_retry` 复用同一个 Prepared Model Attempt；`fallback` 从同一 Round 创建目标 Profile 专属 sibling Prepared Model Attempt，不得读取新 Full Context、PendingMessage、Capability 或配置。两者都只允许在首内容前且没有 Call 时发生。Reactive Compaction 创建新 Round。

**Frozen Compaction Operation Source**：`kind=compaction` 的进程内 input-only 来源快照。它固定 operation purpose、源 Full Context revision/high water、Full Context source digest、Work Context digest、RequestContextFrame/Projection/Prefix digest、待总结前缀、Preserved Segment 选择、`roles.compactor` 的有效配置、Model Reference 和 Routing/Fallback Plan。它不包含完整 Profile、Processed Context、Cache Plan 或 Frozen Provider Request，也不包含 Agent PendingMessage、Attempt Schema Manifest 或 Capability。Compaction retry 复用同一 Prepared Model Attempt；fallback 只从同一 Source 创建目标 Profile sibling preparation，不得吸收其间的 Full Context、配置或 Role 变化。

**Session Memory**：Compactor 或用户输入形成的长期信息。当前架构没有隐藏 Memory 事实层。持久 Memory 必须表现为可见 Message、Artifact 或 Capability 输入。

**Failed Attempt Side-Effect Ledger**：ModelAttempt 或其所属 Step 在失败、取消或 Recovery 中非正常终结且已经创建 Call 时追加的可见 Message。它按 `call_ordinal` 记录 Call、Result、`outcome_unknown` 和错误，使下一次 Context Build 不会遗忘已发生的副作用。即使模型流已完成、Step 在等待 Call 时才中断，也使用该 Ledger。

**Message 引用范围**：Message 只能在所属 Agent 内引用。跨 Agent 发送或 Fork 必须复制正文。

## Policy 与 Call

**Policy preset**：`Capability ID -> policy` 的映射。预设名称不代表权限，用户可以修改或新建预设。

**Policy**：每个 Capability 保存的单值。可选值为 `read_only`、`workspace_write`、`external`、`ask`、`auto_approve` 或 `full_access`。`full_access` 只对已分配的 Capability 生效，直接进入 `QUEUED`，并在共同 Adapter/Executor 路径中跳过 Workspace containment。

**Auto Review**：`auto_approve` Policy 使用的模型判定。Store 只持久化 Call 和 `auto_review_passed`。Policy Runtime 在进程内调用配置的模型。它不创建 ModelAttempt，不保存 Prompt、响应、usage、Cache、Profile、retry 或 fallback 记录。只有结构化 `approve` 使 `auto_review_passed=true` 并让 Call 进入 `QUEUED`。其他结果使 `auto_review_passed=false` 并让 Call 进入 `state=WAITING`、`wait_reason=user_input`；旧 Call `state=WAITING_USER` 只作为兼容写列。

**CurrentGoalView**：Policy Runtime 从当前 Step 固定的 Run 目标 Message 快照构造的本地确定性视图。Tool continuation Step 继承该 Run 已消费的目标 Message。该视图使用 byte 预算。它只存在于当前进程，不写入 Store。

**Effect scope**：调用的实际影响范围。顺序为 `read_only < workspace_write < external < full`。无法可靠判断时使用 `full`。

**Call**：一次持久化的 Capability 调用。Call 必须先提交，再派发 Adapter。

**Programmatic Tool Calling（PTC）**：一个 ModelAttempt 内的 bounded、tool-heavy 编排路径。PTC 不拥有独立 Policy、Scheduler、Result 或 Recovery；root `programmatic_tool_run` 和 nested Capability Call 都复用普通 Call、Effect、Concurrency、Partition、Adapter 和 Result 合同。

**Provider-hosted PTC**：由目标 Provider 在一次 Provider 请求内执行 program、由 Lens 提供受控 Tool bridge 的 PTC 形态。Lens 不实现本地 JavaScript、Sandbox、Worker fallback 或 hosted-program continuation。Lens 的 `programmatic_tool_run` 概念输入是 `program` 和 Frozen `capabilityIds`，可以由 Adapter lower 为 Provider-native `programmatic_tool_calling`；当前 OpenAI wire input 是 `code`/`fingerprint`，wire output 是 `result`/`status`。Adapter 验证 `fingerprint` 存在后丢弃它，把 `code` 归一化为 `program` 并注入 Frozen `capabilityIds`；`fingerprint` 不进入 Lens Call 参数、Canonical State 或后续 Provider 请求。

**PTC nested Call**：由 hosted program 发出的 Capability Call。它必须属于同一 Attempt，`parent_call_id` 必须指向 root `programmatic_tool_run` Call，并重新执行目标 Schema、Policy、Effect 和 Concurrency。交互式 Policy 返回 `POLICY_REQUIRES_DIRECT_CALL`，不把 hosted program 置于长期等待。nested Result 保留在 Store 和 program 内，不独立进入 Model Context。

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

**Tool ordinal**：Provider Adapter 按 LLM 返回的 Tool choice 逻辑顺序分配的稳定序号。`tool_start`、`tool_delta` 和 `tool_end` 必须携带同一个 ordinal。

**Yield**：模型流关闭且本 Step 的全部 Call 都进入终态后，Store 在一个事务中按 `call_ordinal` 把根 Call 的整批 Result 加入 Context，并设置 Call 的 `yielded_at`。普通失败 Result 与成功 Result 使用同一屏障。单个 Call 失败不得自动终结 Run；PTC nested Result 不独立 Yield。

## 状态

| 对象 | 状态 |
|---|---|
| Run state | `READY`、`RUNNING`、`WAITING`、`TERMINAL` |
| Step state | `RUNNING`、`WAITING`、`TERMINAL` |
| ModelAttempt state | `PREPARED`、`RUNNING`、`TERMINAL` |
| Call state | `WAITING`、`QUEUED`、`RUNNING`、`TERMINAL` |

**Call outcome**：与 Call state 分离的执行结果。值为 `success`、`failed`、`cancelled` 或 `interrupted`。

**`outcome_unknown`**：Call 已派发，但 Harness 无法确认副作用结果。系统不得自动重试该 Call。

当前直接 Schema 只保存 canonical 生命周期。Run、Step、ModelAttempt 使用 `state/outcome`；Call 使用 `state/wait_reason/outcome`、`outcome_unknown` 和独立 `revision`。没有 legacy shadow、canonical-to-legacy trigger 或旧 migration 状态列。

## Result、事件与恢复

**Result**：Call 的唯一规范化结果。它可以包含文本、结构化数据和 Artifact 引用。

普通 Call 的 Adapter 错误、validation error、超时、非零退出或 Result normalizer 错误都必须形成规范化 Result，并使用对应 `outcome`。只要模型流本身仍可完成，该失败不终结 Step 或 Run。系统等待本 Step 全部 Call 终态，再整批 Yield。

**Artifact**：Result 或 Context 引用的文件内容。多个 Agent 可以引用同一个 Result 或 Artifact。

**File History**：`write_file`/`edit_file` 每次改动的修改前后字节，由 Executor 持久化在 Workspace 之外、Executor 独占的 Git 对象库中，按 `(workspace_id, call_id)` 定位。它不是 Artifact，也不进入 Result：模型永远看不到它，也不计入 `outputLimitBytes`。Core 不保存文件字节、内容哈希或 patch。

**Revert**：把一个或多个既有 `write_file`/`edit_file` Call 改过的文件还原到该 Call 之前的状态，由 `revert_call` Capability 触发、Executor 执行。还原前对每个路径校验磁盘内容仍是该 Call 写下的那份；不符则整批拒绝并报告冲突，除非显式 `force`。`terminal_command_run`/`git_run` 不记录、不可 revert。revert 自身也是一次被记录的改动，因此可以被 revert。

**Worker**：进程类 Capability 使用的普通 OS 子进程。它支持固定工作目录、超时、取消和输出限制。Harness 不承诺 OS 隔离。

**Runtime Snapshot**：客户端在 SQLite 只读事务中读取的有界运行状态。它包含未归档 Task、当前运行对象、PendingMessage、attention 和关联 revision。终态历史通过分页 Route 读取。

**`state_revision`**：每次客户端可见 SQLite 业务提交递增的实例级 revision。Runtime Snapshot、`entity.changed`、`attention.required`、`subscription.ready` 和 SSE 心跳都携带该值。Projection Decision 和其他性能缓存写入不递增该值。

**`metadata_revision`**：Config、pair 文件或相关诊断每次发生客户端可见变化时递增的进程级 revision。Runtime Snapshot、`subscription.ready` 和 SSE 心跳携带该值。Server 重启后由新的 `instance_epoch` 隔离。

**Task Archive**：停止 Task 新执行并把 Task 排除出默认 Runtime Snapshot 的逻辑状态。归档不删除历史。

**Controlled Purge**：对已归档 Task 执行的显式物理清理。Store 必须先验证无运行对象和跨 Task 引用，再删除数据库对象。Artifact 文件在事务提交后清理。

**RuntimeEvent**：内存中的临时通知。它不持久化，也不补发。客户端先建立 SSE 并缓冲事件，收到 `subscription.ready` 后读取 Runtime Snapshot。每个 SQLite 业务事务最多产生一个列出全部变更引用的 `entity.changed`。客户端使用 `state_revision` 检测遗漏并重新读取 Snapshot。

**结构化日志**：记录组件、对象 ID、状态、耗时、配置摘要、错误码和输出大小的诊断记录。日志不是业务事实。

**本地可观测性基线**：有界轮转 JSONL 结构化日志、低基数 Prometheus 文本指标和有界进程内 Trace。它们都是派生诊断，不得包含正文、Secret、Pair 内容或本地路径，也不得驱动 Canonical State。

**Canonical State**：SQLite 已提交的业务状态。它是唯一业务事实源。RuntimeEvent、SSE、日志、Projection Decision、Cache Plan、Provider-visible fingerprint 和 Provider cache usage 都不能驱动业务状态。Lens 不使用 Event Sourcing 重建 Canonical State。

**Recovery**：Server 启动时终结中断对象的过程。`state=PREPARED` 或 `state=RUNNING` ModelAttempt 进入 `state=TERMINAL`、`outcome=interrupted`；执行中的 Call 形成 `state=TERMINAL`、`outcome=interrupted` Result。中断的 Agent Step 及其所属 Run 进入 `state=TERMINAL`、`outcome=interrupted`，其尚未执行的 Call 形成取消 Result。没有中断 Step 的 `READY` Run 保持不变。中断的 Automatic Compaction 使关联 Run 进入 `state=TERMINAL`、`outcome=failed`、`error_code=COMPACTION_FAILED`。系统不恢复 Agent 工作流，也不自动重试。

## 核心关系

```text
Project 1 -- N Task
Project 1 -- 1..N Workspace
Workspace 1 -- N WorkspacePath
Task 1 -- N Session
Session 1 -- 1 Root Agent
Session 1 -- N Agent
Agent 0..1 parent -- N direct child Agent
Workspace 1 -- N Agent
Workspace 1 -- N user Direct Call
Agent 1 -- 1 AgentSession
AgentSession 1 -- N Run
Run 1 -- N Step
Step 1 -- N kind=agent ModelAttempt
Compaction operation 1 -- N kind=compaction ModelAttempt
LLM-owned Call 1 -- 0..1 Auto Review Policy decision
Step 1 -- N LLM-owned Call
kind=agent ModelAttempt 1 -- N LLM-owned Call
Call 1 -- 0..1 Result
AgentSession 1 -- N ContextItem
AgentSession 1 -- N PendingMessage
```

## 命名规则

- 使用 `Project`、`Task` 和 `Session` 指代用户可见的导航资源。
- 使用 `AgentSession` 指代 Agent 的内部运行 Session。Access 不存在登录 Session。
- 使用 `Root Agent` 和 `Subagent` 描述关系，不要把它们写成两种实体。
- 使用 `ContextItem`，不要使用旧术语 `ContextEntry`。
- 使用 `ModelAttempt` 表示一次 Provider 请求，不要把 retry 或 fallback 写成覆盖原 Step 输入。
- 使用 `Frozen Sampling Round` 表示 retry/fallback 使用的进程内 input-only 来源快照。不要把 Profile、Projection、Budget、Processed Context 或 Request 写入 Round，也不要把 Round 写成持久化实体、可恢复工作流或独立状态机。
- 使用 `Prepared Model Attempt` 表示 target-specific preparation package。不要把它写成 ModelAttempt、Canonical State 或独立状态机。
- 使用 `Processed Context` 表示完成后不可变的目标模型 Context 派生对象。不要把 Cache Planner metadata 写成 Context 变换。
- 使用 `Segment stability` 和 `Prefix Barrier`。不要使用 `volatility` 或 `Volatility Detector` 表示正文自动分类。
- 使用 `Model Harness Profile` 表示模型行为合同。不要用 Provider Adapter 兼容声明替代模型行为兼容声明。
- 使用 `Cache Planner` 表示 metadata-only 输出的规划和诊断。不要把 Provider-visible fingerprint、Cache Plan 或 cache usage 写成业务事实。
- 使用 `Agent Assigned Capabilities`、`Loaded Capabilities` 和 `Attempt Schema Manifest` 区分分配、加载和实际发送。
- 使用 `Result`，不要使用 `Raw Result` 或 `PreparedResult`。
- 使用 `Policy` 和 `Auto Review`。不要引入独立 Review 实体、Route、状态机或 `Approval mode`。
- 使用 `RuntimeEvent` 表示临时通知。不要把它描述为状态或可回放历史。
