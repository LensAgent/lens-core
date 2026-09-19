<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# Lens Harness 一级架构

状态：端到端设计参考，不是当前执行基线。实际执行行为以项目源码、migration、配置、脚本和可复核运行结果为准。

Lens 是单用户、单设备的 Agent 执行系统。Lens Kernel 负责状态、事务、调度、Policy、Recovery 和一致性。外围 Adapter 连接模型、Capability、执行环境、协议、持久化和观测系统。

v1 声明支持 Windows、Linux 和 macOS。当前验收目标是 Windows 11 x64、Linux x64、macOS `darwin-x64` 和 `darwin-arm64`。Lens 不是 Agent/Harness 集合器或集中控制平台。

## 阅读指南

本文回答六个问题：

1. 客户端如何进入 Lens。
2. 配置和核心 Adapter 如何改变 Harness。
3. Task、Agent 和 Subagent 如何组织。
4. Context、Fork 和 Compaction 如何工作。
5. Tool Call 如何实时解析和有序并发。
6. Result、事件和恢复如何工作。

行为设计意图见 [Level 2 架构](./harness-level2-architecture.md)。实现设计参考见 [Level 3 架构](./harness-level3-architecture.md)。

## 1. Access

客户端可以使用 loopback 或 LAN。两种网络都允许 HTTP 或 HTTPS。

```mermaid
flowchart LR
    CLIENT["Native / Browser / CLI / Extension"] --> HTTP["HTTP or HTTPS"]
    HTTP --> ACCESS["Access Server"]
    ACCESS --> PAIR["pair.json"]
    ACCESS --> API["Lens API"]
```

原生客户端每次请求发送 MAC 和硬件 ID。浏览器每次请求发送浏览器指纹。

Access Server 首次发现标识时，在 pair 文件中创建 `isVerified=false` 记录。用户手动改为 `true` 后，客户端可以访问 API。

Lens 不签发登录 Token，也不创建 Cookie Session。MAC、硬件 ID 和浏览器指纹是用户维护的设备白名单标识。

验证通过后，HTTP API 必须向 WebUI、GUI 和 TUI 提供完整的用户交互面。该读取面包括对象 detail、批量读取、Run Timeline、TurnGroup、Projection Decision、Step Goal、Capability detail、Config options 和 Runtime 安全摘要。批量读取和聚合查询从同一 SQLite 只读事务生成一致视图。Snapshot 只保留当前运行对象，终态历史仍通过有界 detail、batch 和分页 Route 读取。

## 2. 配置、Adapter 和 Capability

`config/lens.jsonc` 是 Harness 配置来源。用户可以通过 UI 修改配置。Agent 可以按照配置 Skill 直接修改文件。

Provider Adapter 通过 AI SDK npm 包接入。核心包括 `@ai-sdk/openai-compatible`、`@ai-sdk/openai` 和 `@ai-sdk/anthropic`；Kernel 不导入这些 SDK，只调用 SDK 无关的 Model Gateway Port。所有模型标识都使用 `provider/model`，第一个 `/` 分隔 Provider ID。`roles.agent`、`roles.subagent`、`roles.compactor` 和 `roles.auto-review` 使用同一种完整 Role Schema。Agent、Subagent 和 Compactor 走 Model Gateway。Auto Review 属于 Policy Runtime，不创建 ModelAttempt。

Model Harness Profile 固定 Harness 给模型的 Provider-neutral 行为合同，并作为完整结构进入模型输入快照。Profile resolver 读取 Model Reference 对应的显式 `harnessProfile`；没有显式引用时使用内置版本化 `generic` Profile。Provider Adapter 只处理 wire、流事件和 usage。Profile 选择与 Adapter 解析是两个独立步骤。

Context 使用永久本地 Universal TEL `TokenizerPort`。它是零依赖、Unicode-aware 的模型无关近似估算器：`expected` 用于 UI/诊断，`safe` 用于 context budget、裁剪、chunking 和 Compaction。Runtime 保留 `estimated` 与 `budget_verified=false`，不把它描述为 Provider exact tokenizer 或 billing 计数。

```mermaid
flowchart LR
    FILE["config/lens.jsonc"] --> CONFIG["Config Runtime"]
    UI["UI"] --> FILE
    AGENT["Agent + Config Skill"] --> FILE
    CONFIG --> POLICY["Policy"]
    CONFIG --> MODEL["Model defaults"]
    CONFIG --> ASSIGN["Capability assignment"]
    CORE["Core Adapter"] --> HARNESS["Harness Ports"]
    CORE --> REGISTRY["Capability Registry"]
```

Kernel 只调用版本化 Port。Adapter 实现 Port，并声明 Adapter ID/version、Port 版本、平台、Effect scope、并发、错误、取消、Recovery 和 Conformance Test。Strategy 是 Kernel 内的可替换纯计算接口，不是 Port 或 Adapter 替换点。Context Strategy 不得调用模型、网络或 Worker。

Config Runtime 只应用完整且合法的文件。非法变化不会替换最后一次有效配置。

Policy、模型默认值和分配规则可以热加载。监听地址、TLS、数据库路径和 `mcpServers` 需要重启。

v1 不包含 Plugin Runtime、Plugin SDK、插件配置、插件 Route、插件 migration 或 `Context Build Hook`。插件属于 v2+ 候选能力。

既有 Agent 的 Tool、MCP、Function、Skill、LSP 和 Command Assignment 不自动变化。用户必须在 Agent 空闲时手动刷新。

每个 Agent 使用三层 Capability 集合：Assigned Capabilities 是用户允许的全集，Loaded Capabilities 是已经加载的子集，Attempt Schema Manifest 是本次模型请求真正发送的有序 Capability Definition 输入，包含各 Definition 的 Callable Schema 和/或完整 instruction surface。`capability_search` 始终可用，用轻量 Catalog 发现按需 Capability；新加载的 Definition 从下一次模型请求开始生效。Manifest 在 ModelAttempt 创建时相对于当时的 Loaded 和 Assigned 快照验证，之后保持不变。

`mcpServers` 是 restart-only 配置。启动时，MCP Client Adapter 对每个 Server 使用 `POST` Streamable HTTP 请求 `tools/list`，跟随 opaque `nextCursor`，按 `ttlMs`/`cacheScope` 处理工具目录，并把每个有效工具注册为 `kind=mcp` Capability。发现或单个工具校验失败只跳过对应 Server 或工具，并写诊断，不阻断整个 Lens readiness。当前只实现 MCP `2026-07-28` 的 `tools/list`、`tools/call`、JSON Schema、`x-mcp-header` 和 MRTR；不实现 initialize、Session、stdio、旧 HTTP+SSE、Resources、Prompts、Tasks 或 OAuth。

## 3. Project、Workspace、Task、Session 与 Agent

用户可见的资源关系是 `Project -> Task -> Session -> Root Agent -> Subagent`。左侧导航只展示 Project、Task 和 Session。Agent 和 Subagent 在当前 Session 内管理。

一个 Project 可以包含多个 Task 和一个或多个 Workspace。每个 Project 有一个默认 Workspace；Workspace 保存一个或多个实际操作系统文件夹路径。一个 Task 可以包含多个聚合 Session。一个聚合 Session 只有一个 Root Agent，但可以包含多个 Subagent。

聚合 `Session` 与内部 `AgentSession` 不同。聚合 Session 保存用户导航、Agent Tree 和归属关系。每个 Agent 独立拥有一个 AgentSession，用于保存 Context、PendingMessage 和 Run。Root Agent 与 Subagent 共享聚合 Session，但不共享 AgentSession。

Root Agent 默认使用 Project 默认 Workspace。Subagent 和 Fork 继承来源 Agent 的 Workspace；空闲 Agent 可以切换到同一 Project 的其他 Workspace。文件、命令、Git、LSP 和 Skill discovery 都通过 Workspace 路径执行。`projects.root` 只保留为迁移兼容列，固定为 `.`，不代表文件系统工作目录；Workspace 也不是 OS Sandbox。

每个客户端请求和 SSE 订阅显式绑定一个 Active Project Context。Facet 切换 Project 时取消旧请求、清理该 Project 的查询缓存，并重新执行事件订阅和 Snapshot 握手。Project Registry 只定位每个 Project 的 SQLite 与 Artifact 存储；SQLite 中的 Project 行保存名称、归档状态和 revision。

```mermaid
flowchart TD
    PROJECT["Project"] --> TASK["Task"]
    PROJECT --> WORKSPACE["Workspace\n1..N OS folders"]
    TASK --> SESSION["Session"]
    SESSION --> ROOT["Root Agent<br/>parent_agent_id = null"]
    WORKSPACE --> ROOT
    ROOT --> CHILD_A["Subagent C<br/>parent_agent_id = Root"]
    ROOT --> CHILD_B["Subagent D<br/>parent_agent_id = Root"]
```

Root Agent 和 Subagent 使用相同的 Agent、AgentSession、Run、Step 和 Call 实现。系统只通过 `parent_agent_id` 和生成的 `is_subagent` 判断 Agent 关系。聚合 Session 通过 `agents.session_id` 关联 Root Agent 和 Subagent。

Kernel 可以把 Canonical State 投影为进程内 Agent IR。Agent IR 表达 Intent、Constraint、Decision、Observation、Artifact、Tool、Mutation、Verification、Checkpoint、Failure 和 Agent 协作语义。不同 Model Harness Profile 可以把同一 Agent IR 编译为不同 Provider-neutral Request。Agent IR 不替代 SQLite，也不建立新的 Agent 实体。

Executive Runtime 从用户 Message、显式配置、已提交 Result、Artifact、ModelAttempt 和 Project Receipt 派生 User Intent Ledger、Evidence、Progress Guard、Checkpoint 和 Verification 诊断。User Intent Ledger 只来自用户 Message；v1 Verification Contract 只来自 `executive.verification` 配置。Result、Artifact、ModelAttempt 和 Project Receipt 只能补充 Evidence、Progress、Checkpoint 或诊断。当前 Completion Gate 只记录诊断且不阻止完成。所有派生项必须有来源和 digest。系统不得依赖隐藏 Memory 或旁路状态机。

`subagent_list` 是查询结果。数据库不重复保存该列表。

每个 Agent 独立管理 Run。Parent 的完成、失败或取消不会自动结束 Child。Direct Call 是当前 ProjectRuntime 内的全局入口，不属于 Task、聚合 Session 或 Agent。请求可以选择该 Project 内的 Workspace；未选择时使用默认 Workspace。解析后的 `workspace_id` 与 Call 一起持久化，并同时用于并发分析和执行。

## 4. Subagent Tool

Agent 使用三个结构化 Tool：

- `subagent_create`
- `subagent_message`
- `subagent_broadcast`

HTTP 的三条 Subagent Route 与这些 Tool 共用 `AgentRuntime` 和 Store Command。HTTP 不创建第二套 Agent 实体、关系规则或执行状态机。HTTP 创建和消息入口使用持久化 `Idempotency-Key` 账本，重放相同请求时返回原响应。

`subagent_message` 为目标 Agent 创建新的 Message 和 PendingMessage。

`subagent_broadcast` 为每个目标复制 Message 正文。不同 Agent 不共享 Message。

`subagent_create.fork_context` 有三种值：

| 值 | 初始 Context |
|---|---|
| `full` | 复制 Parent 选定的 Full Context 范围 |
| `compact` | 从 Parent Full Context 派生 Work Context，超阈值时本地处理并压缩较旧前缀，再复制摘要和近期完整片段 |
| `none` | 只使用 Child 配置和初始消息 |

连续的 compact 创建可以复用同一次压缩输出。每个 Child 仍保存自己的摘要和近期 Message 副本。Result 和 Artifact 保留引用。

## 5. Context、Compaction 与 Fork

Context 支持追加、编辑、Override、重排、Compaction 和 Fork。未锁定 Message 可以直接编辑；Result、Artifact 和 Tool 事实保持原样，用户可以通过稳定 selector 对完整 TurnGroup、单个 ContextItem、Assistant part 或 Call 设置 ContextOverride，改变后续模型看到的内容。每次成功修改递增 `context_revision`，不影响已经派发的 ModelAttempt。

Lens 同时维护 Full Context 和 Work Context。Full Context 保留 Session 的全部上下文事实和来源关系，包括 `system`、`user`、`tool_list`、`tool_choice`、`tool_result`、Artifact 和 Compaction；Work Context 是用于下一次模型请求的可替换派生快照。

```text
older history
    [Message]
    [Message]
    [Compaction]  <- Work Context 的默认历史边界
    [Message]
    [Result]
    [Message]     <- Full Context 继续保留全部事实
```

Context Builder 先读取 Full Context，构造包含 `system`、消息、`tool_list`、`tool_choice`、`tool_result` 和 Pending 输入的 RequestContextFrame，并取得可复用的 Work Context Snapshot。每次请求前先计算 token estimate；只有超过输入阈值时，才在 Work Context 上依次尝试 Tool Result Budget、`snip`、`microcompact` 和可选 Context Collapse。处理后再次 estimate。所有本地转换都直接替换 Work Context，不修改 Full Context、ContextItem、Message、Result、Artifact、Call 或 `context_revision`。Projection Decision 只服务 Work Context 重建和诊断。

同一 Assistant response 的 text、thinking、全部 Tool Call 和 Result 是不可拆分的 TurnGroup。完整 Compaction 只总结较旧前缀，并保留近期完整 TurnGroup。摘要作为普通 ContextItem 和 Message 正文保存。Lens 不维护独立 Compaction 状态机。用户可以在合法 TurnGroup 边界执行 `compact_before(pivot)`。

每次模型请求都生成 Context Budget Plan，记录 token estimate、估算可信度、输入阈值、Work Context 本地处理结果和最终决定。它不以历史 Provider usage 代替本次 preflight estimate。

如果 Work Context 在本地转换后仍超过输入阈值，Lens 在 Provider 请求前执行 LLM Compaction。Compaction 将摘要和 Preserved Segment 追加到 Full Context，递增 Full Context revision，并从新的 Full Context 重建 Work Context。可靠 Provider usage 只作为 postflight 诊断和估算器校准。

每次 LLM Compaction 固定 Frozen Compaction Operation Source，其中包含 Full Context revision/high water、Work Context digest、待总结前缀、Preserved Segment 选择和 `roles.compactor` 配置。`provider_retry` 复用冻结的 Compaction preparation；fallback 只从该 source 创建目标 Profile sibling preparation。Automatic Compaction 失败时，当前 `READY` Run 进入 `state=TERMINAL`、`outcome=failed`、`error_code=COMPACTION_FAILED`。PendingMessage、Run 目标 Message 和 Step pending 标记保持不变。用户修改 Compactor 或 Provider 配置后，显式创建新 Run 重试。系统不自动重试。

Provider 可以在输出任何内容前拒绝过长 Prompt。此时 Lens 可以为该 Step 执行一次 Reactive Compaction，并创建新的 ModelAttempt 重试模型请求。Lens 不重试 Call。媒体大小错误直接终结 Step。

最近 Compaction 之前的项在当前 Agent 中不能编辑。用户可以从更早位置 Fork。Fork 创建同一 Task 中的新 Agent 和新 Session。

Fork 复制 Message、ContextItem 和适用的 ContextOverride。Result 和 Artifact 继续引用原记录或原文件。

Agent Context preparation 从 Context Source View 创建 input-only Frozen Sampling Round。Runtime 为目标 Model Reference/Profile 执行 target-specific Projection、Budget 和 Context Strategy，并封存不可变 Processed Context。Agent IR Compiler 从固定来源生成带来源 ID/version/digest 的 Agent IR。Attempt Schema Manifest 固定 canonical tool order。Tool Materialization 只保序。Model Compiler 再把 Agent IR、Processed Context、Tool Materialization、Profile 和 sampling settings 编译为 Frozen Provider Request。

每个 Provider-visible Segment 使用显式 `stability=stable|dynamic|unknown`。Lens 不扫描正文检测 UUID、时间戳、JWT、Hash 或随机 ID。纯 Prefix Cache 把第一个 `dynamic|unknown|ineligible` Segment 作为 Prefix Barrier。Cache Planner 只输出 metadata-only Prompt Prefix Manifest、Provider-visible fingerprint、Barrier/divergence/cache usage 诊断和 breakpoint 计划。当前架构不把 breakpoint 映射到 Provider wire，固定记录 `hints_applied=false`。

Processed Context 和 Frozen Provider Request 完成后不可变。Cache miss、usage、Provider Adapter、RuntimeEvent、新消息、配置变化和后续 Call 都不能修改它。用户编辑或 LLM Compaction 会创建新的 Full Context revision；本地 snip/microcompact 只替换活动 Work Context。Fallback 可以从同一 Frozen Sampling Round 创建目标 Profile 专属 sibling Prepared Model Attempt，但不能修改来源对象。

## 6. 消息与 Step

用户消息和 Agent 消息先进入 PendingMessage。

```mermaid
flowchart LR
    INPUT["User or Agent Message"] --> PENDING["PendingMessage"]
    PENDING --> BEGIN["BeginStep"]
    BEGIN --> FULL["Full Context\nCanonical State"]
    FULL --> WORK["Work Context Snapshot"]
    WORK --> PREFLIGHT["Token estimate\nlocal Work transforms if over threshold"]
    PREFLIGHT -->|within threshold| ROUND["Frozen Sampling Round"]
    PREFLIGHT -->|still over threshold| COMPACT["LLM Compaction\nappend Full Context"]
    COMPACT --> FULL
    ROUND --> PREPARED["Target Profile + Processed Context\nTool Materialization + Frozen Request"]
    PREPARED --> ATTEMPT["ModelAttempt"]
    ATTEMPT --> MODEL["Model stream"]
```

`BeginStep` 只消费事务开始时已经存在的 PendingMessage。模型流开始后到达的新消息进入下一 Step。Step 是逻辑轮次。Frozen Sampling Round 只固定 Full Context 来源、高水位、Pending 输入、Attempt Schema Manifest、配置和 Routing Plan。它不包含 Profile、Work Context Snapshot、Projection、Budget、Processed Context 或 Request。

因此，新消息不会改变已经发送的模型输入。

## 7. 实时 Tool Call

Model Gateway 流式接收 Provider 输出。所有事件绑定 `attempt_id`，旧 Attempt 的迟到事件只能进入诊断。普通文本只发送 UI delta。当前 Attempt Schema Manifest 中的完整 `tool_use` block 才能创建 Call。

MCP Tool Adapter 使用每请求 metadata：`MCP-Protocol-Version`、`Mcp-Method`、必要时的 `Mcp-Name` 和 `Mcp-Param-*`，并在 JSON-RPC `params._meta` 声明 Lens 的 client info 与 `elicitation.form|url`。MCP Server 返回 `input_required` 时，Lens 把 `elicitation/create` 请求保存为 `state=WAITING`、`wait_reason=user_input` 的 Call；用户答案通过 revision CAS 写回 `inputResponses`，再以新的 JSON-RPC request ID 重试原 `tools/call`。`requestState` 只按 opaque string 保存和回显。

```mermaid
flowchart LR
    STREAM["Model stream"] --> BLOCK["Complete tool_use block"]
    BLOCK --> PARSE["Parse + Schema"]
    PARSE --> POLICY["Current Policy"]
    POLICY --> CLAIMS["Resource claims"]
    CLAIMS --> PARTITION["Ordered partition"]
    PARTITION -->|allowed| EXECUTE["Adapter / Worker"]
    PARTITION -->|auto_approve| REVIEW["WAITING + policy_review"]
    PARTITION -->|ask| WAIT_USER["WAITING + user_input"]
    REVIEW -->|approve| EXECUTE
    REVIEW -->|escalate or fail| WAIT_USER
    WAIT_USER -->|user approves| EXECUTE
```

Provider Adapter 按 LLM Tool choice 逻辑顺序分配稳定 ordinal。较晚 block 先完成时只缓冲该 block。前序 ordinal 已提交或记为不完整后，后续完整 block 立即进入 Policy 和 Scheduler。它不等待整个模型响应结束。

Provider 只有在尚未返回任何模型内容且没有 Call 时才能按配置 retry 或 fallback。`provider_retry` 创建新 ModelAttempt，并复用同一个 Prepared Model Attempt 和 Frozen Provider Request。`fallback` 从同一 Frozen Sampling Round 为目标模型创建 sibling Prepared Model Attempt，并重新执行目标 Profile 的 Projection、Budget、Context Strategy、Request 和 Cache Plan。它不得吸收新 Context、PendingMessage、Capability 或配置。收到 text、thinking 或 Tool part 后不得透明重试。

Authorization、临时凭据、request/trace ID、deadline、连接头和 AbortSignal 属于 per-dispatch Transport Envelope。Retry 可以重建 Envelope，但不能改变 Frozen Provider Request。

完整 Tool block 继续在线持久化和调度，不等待模型流结束。失败 Attempt 已经创建 Call 时，Lens 会在这些 Call 终结后追加 Failed Attempt Side-Effect Ledger，使后续 Context 明确看到部分输出、成功、失败和 `outcome_unknown` 副作用。

Policy 使用一个互斥值：

- `read_only`
- `workspace_write`
- `external`
- `ask`
- `auto_approve`

无法判断 Effect Scope 时，系统使用 `full`。已经判定的 Call 不受后续 Policy 热加载影响。

`auto_approve` 不直接通过 Call。Store 先创建 `state=WAITING`、`wait_reason=policy_review` 的 Call。Policy Runtime 在进程内执行 Auto Review。它不创建 ModelAttempt，也不保存模型请求或响应。只有结构化 `approve` 把 `auto_review_passed` 设为 `true`，并把 Call 改为 `QUEUED`。其他结果把该字段设为 `false`，并让 Call 进入 `state=WAITING`、`wait_reason=user_input`。

配置界面把五个 Policy 显示为互斥选项。每个 Capability 只保存一个 `policy` 值。预设名称只标识一组映射，不隐含权限。

核心交互 Capability 使用稳定 ID：`read_file`、`write_file`、`terminal_command_run`、`edit_file`、`glob`、`grep`、`update_plan`、`update_todo`、`ask_user`、`slash_command_list`、`slash_command_run` 和 `subagent_wait`。`ask_user` 把需要用户选择或输入的请求统一持久化为 `user-question-v1`，进入 `state=WAITING`、`wait_reason=user_input`；用户提交答案后，Store 才创建 Result 或重新排队 Call。`update_plan` 和 `update_todo` 写入同一份 Agent Plan。`slash_command_run` 只能调用 Registry 中已注册的 `/xxx` Command，`subagent_wait` 在目标 Subagent 的活动 Run 结束或向当前 Agent 投递 PendingMessage 时返回。

## 8. 有序并行

Scheduler 根据操作类型、目标资源和读写 Claim 判断并发。

```text
parallel: [Read A, Read B, Read C]
    -> serial: [FileEdit D]
    -> parallel: [Read E, Grep F]
```

兼容调用进入同一个 Parallel Partition。写冲突、分类失败和不明确调用形成 Serial Partition。

Partition 按生成顺序执行。前一 Partition 全部完成后，下一 Partition 才能启动。

实例级 Claim Coordinator 还会比较所有 Agent、Step 和 Direct Call 的 `ActiveExecutionLease`。Lease 同时包含 Resource Claim 和并发槽。强制终结的 Call 在底层执行实际结束前仍保留 Lease。跨 Step 冲突或没有可用槽的 Call 保持 `QUEUED`，直到 Lease 释放。

Call 使用以下状态：

```text
WAITING(wait_reason=policy_review|user_input) -> QUEUED -> RUNNING -> TERMINAL
WAITING(wait_reason=policy_review|user_input) -> TERMINAL(outcome=cancelled)
```

Result 可以乱序完成，但必须按 `call_ordinal` 回传模型。普通 Call 失败、超时、validation error、非零退出或规范化错误都形成规范化 Result。单个 Call 失败不终结 Run，也不阻止其他 Call 或后续分区。

## 9. Result 与 Artifact

每个 Call 只保存一个规范化 Result。Lens 不同时保存 Raw Result 和 PreparedResult。Result 的 `structured` 可以是任意 JSON 值；MCP text/image/audio/resource/resource-link content 分别进入文本、Artifact 或结构化结果。

```mermaid
flowchart LR
    OUTPUT["Adapter output"] --> NORMALIZE["Result normalizer"]
    NORMALIZE --> RESULT["One Result"]
    NORMALIZE --> ARTIFACT["Artifact files"]
    RESULT --> CONTEXT["ContextItem reference"]
    ARTIFACT --> CONTEXT
```

大内容写入 Artifact。Result 和 Artifact 可以被多个 Agent 引用。Message 不能跨 Agent 共享。模型流关闭后，Lens 等待本 Step 的全部 Call 进入 `state=TERMINAL` 并拥有 Result，再在一个事务中按 `call_ordinal` 整批 Yield 成功和失败 Result，同时设置 `yielded_at`。

## 10. 状态、事件与恢复

SQLite 已提交 Canonical State 是唯一业务事实。Lens 拒绝 Event Sourcing。RuntimeEvent 只用于实时通知，Cache Plan、Provider-visible fingerprint 和 Provider cache usage 只用于诊断与优化。

```mermaid
flowchart LR
    STORE["Store Actor"] --> SQLITE["SQLite WAL"]
    STORE --> EVENT["RuntimeEvent"]
    EVENT --> SSE["SSE"]
    CLIENT["Client"] --> SNAPSHOT["Snapshot"]
    SNAPSHOT --> SQLITE
```

RuntimeEvent 当前包括：

- `stream.delta`
- `entity.changed`
- `attention.required`
- `runtime.notice`

事件不持久化，也不补发。客户端先建立 SSE 并缓冲事件。收到 `subscription.ready` 后，客户端读取有界 Runtime Snapshot，再按 `state_revision` 和对象 revision 处理增量。心跳、revision gap 或 `instance_epoch` 变化会触发重新握手。

Runtime Snapshot 只包含未归档 Task 和当前运行对象。终态历史使用 keyset pagination Route。用户可以归档终态 Task，并对归档 Task 执行受控清理。清理前必须检查跨 Task Result/Artifact 引用。

模型流失败时，Runtime 保留已完成 Result，终结该 Attempt 的其他 Call，并在存在 Call 时写入副作用账本。Server 重启时，Recovery 把丢失执行上下文的 ModelAttempt、Step、Run 和 Call 标为中断或取消。已经进入物理 `EXECUTING`（canonical `state=RUNNING`）的 Call 不自动重试。副作用不明时，Call 设置 `outcome_unknown=true`。

Server shutdown 先停止 ingress 和新派发，再发送取消并等待宽限期。宽限期后，Store 只提交可以确认的终态。无法确认的对象保持非终态，并由下次 Recovery 处理。Lens 不实现进程级单实例互斥。

## 完整路径

```mermaid
flowchart LR
    CLIENT["Client"] --> ACCESS["Access + pair file"]
    ACCESS --> PROJECT["Project / Task / Session"]
    PROJECT --> AGENT["Root Agent / Subagent"]
    AGENT --> PENDING["PendingMessage"]
    PENDING --> CONTEXT["Override + Context Build"]
    CONTEXT --> ROUND["Frozen Sampling Round"]
    ROUND --> ATTEMPT["ModelAttempt"]
    ATTEMPT --> MODEL["Model stream"]
    MODEL --> CALL["Complete Tool block"]
    CALL --> POLICY["Policy"]
    POLICY --> PARTITION["Ordered partitions"]
    PARTITION --> EXECUTION["Adapter / Worker"]
    EXECUTION --> RESULT["Normalized Result"]
    RESULT --> STORE["SQLite"]
    STORE --> CONTEXT
    STORE --> EVENT["RuntimeEvent"]
    EVENT --> CLIENT
```

## Provider-hosted PTC

当目标 Model 明确支持 hosted PTC 时，Model Compiler 为当前 Frozen Attempt 增加 Lens `programmatic_tool_run` 语义，概念输入为 `program` 和 Frozen `capabilityIds`。Model Gateway 在 Provider Adapter 边界把它映射为 Provider-native tool；当前 OpenAI Adapter 使用 `programmatic_tool_calling`、`code`、`fingerprint`、`result` 和 `status`，验证并丢弃 `fingerprint`，再把 `code` 归一化回 `program`。Root program 和 nested bridge Call 必须在同一次 Provider 请求内完成；Lens 不发起 hosted-program continuation。

Provider-hosted program 不得到 Adapter、Store、文件系统或凭据句柄。它发出的每一个 nested Capability Call 都回到 Lens Tool bridge，重新执行当前 Attempt Manifest、Schema、Policy、Effect、Concurrency、Call、Partition、Scheduler、Adapter 和 Result。交互式 Policy 返回 `POLICY_REQUIRES_DIRECT_CALL`，不把 hosted program 挂起等待用户。

Nested Result 只在 Store 和 hosted program 内部流转。模型 Context 只接收根 `programmatic_tool_run` 的规范化 Result；Yield 查询使用 `parent_call_id IS NULL` 选择根 Call，同时等待 Step 内全部 Call 终态。Provider 不支持时不暴露该入口，也不回退到本地 JavaScript runtime。
