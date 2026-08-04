<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# Lens Harness 二级架构

状态：实现规范基础。

Lens 是在单台设备上为一个用户运行的可编辑 Agent 执行系统。本文规定产品边界、对象关系、执行流程、持久化规则和验收边界。实现方法见 [Level 3 架构](./harness-level3-architecture.md)。

## 阅读指南

1. 先读第 1-3 节，确认产品范围、模块和状态。
2. 再读第 4-8 节，确认 Access、配置、Agent、Context 和 Call。
3. 最后使用第 11-12 节的不变量和验收条件检查实现。

本文使用以下优先级：

- Level 2 定义行为和验收边界。
- Level 3 定义 TypeScript、HTTP、SQLite、事务和测试实现。
- Level 1 解释端到端主路径。

## 1. 系统范围

### 1.1 产品边界

- 一个 Lens 实例只服务一个用户。
- 客户端可以通过 loopback 或 LAN 访问实例。
- loopback 和 LAN 都可以使用 HTTP 或 HTTPS。是否启用 TLS 由用户配置。
- v1 发布目标是 Windows 11 x64 和 arm64。
- Node.js 是优先运行时。Bun 必须运行同一份业务代码。
- Task、Agent、Context 编辑、Compaction、Capability、并行 Call、插件和恢复属于 v1。
- 多用户隔离、多机调度、分布式事务和执行中 Call 的自动重试不属于 v1。
- v1 核心 API 不物理删除 Task、Agent 或历史对象。

Lens 不承诺抵抗可以伪造客户端标识、修改本机文件、控制本机进程或取得用户权限的攻击者。用户负责选择监听范围、HTTP 或 HTTPS、插件、Capability 和 Policy。

### 1.2 一致性边界

- SQLite 已提交状态是业务事实来源。
- 只有 Store 模块可以访问 SQLite。
- Store 使用一个串行写入队列和短事务。
- 外部网络、模型、子进程、文件扫描、配置解析和 Compaction 不得在 SQLite 事务内执行。
- 系统必须先提交 Call 的执行意图，再派发外部动作。
- RuntimeEvent 只用于通知，不代表业务状态。
- 启动恢复不自动重试正在执行的 Call。

### 1.3 不再提供的机制

本架构不包含以下旧机制：

- Cookie Session、随机登录 Token、Pairing Token、CSRF 和 Origin 认证流程。
- Review LLM、Review Route、动态安全复核和 Approval 到期。
- Raw Result、PreparedResult 和 Content Store 三层结果处理。
- Windows Restricted Token、AppContainer 或强文件和网络隔离承诺。
- 与业务事务绑定的 SecurityAuditEvent。
- 自动更新既有 Agent 的 Capability 暴露集合。
- 独立 Compaction 聚合、锁表或当前 Compaction 指针。

## 2. 模块职责

| 模块 | 责任 |
|---|---|
| Access Server | HTTP、HTTPS、设备白名单、浏览器指纹、路由、Snapshot 和 SSE |
| Config Runtime | 读取、校验、热加载配置，标记需要重启的变化 |
| Plugin Runtime | 在启动时加载 Harness 插件及其模块、路由、UI 扩展和 Capability |
| Task Runtime | 管理 Task、Agent 关系和 Agent 生命周期 |
| Agent Runtime | 管理 PendingMessage、Run、Step、调度和 Subagent Tool |
| Context Engine | 追加、编辑、重排、Fork、Context Build 和 Compaction |
| Model Gateway | 统一模型流、Tool block 解析和 Provider 差异 |
| Capability Registry | 注册 Skill、LSP、Tool、Function、MCP 和 Command |
| Policy Engine | 解析 Capability 范围并应用当前 Policy |
| Execution Runtime | Adapter、普通子进程、超时、取消和输出限制 |
| Result Pipeline | 规范化一次 Result，并管理 Artifact 引用 |
| Store | SQLite、事务、顺序号、Snapshot 查询和 Recovery 写入 |
| Event Bus | 发送临时 RuntimeEvent |
| Observability | 结构化日志、指标和诊断 |

Harness 插件是受信任的软件扩展。插件可以修改整个 Harness，也可以注册 Capability。插件注册的 Capability 可以按插件配置自动分配给新 Agent。

## 3. 核心对象与状态

### 3.1 对象关系

```text
Task 1 -- N Agent
Agent 0..1 parent -- N direct child Agent
Agent 1 -- 1 AgentSession
AgentSession 1 -- N Run
Run 1 -- N Step
Step 1 -- N Call
Call 1 -- 0..1 Result
AgentSession 1 -- N ContextItem
AgentSession 1 -- N PendingMessage
```

Root Agent 和 Subagent 使用相同的 Agent、Session、Run、Step 和 Call 实现。系统只根据以下字段识别关系：

- `parent_agent_id IS NULL` 表示 Root Agent。
- `parent_agent_id IS NOT NULL` 表示 Subagent。
- `is_subagent` 必须从 `parent_agent_id` 生成，不能独立修改。
- `subagent_list` 是 Snapshot 中的计算字段。Store 通过 `task_id + parent_agent_id` 查询生成，不重复持久化。

一个 Task 可以包含多个 Root Agent。Parent 与 Child 必须属于同一 Task。Parent 关系不得形成环。

### 3.2 状态

| 对象 | 状态 |
|---|---|
| Run | `READY`、`RUNNING`、`WAITING`、`COMPLETED`、`FAILED`、`CANCELLED`、`INTERRUPTED` |
| Step | `MODEL_STREAMING`、`WAITING_CALLS`、`COMPLETED`、`FAILED`、`CANCELLED`、`INTERRUPTED` |
| Call | `WAITING_USER`、`QUEUED`、`EXECUTING`、`COMPLETED`、`YIELDED` |

Call 使用独立的 `outcome=null|success|failed|cancelled|interrupted` 保存执行结果。`COMPLETED` 表示执行已经结束且 Result 已保存，不表示执行一定成功。`YIELDED` 表示该 Result 已按原始顺序加入 Context，并可在下一次模型请求中使用。

自动通过的 Call 从 `QUEUED` 开始。需要用户决定的 Call 先进入 `WAITING_USER`。批准后，Call 进入 `QUEUED`。拒绝后，Call 形成 `COMPLETED + outcome=cancelled + error_code=user_rejected`。如果 Step 可以 Yield，该 Call 再按顺序进入 `YIELDED`。系统不使用 `PENDING_REVIEW`、`DENIED` 或 `EXPIRED`。

每个 AgentSession 同时最多有一个非终态 Run。一个 Step 可以有多个并行 Call。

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

## 5. 配置、插件和 Capability 暴露

### 5.1 配置文件

配置文件是配置来源。用户可以通过 UI 修改文件。Agent 可以按照项目提供的配置 Skill 直接修改文件。

文件变化时，Config Runtime 必须：

1. 读取完整文件。
2. 解析并校验全部字段。
3. 校验成功后原子替换当前配置。
4. 校验失败时继续使用最后一次有效配置，并发送通知和日志。
5. 分别列出已热加载的字段和需要重启的字段。

Policy、模型参数、限额和 Capability 分配规则可以热加载。监听地址、TLS 文件、数据库位置、插件代码和插件目录必须重启加载。

配置采用最后写入者生效。UI 应检测文件修改时间冲突。配置 Skill 必须要求 Agent 在写入前重新读取文件。

### 5.2 Plugin Runtime

插件在 Harness 启动时加载。插件可以提供或替换：

- Harness 模块和 Port 实现。
- HTTP Route 和 UI 扩展。
- Store migration。
- Model、Execution 或 Context Adapter。
- Capability Definition 和实现。
- 配置 Schema。

插件代码与 Harness 进程具有相同权限。插件必须同时声明 Node.js 和 Bun 支持情况。未声明双运行时支持的插件不能进入默认兼容发布集。

插件替换核心 Port 后，必须声明替换后的合同是否兼容对应核心不变量。声明不兼容时，Snapshot 和 Health 必须显示偏离项。用户负责接受该插件改变的行为。

### 5.3 Agent 的 Capability 暴露

新 Agent 根据当前配置、已加载插件和自动分配规则取得 Capability 暴露集合。

配置、插件或环境变化后，既有 Agent 的 Tool、MCP、Function、Skill、LSP 和 Command 暴露集合不得自动变化。用户必须显式执行 Capability 刷新。刷新只允许在 Agent 没有非终态 Run 时执行。刷新后的下一 Step 使用新集合。

如果 Agent 暴露的 Capability 已经无法从 Registry 解析，新 Call 必须以 `CAPABILITY_UNAVAILABLE` 失败。系统不得静默替换为同名的其他实现。

## 6. Policy

### 6.1 Policy 预设

Policy 预设是 `Capability ID -> policy` 的映射。预设名称只是名称，不代表实际权限。用户可以创建、复制和修改预设。

配置界面必须把每个 Capability 的五个值显示为一组互斥选项：

| Capability | Read-Only | Workspace-Write | External | Ask | Auto-Approve |
|---|---|---|---|---|---|
| `subagent_create` | selected |  |  |  |  |

界面中的一行只能选中一列。配置文件也只保存一个 `policy` 值，不保存五个布尔值。初始预设可以使用 `Read`、`Workspace`、`Auto-Approve` 和 `Full-Access` 等名称。名称不决定内容。用户可以修改这些预设，也可以创建新预设。

每个 Capability 只保存一个 `policy`：

| policy | 行为 |
|---|---|
| `read_only` | `read_only` 调用自动通过，其他范围进入 `WAITING_USER` |
| `workspace_write` | `read_only` 和 `workspace_write` 自动通过，更高范围等待用户 |
| `external` | `read_only`、`workspace_write` 和 `external` 自动通过，`full` 等待用户 |
| `ask` | 每个 Call 都等待用户 |
| `auto_approve` | 满足 Definition、Schema 和 Runtime 条件后自动通过 |

内部范围顺序为：

```text
read_only < workspace_write < external < full
```

Capability Definition 或 Adapter 可以根据完整参数返回实际范围。无法可靠判断范围时必须使用 `full`。Policy 的选择权和执行风险由用户承担。

### 6.2 热加载行为

Policy Engine 在完整 Tool block 形成 Call 时读取当前有效 Policy，并把判定结果和使用的 Policy 值写入 Call。

- 新 Policy 只影响尚未判定的 Call。
- 已进入 `WAITING_USER`、`QUEUED`、`EXECUTING`、`COMPLETED` 或 `YIELDED` 的 Call 不重新经过 Policy。
- 用户确认只推进对应 Call，不建立长期许可。
- Definition、Schema 或 Adapter 不可用时，Policy 不得把 Call 变为可执行。

用户通过 UI 发起的 Direct Call 不经过 Agent Policy，但仍必须通过 Definition、Schema 和 Adapter 可用性检查。Direct Call 也必须生成 Claim，并遵守实例全局和 Adapter 并发上限。

## 7. Task、Agent 和 Subagent

### 7.1 `subagent_create`

`subagent_create` 至少接受：

- `name`
- `fork_context=full|compact|none`
- `model|null`
- `model_reasoning_effort|null`
- `initial_prompt|null`
- `initial_message|null`

`task_id` 和 `parent_agent_id` 从调用 Agent 推导。Child 默认继承 Parent 当前的模型、Policy 预设和 Capability 暴露集合，再应用显式的模型与推理强度覆盖。

`initial_prompt` 直接进入 Child 初始 Context。`initial_message` 进入 Child PendingMessage。Child 创建事务必须同时创建一个 `READY` Run。缺失的可选字段不得生成空 Message。

`fork_context=none` 不复制 Parent Context。此模式要求 `initial_prompt` 和 `initial_message` 至少有一项是非空字符串。否则 Call 以 `SUBAGENT_INPUT_REQUIRED` 失败，并且不得创建 Child 或 Run。

### 7.2 `fork_context=full`

Context Engine 先构造 Parent 当前有效 Context。有效范围从最近一个 Compaction ContextItem 开始。不存在 Compaction 时，有效范围从第一项开始。有效范围的终点是最新已提交 ContextItem。

系统把该范围复制到 Child：

- Message 和 Compaction 正文创建 Child 自己的副本。
- ContextItem 创建 Child 自己的顺序关系。
- Result 和 Artifact 不复制文件载荷，可以继续引用原 Result 或 Artifact。
- Parent 的 PendingMessage 不参与 Fork。

### 7.3 `fork_context=compact`

Child 真正创建前，Context Engine 必须：

1. 构造 Parent 当前有效 Context。
2. 对该 Context 执行一次 Compaction。
3. 使用压缩后的 Context 正文创建 Child 的初始 Message。
4. 再创建 Child Agent、Session 和初始 Context。

连续创建多个 `fork_context=compact` Child 时，如果 Parent 的有效 Context、Compaction 配置和模型均未变化，系统必须复用同一次 Compaction 输出。该复用可以使用进程内缓存。缓存丢失后允许重新压缩。每个 Child 仍保存自己的正文副本。

`fork_context=compact` 不要求把这次临时压缩写入 Parent Context。

### 7.4 消息 Tool

`subagent_message` 向同一 Task 中指定 Subagent 的 PendingMessage 队列发送消息。

`subagent_broadcast` 的目标规则：

- Root Agent 调用时，目标是其全部直接 Child。
- Subagent 调用时，目标是 Parent 和 Parent 的全部直接 Child，但排除调用者。
- Broadcast 不递归发送到更深后代。

跨 Agent 发送消息时，每个目标必须取得独立 Message 正文。系统不得让多个 Agent 的 ContextItem 或 PendingMessage 引用同一个 Message。Broadcast 必须在一个事务中创建全部目标 Message 和 PendingMessage。

所有 PendingMessage 生产路径必须复用同一入队规则。目标 Agent 没有非终态 Run 时，Store 必须同时创建 `READY` Run。

## 8. Context 与 Compaction

### 8.1 Context 操作

Context 必须支持：

- 追加 Message、Result、Artifact 和 Compaction。
- 编辑未锁定的 Message。
- 修改未锁定 ContextItem 的可见性。Compaction ContextItem 不能隐藏。
- 重排未锁定的 ContextItem。
- 从指定 ContextItem Fork 新 Session。
- 手动或自动执行 Compaction。

Message 可以在所属 Agent 内被 ContextItem、运行记录和日志元数据引用。Message 不得跨 Agent 共享。

### 8.2 Context Build

Context Builder 从最新 ContextItem 向上扫描：

1. 在全部 ContextItem 中找到最近的 Compaction ContextItem。
2. 如果没有 Compaction，则把 Session 第一项作为范围起点。
3. 收集起点到最新项之间的可见 ContextItem。
4. Compaction ContextItem 必须可见，并作为范围内第一项进入模型输入。
5. 反转扫描结果，得到本次有效 Context。
6. 加入当前 Agent 暴露的 Capability Definition 和模型配置。

新 PendingMessage 只在下一次 `BeginStep` 中进入 Context。它不得改变已经发送给模型的输入。

### 8.3 Compaction

Compaction 输出作为 `kind=compaction` 的 ContextItem 和 Message 正文保存在历史中。系统不建立独立 Compaction 聚合、当前 Compaction 指针或锁表。

最近一个 Compaction 之前的 ContextItem 在当前 Session 中不可编辑或重排。Store 可以通过从末尾查找最近 Compaction 的 ordinal 来判定锁定范围。

### 8.4 普通 Fork

普通 Fork 创建同一 Task 中的新 Agent 和新 AgentSession。源 Agent 是 Root 时，新 Agent 也是 Root。源 Agent 是 Subagent 时，新 Agent 使用相同的 `parent_agent_id`，因此成为源 Agent 的兄弟 Agent。

系统从所选 ContextItem 向上复制到源 AgentSession 第一项：

- Message 和 Compaction 正文映射为新 Session 中的新 Message。
- ContextItem 使用新的 ID 和 ordinal。
- Result 和 Artifact 继续引用原记录或原文件。
- 所选位置之后的 ContextItem 不复制。

如果用户在最近 Compaction 之前选择 Fork，后续 Compaction 不会进入新 Session，因此新 Session 可以独立编辑复制后的 Message。

本架构不要求保存不可变 PromptManifest，也不保证在 Context 编辑后重建过去模型请求的逐字输入。

## 9. 模型流与有序并行 Call

### 9.1 Tool block 实时解析

Model Gateway 只能从 Provider 的结构化 Tool、Function 或等价内容块创建 Call。普通文本、Markdown 代码块或看似 JSON 的文本不得触发执行。

正常 Call 可以创建的条件：

- Provider 已明确结束该 Tool block。
- Capability selector 完整。
- 参数 JSON 完整且可以解析。
- `step_id + call_ordinal` 尚未使用。

条件满足后，系统立即创建并判定 Call，不等待整个模型响应结束。

如果 Tool block 已结束但 selector、参数或 Schema 无效，系统仍按该 block 的 `call_ordinal` 创建 validation error Call。该 Call 不经过 Policy，也不等待用户。它以 `QUEUED` 状态单独形成串行屏障，并在轮到该屏障时生成错误 Result。这样可以保持后续 Result 的原始顺序。

`stream_end` 和 `stream_error` 是流顺序屏障。Runtime 必须先等待此前所有 `tool_end` 完成 Call 持久化，再关闭或终止模型流。该屏障不等待 Call 执行完成。

### 9.2 并发安全分析

每个完整 LLM-owned Call 在创建时取得分区。该步骤不受 Call 是否进入 `WAITING_USER` 影响。等待用户的 Call 会占用原始顺序位置，并阻止所属分区完成。Direct Call 不取得分区，但必须生成同样的 Concurrency Analysis 和 Claim。

LLM-owned Call 的 Scheduler 调用 `isConcurrencySafe(input, open_partition)`。Direct Call Coordinator 使用相同分析，但不传开放分区。判断不能只使用 Capability 名称。输入至少包括：

- 操作类型。
- 规范化参数。
- 已解析目标资源。
- 读取资源集合。
- 写入资源集合。
- 当前开放并行分区中的资源集合。

资源键可以表示文件、目录、工作区、URL、进程、数据库、插件资源或 Capability 定义的逻辑对象。执行 Adapter 或插件可以提供并发分析器。没有分析器、目标无法规范化、可能存在别名、输入解析失败或判断结果不明确时，结果必须为不安全，并取得 `global:unclassified` exclusive Claim。

至少检测以下冲突：

- write/write：两个调用写入同一资源或重叠资源。
- write/read：前一个调用写入后一个调用读取的资源。
- read/write：前一个调用读取后一个调用写入的资源。
- exclusive：调用声明占用全局、进程、工作区或其他独占资源。

read/read 默认可以并发。写操作只有在分析器明确证明目标互不冲突且实现支持并发时，才可以进入并行分区。无法自动判断的 Capability 同时按 Policy 范围 `full` 和并发不安全处理。

Policy 判定和并发安全判定是两个独立步骤。`auto_approve` 不表示可以并发。`read_only` 也不能替代实际资源冲突检查。

分区分析只决定同一 Step 的生成顺序。Call 真正开始前，实例级 Claim Coordinator 必须在一个进程内临界区中检查 Resource Claim、实例并发槽、Adapter 并发槽和可选的每 Step 并发槽。检查通过后，它保留一个 `ActiveExecutionLease`，再执行 `StartCallExecution` CAS。CAS 失败时，它立即释放 Lease。该检查覆盖其他 Agent、其他 Step 和 Direct Call。存在冲突或没有可用槽时，Call 保持 `QUEUED`。

强制终结的 Call 在底层 Adapter 或 Worker 实际结束前仍保留 `ActiveExecutionLease`。Lease 不持久化。Lease 释放时，Coordinator 必须同时唤醒 Partition Scheduler 和 Direct Call Coordinator。Recovery 必须在启动 Coordinator 前终结旧 `EXECUTING` Call。

### 9.3 有序执行分区

Scheduler 按 `call_ordinal` 在线构建分区：

1. 第一个并发安全 Call 创建并行分区。
2. 后续 Call 与当前开放并行分区兼容时，加入该分区。
3. 不安全、冲突或无法分类的 Call 关闭当前分区，并单独创建串行屏障。
4. 串行屏障之后的下一个安全 Call 创建新的并行分区。
5. 模型流结束时关闭最后一个开放分区。

分区必须严格按 `partition_ordinal` 执行。前一分区全部进入 `COMPLETED` 后，下一分区才能启动。并行分区到达队首后，其中已收到的 Call 可以立即启动。模型流后续收到且仍属于该开放分区的兼容 Call 也可以立即启动，但必须遵守并发上限。

示例：

```text
parallel: [Read A, Read B, Read C]
    -> serial: [FileEdit D]
    -> parallel: [Read E, Grep F]
```

`FileEdit D` 只能在前三个 Read 完成后启动。后面的 Read 和 Grep 只能在 `FileEdit D` 完成后启动。

### 9.4 Call 生命周期与结果顺序

LLM-owned Call 进入执行队列后遵守：

```text
QUEUED -> EXECUTING -> COMPLETED -> YIELDED
```

- `QUEUED`：Call 已持久化、已分区，但尚未取得执行资格。
- `EXECUTING`：所属分区已到队首，Call 已取得并发槽并开始执行。
- `COMPLETED`：执行成功、失败、超时、取消或中断已经形成规范化 Result。
- `YIELDED`：Result 已按 `call_ordinal` 加入 Context，并可发送给模型。

Direct Call 不属于 Step。它在 `COMPLETED` 停止，不进入 `YIELDED`。

Result 可以按任意顺序完成，但不能按完成顺序回传。模型流结束且该 Step 的全部 Call 都达到 `COMPLETED` 后，Store 必须在一个事务中按 `call_ordinal` 追加 Result ContextItem，并把对应 Call 推进为 `YIELDED`。

Tool Result 只能在下一次模型请求中发送。系统不假定 Provider 支持向仍在进行的响应流写回 Result。

### 9.5 超时、取消与失败隔离

- 每个 Call 有独立超时和取消信号。
- 一个 Call 失败不得自动取消同一并行分区中的其他 Call。
- 一个 Call 失败不得阻止后续分区执行。失败 Result 仍按原始顺序回传。
- Step 或 Run 取消时，尚未执行的 Call 形成 `COMPLETED + outcome=cancelled`，执行中的 Call 收到取消信号。
- Call 取消后，Store 必须重新计算 Partition 完成状态，并推进 Scheduler 和 Yield。
- 强制终结执行中 Call 时，`ActiveExecutionLease` 必须保留到底层 Adapter Promise settled 或 Worker 进程退出。冲突或达到并发上限的 Call 在此之前保持 `QUEUED`。
- 并行分区使用配置的每 Step 并发上限和实例全局并发上限。
- 分类器抛错、返回不完整数据或超时时，Call 自动降级为串行屏障。

如果 Provider 返回 `stream_error`，Runtime 必须先关闭开放分区。已完成 Result 保持不变。`WAITING_USER` 和 `QUEUED` Call 形成取消 Result。`EXECUTING` Call 形成 interrupted Result，并在提交后收到取消信号。Claim Coordinator 在底层执行实际结束后释放这些 Call 的 `ActiveExecutionLease`，再唤醒调度器。副作用不明时，Call 设置 `outcome_unknown=true`。Runtime 最后把 Step 和 Run 设为 `FAILED`。失败 Step 不执行 Yield。进程退出或连接丢失导致 Recovery 时，Step 和 Run 进入 `INTERRUPTED`。系统不得自动重试 Call。

## 10. Execution、Result、事件与恢复

### 10.1 Worker

进程类 Capability 使用普通子进程。Worker 必须支持：

- 固定工作目录。
- 超时。
- stdout、stderr 和总输出限制。
- AbortSignal 和尽力终止进程树。
- 结构化退出状态。

Worker 与 Harness 具有同一用户权限。本架构不承诺文件、网络、凭据或系统调用隔离。

### 10.2 Result

每个 Call 最多保存一个规范化 Result。Result 可以包含规范化文本、结构化数据和 Artifact 引用。

- 不同时保存 Raw Result 和 PreparedResult。
- Result 写入后，ContextItem 通过 `result_id` 引用。
- 跨 Agent 可以引用同一个 Result 或 Artifact 文件。
- Message 正文不得因为 Result 引用而跨 Agent 共享。
- 超过限制的输出必须截断或转为 Artifact，再生成一个 Result。

### 10.3 RuntimeEvent 与日志

RuntimeEvent 和结构化日志采用暂定设计，详见 Level 3 的 07 分册。

当前 RuntimeEvent 只包含：

- `stream.delta`
- `entity.changed`
- `attention.required`
- `runtime.notice`

RuntimeEvent 不持久化，也不补发。SSE 重连后，客户端重新读取 Snapshot。

结构化日志应记录组件、事件、Task/Agent/Run/Step/Call ID、状态、耗时、配置摘要、错误码和输出大小。日志失败不得回滚业务事务。

以下事项仍待定：

- RuntimeEvent 是否继续拆分。
- SSE 慢订阅者和断线提示格式。
- 日志接收器、轮转和保留期。
- 指标与 Trace 的首发范围。
- 是否允许显式诊断模式记录正文。

### 10.4 Cancel 与 Recovery

取消必须先提交终态，再发送 AbortSignal 或终止 Worker。终态后到达的输出不得修改 Call 或进入 Context。

Server 启动时必须执行以下恢复：

- 把 `MODEL_STREAMING` Step 设为 `INTERRUPTED`。
- 所有 `EXECUTING` Call 形成 `COMPLETED + outcome=interrupted`，不受其 Step 当前状态影响。
- 属于中断 Step 且尚未执行的 `WAITING_USER` 或 `QUEUED` Call 形成 `COMPLETED + outcome=cancelled`。
- 包含中断 Step 的非终态 Run 设为 `INTERRUPTED`。

已派发但无法确认副作用结果的 Call 必须设置 `outcome_unknown=true`。系统不得自动重试。用户重试时创建新 Run 或新 Call。

## 11. 必须始终成立的规则

| ID | 规则 |
|---|---|
| I1 | 核心 Access 只根据 pair 文件中的客户端标识或浏览器指纹放行。该机制必须描述为设备白名单 |
| I2 | Task 可以有多个 Root Agent。所有 Agent 使用同一实现。Parent 关系必须同 Task 且无环 |
| I3 | `is_subagent` 从 `parent_agent_id` 生成。`subagent_list` 只能查询生成 |
| I4 | 跨 Agent Message 必须复制。Result 和 Artifact 可以引用 |
| I5 | Context Builder 从最新项扫描到最近 Compaction 或第一项。最近 Compaction 之前的范围不可编辑 |
| I6 | 既有 Agent 的 Capability 暴露只在用户显式刷新后变化。刷新只允许在 Agent 空闲时执行 |
| I7 | Call 只在完整结构化 Tool block 结束后创建。普通模型文本不得执行。解析失败也必须占用原始顺序位置 |
| I8 | Call 创建时使用当前 Policy。完成判定后不因热加载重新检查 |
| I9 | Call 必须先持久化再派发。分区严格按生成顺序执行。分类失败或冲突不明时必须降级为串行屏障。Execution admission 必须原子保留 Claim 和并发槽 |
| I10 | 每个 Call 只保存一个规范化 Result。每个 AgentSession 最多一个非终态 Run |
| I11 | RuntimeEvent 和日志不代表业务事实。SQLite 已提交状态是事实来源 |
| I12 | 执行中对象在启动时转为 `INTERRUPTED`，不得自动重试 |

## 12. 验收条件

| ID | 验收范围 |
|---|---|
| A1 Access | 覆盖 loopback/LAN、HTTP/HTTPS、原生标识、浏览器指纹、未知客户端写入、手动验证和 pair 文件热加载 |
| A2 Runtime | Node.js 为默认入口。Node.js 与 Bun 对共享合同、数据库和插件协议产生相同行为 |
| A3 Plugin | 插件可以扩展 Harness 和自动分配 Capability。既有 Agent 在空闲期手动刷新前保持原暴露集合 |
| A4 Policy | 覆盖互斥配置界面、可编辑预设、五个 policy、四个实际范围、未知范围转 `full`、热加载和已判定 Call 不重检 |
| A5 Agent | 覆盖一个 Task 多 Root、Parent/Child 查询、无环约束、三个 Subagent Tool 和消息复制 |
| A6 Fork | 覆盖 `full`、`compact`、`none`、连续 compact 复用、普通 Fork 和跨 Agent Message 映射 |
| A7 Context | 覆盖追加、编辑、重排、最近 Compaction 锁定、向上扫描和 PendingMessage 下一 Step 消费 |
| A8 Streaming | 覆盖 Tool block 增量解析、validation error 屏障、完整块立即持久化、流结束顺序屏障、资源冲突分析、在线分区、实例级 Claim admission、分区顺序、并发上限、乱序完成、有序 Yield、分类失败降级和单 Call 失败隔离 |
| A9 Result | 覆盖单一规范化 Result、截断、Artifact、跨 Agent Result 引用和终态后输出丢弃 |
| A10 Recovery | 覆盖 Model、Worker 和 Server 中断、`outcome_unknown`、无自动重试和新 Run 重试 |
| A11 Events | 覆盖 RuntimeEvent 可丢失、SSE 重连后 Snapshot，以及暂定事件合同 |
| A12 Config | 覆盖原子热加载、非法配置保留最后有效值、重启字段和 UI/Agent 并发修改提示 |
