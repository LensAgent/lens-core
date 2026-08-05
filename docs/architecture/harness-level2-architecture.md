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
- v1 发布目标是 Windows 11 x64 和 Linux x64。
- Node.js 是优先运行时。Bun 必须运行同一份业务代码。
- Task、Agent、Context 编辑、Compaction、Capability、并行 Call、插件和恢复属于 v1。
- 多用户隔离、多机调度、分布式事务和执行中 Call 的自动重试不属于 v1。
- v1 支持 Task 逻辑归档。受控清理只允许删除已归档且没有运行对象或跨 Task 引用的 Task 历史。

Lens 不承诺抵抗可以伪造客户端标识、修改本机文件、控制本机进程或取得用户权限的攻击者。用户负责选择监听范围、HTTP 或 HTTPS、插件、Capability 和 Policy。

Lens 不实现同一实例目录的进程级单实例互斥。用户必须避免同时启动多个 Server。多个 Server 指向同一 SQLite 和 Artifact 目录时，Harness 不保证 Claim、Recovery、配置写入或外部副作用正确。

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
- 独立 Review Route、独立 Review 实体和 Approval 到期。`auto_approve` 使用普通 ModelAttempt 执行 Auto Review，不恢复旧 Review 子系统。
- Raw Result、PreparedResult 和 Content Store 三层结果处理。
- Windows Restricted Token、AppContainer、Linux namespaces、seccomp、cgroups 或强文件和网络隔离承诺。
- 与业务事务绑定的 SecurityAuditEvent。
- 自动更新既有 Agent 的 Capability Assignment。
- 独立 Compaction 聚合、锁表或当前 Compaction 指针。

## 2. 模块职责

| 模块 | 责任 |
|---|---|
| Access Server | HTTP、HTTPS、设备白名单、浏览器指纹、路由、Snapshot 和 SSE |
| Config Runtime | 读取、校验、热加载配置，标记需要重启的变化 |
| Plugin Runtime | 在启动时加载 Harness 插件及其模块、路由、UI 扩展和 Capability |
| Task Runtime | 管理 Task、Agent 关系和 Agent 生命周期 |
| Agent Runtime | 管理 PendingMessage、Run、Step、ModelAttempt、调度和 Subagent Tool |
| Context Engine | 追加、编辑、Override、重排、Fork、Context Build、Projection 和 Compaction |
| Model Gateway | 统一模型流、Attempt 隔离、Tool block 解析和 Provider 差异 |
| Provider Cache Adapter | 为已构造 Prompt 增加 Provider 缓存提示，不改变业务输入 |
| Capability Registry | 注册 Skill、LSP、Tool、Function、MCP 和 Command，并生成 Catalog |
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
Step 1 -- N kind=agent ModelAttempt
Call 1 -- N kind=auto_review ModelAttempt
AgentSession 1 -- N kind=compaction ModelAttempt
kind=agent ModelAttempt 1 -- N LLM-owned Call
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
| ModelAttempt | `PREPARED`、`STREAMING`、`COMPLETED`、`FAILED`、`CANCELLED`、`INTERRUPTED` |
| Call | `WAITING_REVIEW`、`WAITING_USER`、`QUEUED`、`EXECUTING`、`COMPLETED`、`YIELDED` |

Call 使用独立的 `outcome=null|success|failed|cancelled|interrupted` 保存执行结果。`COMPLETED` 表示执行已经结束且 Result 已保存，不表示执行一定成功。`YIELDED` 表示该 Result 已按原始顺序加入 Context，并可在下一次模型请求中使用。

范围 Policy 自动允许的 Call 从 `QUEUED` 开始。`ask` 或超出范围的 Call 进入 `WAITING_USER`。`auto_approve` Call 先进入 `WAITING_REVIEW`，并在同一事务中创建 `kind=auto_review` ModelAttempt。Auto Review 明确批准后，Call 进入 `QUEUED`。Auto Review 拒绝、返回无效输出、超时或失败时，Call 进入 `WAITING_USER`。用户批准后，Call 进入 `QUEUED`。用户拒绝后，Call 形成 `COMPLETED + outcome=cancelled + error_code=user_rejected`。如果 Step 可以 Yield，该 Call 再按顺序进入 `YIELDED`。系统不使用 `PENDING_REVIEW`、`DENIED` 或 `EXPIRED`。

ModelAttempt 的 `kind` 为 `agent`、`compaction` 或 `auto_review`。每次 Provider 请求必须创建新 ModelAttempt。`kind=agent` Attempt 属于 Step。`kind=compaction` Attempt 属于一次 Compaction operation。`kind=auto_review` Attempt 属于一个 Call。Provider retry、fallback 和 Reactive Compaction retry 不得覆盖旧 Attempt。每个 AgentSession 同时最多有一个非终态 Run。一个 Step 可以有多个并行 Call。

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

## 5. 配置、插件和 Capability 输入

### 5.1 配置文件

配置文件是配置来源。用户可以通过 UI 修改文件。Agent 可以按照项目提供的配置 Skill 直接修改文件。

文件变化时，Config Runtime 必须：

1. 读取完整文件。
2. 解析并校验全部字段。
3. 校验成功后原子替换当前配置。
4. 校验失败时继续使用最后一次有效配置，并发送通知和日志。
5. 分别列出已热加载的字段和需要重启的字段。

Policy、模型参数、限额和 Capability 分配规则可以热加载。监听地址、TLS 文件、数据库位置、插件代码和插件目录必须重启加载。

`active_config_digest` 必须覆盖当前进程实际使用的 effective config。合法文件同时修改两类字段时，effective config 使用新 hot 字段和仍在运行的旧 restart-only 字段。待重启值只进入 `pending_restart`，不能进入 `active_config_digest`。下一次启动成功加载完整文件后，restart-only 值才进入 effective config 和摘要。`file_digest` 始终覆盖磁盘原文。

配置采用最后写入者生效。UI 应检测文件修改时间冲突。配置 Skill 必须要求 Agent 在写入前重新读取文件。

### 5.2 Provider、模型和 Tokenizer

核心 Model Gateway 使用 AI SDK Provider 包。首发适配器包括 `@ai-sdk/openai-compatible`、`@ai-sdk/openai` 和 `@ai-sdk/anthropic`。插件可以注册其他 Provider Adapter。配置结构可以参考 OpenCode 的 Provider 组织方式，但 Lens 使用自己的 Schema。

模型引用使用 `provider/model`。第一个 `/` 分隔 Provider ID 和 Provider 内模型 ID。Provider ID 不得包含 `/`。模型 ID 可以包含后续 `/`。不同 Provider 可以声明相同模型名称，Runtime 不得只按模型名称解析。

配置至少定义：

- Provider ID、Adapter 包和 Adapter 选项。
- Secret 的环境变量引用。
- 默认 Agent Model Reference。
- `compactor` Model Role。
- `auto-review` Model Role。
- Provider retry 和 fallback 顺序。
- Provider 声明的上下文窗口、缓存能力和可靠 usage 能力。

Compactor 和 Auto Review 必须通过同一个 Model Gateway 和 Provider Adapter 发起普通 `provider/model` 请求。两者不得取得 Capability Schema，也不得从模型输出创建 Call。

Harness 保留 `TokenizerPort` 和外部程序配置结构。v1 不启动外部 tokenizer。没有可靠 tokenizer 时，Context Build 必须把本地 token 计数和硬上限标记为未验证。系统不得用字符数伪装精确 token 数。Automatic Compaction 可以使用 Provider 返回的可靠 usage。Provider 拒绝过长输入时，系统仍可以进入 Reactive Compaction。

### 5.3 Plugin Runtime

插件在 Harness 启动时加载。插件可以提供或替换：

- Harness 模块和 Port 实现。
- HTTP Route 和 UI 扩展。
- Store migration。
- Model、Execution 或 Context Adapter。
- Capability Definition 和实现。
- 配置 Schema。

插件代码与 Harness 进程具有相同权限。插件必须同时声明 Node.js 和 Bun 支持情况。未声明双运行时支持的插件不能进入默认兼容发布集。

插件替换核心 Port 后，必须声明替换后的合同是否兼容对应核心不变量。声明不兼容时，Snapshot 和 Health 必须显示偏离项。用户负责接受该插件改变的行为。

### 5.4 Agent 的 Capability Assignment 与加载

Capability 输入分为三层：

1. **Agent Assigned Capabilities**：用户刷新后固定给 Agent 的 Definition 全集。
2. **Loaded Capabilities**：Assigned Capabilities 中已为 AgentSession 加载的子集。
3. **Attempt Schema Manifest**：一次 ModelAttempt 实际发送给 Provider 的有序 Capability Definition 输入清单。每项明确包含 `callable_schema`、`prompt_instruction` 或两种 model surface。

创建 ModelAttempt 时，三层必须相对于同一时刻的集合快照满足：

```text
AttemptSchemaManifest ⊆ LoadedCapabilities ⊆ AssignedCapabilities
```

新 Agent 根据当前配置、已加载插件和自动分配规则取得 Assigned Capabilities。Capability Registry 必须从该集合生成轻量、确定性的 Capability Catalog。Catalog 只包含发现所需的名称、类型、短描述、搜索提示、加载模式和 Definition 摘要；完整 Skill 正文、Tool/MCP/Function Schema、LSP 说明和 Command 说明只在加载后进入候选输入。

`capability_search` 是核心 eager Capability，始终进入 Attempt Schema Manifest。它只能搜索当前 Agent 的 Catalog。搜索或加载不得发现、注入或调用 Assignment 之外的 Definition。Deferred Capability 被选中并成功加载后，只能从下一次 eligible `initial|reactive_compaction` ModelAttempt 开始进入 Manifest；`provider_retry|fallback` 必须继续使用原 Attempt 的固定 Manifest。系统不得在正在流式执行的 Attempt 中改变输入。

Attempt Schema Manifest 必须按 `kind + capability_id + definition_version` 稳定排序，并保存每项实际发送的全部 model surface。ModelAttempt 创建后，其 Manifest 是独立历史快照，不再要求是当前 Loaded 或 Assigned 集合的子集，也不得因配置、插件、加载状态或 Registry 变化而改变。Definition 在执行时已经无法解析的 Call 必须以 `CAPABILITY_UNAVAILABLE` 失败，系统不得静默替换为同名实现。

配置、插件或环境变化后，既有 Agent 的 Assigned Capabilities 不得自动变化。用户必须显式执行 Capability 刷新。刷新只允许在 Agent 没有非终态 Run 时执行，并重建 Catalog；刷新不会自动加载全部 deferred Capability。Capability 加载只改变 Assigned 集合内的 Loaded 子集，不等同于刷新，也不绕过 Policy。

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
| `auto_approve` | 创建 `WAITING_REVIEW` Call，并使用 `auto-review` Model Role 复核；只有明确批准才自动进入 `QUEUED` |

内部范围顺序为：

```text
read_only < workspace_write < external < full
```

Capability Definition 或 Adapter 可以根据完整参数返回实际范围。无法可靠判断范围时必须使用 `full`。Policy 的选择权和执行风险由用户承担。

### 6.2 热加载行为

Policy Engine 在完整 Tool block 形成 Call 时读取一次当前有效 Policy，并把判定结果和使用的 Policy 值写入 Call。该读取不与配置热加载同步，也不比较配置摘要。并发修改 Policy 时，Call 使用 Policy Engine 实际读到的值。

- 新 Policy 只影响尚未判定的 Call。
- 已进入 `WAITING_REVIEW`、`WAITING_USER`、`QUEUED`、`EXECUTING`、`COMPLETED` 或 `YIELDED` 的 Call 不重新经过 Policy。
- 用户确认只推进对应 Call，不建立长期许可。
- Definition、Schema 或 Adapter 不可用时，Policy 不得把 Call 变为可执行。

Auto Review 输入必须包含当前 Step 固定的 Run 目标 Message 生成的确定性 `CurrentGoalView`、Capability Definition 摘要、规范化参数、解析后的目标、Effect Scope 和 Resource Claim。Run 目标 Message 是该 Run 截至当前 Step 已消费的全部 PendingMessage，必须按消费顺序累计并为 Step 保存快照。Tool continuation Step 即使没有消费新 Message，也必须继承该快照。`CurrentGoalView` 使用 UTF-8 byte 软预算、完整来源摘要和明确省略范围。它不得调用模型。Review retry/fallback 必须复用同一输入。Auto Review 输出只接受结构化 `approve|escalate`。`approve` 推进 Call。`escalate`、拒绝性文本、无效结构、超时或 Provider 错误都把 Call 转为 `WAITING_USER`，并保存 `review_decision=escalate`。Auto Review 不直接取消 Call。

Call、Run、Agent ModelAttempt、shutdown 或 Recovery 终结 `WAITING_REVIEW` Call 时，Store 必须在同一事务中终结活动 Auto Review Attempt。终态 Call 不得留下 `PREPARED` 或 `STREAMING` Review Attempt。Review 尚未产生结果时发生的外部取消不得伪造 Review 决定；Call 的 `review_decision`、`review_reason` 和 `review_error_code` 必须保持 `null`。

用户通过 UI 发起的 Direct Call 不经过 Agent Policy，但仍必须通过 Definition、Schema 和 Adapter 可用性检查。Direct Call 也必须生成 Claim，并遵守实例全局和 Adapter 并发上限。

Direct Call 和用户 Message 入口必须使用持久化 Idempotency-Key 账本。重放检查必须先于当前 Registry、Definition 或 PendingMessage 查询。已经消费的 PendingMessage、已经卸载的 Definition 或已经升级的 Schema 不得阻止内容一致的重放返回原对象。请求摘要必须覆盖稳定 wire 输入，不得依赖当前 Definition 的规范化结果。

Harness 不定义 Direct Call 与 Agent Call 的公平调度。用户在 Agent 非静态期间发起 Direct Call 时，接受两类 Call 竞争实例和 Adapter 并发槽。

## 7. Task、Agent 和 Subagent

### 7.1 `subagent_create`

`subagent_create` 至少接受：

- `name`
- `fork_context=full|compact|none`
- `model|null`
- `model_reasoning_effort|null`
- `initial_prompt|null`
- `initial_message|null`

`task_id` 和 `parent_agent_id` 从调用 Agent 推导。Child 默认复制 Parent 当前的模型、Policy 预设、Assigned Capabilities 和 Loaded Capabilities，再应用显式的模型与推理强度覆盖。Child 必须生成自己的 Catalog 和后续 Attempt Schema Manifest，不共享 Parent 的可变加载记录。

`initial_prompt` 直接进入 Child 初始 Context。`initial_message` 进入 Child PendingMessage。Child 创建事务必须同时创建一个 `READY` Run，并设置 `initial_step_pending=true`。因此，复制 Context 或只有 `initial_prompt` 的 Child 也能开始首个 Step。缺失的可选字段不得生成空 Message。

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
2. 按 8.3 节生成 Context Projection。
3. 从末尾选择不拆分 Tool turn 的 Preserved Segment。
4. Preserved Segment 之前存在前缀时，执行一次 Compaction。
5. 使用可选 Compaction 和 Preserved Segment 创建 Child 的初始 Context。
6. 再创建 Subagent、Session 和初始 Run。

连续创建多个 `fork_context=compact` Child 时，如果 Parent 的有效 Context、Override、投影输入摘要、Provider tokenizer、Context Projection、Preserved Segment、Compaction 配置和模型均未变化，系统必须复用同一次 Compaction 输出。该复用可以使用进程内缓存。缓存丢失后允许重新压缩。存在摘要时，每个 Child 保存自己的 Compaction 副本。每个 Child 都保存自己的 Message 副本。

`fork_context=compact` 不要求把这次临时压缩写入 Parent Context。

### 7.4 消息 Tool

`subagent_message` 向同一 Task 中指定 Subagent 的 PendingMessage 队列发送消息。

`subagent_broadcast` 的目标规则：

- Root Agent 调用时，目标是其全部直接 Child。
- Subagent 调用时，目标是 Parent 和 Parent 的全部直接 Child，但排除调用者。
- Broadcast 不递归发送到更深后代。

跨 Agent 发送消息时，每个目标必须取得独立 Message 正文。系统不得让多个 Agent 的 ContextItem 或 PendingMessage 引用同一个 Message。Broadcast 必须在一个事务中创建全部目标 Message 和 PendingMessage。

所有 PendingMessage 生产路径必须复用同一入队规则。目标 Agent 没有非终态 Run 时，Store 必须同时创建 `READY` Run。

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

### 8.2 有效 Context

Context Builder 从最新 ContextItem 向上扫描：

1. 在全部 ContextItem 中找到最近的 Compaction ContextItem。
2. 如果没有 Compaction，则把 Session 第一项作为范围起点。
3. 收集起点到最新项之间的可见 ContextItem。
4. Compaction ContextItem 必须可见，并作为范围内第一项进入模型输入。
5. 反转扫描结果，得到本次有效 Context。
6. 应用与来源摘要匹配的 ContextOverride，再进入 Context Projection。

新 PendingMessage 只在下一次 `BeginStep` 中进入 Context。它不得改变已经发送给模型的输入。

### 8.3 分级 Context Projection

Context Builder 必须先生成 Context Budget Plan，再按以下顺序生成本次模型输入：

1. Tool Result Budget 先替换超过模型输入预算的 Result 正文。
2. `snip` 再裁剪单个过长文本 part 中的低价值范围。
3. `microcompact` 再按 Call 关系压缩较旧的完整 Tool turn。
4. Context Collapse 再折叠符合条件的较旧完整片段。
5. Context Builder 加入稳定 System Prompt、动态系统内容、Capability Catalog、Attempt Schema Manifest 中的 Definition 和模型配置。
6. Provider Adapter 映射最终输入格式。
7. Tokenizer 可用时，Context Builder 计算最终输入 token，并执行硬上限校验。Tokenizer 不可用时，Builder 返回未验证预算诊断。

Context Budget Plan 必须至少描述上下文窗口、期望输出预留、安全余量、稳定 Prompt、动态 Prompt、Catalog、Schema Manifest、有效 Context 和四个投影层。Tokenizer 可用时，Plan 使用 token 数并给出 `proceed|project|compact|reject` 诊断。`compact` 表示四层投影后仍需完整 Compaction，`reject` 表示固定 Prompt、Schema 或预留本身不能容纳。Tokenizer 不可用时，token 计数为 `null`，Plan 标记 `budget_verified=false`，并跳过依赖 token 阈值的本地投影决定。系统可以发送未被确认超限的请求，并依赖 Provider usage 与 Reactive Compaction。它不得用字符数伪装精确 token 数。

前四步生成 Context Projection。后三步组装最终模型输入。四个轻量层只修改本次 Context Projection。它们不得修改或新建 Message、Result、Artifact、ContextItem 或 Call。每个替换片段必须保留来源对象 ID、替换原因、省略范围和可用的 Artifact 引用。

四个轻量层必须是本地确定性转换。它们不得调用模型、网络、Worker、Plugin Hook 或其他外部服务。Tokenizer 可用时，相同的阶段输入、Tokenizer 和配置必须产生相同投影。Tokenizer 不可用时，显式结构规则仍可运行，依赖 token 阈值的规则必须跳过并返回诊断。Context Collapse 不得折叠 `user`、`system`、Compaction、Tool turn、Result 或 Artifact。

Tool Result Budget 和 `snip` 不得改变已持久化 Result。`microcompact` 和 Context Collapse 不得拆开 TurnGroup，不得删除 `outcome_unknown`、错误状态或 Artifact 引用。某一层失败时，Context Builder 必须使用该层之前的投影，并记录诊断。失败层不得静默丢弃内容。

系统可以持久化 Projection Decision，以稳定后续 Prompt 和提高缓存命中。跨多个 ContextItem 的 `microcompact` 或 Context Collapse Decision 必须把全部依赖项按稳定顺序计算为聚合来源摘要和聚合 ContextOverride 摘要，不能只校验锚点。Decision 只有在来源摘要、ContextOverride 摘要、Provider tokenizer、阶段版本和相关配置摘要全部相同时才能复用。任何不匹配都必须重新计算。用户可以重置 Decision。Decision 不是 Compaction boundary、commit、snapshot 或业务事实，不得锁定 Context。

Projection Decision 必须在业务 `PREPARED` ModelAttempt 提交后通过独立 best-effort 缓存事务写入。candidate 无效、约束冲突、Store busy、禁用缓存或写入失败时，系统丢弃该批缓存并记录诊断；不得回滚 Attempt、终结 Step/Run、改变模型输入或阻止 Provider 派发。

用户必须可以请求只读 Context Build Preview。Preview 使用与真实 preparation 相同的 Context 扫描、Override、预算、四层 Projection、Catalog、Schema Manifest 和 Prompt 分段代码，返回 provider-neutral 段正文、来源映射、Decision、token 数、摘要和诊断。它不得消费 PendingMessage、创建 Step/ModelAttempt、调用 Provider、执行 Capability 或写 Provider Cache。响应必须带 Context revision、高水位、配置和 Registry 摘要；任一值变化后，Preview 只表示旧快照，不能作为后续派发授权。

### 8.4 完整 Compaction

完整 Compaction 只总结当前有效 Context 中 Preserved Segment 之前的前缀。Compactor 使用应用 ContextOverride 和前四层处理后的投影前缀，不总结 System Prompt、Capability Catalog、Capability Definition 或模型配置。Preserved Segment 从末尾选择。Tokenizer 可用时使用 `preservedSegmentTokens` 软预算。Tokenizer 不可用时使用 UTF-8 `preservedSegmentBytes` 软预算。字节预算是确定性边界，不代表 token 估算。选择边界不得拆开 TurnGroup。单个完整 TurnGroup 可以超过该软预算。

Preserved Segment 已覆盖全部有效 Context 时，系统不得创建空 Compaction。手动和 Automatic Compaction 是无变化成功。Compact Fork 只复制 Preserved Segment。Reactive Compaction 不可用，并保留原 Provider 大小错误。最终输入已知超过模型限制时，Context Build 返回 `MODEL_CONTEXT_LIMIT`。

Compaction 摘要必须保留当前目标、用户约束、已完成工作、未完成工作、关键对象 ID、路径、错误、Call outcome、`outcome_unknown` 和下一步。摘要不得把未确认结果写成成功，也不得编造来源中不存在的事实。

只有完整 Compactor 可以为压缩调用模型。Compactor 使用 `compactor` Model Role，并通过普通 Model Gateway 创建 `kind=compaction` ModelAttempt。每次 Provider 请求创建独立 Attempt。operation 必须持久化 `manual|automatic|reactive|fork` purpose。Automatic 和 Reactive operation 还必须绑定 Run，Reactive operation 还绑定原 Step。Compactor 不得向模型暴露 Capability Definition 或 Tool。模型输出中的 Tool 外形内容不得创建 Call。Compactor 只接受非空纯文本摘要，并把 `summaryMaxTokens` 作为 Provider 输出上限。Provider 返回可靠 usage 且超过上限时，Compactor 必须拒绝结果。空摘要、确认超限的摘要或模型失败必须返回 `COMPACTION_FAILED`，不得截断后提交。

Automatic Compaction 在 `BeginStep` 前失败时，Store 必须把当前 `READY` Run 转为 `FAILED`，设置 `error_code=COMPACTION_FAILED`，并保留尚未消费的 PendingMessage、Run 目标 Message 和两个 Step pending 标记。用户修改 `compactor` Model Role 或 Provider 配置后，必须通过显式 Retry 入口创建新 Run。新 Run 引用失败 Run，并复制其 Run 目标 Message 和两个标记，但不新增、复制或消费 Message。系统不得自动重复 Compaction。手动 Compaction 失败只终结该请求，不改变 Run。Reactive Compaction 失败按当前 Step 的模型流失败处理。

Store 在一个事务中追加 `kind=compaction` ContextItem，再把 Preserved Segment 复制到该 boundary 之后。Message 和 Compaction 正文必须复制。Result 和 Artifact 可以继续引用原记录或文件。适用于复制 Group 的 ContextOverride 必须取得新 ID 并复制正文；Group 和 ContextItem selector 映射为新 ID，Message `part_id` 与所复制 Tool turn 的 `call_id` selector 保持稳定。旧 ContextItem 不删除。

系统不建立独立 Compaction 聚合、当前 Compaction 指针或锁表。四个轻量层也不持久化自己的 boundary、commit 或 snapshot。

v1 不建立隐藏的 Session Memory 事实层。插件或用户配置的 Compactor 可以生成 Memory，但必须把它作为可见、可编辑或可 Override 的普通 Message、Artifact 或 Capability 输入，并在 Prompt Prefix Manifest 中标出来源。Context Builder 不得从未出现在 Snapshot 或配置中的隐式 Memory Store 注入内容。

最近一个 Compaction 之前的 ContextItem 在当前 Session 中不可编辑或重排。Store 可以通过从末尾查找最近 Compaction 的 ordinal 来判定锁定范围。

手动 `compact_before(pivot)` 只接受当前有效 Context 中完整 TurnGroup 的起点。它总结起点到 `pivot` 之前的前缀，并把 `pivot` 到最新项作为 Preserved Segment。`pivot` 位于锁定范围、开放 Tool turn、第一项之前或最新项之后时必须拒绝。v1 不提供会从历史中段创建多个有效起点的 `compact_from`；最近 Compaction 仍是唯一有效 Context 起点。

### 8.5 Automatic Compaction

Provider 必须在可用时返回该 Session 最近一个已完成 Step 的最终成功 ModelAttempt 的 `input_tokens`、`output_tokens` 和 `context_window_tokens`。以下条件全部满足时，Agent Runtime 才可以启动 Automatic Compaction：

- 三个 token 值都存在且可靠。
- 上一 Step 已完成。
- 上一 Step 的全部 Call 已按顺序 Yield。
- Run 为 `READY`。
- `(input_tokens + output_tokens) / context_window_tokens >= 0.90`。

Agent Runtime 必须在下一次 `BeginStep` 前取得该 Agent 的 Context preparation lock。Tokenizer 可用时，它先生成四层 Context Projection，再重新计算预计输入。如果投影后的输入低于上下文窗口 90%，Runtime 跳过完整 Compaction。如果投影后仍达到 90%，Runtime 执行完整 Compaction。Tokenizer 不可用时，Runtime 使用上一成功 ModelAttempt 的可靠 Provider usage 直接执行完整 Compaction，不执行投影后跳过判断。

Provider usage 或上下文窗口缺失时，系统不得根据字符数猜测并自动执行完整 Compaction。用户仍可以手动执行 Compaction。Context Build 确认输入已经超限时，系统必须返回明确错误，不得发送已知过长的请求。

### 8.6 Reactive Compaction

Provider 以 Prompt 大小错误拒绝请求时，系统只有在以下条件全部满足时才可以执行 Reactive Compaction：

- Provider 尚未返回任何 text、thinking、Tool part 或其他内容事件。
- 当前 Step 尚未创建 Call。
- 当前 Step 尚未尝试 Reactive Compaction。
- 请求没有收到用户取消。

Context Engine 必须重新生成四层 Context Projection，再执行一次完整 Compaction。Compaction 提交后，Runtime 为同一 Step 创建新的 ModelAttempt，并使用新 Context 重试模型请求。每个 Step 最多执行一次 Reactive Compaction。第二次大小错误、Compaction 失败或 Provider 已返回内容时，系统必须按模型流失败终结 Step。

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

Context Builder 必须以稳定顺序构造逻辑 Prompt 段：

1. Harness 和 Provider 的稳定核心指令。
2. 稳定的用户、项目和 Agent 指令。
3. Capability Catalog。
4. Attempt Schema Manifest 对应的完整 Skill、Tool、MCP、Function、LSP 和 Command 定义。
5. 必需的动态运行环境内容。
6. Compaction 与投影后的有效 Context。
7. 本轮 PendingMessage 和其他必须位于末尾的动态输入。

每一段内部必须使用稳定序列化和稳定排序。动态运行环境只包含模型本轮确实需要的数据；时间戳、随机 ID、usage 和其他每次变化的诊断不得插入可缓存稳定段。Provider 格式要求把 Tool Schema 与 Message 分开时，Provider Adapter 可以映射容器，但不得改变逻辑内容或顺序语义。

每个 ModelAttempt 保存 metadata-only Prompt Prefix Manifest。每项至少记录段类型、来源版本、字节数、token 数、digest 和缓存资格，不保存完整 Prompt。Provider Cache Adapter 只能在 Context Build 和硬上限校验完成后添加缓存提示。缓存命中、未命中、过期或 Provider 不支持缓存都不得改变正文、Context revision、Schema Manifest、Policy、Call、Result、Recovery 或输出顺序。

Context 编辑只使从首个变化段开始的后缀失效；未变化的稳定前缀仍可命中 Provider Cache。Provider Cache 不是事实层。禁用缓存后，相同 ModelAttempt 输入必须保持相同业务行为。

## 9. 模型流与有序并行 Call

### 9.1 ModelAttempt 与 Tool block 实时解析

`BeginStep` 提交后，Runtime 必须构造 Context Budget Plan、Context Projection、Attempt Schema Manifest 和 Prompt Prefix Manifest，再在一个短事务中创建 `PREPARED` ModelAttempt。Attempt 必须绑定 `step_id`、`attempt_ordinal`、`context_revision`、模型、Provider、推理参数、预算摘要、Schema Manifest 摘要和 Prefix Manifest。派发 Provider 请求前，以 CAS 把 Attempt 推进为 `STREAMING`。

`BeginStep` 已提交但 Prompt 构造或 `PrepareModelAttempt` 失败时，Store 必须以 CAS 在一个事务中把仍为 `MODEL_STREAMING` 且没有活动 Attempt 或 Call 的 Step 与所属 Run 设为 `FAILED`。已消费并追加到 Context 的 PendingMessage 和已提交 Compaction 保持不变；系统不得创建空 ModelAttempt 或 Side-Effect Ledger。该规则也适用于 retry、fallback 或 Reactive Compaction 后无法创建下一 Attempt 的情况。

Provider retry、fallback 或 Reactive Compaction retry 必须创建更高 `attempt_ordinal` 的新 ModelAttempt。只有 Provider 尚未返回任何 text、thinking、Tool part 或其他模型内容，并且当前 Attempt 没有 Call 时，Runtime 才可以依据显式配置进行 retry 或 fallback。收到任何模型内容后，系统不得透明重试或切换 Provider。

该 retry/fallback 限制也适用于 Compaction 和 Auto Review。Store 只有在上一 operation Attempt 已按可重试错误进入 `FAILED`、`content_started_at IS NULL` 且 operation 没有活动或成功 Attempt 时，才能创建下一 Attempt。成功的 `COMPLETED` operation Attempt 不能再创建 retry 或 fallback。

`provider_retry` 必须复用上一 Attempt 的进程内逻辑 Prompt、Context revision、高水位和 Schema Manifest，只允许改变传输级参数或缓存提示。`fallback` 必须使用同一进程内固定的来源视图、Context revision、高水位和 Capability 集合；切换模型后可以重新执行 tokenizer、预算、Projection 和 Provider 映射，并把差异写入新 Attempt。两者都不得重新读取并吸收其间发生的 Context 编辑、PendingMessage 或 Capability 加载。Reactive Compaction retry 使用 Compaction 提交后的新 revision。完整 Prompt 不持久化，因此进程内物化输入已经丢失时不得自动恢复 retry。

所有流事件必须绑定 `attempt_id`。只有当前 Step 的活动 Attempt 可以推进模型流、创建 Call 或写入模型输出。旧 Attempt 的迟到事件、重复结束事件和终态后的事件只能记入诊断，不得改变业务状态。

Model Gateway 只能从 Provider 的结构化 Tool、Function 或等价内容块创建 Call。普通文本、Markdown 代码块或看似 JSON 的文本不得触发执行。

Provider Adapter 必须按 LLM 返回的 Tool choice 逻辑顺序分配 `tool_ordinal`。同一 Tool block 的 start、delta 和 end 使用同一个 ordinal。Provider 并行交错输出多个 Tool block 时，Adapter 可以缓冲较晚完成的 block，但必须按 `tool_ordinal` 顺序向 Call Coordinator 提交完整 block。`call_ordinal` 等于该稳定 `tool_ordinal`，不得按 `tool_end` 到达时间重新编号。外部 Provider Call ID 必须非空、UTF-8 不超过 4096 byte，且不含 ASCII control。Adapter 必须在创建统一流事件前验证；无效值使当前流进入 `MODEL_TOOL_BLOCK_INVALID` 最终失败路径，不得写入 Tool ordinal 账本、Call、Message 或 SSE。

正常 Call 可以创建的条件：

- Provider 已明确结束该 Tool block。
- 该 Tool block 之前的 ordinal 已经提交或被确认为不完整。
- Capability selector 完整。
- 参数 JSON 完整且可以解析。
- selector 对应的 Definition 和版本存在于该 Attempt 的 Schema Manifest。
- `attempt_id + call_ordinal` 尚未使用。

条件满足后，系统立即创建并判定 Call，不等待后续 Tool block 或整个模型响应结束。Call 创建后立即进入分区。所属分区已经到达队首且 Policy 或 Auto Review 已允许时，Scheduler 可以立即派发该 Call。

如果 Tool block 已结束但 selector、参数或 Schema 无效，或者 Capability 尚未加载进该 Attempt，系统仍按该 block 的 `call_ordinal` 创建 validation error Call。该 Call 不经过 Policy，也不等待用户。它以 `QUEUED` 状态单独形成串行屏障，并在轮到该屏障时生成错误 Result。这样可以保持后续 Result 的原始顺序。

`stream_end` 和 `stream_error` 是 Attempt 级流顺序屏障。Runtime 必须按 ordinal 先持久化全部完整 block，并为已确认不完整的 block 持久化 `incomplete` ordinal 记录。未完成 block 不创建 Call。记录较早缺口后，Runtime 可以立即提交后续完整 block。全部已知 ordinal 进入顺序账本后，Runtime 才关闭或终止模型流。最终 Assistant Message 只能包含已经形成 Call 的 `tool_use` part，不能为 `disposition=incomplete` 生成伪 `tool_use` part。该屏障不等待 Call 执行完成。

满足 8.6 节条件的 Prompt 大小错误先进入 Reactive Compaction。Runtime 只有在该恢复不适用或失败时才终止模型流。

### 9.2 并发安全分析

每个完整 LLM-owned Call 在创建时取得分区。该步骤不受 Call 是否进入 `WAITING_REVIEW` 或 `WAITING_USER` 影响。等待模型复核或用户决定的 Call 会占用原始顺序位置，并阻止所属分区完成。Direct Call 不取得分区，但必须生成同样的 Concurrency Analysis 和 Claim。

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

Policy、Auto Review 和并发安全判定是独立步骤。`auto_approve` 不表示可以并发。`read_only` 也不能替代实际资源冲突检查。

分区分析只决定同一 Step 的生成顺序。Call 真正开始前，实例级 Claim Coordinator 必须在一个进程内临界区中检查 Resource Claim、实例并发槽、Adapter 并发槽和可选的每 Step 并发槽。检查通过后，它保留一个 `ActiveExecutionLease`，再执行 `StartCallExecution` CAS。CAS 失败时，它立即释放 Lease。该检查覆盖其他 Agent、其他 Step 和 Direct Call。存在冲突或没有可用槽时，Call 保持 `QUEUED`。

强制终结的 Call 在底层 Adapter 或 Worker 实际结束前仍保留 `ActiveExecutionLease`。Lease 不持久化。Lease 释放时，Coordinator 必须同时唤醒 Partition Scheduler 和 Direct Call Coordinator。Recovery 必须在启动 Coordinator 前终结旧 `EXECUTING` Call。

### 9.3 有序执行分区

Scheduler 按 `call_ordinal` 在线构建分区：

1. 第一个并发安全 Call 创建并行分区。
2. 后续 Call 与当前开放并行分区兼容时，加入该分区。
3. 不安全、冲突或无法分类的 Call 关闭当前分区，并单独创建串行屏障。
4. 串行屏障之后的下一个安全 Call 创建新的并行分区。
5. 模型流结束时关闭最后一个开放分区。

Call Coordinator 每提交一个连续 ordinal 就更新开放分区。它不得等待尚未返回的后续 Tool block。较晚 Tool block 不影响已经持久化 Call 的分区和执行资格。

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
WAITING_REVIEW -> QUEUED -> EXECUTING -> COMPLETED -> YIELDED
               \-> WAITING_USER -> QUEUED
WAITING_USER -> QUEUED -> EXECUTING -> COMPLETED -> YIELDED
```

- `WAITING_REVIEW`：Call 与 Auto Review ModelAttempt 已持久化，正在等待 `auto-review` 结果。
- `WAITING_USER`：Policy 或 Auto Review 要求用户决定。
- `QUEUED`：Call 已持久化、已分区，但尚未取得执行资格。
- `EXECUTING`：所属分区已到队首，Call 已取得并发槽并开始执行。
- `COMPLETED`：执行成功、失败、超时、取消或中断已经形成规范化 Result。
- `YIELDED`：Result 已按 `call_ordinal` 加入 Context，并可发送给模型。

Direct Call 不属于 Step。它在 `COMPLETED` 停止，不进入 `YIELDED`。

Result 可以按任意顺序完成，但不能按完成顺序回传。模型流结束且该 Step 的全部 Call 都达到 `COMPLETED` 后，Store 必须在一个事务中先追加 Assistant Message ContextItem，再按 `call_ordinal` 追加 Result ContextItem，完成整个 TurnGroup，把对应 Call 推进为 `YIELDED`，并把 Run 设为带 Tool continuation 标记的 `READY`。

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

如果 Provider 返回 `stream_error` 且 Retry 不再允许，Runtime 必须先终结当前 ModelAttempt 并关闭开放分区。已完成 Result 保持不变。`WAITING_REVIEW`、`WAITING_USER` 和 `QUEUED` Call 形成取消 Result。`EXECUTING` Call 形成 interrupted Result，并在提交后收到取消信号。Claim Coordinator 在底层执行实际结束后释放这些 Call 的 `ActiveExecutionLease`，再唤醒调度器。副作用不明时，Call 设置 `outcome_unknown=true`。

失败 Attempt 已创建任何 Call 时，Runtime 必须等待这些 Call 全部进入 `COMPLETED`，再在一个事务中按 `call_ordinal` 追加 Failed Attempt Side-Effect Ledger。Ledger 是不可直接改写的 Runtime Message，并以 `side_effect_ledger` TurnGroup 中的可见单项 ContextItem 进入 Context；它至少记录 `attempt_id`、Call selector、outcome、`outcome_unknown`、错误以及 Result 和 Artifact ID 引用。它以结构化 Message 呈现这些引用，不创建缺少 `tool_use` 对应关系的孤立 Result ContextItem。Ledger 不改写 Result，也不把失败 Attempt 的 Call 标为 `YIELDED`；用户只能通过 ContextOverride 调整后续模型可见内容。同一 `attempt_id` 的 Message、TurnGroup 和 ContextItem 必须一起幂等创建。Ledger 提交后，Runtime 才把 Step 和 Run 设为 `FAILED`。这样，下一次 Context Build 必须能看到已经发生或结果不明的副作用。

失败 Attempt 没有创建 Call 时，不生成空 Ledger。Attempt 已经输出部分 text 或 thinking 时，系统必须保存带 `incomplete=true` 的不可直接改写 Assistant Message；没有 Call 时，该 Message 通过单项完整 TurnGroup 进入 Context。有 Call 时，Ledger 引用该 Message。用户可以通过 ContextOverride 调整其后续模型视图。进程退出或连接丢失导致 Recovery 时，只有 `PREPARED` 或 `STREAMING` ModelAttempt 进入 `INTERRUPTED`；已经 `COMPLETED` 的 ModelAttempt 保持终态，即使所属 Step 和 Run 因未完成 Call 而进入 `INTERRUPTED`。系统不得自动重试 Call。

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

### 10.3 状态归档、Runtime Snapshot 与历史

每个客户端可见的业务提交必须在同一事务中递增实例级 `state_revision`。Snapshot 读取、SSE `entity.changed`、`attention.required` 和心跳必须携带该值。Config、pair 文件、Plugin Runtime 或相关诊断的客户端可见变化必须递增进程级 `metadata_revision`。Projection Decision、Provider Cache 诊断和日志写入不递增这两个 revision。

默认 Runtime Snapshot 只包含：

- 未归档 Task 和 Agent 摘要。
- 每个 AgentSession 的 revision、高水位和 PendingMessage。
- 非终态 Run 及其 Step pending 标记、当前 Step、关联 ModelAttempt、Partition 和 Call。
- 当前 attention、Capability Assignment/Loaded 摘要和运行所需引用。

Runtime Snapshot 不枚举全部终态 Run、Step、ModelAttempt、Call、Message、Result、Artifact 或完整 Context 历史。客户端必须通过带 opaque cursor 的历史 Route 分页读取这些对象。分页使用稳定键顺序。读取可变集合时，cursor 必须绑定该集合自己的 revision。该集合任一返回 item 的 wire 表示、成员、排序或过滤结果变化都必须使 cursor 失效。无关业务事务不得使 cursor 失效。revision 变化时，Server 返回 `PAGE_REVISION_CONFLICT`，客户端从第一页重新读取。

Task 只有在全部 Run、Step、ModelAttempt 和 Call 终态后才能归档。归档后的 Task 不接受新 Message、Run、Call、Context 修改或 Capability 刷新。用户可以恢复尚未清理的 Task。

受控清理只处理已归档 Task。请求必须携带 Task `expected_revision`。Store 必须拒绝存在非终态对象、跨 Task Result/Artifact 引用或未完成 Artifact 写入的清理。数据库删除在一个事务中完成。Artifact 文件在提交后由清理任务删除。失败的文件删除必须可重试。默认保留策略为 `manual`。用户可以显式配置按归档天数清理。

v1 不清理不属于 Task 的 Direct Call、Result 或 Artifact。它们保持可用于 Idempotency-Key 重放和审计。该策略会使数据库与 Artifact 存储持续增长。未来增加清理前，必须先定义不会允许重复外部副作用的幂等 tombstone 保留合同。

### 10.4 RuntimeEvent 与日志

RuntimeEvent 和结构化日志采用暂定设计，详见 Level 3 的 07 分册。

当前 RuntimeEvent 只包含：

- `stream.delta`
- `entity.changed`
- `attention.required`
- `runtime.notice`

RuntimeEvent 不持久化，也不补发。每个客户端可见 SQLite 事务必须按提交顺序发布一个列出全部变更引用的 `entity.changed` publication。客户端必须先建立 SSE 订阅并缓冲事件。Server 在订阅 admission 临界区生成 `subscription_id`，并把 `runtime.notice/subscription.ready` 作为该连接的 sequence 1。该事件包含 `instance_epoch`、`subscription_id`、`state_revision`、`metadata_revision`、已应用配置摘要、已验证 pair 授权摘要和 Runtime 合同摘要。客户端收到该事件后读取 Runtime Snapshot，再按对象 revision 幂等处理缓冲事件。

SSE wire `sequence` 必须按订阅连接独立单调递增。`subscription.ready` 是该连接的 sequence 1。单播控制事件不得消耗其他连接的 sequence。每个事件必须携带 `subscription_id`。SSE 必须定期发送携带当前 `state_revision`、进程级 `metadata_revision` 和三个摘要的心跳。客户端可以按连续 `entity.changed` 读取引用对象并推进本地 `state_revision`。连接内 sequence gap、业务 revision gap、心跳发现未覆盖的业务 revision、`metadata_revision` 前进、摘要变化或 epoch 不一致时，客户端必须丢弃未确认增量并重新执行握手。无效配置候选文件、未验证 pair 记录或其他可见 metadata 变化必须递增 `metadata_revision`，即使三个摘要不变。

结构化日志应记录组件、事件、Task/Agent/Run/Step/ModelAttempt/Call ID、状态、耗时、配置摘要、预算与 Prompt 段摘要、缓存状态、错误码和输出大小。正文默认不得进入日志。日志失败不得回滚业务事务。

以下事项仍待定：

- RuntimeEvent 是否继续拆分。
- 日志接收器、轮转和保留期。
- 指标与 Trace 的首发范围。
- 是否允许显式诊断模式记录正文。

### 10.5 Cancel、关闭与 Recovery

普通 Call 或 Run 取消必须先提交终态，再发送 AbortSignal 或终止 Worker。终态后到达的输出不得修改 Call 或进入 Context。被取消的 ModelAttempt 已创建 Call 时，系统必须在终结 Call 后追加 Failed Attempt Side-Effect Ledger。

Server 关闭采用 Level 3 定义的顺序。Server 先停止新请求和新派发，再取消模型流和 Worker。shutdown 开始后不得启动 retry、fallback、Reactive Compaction、Auto Review retry 或新 Step。Server 等待宽限期后提交可以确认的终态。无法确认的对象保留为非终态，并在下次启动时由 Recovery 处理。关闭流程不得伪造已经确认的执行结果。

Server 启动时必须执行以下恢复：

- 把 `MODEL_STREAMING` Step 设为 `INTERRUPTED`。
- 把 `PREPARED` 或 `STREAMING` ModelAttempt 设为 `INTERRUPTED`。
- 所有 `EXECUTING` Call 形成 `COMPLETED + outcome=interrupted`，不受其 Step 当前状态影响。
- 属于中断 Step 且尚未执行的 `WAITING_REVIEW`、`WAITING_USER` 或 `QUEUED` Call 形成 `COMPLETED + outcome=cancelled`。
- 包含中断 Step 的非终态 Run 设为 `INTERRUPTED`。

已派发但无法确认副作用结果的 Call 必须设置 `outcome_unknown=true`。中断 Attempt 已创建 Call 时，Recovery 必须在终结这些 Call 后追加 Failed Attempt Side-Effect Ledger。系统不得自动重试。普通失败或 Recovery 中断后，只有新的用户 Message 才能驱动新 Run；该 Message 可以已经在旧 Run 终结前入队并仍处于 Pending 状态。没有 PendingMessage 时，用户必须在终结后提交新 Message。Automatic Compaction 的 `COMPACTION_FAILED` 只能使用显式 retry Route 创建新 Run。Direct Call 重试必须使用新的请求键。旧对象保持终态。

Recovery 不持久化 Resource Claim，也不隔离 `outcome_unknown` Call 的旧资源。用户在 Recovery 后发起新 Call 时，接受旧外部副作用仍可能继续的风险。

## 11. 必须始终成立的规则

| ID | 规则 |
|---|---|
| I1 | 核心 Access 只根据 pair 文件中的客户端标识或浏览器指纹放行。该机制必须描述为设备白名单 |
| I2 | Task 可以有多个 Root Agent。所有 Agent 使用同一实现。Parent 关系必须同 Task 且无环 |
| I3 | `is_subagent` 从 `parent_agent_id` 生成。`subagent_list` 只能查询生成 |
| I4 | 跨 Agent Message 必须复制。Result 和 Artifact 可以引用 |
| I5 | Context Builder 从最新项扫描到最近 Compaction 或第一项。ContextOverride 先于四层 Projection 应用；编辑和投影不得改写事实或拆开 TurnGroup。完整 Compaction 保留完整近期轮次，且最近 Compaction 之前的范围不可编辑 |
| I6 | 创建 `kind=agent` ModelAttempt 时，`AttemptSchemaManifest ⊆ LoadedCapabilities ⊆ AssignedCapabilities` 必须相对于同一集合快照成立。历史 Manifest 独立于当前集合；Assignment 只在 Agent 空闲时由用户刷新，加载只影响下一次 eligible `initial|reactive_compaction` Attempt，不能越过 Assignment 或 Policy；`provider_retry|fallback` 使用固定 Manifest |
| I7 | 每次 Provider 请求使用独立 ModelAttempt。Call 只在 `kind=agent` Attempt 的完整结构化 Tool block 结束后创建。Provider Adapter 必须按 Tool choice 逻辑顺序提供稳定 ordinal。普通模型文本不得执行。解析失败也必须占用原始顺序位置 |
| I8 | Call 判定使用 Policy Engine 实际读取的 Policy。`auto_approve` 必须先持久化 Call 和 Auto Review Attempt；只有明确批准才能进入 `QUEUED`。完成判定后不因热加载重新检查 |
| I9 | Call 必须先持久化再派发。连续 ordinal 立即进入在线分区，不能等待后续 block。分区严格按生成顺序执行。分类失败或冲突不明时必须降级为串行屏障。Execution admission 必须原子保留 Claim 和并发槽 |
| I10 | 每个 Call 只保存一个规范化 Result。Attempt 或所属 Step 非正常终结时，已创建 Call 必须形成可见副作用账本。每个 AgentSession 最多一个非终态 Run |
| I11 | RuntimeEvent、日志、Projection Decision 和 Provider Cache 不代表业务事实。SQLite 已提交状态是事实来源。业务提交递增 `state_revision`，可见运行 metadata 变化递增 `metadata_revision`。SSE 采用每订阅 sequence，并执行先订阅、缓冲、再读 Runtime Snapshot 的握手。禁用缓存不得改变业务行为 |
| I12 | 执行中对象在启动时转为 `INTERRUPTED`，不得自动重试。迟到 Attempt 事件不得改变终态 |

## 12. 验收条件

| ID | 验收范围 |
|---|---|
| A1 Access | 覆盖 loopback/LAN、HTTP/HTTPS、原生标识、浏览器指纹、未知客户端写入、手动验证和 pair 文件热加载 |
| A2 Runtime | Node.js 为默认入口。Node.js 与 Bun 对共享合同、数据库和插件协议产生相同行为 |
| A3 Plugin | 插件可以扩展 Harness 和自动分配 Capability。既有 Agent 在空闲期手动刷新前保持 Assigned 集合；加载不得越界或改变运行中的 Attempt |
| A4 Policy | 覆盖互斥配置界面、可编辑预设、五个 policy、四个实际范围、未知范围转 `full`、Policy 读取竞态、Run 目标 Message、Tool continuation 的 Auto Review、approve/escalate/无效输出/失败、热加载和已判定 Call 不重检 |
| A5 Agent | 覆盖一个 Task 多 Root、Parent/Child 查询、无环约束、三个 Subagent Tool、消息复制、Task 归档、恢复和受控清理 |
| A6 Fork | 覆盖 `full`、`compact`、`none`、compact 的分级投影与 Preserved Segment、连续 compact 复用、普通 Fork、Override 映射和跨 Agent Message 映射 |
| A7 Context | 覆盖追加、编辑、Override、TurnGroup 原子重排、`compact_before`、最近 Compaction 锁定、向上扫描、Tokenizer 不可用、四层 Context Projection、Decision 失效与重置、90% Automatic Compaction、Automatic 失败终结与显式重试、usage 缺失、Preserved Segment、Reactive Compaction、PendingMessage 下一 Step 消费和 Tool continuation 标记 |
| A8 Streaming | 覆盖 preparation 失败原子终结、Attempt fencing、Agent 与 operation retry/fallback 边界、Schema Manifest、交错 Tool block 的稳定 ordinal、validation error 屏障、连续完整块立即持久化与执行、不完整 ordinal 账本、流结束顺序屏障、资源冲突分析、在线分区、实例级 Claim admission、分区顺序、并发上限、乱序完成、有序 Yield、Tool continuation、失败副作用账本、分类失败降级和单 Call 失败隔离 |
| A9 Result | 覆盖单一规范化 Result、截断、Artifact、跨 Agent Result 引用和终态后输出丢弃 |
| A10 Recovery | 覆盖 ModelAttempt、Worker 和 Server 中断、迟到事件、失败副作用账本、`outcome_unknown`、无自动重试和新对象重试 |
| A11 Events | 覆盖 `state_revision`、`metadata_revision`、每订阅 sequence、双订阅单播隔离、先订阅后 Snapshot、缓冲事件、`subscription.ready`、心跳发现遗漏、epoch 变化、RuntimeEvent 可丢失、集合级历史分页和暂定事件合同 |
| A12 Config | 覆盖原子热加载、非法配置保留最后有效值、`provider/model` 消歧、AI SDK Provider 配置、Model Role、Secret 引用、Tokenizer 占位、重启字段和 UI/Agent 并发修改提示 |
