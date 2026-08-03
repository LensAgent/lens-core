# Lens Harness 二级架构

状态：实现必须遵守本文。

Lens 是在单台设备上为一个用户运行的可编辑 Agent 执行系统（Agent Harness）。本文规定模块分工、状态模型、调用控制、持久化和验收标准。

## 阅读指南

本文规定系统行为、安全要求和一致性要求。三级架构必须遵守这些要求。三级文档只补充 TypeScript、协议、表结构和事务实现。

建议按以下顺序阅读：

1. 先读 §1-§3，确认系统适用范围、写入规则、不支持的能力和模块责任。
2. 再读 §4-§5，确认配置快照、Access、Policy、Review 和可信来源。
3. 再读 §6-§7，沿 Agent、Context、Call 和 Result 的主路径阅读。
4. 最后读 §8，核对记录、事务、恢复和竞争条件。
5. 用 §10 的 I1-I11 检查必须始终成立的规则，再用 §11 的 A1-A13 检查验收范围。

| 术语 | 本文含义 |
|---|---|
| Agent | 系统管理的执行主体 |
| Run | Agent 的一次连续任务 |
| Step | Run 中的一次模型请求及其输出 |
| Call | 用户或 Agent 对 Capability 的一次执行请求 |
| Result | Call 的输出记录 |
| Context | 模型生成下一次输出时使用的信息集合 |
| SQLite 已提交状态 | SQLite WAL 持久保存的业务状态、关系、快照和 `SecurityAuditEvent` |
| 配置快照 | Step 或 Call 创建时冻结的一组版本及其执行限制 |
| 可信来源 | Access Server 和 Agent Runtime 设置的 `source=user` 或 `source=llm`。其他来源不得设置这些值 |
| PreparedResult | 系统解析、过滤、压缩外部 Result 并标记信任后生成的不可变结果 |
| late Result | Call 终结后到达的结果。系统只记录其审计信息，不恢复状态或写入 Context |
| Snapshot | 客户端读取的 SQLite 已提交状态。断线后，客户端必须重新读取它 |

本文采用以下关键决策：

- 认证用户可以管理整个实例。系统不按 Agent、Run 或 Call 分别检查用户权限。
- LLM、外部内容、Tool Result、插件、子进程和远程 Provider 均不可信。
- 系统使用单进程模块化单体和 SQLite WAL。系统不在多台机器之间分配或恢复任务，也不拆分为多个服务。
- UI 必须以 SQLite 中已提交的状态为准。内存事件只用于实时更新。系统不持久保存内部事件，也不补发断线期间遗漏的 SSE 事件。
- 关键安全事件与业务状态在同一事务写入 `SecurityAuditEvent`。
- 用户消息和 Agent/Run 控制直接进入 Agent Runtime。Capability Call 经过 Invocation Runtime。
- Approval 到期后，Call 进入 `EXPIRED`。系统不单独记录某个 Direct Result 是否已被 Include；每次合法 Include 都会新增 ContextEntry。

如果一级图与这些决策冲突，以这些决策为准。一级图不得加入本文明确不支持的权限检查、持久任务队列、失联任务恢复或历史事件补发功能。

## 1. 系统范围与写入规则

### 1.1 适用方式

- 一个 Lens 实例只服务一个用户。用户可以通过 LAN、浏览器扩展或本机进程访问该实例。
- Root Agent 是 `parent_agent_id=none` 的普通 Agent。Subagent 是带 `parent_agent_id` 的独立 Agent。
- Parent 关系只限制层级、配置和通信。Parent 与 Child 各自管理 Run 生命周期。
- Subagent 的默认最大深度为 2，默认最大并发为 5。运行时必须读取当前 Active 配置。
- Context、Tool、Function、Command、Policy、Subagent、Model、Provider、Compaction 和 Runtime 配置均为可编辑资源。

### 1.2 写入与一致性规则

1. 模块应优先使用进程内函数调用，并共享一个事务数据库。
2. Step 和 Call 使用创建时的不可变配置快照。配置变更只影响之后创建的 Step 和 Call。
3. 系统只在收到输入、准备外部调用、完成结果、提交 Context 和结束 Run 时持久写入业务状态。只有 §8.2 定义的 22 个状态事务可以执行这些写入。
4. 正在执行且尚未结束的 Call 在异常重启后进入 `INTERRUPTED`。系统不得自动重试。
5. 相同的正文、配置快照和业务结果只持久保存一份。其他记录必须引用这份数据。
6. 应用层只能追加安全审计。管理员仍能替换数据库，因此本地审计不能证明记录从未被修改。

### 1.3 本版本不支持的能力

- 一个实例不供多个互不信任的用户共同使用。系统也不按 Agent、Run 或 Call 分别检查权限。
- 系统不在多台机器之间分配任务，也不提供故障接管。多台机器不会共同锁定和修改同一份状态，多个服务也不会共同提交或回滚一次操作。
- 系统不把待执行的 Run 持久保存为队列，也不通过任务占用期限、心跳或后台清理程序恢复失联 Worker。
- 数据库事务不会另存待发送事件。系统不保存完整事件历史，也不根据事件生成另一份供客户端定期读取的状态。客户端断线后不能补收遗漏的 SSE 事件。
- 外部系统不会为审计记录签发防篡改证明。系统也不保证每个事件只处理一次。

## 2. 组件如何协作

### 2.1 请求入口

用户通过 Web UI、CLI 或 Extension 访问 Access Server。Access Server 把请求交给 Lens 单进程中的对应模块。

```mermaid
flowchart LR
    USER["用户"] --> CLIENT["Web UI / CLI / Extension"]
    CLIENT --> ACCESS["Access Server"]
    ACCESS --> LENS["Lens 单进程"]
```

该图只表示请求入口。Access Server 负责 HTTP、SSE、Session/Token、Origin/CSRF、TLS 和可信来源标记。它不按 Agent、Run 或 Call 检查用户权限，也不管理 LLM Policy 或 Agent 状态。

### 2.2 Agent 如何处理消息

Agent Runtime 接收用户消息，以及 Agent、Run 和 Subagent 控制命令。Context Engine 生成 Prompt。Model Gateway 只能使用 Step 快照中获准处理当前数据的 Provider。模型输出返回 Agent Runtime，再由 Agent Runtime 决定下一步。

```mermaid
flowchart LR
    ACCESS["Access Server"] --> RUNTIME["Agent Runtime<br>Agent · Run · Step"]
    RUNTIME --> CONTEXT["Context Engine<br>Prompt · Compaction"]
    CONTEXT --> MODEL["Model Gateway<br>Provider route · Streaming"]
    MODEL --> RUNTIME
```

Agent Runtime 通过进程内调用访问这些模块。SQLite 保存已提交状态。内存事件只用于通知 UI。

### 2.3 Capability Call 如何执行

Direct Call 和 LLM Call 都先进入 Invocation Runtime。`source=user` 的 Direct Call 不进入 LLM Policy、Review 和 Approval，但仍必须通过 Definition、Schema、目标和 Runtime 配置校验。`source=llm` 的 Call 必须先经过 Policy 和 Review，再进入 Execution Runtime。

```mermaid
flowchart LR
    USER_CALL["Direct Call<br>source=user"] --> INVOKE["Invocation Runtime<br>Definition · Schema · target"]
    LLM_CALL["Typed Call<br>source=llm"] --> INVOKE
    INVOKE -->|"source=llm"| POLICY["Policy and Review<br>Access · Approval · Review"]
    POLICY --> EXEC["Execution Runtime<br>Adapter · Worker"]
    INVOKE -->|"source=user"| EXEC
```

Execution Runtime 负责 Adapter、Credential Broker、Worker、资源限制和取消。它不决定 LLM 是否获准执行。

### 2.4 已提交状态与临时通知

各模块通过 Store Command 读写 SQLite WAL。Content Store 持久保存 Result 和 Context 的正文。模块必须先提交状态事务，再发布内存事件。

```mermaid
flowchart LR
    MODULES["Lens 模块"] --> STORE["SQLite WAL<br>State · Relations · Security Audit"]
    STORE --> CONTENT["Content Store<br>inline XOR file"]
    MODULES --> EVENTS["In-memory Event Bus"]
    EVENTS --> ACCESS["Access Server"]
```

除受限 Worker 外，各模块默认在同一进程中运行。Metrics、Trace、Log 和内存事件都不能代表已提交状态。如果事件丢失或客户端断线，UI 必须重新读取 Snapshot。

## 3. 模块职责

| 模块 | 负责 | 不负责 |
|---|---|---|
| Access Server | HTTP、SSE、Session/Token、Origin/CSRF、TLS、可信来源标记 | 按 Agent、Run 或 Call 检查用户权限、LLM Policy、Agent 状态 |
| Workspace Registry | 可编辑资源、Schema、草稿、版本和激活 | 执行 Call、修改已被 Step 或 Call 使用的快照 |
| Agent Runtime | Agent/Session、Run、Step、暂停、取消、PendingMessage、Subagent | Provider、Capability 执行、持久保存待执行 Run 或恢复失联任务 |
| Context Engine | Context 编辑、顺序、Prompt、预算、Compaction | 执行调用、提升外部内容信任 |
| Model Gateway | Provider/Model 选择、各 Provider 可接收的数据、失败后按顺序重试、Streaming、输出格式统一 | Capability 授权和执行 |
| Invocation Runtime | 来源、Definition、Schema、Access、Policy、Review、确认 | Sandbox 和 Adapter 实现 |
| Execution Runtime | Adapter、Credential Broker、Worker、资源限制、取消 | LLM 授权决策 |
| Result Pipeline | Raw Result、后处理、Include、Direct Delivery | 把外部内容变成可信指令 |
| Embedded Store | 已提交状态、引用、事务、恢复、安全审计 | 保存完整业务事件历史、从事件生成另一份查询状态、多台机器间保持一致 |
| In-memory Event Bus | UI 状态和流式预览 | 保存业务状态、恢复任务、补发历史事件 |

## 4. 用户可编辑资源

### 4.1 资源类型

| Resource kind | 内容 |
|---|---|
| `agent` | Prompt、Access、Policy、Model 路由、Runtime 配置 |
| `capability` | Command、Function、Tool、MCP、Skill、LSP |
| `policy` | Access 分类、Approval mode、Approval 期限、目的地和参数规则 |
| `model_route` | Agent 按顺序尝试的 Provider/Model 列表 |
| `review_route` | Review LLM 按顺序尝试的 Provider/Model 列表 |
| `runtime_profile` | 文件、网络、进程、凭据、资源和 late Result 规则 |
| `context_profile` | History、Window、Memory、Effective Context 和信任规则 |
| `compaction_profile` | 触发、模型、预算、摘要和保留规则 |
| `postprocess_profile` | Result 解析、过滤、压缩和扫描规则 |
| `subagent_profile` | Child role、Context 继承、最大执行范围、深度、并发和未结束数量上限 |

### 4.2 版本与快照

- 本地文件变化只能生成带 `base_revision` 的草稿（draft）。文件 Adapter 不得冒充用户或自动激活。
- Registry 必须先解析并校验草稿，再通过版本号 CAS 激活。冲突或无效草稿不得改变当前生效的版本。
- `Agent.agent_resource_id` 保存稳定身份。`BeginStep` 从 `active_revision_id` 解析当前 Agent 配置。
- `ConfigSnapshot` 按 ResourceRevision 集合的摘要值去重。它只保存版本引用。
- Step 保存 `step_config_snapshot_id + capability_snapshot_id`。Call 保存精确的 Definition 版本、`call_config_snapshot_id` 和请求归属。
- LLM Call 还保存 `postprocess_profile_revision_id`。记录不得复制完整配置或版本列表。
- Root Agent 创建时取得当前生效的 Capability 集合。既有 Agent 只能在 Compaction 成功后或用户手动刷新可用 Capability 集合时更新该集合。
- LLM Create 使用调用 Agent 当前 Step 的不可变执行快照。
- Direct Create 使用事务开始时目标 Parent Agent 的不可变快照。
- Child 配置必须取上述 Parent 快照、Create Call Policy 和 Child role 配置的交集。Child 不得通过全局生效配置扩大权限。
- LLM Call 按 Step 可用的 Capability 版本解析。Direct Call 使用调用时生效的版本。
- Prompt、Context、Model route 和 Compaction 变更从下一个 Model Request 开始生效。Postprocess 变更只影响后续 LLM Call 和 Direct Include。
- Call 创建时必须冻结 Definition、Policy、Review 路由和 Runtime 配置。修改配置的 Call 必须使用修改前的快照，不得批准自身造成的变更。
- Model Gateway 只能按 Step 快照中的顺序尝试 Provider。它不得把 Prompt 发给无权处理当前数据的 Provider。

### 4.3 配置 Capability

- 用户发起的 Direct 调用可以使用该实例允许的全部能力。LLM 调用按 Capability 的 Access、Policy 和 Approval mode 执行。
- 激活必须绑定 `base_revision + patch_digest`。Review 和确认只批准该精确变更。
- Review LLM 不拥有 Capability，也不得修改配置。
- 只有 `source=user` Context 编辑命令可以修改既有 role、trust 或 system 属性。
- 如果用户需要立即替换当前 Step 或 Call 已经冻结的配置，必须先取消当前操作，再创建新的 Step 或 Call。

## 5. Access、Policy 与 Review

### 5.1 Access 等级

| Access | 范围 |
|---|---|
| `Read Only` | 读取明确允许的 Context 和项目内容 |
| `Workspace` | 包含 Read Only，并允许工作区内读写和受约束命令 |
| `External` | 包含 Workspace，并允许按规则访问工作区外文件、网络、外部服务和普通进程 |
| `Full Access` | 包含 External，并允许按规则访问系统目录、凭据、权限提升、设备和系统服务 |

等级关系为 `Read Only < Workspace < External < Full Access`。Capability 声明最低等级。规则引擎根据规范化参数、实际路径、最终网络目的地、凭据和 Runtime 配置提高 `required_access`。如果规则引擎无法可靠分类，结果必须为 `ask`。

### 5.2 Approval mode

| Mode | 行为 |
|---|---|
| `auto-approve` | 规则允许后执行 |
| `auto-review` | 规则需要时调用独立 Review LLM |
| `ask` | 持久化 Call 并等待用户。到期后进入 `EXPIRED` |
| `deny` | 拒绝并生成安全 Result |

默认模式为 `auto-review`。

| 规则结果 | `auto-approve` | `auto-review` | `ask` | `deny` |
|---|---|---|---|---|
| `allowed` | 执行 | 执行 | 等待 | 拒绝 |
| `needs_review` | 等待 | Review LLM | 等待 | 拒绝 |
| `ask` | 等待 | 等待 | 等待 | 拒绝 |
| `denied` | 拒绝 | 拒绝 | 拒绝 | 拒绝 |

Review 必须满足以下规则：

- Review LLM 只能输出 `allowed|denied`。它不拥有 Capability，也不得递归 Review。
- Harness 构造不可变的待复核请求（`reviewable envelope`）。它包含 Definition 版本、参数摘要、目标、Access、Runtime 上限、命中的 Policy 规则、是否受不可信内容影响、内容来源记录和摘要值。
- 自由文本只能作为数据。默认不发送完整 Session。
- Review 使用独立的 `review_route`。每次尝试 Provider 前，系统必须确认该 Provider 获准处理当前待复核请求中的数据。系统必须在发送数据前拒绝不符合要求的 Provider。如果发生超时、限流、Provider error、Schema 失败、非法输出或没有可用的 Provider，系统按路由顺序尝试下一项。全部尝试失败后，结果进入 `ask`。
- 确定性规则在 Review 前后各执行一次。待复核请求发生变化、受到不可信内容影响或信息不足时，Call 进入 `WAITING_USER`。硬规则拒绝时，Call 进入 `DENIED`。
- `allowed` 只对不依赖 `tainted` 内容或自由文本且摘要值未变的待复核请求生效。
- Call 进入 `WAITING_USER` 时保存 `approval_expires_at`。到期处理通过版本号 CAS 将其转为 `EXPIRED`，Result 原因为 `approval_expired`。

### 5.3 可信来源

- UI/API 的直接动作由 Access Server 标记为 `source=user`。
- Agent Runtime 解析出的结构化模型调用标记为 `source=llm`。
- 请求正文、模型输出和 Tool Result 不得设置 `source`、`role` 或 `authority`。
- `source=user` 绕过 LLM Policy、Review 和 Approval，但仍受 Definition、Schema、目标和 Runtime 配置约束。
- 普通模型文本不得触发执行。

#### 谁可以设置来源

只有两个可信入口可以设置来源。普通文本只能作为数据进入系统，不得改变来源或权限。

```mermaid
flowchart LR
    UI["UI/API 直接动作"] --> USER["source=user"]
    RUNTIME["Agent Runtime 结构化调用"] --> LLM["source=llm"]
    TEXT["请求正文 · 模型文本 · Tool Result"] --> DATA["仅作为数据"]
    DATA --> BLOCK["不得触发执行"]
```

`source=user` 仍受 Definition、Schema、目标和 Runtime 配置约束。`source=llm` 还必须经过 Policy、Review 和 Approval。请求正文、模型输出和 Tool Result 不得设置 `source`、`role` 或 `authority`。

## 6. Agent、Context 与 Compaction

### 6.1 Run 模型

#### 正常推进

Run 只能按下图中的状态转换继续执行。Call、Review 或用户确认会使 Run 进入 `WAITING`。

```mermaid
stateDiagram-v2
    [*] --> READY
    READY --> RUNNING: BeginStep
    RUNNING --> WAITING: calls / review / confirmation
    WAITING --> READY: all PreparedResult committed
    RUNNING --> READY: assistant + pending messages
    RUNNING --> COMPLETED: assistant + no pending message
```

#### 终止与恢复

下图表示 Run 如何终止，以及系统重启后如何处理它。终态不可逆。异常重启后，系统不得自动重试正在执行且尚未结束的 Call。

```mermaid
stateDiagram-v2
    READY --> CANCELLED: cancel
    RUNNING --> CANCELLED: cancel
    WAITING --> CANCELLED: cancel
    RUNNING --> FAILED: terminal error
    RUNNING --> INTERRUPTED: restart during model
    WAITING --> INTERRUPTED: restart during call
```

第一张图表示正常推进。第二张图表示取消、失败和重启路径。

- 每个 Agent 必须且只能有一个 Session。Session 保存有序 Context 和当前 Run。
- Run 是一次独立执行。Child Run 与 Parent Run/Call 没有生命周期外键或终态依赖。
- Step 是一次 Prompt Snapshot、Model Request 及其 Assistant/Call 输出。状态为 `MODEL_RUNNING | WAITING_CALLS | COMPLETED | FAILED | CANCELLED | INTERRUPTED`。
- `scheduling_state=ACTIVE|PAUSED` 独立于 Run 主状态。暂停只阻止系统在下一个调度点继续执行。
- 同一 Step 的 Call 可以并行。全部 Call 都产生 PreparedResult 后，Finalizer 才能进入下一 Step。

| 当前 Run | 新消息处理 |
|---|---|
| `RUNNING/WAITING` | 写入 PendingMessage，由下一次 `BeginStep` 消费 |
| `READY` | 写入当前 Run，不创建第二个 Run |
| `COMPLETED` | 追加消息并创建新的 `READY` Run |
| `FAILED/CANCELLED/INTERRUPTED` | Retry 或新消息创建新 Run。旧 PendingMessage 先于新消息 |
| `scheduling_state=PAUSED` | 追加消息并自动恢复 |

`EnqueuePendingMessage` 与模型输出共用 SQLite 单写队列。提交顺序决定处理结果：

- 如果 Enqueue 先提交，模型输出事务必须看到 PendingMessage。无 Call 时，Run 进入 `READY`。有 Call 时，Run 在结果闭合后进入 `READY`。
- 如果模型输出先终结 Run，后到消息必须创建新 Run。
- 两种顺序都不得丢失输入。

显式 Include Result 只追加 Context。它不得创建 Run、恢复暂停或触发模型。

### 6.2 Subagent

| 配置 | 默认值 | 约束 |
|---|---|---|
| `max_subagent_depth` | `2` | Root 深度 0。允许 Child 深度 1 和 Grandchild 深度 2 |
| `max_subagent_concurrency` | `5` | 全局最多 5 个 depth > 0 Run 持有并发槽。Root 不计入 |
| `max_live_subagents_global` | `10` | 全局最多 10 个当前 Run 尚未结束的 Subagent |
| `max_live_subagents_per_tree` | `5` | 每个 Root tree 最多 5 个当前 Run 尚未结束的 Subagent |

- Subagent Run 从 Model 或 Capability 实际派发开始占用一个槽。它的全部请求结束后，系统释放该槽。并行 sibling Call 共用该槽。
- `READY`、等待 Review、等待用户和没有执行中请求的 `PAUSED` 不占槽，但计入尚未结束的 Subagent 数量。
- 达到并发限制时，系统可以创建 Child，但必须使其保持 `READY`。达到未结束数量上限时，系统必须在同一事务中拒绝 Create、终态 Child 的 Enqueue 和 Retry。
- 系统从 Agent -> Session.current_run 关系计算尚未结束的 Subagent 数量，不保存计数列。SQLite 单写事务必须先计数，再写入。
- 降低限制不取消现有 Child。新值只约束后续 Create、Enqueue、Retry 和并发槽分配。

| Tool | 作用 |
|---|---|
| `subagent_create` | 创建独立 Child，可选择继承完整 Context，并立即返回 `child_agent_id/run_id` |
| `subagent_send_input` | 向指定 Agent 的 PendingMessage 队列发送消息 |
| `subagent_broadcast` | LLM 向活跃 sibling 广播。用户向指定 Parent 的活跃 Child 广播 |

`subagent_create(parent_agent_id?, role, inherit_full_context, input?)` 遵循以下规则：

- `source=llm` 必须省略 `parent_agent_id`，调用 Agent 固定为 Parent。`source=user` 必须提供目标 Parent。
- `role` 必须解析为 Agent Resource。创建时保存稳定的 `agent_resource_id` 和 `role_revision_id`。
- Child Agent 的最大执行范围取 Parent 快照、Create Call Policy 和 Child 配置的交集。该范围包括 Capability、Access、Policy、Runtime、Model、Context、Compaction、Postprocess 和凭据。
- `inherit_full_context=true` 复制已提交的 ContextEntry 和 Session 本地 Compaction 关系。系统复用 Message、Call、PreparedResult 和 Content，不复制正文。
- 同一创建事务还必须冻结 Parent 已提交的 PendingMessage，并按 `pending_seq` 将其追加为 Child ContextEntry。系统必须保留 Message 的来源、信任等级、生成者和内容来源记录。该事务不得消费 Parent PendingMessage。
- `inherit_full_context=false` 只写 Child role/system 和 `input`。
- `input` 直接成为 Context 的初始内容。LLM Create 写入 `origin=agent`、`origin_agent_id=Parent` 和 `producer_call_id=Create Call`。它把 `ingress_trust` 设为 `untrusted/tainted`。Direct Create 写入 `origin=user`。
- 创建事务必须在同一事务中写入 Agent、唯一 Session、`READY` Run 和 Context 初始内容，并立即终结 Create Call。Parent 不等待 Child 进入终态。

后续通信统一使用 PendingMessage：

- 用户输入、send 和 broadcast 共用目标 Session 的单调 `pending_seq`。系统按提交顺序 FIFO 处理这些输入。
- LLM send 只允许 Policy 许可的同一 Agent tree，并保存 `origin_agent_id` 和 `producer_call_id`。Direct send 可到任意 Agent，保存 `origin=user`。
- Agent 或 broadcast 消息固定为 `untrusted/tainted`。转发不得提升信任。只有 `source=user` 发起的 Context 编辑可以修改 `effective_trust`。
- LLM broadcast 冻结活跃 sibling 集合，保存 `origin=broadcast`、发送 Agent 和 producer Call。Root Agent 调用失败。Direct broadcast 冻结指定 Parent 的活跃 Child，保存 `origin=user`。新建或恢复的 Child 不补收。
- 一次 broadcast 只保存一个 Message/Content。各接收者的 PendingMessage 引用同一 `message_id`。
- `BeginStep` 按 `pending_seq` 追加 ContextEntry，并删除已消费的 PendingMessage。晚到消息留到下一 Step。已经发送给模型且尚未返回的 Prompt 不得改变。
- Child 进入终态时不生成 Parent Result，也不改变 Parent 状态。Child 必须用 `subagent_send_input` 汇报。

### 6.3 Context 编辑

- ContextEntry kind 至少包括四组：消息、调用、`memory` 和 `compaction`。消息包括 `system`、`user`、`agent_message` 和 `assistant`。调用包括 `call_request` 和 `call_result`。
- 用户可通过 `source=user` 编辑、排除、恢复或重排未被最后一次有效 Compaction 锁定的条目。
- 系统必须连续保存同一个 Step 的 Assistant、全部 Request 和全部 Result。Request 与对应 Result 按 `call_ordinal` 排序，不按完成时间排序。
- 用户可以改变顺序。系统不得静默修复。如果目标 Provider 无法接受该顺序，Model Request 必须返回校验错误。
- 外部内容始终是不可信数据，并带有内容来源记录。Include、Compaction 和查看都不得把它变成 system 指令。

### 6.4 Compaction

- Compaction 不删除原始 Context。每次成功压缩创建不可变记录和一个 `compaction` ContextEntry。
- 记录包含 `summary_content_id`、`session_id`、`cutoff_ordinal`、`source_range_digest`、`compaction_profile_revision_id`、`capability_snapshot_id` 和 `created_at`。
- 后续 Prompt 使用最后一个有效摘要和 `cutoff_ordinal` 之后的有效条目。系统保留原始条目，但默认不再将其放入 Effective Context。
- 用户不得修改最后一次有效 Compaction 中 `ordinal <= cutoff_ordinal` 的条目。如需修改，用户必须从 Compaction 前的位置 Fork 新的 Root Agent 和 Session。
- Fork 复制所选位置已有的 Context 关系，并复用不可变载荷。它不复制所选位置之后的 Compaction 或 ContextEntry。
- 摘要必须保留来源和信任标签。Compaction 不得覆盖 History 或提升信任。

## 7. 调用、执行和 Result

### 7.1 Capability 定义和执行限制

Registry 使用带类型 Schema 的 Capability Definition 描述 Command、Function、Tool、MCP、Skill 和 LSP。Definition 包含：

- 名称、版本、Schema 和允许的来源。
- 最低 Access、动态分类器、Approval mode 和 Policy。
- 副作用类别、重复执行是否会重复产生副作用、Adapter 和 Runtime 配置。
- 网络、文件、凭据需求，以及可修改的 Resource kind。

执行限制：

- 只有内置低风险 Adapter 可以在进程内执行。可编辑配置不得把插件标记为可信。
- Shell、Skill、插件和不可信代码必须进入受限 Worker。Worker 限制工作目录、文件、网络、超时、输出、进程和资源。
- OS keystore 保存凭据。Context、Model、日志和 Result 只能保存凭据引用。
- 不可信 Worker 默认不得读取可复用凭据。可信 Credential Broker 在 Worker 外校验目标和允许范围，并且只为一项请求代加认证或签名。凭据不得持久化到请求载荷，也不得返回 Worker。
- Capture Guard 只执行最后一道内容检查，不得替代凭据隔离。
- 使用环境变量、标准输入或文件交付原始凭据的 Capability 必须声明 `direct_secret_delivery`，并分类为 `Full Access`。每次 LLM Call 都必须进入 `ask`。auto-review 不得批准。UI 必须显示专用的原始 secret 暴露风险警告。

### 7.2 Call 生命周期

| 阶段 | 状态 |
|---|---|
| 执行前检查 | `PENDING_REVIEW`、`WAITING_USER`、`READY` |
| 执行中 | `EXECUTING` |
| 已结束 | `SUCCEEDED`、`FAILED`、`DENIED`、`EXPIRED`、`CANCELLED`、`INTERRUPTED` |

- `CommitModelOutput` 必须在 Review 或执行前创建模型声明的全部 Call。非法项也创建 `FAILED` Call。系统在同一事务生成安全 Result 和 PreparedResult，并在全部 Call 完成初始判定后调用一次 `FinalizeStepIfLastCall`。
- LLM Call 绑定 `step_id + call_ordinal`。Direct Call 绑定唯一 `(authenticated_client_id, client_request_id)`，并可绑定来源 `session_id`。
- 系统必须在解析首次 Direct 请求前保存 `pre_resolution_request_digest`。该摘要覆盖原始 Capability selector、参数、请求目标和 `session_id|null`。
- Direct 解析成功后保存 `stable_input_digest`、`capability_revision_id`、`resolved_target_digest` 和配置快照。
- Direct 重放只能读取原 Call。如果首次解析成功，系统使用冻结的 Definition 重算稳定摘要。如果首次预解析失败，系统比较解析前摘要。匹配时返回原 Call/Result。不匹配时拒绝请求。
- Direct 重放不得读取当前 Active Definition、重新解析目标或再次派发。需要新环境时，客户端必须使用新的 `client_request_id`。
- Direct Call 校验成功后进入 `READY`。失败时进入 `FAILED` 并保存安全 Result，不执行 LLM 的 Policy、Review 或确认，也不生成 PreparedResult。
- Review、确认和到期处理必须匹配 Call ID、摘要值、预期状态和版本号，并通过 CAS 推进一次。
- `StartCallExecution` 必须复核 Definition、参数、已解析目标摘要、`call_config_snapshot_id` 和取消状态。对于 LLM Call，当前 Run 还必须为 `WAITING`，当前 Step 必须为 `WAITING_CALLS`，调度状态必须为 `ACTIVE`。
- 暂停或缺少 Subagent 并发槽时，Call 保持 `READY`。`WAITING_USER` 分支只保存等待状态。`DENIED` 或 `FAILED` 分支在同一事务生成安全 Result 和 PreparedResult，并调用 `FinalizeStepIfLastCall`。
- 只有赢得 `READY -> EXECUTING` CAS 的执行者可以派发。Worker 必须再次校验最终文件对象、每次重定向和实际网络连接。
- `subagent_create` 在进程内通过一个事务执行。Child 创建后，Create Call 立即完成。成功和失败分支都必须生成 Result。LLM-owned Call 还必须生成 PreparedResult，并调用 `FinalizeStepIfLastCall`。
- 终态不可逆。竞争失败的回调或结果按 late Result 处理。

### 7.3 Result 如何进入 Context

| 来源 | 默认处理 | 进入 Context |
|---|---|---|
| Direct Call | Capture Guard -> Raw Result -> UI | 用户显式 Include 后执行 `prepare_for_context` |
| LLM Call | Capture Guard -> Raw Result -> `prepare_for_context` | 自动写入 PreparedResult |
| Assistant | Model Output -> Context | 与 Call Request 在同一事务中提交 |

#### 系统如何处理外部 Result

系统先保存 Raw Result，再决定是否将结果放入 Context。Direct Result 默认只交付给用户。LLM Result 自动进入 `prepare_for_context`。用户只能使用来源 Session 和 `result_id` 显式 Include Direct Result。

```mermaid
flowchart LR
    LLM["LLM Call"] --> RAW["Raw Result"]
    DIRECT["Direct Call"] --> RAW
    RAW --> UI["用户查看"]
    RAW --> PREP["PreparedResult<br>解析 · 过滤 · trust · provenance"]
    INCLUDE["用户显式 Include"] --> PREP
    PREP --> CONTEXT["ContextEntry"]
```

图中的 `PreparedResult` 是结果进入 Context 时的唯一形态。后处理、Include 和 Compaction 都不得提升外部内容的信任。

Direct Result 规则：

- Raw Result 已通过大小、类型和 Harness 注入凭据脱敏，但尚未执行 Context 后处理。
- Direct 失败只保存安全结构化 Result。没有 Session 的 Direct Result 只能查看，不得 Include。
- Include 按 `session_id + result_id` 读取服务端 Raw Result。系统只能把 Result 加入来源 Session。前端不得重新提交正文。
- 每次合法 Include 都追加新的 ContextEntry。系统不保存 ContextInclusion 记录或 `(session_id, result_id)` 唯一约束。
- 重复 Include 复用 PreparedResult 和 Content。LLM Result 使用 Call 冻结的 Postprocess 版本。Direct Include 使用提交时当前生效的版本。

`prepare_for_context` 执行四步：

1. 解析正文、结构化数据和 Artifact，并验证类型与大小。
2. 执行隐私、有害内容和 secret 过滤。
3. 按 Postprocess 配置与 Result 属性选择性压缩，不读取目标 Context 的当前预算。
4. 最终扫描后写入内容来源记录、信任等级和不可变 PreparedResult。

PreparedResult 按 `result_id + postprocess_profile_revision_id + pipeline_version` 全局复用，与目标 Context 无关。Context Builder 可以临时裁剪结果，但不得创建另一个 PreparedResult 或 Content。后处理不得提升信任。如果后处理失败，系统必须生成不含 Raw 正文的安全错误，不得把 Raw Result 直接放入 Context。

Web UI 必须安全渲染 Assistant、Raw Result、PreparedResult 和 Artifact。HTML、SVG 等主动内容只能下载，或在不同 Origin 且不带 Lens Session 的 sandbox 中预览。

### 7.4 取消和迟到的 Result

- `CancelRun` 只取消目标 Run、当前 Step 和所属非终态 Call。Parent 与 Child 不级联。
- Direct Call 使用 `CancelDirectCall`，不得创建虚假 Run 关系。
- 取消事务提交后，系统发送 cancellation token，但不保证 Adapter、Worker 或 Provider 立即退出，也不等待它们退出。
- 已派发且可能产生副作用的 Call 必须设置 `outcome_unknown=true`，除非系统能证明它尚未派发。
- UI 和 Snapshot 必须把 `outcome_unknown=true` 显示为“可能已经执行”。
- Call Result 可以并行完成。最后一个 Call 必须在同一事务中按 `call_ordinal` 追加全部 Result、完成 Step，并把存活 Run 置为 `READY`。
- Call 已终结时，`RecordLateResult` 只保存审计元数据。`retain_late_result_content` 决定是否保留 Raw Content，默认值为 `false`。
- late Result 不得创建 PreparedResult、运行 Finalizer、写入 Context、恢复 Run 或逆转终态。
- 迟到 Assistant 必须通过 Run/Step 版本号前置条件拒绝，不得写入 Context 或完成 Run。
- Retry 使用新的 Run、Step 和 Call ID，不复用旧记录。

## 8. 持久化与恢复

### 8.1 记录及关键字段

| Record | 关键字段或约束 |
|---|---|
| `Resource` | resource_id、kind、active_revision_id |
| `ResourceRevision` | revision_id、resource_id、revision_no、schema_version、content_id。不可变 |
| `ConfigSnapshot` | snapshot_id、revision_set_digest。各版本存于关联行 |
| `Agent` | `agent_id`、`parent_agent_id?`、`agent_resource_id`、`role_revision_id?`、`capability_snapshot_id`、`delegated_execution_ceiling_id?`、`revision` |
| `Session` | `session_id`、唯一 `agent_id`、`current_run_id`、`context_revision`、`last_compaction_id`、`revision` |
| `Message` | `message_id`、`origin`、`origin_agent_id?`、`producer_call_id?`、`content_id`、`ingress_trust`、`created_at`。不可变 |
| `PendingMessage` | `pending_message_id`、`session_id`、`pending_seq`、`message_id` |
| `ContextEntry` | `session_id`、`ordinal`、`kind`、`content_id?` XOR `ref_type/ref_id?`、`effective_trust`、`visibility` |
| `Compaction` | `compaction_id`、`session_id`、`summary_content_id`、`cutoff_ordinal`、`source_range_digest`、`compaction_profile_revision_id`、`capability_snapshot_id`、`created_at`。不可变 |
| `Run` | `run_id`、`session_id`、`status`、`scheduling_state`、`current_step_id`、`revision` |
| `Step` | `step_id`、`run_id`、`ordinal`、Prompt 范围和摘要、`step_config_snapshot_id`、`capability_snapshot_id`、`assistant_context_entry_id?`、`status`、`revision` |
| `Call` | **标识**：`call_id`、`source`<br/>**归属**：`step_id?`、`session_id?`、`authenticated_client_id?`、`client_request_id?`、`call_ordinal?`<br/>**摘要和快照**：`capability_revision_id?`、`args_content_id`、`pre_resolution_request_digest?`、`stable_input_digest?`、`resolved_target_digest?`、`review_envelope_digest?`、`call_config_snapshot_id`、`postprocess_profile_revision_id?`<br/>**执行前检查**：`required_access`、policy/review decision、`approval_expires_at?`<br/>**状态**：`status`、`outcome_unknown`、`revision` |
| `Result` | `result_id`、`call_id`、`outcome`、`raw_content_id?`、`late_digest?`、`late_byte_length?`、`late`。只有 `Call.status` 决定 Call 是否进入终态 |
| `PreparedResult` | `prepared_result_id`、`result_id`、`postprocess_profile_revision_id`、`pipeline_version`、`effective_content_id`、`trust`、`provenance` |
| `Artifact` | `artifact_id`、`content_id`、`name`、`declared_media_type`、`classification`、`result_id?` XOR `step_id?` XOR `message_id?` |
| `Content` | `content_id`、`digest`、`byte_length`、`detected_media_type`、`storage_kind`、`inline_bytes` XOR `file_path` |
| `SecurityAuditEvent` | `audit_event_id`、`occurred_at`、`event_type`、`actor_source`、`actor_ref?`、`subject_type?`、`subject_id?`、`decision?`、`request_digest?`、`details_content_id?`、`correlation_id?`。不可变。字段按事件类型校验 |

每种安全审计事件必须填写对应字段：

| 事件类型 | 必填字段 |
|---|---|
| 认证成功或失败 | `event_type`、`occurred_at`、`actor_source`、`decision`、`request_digest`、`correlation_id`。已识别主体时还需 `actor_ref` |
| 配对 Token 创建或撤销 | `event_type`、`occurred_at`、`actor_source`、`actor_ref`、`subject_type=pairing_token`、Token 记录的 `subject_id`、`decision`、`correlation_id` |
| 来源伪造或跨 Origin 拒绝 | `event_type`、`occurred_at`、`actor_source`、`decision=denied`、`request_digest`、`correlation_id` |
| 资源变更、执行前检查、Direct Call、secret、Capability、取消、恢复或可用 Capability 集合刷新 | `event_type`、`occurred_at`、`actor_source`、`subject_type`、`subject_id`、`decision`、`correlation_id`。存在请求时还需 `request_digest` |

如果缺少必填字段，审计写入必须失败，相关状态事务必须整体回滚。审计不得保存 Session ID、配对 Token 或 secret 明文。

关系约束：

- 系统从 Parent 链推导 Root 和 depth。Child 不得引用 Parent 的可变 ContextEntry 或 `last_compaction_id`。
- Fork Context 时复制关系，并复用 Message、Call、PreparedResult 和 Content。
- ContextEntry 的 `content_id` 与 `ref_type/ref_id` 互斥。系统通过 ContextEntry -> Call -> Step 和 `call_ordinal` 确定哪个 Step 生成了该条目，不保存 `causal_ref`。
- `source=llm` Call 必须有 `step_id + call_ordinal`，且没有 Direct client key。`source=user` Call 必须有 client key，且没有 `step_id/call_ordinal`。
- 每个 Call 最多保存一个 `late=false` Result 和一个 `late=true` Result。PreparedResult 的复用键不含 Context 或 Session。
- Content 去重只复用字节，不得合并 role、trust、内容来源记录或生命周期。相同 Raw 和 Effective 内容必须引用同一个 Content。
- 一次 broadcast 只保存一个 Message/Content。各 PendingMessage 共享 `message_id`，但拥有各自的 `pending_seq`。
- Agent、Session、Run、Step 和 Call 使用各自的 `revision`。`context_revision` 只表示 Context 内容版本。
- 应用层只能追加 SecurityAuditEvent。审计不驱动状态机，也不用于生成另一份查询状态。详情正文通过 Content 引用，且不得包含凭据或完整敏感内容。

### 8.2 必须在同一事务中提交的变更

所有正文必须先通过 `PutContent(bytes) -> content_id` 写入 Content Store。相同字节重复写入时，该函数必须返回同一个 Content ID。下列事务只能写对象、关系和引用。

关键状态必须在同一 SQLite 事务中追加 SecurityAuditEvent。该要求适用于认证成功与失败、配对 Token 创建与撤销、来源伪造、资源激活、执行前检查结果、Direct Call、`direct_secret_delivery`、Capability 终态、取消、恢复和可用 Capability 集合刷新。如果审计失败，关键状态必须整体回滚。

LLM-owned Call 生成 PreparedResult 后，如果所属 Run/Step 仍存活，原事务必须调用 `FinalizeStepIfLastCall`。Finalizer 只有在以下条件全部满足时才生效：

- 非终态 Call 数为 0。
- 每个 Call 都有 PreparedResult。
- Step 尚未完成。

Finalizer 按 `call_ordinal` 一次追加全部 Result，完成 Step，并把 Run 置为 `READY`。它必须保留 `PAUSED`，不得读取 PendingMessage，也不得拆成第二个事务。Cancel、Fail 和 Recovery 不得调用 Finalizer。

实现必须使用以下 22 个事务。表格直接说明简单事务。复杂事务单独列出条件、动作和结果。

| # | 事务 | 同一事务中的变更 |
|---|---|---|
| 1 | `ActivateResource` | 校验 `base_revision + patch_digest`，通过 Resource 版本号 CAS 激活。冲突时保留草稿 |
| 2 | `CreateAgent` | 仅接受用户创建 Root Agent。创建 Agent 和唯一 Session，不创建空 Run。Fork 时冻结来源版本，复制所选 Context 与有效 Compaction 关系，并复用载荷 |
| 3 | `EnqueuePendingMessage` | 必要时先检查 Child 未结束数量上限。创建 Message，分配 `pending_seq`，写 PendingMessage，并按 §6.1 创建、复用或恢复 Run。Broadcast 冻结接收集合并共享一个 Message |
| 4 | `EditContextEntry` | 编辑未锁定 Context 并递增 Context 版本号。锁定范围必须从 Compaction 前的位置 Fork |

#### 5. `CreateSubagent`

- 条件：Create Call 为 `EXECUTING`，且 depth、role 和未结束数量上限有效。LLM Create 使用调用 Agent 当前 Step 快照。Direct Create 使用事务开始时目标 Parent Agent 快照。
- 动作：系统根据 Parent 快照、Create Call Policy 和 Child 配置确定 Child Agent 的最大执行范围。成功时，系统创建 Agent、唯一 Session、`READY` Run 和 Context 初始内容。如果 `inherit_full_context=true`，系统按 `pending_seq` 把已提交的 Parent PendingMessage 冻结为 Child ContextEntry，并保留来源、信任等级、生成者和内容来源记录。Parent 队列不得改变。
- 结果：成功时，系统完成 Create Call，并返回 `child_agent_id/run_id`。任何校验失败都不得留下部分对象。失败时，系统也必须终结 Create Call。两种结果都必须生成安全 Result。LLM-owned Call 还必须生成 PreparedResult，并调用 `FinalizeStepIfLastCall`。

| # | 事务 | 同一事务中的变更 |
|---|---|---|
| 6 | `BeginStep` | 要求 `Run=READY + scheduling_state=ACTIVE`。记录事务开始时最大的 PendingMessage 序号，取得 Subagent 槽，按序消费消息，解析 Agent 版本与 Child 最大执行范围，保存 Step 快照，并置 `Step=MODEL_RUNNING + Run=RUNNING` |

#### 7. `CommitModelOutput`

- 条件：Run/Step 版本号 CAS 匹配，且当前 Step 为 `MODEL_RUNNING`。
- 动作：系统在同一事务中提交 Assistant、全部 Request、Call、`call_ordinal` 和 Postprocess 版本，并释放 Model 槽。如果模型声明 Call，系统先设置 `Step=WAITING_CALLS + Run=WAITING`。
- 结果：零 Call 时，系统按 PendingMessage 把 Run 置为 `READY` 或 `COMPLETED`。每个非法或被规则直接拒绝的 Call 都进入终态，并在同一事务生成安全 Result 和 PreparedResult。全部 Call 完成初始判定后，事务调用一次 `FinalizeStepIfLastCall`。

| # | 事务 | 同一事务中的变更 |
|---|---|---|
| 8 | `CreateDirectCall` | 按客户端请求键创建或重放。首次保存解析前摘要。成功后保存稳定摘要、Definition、目标和快照。失败时写 `FAILED` 与安全 Result。重放不得重新解析或派发 |

#### 9. `AdvanceCallGate`

- 条件：只推进 LLM-owned Call。Review、用户确认和到期处理必须匹配 Call ID、摘要值、预期状态和版本号。
- 动作：`allowed/approved` 进入 `READY`。如果待复核请求发生变化、受到不可信内容影响、信息不足或 Review 的所有 Provider 都失败，Call 进入 `WAITING_USER`。硬规则拒绝、`denied/rejected` 或 deny mode 使 Call 进入 `DENIED`。到期的 Call 进入 `EXPIRED`。
- 结果：`DENIED` 和 `EXPIRED` 分支在同一事务生成安全 Result 和 PreparedResult，并调用 `FinalizeStepIfLastCall`。每次执行前检查都追加安全审计。

#### 10. `StartCallExecution`

- 条件：Call 为 `READY`。事务复核请求、目标、配置、取消状态和版本号。LLM Call 还要求 `Run=WAITING + current Step + Step=WAITING_CALLS + scheduling_state=ACTIVE`。
- 动作：暂停或缺少 Subagent 槽时，Call 保持 `READY`。待复核请求发生变化或新增内容受到不可信输入影响时，Call 进入 `WAITING_USER`。硬规则拒绝时，Call 进入 `DENIED`。Definition、目标、凭据或运行资源不可用时，Call 进入 `FAILED`。
- 结果：`DENIED` 和 `FAILED` 分支生成安全 Result。LLM-owned Call 还在同一事务生成 PreparedResult，并调用 `FinalizeStepIfLastCall`。全部复核通过后，唯一的 `READY -> EXECUTING` CAS 获胜者可以派发。

#### 11. `CompleteCall`

- 条件：Call 仍为 `EXECUTING`。完成结果必须匹配 Call 版本号。
- 动作：系统写入不可逆的 Call/Result 终态。LLM Call 创建或复用 PreparedResult。Direct Call 只保存 Raw Result。
- 结果：LLM-owned Call 在同一事务调用 `FinalizeStepIfLastCall`。Subagent Run 没有其他执行中请求时释放并发槽。事务追加 Capability 终态审计。

| # | 事务 | 同一事务中的变更 |
|---|---|---|
| 12 | `RecordLateResult` | 对终态 Call 按 `(call_id, late=true)` 保存首个 late Result。按 Runtime 配置决定是否保留 Raw Content，并释放残留执行槽。不得生成 PreparedResult、运行 Finalizer 或恢复状态 |
| 13 | `FailStepAndRun` | 用 CAS 在同一事务中写入 `Step=FAILED`、`Run=FAILED` 和安全错误，并释放 Model 槽 |
| 14 | `IncludeResult` | 仅接受同一来源 Session 的用户非 late Result。用当前 Postprocess 版本复用 PreparedResult，追加 ContextEntry，不创建或恢复 Run |
| 15 | `CommitCompaction` | 用 Session/Agent 版本号 CAS 校验截止位置和摘要值。创建 Compaction 与 ContextEntry，更新 `last_compaction_id/context_revision`，并在 Root 当前生效的集合或 Child 最大执行范围内刷新可用 Capability 集合 |
| 16 | `RefreshAgentExposure` | 用户用 Agent 版本号 CAS 更新 `capability_snapshot_id`。Child 同时替换最大执行范围。既有 Step/Call 保留旧快照 |
| 17 | `RetryRun` | 仅接受终态 Run 和 Session 版本号。Child 先检查未结束数量上限。创建新的 `READY` Run，保留旧记录，不修改 Parent/Child |
| 18 | `SetSchedulingState` | 对非终态 Run 用 CAS 设置 `ACTIVE` 或 `PAUSED`。暂停在下一个调度点生效。Resume 从原业务状态继续 |
| 19 | `CancelRun` | 用 CAS 终结目标 Run、当前 Step 和所属非终态 Call。必要时设置 `outcome_unknown=true`。系统拒绝迟到的 Assistant，并把迟到的 Result 交给 `RecordLateResult` |
| 20 | `CancelDirectCall` | 仅取消 `step_id IS NULL` 的非终态 Call。必要时设置 `outcome_unknown=true`，提交后触发 cancellation token |
| 21 | `RecoverInterruptedWork` | 派发前在一个事务中中断受 `MODEL_RUNNING` 或 `READY/PENDING_REVIEW/EXECUTING` Call 影响的 Run、Step 和 sibling Call。处理范围不扩大到 Parent |
| 22 | `RecoverStandaloneCalls` | 派发前把不属于 Run 的 `READY/EXECUTING` Direct Call 置为 `INTERRUPTED`。执行中且可能有副作用时设置 `outcome_unknown=true` |

状态事务提交后，In-memory Event Bus 才能通知 UI。如果事件丢失，UI 必须重新读取 Snapshot 中的已提交状态。

### 8.3 存储策略

- SQLite WAL 使用单写入队列。每项可变数据只能由一个表或列确定其当前值。
- Content Store 持久保存全部正文。小内容使用 `inline_bytes`。大内容和 Artifact 使用指向托管不可变对象的 `file_path`。二者互斥。
- 摘要值与字节长度的唯一索引负责去重。机器 JSON、Schema 和参数使用稳定编码。用户文本和二进制保留原始字节。
- 业务表、Prompt manifest、UI 状态和日志只保存对象 ID 或 Content ID。
- 系统不维护同步 `ref_count`。系统定期扫描引用关系，并在宽限期后清理无引用的 Content 和 Message。
- Streaming token、进度、心跳和临时 Provider/Review 错误只能保存在内存中。系统只把最终状态和按顺序尝试 Provider 的结果写盘。
- SecurityAuditEvent 持久保存，但不含凭据、原始 secret、完整 Prompt 或完整 Result。普通操作日志可以批量写入并轮转，也可以关闭。
- 运行时内存、WAL、网络序列化和用户备份可以产生副本，但这些副本不得决定当前业务状态。

### 8.4 异常恢复

系统启动时必须先完成 `RecoverInterruptedWork`、`RecoverStandaloneCalls` 和到期 Approval 处理。完成前，系统不得派发新工作。

- `MODEL_RUNNING` Step 及其 Run 和非终态 sibling Call 一起进入 `INTERRUPTED`。
- Run-owned `READY`、`PENDING_REVIEW` 和 `EXECUTING` Call 使所属 Step/Run 和 sibling Call 一起中断。
- 原状态为 `EXECUTING` 且可能产生副作用时，设置 `outcome_unknown=true`。`READY` 不设置。
- 仅等待尚未到期 `WAITING_USER` 的 Run 保持等待。到期 Call 通过 `AdvanceCallGate` 进入 `EXPIRED`。
- 普通 `READY` Run、PendingMessage 和因并发限制保持 `READY` 的 Subagent 不变。该规则不适用于 `Call.status=READY`。
- 系统按 Run 独立提交恢复事务，不沿 Parent 关系扩张。如果事务失败，SQLite 整体回滚，并在下次启动时重试。
- Retry 和终态后的新消息都创建新 Run。standalone Direct Call 需要新的 request key 才能重试。

## 9. Access Server 如何认证和限制请求

- loopback 之外的连接必须使用 TLS，或位于可信 TLS 终止代理后。
- 在代理模式下，后端只能绑定 loopback/本地 IPC，或只接受允许列表中的代理地址。系统只能信任该通道的 Forwarded headers。
- Web UI 使用安全认证 Session。Cookie 必须设置 `HttpOnly` 和 `SameSite=Strict`。TLS Origin 还必须设置 `Secure`。所有状态修改都执行 Origin 校验和 CSRF token 校验。
- loopback HTTP 只能使用 host-only Cookie。服务必须只绑定 loopback，且不得同时向 LAN 暴露该 HTTP 入口。
- Access Server 必须在认证和重新认证后轮换 Session ID。Session 的空闲期限为 12 小时，绝对期限为 7 天。任一期限到达后，用户都必须重新认证。
- CLI 和其他进程使用可撤销配对 Token。系统只把 Token hash/verifier 保存到 OS keystore 支持的本地安全存储。明文只显示一次，不得进入 URL、日志或 Context。
- 配对 Token 的期限为 30 天。撤销必须在下一次请求生效，不得依赖缓存自然过期。
- SSE 和定期查询使用相同认证。断线后，客户端必须读取 Snapshot。系统不补发断线期间遗漏的事件。
- 认证成功后，用户可以操作整个实例。系统不再按 Agent、Run 或 Call 分别检查权限。
- Access Server 拒绝未认证请求、来源伪造和跨 Origin 状态修改。认证成功与失败，以及配对 Token 创建与撤销，都必须持久写入 SecurityAuditEvent。任何审计都不得保存 Token 明文。

Lens 不防御认证用户、具有相同 OS 权限的恶意软件、管理员或物理访问。Lens 主要防止 Prompt Injection 扩大权限、插件误用、凭据泄漏、未经批准发送数据、写入工作区之外和占用过多资源。本地审计不能证明管理员没有修改记录。

## 10. 必须始终成立的规则

| ID | 必须成立 |
|---|---|
| I1 | 只有可信入口能生成 `source=user` 或 `source=llm`。Direct Call 仍受 Schema、目标和 Runtime 配置约束。LLM 只能执行结构化 Capability Call |
| I2 | 分类不可靠或 `review_route` 中的所有 Provider 都失败时产生 `ask`。每次尝试的 Provider 都必须获准处理待复核请求中的数据。系统必须在发送数据前拒绝未获准的 Provider。`deny` 模式拒绝。Review 只返回 `allowed` 或 `denied`。只有不依赖受不可信内容影响的数据且摘要值未变的待复核请求可以获得允许。到期进入 `EXPIRED` |
| I3 | Adapter 输出先过 Capture Guard。外部 Result 进入 Prompt 前必须成为 PreparedResult。Direct Result 只 Include 到来源 Session。Include、后处理和 Compaction 不提升信任 |
| I4 | 新输入不改变已经发送给模型且尚未返回的 Prompt。PendingMessage 由下一 `BeginStep` 按 FIFO 消费。`READY` 复用 Run，终态后创建新 Run |
| I5 | Call 先持久化，再 Review 或执行。`CommitModelOutput` 在同一事务中提交 Assistant 和全部 Call。LLM-owned Call 正常结束时，必须在同一事务生成安全 Result 和 PreparedResult，并运行 Finalizer。Cancel、Fail 和 Recovery 不运行 Finalizer |
| I6 | 正在执行的 Call 异常终止后不自动重试。Recovery、Cancel 和 late Result 的处理范围不扩大到 Parent，不恢复终态，也不写 Context。副作用不明时设置 `outcome_unknown=true`，并显示“可能已经执行” |
| I7 | 可复用凭据不进入 Prompt、普通日志、Result 正文或不可信 Worker。Credential Broker 只为一项请求代加凭据。`direct_secret_delivery` 必须逐次 `ask`，并显示专用风险警告。主动内容不在认证 Origin 执行 |
| I8 | 当前生效的版本必须明确。Agent 使用稳定 `agent_resource_id`。Step/Call 使用实际快照。Child 不得超出 Parent 快照、Delegation Policy 和 Child 配置共同允许的范围 |
| I9 | Subagent 默认深度为 2，并发数为 5，全局最多有 10 个未结束的 Subagent，每个 Root tree 最多有 5 个。Create、终态 Child Enqueue 和 Retry 必须在同一事务中检查未结束数量上限。完整 Context 继承按 `pending_seq` 冻结已提交的 Parent PendingMessage，但不消费 Parent 队列。Parent/Child 后续只通过 PendingMessage 通信 |
| I10 | PreparedResult 与 Context 无关且不可变。持久正文只保存一份。去重不合并 role、trust、内容来源记录或生命周期。Compaction 和可用 Capability 集合刷新使用 CAS |
| I11 | 认证、Token 和关键状态事件必须写 SecurityAuditEvent。事件必须满足对应必填字段。缺失字段或审计失败时，相关状态事务整体回滚。审计只能追加，不驱动业务状态，不保存完整业务事件历史，也不保存凭据或完整敏感正文 |

## 11. 验收条件

| ID | 必测结果 |
|---|---|
| A1 Access | 验证 LAN/Web/Extension 登录、CSRF/Origin、TLS/proxy 和来源伪造拒绝。Cookie 必须满足 `HttpOnly`、`SameSite=Strict` 和 TLS 下 `Secure`。loopback HTTP 使用 host-only Cookie，且不向 LAN 暴露。验证认证和重新认证后轮换 Session ID、12 小时空闲期限、7 天绝对期限、实例级 Root。配对 Token 只存 hash/verifier，明文只显示一次，30 天到期，撤销在下一请求生效。认证成功与失败、Token 创建与撤销都写无明文审计 |
| A2 Direct Call | 验证首次摘要绑定、冻结 Definition/target、重放不重新解析、失败安全 Result、来源 Session Include 和 Include 时使用的 Postprocess 版本 |
| A3 Policy | 覆盖默认 `auto-review`、动态 Access、四种 Approval mode、按顺序尝试 Review Provider、受不可信内容影响的输入、硬规则、`WAITING_USER`、`DENIED`、`EXPIRED` 和审计。每个 Provider 都必须获准处理待复核请求中的数据。未获准 Provider 不得收到数据 |
| A4 配置 | 验证稳定 `agent_resource_id`、当前生效版本、旧 Call 快照、`base_revision + patch_digest`、草稿冲突、可用 Capability 集合和 Child 最大执行范围。LLM Create 必须冻结调用 Agent 当前 Step 快照。Direct Create 必须冻结事务开始时目标 Parent Agent 快照。并发刷新可用 Capability 集合不得改变任一已冻结快照 |
| A5 同一事务中的输出 | 多个或非法 Call 与 Assistant、顺序号、Postprocess 版本、安全 Result 和 PreparedResult 必须在同一事务中提交。CreateSubagent 失败、非法 Call 和执行前终态分支都必须结束所属 Step。并行结果按顺序号一次写入 Context。失败只终结当前 Run |
| A6 Context | 覆盖 Enqueue/Finalize 两种顺序、Run 复用、暂停竞争、非法 Provider 格式、Compaction 锁定、CAS 和 pre-Compaction fork |
| A7 Worker | 验证 Shell/Skill/插件隔离，以及文件、最终网络目标和资源限制。Credential Broker 只能为一项请求代加凭据。测试直接读取、Base64、分片、哈希、Artifact 和允许连接等数据外泄方式。`direct_secret_delivery` 必须逐次 `ask`，并显示专用原始 secret 风险警告。主动内容必须隔离 |
| A8 Recovery | 新派发等待恢复与到期处理。验证 Parent/Child 不传播、Cancel/late 竞争、迟到 Assistant、`outcome_unknown` 和审计。UI 与 Snapshot 必须把 `outcome_unknown=true` 显示为“可能已经执行” |
| A9 存储 | 验证不逐 token 写盘、Snapshot 重连、Content 去重、只有 Call.status 决定终态、Artifact producer 三选一、PreparedResult 复用和重复 Include |
| A10 生命周期 | `CreateAgent` 不创建空 Run。`subagent_create` 在同一事务中创建 Child 全套记录并立即完成 Create Call。Child 继续执行时不修改 Parent |
| A11 限制 | 验证深度 0-2、每 Run 一个槽、并发等待、在同一事务中拒绝全局第 11 个和每个 tree 第 6 个未结束 Child，以及限制降低后的行为 |
| A12 通信 | 验证 `pending_seq`、输入是否受不可信内容影响、生成者、Root broadcast 拒绝、广播 Content 复用，以及 Direct send/broadcast 的来源规则 |
| A13 审计 | 验证认证成功与失败、配对 Token 创建与撤销，以及全部关键状态事件。每类事件都必须包含 §8.1 定义的必填字段。字段缺失或审计写入失败时，相关状态事务必须回滚。验证审计只能追加、不含 Token 明文和敏感正文、不用于生成查询状态，并说明管理员仍可修改本地记录 |

A1-A13 全部通过后，本文才能作为 Lens 二级架构的实现依据。
