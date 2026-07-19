# Lens

Lens 是以信息透明为入口、以用户可操作性为主旨的独立 Agent harness。AI 负责执行，人全面掌控。

## Language

**Lens**：产品名。独立实现的 Agent harness，不是 Codex、Claude Code 或 OpenCode 的宿主。两大支柱是透明与驾驭工程。

**lens-core**：Lens 的后端核心、本仓库。TypeScript、跨平台、headless；负责 Agent loop 和全部执行控制，前端另立。

**Agent**：拥有独立 Context、压缩、Plan、权限、模型、MCP/tool/skill、事件和 Thread 的执行主体。

**主 Agent / subagent**：主 Agent 负责当前用户任务；subagent 是独立 Agent 实例，可嵌套并通过结构化命令与主 Agent 协作。

**Project → Task → Thread**：持久化层级。Project 是工作边界，Task 是用户目标，Thread 是连续对话和 Run 的承载。

**Run**：Thread 中一次具体执行。`completed`、`failed`、`cancelled` 属于 Run 的终态，Thread 仍可复用。

**Context**：某个 Agent 在当前 Task/Thread 中从开始或最近一次压缩点到最新的有效信息集合。它不等同于单轮 prompt。

**Context revision**：用户对可见 Context 投影的版本化修改。原始事件不变，revision 只影响后续 LLM 调用；默认先作为 runtime overlay。

**Compression**：在 Context 接近 provider 限制或用户手动触发时生成的结构化摘要。每个 Agent 只允许修改最后一次压缩，原始压缩保留。

**Plan**：可选的执行工作流。没有 Plan 时仍按权限策略执行并生成最小追溯；有 Plan 时必须先批准。

**Provider**：只提供 LLM 请求、流式响应和能力声明。Provider 不拥有 Agent loop、权限、工具执行或历史。

**MCP / tool / skill**：由 Lens 管理的可调用能力。所有由 LLM 产生的调用先进入 pending 管线，经过风险和权限处理。

**Transparency**：用户能查看有效信息、原始信息、修订关系、调用 payload、返回结果、审批、事件和影响。

**User operability**：用户可在静态状态查看、修改、禁用、重排和恢复 Lens 管理的信息，并能中断、重试和单独控制 subagent。

**驾驭工程（Engineering Mastery）**：把需求、设计、决策、验证、追溯和复盘写进软件层，让人保留判断权、AI 承担执行。

**Access**：`Read`、`Workspace`、`External`、`Full` 四种访问范围。`External` 包含项目外文件、网络、外部服务和外部进程。

**Risk level**：`L0` 无副作用、`L1` 轻副作用、`L2` 高副作用、`L3` 重副作用。

**Approval mode**：`auto-approve`、`auto-review`、`ask`、`deny`。权限决定“能否”，审批决定“如何放行”；两者分离。

**Event**：不可变的事实记录。用户修改、重放、审批和投影变化都产生新事件，不覆盖原始事件。

## Relationships

- Lens 是产品；`lens-core` 是后端核心；前端消费 control API 和事件流。
- Provider 只负责 LLM；Lens 负责 loop、Context、Plan、权限、工具、subagent、压缩和历史。
- Transparency 提供可见性；User operability 提供可操作性；Engineering Mastery 提供工程约束。
- Event 是事实来源；projection 是查询视图；用户 revision 是对事实的追加表达，不是事实覆盖。
- 多 Agent 的 Context、压缩和运行配置相互隔离；继承关系必须显式记录。

## 当前有效规则

1. Context 层级默认从低到高为：`Lens runtime defaults → project rules → Agent config → skill → task context → user explicit revision`。
2. 只有静态 Agent 才能编辑 Context、压缩、Plan 或调用记录；`waiting_approval` 与 `waiting_input` 也属于静态态。
3. LLM 调用本身无需审批；LLM 产生的 MCP/tool/function/skill 调用必须进入风险和权限管线。
4. 修改与重放分离；重放必须展示 payload、副作用并再次确认。
5. 原始事件默认永久保留；删除必须由用户明确操作。

## Flagged ambiguities

- 测试框架尚未确定；接口不依赖具体 runner。
- HTTP 路由采用 typed command/query 入口还是资源型路由，暂由 service-level Command/Query 语义承载。
- 外部 HTTP 的 RSA 防重放采用逐请求签名还是 SSH 式短期会话，记录于 [OPEN-DECISIONS](./docs/OPEN-DECISIONS.md)。
