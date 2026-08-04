<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# Lens Harness 一级架构

状态：端到端总览。

Lens 是单用户 Agent Harness。客户端通过 loopback 或 LAN 访问 Lens。Task 组织 Agent。Agent 使用可编辑 Context 调用模型，并通过 Capability 执行 Tool。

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

`lens.jsonc` 是 Harness 配置来源。用户可以通过 UI 修改配置。Agent 可以按照配置 Skill 直接修改文件。

```mermaid
flowchart LR
    FILE["lens.jsonc"] --> CONFIG["Config Runtime"]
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

既有 Agent 的 Tool、MCP、Function、Skill、LSP 和 Command 不自动变化。用户必须手动刷新。

## 3. Task 与 Agent

一个 Task 可以包含多个 Root Agent。每个 Agent 也可以包含多个 Child Agent。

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
| `compact` | 先压缩 Parent 当前有效 Context，再复制压缩正文 |
| `none` | 只使用 Child 配置和初始消息 |

连续的 compact 创建可以复用同一次压缩输出。每个 Child 仍保存自己的正文副本。

## 5. Context、Compaction 与 Fork

Context 支持追加、编辑、重排、Compaction 和 Fork。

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

Compaction 是历史中的普通 ContextItem 和 Message 正文。Lens 不维护独立 Compaction 状态机。

最近 Compaction 之前的项在当前 Agent 中不能编辑。用户可以从更早位置 Fork。Fork 创建同一 Task 中的新 Agent 和新 Session。

Fork 复制 Message 和 ContextItem。Result 和 Artifact 继续引用原记录或原文件。

## 6. 消息与 Step

用户消息和 Agent 消息先进入 PendingMessage。

```mermaid
flowchart LR
    INPUT["User or Agent Message"] --> PENDING["PendingMessage"]
    PENDING --> BEGIN["BeginStep"]
    BEGIN --> CONTEXT["Context Build"]
    CONTEXT --> MODEL["Model stream"]
```

`BeginStep` 只消费事务开始时已经存在的 PendingMessage。模型流开始后到达的新消息进入下一 Step。

因此，新消息不会改变已经发送的模型输入。

## 7. 实时 Tool Call

Model Gateway 流式接收 Provider 输出。普通文本只发送 UI delta。完整 `tool_use` block 才能创建 Call。

```mermaid
flowchart LR
    STREAM["Model stream"] --> BLOCK["Complete tool_use block"]
    BLOCK --> PARSE["Parse + Schema"]
    PARSE --> POLICY["Current Policy"]
    POLICY --> CLAIMS["Resource claims"]
    CLAIMS --> PARTITION["Ordered partition"]
    PARTITION --> EXECUTE["Adapter / Worker"]
```

Call 在完整 Tool block 到达后立即进入 Policy 和 Scheduler。它不等待整个模型响应结束。

Policy 使用一个互斥值：

- `read_only`
- `workspace_write`
- `external`
- `ask`
- `auto_approve`

无法判断 Effect Scope 时，系统使用 `full`。已经判定的 Call 不受后续 Policy 热加载影响。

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

事件不持久化，也不补发。客户端重连后重新读取 Snapshot。事件和日志的最终合同仍待确定。

模型流失败时，Runtime 保留已完成 Result，并终结该 Step 的其他 Call。Server 重启时，Recovery 把丢失执行上下文的对象标为中断或取消。已经进入 `EXECUTING` 的 Call 不自动重试。副作用不明时，Call 设置 `outcome_unknown=true`。

## 完整路径

```mermaid
flowchart LR
    CLIENT["Client"] --> ACCESS["Access + pair file"]
    ACCESS --> TASK["Task / Agent"]
    TASK --> PENDING["PendingMessage"]
    PENDING --> CONTEXT["Context Build"]
    CONTEXT --> MODEL["Model stream"]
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
