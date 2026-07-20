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

**Owner / Client**：Owner 是单个 Lens 实例唯一的人类控制主体；Client 是代表该 Owner 访问 control API 的前端或脚本，认证连接具有可信 clientId，免认证 loopback 连接统一视为拥有完整 Owner 权限的 `owner/local-anonymous`。

**Unverified device hint**：Client 自报的 MAC 地址或设备标签，只用于 UI 辨认，不参与认证、授权或可信审计。

**Agent**：绑定且仅绑定一个 Thread，并拥有独立 History、Window、Effective Context、Compression、Plan、权限、模型、Capability、Skill、事件视图和 Run 的执行主体。

**主 Agent / subagent**：二者是同一种完整 Agent；subagent 只是绑定独立子 Thread、具有父级来源与当前托管关系的 Agent，不另设对象类型或专属生命周期。typed `subagent-run` command（`mode=wait` 阻塞父级或 `parallel` 并行）发起子 Run。子 Agent 成功完成 Run/answer 时自动关闭；failed/cancelled 后保持 open，等待 retry 或人工关闭。终态通知不自动注入答案正文，结果仍由父 LLM 显式 `subagent-answer-get`。

**Detach / Adopt**：Detach 解除父 Run 完成对子 Agent 的阻塞、不清空 Task 责任；Adopt 转移子 Agent 的当前托管关系（`currentCustodianRunId`）。origin parent refs 永不改写，projection 不得用当前托管者覆盖创建因果。

**Project → Task → Thread → Agent**：持久化与执行层级；每个 Task 恰好一个 root Thread/Main Agent，其他 Thread 都是带父引用的 subagent 子节点，每个 Thread 绑定一个 Agent。

**Task completion**：Owner 或 Agent/LLM 都可通过同一 typed `task-complete` 路径请求 Task completed；事件以 actor 区分完成者。

**Task state axes**：Project / Task / Thread 都有 `archiveState=active | archived`；Task 另有 `completionState=open | completed`；两轴相互独立。Hide 只影响查询投影，Delete 则移除当前实例中的对象。

**Run**：Agent 在所属 Thread 中的一次具体执行；每个 Agent 同时最多一个非终态 Run，`suspended` 可恢复，`completed`、`failed`、`cancelled` 是终态；terminal Run 可承载 Owner-only post-terminal execution segment，但自身状态不重开。Run 也是一次从任务输入开始、到终止状态结束的 Lens 执行尝试。

**Conversation（对话）**：未来面向用户的连续交互容器，可包含多个 Run，但不等同于一次执行。
_Avoid_: 会话、Session（可能指模型上下文或通信状态）。

**Canonical Event**：描述 Run 生命周期或中间结果、可以按顺序回放的统一事件记录。
_Avoid_: log（普通日志不一定属于 Run 的可回放事实）。

**Context（上下文）**：喂给模型的全部信息，包括文件、检索结果、对话历史、系统提示等。Context 不等同于单轮 prompt。

**Context revision**：用户对可见 Context 投影的版本化修改。原始事件不变，revision 只影响后续 LLM 调用，默认先作为 runtime overlay。

**Execution segment**：Run 内有边界的执行阶段；primary segment 对应原 Run 尝试，Owner-direct 可在 terminal Run 下追加 post-terminal execution segment，使用独立 lifecycle（`created/running/completed/failed/cancelled`，不支持 suspend）。

**Owner-direct execution**：Owner 在 terminal Run 下经 post-terminal segment 直接发起 Capability command（patch apply、Call replay 等），绕过 Agent/LLM；受 command schema、状态、版本、幂等与显式确认约束。

**Owner-bootstrap Run**：`origin=owner-bootstrap` 的 Run，无 Agent 执行（`outcome=no_agent_execution`）。

**Agent activity**：Agent 当前是否 idle、running、waiting_approval、waiting_input、waiting_subagent 或 interrupting 的瞬时状态；它不表示 Run 的最终结果，active post-terminal segment 也会使 activity=running。

**Safety boundary**：等价于 Agent activity ∈ {idle, waiting_approval, waiting_input, waiting_subagent}（无活动 LLM/Call）；Plan revision 跃迁、Interrupt 收束、Compression 触发、budget 进入 suspended 等状态变更的共同前置条件。非规范别名「静态」。

**Agent lifecycle**：所有主 Agent 与 subagent 共用的 `open | closed` 持久状态轴，独立于 Agent activity 和 Run lifecycle；`closed` 记录 outcome/reason 并拒绝新 Run，只有显式领域动作才能重新打开。

**Wait**：Run 暂停推进时产生的待解决对象，以 `kind` 区分 call-approval、plan-approval、user-input 或 compression-recovery，并由 `waiting-resolve` 提交对应类型的结果。

**Interrupt / Cancel / Retry**：Interrupt 暂停同一 Run，Cancel 终结 Run；Retry 派生新 Run，若原 Run suspended 则先以 `superseded_by_retry` 原子取消。

**History**：Agent 在最后一次 Compression 之前的不可修改信息段；没有 Compression 时为空。

**Window**：Agent 从最后一次 Compression（含其有效 revision）到当前的消息、调用和结果段；没有 Compression 时从 Thread 开始。

**Effective Context**：Lens 合成并实际发送给 provider 的完整有序输入；用户可精确只读查看，但只能通过 Window revision 或上游配置间接改变。

**Window revision**：用户对可见 Window 投影的版本化修改；提交不需要审批，原始事件不变，只影响后续 LLM 调用，默认先作为 runtime overlay。

**Compression**：在 Effective Context 接近 provider 限制或用户手动触发时生成的结构化摘要；全部历史可查看，只有当前有效的最后一次可创建 revision。

**Plan**：Agent 最多一个的六态工作流 aggregate（draft、pending_approval、approved、active、paused、completed）；active iteration 强制约束新 Run，运行中获批 revision 通过追加绑定事件在安全边界生效，不改写 Run 的初始绑定，proposal 可保留为 approved/rejected/abandoned。

**Budget**：token/time/provider 资源预算；耗尽不创建 Wait，直接把 Run 置 `suspended`；Owner 修改预算后须显式 `run-retry` 才能恢复。

**Provider**：只提供 LLM 请求、流式响应和能力声明。Provider 不拥有 Agent loop、权限、工具执行或历史。

**ModelPort**：Harness/Agent runtime 与 Provider 实现之间的 typed 解耦端口；Harness 只依赖 ModelPort，不绑具体 provider SDK 或协议，provider 实现位于此端口之后。

**Capability**：Lens 管理的统一可执行抽象，涵盖 LLM 产生的 Call（MCP/tool/function）与 Owner-direct Capability command；所有 Call 先进入 pending 管线经风险与权限处理，Owner-direct command 绕过该管线。

**MCP / tool / function**：由 Lens 管理的可执行 Capability；所有由 LLM 产生的 Call 先进入 pending 管线，经过风险和权限处理。

**Skill**：按目录发现、按需加载的指令与资源来源；默认只向 LLM 展示基础/用户配置摘要，正文经 `skill-load` 或 Agent rules 自动加载，加载无需人工审批。

**Skill / MCP source priority**：用户级 Skill/MCP 永远优先于项目级同名或冲突来源；项目不得遮蔽或降级用户配置，所有来源与覆盖关系可见。

**Project MCP activation**：项目 MCP manifest 只声明能力，首次启动或连接必须由 Owner 按配置 digest 显式启用；配置变化后重新确认。

**Agent rules**：按 global baseline → project root/nested → global override 合成；override 只高于其他 Markdown，仍低于 Agent config、用户级 Skill、Task material 和 Owner explicit revision。

**Result**：Capability 返回原始结果，Owner revision 可成为新的有效影响事实；两者分别标记 `capability-reported` 与 `owner-asserted`，原始值不覆盖。

**Transparency**：用户能查看有效信息、原始信息、修订关系、调用 payload、Result、审批、事件和依据 Result 判定的影响。

**Reveal session**：Owner 开启的敏感原文查看会话；scope 最大为单 Task，TTL 由 Owner 配置且可无限，但 backend 重启后失效，所有读取均审计。

**Task Persistent Reveal**：每个 Task 自带的版本化 `persistentReveal=enabled | disabled` 原文配置；启用后整个 Task Thread 树的匹配查询跨重启直接返回原文，不使用 bearer，且每次读取仍审计。

**User operability**：用户可在静态状态查看、修改、禁用、重排和恢复 Lens 管理的信息，并能中断、重试和单独控制 subagent。

**驾驭工程（Engineering Mastery）**：把需求、设计、决策、验证、追溯和复盘写进软件层，让人保留判断权、AI 承担执行。

**软件层实现软件工程（Software-layer Engineering）**：把软件系统工程的纪律作为软件的一等能力内建于软件，而不是靠人脑或外部流程维持，使工程过程可执行、可验证、可追溯。

**Access**：约束 Agent/LLM 自动执行的 `Read < Workspace < External < Full` 递增基线；Owner 直接 Capability command 不受 Access/Policy 限制。`External` 包含项目外文件、网络、外部服务和外部进程。

**LocalSecurityMode**（provisional）：loopback 安全模式 boundary；当前唯一模式 `trusted-local`，把所有能连本机端口的进程视为完整 Owner，不防恶意本地进程。

**StorageEncryptionProvider**（provisional）：整库加密 capability boundary；当前唯一实现 `unencrypted`，启用请求稳定返回 `not_implemented`。

**Risk level**：`L0` 无副作用、`L1` 轻副作用、`L2` 高副作用、`L3` 重副作用；默认映射 L0→auto-approve / L1→auto-review / L2→ask / L3→deny，未知风险 ask，用户可配置。

**Approval mode**：`auto-approve`、`auto-review`、`ask`、`deny`。权限决定“能否”，审批决定“如何放行”；Owner 直接 Capability command 不进入该管线。注意区分三个相关概念：Approval（call-approval Wait 的解决结果）、Approval mode（本条，决策模式）、approved（Plan revision 状态）。

**Event**：不可变的事实记录，携带 `schemaVersion`；预留 `EventUpcaster` boundary，当前每种 eventType 仅支持现行版本。用户修改、重放、审批和投影变化都产生新事件，不覆盖原始事件。

**Causation ref / Correlation ref**：`causationId` 标记事件的直接因果来源；`correlationId` 连接一次用户意图或调用链。

**Actor**：触发事件的 Owner、Client、Agent 或系统主体；认证命令记录可信 clientId，免认证 loopback 命令只能记录 `owner/local-anonymous`。

**Archive / Hide / Delete**：Archive 级联停用目标闭包但可局部 Restore，Hide 只改变默认投影，Delete 经确认后从当前实例活动存储物理清除目标，不包含备份或外部副本。

## Example dialogue

> **Dev：**“Owner 能直接改这次 LLM 已收到的 Effective Context 吗？”
>
> **Domain expert：**“不能改已经发送的 snapshot；Owner 修改 Window 或上游来源，下一次请求会生成新的 Effective Context。”
>
> **Dev：**“subagent 和主 Agent 共用一个 Thread 吗？”
>
> **Domain expert：**“不共用。每个 subagent 绑定独立子 Thread，父级通过结果引用协作。”

## Relationships

- Lens 是产品；`lens-core` 是后端核心；前端消费 control API 和事件流。
- 首版每个 Lens 实例只有一个 Owner，可由多个 Client 操作；认证连接有可信 clientId，免认证 loopback 统一归因 `owner/local-anonymous`。
- Provider 只负责 LLM；Lens 负责 loop、History/Window/Effective Context、Plan、权限、Capability、Skill、subagent、Compression 和历史。
- 透明与驾驭工程一体两面：透明是看得见，驾驭是管得住；User operability 提供可操作性。
- Event 是事实来源；projection 是查询视图；用户 revision 是对事实的追加表达，不是事实覆盖。
- History 保留压缩前事实，Window 承载当前可操作段，Effective Context 是两者及配置来源合成后的 provider 实际输入。
- 一个 Thread 绑定且仅绑定一个 Agent；Agent 的 History、Window、Effective Context、压缩、Plan、权限、调用记录和 Run 不与其他 Thread 隐式共享。
- 一个 Task 恰好一个 root Thread；所有其他 Thread 都有 parentThreadId，并形成 subagent Thread 树。
- 每个 Call、Result 和 Wait 都属于一个具体 Run；Result 属于 Call，Wait 引用其阻塞的目标。
- 每个 Agent 最多拥有一个 Plan aggregate；多个方案或执行阶段以 Plan revision/iteration 表达，不创建并存 Plan。
- Agent lifecycle、Agent activity 与 Run lifecycle 是三个状态轴；Run 结束后 open Agent 回到 `idle`，Thread 与 Agent 可继续使用，closed Agent 必须先 reopen。
- 多 Agent 的 History、Window、Effective Context、Compression 和运行配置相互隔离；继承关系必须显式记录。
- Harness 驱动一个 Run；一个 Run 产出有序的 Canonical Events；客户端消费这些事件。
- 一个 Conversation 可包含多个 Run；一个 Run 最多属于一个 Conversation。
- 不同 Run 默认不共享 Context；未来若需要连续上下文，应通过显式 Context 选择或 snapshot 定义。

## Flagged ambiguities

- **“透明 / Transparency”** 有信息流可见、执行前请示、决策可审计可回滚三种头条含义，另有“驾驭工程”作为上位框架候选，详见 [docs/OPEN-DECISIONS.md](./docs/OPEN-DECISIONS.md)。
- **“驾驭工程 / 软件层实现软件工程”** 当前为方向性定义，精确定义随全局设计细化。
- **“Harness”与“server”** 曾被混用；约定 Harness 指模型–工具循环核心，server 指承载它并对外通信的进程边界。
- **“Agent loop” / “Agent runtime” / “Harness”** 三者层次关系待澄清（产品概念 / 控制概念 / 分层名），详见 architecture.md。
- **“Canonical Event”与“Event”** 关系待定：Phase 0 用 Canonical Event（Run-scoped），全局事件模型目标统一为 Event，待全局事件模型落地时定，详见 [docs/OPEN-DECISIONS.md](./docs/OPEN-DECISIONS.md)。
- **“Context revision”与“Window revision”** 关系待定：前者是对 Context 投影修改的上位候选，后者是具体子类候选，待领域模型细化时定。
- **“Owner-direct execution”与“post-terminal execution segment”** 是同一概念的行为描述（Owner-direct）与技术对象名（post-terminal segment）两个侧面。
- **Conversation 的公开 API 与跨 Run Context 选择方式** 尚未确定；当前只固定其与 Run 的领域关系，详见 [docs/OPEN-DECISIONS.md](./docs/OPEN-DECISIONS.md)。
