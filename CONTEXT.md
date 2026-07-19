# Lens

Lens 是以信息透明为入口、以用户可操作性为主旨的独立 Agent harness。AI 负责执行，人全面掌控。

## Language

**Lens**：产品名。独立实现的 Agent harness，不是 Codex、Claude Code 或 OpenCode 的宿主。两大支柱是透明与驾驭工程。

**lens-core**：Lens 的后端核心、本仓库。TypeScript、跨平台、headless；负责 Agent loop 和全部执行控制，前端另立。

**Owner / Client**：Owner 是单个 Lens 实例唯一的人类控制主体；Client 是代表该 Owner 访问 control API 的前端或脚本，认证连接具有可信 clientId，免认证 loopback 连接统一视为拥有完整 Owner 权限的 `local-anonymous`。

**Unverified device hint**：Client 自报的 MAC 地址或设备标签，只用于 UI 辨认，不参与认证、授权或可信审计。

**Agent**：绑定且仅绑定一个 Thread，并拥有独立 History、Window、Effective Context、Compression、Plan、权限、模型、Capability、Skill、事件视图和 Run 的执行主体。

**主 Agent / subagent**：二者是同一种完整 Agent；subagent 只是绑定独立子 Thread、具有父级来源与当前托管关系的 Agent，不另设对象类型或专属生命周期。`subagent-run` 可选择 wait 阻塞父级或 parallel 并行。子 Agent 成功完成 Run/answer 时自动关闭；failed/cancelled 后保持 open，等待 retry 或人工关闭。终态通知不自动注入答案正文，结果仍由父 LLM 显式 `subagent-answer-get`。

**Project → Task → Thread → Agent**：持久化与执行层级；每个 Task 恰好一个 root Thread/Main Agent，其他 Thread 都是带父引用的 subagent 子节点，每个 Thread 绑定一个 Agent。

**Task completion**：Owner 或 Agent/LLM 都可通过同一 typed `task-complete` 路径请求 Task completed；事件以 actor 区分完成者。

**Task state axes**：Task 的 `archiveState=active | archived` 与 `completionState=open | completed` 相互独立；Hide 只影响查询投影，Delete 则移除当前实例中的对象。

**Run**：Agent 在所属 Thread 中的一次具体执行；每个 Agent 同时最多一个非终态 Run，`suspended` 可恢复，`completed`、`failed`、`cancelled` 是终态；terminal Run 可承载 Owner-only post-terminal execution segment，但自身状态不重开。

**Execution segment**：Run 内有边界的执行阶段；primary segment 对应原 Run 尝试，Owner-direct 可在 terminal Run 下追加 post-terminal segment，使用独立 lifecycle。

**Agent activity**：Agent 当前是否 idle、running、waiting_approval、waiting_input、waiting_subagent 或 interrupting 的瞬时状态；它不表示 Run 的最终结果，active post-terminal segment 也会使 activity=running。

**Agent lifecycle**：所有主 Agent 与 subagent 共用的 `open | closed` 持久状态轴，独立于 Agent activity 和 Run lifecycle；`closed` 记录 outcome/reason 并拒绝新 Run，只有显式领域动作才能重新打开。

**Wait**：Run 暂停推进时产生的待解决对象，以 `kind` 区分调用审批、Plan 审批或用户输入，并由 `waiting-resolve` 提交对应类型的结果。

**Interrupt / Cancel / Retry**：Interrupt 暂停同一 Run，Cancel 终结 Run；Retry 派生新 Run，若原 Run suspended 则先以 `superseded_by_retry` 原子取消。

**History**：Agent 在最后一次 Compression 之前的不可修改信息段；没有 Compression 时为空。

**Window**：Agent 从最后一次 Compression（含其有效 revision）到当前的消息、调用和结果段；没有 Compression 时从 Thread 开始。

**Effective Context**：Lens 合成并实际发送给 provider 的完整有序输入；用户可精确只读查看，但只能通过 Window revision 或上游配置间接改变。

**Window revision**：用户对可见 Window 投影的版本化修改；提交不需要审批，原始事件不变，只影响后续 LLM 调用，默认先作为 runtime overlay。

**Compression**：在 Effective Context 接近 provider 限制或用户手动触发时生成的结构化摘要；全部历史可查看，只有当前有效的最后一次可创建 revision。

**Plan**：Agent 最多一个的六态工作流 aggregate（draft、pending_approval、approved、active、paused、completed）；active iteration 强制约束新 Run，运行中获批 revision 通过追加绑定事件在安全边界生效，不改写 Run 的初始绑定，proposal 可保留为 approved/rejected/abandoned。

**Provider**：只提供 LLM 请求、流式响应和能力声明。Provider 不拥有 Agent loop、权限、工具执行或历史。

**MCP / tool / function**：由 Lens 管理的可执行 Capability；所有由 LLM 产生的 Call 先进入 pending 管线，经过风险和权限处理。

**Skill**：按目录发现、按需加载的指令与资源来源；默认只向 LLM 展示基础/用户配置摘要，正文经 `skill-load` 或 Agent rules 自动加载，加载无需人工审批。

**Skill / MCP source priority**：用户级 Skill/MCP 永远优先于项目级同名或冲突来源；项目不得遮蔽或降级用户配置，所有来源与覆盖关系可见。

**Project MCP activation**：项目 MCP manifest 只声明能力，首次启动或连接必须由 Owner 按配置 digest 显式启用；配置变化后重新确认。

**Agent rules**：按 global baseline → project root/nested → global override 合成；override 只高于其他 Markdown，仍低于 Agent config、用户级 Skill、Task material 和 Owner explicit revision。

**Result**：Capability 返回原始结果，Owner revision 可成为新的有效影响事实；两者分别标记 `capability-reported` 与 `owner-asserted`，原始值不覆盖。

**Transparency**：用户能查看有效信息、原始信息、修订关系、调用 payload、Result、审批、事件和依据 Result 判定的影响。

**Reveal session**：Owner 开启的敏感原文查看会话；scope 最大为单 Task，TTL 由 Owner 配置且可无限，但 backend 重启后失效，所有读取均审计。

**Task Persistent Reveal**：每个 Task 自带的版本化 `enabled | disabled` 原文配置；启用后整个 Task Thread 树的匹配查询跨重启直接返回原文，不使用 bearer，且每次读取仍审计。

**User operability**：用户可在静态状态查看、修改、禁用、重排和恢复 Lens 管理的信息，并能中断、重试和单独控制 subagent。

**驾驭工程（Engineering Mastery）**：把需求、设计、决策、验证、追溯和复盘写进软件层，让人保留判断权、AI 承担执行。

**Access**：约束 Agent/LLM 自动执行的 `Read < Workspace < External < Full` 递增基线；Owner 直接 Capability command 不受 Access/Policy 限制。

**Risk level**：`L0` 无副作用、`L1` 轻副作用、`L2` 高副作用、`L3` 重副作用。

**Approval mode**：Agent/LLM Call 的 `auto-approve`、`auto-review`、`ask`、`deny` 处理方式；Owner 直接 Capability command 不进入该管线。

**Event**：不可变的事实记录。用户修改、重放、审批和投影变化都产生新事件，不覆盖原始事件。

**Actor**：触发事件的 Owner、Client、Agent 或系统主体；认证命令记录可信 clientId，免认证 loopback 命令只能记录 `local-anonymous`。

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
- 首版每个 Lens 实例只有一个 Owner，可由多个 Client 操作；认证连接有可信 clientId，免认证 loopback 统一归因 `local-anonymous`。
- Provider 只负责 LLM；Lens 负责 loop、History/Window/Effective Context、Plan、权限、Capability、Skill、subagent、Compression 和历史。
- Transparency 提供可见性；User operability 提供可操作性；Engineering Mastery 提供工程约束。
- Event 是事实来源；projection 是查询视图；用户 revision 是对事实的追加表达，不是事实覆盖。
- History 保留压缩前事实，Window 承载当前可操作段，Effective Context 是两者及配置来源合成后的 provider 实际输入。
- 一个 Thread 绑定且仅绑定一个 Agent；Agent 的 History、Window、Effective Context、压缩、Plan、权限、调用记录和 Run 不与其他 Thread 隐式共享。
- 一个 Task 恰好一个 root Thread；所有其他 Thread 都有 parentThreadId，并形成 subagent Thread 树。
- 每个 Call、Result 和 Wait 都属于一个具体 Run；Result 属于 Call，Wait 引用其阻塞的目标。
- 每个 Agent 最多拥有一个 Plan aggregate；多个方案或执行阶段以 Plan revision/iteration 表达，不创建并存 Plan。
- Agent lifecycle、Agent activity 与 Run lifecycle 是三个状态轴；Run 结束后 open Agent 回到 `idle`，Thread 与 Agent 可继续使用，closed Agent 必须先 reopen。
- Agent lifecycle 是第三个持久状态轴；`open` Agent 可承载 Run，`closed` Agent 保留历史但不能开始新 Run。
- 多 Agent 的 History、Window、Effective Context、Compression 和运行配置相互隔离；继承关系必须显式记录。
