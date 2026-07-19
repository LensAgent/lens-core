# Lens

一个把“软件系统工程”内建于软件层的透明编程 Agent。AI 执行，人驾驭，全程透明。

## Language

**Lens**：
产品名。一个以信息为核心的透明编程 Agent，等于**后端核心 + 多形态前端**。两大支柱是驾驭工程 + 透明。
_Avoid_: the agent、the tool（指代产品时统一用 Lens）。

**lens-core**：
Lens 的**后端核心**（本仓库）。TypeScript、跨平台 Windows / Linux / macOS、headless Agent 引擎，产出透明信息（上下文流、决策、追溯），供前端消费。
_Avoid_: backend、服务端（指代本仓库 / 后端核心时用 lens-core）。

**Harness**：
驱动一次模型–工具协作循环的 lens-core 核心概念。
_Avoid_: server、Agent server（服务边界不等同于循环核心）。

**Run**：
一次从任务输入开始，到终止状态结束的 Lens 执行尝试。
_Avoid_: request、session（它们可能只描述通信或模型上下文）。

**Conversation（对话）**：
未来面向用户的连续交互容器，可包含多个 Run，但不等同于一次执行。
_Avoid_: 会话、Session（可能指模型上下文或通信状态）。

**Canonical Event**：
描述 Run 生命周期或中间结果、可以按顺序回放的统一事件记录。
_Avoid_: log（普通日志不一定属于 Run 的可回放事实）。

**Agent**：
拥有独立 Context、压缩、Plan、权限、模型、MCP/tool/skill、事件和 Thread 的执行主体。

**主 Agent / subagent**：
主 Agent 负责当前用户任务；subagent 是独立 Agent 实例，可嵌套并通过结构化命令与主 Agent 协作。

**Project → Task → Thread**：
持久化层级。Project 是工作边界，Task 是用户目标，Thread 是连续对话、事件和 Run 的承载。

**Context（上下文）**：
喂给模型的全部信息，包括文件、检索结果、对话历史、系统提示等。Context 不等同于单轮 prompt。

**Context revision**：
用户对可见 Context 投影的版本化修改。原始事件不变，revision 只影响后续 LLM 调用，默认先作为 runtime overlay。

**Compression**：
在 Context 接近 provider 限制或用户手动触发时生成的结构化摘要。每个 Agent 只允许修改最后一次压缩，原始压缩保留。

**Plan**：
可选的执行工作流。没有 Plan 时仍按权限策略执行并生成最小追溯；有 Plan 时必须先批准。

**Provider**：
只提供 LLM 请求、流式响应和能力声明。Provider 不拥有 Agent loop、权限、工具执行或历史。

**MCP / tool / skill**：
由 Lens 管理的可调用能力。长期架构中，LLM 产生的调用先进入 pending、风险和权限管线。

**Transparency**：
用户能查看有效信息、原始信息、修订关系、调用 payload、返回结果、审批、事件和影响。

**User operability**：
用户可在静态状态查看、修改、禁用、重排和恢复 Lens 管理的信息，并能中断、重试和单独控制 subagent。

**驾驭工程（Engineering Mastery）**：
把需求、设计、决策、验证、追溯和复盘写进软件层，让人保留判断权、AI 承担执行。

**软件层实现软件工程（Software-layer Engineering）**：
把软件系统工程的纪律作为软件的一等能力内建于软件，而不是靠人脑或外部流程维持，使工程过程可执行、可验证、可追溯。

**Access**：
`Read`、`Workspace`、`External`、`Full` 四种访问范围。`External` 包含项目外文件、网络、外部服务和外部进程。

**Risk level**：
`L0` 无副作用、`L1` 轻副作用、`L2` 高副作用、`L3` 重副作用。

**Approval mode**：
`auto-approve`、`auto-review`、`ask`、`deny`。权限决定“能否”，审批决定“如何放行”；两者分离。

**Event**：
不可变的事实记录。用户修改、重放、审批和投影变化都产生新事件，不覆盖原始事件。

## Relationships

- Lens 是产品；`lens-core` 是后端核心；前端消费 control API 和事件流。
- Provider 只负责 LLM；Lens 负责 loop、Context、Plan、权限、工具、subagent、压缩和历史。
- 透明与驾驭工程一体两面：透明是看得见，驾驭是管得住。
- Event 是事实来源；projection 是查询视图；用户 revision 是对事实的追加表达，不是事实覆盖。
- 多 Agent 的 Context、压缩和运行配置相互隔离；继承关系必须显式记录。
- Harness 驱动一个 Run；一个 Run 产出有序的 Canonical Events；客户端消费这些事件。
- 一个 Conversation 可包含多个 Run；一个 Run 最多属于一个 Conversation。
- 不同 Run 默认不共享 Context；未来若需要连续上下文，应通过显式 Context 选择或 snapshot 定义。

## Current effective rules

1. Context 层级默认从低到高为：`Lens runtime defaults → project rules → Agent config → skill → task context → user explicit revision`。
2. 只有静态 Agent 才能编辑 Context、压缩、Plan 或调用记录；`waiting_approval` 与 `waiting_input` 也属于静态态。
3. LLM 调用本身无需审批；长期架构中，LLM 产生的 MCP/tool/function/skill 调用必须进入风险和权限管线。
4. 修改与重放分离；重放必须展示 payload、副作用并再次确认。
5. 原始事件默认永久保留；删除必须由用户明确操作。
6. Phase 0 是不包含 Project/Task/Thread/Agent 的最小纵切，使用 `protocolVersion: "0.1"` 的精简 Run-scoped event envelope；它不伪造全局事件模型尚未具备的身份字段。
7. Phase 0 不实现 Conversation；每个 Run 独立创建，不自动继承前序 Run 的 transcript 或 Context。

## Flagged ambiguities

- **“透明 / Transparency”** 有信息流可见、执行前请示、决策可审计可回滚三种头条含义，另有“驾驭工程”作为上位框架候选，详见 [docs/OPEN-DECISIONS.md](./docs/OPEN-DECISIONS.md)。
- **“驾驭工程 / 软件层实现软件工程”** 当前为方向性定义，精确定义随全局设计细化。
- **“Harness”与“server”** 曾被混用；约定 Harness 指模型–工具循环核心，server 指承载它并对外通信的进程边界。
- **全局 Event envelope 与 Phase 0 精简 envelope 的迁移方式** 尚未在全局设计阶段固化；Phase 0 当前只保证自身的 `protocolVersion/runId/seq/type/payload` 合约。
- **Conversation 的公开 API 与跨 Run Context 选择方式** 尚未确定；当前只固定其与 Run 的领域关系，详见 [docs/OPEN-DECISIONS.md](./docs/OPEN-DECISIONS.md)。
