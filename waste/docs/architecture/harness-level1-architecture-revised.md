# Lens Harness 一级架构

状态：与二级架构的约束一致。

Lens 是在单台设备上为一个用户运行的 Agent 执行系统（Agent Harness）。认证用户可以管理整个实例。

## 阅读指南

本文回答四个问题：请求如何进入 Lens，Agent 如何执行任务，系统如何检查 Capability Call，以及系统在哪里保存状态和结果。

建议按以下顺序阅读：

1. 先读“请求入口”，确认用户、客户端、HTTP API 和 Access Server 的关系。
2. 再读“Agent 如何处理消息”，确认消息、Context、Model 和 Subagent 的关系。
3. 再读“调用检查”，确认 `source=user` 和 `source=llm` 的差异。
4. 最后读“Result、保存和通知”，确认哪些数据决定当前状态，哪些通知可以丢失。

| 术语 | 本文含义 |
|---|---|
| SQLite 已提交状态 | SQLite WAL 持久保存的业务状态、关系、快照和 `SecurityAuditEvent` |
| 配置快照 | Step 或 Call 创建时冻结的配置和执行限制 |
| 可信来源 | Access Server 和 Agent Runtime 设置的 `source=user` 或 `source=llm`。其他来源不得设置这些值 |
| PreparedResult | 系统解析、过滤外部 Result 并标记信任后生成的不可变结果 |
| Snapshot | 客户端在断线后重新读取的 SQLite 已提交状态 |

## 1. 请求入口：Access Server 先认证请求

用户通过前端工作台发起请求。前端把请求发送到 HTTP API。Access Server 认证请求，并管理 Session/Token、Origin/CSRF 和 TLS。它还负责标记可信来源。

```mermaid
flowchart LR
    USER["用户"] --> CLIENT["前端工作台"]
    CLIENT --> HTTP["HTTP API<br>REST · SSE · Polling"]
    HTTP --> ACCESS["Access Server<br>认证 · Session / Token · Origin / CSRF · TLS"]
```

该图只表示请求入口。认证用户可以管理整个实例。Access Server 不管理 Agent 状态或 LLM Policy，也不按 Agent、Run 或 Call 分别检查用户权限。

## 2. Agent 如何处理消息：新消息进入下一次 Step

Agent 是 Lens 管理的执行主体。Run 记录 Agent 的一次连续任务，Step 记录其中一次模型请求。Agent Runtime 接收用户消息，以及 Agent、Run 和 Subagent 控制命令。Context Engine 在下一次 `BeginStep` 中按顺序消费 `PendingMessage`。Model Gateway 只能使用 Step 快照中获准处理当前数据的 Provider。

```mermaid
flowchart LR
    ACCESS["Access Server"] --> AGENT["Agent Runtime<br>Agent · Run · Step"]
    AGENT --> CONTEXT["Context Engine<br>PendingMessage · Compaction"]
    CONTEXT --> MODEL["Model Gateway<br>Prompt · Provider route"]
    MODEL --> AGENT
    AGENT <--> SUBAGENT["Subagent Control<br>Create · Send · Broadcast"]
```

新消息不得改变已经发送给模型且尚未返回的 Prompt。下一次 `BeginStep` 才消费新消息。Subagent 使用独立的 Agent、Session 和 Run。Parent 与 Child 各自管理 Run 生命周期。

## 3. 调用检查：先确认来源，再决定是否执行

Call 是 Agent 或用户请求 Lens 执行一次 Capability 的记录。用户发起的 Direct Call 和 Agent 解析出的结构化 LLM Call 都进入 Invocation Runtime。Workspace Registry 提供 Definition、Schema 和版本号。`source=llm` 的 Call 必须经过 Policy、Review 和用户确认。`source=user` 的 Call 不经过这些步骤，但仍受 Definition、Schema、目标和 Runtime 配置约束。

```mermaid
flowchart LR
    USER_CALL["Direct Call<br>source=user"] --> INVOKE["Invocation Runtime<br>Definition · Schema · target"]
    LLM_CALL["Typed Call<br>source=llm"] --> INVOKE
    INVOKE --> REGISTRY["Workspace Registry<br>Definition · Schema · Revision"]
    INVOKE --> POLICY["Policy and Review<br>Access · Approval · Review"]
    POLICY -->|"needs_review"| REVIEW["Independent Review LLM<br>合规 fallback"]
    REVIEW --> POLICY
    POLICY --> EXEC["Execution Runtime<br>Adapter · Worker · Credential Broker"]
```

Access Server 把用户确认提交给 Policy。Policy 的 `denied` 和 `expired` 分支通过 Result Pipeline 生成安全 Result。普通模型文本、请求正文和 Tool Result 不得设置 `source`、`role` 或 `authority`。普通模型文本不得直接触发执行。

## 4. Result、保存和通知

Result 是一次 Call 的输出记录。Execution Runtime 先把输出交给 Result Pipeline。LLM Result 自动生成 `PreparedResult`，然后进入 Context。Context 是模型下一次生成内容时使用的信息集合。Direct Result 默认只交付给用户。用户必须使用来源 Session 和 `result_id` 显式 Include Direct Result。

```mermaid
flowchart LR
    EXEC["Execution Runtime"] --> RESULT["Result Pipeline<br>Capture Guard · Raw Result"]
    RESULT --> DIRECT["Direct Result<br>用户查看"]
    RESULT --> PREP["PreparedResult"]
    PREP --> CONTEXT["Context Engine"]
    INCLUDE["Explicit Include<br>source Session + result_id"] --> PREP
```

Result Pipeline 必须先完成处理，再把 Result 交给 Context。Include 不得创建 Run、恢复暂停或触发模型。

### 4.1 返回结果

Response Delivery 把 Agent 的 Assistant 输出、Direct Result 和 Snapshot 返回给 Access Server。Access Server 再通过 HTTP API、SSE 或定期查询（Polling）把响应交给客户端。

```mermaid
flowchart LR
    AGENT["Agent Runtime"] --> ASSISTANT["Assistant"]
    ASSISTANT --> DELIVERY["Response Delivery"]
    DIRECT["Direct Result"] --> DELIVERY
    DELIVERY --> ACCESS["Access Server"]
    ACCESS --> HTTP["HTTP API"]
    HTTP --> CLIENT["客户端"]
    CLIENT --> USER["用户"]
```

### 4.2 已提交状态与临时通知

```mermaid
flowchart LR
    MODULES["Lens 模块"] --> STATE["SQLite WAL<br>State · Relations · Snapshots · SecurityAuditEvent"]
    CONTEXT["Context Engine"] --> CONTENT["Content Store<br>正文 · Result · Artifact<br>inline XOR file"]
    RESULT["Result Pipeline"] --> CONTENT
    MODULES --> EVENTS["In-memory Event Bus<br>实时通知 · 不 replay"]
    EVENTS --> ACCESS["Access Server"]
```

SQLite WAL 保存已提交的业务状态、关系、快照和 `SecurityAuditEvent`。Access Server 把认证和 Token 审计写入 SQLite。Execution Runtime 把 Capability 终态审计写入 SQLite。Content Store 持久保存正文。In-memory Event Bus 只通知 UI，不保存或补发历史事件。如果事件丢失或客户端断线，客户端必须重新读取 Snapshot。

本架构只使用进程内直接调度和内存通知。客户端以 Snapshot 中的已提交状态为准，并可以重复执行显式 Include。
