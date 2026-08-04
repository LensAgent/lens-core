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

**Agent Capability 暴露集合**：当前 Agent 可向模型提供的 Capability Definition。配置、插件或环境变化不会自动修改既有 Agent。用户只能在 Agent 空闲时刷新。

## Task 与 Agent

**Task**：Agent 的容器。一个 Task 可以有多个 Root Agent。

**Agent**：Lens 管理的执行主体。Root Agent 和 Subagent 使用同一个实体和状态机。

**Root Agent**：`parent_agent_id=null` 的 Agent。

**Subagent**：`parent_agent_id` 指向同一 Task 中 Parent 的 Agent。

**`is_subagent`**：从 `parent_agent_id` 生成的只读值。它不得独立持久化或修改。

**`subagent_list`**：Snapshot 中按 `task_id + parent_agent_id` 查询生成的直接 Child 列表。

**AgentSession**：每个 Agent 唯一的 Session。它保存当前 Run、PendingMessage 顺序、Context 顺序和 Context revision。

**Run**：Agent 的一次连续执行。每个 AgentSession 最多有一个非终态 Run。

**Step**：Run 中的一次模型流以及该模型流生成的 Call。

**PendingMessage**：下一次 `BeginStep` 按 FIFO 消费的消息。所有入队路径都会创建或复用目标 Agent 的 `READY` Run。

## Subagent Tool

**`subagent_create`**：创建 Child。它接受 `fork_context=full|compact|none`、`model`、`model_reasoning_effort` 和初始内容。

**`fork_context=full`**：复制 Parent 当前有效 Context。Message 和 Compaction 创建副本。Result 和 Artifact 保留引用。

**`fork_context=compact`**：先构造 Parent 当前有效 Context，再执行 Compaction。相同 Context revision、高水位、模型和配置使用 single-flight。每个 Child 保存自己的压缩正文副本。

**`fork_context=none`**：不复制 Parent Context。Child 只取得系统配置和显式初始内容。`initial_prompt` 和 `initial_message` 至少有一项必须非空。

**`subagent_message`**：向同一 Task 中的指定 Subagent 发送 PendingMessage。目标保存独立 Message 正文。

**`subagent_broadcast`**：Root 向全部直接 Child 发送消息。Subagent 向 Parent 和全部兄弟 Agent 发送消息，并排除自己。每个目标保存正文副本。

## Context

**ContextItem**：AgentSession 中的有序项。类型为 `message`、`result`、`artifact` 或 `compaction`。

**有效 Context**：从最近 Compaction 到最新项的可见范围。没有 Compaction 时，范围从第一项开始。

**Context Build**：Context Builder 从最新项向前扫描到最近 Compaction 或第一项，再按正序构造模型输入。

**Compaction**：保存为普通 `kind=compaction` ContextItem 的压缩正文。它没有独立状态机或当前指针。

**锁定范围**：最近 Compaction 之前的 ContextItem。原 AgentSession 不能编辑或重排该范围。

**Context Fork**：从指定 ContextItem 向前复制到新 AgentSession。Message 和 Compaction 映射为新副本。Result 和 Artifact 保留引用。新 Session 可以独立编辑复制内容。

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

**Recovery**：Server 启动时终结中断对象的过程。执行中的 Call 形成 `COMPLETED + outcome=interrupted` Result。相关 Step 和 Run 进入 `INTERRUPTED`。系统不自动重试。

## 核心关系

```text
Task 1 -- N Agent
Agent 0..1 parent -- N direct child Agent
Agent 1 -- 1 AgentSession
AgentSession 1 -- N Run
Run 1 -- N Step
Step 1 -- N LLM-owned Call
Call 1 -- 0..1 Result
AgentSession 1 -- N ContextItem
AgentSession 1 -- N PendingMessage
```

## 命名规则

- 使用 `Task`，不要使用 `Thread`、`Plan` 或 `Conversation` 指代同一对象。
- 使用 `AgentSession` 指代 Agent 的唯一 Session。Access 不存在登录 Session。
- 使用 `Root Agent` 和 `Subagent` 描述关系，不要把它们写成两种实体。
- 使用 `ContextItem`，不要使用旧术语 `ContextEntry`。
- 使用 `Result`，不要使用 `Raw Result` 或 `PreparedResult`。
- 使用 `Policy`，不要引入独立 `Review` 或 `Approval mode`。
- 使用 `RuntimeEvent` 表示临时通知。不要把它描述为状态或可回放历史。
