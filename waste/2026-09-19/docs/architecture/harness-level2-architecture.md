<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# Lens Harness 二级架构

状态：行为设计参考，不是当前执行基线。实际执行行为以项目源码、migration、配置、脚本和可复核运行结果为准。

Lens 是在单台设备上为一个用户运行的可编辑 Agent 执行系统。本文记录产品边界、对象关系、执行流程、持久化规则和验收意图。实现设计参考见 [Level 3 架构](./harness-level3-architecture.md)。

## 阅读指南

1. 先读第 1-3 节，确认产品范围、模块和状态。
2. 再读第 4-8 节，确认 Access、配置、Agent、Context 和 Call。
3. 最后使用第 11-12 节的不变量和验收条件检查实现。

本文内部使用以下设计层次；它们不构成当前执行优先级：

- Level 2 记录行为和验收意图。
- Level 3 记录 TypeScript、HTTP、SQLite、事务和测试实现意图。
- Level 1 解释端到端主路径设计。

如果本文与项目代码、migration、配置或运行结果冲突，以项目代码为根，并将差异视为文档偏差。

## 1. 系统范围

### 1.1 产品边界

- 一个 Lens 实例只服务一个用户。
- 客户端可以通过 loopback 或 LAN 访问实例。
- loopback 和 LAN 都可以使用 HTTP 或 HTTPS。是否启用 TLS 由用户配置。
- v1 声明支持 Windows、Linux 和 macOS。当前验收架构是 Windows 11 x64、Linux x64、macOS `darwin-x64` 和 `darwin-arm64`。
- Node.js 是优先运行时。Bun 必须运行同一份业务代码。
- Task、Agent、PendingMessage、Context 编辑、Compaction、Capability、并行 Call 和恢复属于核心架构。
- 多用户隔离、多机调度、分布式事务和执行中 Call 的自动重试不属于当前架构。
- Task 逻辑归档属于核心架构。受控清理只允许删除已归档且没有运行对象或跨 Task 引用的 Task 历史。
- Lens 由一个 Kernel 和一组外围 Adapter 组成。Kernel 持有状态、事务、调度、Policy、Recovery 和一致性。Adapter 只连接模型、Capability、执行环境、协议、持久化和观测系统。
- Lens 不是 Agent/Harness 集合器或集中控制平台。ACP、A2A、AG-UI、远程执行和其他协议只能通过外围 Adapter 接入，不能改变单用户、单设备的 Kernel 边界。

Lens 不承诺抵抗可以伪造客户端标识、修改本机文件、控制本机进程或取得用户权限的攻击者。用户负责选择监听范围、HTTP 或 HTTPS、Capability 和 Policy。

Lens 不实现同一实例目录的进程级单实例互斥。用户必须避免同时启动多个 Server。多个 Server 指向同一 SQLite 和 Artifact 目录时，Harness 不保证 Claim、Recovery、配置写入或外部副作用正确。

### 1.2 一致性边界

- SQLite 已提交 Canonical State 是唯一业务事实来源。
- 只有 Store 模块可以访问 SQLite。
- Store 使用一个串行写入队列和短事务。
- 外部网络、模型、子进程、文件扫描、配置解析和 Compaction 不得在 SQLite 事务内执行。
- 系统必须先提交 Call 的执行意图，再派发外部动作。
- RuntimeEvent 只用于通知，不代表业务状态。
- 启动恢复不自动重试正在执行的 Call。

Lens 拒绝 Event Sourcing。RuntimeEvent、SSE、日志、Projection Decision、Cache Plan、Provider-visible fingerprint 和 Provider cache usage 都不能重建、推进或覆盖 Canonical State。

SQLite-first 是 v1 的本地持久化方案：SQLite WAL、单一 Store Actor、短事务、分页索引和 Recovery 组成主路径。可选的 `persistence.eventLog` 只在 SQLite 提交后追加 SQL transaction record，用于迁移期 replay/rebuild、诊断和 Session Log 兼容；它不是业务事实源，追加失败不得回滚 SQLite。可选的 `persistence.contentStore.mode=content_addressed` 只按 Artifact 内容 digest 复用文件，Artifact 元数据、引用检查和清理仍由 Store 负责。PostgreSQL 和 MySQL Server 不属于本地 Harness 默认依赖。

### 1.3 不再提供的机制

本架构不包含以下旧机制：

- Cookie Session、随机登录 Token、Pairing Token、CSRF 和 Origin 认证流程。
- 独立 Review Route、独立 Review 实体、Review ModelAttempt 和 Approval 到期。`auto_approve` 使用 Policy Runtime 执行进程内 Auto Review。
- Raw Result、PreparedResult 和 Content Store 三层结果处理。
- Event Sourcing 和以事件日志作为运行时 Canonical State；可选兼容日志只能重建独立 SQLite projection。
- 隐藏 Session Memory 或不带来源映射的 Context Object Store。
- Root Agent 与 Subagent 之外的新 Agent 实体或专用执行状态机。
- Windows Restricted Token、AppContainer、Linux namespaces、seccomp、cgroups 或强文件和网络隔离承诺。
- 与业务事务绑定的 SecurityAuditEvent。
- 自动更新既有 Agent 的 Capability Assignment。
- 独立 Compaction 聚合、锁表或当前 Compaction 指针。
- JSON、Log、Diff、Code、pytest、grep、HTML、CSV 或 YAML 专用内容类型压缩器。
- 基于正文正则、启发式或历史命中率的 `Volatility Detector`。
- Provider wire cache hint 和 in-flight Model sampling exact resume。
- Agent/Harness 集合器、Project Federation、Dashboard 控制平面或第三方 Harness 生命周期统一接口。
- 外部 Provider 的统一万能 Prompt，以及没有副作用、幂等性和 Recovery 合同的 speculative execution。
- Plugin Runtime、Plugin SDK、插件配置、插件 Route、插件 migration 和 `Context Build Hook`。插件属于 v2+ 候选能力。

Context Object、Evidence、Intent、Checkpoint、Verification Contract、Completion Gate、Capability Virtualization、Worktree、Write Lease 和 AgentOps 必须使用本架构的来源、权限、事务和状态机。它们不能建立隐藏事实层、新 Agent 实体或旁路状态机。新增默认 Strategy 或 Adapter 前，维护者必须完成 08 分册定义的 Differential Benchmark 和 Conformance Test。分析报告或一次测试快照不能替代这些准入条件。

## 2. 模块职责

| 模块 | 责任 |
|---|---|
| Access Server | HTTP、HTTPS、设备白名单、浏览器指纹、路由、Snapshot 和 SSE |
| Config Runtime | 读取、校验、热加载配置，标记需要重启的变化 |
| Task Runtime | 管理 Task、Agent 关系和 Agent 生命周期 |
| Agent Runtime | 管理 PendingMessage、Run、Step、ModelAttempt、调度和 Subagent Tool |
| Context Engine | 追加、编辑、Override、重排、Fork、Context Source View、Processed Context、Projection 和 Compaction |
| Model Compiler | 把 Agent IR、Processed Context、Tool Materialization、Profile 和 sampling settings 编译为 Frozen Provider Request |
| Model Gateway | 统一模型流、Attempt 隔离、Tool block 解析和 Provider Adapter 调用 |
| Cache Planner | 生成 metadata-only Prefix Manifest、Provider-visible fingerprint、stability/barrier/divergence/cache usage 诊断和 breakpoint 计划 |
| Provider Cache Adapter | 读取可靠 cache usage；当前架构不应用 wire hints，不改变业务输入 |
| Capability Resolver | 注册和解析 Skill、LSP、Tool、Function、MCP、Command，生成 Catalog、固定 Manifest 和 canonical tool order |
| Policy Engine | 解析 Capability 范围并应用当前 Policy |
| Execution Runtime | Adapter、普通子进程、超时、取消和输出限制 |
| Executive Runtime | 从用户可见输入与显式配置派生 Intent/Verification；从已提交 Result、Artifact、ModelAttempt 和 Project Receipt 派生 Evidence、Checkpoint 与诊断 |
| Result Pipeline | 规范化一次 Result，并管理 Artifact 引用 |
| Store | SQLite、事务、顺序号、Snapshot 查询和 Recovery 写入 |
| Event Bus | 发送临时 RuntimeEvent |
| Observability | 结构化日志、指标和诊断 |

v1 只装配仓库内的核心 Adapter 和 Capability。运行时不得发现或加载外部插件。

Access Server 还负责完整的前端 HTTP 读取面。该读取面包括对象 detail、批量读取、Run Timeline、TurnGroup、Projection Decision、Step Goal、Capability detail、Config options 和 Runtime 安全摘要。Snapshot 只包含未归档 Task 和当前运行对象。终态历史必须通过这些有界 Route 读取。诊断 Route 不得返回日志正文、Prompt、Secret、Pair 文件内容或本地路径。

### 2.1 Kernel、Port、Adapter 与 Strategy

Kernel 是 Canonical State 的唯一解释者。它负责 Task、AgentSession、Run、Step、ModelAttempt、Call、Result、Context revision、事务、Policy、资源 Claim、调度、取消、关闭和 Recovery。Kernel 不得依赖具体 AI SDK、MCP SDK、LSP 实现、HTTP 框架或 Worker 实现。

Port 是 Kernel 与外围实现之间的版本化只读合同或命令合同。每个 Port 必须定义 `port_version`、输入和输出 Schema、错误、取消、超时、Effect scope、并发安全、平台兼容、retry 资格和 `outcome_unknown` 语义。Port 不得暴露 SQLite 连接、运行时 SDK 对象或内部可变状态。

Adapter 实现 Port，并通过 `AdapterManifest` 声明 Adapter ID/version、Port 版本、Capability 或 Model Reference、平台与运行时限制、Effect scope、并发、错误、取消、超时、Recovery、配置 Schema 和 Conformance Test 版本。Adapter 可以执行 I/O，但不得直接创建 Call、修改 Run、写 SQLite、绕过 Policy 或重排 Kernel 已经固定的输入。

Strategy 是 Kernel 内部的可替换算法接口，不是 Port 或 Adapter 替换点。Strategy 不拥有 Canonical State。Context Strategy 必须是同步、本地、确定性的纯计算。它不得调用模型、网络、Worker 或其他外部服务。需要 I/O 的能力必须使用独立 Port 和显式 Runtime operation。模型摘要必须通过普通 Model Gateway 创建 ModelAttempt。

Model Harness Profile 是版本化行为合同，不是 Strategy。Profile resolver 可以选择合同，但 Profile 不得执行 I/O、修改状态或携带 Provider Routing、retry/fallback、Policy 或执行权限。

### 2.2 Agent IR 与 Executive Runtime

Kernel 可以从 Canonical State 构造进程内 Agent IR。Agent IR 至少可以表达 UserIntent、TaskConstraint、Decision、Observation、ArtifactReference、ToolInvocation、ToolReceipt、Mutation、Verification、Checkpoint、Failure、AgentSpawn、AgentMessage 和 AgentResult。每个 IR 单元必须携带来源 ID、版本和 digest。Agent IR 不替代 SQLite，不建立外部 DSL，也不能成为隐藏事实层。

Executive Runtime 的 User Intent Ledger 只能从用户可见输入推导。v1 Verification Contract 只能来自显式 `executive.verification` 配置；普通用户 Message 不得通过自由文本推断为 Verification。Result、Artifact、ModelAttempt 和 Project Receipt 只能贡献 Evidence Receipt、Evidence Gain、Zero-Gain Streak、Progress Guard、Working Checkpoint、Checkpoint、诊断和其他证据性派生，不得反向生成或修改 Intent/Verification。它必须先只记录派生诊断，再通过显式 Context 输入向模型提供 Intent、Checkpoint 或 Verification。当前 Completion Gate 只记录 `not_configured|pending_explicit_verification` 且不阻止完成；未来增加阻断行为时只能检查已经声明的 Verification Contract。它不得依赖模型隐藏记忆，也不得创建新的 Agent 实体或专用执行状态机。

v1 Working Checkpoint 汇总当前 Evidence Receipt。Progress Guard 比较当前 Frozen Sampling Round 与该 Round 之前最近一次 Executive Snapshot 的 Evidence Set digest。同一 Round 的 retry/fallback 复用固定 Executive 来源。v1 Subagent Barrier 只观察直接 Child Agent 的 `READY|RUNNING|WAITING` Run，并保持 `blocking=false`。这些对象不得写回来源事实。

Capability Virtualization、稳定 Proxy、按需 Schema 加载、Worktree 和 Write Lease 必须复用现有 Assignment、Loaded、Attempt Schema Manifest、Policy、Resource Claim 和 Call 状态机。Write Lease 是 Resource Claim 的受约束扩展，不是绕过 `QUEUED -> RUNNING` CAS 的第二套锁；`EXECUTING` 只保留为兼容写列。

## 3. 核心对象与状态

### 3.1 对象关系

```text
Project 1 -- N Task
Project 1 -- 1..N Workspace
Workspace 1 -- N WorkspacePath
Task 1 -- N aggregate Session
aggregate Session 1 -- 1 Root Agent
aggregate Session 1 -- N Agent
Task 1 -- N Agent
Agent 0..1 parent -- N direct child Agent
Workspace 1 -- N Agent
Workspace 1 -- N user Direct Call
Agent 1 -- 1 AgentSession
AgentSession 1 -- N Run
Run 1 -- N Step
Step 1 -- N kind=agent ModelAttempt
AgentSession 1 -- N kind=compaction ModelAttempt
kind=agent ModelAttempt 1 -- N LLM-owned Call
Call 1 -- 0..1 Result
AgentSession 1 -- N ContextItem
AgentSession 1 -- N PendingMessage
```

这里的 aggregate `Session` 是 `sessions` 表中的用户可见资源。`AgentSession` 是 `agent_sessions` 表中的内部运行资源。一个 Agent 只有一个 AgentSession。Root Agent 和 Subagent 共享同一个 aggregate Session，但各自拥有独立的 AgentSession、Context、Run、Step、Attempt 和 Call。

Root Agent 和 Subagent 使用相同的 Agent、AgentSession、Run、Step 和 Call 实现。系统只根据以下字段识别 Agent 关系：

- `parent_agent_id IS NULL` 表示 Root Agent。
- `parent_agent_id IS NOT NULL` 表示 Subagent。
- `is_subagent` 必须从 `parent_agent_id` 生成，不能独立修改。
- `subagent_list` 是 Snapshot 中的计算字段。Store 通过 `task_id + parent_agent_id` 查询生成，不重复持久化。
- `agents.session_id` 是 aggregate Session 的外键。Root Agent 创建 aggregate Session。Subagent 创建时复用 Parent Agent 的 aggregate Session。
- `sessions.root_agent_id` 标识该 aggregate Session 的 Root Agent。正式 Session Route 不接受客户端提交的 Root Agent ID。
- Project 至少拥有一个 Workspace，且恰有一个 `is_default=1` 的默认 Workspace。Workspace 由一个或多个按 ordinal 排序的实际 OS 文件夹绝对路径组成；第一个路径是相对路径操作使用的 primary path。
- `agents.workspace_id` 必须指向同一 Project 的 Workspace。Root Agent 创建时未指定 Workspace 使用 Project 默认 Workspace；Subagent 和 Fork 继承来源 Agent Workspace。Agent 空闲时可以通过 metadata mutation 切换到同一 Project 的其他 Workspace；提交 `null` 时 Store 解析并保存当前默认 Workspace ID，不建立随默认值变化的动态绑定。
- 每个 Project SQLite 中的 `projects` 行是名称、归档状态和 revision 的唯一事实来源。Project Registry 只保存 SQLite/Artifact locator、首次 bootstrap 的 `initial_workspace_paths` 和可重建的 metadata cache；启动不得用 cache 覆盖 SQLite。Workspace 后续修改以 SQLite `workspaces` 和 `workspace_paths` 为准。`projects.root` 是迁移兼容列，固定为 `.`，不再定义文件系统操作根目录。
- Workspace 路径由 Executor 在写入前校验为允许范围内的实际目录。文件、命令、Git、LSP 和 Skill discovery 不得绕过 Workspace 路径；Executor 的路径约束不是 OS Sandbox。
- Project 创建前的目录浏览只能列出 Executor allowed parent 及其子目录，并只接受相对 allowed parent 的路径。该全局只读入口不选择 ProjectRuntime、不得读取文件内容，也不得越出 allowed parent；最终 `workspace_paths` 仍必须由 Executor 重新校验后才能持久化。
- 创建并切换 Project 默认 Workspace 前，旧默认 Workspace 必须没有活动 Agent 或 Direct Call；既有 Agent 不因默认值变化而自动改绑。
- 默认 Workspace、仍被 Agent 绑定或被任意 Direct Call 历史引用的 Workspace 不得删除。Direct Call 历史必须保留解析后的 `workspace_id`，用于审计和 Idempotency-Key 重放，不能通过删除 Workspace 使其失去执行环境归属。
- Task、aggregate Session、Agent 和 Workspace 的 Project 关系必须同时由 Store 与 SQLite trigger 校验。兼容可空列不得允许新的 `NULL` 提交。Root Agent 必须匹配 `sessions.root_agent_id`；Parent 与 Child 必须属于同一 Task 和 aggregate Session。

一个 Task 可以包含多个 aggregate Session 和多个 Root Agent。每个 aggregate Session 只有一个 Root Agent。Parent 与 Child 必须属于同一 Task 和同一 aggregate Session。Parent 关系不得形成环。

### 3.2 状态

| 对象 | 状态 |
|---|---|
| Run state | `READY`、`RUNNING`、`WAITING`、`TERMINAL` |
| Step state | `RUNNING`、`WAITING`、`TERMINAL` |
| ModelAttempt state | `PREPARED`、`RUNNING`、`TERMINAL` |
| Call state | `WAITING`、`QUEUED`、`RUNNING`、`TERMINAL` |

Run、Step、ModelAttempt 和 Call 使用独立的 `outcome=null|success|failed|cancelled|interrupted` 保存终态原因。`TERMINAL` 只表示生命周期结束，不表示执行一定成功。Call 使用 `wait_reason=user_input|policy_review|null` 表达等待原因，使用 `yielded_at` 表达 Result 是否已经按原始顺序交付；Yield 不再是第二个生命周期状态。

Migration 007 为已有数据库增加上述 lifecycle projection，并完成历史 backfill。Migration 008 反转写入权威：Store 的业务 guard、查询、唯一 live-object 索引和 mutation 只使用 canonical 字段，canonical-to-legacy trigger 维护旧 Run/Step/Attempt `status` 和 Call `state` shadow；legacy-only mutation 不得反向改变 canonical 状态。读取摘要继续保留 legacy 字段用于过渡观察。由于 version 1 的 Call CHECK 仍引用旧 `state/outcome`，任何 canonical Call 终态 mutation 必须在同一 SQL statement 中同时 seed `state='COMPLETED'` 和终态 `outcome`，然后由 trigger 根据 `yielded_at` 投影为 `COMPLETED|YIELDED`。这不是第二套状态机。

范围 Policy 自动允许的 Call 从 `QUEUED` 开始。`ask` 或超出范围的 Call 进入 `state=WAITING`、`wait_reason=user_input`。`auto_approve` Call 先进入 `state=WAITING`、`wait_reason=policy_review`。Policy Runtime 在事务外执行 Auto Review。明确批准后，Store 写 `auto_review_passed=true`，并把 Call 改为 `QUEUED`。拒绝、无效输出、超时或失败时，Store 写 `auto_review_passed=false`，并把 Call 改为 `state=WAITING`、`wait_reason=user_input`。用户批准后，Call 进入 `QUEUED`，但 `auto_review_passed` 保持 `false`。用户拒绝后，Call 形成 `state=TERMINAL`、`outcome=cancelled`、`error_code=user_rejected` 的 Result。如果 Step 可以 Yield，Store 只设置该 Call 的 `yielded_at`。系统不使用 `PENDING_REVIEW`、`DENIED` 或 `EXPIRED`。

核心交互 Capability 的稳定 ID 包括：

- 文件与终端：`read_file`、`write_file`、`terminal_command_run`、`edit_file`、`glob`、`grep`。
- Agent 状态：`update_plan`、`update_todo`、`subagent_wait`。
- 用户交互：`ask_user`、`slash_command_list`、`slash_command_run`。

`update_plan` 和 `update_todo` 使用同一份 Agent Plan 数据，只有名称和 Adapter ID 不同。`ask_user` 无论来自模型 Tool 还是 Direct Call 都创建 `state=WAITING`、`wait_reason=user_input` 的 Call，并把结构化 `user-question-v1` 写入 Call。Policy `ask`、超出 Policy 范围和 Auto Review 未通过也使用同一用户问题协议；用户答案必须通过 Store 的 revision CAS 提交。`slash_command_run` 只能解析 Capability Registry 中已经注册的 Command，例如核心内置 `/compact`；未来的 Plugin Command 也必须先由 Plugin Runtime 注册。普通模型文本不能直接执行 slash command。`subagent_wait` 只等待同 Task 的 Subagent，目标活动 Run 终结或目标向当前 Agent 写入 PendingMessage 时返回，超时和取消不改变目标状态。

ModelAttempt 的 `kind` 为 `agent` 或 `compaction`。每次 Agent 或 Compaction Provider 请求必须创建新 ModelAttempt。`kind=agent` Attempt 属于 Step。`kind=compaction` Attempt 属于一次 Compaction operation。Auto Review 是 Policy 判定，不是 ModelAttempt。Provider retry、fallback 和 Reactive Compaction retry 不得覆盖旧 Attempt。每个 AgentSession 同时最多有一个非终态 Run。一个 Step 可以有多个并行 Call。

## 4. Access

### 4.1 客户端标识

原生客户端、CLI 和具有 native host 的 Extension 每次请求必须携带：

- 客户端 MAC。
- 客户端硬件 ID。

浏览器客户端每次请求必须携带浏览器生成的稳定指纹。浏览器指纹的具体算法属于客户端实现，不是强身份凭据。

Access Server 把收到的标识规范化，并计算稳定 `client_id`。服务端不签发登录 Token，也不创建浏览器 Session。客户端必须在每次请求中重新发送标识。

### 4.2 pair 文件

pair 文件是本地可编辑文件。每项至少包含：

- `client_id`
- `client_kind=native|browser`
- `mac|null`
- `hardware_id|null`
- `browser_fingerprint|null`
- `isVerified`
- `label|null`
- `first_seen_at`
- `last_seen_at`

首次收到未知标识时，Access Server 追加 `isVerified=false` 的记录，并返回 `CLIENT_UNVERIFIED`。用户手动把该字段改为 `true` 后，Access Server 热加载文件。客户端下一次请求即可通过。

Access Server 写回前必须重读文件，并把未知记录合并到最新内容。该步骤只缩小覆盖窗口。pair 文件不提供跨进程锁或 compare-and-swap。外部编辑与 Server rename 同时发生时，最后写入者生效。用户应在未知记录出现后再修改 `isVerified`。

MAC、硬件 ID 和浏览器指纹均由客户端声明。该流程是设备白名单，不是抗伪造认证。文档、错误和 UI 不得把它描述为强认证。

### 4.3 HTTP 与 HTTPS

- loopback 和 LAN 都允许 HTTP。
- 用户可以配置证书和私钥以启用 HTTPS。
- HTTP 与 HTTPS 使用相同的客户端白名单和业务路由。
- Access Server 不使用 Cookie、随机 Token、CSRF Token 或 Origin 作为身份依据。
- 修改请求不得提交 `source`、`role` 或其他 Runtime 保留字段。

## 5. 配置、Adapter 和 Capability 输入

### 5.1 配置文件

配置文件是配置来源。用户可以通过 UI 修改文件。Agent 可以按照项目提供的配置 Skill 直接修改文件。

文件变化时，Config Runtime 必须：

1. 读取完整文件。
2. 解析并校验全部字段。
3. 校验成功后原子替换当前配置。
4. 校验失败时继续使用最后一次有效配置，并发送通知和日志。
5. 分别列出已热加载的字段和需要重启的字段。

Policy、模型参数、限额和 Capability 分配规则可以热加载。监听地址、TLS 文件、数据库位置、`mcpServers` 和 `lspServers` 必须重启加载。配置校验不能只依赖 JSON Schema 的 `Type.Record` key schema；实现必须显式校验 MCP/LSP server ID 和 MCP header name 的实际对象键。

`active_config_digest` 必须覆盖当前进程实际使用的 effective config。合法文件同时修改两类字段时，effective config 使用新 hot 字段和仍在运行的旧 restart-only 字段。待重启值只进入 `pending_restart`，不能进入 `active_config_digest`。下一次启动成功加载完整文件后，restart-only 值才进入 effective config 和摘要。`file_digest` 始终覆盖磁盘原文。

配置采用最后写入者生效。UI 应检测文件修改时间冲突。配置 Skill 必须要求 Agent 在写入前重新读取文件。

### 5.2 Provider、模型和 Tokenizer

Model Gateway 的 Provider Adapter 使用 AI SDK Provider 包。v1 适配器包括 `@ai-sdk/openai-compatible`、`@ai-sdk/openai` 和 `@ai-sdk/anthropic`；Kernel 不导入 AI SDK，只依赖 SDK 无关的 Model Gateway Port。配置结构使用 Lens 自己的 Schema。

模型引用使用 `provider/model`。第一个 `/` 分隔 Provider ID 和 Provider 内模型 ID。Provider ID 不得包含 `/`。模型 ID 可以包含后续 `/`。Provider 配置的 `models` map 使用 Provider 内部模型 ID 作为 key；核心根据完整引用的 Provider ID 和剩余模型 ID 定位该配置。不同 Provider 可以声明相同模型名称，Runtime 不得只按模型名称解析。除该 Provider-local map key 外，Role 配置、Store、HTTP、RuntimeEvent、结构化日志、指标和诊断必须使用完整 Model Reference。它们不得使用裸模型名，也不得使用独立 `provider_id + model` 作为公共模型标识。Provider Adapter 再把已解析的 Provider 模型 ID 映射为 wire model ID。

Model Harness Profile 是版本化的 Provider-neutral 模型行为合同。Profile 必须有稳定 ID、整数版本、`systemPrompt`、Context 段顺序、Cache Policy 和 digest。它不得包含 Secret、Policy、Capability Assignment、Effect Scope、执行权限、retry/fallback 规则或运行时业务状态。Agent retry/fallback 只由核心 Provider Routing、Model Gateway 和 Frozen Sampling Round 控制；Compaction retry/fallback 使用 Frozen Compaction Operation Source，不能由 Profile 改写。

Profile resolver 按 Model Reference 读取 Provider 模型配置中的显式 `harnessProfile`；省略时使用核心内置、版本化的 `generic` Profile。显式引用必须指向存在且通过 Schema 的配置项。该选择描述模型行为合同，不属于 Provider Adapter 兼容。Adapter 只声明 wire 容器、流事件、Tool ID、usage 和 sampling 参数的映射能力。Profile 解析与 Adapter 解析必须分别执行；Adapter 可用不能替代 Profile 选择。

Model–Harness ABI 必须覆盖 reasoning/thinking 保存与回填、Tool Call/Result 结构和逻辑顺序、Structured Output、Streaming、Context Window、usage、Provider-specific `providerOptions`、Cache usage、错误格式和恢复约束。Profile 只定义必须保留的 Provider-neutral 语义。Provider Adapter 负责映射 wire 字段。Routing 独立决定 retry 次数和 fallback 顺序。Wire 可用不能证明模型行为兼容。

配置至少定义：

- Provider ID、Adapter 包和 Adapter 选项。
- Secret 的环境变量引用或 OpenCode 风格的 Provider 内联值。内联值只在服务端调用 Adapter 时使用；Config HTTP 响应必须脱敏，不能返回值。
- `agent`、`subagent`、`compactor` 和 `auto-review` 的完整 Runtime Role。
- 每个 Role 的 Model Reference、reasoning effort、Policy preset、Capability、Context Strategy 和 Provider Routing。
- Auto Review Policy 的超时和输入 byte 预算。
- Provider retry 和 fallback 顺序。
- Provider 声明的上下文窗口、缓存能力和可靠 usage 能力。
- 版本化 Model Harness Profile 和 Model Reference 匹配规则。

四个 Runtime Role 必须使用同一种完整 Schema。Agent 和 Subagent 的 `policyPreset` 必须引用现有预设。Agent、Subagent 和 Compactor 在 v1 必须使用 `contextStrategy=default`。Config Runtime 必须拒绝未知 Context Strategy、Role 模型不支持的 reasoning effort、未知 Policy 预设和不合法的 Capability 选择，并保留最后一次有效配置。Compactor 和 Auto Review 必须把不适用的 Policy、Capability 或 Context 字段设为 `null` 或空数组。Kernel 不得从这些字段授予权限。Compactor 必须通过普通 Model Gateway 和 Provider Adapter 发起 `provider/model` 请求。Auto Review 由 Policy Runtime 调用配置的 Provider Adapter。它只接收固定 Policy 输入，只接受结构化 `approve|escalate`，不得取得 Capability Schema，也不得从输出创建 Call。

Harness 使用永久本地 Universal TEL `TokenizerPort`。它是零依赖、Unicode-aware、按 run 分类的模型无关近似估算器，同时提供 `expected` 和 `safe`；`expected` 只用于 UI/诊断，`safe` 用于 context budget、chunking、truncation 和 Compaction。每次请求前仍必须计算带可信度标记的 token estimate；Universal TEL 不是 Provider exact tokenizer，estimate 必须标记为 `estimated`，本地预算必须保持 `budget_verified=false`。不得把字符数、byte 数或 TEL 估算声称为 billing accuracy。Automatic Compaction 由本次 preflight estimate 触发，Provider usage 只用于 postflight 诊断和校准。Provider 拒绝过长输入时，系统仍可以进入 Reactive Compaction。

### 5.3 v1 扩展边界

v1 不接受外部运行时代码贡献。配置 Schema 不包含插件字段。HTTP 不提供插件 Route。Store 不执行插件 migration。Context Build 只运行核心确定性管线。新增插件能力前，维护者必须先修改 Level 2，并定义加载、权限、兼容、失败和 Conformance Test 合同。

### 5.4 Agent 的 Capability Assignment 与加载

Capability 输入分为三层：

1. **Agent Assigned Capabilities**：用户刷新后固定给 Agent 的 Definition 全集。
2. **Loaded Capabilities**：Assigned Capabilities 中已为 AgentSession 加载的子集。
3. **Attempt Schema Manifest**：一次 ModelAttempt 实际发送给 Provider 的有序 Capability Definition 输入清单。每项明确包含 `callable_schema`、`prompt_instruction` 或两种 model surface。

创建 ModelAttempt 时，三层必须相对于同一时刻的集合快照满足：

```text
AttemptSchemaManifest ⊆ LoadedCapabilities ⊆ AssignedCapabilities
```

Root Agent 必须取得 Registry 中全部 `defaultAssignment=all_new_agents` Definition，以及 `roles.agent.capabilities` 选中的 `defaultAssignment=configured` Definition。Role 不得选择未知 Definition、`all_new_agents` Definition 或 `defaultAssignment=none` Definition。v1 不提供把 `none` Definition 加入 Agent Assignment 的 Route。Subagent 使用 `roles.subagent` 的相同选择，再与 Parent 当前 Assigned 集合取交集。创建或刷新 Subagent 都不得扩大 Parent Assignment。Capability Registry 必须从最终集合生成轻量、确定性的 Capability Catalog。Catalog 只包含发现所需的名称、类型、短描述、搜索提示、加载模式和 Definition 摘要；完整 Skill 正文、Tool/MCP/Function Schema、LSP 说明和 Command 说明只在加载后进入候选输入。

Project Skill discovery 按 Project 默认 Workspace 的路径顺序，在每个路径内按 `skills`、`.agents/skills`、`.codex/skills` 的固定优先级扫描直接子目录，并以 `skill:<normalized-directory>` 形成全局 ID。冲突时第一来源胜出并记录诊断，不按注册顺序覆盖。Discovery 只读取有界 metadata 前缀；合法搜索 load 才读取完整 `SKILL.md`、计算正文 digest，并在一个 Store 事务中刷新该 Agent 的 Assigned/Loaded Definition。搜索排序必须使用该 Agent 已提交的 Assigned Catalog，不能因另一 Agent 刷新全局 Registry 而提前看见新 Definition。相同 ID 未出现在本次有界搜索结果时必须在任何刷新前拒绝。正文变化只影响下一 eligible ModelAttempt；Skill 文件、目录和重新解析的真实路径不得通过 symlink/junction 越出 Workspace 路径。

`lsp_request` 只能选择 restart-only `lspServers.<server_id>`。command、args、project 和 initialization options 由用户配置，不能来自模型参数。LSP 子进程只继承固定启动环境 allowlist，不得取得完整 Server `process.env`。Adapter 自主管理 initialize、shutdown、cancel 和 crash replacement；模型只允许 document sync、diagnostics、hover、definition、references、rename、code action、completion、project diagnostics 和 symbol 方法。每次 Agent LSP 调用使用该 Agent Workspace 的路径解析 `project`；Direct Call 使用 Project 默认 Workspace。Pool 关闭已初始化 session 时必须先发送有界 `shutdown` 请求，再发送 `exit` 通知；超时或协议失败后才终止普通 OS 子进程。所有 file URI 必须在本次调用的 Workspace/project 内，并检查已存在祖先的真实路径；frame/header/buffer 以及待返回 notification 的累计字节数都有界。server-to-client request 不得被误认成 Lens request 的 response，且 v1 不接受 server 发起的 project edit。rename/code action 使用 `workspace_write` Effect，其余允许方法使用 `read_only`；这仍不是 OS Sandbox。

`capability_search` 是核心 eager Capability，始终进入 Attempt Schema Manifest。它只能搜索当前 Agent 的 Catalog。搜索或加载不得发现、注入或调用 Assignment 之外的 Definition。Deferred Capability 被选中并成功加载后，只能从下一次 eligible `initial|reactive_compaction` ModelAttempt 开始进入 Manifest；`provider_retry|fallback` 必须继续使用原 Attempt 的固定 Manifest。系统不得在正在流式执行的 Attempt 中改变输入。

Attempt Schema Manifest 必须按 `kind + capability_id + definition_version` 稳定排序，并保存每项实际发送的全部 model surface。ModelAttempt 创建后，其 Manifest 是独立历史快照，不再要求是当前 Loaded 或 Assigned 集合的子集，也不得因配置、加载状态或 Registry 变化而改变。Definition 在执行时已经无法解析的 Call 必须以 `CAPABILITY_UNAVAILABLE` 失败，系统不得静默替换为同名实现。

配置、核心 Registry 或环境变化后，既有 Agent 的 Assigned Capabilities 不得自动变化。用户必须显式执行 Capability 刷新。刷新只允许在 Agent 没有非终态 Run 时执行，并重建 Catalog；刷新不会自动加载全部 deferred Capability。Root Agent 刷新使用当前 `roles.agent` 选择。Subagent 刷新使用当前 `roles.subagent` 选择，并再次与 Parent 当前 Assignment 取交集。Capability 加载只改变 Assigned 集合内的 Loaded 子集，不等同于刷新，也不绕过 Policy。

### 5.5 MCP Client Adapter

v1 只实现 MCP `2026-07-28` 的 Stateless Streamable HTTP Client。每个 JSON-RPC request 都是独立 `POST`，必须带 `Accept: application/json, text/event-stream`、`MCP-Protocol-Version`、`Mcp-Method` 以及 `tools/call` 所需的 `Mcp-Name`。请求 `params._meta` 必须包含 `io.modelcontextprotocol/protocolVersion`、`io.modelcontextprotocol/clientInfo` 和 `io.modelcontextprotocol/clientCapabilities`。Lens 声明 `elicitation.form` 和 `elicitation.url`，不声明 sampling 或 roots。

`mcpServers.<id>` 至少包含绝对 HTTP(S) `endpoint`，可选静态 Header、环境变量 `SecretReference`、timeout 和 output limit。MCP transport headers 由 Lens 生成，配置不得覆盖。工具目录通过 `tools/list` 获取，cursor 是 opaque string；每页的 `ttlMs` 和 `cacheScope` 只作为缓存提示，MRTR request 不进入缓存。工具名称按 Server 命名空间生成稳定 Capability ID，合法 JSON Schema 和 `x-mcp-header` 才能注册。单 Server discovery、协议或工具校验失败只隔离该 Server/Tool，并记录诊断；不使其他 Server 或整个 readiness 失败。

MCP `tools/call` 的 `resultType=complete` 转为普通 Result：`content` 的 text 进入 normalized text，image/audio/embedded blob 进入 Artifact，resource link 和 `structuredContent` 保留在 structured JSON 中；`isError=true` 形成 `MCP_TOOL_EXECUTION_FAILED`。`outputSchema` 在 Result 进入 Store 前校验。`resultType=input_required` 只接受 `elicitation/create` 的 form 或 url 请求，form content 必须符合 `requestedSchema`，URL response 不得带 content。Lens 将 MRTR continuation 持久化到 `calls.adapter_state_json`，并通过 canonical `WAITING(wait_reason=user_input) -> QUEUED -> RUNNING` 继续调用；`requestState` 不解析、不修改。

## 6. Policy

### 6.1 Policy 预设

Policy 预设是 `Capability ID -> policy` 的映射。预设名称只是名称，不代表实际权限。用户可以创建、复制和修改预设。

配置界面必须把每个 Capability 的五个值显示为一组互斥选项：

| Capability | Read-Only | Project-Write | External | Ask | Auto-Approve |
|---|---|---|---|---|---|
| `subagent_create` | selected |  |  |  |  |

界面中的一行只能选中一列。配置文件也只保存一个 `policy` 值，不保存五个布尔值。初始预设可以使用 `Read`、`Project`、`Auto-Approve` 和 `Full-Access` 等名称。名称不决定内容。用户可以修改这些预设，也可以创建新预设。

每个 Capability 只保存一个 `policy`：

| policy | 行为 |
|---|---|
| `read_only` | `read_only` 调用自动通过，其他范围进入 `state=WAITING`、`wait_reason=user_input` |
| `workspace_write` | `read_only` 和 `workspace_write` 自动通过，更高范围等待用户 |
| `external` | `read_only`、`workspace_write` 和 `external` 自动通过，`full` 等待用户 |
| `ask` | 每个 Call 都等待用户 |
| `auto_approve` | 创建 `state=WAITING`、`wait_reason=policy_review` 的 Call，并由 Policy Runtime 复核；只有明确批准才自动进入 `QUEUED` |

`ask_user` 是统一的用户输入入口，不执行 Adapter。它的 Call 必须保存 `user_prompt_json`；答案由 `answer` Command 校验 `user-question-v1` 后提交为规范化 Result，或把 Policy Call 重新置为 `QUEUED`。`approve`/`reject` 仍用于没有自由答案的旧式 Policy 决定，但不得绕过 `ask_user` 的答案校验。

内部范围顺序为：

```text
read_only < workspace_write < external < full
```

Capability Definition 或 Adapter 可以根据完整参数返回实际范围。无法可靠判断范围时必须使用 `full`。Policy 的选择权和执行风险由用户承担。

### 6.2 热加载行为

Policy Engine 在完整 Tool block 形成 Call 时读取一次当前有效 Policy，并把判定结果和使用的 Policy 值写入 Call。该读取不与配置热加载同步，也不比较配置摘要。并发修改 Policy 时，Call 使用 Policy Engine 实际读到的值。

- 新 Policy 只影响尚未判定的 Call。
- 已进入 `WAITING`、`QUEUED`、`RUNNING` 或 `TERMINAL` 的 Call 不重新经过 Policy。
- 用户确认只推进对应 Call，不建立长期许可。
- Definition、Schema 或 Adapter 不可用时，Policy 不得把 Call 变为可执行。

Auto Review 输入必须包含当前 Step 固定的 Run 目标 Message 生成的确定性 `CurrentGoalView`、Capability Definition 摘要、规范化参数、解析后的目标、Effect Scope 和 Resource Claim。Run 目标 Message 是该 Run 截至当前 Step 已消费的全部 PendingMessage。Store 必须按消费顺序累计该列表，并为 Step 保存快照。Tool continuation Step 即使没有消费新 Message，也必须继承该快照。`CurrentGoalView` 使用 UTF-8 byte 软预算和明确省略范围。Policy Runtime 只在当前进程保留输入和有效配置快照。它可以执行有界 retry 或 fallback，但不得创建 ModelAttempt，也不得保存 Prompt、响应、reason、usage、Cache、Profile、retry 或 fallback 记录。

Auto Review 只接受结构化 `approve|escalate`。只有 `approve` 表示通过。`escalate`、拒绝性文本、无效结构、超时、Provider 错误或 retry/fallback 耗尽都表示未通过。Store 只保存 `auto_review_passed=true|false`。它不得保存模型输入、输出或错误详情。Call、Run、shutdown 或 Recovery 终结 `state=WAITING`、`wait_reason=policy_review` 的 Call 时，Runtime 必须取消进程内 Review，请求结果固定为未通过。迟到结果必须通过 Call state 和 revision fencing 丢弃。

用户通过 UI 发起的 Direct Call 不经过 Agent Policy，但仍必须通过 Definition、Schema 和 Adapter 可用性检查。Direct Call 也必须生成 Claim，并遵守实例全局和 Adapter 并发上限。

Direct Call、用户 Message 和 HTTP Subagent 三个入口必须使用持久化 Idempotency-Key 账本。重放检查必须先于当前 Registry、Definition、Agent 拓扑或 PendingMessage 查询。已经消费的 PendingMessage、已经卸载的 Definition、已经变化的 Agent 拓扑或已经升级的 Schema 不得阻止内容一致的重放返回原对象。请求摘要必须覆盖稳定 wire 输入，不得依赖当前 Definition 的规范化结果。HTTP Subagent replay 的查询、业务写入和响应账本必须位于同一个事务边界。

Harness 不定义 Direct Call 与 Agent Call 的公平调度。用户在 Agent 非静态期间发起 Direct Call 时，接受两类 Call 竞争实例和 Adapter 并发槽。

## 7. Task、Agent 和 Subagent

Task 标题可以在 Task 活动时通过 revision CAS 修改。Agent 名称、Model Reference、reasoning effort 和 Policy preset 只能在 Agent 没有非终态 Run 时通过 revision CAS 修改；修改只影响后续新 Step 和 ModelAttempt，不改写已有 Run、Step、ModelAttempt 或历史 Context。最终模型、effort 和 Policy 必须在同一事务前完成当前配置校验。

PendingMessage 使用 AgentSession 级 `pending_revision` 和对象级 revision。用户可以在 Message 尚未被 `BeginStep` 消费时编辑用户 Message 正文、撤回 PendingMessage，或原子替换同一 AgentSession 的完整 PendingMessage 顺序。编辑、撤回、重排和 `BeginStep` 消费必须复用 Store 串行写入边界；CAS 失败或对象已经消费时返回冲突，不得修改已经进入 Full Context 的 Message。重排不得跨 AgentSession，也不得遗漏或添加当前 PendingMessage 集合中的对象。

### 7.1 `subagent_create`

`subagent_create` 至少接受：

- `name`
- `fork_context=full|compact|none`
- `model|null`。非 null 值必须是完整 `provider/model` Model Reference。
- `model_reasoning_effort|null`
- `initial_prompt|null`
- `initial_message|null`

`task_id` 和 `parent_agent_id` 从调用 Agent 推导。Child 默认使用 `roles.subagent` 的模型、reasoning effort 和 Policy 预设。调用可以显式覆盖模型与 reasoning effort，但只能选择已配置模型和该模型 Profile 允许的 effort。Child 的 Assigned Capabilities 是 Parent 当前 Assignment 与 `roles.subagent` 自动分配选择的交集。Loaded Capabilities 从 Parent 当前 Loaded 集合复制后使用相同交集过滤。Child 必须生成自己的 Catalog 和后续 Attempt Schema Manifest，不共享 Parent 的可变加载记录。

`initial_prompt` 直接进入 Child 初始 Context。`initial_message` 进入 Child PendingMessage。Child 创建事务必须同时创建一个 `READY` Run，并设置 `initial_step_pending=true`。因此，复制 Context 或只有 `initial_prompt` 的 Child 也能开始首个 Step。缺失的可选字段不得生成空 Message。

`fork_context=none` 不复制 Parent Context。此模式要求 `initial_prompt` 和 `initial_message` 至少有一项是非空字符串。否则 Call 以 `SUBAGENT_INPUT_REQUIRED` 失败，并且不得创建 Child 或 Run。

### 7.2 `fork_context=full`

Context Engine 先读取 Parent 的 Full Context，并按用户选择的范围构造 Child 的初始 Full Context。默认模型有效范围从最近一个 Compaction ContextItem 开始；Full Context 中更早历史仍可被用户用于引用或选择 Fork 范围。

系统把该范围复制到 Child：

- Message 和 Compaction 正文创建 Child 自己的副本。
- ContextItem 创建 Child 自己的顺序关系。
- Result 和 Artifact 不复制文件载荷，可以继续引用原 Result 或 Artifact。
- Parent 的 PendingMessage 不参与 Fork。

### 7.3 `fork_context=compact`

Child 真正创建前，Context Engine 必须：

1. 构造 Parent 的 Full Context 和当前 Work Context Snapshot。
2. 按 8.3 节的 preflight 规则生成 Work Context。
3. 从末尾选择不拆分 Tool turn 的 Preserved Segment。
4. Preserved Segment 之前存在前缀时，执行一次 Compaction。
5. 使用可选 Compaction 和 Preserved Segment 创建 Child 的初始 Context。
6. 再创建 Subagent、Session 和初始 Run。

连续创建多个 `fork_context=compact` Child 时，如果 Parent 的 Full Context、Work Context source、Override、RequestContextFrame、token estimator、Preserved Segment、Compaction 配置和模型均未变化，系统必须复用同一次 Compaction 输出。该复用可以使用进程内缓存。缓存丢失后允许重新压缩。存在摘要时，每个 Child 保存自己的 Compaction 副本。每个 Child 都保存自己的 Message 副本。

`fork_context=compact` 不要求把这次临时压缩写入 Parent Context。

### 7.4 消息 Tool

`subagent_message` 向同一 Task 中指定 Subagent 的 PendingMessage 队列发送消息。

`subagent_broadcast` 的目标规则：

- Root Agent 调用时，目标是其全部直接 Child。
- Subagent 调用时，目标是 Parent 和 Parent 的全部直接 Child，但排除调用者。
- Broadcast 不递归发送到更深后代。

跨 Agent 发送消息时，每个目标必须取得独立 Message 正文。系统不得让多个 Agent 的 ContextItem 或 PendingMessage 引用同一个 Message。Broadcast 必须在一个事务中创建全部目标 Message 和 PendingMessage。

所有 PendingMessage 生产路径必须复用同一入队规则。目标 Agent 没有非终态 Run 时，Store 必须同时创建 `READY` Run。

HTTP 的 Subagent 创建、单目标消息和广播必须复用本节的 Runtime 和 Store Command。HTTP 不得建立第二套拓扑、复制或 Run 创建规则。三条 Route 使用持久化 replay 账本。内容一致的重放不得再次创建 Agent、Message、PendingMessage 或 Run。

除 `COMPACTION_FAILED` 外，任何事务把 Agent 的唯一非终态 Run 改为终态时，如果该 Session 在事务内仍有 PendingMessage，Store 必须在同一事务中创建一个新的 `READY` Run。新 Run 的目标 Message 列表为空，两个 Step pending 标记为 false；它只承接尚未消费的 PendingMessage，不复制或恢复旧 Run、Step、Attempt 或 Call。shutdown 已停止 Scheduler，因此该 Run 只能在下次启动后执行。Automatic Compaction 失败必须保留原有显式 retry 语义，不得使用该规则绕过 `RetryFailedRun`。

Run 必须持久化 `initial_step_pending` 和 `tool_continuation_pending`。Subagent 初始 Run 设置前者。Tool Result Yield 后，Store 设置后者，并把 Run 设为 `READY`。下一次 `BeginStep` 必须在同一事务中清除两个标记。`BeginStep` 可以由 PendingMessage、任一标记或这些条件的组合触发。没有 PendingMessage 的 Tool continuation 仍必须创建下一 Step，因为 Tool Result 只能在下一次模型请求中发送。

客户端创建用户 Message 时必须提交 Idempotency-Key。相同客户端、目标 Agent、正文和请求键必须返回原 Message、Pending sequence 和 Run。该映射必须在 PendingMessage 被消费后继续存在。相同键绑定不同目标或正文时必须返回冲突。Agent 间 Message 不使用客户端请求键。

## 8. Context 与 Compaction

### 8.1 Context 操作

Context 必须支持：

- 追加 Message、Result、Artifact 和 Compaction。
- 编辑未锁定的 Message。
- 为未锁定的完整 TurnGroup、ContextItem、Assistant Message part、Call 或其他不可直接改写的事实增加、修改或删除 ContextOverride。
- 修改未锁定 ContextItem 的可见性。Compaction ContextItem 不能隐藏。
- 按完整 TurnGroup 重排未锁定的 ContextItem。
- 从指定 ContextItem Fork 新 Session。
- 手动或自动执行 Compaction。
- 在完整 TurnGroup 边界执行 `compact_before(pivot)`。

Message 可以在所属 Agent 内被 ContextItem、运行记录和日志元数据引用。Message 不得跨 Agent 共享。

ContextOverride 归属于一个 TurnGroup，并使用 `turn_group|context_item|message_part|call` 稳定 selector 定位来源。Assistant Message 的 Provider-neutral 每个 part 必须有稳定 `part_id`；Call 使用 Harness `call_id`。`call` selector 覆盖对应 `tool_use` part、Result 和该 Tool turn 的 Artifact 引用；`message_part` 只覆盖所选 part。Store 必须验证 selector 确实属于该 TurnGroup。同一来源原子最多被一个 Override 覆盖；新 Override 与既有 Override 的覆盖范围相交时必须返回冲突，不得依赖隐含优先级。

ContextOverride 只改变后续 ModelAttempt 看到的投影视图，不得改写原 Result、Artifact、Call、Message 或审计记录。直接编辑、Override、可见性和重排每次成功提交都必须递增 AgentSession 的 `context_revision`。已经创建的 ModelAttempt 绑定创建时的 revision，不受后续编辑影响。

同一 Assistant response 的 text、thinking、全部 `tool_use` part 及其对应 Result 形成一个 TurnGroup。Context Projection、Compaction、Fork、可见性和重排不得拆分 TurnGroup。尚未取得 Result 的开放 Tool turn 不能成为手动编辑、重排、Compaction 或 Fork 的边界。

### 8.2 Full Context 与 Work Context

Lens 同时维护两条上下文流：

| 流 | 作用 | 内容 | 是否可被本地裁剪 |
|---|---|---|---|
| Full Context | Canonical State、历史引用、审计、Fork 和 Compaction 来源 | 全部 `system`、`user`、`tool_list`、`tool_choice`、`tool_result`、`artifact`、`compaction` 及来源关系 | 否 |
| Work Context | 下一次 LLM 请求的 Provider-neutral 输入 | 当前 `system`、最近 Compaction 之后的消息、当前 Tool Schema/Tool choice、Tool Result 和可逆的本地转换结果 | 是 |

Full Context 是 AgentSession 的完整事实流。`ContextItem`、Message、Result、Artifact、Attempt Schema Manifest、Tool ordinal/choice ledger、ContextOverride 和 Compaction 共同构成该流；Provider-visible 的 `system`、`tool_list`、`tool_choice` 和 `tool_result` 不得只存在于一次临时 Prompt 中。存储可以按现有规范化表拆分，但 Full Context 的读取必须能够重建全部类别和原始顺序。最近 Compaction 之前的历史仍保留在 Full Context，只是当前 Session 的编辑和默认 Work Context 范围被锁定。

Work Context 是从固定 Full Context revision/high water 和 RequestContextFrame 派生的活动快照。它可以只携带最近 Compaction 之后的消息和必要 Tool transcript，但必须保留每个段的 Full Context 来源 ID、版本、范围和 digest。Work Context 不产生新的事实；它可以被丢弃、替换或从 Full Context 重建。

`context_revision` 表示 Full Context revision。追加、编辑、Override、可见性、TurnGroup 重排和 LLM Compaction 提交必须递增它。Work Context replacement 使用独立的进程内 `work_context_revision` 和 `work_context_digest` 诊断，不递增 `context_revision`、`state_revision` 或业务集合 revision。

新 PendingMessage 只在下一次 `BeginStep` 中进入 Full Context 和新的 Work Context。它不得改变已经冻结的 Processed Context 或 Provider Request。

### 8.3 Work Context、RequestContextFrame 与请求前置处理

Context preparation 必须先固定 Full Context，再取得或构造 Work Context Snapshot。`Context Source View` 只描述 Full Context 的持久化事实；Work Context 是该事实的派生输入，不能反过来覆盖来源。

`RequestContextFrame` 必须显式包含 `system`、`messages`、`tool_list`、`tool_choice`、`tool_result`、Pending 输入、输出预留、安全余量和其他声明的动态输入。`system` 来自目标 Profile 的版本化快照；`tool_list` 来自固定的 Attempt Schema Manifest；`tool_choice` 和 `tool_result` 必须保留稳定 ordinal、Call outcome、错误、`outcome_unknown` 和 Artifact 引用。

Work Context Snapshot 至少绑定 Full Context revision/high water、最近 Compaction boundary、RequestContextFrame digest、目标 Profile/Schema digest、本地处理规则版本、Work digest、来源映射和 token estimate。Full Context 可以按多个规范化表存储，但必须能够重建全部 Provider-visible 类别和原始顺序；Work Context 可以被丢弃、替换或重建。

准备目标模型输入时按以下顺序执行：

1. 固定 Full Context、Pending 输入、Attempt Schema Manifest、token estimator、配置和 Routing/Fallback Plan，形成 input-only Frozen Sampling Round。
2. 当前 Work Context Snapshot 的 Full Context revision、高水位、RequestContextFrame digest、Manifest、配置和算法版本全部匹配时复用它；否则从 Full Context 派生新的 Work Context Snapshot。
3. 在冻结 Provider Request 前，对完整 RequestContextFrame 计算一次 `token_estimate`。结果必须标明 `verified|estimated|unknown`、estimator ID/version 和输入 digest；估算值不得伪装成 Provider 可靠 usage。
4. 计算 `input_threshold = context_window - output_reserve - safety_margin`。只有 `token_estimate` 超过阈值时，才在当前 Work Context Snapshot 上依次尝试 Tool Result Budget、`snip`、`microcompact` 和已启用的 Context Collapse。
5. 本地转换直接替换当前 Work Context Snapshot，并保留 Full Context 来源 ID、版本、省略范围、原因和 Artifact 引用。它们不得修改 Full Context、ContextItem、Message、Result、Artifact、Call 或 `context_revision`。
6. 本地转换完成后重新计算 token estimate。估算值不超过阈值时，使用该 Work Context 继续编译 Processed Context；仍超过阈值时，转入完整 LLM Compaction。
7. 完整 Compaction 成功提交后，重新读取新的 Full Context，创建新的 Work Context Snapshot，并从第 3 步重新执行 preflight。单次逻辑请求不得在同一 Compaction operation 上无限循环。

Context Budget Plan 必须描述目标 Profile、上下文窗口、期望输出预留、安全余量、RequestContextFrame、Work Context、token estimate、估算可信度、输入阈值、本地转换结果和最终决定。它至少使用 `reuse|local_project|compact|reject` 诊断。Universal TEL 的 `safe` 值用于阈值和本地转换，`expected` 值保留在诊断中；两者都不是 Provider exact usage，必须标记 `estimated` 和 `budget_verified=false`。`compact` 只表示本地 Work Context 转换后仍超阈值，不代表已经修改 Full Context。

本地 Work Context 转换只在 preflight estimate 超过输入阈值后运行。它们直接替换当前 Work Context Snapshot，而不是创建只供一次请求使用的临时副本。每个替换片段必须保留 Full Context 来源对象 ID、替换原因、省略范围和可用的 Artifact 引用；这些转换不得修改或新建 Message、Result、Artifact、ContextItem 或 Call。

Tool Result Budget、`snip`、`microcompact` 和 Context Collapse 必须是本地确定性转换。它们不得调用模型、网络、Worker 或其他外部服务。相同 Full Context source、Work Context source、RequestContextFrame、估算器和配置必须产生相同结果。Context Collapse 不得折叠 `user`、`system`、Compaction、Tool turn、Result 或 Artifact。

Tool Result Budget、`snip`、`microcompact` 和 Context Collapse 不得改变已持久化 Full Context。它们不得拆开 TurnGroup，不得删除 `outcome_unknown`、错误状态或 Artifact 引用。某一层失败时，Context Builder 必须保留该层之前的 Work Context，并记录诊断。失败层不得静默丢弃内容。

系统可以持久化 Projection Decision，以重建 Work Context 和提高缓存命中。跨多个 ContextItem 的 Decision 必须把全部依赖项按稳定顺序计算为 Full Context source digest、Work Context source digest 和 ContextOverride digest，不能只校验锚点。Decision 只有在这些摘要、RequestContextFrame、估算器、阶段版本和相关配置摘要全部相同时才能复用。任何不匹配都必须重新计算。用户可以重置 Decision。Decision 不是 Compaction boundary、commit、snapshot 或业务事实，不得锁定 Full Context。

Projection Decision 必须在业务 `PREPARED` ModelAttempt 提交后通过独立 best-effort 缓存事务写入。candidate 无效、约束冲突、Store busy、禁用缓存或写入失败时，系统丢弃该批缓存并记录诊断；不得回滚 Attempt、终结 Step/Run、改变模型输入或阻止 Provider 派发。

Projection Decision 写入和重置必须递增 `agent:<agent_id>:projection-decisions` 的独立集合 revision。它们不得递增 Context revision、`state_revision` 或其他业务集合 revision，也不得发布业务 `entity.changed`。分页 cursor 必须绑定该独立 revision。

Processed Context 是从 Work Context Snapshot 和 RequestContextFrame 派生的目标模型特定不可变对象。它必须包含目标 Model Reference、Profile digest、有序 Provider-neutral Segment、Full Context source map、Work Context digest、Projection Decision、Budget Plan、Strategy ID/version 和 `context_projection_digest`。Processed Context 不包含 Tool Schema、完整 Profile 或 Transport Envelope。

Processed Context 进入 Ready 后，Harness、Provider Adapter、Cache Planner、RuntimeEvent、日志、配置热加载、新 PendingMessage、后续 Call、cache miss 和 cache usage 都不得修改正文、顺序、来源映射或 digest。活动 Work Context 可以被新的 Snapshot 替换，但不能回写已完成 Processed Context 或 Frozen Provider Request。内存实现必须深复制或深冻结完成对象。Store metadata 必须用 Full Context revision、Work Context digest 和其他摘要证明来源。

Context Processing Strategy 只能接收已物化的只读 Full Context Source View、Work Context Snapshot、RequestContextFrame、Budget Plan、Profile Context Policy、Tokenizer/Estimator 状态、Strategy 配置和 Projection Decision。Strategy 输出必须包含完整 Segment、Full Context 来源映射、Work Context digest、省略或替换范围、对象引用、token/byte 估计、Strategy ID/version、输入/输出 digest 和诊断。输出通过 Schema 后，Kernel 才能创建 Processed Context。

Strategy 失败时，Kernel 只能降级到 Strategy 之前的完整 Work Context。该基线必须重新通过 Context Window、必需 System Prompt、Pending 输入、Capability Schema、输出预留、TurnGroup、Tool Result 和 Profile 语义检查。基线有效时，Runtime 把它封存为新的完整 Processed Context，并记录降级。没有有效基线时，preparation 必须 fail-closed，不能发送部分或已知过长的请求。

当前架构不提供内容类型压缩 Strategy。系统不得因为识别 JSON、Log、Diff、Code、pytest、grep、HTML、CSV 或 YAML 而改变模型可见正文。未来 Strategy 只能实现上述 Kernel-internal interface，并通过 Differential Benchmark、Conformance Test、来源保真、确定性和失败降级检查。

用户必须可以请求只读 Context Build Preview。Preview 解析 Agent 当前 Model Reference 和对应 Profile，并使用与真实 preparation 相同的 Full Context 读取、Work Context 派生、Override、预算、preflight estimate、本地 Projection、Catalog、Schema Manifest 和 Prompt 分段代码。响应返回 Full Context revision/high water、Work Context source/work revision、RequestContextFrame digest、目标 Model Reference、Profile ID/version/digest、最终 provider-neutral 段正文、来源映射、Decision、token estimate 和诊断。Preview 不得消费或虚拟追加 PendingMessage，不得创建 Frozen Sampling Round、Step 或 ModelAttempt，不得修改活动 Work Context，也不得调用 Provider、执行 Capability、调用 Cache Planner 或写 Projection Decision。任一 Full Context/Pending 水位、配置、Registry、Profile 或 Manifest 摘要变化后，Preview 只表示旧快照，不能作为后续派发授权。

### 8.4 完整 Compaction

完整 Compaction 只总结 Full Context 中 Preserved Segment 之前的前缀。Compactor 可以读取当前 Work Context 的本地视图作为输入准备，但 Compaction source 必须同时绑定 Full Context revision/high water、完整来源摘要、当前 Work Context digest、Override 摘要和 Preserved Segment 选择。System、Capability Catalog、Capability Definition 和模型配置不作为可被摘要替换的历史事实；新的 `system` 和 `tool_list` 仍由新的 RequestContextFrame 生成。Preserved Segment 从 Full Context 末尾选择。Universal TEL 的 `safe` 值用于 `preservedSegmentTokens` 软预算；`preservedSegmentBytes` 只作为明确的 byte 边界规则保留，任何 byte 或 TEL 数值都不代表 Provider exact usage。选择边界不得拆开 TurnGroup。单个完整 TurnGroup 可以超过该软预算。

Preserved Segment 已覆盖全部默认 Work Context 历史时，系统不得创建空 Compaction。手动和 Automatic Compaction 是无变化成功，并保留当前 Work Context。Compact Fork 只复制 Preserved Segment。最终 RequestContextFrame 仍超过模型限制时，Context Build 返回 `MODEL_CONTEXT_LIMIT`。

Compaction 摘要必须保留当前目标、用户约束、已完成工作、未完成工作、关键对象 ID、路径、错误、Call outcome、`outcome_unknown` 和下一步。摘要不得把未确认结果写成成功，也不得编造来源中不存在的事实。

只有完整 Compactor 可以为压缩调用模型。Compactor 使用 `roles.compactor`，并通过普通 Model Gateway 创建 `kind=compaction` ModelAttempt。每次 Provider 请求创建独立 Attempt。operation 必须持久化 `manual|automatic|reactive|fork` purpose。Automatic 和 Reactive operation 还必须绑定 Run，Reactive operation 还绑定原 Step。Compactor 不得向模型暴露 Capability Definition 或 Tool。模型输出中的 Tool 外形内容不得创建 Call。Compactor 只接受非空纯文本摘要，并把 `summaryMaxTokens` 作为 Provider 输出上限。Provider 返回可靠 usage 且超过上限时，Compactor 必须拒绝结果。空摘要、确认超限的摘要或模型失败必须返回 `COMPACTION_FAILED`，不得截断后提交。

Automatic Compaction 在 `BeginStep` 前失败时，Store 必须把当前 `READY` Run 转为 `state=TERMINAL`、`outcome=failed`，设置 `error_code=COMPACTION_FAILED`，并保留尚未消费的 PendingMessage、Run 目标 Message 和两个 Step pending 标记。用户修改 `roles.compactor` 或 Provider 配置后，必须通过显式 Retry 入口创建新 Run。新 Run 引用失败 Run，并复制其 Run 目标 Message 和两个标记，但不新增、复制或消费 Message。系统不得自动重复 Compaction。手动 Compaction 失败只终结该请求，不改变 Run。Reactive Compaction 失败按当前 Step 的模型流失败处理。

Store 在一个事务中向 Full Context 追加 `kind=compaction` ContextItem，再把 Preserved Segment 复制到该 boundary 之后。Message 和 Compaction 正文必须复制。Result 和 Artifact 可以继续引用原记录或文件。适用于复制 Group 的 ContextOverride 必须取得新 ID 并复制正文；Group 和 ContextItem selector 映射为新 ID，Message `part_id` 与所复制 Tool turn 的 `call_id` selector 保持稳定。旧 ContextItem 不删除。事务提交后，旧 Work Context Snapshot 失效，Runtime 必须从新的 Full Context revision 重建 Work Context；不能把旧 Work Context 的裁剪正文当作新 Full Context 事实。

系统不建立独立 Compaction 聚合、当前 Compaction 指针或锁表。四个轻量层也不持久化自己的 boundary、commit 或 snapshot。

当前架构不建立隐藏的 Session Memory 事实层。Compactor 或用户输入可以生成 Memory，但必须把它作为可见、可编辑或可 Override 的普通 Message、Artifact 或 Capability 输入，并在 Prompt Prefix Manifest 中标出来源。Context Builder 不得从未出现在 Snapshot 或配置中的隐式 Memory Store 注入内容。

最近一个 Compaction 之前的 ContextItem 在当前 Session 中不可编辑或重排。Store 可以通过从末尾查找最近 Compaction 的 ordinal 来判定锁定范围。

手动 `compact_before(pivot)` 只接受 Full Context 中完整 TurnGroup 的起点。它总结起点到 `pivot` 之前的前缀，并把 `pivot` 到最新项作为 Preserved Segment。`pivot` 位于锁定范围、开放 Tool turn、第一项之前或最新项之后时必须拒绝。当前架构不提供会从历史中段创建多个有效起点的 `compact_from`；最近 Compaction 仍是 Work Context 的唯一默认历史起点。

### 8.5 Automatic Compaction

Automatic Compaction 的触发依据是当前逻辑请求的 preflight estimate，不是上一 Provider 请求的 usage。Agent Runtime 必须在下一次 `BeginStep` 前取得 Agent 的 Context preparation lock，并执行：

1. 从 Full Context 取得或验证 Work Context Snapshot。
2. 计算完整 RequestContextFrame 的 token estimate。
3. 当 estimate 不超过 `input_threshold` 时，复用当前 Work Context，不执行 `snip`、`microcompact` 或 Compaction。
4. 当 estimate 超过阈值时，只在 Work Context 上执行本地转换，并再次 estimate。
5. 再次 estimate 仍超过阈值时，启动一次 `operation_purpose=automatic` 的 LLM Compaction；Compaction 成功后递增 Full Context revision、重建 Work Context，并重新执行请求前置检查。

可靠 Provider usage 必须保存为 postflight 事实和诊断，可用于校准估算器，但不能替代本次 preflight，也不能使本次请求重新执行本地转换。estimate 缺失或可信度不足时，Plan 必须明确标记 `unknown|estimated`；系统不得把 byte 或字符数伪装成可靠 token。最终已知超过模型硬上限时，不得发送请求，并返回 `MODEL_CONTEXT_LIMIT`。

### 8.6 Reactive Compaction

Provider 以 Prompt 大小错误拒绝请求时，系统只有在以下条件全部满足时才可以执行 Reactive Compaction：

- Provider 尚未返回任何 text、thinking、Tool part 或其他内容事件。
- 当前 Step 尚未创建 Call。
- 当前 Step 尚未尝试 Reactive Compaction。
- 请求没有收到用户取消。

Runtime 必须保留被拒绝请求的 Frozen Work Context、Processed Context 和 Frozen Provider Request 不变。它从 Full Context 创建一次新的 `operation_purpose=reactive` LLM Compaction；Compaction 提交后，Full Context revision 递增，旧 Work Context 失效，Runtime 从新的 Full Context 重建 Work Context，并为同一 Step 创建新的 Frozen Sampling Round 和 `reason=reactive_compaction` ModelAttempt。每个 Step 最多执行一次 Reactive Compaction。第二次大小错误、Compaction 失败或 Provider 已返回内容时，系统必须按模型流失败终结 Step。

Reactive Compaction 只重试模型请求。它不得重试任何 Call，也不得绕过 `outcome_unknown` 或 Recovery 规则。

Provider 返回媒体大小错误时，系统不得执行 Reactive Compaction。Runtime 必须按模型流失败终结 Step。

### 8.7 普通 Fork

普通 Fork 创建同一 Task 中的新 Agent 和新 AgentSession。源 Agent 是 Root 时，新 Agent 也是 Root。源 Agent 是 Subagent 时，新 Agent 使用相同的 `parent_agent_id`，因此成为源 Agent 的兄弟 Agent。

系统从所选 ContextItem 向上复制到源 AgentSession 第一项：

- Message 和 Compaction 正文映射为新 Session 中的新 Message。
- ContextItem 使用新的 ID 和 ordinal。
- Result 和 Artifact 继续引用原记录或原文件。
- ContextOverride 只在其整个来源覆盖集都包含于复制范围时复制。Group 和 ContextItem selector 映射为新 ID；Message `part_id` 与所复制 Tool turn 的 `call_id` selector 保持稳定。
- 所选位置之后的 ContextItem 不复制。

如果用户在最近 Compaction 之前选择 Fork，后续 Compaction 不会进入新 Session，因此新 Session 可以独立编辑复制后的 Message。

本架构不保存完整不可变 Prompt，也不保证在 Context 编辑后重建过去模型请求的逐字输入。ModelAttempt 只保存输入 revision、各段 digest、token 数和必要诊断。

### 8.8 Prompt 分段与 Provider Cache

Context Builder 必须从 Work Context Snapshot 以稳定顺序构造 RequestContextFrame 的逻辑 Prompt 段：

1. Model Harness Profile `systemPrompt` 提供的稳定核心指令。
2. 稳定的用户、项目和 Agent 指令。
3. Capability Catalog。
4. Attempt Schema Manifest 对应的完整 Skill、Tool、MCP、Function、LSP 和 Command 定义。
5. 必需的动态运行环境内容。
6. Work Context 中的 Compaction、消息和本地转换结果。
7. 本轮 PendingMessage 和其他必须位于末尾的动态输入。

每一段内部必须使用稳定序列化和稳定排序。动态运行环境只包含模型本轮确实需要的数据；时间戳、随机 ID、usage 和其他每次变化的诊断不得插入稳定段。Provider 格式要求把 Tool Schema 与 Message 分开时，Provider Adapter 可以映射容器，但不得改变逻辑内容或顺序语义。

每个 Provider-visible Segment 必须带 `stability=stable|dynamic|unknown`。稳定性只能由 Context Compiler、Model Harness Profile、Runtime Schema 或用户配置显式声明。Provider Adapter 只能声明 `cache_mode=none|pure_prefix|explicit_breakpoint|multi_breakpoint|segment`、参与缓存键的组件、breakpoint 上限、wire hint 能力和 usage 可靠性。Adapter 不得声明 Context 语义稳定性。

系统不得使用正文正则、启发式、变化频率或历史命中率检测时间戳、UUID、JWT、Hash、随机 ID 或其他动态值。没有显式声明时，Segment 必须使用 `unknown`。Fingerprint 只能回答内容是否变化，不能改变稳定性声明。

每个 ModelAttempt 保存 metadata-only Prompt Prefix Manifest。每项至少记录 `fingerprint_version`、`segment_ordinal`、Provider-visible container、`segment_type`、`source_version`、byte/token 数、段 digest、prefix digest、`stability`、缓存资格、`prefix_reachable`、breakpoint 和原因，不保存完整 Prompt。`token_count` 使用 Universal TEL `expected` 估算，仅用于 cache 计划和诊断，不是 Provider exact tokenizer 或 billing 计数。Model Harness Profile 的 ID、版本和 digest 进入 Attempt preparation metadata。

对于 `pure_prefix|explicit_breakpoint`，第一个 `dynamic|unknown|ineligible` Segment 构成 Prefix Barrier。Barrier 之后的 Segment 即使为 `stable`，也必须记录 `prefix_reachable=false`，不得计入该前缀的 Cache Coverage。`unknown` Segment 必须保留原正文和顺序，只记录 fingerprint，不生成稳定 breakpoint，也不运行正文检测。

Cache Planner 在进程内读取固定的完整 Provider-visible Segment，根据版本化 fingerprint 规则计算 `provider_visible_fingerprint`，并把算法标识保存为 `provider_visible_fingerprint_version`。Provider-visible 输入至少覆盖 `system`、`messages` 和 `tools`。Provider 把 Tool choice、Structured Output Schema 或 reasoning configuration 纳入 cache key 时，Adapter capability 必须声明这些组件。Planner 必须纳入 fingerprint，或把 Plan 标记为 `indeterminate|unsupported`。

Planner 比较上一 Prefix Manifest，并记录首个 divergence 的 ordinal、`segment_added|segment_removed|segment_identity_changed|content_changed|cache_eligibility_changed` 原因和前后 digest。Planner 还记录显式 stability、Prefix Barrier、可靠 cache usage 和 breakpoint 计划。没有可比较基线或可靠 usage 时必须记录 `null|unknown`，不得猜测。Planner 的持久化输出只含 metadata，不得包含段正文，也不得改写输入。Planner 抛错时，Runtime 必须保存 `cache_planner_failed`、当前 fingerprint version、根据原 Provider-visible 段计算的 fingerprint 和空 Manifest，然后继续发送未加 cache hint 的 Frozen Provider Request；不得进入 Step preparation failure。

Cache Plan 是 preflight metadata。当前 Attempt 的可靠 Provider cache usage 只能在 postflight 追加，不能回流为同一 Attempt 的 Planner 输入。追加 usage 不得修改 Prefix Manifest、fingerprint、breakpoint 计划、Frozen Provider Request 或业务状态。

当前架构不把 Cache Planner breakpoint 映射到 Provider wire。使用 Planner 的 Agent Attempt 固定记录 `hints_applied=false`。Provider Adapter 只读取 AI SDK 返回的可靠 cache usage。Planner、Adapter 或 Provider 拒绝 cache 计划时，Runtime 继续发送同一个 Frozen Provider Request。系统不提供“删除 hint 后自动重试”路径。

Context 编辑只使从首个变化段开始的后缀失效；未变化的稳定前缀仍可命中 Provider Cache。用户编辑必须递增 Context revision，并使受影响来源之后的旧 Processed Context 和 Cache metadata 不再用于新请求。Cache Plan、Provider-visible fingerprint 和 Provider Cache 都不是事实层。禁用 Planner 或缓存后，相同 Provider-neutral 输入必须保持相同业务行为。

## 9. 模型流与有序并行 Call

### 9.1 ModelAttempt 与 Tool block 实时解析

`BeginStep` 提交后，Runtime 必须为 `kind=agent` 固定 Full Context Source View、Full Context revision/high water、Attempt Schema Manifest、Pending 输入、配置快照和 Routing/Fallback Plan，形成 input-only Frozen Sampling Round。Round 不包含目标 Profile、Work Context Snapshot、Projection、Budget、Processed Context、Tool Materialization、Cache Plan 或 Frozen Provider Request，也不建立持久化实体、状态机或当前指针。`kind=compaction` 不创建 Frozen Sampling Round，而是固定 Frozen Compaction Operation Source。

Frozen Compaction Operation Source 固定 operation purpose、Full Context revision/high water、Full Context source digest、Work Context digest、RequestContextFrame/Prefix digest、Preserved Segment selection、有效 `roles.compactor` 与 Routing/Fallback Plan。它是 compaction 的进程内 input-only 来源；不包含完整 Profile、Processed Context、Frozen Provider Request 或 Prepared Model Attempt，也不建立持久化实体、状态机或当前指针。

Runtime 为目标 Model Reference/Profile 创建 Prepared Model Attempt。它先取得或生成 Work Context Snapshot，执行一次 preflight token estimate；仅在超阈值时执行 Work Context Projection，并在本地转换后再次 estimate。通过阈值后，Runtime 执行 Context Strategy，封存 Processed Context，按 Attempt Schema Manifest 的 canonical order 执行 Tool Materialization，再把 Processed Context、Tool Materialization、完整 Profile、Model Reference 和 sampling settings 组合为 RequestContextFrame/Frozen Provider Request。Cache Planner 只读取该冻结请求对应的 Provider-visible Segment。Prepared Model Attempt 必须在 Work Context、Processed Context、Tool Materialization、Frozen Provider Request、全部必需 digest 和 Cache Plan 都完成后进入 Ready。任何部分对象都不得派发。

Attempt Schema Manifest 创建时必须确定唯一 canonical tool order。当前 order key 是 `kind + capability_id + definition_version`。Tool Materialization 只能保序转换 `callable_schema|prompt_instruction` surface，并生成 `schema_manifest_digest` 与 `tool_order_digest`。它不得再次排序，也不得读取当前 Capability Registry。

摘要边界必须保持独立：`context_projection_digest` 覆盖有序 Processed Context Segment 和来源映射；`request_fingerprint` 覆盖完整 Lens Frozen Provider Request，并保存到 `input_digest`；`profile_digest` 覆盖完整 Profile；`provider_request_digest` 覆盖模型实际接收的语义输入；`preparation_digest` 覆盖 Round 来源摘要、Profile、Compiler、Manifest、Tool order、Projection、Budget、Strategy、Provider Request 和 `request_fingerprint`。所有摘要必须使用版本化 canonical serialization，不能依赖对象遍历顺序或未分隔字符串拼接。

Store 在一个短事务中只保存 preparation metadata/digest、source kind/digest、目标 Model Reference、Profile ID/version/digest、Agent IR digest、Manifest 与 Tool order digest、Projection/Budget/Strategy digest、Provider Request/Prefix/Cache metadata，并创建 `state=PREPARED` ModelAttempt。它不得保存完整 Round、Agent IR、Profile、Processed Context、Request 或 Prepared Model Attempt；这些完整对象只保留在当前进程。派发 Provider 请求前，以 CAS 把 Attempt 推进为 `state=RUNNING`；物理 `STREAMING` 只保留为兼容写列。

`BeginStep` 已提交但 Prompt 构造或 `PrepareModelAttempt` 失败时，Store 必须以 CAS 在一个事务中把仍为 `state=RUNNING` 且没有活动 Attempt 或 Call 的 Step 与所属 Run 设为 `state=TERMINAL`、`outcome=failed`；物理 `MODEL_STREAMING` 只保留为兼容写列。已消费并追加到 Context 的 PendingMessage 和已提交 Compaction 保持不变；系统不得创建空 ModelAttempt 或 Side-Effect Ledger。该规则也适用于 retry、fallback 或 Reactive Compaction 后无法创建下一 Attempt 的情况。

Provider retry、fallback 或 Reactive Compaction retry 必须创建更高 `attempt_ordinal` 的新 ModelAttempt。只有 Provider 尚未返回任何 text、thinking、Tool part 或其他模型内容，并且当前 Attempt 没有 Call 时，Runtime 才可以依据显式配置进行 retry 或 fallback。收到任何模型内容后，系统不得透明重试或切换 Provider。完整 Tool block 继续在当前 Attempt 中在线持久化、分区和调度，不等待 Round 或模型流结束。

该 retry/fallback 限制也适用于手动、Automatic、Reactive 和 Compact Fork Compaction。Compaction 必须在创建初始 operation Attempt 前固定 Frozen Compaction Operation Source。初始 Attempt、retry/fallback plan、Profile、reasoning `providerOptions` 和实际请求都读取同一来源快照。每个 operation Attempt 的 `input_digest`、Prefix Manifest 和 Cache metadata 必须描述该 Attempt 自身的 Frozen Provider Request。`provider_retry` 复制来源 metadata；`fallback` 只能从同一 Frozen Compaction Operation Source 创建目标 Profile sibling，不得重读 live Context、配置或 Preserved Segment selection。Store 只有在上一 operation Attempt 已按可重试错误进入 `state=TERMINAL`、`outcome=failed`、`content_started_at IS NULL` 且 operation 没有活动或成功 Attempt 时，才能创建下一 Attempt。成功的 `state=TERMINAL`、`outcome=success` operation Attempt 不能再创建 retry 或 fallback。Auto Review retry/fallback 是 Policy Runtime 的进程内细节，不适用本节 ModelAttempt 合同。

`provider_retry` 必须创建新的 ModelAttempt，并在进程内复用同一个 Prepared Model Attempt。Processed Context、Profile、Provider-neutral Request、Provider-specific settings、Frozen Provider Request、Prefix Manifest、Provider-visible fingerprint、Cache Plan 和全部 preparation digest 必须逐字不变。

`kind=agent` 的 `fallback` 必须复用同一 Frozen Sampling Round 的 Full Context Source View、Full Context revision/high water、Pending 输入、Attempt Schema Manifest、配置快照和 Routing/Fallback Plan。`kind=compaction` 的 `fallback` 必须复用同一 Frozen Compaction Operation Source。两者都为目标 Model Reference/Profile 创建 sibling Prepared Model Attempt，并可以重新执行适用的 Work Context 派生、Projection、Budget、Context Strategy、Processed Context、Tool Materialization、Provider-neutral Request、Frozen Provider Request、Prefix Manifest 和 Cache Plan。Sibling 之间不得共享可变对象，也不得修改来源 Attempt；不得吸收其间发生的 Context 编辑、PendingMessage、Capability 加载或配置变化。

Authorization、临时凭据、request/trace ID、deadline、连接头和 AbortSignal 属于 per-dispatch Transport Envelope。Envelope 不属于 Frozen Provider Request，也不进入上述摘要。`provider_retry` 可以刷新凭据并重建 Envelope，但不得改变 Prepared Model Attempt、Work Context、Processed Context 或 RequestContextFrame。Reactive Compaction 提交新的 Full Context 后创建新的 Full Context Source View、Work Context Snapshot、Frozen Compaction Operation Source、Processed Context 和 ModelAttempt。完整来源对象不持久化，因此进程内数据已丢失时不得自动恢复 retry/fallback。

所有流事件必须绑定 `attempt_id`。只有当前 Step 的活动 Attempt 可以推进模型流、创建 Call 或写入模型输出。旧 Attempt 的迟到事件、重复结束事件和终态后的事件只能记入诊断，不得改变业务状态。

Model Gateway 只能从 Provider 的结构化 Tool、Function 或等价内容块创建 Call。普通文本、Markdown 代码块或看似 JSON 的文本不得触发执行。

Provider Adapter 必须按 LLM 返回的 Tool choice 逻辑顺序分配 `tool_ordinal`。同一 Tool block 的 start、delta 和 end 使用同一个 ordinal；完整结构化输入通过紧随 `tool_end` 的 `tool_call` 事件交付。Provider 并行交错输出多个 Tool block 时，Adapter 可以缓冲较晚完成的 block，但必须按 `tool_ordinal` 顺序向 Call Coordinator 提交完整 block。`call_ordinal` 等于该稳定 `tool_ordinal`，不得按 `tool_end` 到达时间重新编号。外部 Provider Call ID 必须非空、UTF-8 不超过 4096 byte，且不含 ASCII control。Adapter 必须在创建统一流事件前验证；无效值使当前流进入 `MODEL_TOOL_BLOCK_INVALID` 最终失败路径，不得写入 Tool ordinal 账本、Call、Message 或 SSE。

正常 Call 可以创建的条件：

- Provider 已明确结束该 Tool block。
- 该 Tool block 之前的 ordinal 已经提交或被确认为不完整。
- Capability selector 完整。
- 参数 JSON 完整且可以解析。
- selector 对应的 Definition 和版本存在于该 Attempt 的 Schema Manifest。
- `attempt_id + call_ordinal` 尚未使用。

条件满足后，系统立即创建并判定 Call，不等待后续 Tool block 或整个模型响应结束。Call 创建后立即进入分区。所属分区已经到达队首且 Policy 已允许时，Scheduler 可以立即派发该 Call。

如果 Tool block 已结束但 selector、参数或 Schema 无效，或者 Capability 尚未加载进该 Attempt，系统仍按该 block 的 `call_ordinal` 创建 validation error Call。该 Call 不经过 Policy，也不等待用户。它以 `QUEUED` 状态单独形成串行屏障，并在轮到该屏障时生成错误 Result。这样可以保持后续 Result 的原始顺序。

`stream_end` 和 `stream_error` 是 Attempt 级流顺序屏障。Runtime 必须按 ordinal 先持久化全部完整 block，并为已确认不完整的 block 持久化 `incomplete` ordinal 记录。未完成 block 不创建 Call。记录较早缺口后，Runtime 可以立即提交后续完整 block。全部已知 ordinal 进入顺序账本后，Runtime 才关闭或终止模型流。最终 Assistant Message 只能包含已经形成 Call 的 `tool_use` part，不能为 `disposition=incomplete` 生成伪 `tool_use` part。该屏障不等待 Call 执行完成。

满足 8.6 节条件的 Prompt 大小错误先进入 Reactive Compaction。Runtime 只有在该恢复不适用或失败时才终止模型流。

### 9.2 并发安全分析

每个完整 LLM-owned Call 在创建时取得分区。该步骤不受 Call 是否进入 `state=WAITING`、`wait_reason=policy_review|user_input` 影响。等待模型复核或用户决定的 Call 会占用原始顺序位置，并阻止所属分区完成。Direct Call 不取得分区，但必须生成同样的 Concurrency Analysis 和 Claim。

LLM-owned Call 的 Scheduler 调用 `isConcurrencySafe(input, open_partition)`。Direct Call Coordinator 使用相同分析，但不传开放分区。判断不能只使用 Capability 名称。输入至少包括：

- 操作类型。
- 规范化参数。
- 已解析目标资源。
- 读取资源集合。
- 写入资源集合。
- 当前开放并行分区中的资源集合。

资源键可以表示文件、目录、工作区、URL、进程、数据库或 Capability 定义的逻辑对象。执行 Adapter 可以提供并发分析器。没有分析器、目标无法规范化、可能存在别名、输入解析失败或判断结果不明确时，结果必须为不安全，并取得 `global:unclassified` exclusive Claim。

至少检测以下冲突：

- write/write：两个调用写入同一资源或重叠资源。
- write/read：前一个调用写入后一个调用读取的资源。
- read/write：前一个调用读取后一个调用写入的资源。
- exclusive：调用声明占用全局、进程、工作区或其他独占资源。

read/read 默认可以并发。写操作只有在分析器明确证明目标互不冲突且实现支持并发时，才可以进入并行分区。无法自动判断的 Capability 同时按 Policy 范围 `full` 和并发不安全处理。

Policy 和并发安全判定是独立步骤。Auto Review 是 Policy 的一种判定实现。`auto_approve` 不表示可以并发。`read_only` 也不能替代实际资源冲突检查。

分区分析只决定同一 Step 的生成顺序。Call 真正开始前，实例级 Claim Coordinator 必须在一个进程内临界区中检查 Resource Claim、实例并发槽、Adapter 并发槽和可选的每 Step 并发槽。检查通过后，它保留一个 `ActiveExecutionLease`，再执行 `StartCallExecution` CAS。CAS 失败时，它立即释放 Lease。该检查覆盖其他 Agent、其他 Step 和 Direct Call。存在冲突或没有可用槽时，Call 保持 `QUEUED`。

强制终结的 Call 在底层 Adapter 或 Worker 实际结束前仍保留 `ActiveExecutionLease`。Lease 不持久化。Lease 释放时，Coordinator 必须同时唤醒 Partition Scheduler 和 Direct Call Coordinator。Recovery 必须在启动 Coordinator 前终结旧 `state=RUNNING` Call；兼容列仍为 `EXECUTING`。

### 9.3 有序执行分区

Scheduler 按 `call_ordinal` 在线构建分区：

1. 第一个并发安全 Call 创建并行分区。
2. 后续 Call 与当前开放并行分区兼容时，加入该分区。
3. 不安全、冲突或无法分类的 Call 关闭当前分区，并单独创建串行屏障。
4. 串行屏障之后的下一个安全 Call 创建新的并行分区。
5. 模型流结束时关闭最后一个开放分区。

Call Coordinator 每提交一个连续 ordinal 就更新开放分区。它不得等待尚未返回的后续 Tool block。较晚 Tool block 不影响已经持久化 Call 的分区和执行资格。

分区必须严格按 `partition_ordinal` 执行。前一分区全部进入 `state=TERMINAL` 后，下一分区才能启动。并行分区到达队首后，其中已收到的 Call 可以立即启动。模型流后续收到且仍属于该开放分区的兼容 Call 也可以立即启动，但必须遵守并发上限。

示例：

```text
parallel: [Read A, Read B, Read C]
    -> serial: [FileEdit D]
    -> parallel: [Read E, Grep F]
```

`FileEdit D` 只能在前三个 Read 完成后启动。后面的 Read 和 Grep 只能在 `FileEdit D` 完成后启动。

### 9.4 Call 生命周期与结果顺序

Canonical Call 进入执行队列后遵守：

```text
WAITING -> QUEUED -> RUNNING -> TERMINAL
WAITING -> TERMINAL
QUEUED -> TERMINAL
```

- `WAITING + wait_reason=policy_review`：Call 已持久化，正在等待进程内 Policy Auto Review。
- `WAITING + wait_reason=user_input`：Policy 或 Capability 要求用户决定。
- `QUEUED`：Call 已持久化、已分区，但尚未取得执行资格。
- `RUNNING`：所属分区已到队首，Call 已取得并发槽并开始执行。
- `TERMINAL`：执行成功、失败、超时、取消或中断已经形成规范化 Result，或等待调用被终结。
- `yielded_at != null`：Result 已按 `call_ordinal` 加入 Context，并可发送给模型。

旧 transition column 的 `WAITING_REVIEW -> QUEUED -> EXECUTING -> COMPLETED -> YIELDED` 仅是上述 Canonical Call state/outcome/yielded_at 的兼容映射。

Direct Call 不属于 Step。它在 `state=TERMINAL` 停止；它可以由 Include 创建 ContextItem，但不使用 `yielded_at` 作为模型 Yield 标记。

Result 可以按任意顺序完成，但不能按完成顺序回传。模型流结束且该 Step 的全部 Call 都达到 `state=TERMINAL` 后，Store 必须在一个事务中先追加 Assistant Message ContextItem，再按 `call_ordinal` 追加 Result ContextItem，完成整个 TurnGroup，设置对应 Call 的 `yielded_at`，并把 Run 设为带 Tool continuation 标记的 `READY`。

普通 Call 的 validation error、Adapter 错误、非零退出、超时或 Result normalizer 错误都必须形成唯一规范化 Result，并以 `state=TERMINAL` 使用对应 `outcome=failed|cancelled|interrupted`。这些失败不自动终结 Step 或 Run。Scheduler 继续执行同一分区中的其他 Call 和后续分区；Store 等待本 Step 全部 Call 进入 `state=TERMINAL` 后，把成功和失败 Result 按 `call_ordinal` 整批 Yield，并设置 `yielded_at`。

Tool Result 只能在下一次模型请求中发送。系统不假定 Provider 支持向仍在进行的响应流写回 Result。

### 9.5 超时、取消与失败隔离

- 每个 Call 有独立超时和取消信号。
- 一个 Call 失败不得自动取消同一并行分区中的其他 Call。
- 一个 Call 失败不得阻止后续分区执行。失败 Result 仍按原始顺序回传。
- Step 或 Run 取消时，尚未执行的 Call 形成 `state=TERMINAL + outcome=cancelled`，执行中的 Call 收到取消信号。
- Call 取消后，Store 必须重新计算 Partition 完成状态，并推进 Scheduler 和 Yield。
- 强制终结执行中 Call 时，`ActiveExecutionLease` 必须保留到底层 Adapter Promise settled 或 Worker 进程退出。冲突或达到并发上限的 Call 在此之前保持 `QUEUED`。
- 并行分区使用配置的每 Step 并发上限和实例全局并发上限。
- 分类器抛错、返回不完整数据或超时时，Call 自动降级为串行屏障。

如果 Provider 返回 `stream_error` 且 Retry 不再允许，Runtime 必须先终结当前 ModelAttempt 并关闭开放分区。已完成 Result 保持不变。`state=WAITING`、`QUEUED` 的 Call 形成取消 Result。`state=RUNNING` 的 Call 形成 interrupted Result，并在提交后收到取消信号。Claim Coordinator 在底层执行实际结束后释放这些 Call 的 `ActiveExecutionLease`，再唤醒调度器。副作用不明时，Call 设置 `outcome_unknown=true`。

失败 Attempt 已创建任何 Call 时，Runtime 必须等待这些 Call 全部进入 `state=TERMINAL`，再在一个事务中按 `call_ordinal` 追加 Failed Attempt Side-Effect Ledger。Ledger 是不可直接改写的 Runtime Message，并以 `side_effect_ledger` TurnGroup 中的可见单项 ContextItem 进入 Context；它至少记录 `attempt_id`、Call selector、outcome、`outcome_unknown`、错误以及 Result 和 Artifact ID 引用。它以结构化 Message 呈现这些引用，不创建缺少 `tool_use` 对应关系的孤立 Result ContextItem。Ledger 不改写 Result，也不设置失败 Attempt 的 Call `yielded_at`；用户只能通过 ContextOverride 调整后续模型可见内容。同一 `attempt_id` 的 Message、TurnGroup 和 ContextItem 必须一起幂等创建。Ledger 提交后，Runtime 才把 Step 和 Run 设为 `TERMINAL`、`outcome=failed`。这样，下一次 Context Build 必须能看到已经发生或结果不明的副作用。

失败 Attempt 没有创建 Call 时，不生成空 Ledger。Attempt 已经输出部分 text 或 thinking 时，系统必须保存带 `incomplete=true` 的不可直接改写 Assistant Message；没有 Call 时，该 Message 通过单项完整 TurnGroup 进入 Context。有 Call 时，Ledger 引用该 Message。用户可以通过 ContextOverride 调整其后续模型视图。进程退出或连接丢失导致 Recovery 时，只有 `state=PREPARED` 或 `state=RUNNING` ModelAttempt 进入 `state=TERMINAL`、`outcome=interrupted`；已经 `state=TERMINAL` 的 ModelAttempt 保持终态，即使所属 Step 和 Run 因未完成 Call 而进入 `state=TERMINAL`、`outcome=interrupted`。系统不得自动重试 Call。

## 10. Execution、Result、事件与恢复

### 10.1 Worker

进程类 Capability 使用普通子进程。Worker 必须支持：

- 固定工作目录。
- 超时。
- stdout、stderr 和总输出限制。
- AbortSignal 和尽力终止进程树。
- 结构化退出状态。

Worker 与 Harness 具有同一用户权限。本架构不承诺文件、网络、凭据或系统调用隔离。

Worker 不得整体继承 Server 的 `process.env`。Supervisor 只复制跨平台进程启动所需的固定环境变量 allowlist，再合并 Call 显式提交的 `env`；显式值覆盖 allowlist，Windows 上按环境变量名大小写不敏感处理。Provider key 和其他 Server Secret 不得因为启动普通子进程而被隐式传入。

### 10.2 Result

每个 Call 最多保存一个规范化 Result。Result 可以包含规范化文本、任意 JSON 结构化数据和 Artifact 引用。

- 不同时保存 Raw Result 和 PreparedResult。
- Result 写入后，ContextItem 通过 `result_id` 引用。
- 跨 Agent 可以引用同一个 Result 或 Artifact 文件。
- Message 正文不得因为 Result 引用而跨 Agent 共享。
- 超过限制的输出必须截断或转为 Artifact，再生成一个 Result。
- Adapter 在 Result normalizer 前收集 Worker Artifact 时，也必须以单个 Call 的 `outputLimitBytes` 作为累计读取预算。超出剩余预算的 Artifact 必须在读取前省略并标记截断，预读取阶段不得累计最多 128 份各自达到上限的文件内容。

### 10.3 状态归档、Runtime Snapshot 与历史

每个客户端可见的 Canonical State 提交必须在同一事务中递增实例级 `state_revision`。Snapshot 读取、SSE `entity.changed`、`attention.required` 和心跳必须携带该值。Config、pair 文件或相关诊断的客户端可见变化必须递增进程级 `metadata_revision`。Projection Decision、Cache Plan、Provider-visible fingerprint、Provider cache usage 和日志写入不递增这两个 revision。

默认 Runtime Snapshot 只包含：

- 未归档 Task 和 Agent 摘要。
- 每个 AgentSession 的 revision、高水位和 PendingMessage。
- 非终态 Run 及其 Step pending 标记、当前 Step、关联 ModelAttempt、Partition 和 Call。
- 当前 attention、Capability Assignment/Loaded 摘要和运行所需引用。

Runtime Snapshot 不枚举全部终态 Run、Step、ModelAttempt、Call、Message、Result、Artifact 或完整 Context 历史。客户端必须通过带 opaque cursor 的历史 Route 分页读取这些对象。分页使用稳定键顺序。读取可变集合时，cursor 必须绑定该集合自己的 revision。该集合任一返回 item 的 wire 表示、成员、排序或过滤结果变化都必须使 cursor 失效。无关业务事务不得使 cursor 失效。revision 变化时，Server 返回 `PAGE_REVISION_CONFLICT`，客户端从第一页重新读取。

aggregate Session 必须提供按 `created_at + message_id` 排序的分页聚合 Message timeline，并允许按 Agent、role 和正文 query 过滤。该 timeline 使用 Session 自己的 collection revision，不得一次加载完整 Session 历史。Artifact 必须提供安全 metadata detail 和分页索引；索引可以按 Project、Task、aggregate Session、Agent、producer Call 和 media type 过滤，不返回文件路径。

全局 Runtime Snapshot 保留内部 AgentSession 运行摘要。Project、aggregate Session、Session Agent Tree 和 Session Snapshot 使用独立的正式 Route。它们不通过客户端从 AgentSession 的顺序推导。

Batch Route 必须在一个 SQLite 只读事务中读取请求对象和实例 `state_revision`。请求包含 1 至 1,000 个唯一 ID。响应按请求 ID 顺序返回存在的对象，并按相同顺序返回 `missing_ids`。单个对象不存在时，不得使整批请求失败。

Run Timeline 必须在一个 SQLite 只读事务中聚合 Run、Step detail、当前 Attempt 和可选 Call 页面。Step 使用 `(step_ordinal, step_id)` 排序。Call 的 `call_ordinal` 只在 Step 内有序，因此 Run 级 Call 页面必须使用 `(step_ordinal, call_ordinal, call_id)` 排序和 cursor。

Task 只有在全部 Run、Step、ModelAttempt 和 Call 终态后才能归档。归档后的 Task 不接受新 Message、Run、Call、Context 修改或 Capability 刷新。用户可以恢复尚未清理的 Task。

aggregate Session 只有在其全部 AgentSession 没有非终态 Run、ModelAttempt、Call 或 PendingMessage 后才能归档。归档后的 Session 不接受 Agent 创建、Capability 修改、Run、Step、Attempt、Call、Compaction 或 Context 修改。Session 标题修改也必须拒绝。恢复 Session 前，所属 Task 和 Project 必须处于活动状态。

Project 只有在没有活动 Task 和运行对象后才能归档。Project 归档不级联修改 Task 或 Session。归档后的 Project 不接受名称修改或新 Task。恢复 Project 只清除 Project 的归档标记。

每个受 Project 影响的 HTTP 请求必须通过唯一 `X-Lens-Project-Id` 选择 ProjectRuntime；SSE 可以使用同一 Header，或使用为无 Header 客户端保留的 `project_id` query。Facet 切换 Active Project 时必须先取消旧 Project 请求、清理 Project-scoped query cache，再重建 SSE 和 Snapshot 同步。Project 管理 Route 的路径 `project_id` 直接选择目标 Store，不能把 Header 所选 Project 的 Store 当作目标。

受控清理只处理已归档 Task。请求必须携带 Task `expected_revision`。Store 必须拒绝存在非终态对象、跨 Task Result/Artifact 引用或未完成 Artifact 写入的清理。数据库删除在一个事务中完成。Artifact 文件在提交后由清理任务删除。失败的文件删除必须可重试。默认保留策略为 `manual`。用户可以显式配置按归档天数清理。

已验证客户端可以通过 `POST /api/v1/runtime/maintenance/run` 显式运行当前 Project 的维护 cycle。请求必须精确包含 `{ "confirm": true }`。手动和后台 cycle 共用互斥边界；已有 cycle 运行时立即报告跳过。响应只返回清理的 Task ID 与计数，不能返回 Artifact 路径。

当前架构不清理不属于 Task 的 Direct Call、Result 或 Artifact。它们保持可用于 Idempotency-Key 重放和审计。该策略会使数据库与 Artifact 存储持续增长。增加清理前，必须先定义不会允许重复外部副作用的幂等 tombstone 保留合同。

### 10.4 RuntimeEvent 与日志

RuntimeEvent 和结构化日志采用暂定设计，详见 Level 3 的 07 分册。

当前 RuntimeEvent 只包含：

- `stream.delta`
- `entity.changed`
- `attention.required`
- `runtime.notice`

RuntimeEvent 不持久化，也不补发。每个客户端可见 SQLite 事务必须按提交顺序发布一个列出全部变更引用的 `entity.changed` publication。客户端必须先建立 SSE 订阅并缓冲事件。Server 在订阅 admission 临界区生成 `subscription_id`，并把 `runtime.notice/subscription.ready` 作为该连接的 sequence 1。该事件包含 `instance_epoch`、`subscription_id`、`state_revision`、`metadata_revision`、已应用配置摘要、已验证 pair 授权摘要和 Runtime 合同摘要。`/health/ready`、`subscription.ready` 和 Runtime Snapshot 必须使用同一个请求所选 ProjectRuntime 的摘要范围；相同 metadata revision 不得返回不同摘要。客户端收到该事件后读取 Runtime Snapshot，再按对象 revision 幂等处理缓冲事件。

SSE wire `sequence` 必须按订阅连接独立单调递增。`subscription.ready` 是该连接的 sequence 1。单播控制事件不得消耗其他连接的 sequence。每个事件必须携带 `subscription_id`。SSE 必须定期发送携带当前 `state_revision`、进程级 `metadata_revision` 和三个摘要的心跳。`stream.delta` 必须携带 Project、Task、aggregate Session、Agent、Run、Step 和 Attempt 归属。客户端可以按连续 `entity.changed` 读取引用对象并推进本地 `state_revision`。连接内 sequence gap、业务 revision gap、心跳发现未覆盖的业务 revision、`metadata_revision` 前进、摘要变化或 epoch 不一致时，客户端必须丢弃未确认增量并重新执行握手。无效配置候选文件、未验证 pair 记录或其他可见 metadata 变化必须递增 `metadata_revision`，即使三个摘要不变。

Direct Call 使用当前 ProjectRuntime 的全局 Route。它不属于 Task、aggregate Session 或 Agent。请求可以显式提交该 Project 内的 `workspace_id`；缺失时在创建事务前解析为 Project 默认 Workspace。解析后的 Workspace 必须保存到 Call，并用于 Project 归属、参数验证后的并发 Claim 与实际 Adapter 执行。`session_id` 只作为一版弃用兼容输入：提供时必须属于同一 Project 并保存，缺失时 Call 保存 `NULL`。Idempotency digest 必须覆盖有效 `workspace_id`；兼容请求保留 `wire-request-v1`，无 Session 请求使用 `wire-request-v2`。Direct Call 事件可以省略 Task、Session 和 Agent ownership 字段，但不得伪造这些归属。

结构化日志应记录组件、事件、Task/Agent/Run/Step/ModelAttempt/Call ID、Model Harness Profile、source kind/digest、Processed Context/Strategy/Tool order/Request/preparation digest、Provider-visible fingerprint、状态、耗时、配置摘要、预算、Segment stability、Prefix Barrier/divergence、cache usage、错误码和输出大小。正文默认不得进入日志。日志失败不得回滚业务事务。

默认可观测性采用单机本地基线：结构化日志可以写入有界轮转 JSONL 文件；Prometheus 文本 Route 暴露低基数 HTTP、Store、模型、Call、日志和进程指标；Trace 默认只保留有界进程内 HTTP span，并通过安全诊断 Route 分页读取。三者都不得成为业务事实、阻塞 Store transaction 或泄露正文、Secret、Pair 内容和本地路径。外部 Collector、OTLP exporter、诊断正文和 RuntimeEvent 新 kind 仍属于后续候选。

### 10.5 Cancel、关闭与 Recovery

普通 Call 或 Run 取消必须先提交终态，再发送 AbortSignal 或终止 Worker。终态后到达的输出不得修改 Call 或进入 Context。被取消的 ModelAttempt 已创建 Call 时，系统必须在终结 Call 后追加 Failed Attempt Side-Effect Ledger。

Server 关闭采用 Level 3 定义的顺序。Server 先停止新请求和新派发，再取消模型流、Policy Auto Review 和 Worker。shutdown 开始后不得启动 retry、fallback、Reactive Compaction、Auto Review 或新 Step。Server 等待宽限期后提交可以确认的终态。无法确认的模型或执行对象保留为非终态，并在下次启动时由 Recovery 处理。关闭流程不得伪造已经确认的执行结果。

Server 启动时必须执行以下恢复：

- 把 `state=RUNNING` Step 设为 `state=TERMINAL`、`outcome=interrupted`；物理 `MODEL_STREAMING` 只表示旧写列。
- 把 `PREPARED` 或 `state=RUNNING` ModelAttempt 设为 `state=TERMINAL`、`outcome=interrupted`；物理 `STREAMING` 只表示旧写列。
- 所有物理 `EXECUTING`（canonical `state=RUNNING`）Call 形成 `state=TERMINAL`、`outcome=interrupted`，不受其 Step 当前状态影响。
- 属于中断 Step 且尚未执行的 `state=WAITING` 或 `QUEUED` Call 形成 `state=TERMINAL`、`outcome=cancelled`。
- 包含中断 Step 的非终态 Run 设为 `state=TERMINAL`、`outcome=interrupted`。

已派发但无法确认副作用结果的 Call 必须设置 `outcome_unknown=true`。中断 Attempt 已创建 Call 时，Recovery 必须在终结这些 Call 后追加 Failed Attempt Side-Effect Ledger。系统不得自动重试。普通失败或 Recovery 中断后，只有新的用户 Message 才能驱动新 Run；该 Message 可以已经在旧 Run 终结前入队并仍处于 Pending 状态。没有 PendingMessage 时，用户必须在终结后提交新 Message。Automatic Compaction 的 `COMPACTION_FAILED` 只能使用显式 retry Route 创建新 Run。Direct Call 重试必须使用新的请求键。旧对象保持终态。

Recovery 不恢复 Frozen Sampling Round、Frozen Compaction Operation Source、Prepared Model Attempt、Processed Context 或 Frozen Provider Request。Provider 是否完成和最终成本保持 unknown，系统不得从 partial stream 推断。数据库中的 digest 和 metadata 不能用于 exact resume、`provider_retry` 或 `fallback`。后续合法新 Run 或 Compaction operation 创建新的适用来源。

Recovery 不持久化 Resource Claim，也不隔离 `outcome_unknown` Call 的旧资源。用户在 Recovery 后发起新 Call 时，接受旧外部副作用仍可能继续的风险。

## 11. 必须始终成立的规则

| ID | 规则 |
|---|---|
| I1 | 核心 Access 只根据 pair 文件中的客户端标识或浏览器指纹放行。该机制必须描述为设备白名单 |
| I2 | Task 可以有多个 Root Agent。所有 Agent 使用同一实现。Parent 关系必须同 Task 且无环 |
| I3 | `is_subagent` 从 `parent_agent_id` 生成。`subagent_list` 只能查询生成 |
| I4 | 跨 Agent Message 必须复制。Result 和 Artifact 可以引用 |
| I5 | Full Context 是 AgentSession 的完整 Canonical Context，保留 `system`、`user`、`tool_list`、`tool_choice`、`tool_result`、`artifact`、`compaction` 和来源关系。Work Context 是绑定 Full Context revision 的派生可替换快照。请求前必须先计算 token estimate；只有超阈值才在 Work Context 上执行 Tool Result Budget、`snip`、`microcompact` 等本地转换，并在处理后再次估算。任何本地转换不得修改 Full Context；只有 LLM Compaction 可以追加 Full Context、递增 `context_revision` 并重建 Work Context。ContextOverride 先于 Work Context 派生，TurnGroup 不得拆分，Processed Context Ready 后不可变 |
| I6 | 创建 `kind=agent` Frozen Sampling Round 时，`AttemptSchemaManifest ⊆ LoadedCapabilities ⊆ AssignedCapabilities` 必须相对于同一集合快照成立。Manifest 同时固定 canonical tool order；Tool Materialization 只能保序。历史 Manifest 独立于当前集合；Assignment 只在 Agent 空闲时由用户刷新，加载只影响下一次 eligible `initial|reactive_compaction` Round，不能越过 Assignment 或 Policy；`provider_retry|fallback` 使用固定 Manifest |
| I7 | 每次 Provider 请求使用独立 ModelAttempt。`kind=agent` 的 `provider_retry|fallback` 只能在首内容前且无 Call 时使用同一 input-only Frozen Sampling Round；`kind=compaction` 使用同一 Frozen Compaction Operation Source。retry 复用同一个 Prepared Model Attempt，fallback 为目标 Profile 创建不可变 sibling preparation。Reactive Compaction 创建新的 Frozen Compaction Operation Source。Transport Envelope 可以逐次重建，但不得改变 Frozen Provider Request。Call 只在 `kind=agent` Attempt 的完整结构化 Tool block 结束后创建，并继续在线持久化和调度 |
| I8 | Call 判定使用 Policy Engine 实际读取的 Policy。`auto_approve` 必须先持久化 `state=WAITING`、`wait_reason=policy_review` 的 Call。Store 只保存 `auto_review_passed`。Auto Review 不创建 ModelAttempt，不保存模型调用记录。只有明确批准才能进入 `QUEUED`。完成判定后不因热加载重新检查 |
| I9 | Call 必须先持久化再派发。连续 ordinal 立即进入在线分区，不能等待后续 block。分区严格按生成顺序执行。分类失败或冲突不明时必须降级为串行屏障。Execution admission 必须原子保留 Claim 和并发槽 |
| I10 | 每个 Call 只保存一个规范化 Result。普通 Call 失败不自动终结 Run；模型流关闭后，全部 Call 必须先 `state=TERMINAL`，再按 `call_ordinal` 整批 Yield 并设置 `yielded_at`。Attempt 或所属 Step 非正常终结时，已创建 Call 必须形成可见副作用账本。每个 AgentSession 最多一个非终态 Run |
| I11 | RuntimeEvent、日志、Agent IR、Evidence、Work Context、Projection Decision、Processed Context、Prepared Model Attempt、Cache Plan、Provider-visible fingerprint、Provider Cache 和可选 SQLite Event Log 不代表业务事实。SQLite 已提交 Full Context 等 Canonical State 是唯一业务事实源，系统不得使用 Event Sourcing。业务提交递增 `state_revision`，可见运行 metadata 变化递增 `metadata_revision`。禁用 Strategy、Cache Planner、缓存或兼容 Event Log 不得改变 Full Context、Policy、Call、Result、Recovery 或输出顺序 |
| I12 | 执行中对象在启动时转为 `INTERRUPTED`，不得自动重试。迟到 Attempt 事件不得改变终态 |
| I13 | 完整前端 HTTP 面必须复用 Canonical State、Runtime 和 Store 边界。Batch、Run Timeline、Session Timeline 和 Artifact 索引使用单一只读事务。Session 创建与 HTTP Subagent mutation 使用持久化 replay。Task、Agent 和 PendingMessage mutation 使用 revision CAS。Projection Decision 只推进独立集合 revision。只读诊断和维护响应不得泄露 Prompt、Secret、Pair 内容、日志正文、Artifact 路径或其他本地路径 |
| I14 | OpenAPI 描述必须从实际注册 Route 和请求 Schema 派生。日志文件、指标和 Trace 是有界派生观测，不得驱动业务状态、阻塞 Store transaction 或使用高基数和敏感正文标签 |

## 12. 验收条件

| ID | 验收范围 |
|---|---|
| A1 Access | 覆盖 loopback/LAN、HTTP/HTTPS、原生标识、浏览器指纹、未知客户端写入、手动验证和 pair 文件热加载 |
| A2 Runtime | Node.js 为默认入口。Node.js 与 Bun 对共享合同、数据库和 Worker 协议产生相同行为 |
| A3 Port 与 Adapter | 覆盖 Port version、AdapterManifest、Conformance Test、依赖方向、Adapter 不写 SQLite或绕过 Policy、Strategy 纯计算和 Capability 自动分配。既有 Agent 在空闲期手动刷新前保持 Assigned 集合；加载不得越界或改变运行中的 Round |
| A4 Policy | 覆盖互斥配置界面、可编辑预设、五个 policy、四个实际范围、未知范围转 `full`、Policy 读取竞态、Run 目标 Message、Tool continuation 的 Auto Review、仅保存通过状态、approve/escalate/无效输出/失败、取消、Recovery、热加载和已判定 Call 不重检 |
| A5 Agent | 覆盖一个 Task 多 Root、Parent/Child 查询、无环约束、三个 Subagent Tool、消息复制、Task 归档、恢复和受控清理 |
| A6 Fork | 覆盖 `full`、`compact`、`none`、compact 的分级投影与 Preserved Segment、连续 compact 复用、普通 Fork、Override 映射和跨 Agent Message 映射 |
| A7 Context | 覆盖 Full Context/Work Context 双流、RequestContextFrame、Full/Work revision 和 digest、有效 Work Snapshot 复用、每次请求前 token estimate、超阈值才执行本地 Tool Result Budget/`snip`/`microcompact`、处理后再次估算、本地转换不改变 Full Context、LLM Compaction 追加 Full Context 并重建 Work Context、Processed Context 深冻结和 mutation test、Strategy Schema、Preview 过期、TurnGroup、Compaction、Fork 和 Reactive 新 revision |
| A8 Streaming | 覆盖 preparation 失败原子终结、Attempt fencing、Agent input-only Frozen Sampling Round、Compaction Frozen Compaction Operation Source、Prepared Model Attempt 完成边界、摘要语义、Manifest canonical tool order、Tool Materialization 保序、retry 同 preparation、fallback sibling isolation、Transport Envelope、Adapter/Profile 分离、Reactive 新来源、交错 Tool block、在线分区、并发上限、整批有序 Yield、失败副作用账本和单 Call 失败隔离 |
| A9 Result | 覆盖单一规范化 Result、普通失败不终结 Run、全部 Call 终态后的整批 Yield、截断、Artifact、跨 Agent Result 引用和终态后输出丢弃 |
| A10 Recovery | 覆盖 ModelAttempt、Worker 和 Server 中断、迟到事件、失败副作用账本、`outcome_unknown`、无自动重试和新对象重试 |
| A11 Events | 覆盖 `state_revision`、`metadata_revision`、每订阅 sequence、双订阅单播隔离、先订阅后 Snapshot、缓冲事件、`subscription.ready`、心跳发现遗漏、epoch 变化、RuntimeEvent 可丢失、集合级历史分页和暂定事件合同 |
| A12 Config | 覆盖原子热加载、非法配置保留最后有效值、所有模型标识使用 `provider/model`、AI SDK Provider 配置、统一 Runtime Role、Role 字段适用矩阵、Model Harness Profile 版本与确定性匹配规则、显式 Segment stability、AdapterManifest、Secret 引用、Universal TEL 配置、MCP/LSP server ID 与 MCP header 实际 record key 校验、restart-only 配置与脱敏、重启字段和 UI/Agent 并发修改提示 |
| A13 Frontend HTTP | 覆盖 CORE-01 至 CORE-35、CALL-07 和 MAINT-01、detail、Batch 请求顺序与缺失项、Run Timeline 双 cursor、Session Timeline、Artifact 索引、Session/HTTP Subagent replay、Task/Agent/PendingMessage CAS、TurnGroup 与 Projection 独立分页 revision、Capability/Config 安全 detail、派生 OpenAPI，以及 Runtime 诊断窗口和维护响应的敏感字段边界 |
| A14 Observability | 覆盖轮转 JSONL 的容量与保留、sink 失败隔离、低基数 Prometheus 文本、进程内 Trace 容量和分页，以及正文、Secret、Pair 内容、本地路径和高基数标签禁止项 |

## 13. Provider-hosted Programmatic Tool Calling

PTC 是一个 ModelAttempt 内的 bounded、tool-heavy 编排路径。它不建立第二套权限、调度、Result 或 Recovery 状态机。Kernel 仍负责 Capability Registry、Attempt Schema Manifest、Policy、Effect、Concurrency、Call、Partition、Scheduler、Result 和 Canonical State。

```mermaid
flowchart LR
    ROOT["programmatic_tool_run root Call"] --> BRIDGE["Lens Tool bridge"]
    BRIDGE --> VALIDATE["Manifest + Schema + Policy + Effect + Claim"]
    VALIDATE --> NESTED["nested Capability Call"]
    NESTED --> SCHEDULER["existing Scheduler / Adapter"]
    SCHEDULER --> NESTED_RESULT["nested Result in Store"]
    NESTED_RESULT --> BRIDGE
    BRIDGE --> PROGRAM_RESULT["root PTC Result"]
    PROGRAM_RESULT --> CONTEXT["Full Context / next ModelAttempt"]
```

以下规则必须始终成立：

- 只有明确支持 hosted PTC 的 Provider/Model 才暴露 `programmatic_tool_run`。不支持时不暴露该 Capability，也不实现本地 JavaScript、Sandbox 或 Worker fallback。
- Lens 的稳定 Capability ID 是 `programmatic_tool_run`，概念输入为 `program` 和 Frozen `capabilityIds`。Provider Adapter 可以把它 lower 为 Provider-native `programmatic_tool_calling`；OpenAI wire input 使用 `code` 和 `fingerprint`，wire output 使用 `result` 和 `status`。Adapter 验证并丢弃 `fingerprint`，只把 `code` 归一化为 `program` 并注入 Frozen `capabilityIds`。Root program 与 nested bridge Call 在同一次 Provider 请求内完成；Lens 不保存 continuation，不把 `fingerprint` 写入 Call 或 Canonical State，也不在同一 ModelAttempt 内发起第二次 Provider 请求。该 lower 不改变 Kernel、Store、Call 或日志中的 Lens ID。
- Root PTC Call 和每一个 nested Call 都必须先通过同一套 Schema、Policy、Effect、Concurrency、Call 持久化、Partition、Scheduler、Adapter 和 Result 路径。外层 PTC Policy 不继承给 nested Capability。
- nested Call 可以绕过其仍在运行的直接 root PTC 父分区，因为父 Call 正在同步等待该 nested Result；它不得绕过其他更早分区、后续 nested 分区或 Instance Claim Coordinator。root PTC Call 在全部直接 nested Call 终态前不得完成。
- 交互式 Policy 不能让 hosted program 长期停留在 `state=WAITING`；nested Call 必须以 `POLICY_REQUIRES_DIRECT_CALL` 失败，并保留规范化 Result。
- `programmatic_tool_run` 不得递归调用自身。v1 program 不得动态调用 `capability_search` 扩大当前 Attempt；可用 Capability 只能来自冻结 Manifest 和 Provider Adapter 的 allowed-caller 配置。`maxToolCalls` 是硬上限。
- nested Result 必须保留在 Store 供 PTC runtime 使用，不作为独立模型 Context item。只有根 `programmatic_tool_run` Call 的 Result 按 `call_ordinal` 参与 Yield；`parent_call_id IS NULL` 是根判断。所有 nested Call 仍必须完成后才允许 Step Yield。
- Provider retry、fallback 和 Recovery 不得复用或恢复 hosted program 的执行状态。Provider retry 继续使用冻结 Manifest；Provider 结束而没有规范化 program result 时，根 PTC Call 以 `MODEL_STREAM_FAILED` 终结。
