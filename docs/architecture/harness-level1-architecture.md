<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# Lens Harness 一级架构

状态：端到端总览。

Lens 是单用户 Agent Harness。客户端通过 loopback 或 LAN 访问 Lens。Task 组织 Agent。Agent 使用可编辑 Context 调用模型，并通过 Capability 执行 Tool。

v1 发布目标是 Windows 11 x64 和 Linux x64。

## 阅读指南

本文回答六个问题：

1. 客户端如何进入 Lens。
2. 配置和插件如何改变 Harness。
3. Task、Agent 和 Subagent 如何组织。
4. Context、Fork 和 Compaction 如何工作。
5. Tool Call 如何实时解析和有序并发。
6. Result、事件和恢复如何工作。

行为边界见 [Level 2 架构](./harness-level2-architecture.md)。实现细节见 [Level 3 架构](./harness-level3-architecture.md)。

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

## 2. 配置、插件和 Capability

`config/lens.jsonc` 是 Harness 配置来源。用户可以通过 UI 修改配置。Agent 可以按照配置 Skill 直接修改文件。

Provider 通过 AI SDK npm 包接入。核心包括 `@ai-sdk/openai-compatible`、`@ai-sdk/openai` 和 `@ai-sdk/anthropic`。模型使用 `provider/model` 引用，第一个 `/` 分隔 Provider ID。`default`、`compactor` 和 `auto-review` Model Role 都走相同 Model Gateway。

v1 只保留外部 `TokenizerPort` 和配置占位，不启动 tokenizer 程序。Tokenizer 不可用时，Runtime 明确标记 token 预算未验证，并使用确定性 byte 规则选择 Preserved Segment。

```mermaid
flowchart LR
    FILE["config/lens.jsonc"] --> CONFIG["Config Runtime"]
    UI["UI"] --> FILE
    AGENT["Agent + Config Skill"] --> FILE
    CONFIG --> POLICY["Policy"]
    CONFIG --> MODEL["Model defaults"]
    CONFIG --> ASSIGN["Capability assignment"]
    PLUGIN["Harness Plugin"] --> HARNESS["Harness Ports"]
    PLUGIN --> REGISTRY["Capability Registry"]
```

Config Runtime 只应用完整且合法的文件。非法变化不会替换最后一次有效配置。

Policy、模型默认值和分配规则可以热加载。监听地址、TLS、数据库路径和插件代码需要重启。

插件可以修改 Harness 模块、Route、UI、migration 和 Capability。插件注册的 Capability 可以自动分配给新 Agent。

既有 Agent 的 Tool、MCP、Function、Skill、LSP 和 Command Assignment 不自动变化。用户必须在 Agent 空闲时手动刷新。

每个 Agent 使用三层 Capability 集合：Assigned Capabilities 是用户允许的全集，Loaded Capabilities 是已经加载的子集，Attempt Schema Manifest 是本次模型请求真正发送的有序 Capability Definition 输入，包含各 Definition 的 Callable Schema 和/或完整 instruction surface。`capability_search` 始终可用，用轻量 Catalog 发现按需 Capability；新加载的 Definition 从下一次模型请求开始生效。Manifest 在 ModelAttempt 创建时相对于当时的 Loaded 和 Assigned 快照验证，之后保持不变。

## 3. Task 与 Agent

一个 Task 可以包含多个 Root Agent。每个 Agent 也可以包含多个 Subagent。

```mermaid
flowchart TD
    TASK["Task"] --> ROOT_A["Agent A<br/>parent_agent_id = null"]
    TASK --> ROOT_B["Agent B<br/>parent_agent_id = null"]
    ROOT_A --> CHILD_A["Agent C<br/>parent_agent_id = Agent A"]
    ROOT_A --> CHILD_B["Agent D<br/>parent_agent_id = Agent A"]
```

Root Agent 和 Subagent 使用相同的 Agent、Session、Run、Step 和 Call 实现。系统只通过 `parent_agent_id` 和生成的 `is_subagent` 判断关系。

`subagent_list` 是查询结果。数据库不重复保存该列表。

每个 Agent 独立管理 Run。Parent 的完成、失败或取消不会自动结束 Child。

## 4. Subagent Tool

Agent 使用三个结构化 Tool：

- `subagent_create`
- `subagent_message`
- `subagent_broadcast`

`subagent_message` 为目标 Agent 创建新的 Message 和 PendingMessage。

`subagent_broadcast` 为每个目标复制 Message 正文。不同 Agent 不共享 Message。

`subagent_create.fork_context` 有三种值：

| 值 | 初始 Context |
|---|---|
| `full` | 复制 Parent 当前有效 Context |
| `compact` | 生成分级投影，压缩较旧前缀，再复制摘要和近期完整片段 |
| `none` | 只使用 Child 配置和初始消息 |

连续的 compact 创建可以复用同一次压缩输出。每个 Child 仍保存自己的摘要和近期 Message 副本。Result 和 Artifact 保留引用。

## 5. Context、Compaction 与 Fork

Context 支持追加、编辑、Override、重排、Compaction 和 Fork。未锁定 Message 可以直接编辑；Result、Artifact 和 Tool 事实保持原样，用户可以通过稳定 selector 对完整 TurnGroup、单个 ContextItem、Assistant part 或 Call 设置 ContextOverride，改变后续模型看到的内容。每次成功修改递增 `context_revision`，不影响已经派发的 ModelAttempt。

Context Builder 从最新项向上扫描。遇到最近一个 Compaction ContextItem 时停止。没有 Compaction 时，它扫描到第一项。

```text
older history
    [Message]
    [Message]
    [Compaction]  <- Context Build 在这里停止
    [Message]
    [Result]
    [Message]     <- 从最新项开始向上扫描
```

Context Builder 先应用 ContextOverride，再依次应用 Tool Result Budget、`snip`、`microcompact` 和 Context Collapse。这四层只生成临时模型输入。它们不修改 Message、Result、Artifact、ContextItem 或 Call。用户可以重置用于稳定投影的 Projection Decision。

同一 Assistant response 的 text、thinking、全部 Tool Call 和 Result 是不可拆分的 TurnGroup。完整 Compaction 只总结较旧前缀，并保留近期完整 TurnGroup。摘要作为普通 ContextItem 和 Message 正文保存。Lens 不维护独立 Compaction 状态机。用户可以在合法 TurnGroup 边界执行 `compact_before(pivot)`。

每次 Context Build 都生成 Context Budget Plan，为输出和安全余量预留窗口，再决定继续、投影、压缩或拒绝。该计划负责硬上限，不替代 Automatic Compaction 的 90% 触发合同。

上一模型请求的可靠 usage 达到上下文窗口 90% 时，Lens 在下一次 `BeginStep` 前判断 Automatic Compaction。Tokenizer 可用时，Lens 先生成四层投影，并只在投影后仍达到 90% 时执行完整 Compaction。Tokenizer 不可用时，Lens 根据可靠 Provider usage 直接执行完整 Compaction。usage 缺失时，Lens 不猜测。

Automatic Compaction 失败时，当前 `READY` Run 进入 `FAILED + COMPACTION_FAILED`。PendingMessage、Run 目标 Message 和 Step pending 标记保持不变。用户修改 Compactor 或 Provider 配置后，显式创建新 Run 重试。系统不自动重试。

Provider 可以在输出任何内容前拒绝过长 Prompt。此时 Lens 可以为该 Step 执行一次 Reactive Compaction，并创建新的 ModelAttempt 重试模型请求。Lens 不重试 Call。媒体大小错误直接终结 Step。

最近 Compaction 之前的项在当前 Agent 中不能编辑。用户可以从更早位置 Fork。Fork 创建同一 Task 中的新 Agent 和新 Session。

Fork 复制 Message、ContextItem 和适用的 ContextOverride。Result 和 Artifact 继续引用原记录或原文件。

Prompt 按稳定核心、项目/Agent 指令、Catalog、已加载 Capability、动态环境、有效 Context 和本轮输入分段并稳定序列化。Provider Cache 只为这些已构造段添加缓存提示；它不保存业务事实，也不限制用户编辑 Context。

## 6. 消息与 Step

用户消息和 Agent 消息先进入 PendingMessage。

```mermaid
flowchart LR
    INPUT["User or Agent Message"] --> PENDING["PendingMessage"]
    PENDING --> BEGIN["BeginStep"]
    BEGIN --> CONTEXT["Effective Context"]
    CONTEXT --> PROJECTION["Override + budget + projection"]
    PROJECTION --> ATTEMPT["ModelAttempt"]
    ATTEMPT --> MODEL["Model stream"]
```

`BeginStep` 只消费事务开始时已经存在的 PendingMessage。模型流开始后到达的新消息进入下一 Step。Step 是逻辑轮次；retry、fallback 或 Reactive Compaction retry 各自创建新的不可变 ModelAttempt。

因此，新消息不会改变已经发送的模型输入。

## 7. 实时 Tool Call

Model Gateway 流式接收 Provider 输出。所有事件绑定 `attempt_id`，旧 Attempt 的迟到事件只能进入诊断。普通文本只发送 UI delta。当前 Attempt Schema Manifest 中的完整 `tool_use` block 才能创建 Call。

```mermaid
flowchart LR
    STREAM["Model stream"] --> BLOCK["Complete tool_use block"]
    BLOCK --> PARSE["Parse + Schema"]
    PARSE --> POLICY["Current Policy"]
    POLICY --> CLAIMS["Resource claims"]
    CLAIMS --> PARTITION["Ordered partition"]
    PARTITION -->|allowed| EXECUTE["Adapter / Worker"]
    PARTITION -->|auto_approve| REVIEW["WAITING_REVIEW + Auto Review"]
    PARTITION -->|ask| WAIT_USER["WAITING_USER"]
    REVIEW -->|approve| EXECUTE
    REVIEW -->|escalate or fail| WAIT_USER
    WAIT_USER -->|user approves| EXECUTE
```

Provider Adapter 按 LLM Tool choice 逻辑顺序分配稳定 ordinal。较晚 block 先完成时只缓冲该 block。前序 ordinal 已提交或记为不完整后，后续完整 block 立即进入 Policy 和 Scheduler。它不等待整个模型响应结束。

Provider 只有在尚未返回任何模型内容且没有 Call 时才能按配置 retry 或 fallback。收到 text、thinking 或 Tool part 后不得透明重试。失败 Attempt 已经创建 Call 时，Lens 会在这些 Call 终结后追加 Failed Attempt Side-Effect Ledger，使后续 Context 明确看到成功、失败和 `outcome_unknown` 副作用。

Policy 使用一个互斥值：

- `read_only`
- `workspace_write`
- `external`
- `ask`
- `auto_approve`

无法判断 Effect Scope 时，系统使用 `full`。已经判定的 Call 不受后续 Policy 热加载影响。

`auto_approve` 不直接通过 Call。Store 先创建 `WAITING_REVIEW` Call 和 Auto Review ModelAttempt。Auto Review 只有明确返回 `approve` 才把 Call 改为 `QUEUED`。其他结果进入 `WAITING_USER`。

配置界面把五个 Policy 显示为互斥选项。每个 Capability 只保存一个 `policy` 值。预设名称只标识一组映射，不隐含权限。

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
WAITING_REVIEW -> QUEUED -> EXECUTING -> COMPLETED -> YIELDED
               -> WAITING_USER -> QUEUED
WAITING_USER -> QUEUED -> EXECUTING -> COMPLETED -> YIELDED
```

Result 可以乱序完成，但必须按 `call_ordinal` 回传模型。

## 9. Result 与 Artifact

每个 Call 只保存一个规范化 Result。Lens 不同时保存 Raw Result 和 PreparedResult。

```mermaid
flowchart LR
    OUTPUT["Adapter output"] --> NORMALIZE["Result normalizer"]
    NORMALIZE --> RESULT["One Result"]
    NORMALIZE --> ARTIFACT["Artifact files"]
    RESULT --> CONTEXT["ContextItem reference"]
    ARTIFACT --> CONTEXT
```

大内容写入 Artifact。Result 和 Artifact 可以被多个 Agent 引用。Message 不能跨 Agent 共享。

## 10. 状态、事件与恢复

SQLite 已提交状态是业务事实。RuntimeEvent 只用于实时通知。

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

模型流失败时，Runtime 保留已完成 Result，终结该 Attempt 的其他 Call，并在存在 Call 时写入副作用账本。Server 重启时，Recovery 把丢失执行上下文的 ModelAttempt、Step、Run 和 Call 标为中断或取消。已经进入 `EXECUTING` 的 Call 不自动重试。副作用不明时，Call 设置 `outcome_unknown=true`。

Server shutdown 先停止 ingress 和新派发，再发送取消并等待宽限期。宽限期后，Store 只提交可以确认的终态。无法确认的对象保持非终态，并由下次 Recovery 处理。Lens 不实现进程级单实例互斥。

## 完整路径

```mermaid
flowchart LR
    CLIENT["Client"] --> ACCESS["Access + pair file"]
    ACCESS --> TASK["Task / Agent"]
    TASK --> PENDING["PendingMessage"]
    PENDING --> CONTEXT["Override + Context Build"]
    CONTEXT --> ATTEMPT["Budget + schemas + ModelAttempt"]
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
