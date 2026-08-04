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

**Memory**（future）：跨 Run 持久化、**主动召回**并影响后续 Effective Context 的显式 Context source；必须项目隔离、Owner 可查看/修改/删除、带版本与 provenance。首条和第二条验收纵切不包含隐式 Memory 写入或自动跨 Run 召回。与 Traceability 区分：Memory 主动影响未来决策，Traceability 只被动查询已发生事实。

**Traceability**：对已发生事实（Requirement、Change、Call/Result、Verification 等）的**被动**查询与追溯，基于不可变事件流 + causation/correlation ref + projection，跨 Run 持久。它不主动影响未来 Effective Context（那是 Memory 的职责）。工程纪律支柱的追溯链（Requirement→Change→Verification）走 Traceability，不需等 Memory 落地——这化解了「README 承诺 Agent 维护追溯链」与「Memory 推迟」之间的假矛盾。

**Plan**：Agent 最多一个的六态工作流 aggregate（draft、pending_approval、approved、active、paused、completed）；active iteration 强制约束新 Run，运行中获批 revision 通过追加绑定事件在安全边界生效，不改写 Run 的初始绑定，proposal 可保留为 approved/rejected/abandoned。

**Progress**（provisional）：Run 内 Agent 维护的实时进度 checklist（step: `pending`/`in_progress`/`completed`），用户可见可干预、默认存在；与 Plan 正交——Plan 是需审批的工作流契约（重/可选），Progress 是实时进度视图（轻/默认）。一个 Run 可同时有 Plan + Progress，也可只有 Progress。区别于从 events/run.* 投影的「已发生」视图：Progress 表达 Agent 计划做但尚未做的事。

**Budget**：token/time/provider 资源预算；耗尽不创建 Wait，直接把 Run 置 `suspended`；Owner 修改预算后须显式 `run-retry` 才能恢复。首条验收纵切还要求对 provider attempt、Capability 调用次数和运行时长提供可观测、可取消、可配置的预算守卫，但默认数值暂不固化。

**LLM output loop**：LLM 在一次输出流中重复相同或近似相同的内容、结构或调用意图而没有可解释进展的失控模式。它是需要保留原始片段和检测依据的安全事实；具体检测算法、阈值和与 Run lifecycle 的映射仍属 provisional。

**Capability selection loop**：Agent/LLM 连续请求被 registry/Policy 判定为特化冲突或不可接受的通用 Capability，却没有产生可解释进展的失控模式。它与文本输出循环分开计数和审计；达到预算后 Run 进入 `suspended(reason=capability_selection_loop)`，不得静默改用通用 Capability。

**Provider**：只提供 LLM 请求、流式响应和能力声明。Provider 不拥有 Agent loop、权限、工具执行或历史。

**Model Preset**：Owner 定义的命名模型配置，绑定一个 primary provider/model、可选的有序 fallback、场景/用途描述、能力需求、`credentialRef`、Lens 可移植核心字段和经 Provider adapter schema 校验的 `adapterConfig`；按请求角色分别绑定 `executionPreset`、`compressionPreset` 或 `reviewPreset`，首条纵切只允许显式选择 preset，不根据自然语言隐式切换。Preset 不保存凭据原文，不携带隐式 system prompt、Skill、工具集或权限策略；`adapterConfig` 不包含秘密、Prompt 或未定义字段。被 Profile、Agent 或历史 request 引用的 revision 不能物理删除，只能退役/停用；停用只阻止新 request，历史 snapshot 仍可回放，迁移必须创建新的 Preset/Profile revision。选择后以角色、preset revision、解析出的 provider/model 和实际请求配置写入 request snapshot，也不改变 Context source priority、Access、Risk、Policy 或 Capability 授权。

**credentialRef**：指向 Owner 管理的 Credential Registry 的非秘密 opaque 引用标识，不是凭据原文、文件路径、URL、环境变量名或 Provider/LLM/MCP 可自行提供的值。引用只表达“使用哪个已配置凭据”，不把秘密带入 Context、事件、日志或错误。

**Model Profile**：Owner 定义的版本化模型组合，只允许一层引用多个 `Model Preset`，不允许 Profile 嵌套 Profile，并按 request role 绑定 `executionPreset`、`compressionPreset`、`reviewPreset` 等角色。Profile 只绑定不可变 Preset revisions，不做 provider/model、fallback、参数或能力要求的字段级 override；需要不同配置时创建新的 Preset revision。Profile 不携带 Prompt、Skill、工具集或 Policy；Owner 显式选择 Profile 后，Lens 必须保存 Profile revision、解析出的 Preset revisions 和各 request 的实际 provider/model snapshot。

**ModelPort**：Harness/Agent runtime 与 Provider 实现之间的 typed 解耦端口；Harness 只依赖 ModelPort，不绑具体 provider SDK 或协议，provider 实现位于此端口之后。

**Capability**：Lens 管理的统一可执行抽象，涵盖 LLM 产生的 Call（MCP/tool/function）与 Owner-direct Capability command；每个 provider 输出的 tool-call intent 先成为可追踪的 Call，再进行工具解析与 schema 校验，合法 Call 才进入 pending 管线经风险与权限处理，Owner-direct command 绕过该管线。

**Specialized Capability precedence**：当 Agent/LLM 自动选择 Capability 时，Lens-owned registry 或 Owner 显式确认的映射才可以声明可审计的特化关系与版本化优先级。MCP、Skill、Provider、模型或项目文件自报的候选元数据不能自我授予优先级、创建 Capability 或扩大执行面。Lens-owned operation contract 可以是全局的；Owner 的优先级映射默认按 Project 隔离，全局 baseline 必须允许 Project 显式禁用或替换，但只能由 Owner command 创建 mapping revision，项目内容只能提供候选。满足能力、配置和权限要求的特化 Capability 必须优先于通用 Capability；副作用不可互换的候选必须表达为不同语义操作；没有唯一最高优先级时由 Owner 决定，不由注册顺序或模型偏好暗中选择。模型可见工具面按语义重叠限制：通用 Capability 仍可用于不重叠的操作，重叠操作由 registry/Policy 阻止。每个 request snapshot 固定实际生效的 mapping scope、registry revision 和工具面，修订只影响后续 request，不能重绑已发送 request 或 pending Call。特化 Capability 被拒绝、不可用或执行失败时，Agent 不得静默退回通用实现。Owner-direct command 可以显式选择通用 Capability，但必须展示特化候选、重新计算 Risk/Policy 并记录为 override；它不修改原 Call。

**Capability operation ID**：由 Lens-owned registry 或 Owner 确认的版本化结构化语义契约键，用于表达 Capability 能做什么以及特化关系如何匹配。它至少关联不可变的 contract version、输入 schema、Result schema、effect/Risk、幂等、取消和影响对象契约。不兼容变化必须创建新的 contract version，不得原地重绑已有 request、Call 或 Result。它不从工具名称、自然语言相似度或模型猜测推导；通用 `shell.execute` 不自动等价于 Shell 中的任意具体操作。需要限制具体 Shell 命令时，由结构化 Policy 表达，而不是由 Capability 选择器重写 Shell。

**Built-in Capability registry**（provisional）：Lens 自有的最小核心工具集，作为一等 Capability 内置于 lens-core：`read`/`grep`/`glob`（只读）、`edit`/`write`/`bash`（副作用）、`apply_patch`（复用 plan-patch 契约）。这是独立 harness（V-PROD-001）的试金石——工具的 Call/Result/revision/脱敏全受 Lens 控制。区别于 MCP catalog：后者是外部来源，需 Owner 按 digest 激活，返回默认不可信；内置工具是 Lens-owned，无激活步骤但仍逐 Call 经过 pending 管线。

**MCP / tool / function**：由 Lens 管理的可执行 Capability；所有由 LLM 产生的 Call 先进入 pending 管线，经过风险和权限处理。

**Skill**：按目录发现、按需加载的指令与资源来源；默认只向 LLM 展示基础/用户配置摘要，正文经 `skill-load` 或 Agent rules 自动加载，加载无需人工审批。

**Skill / MCP source priority**：用户级 Skill/MCP 永远优先于项目级同名或冲突来源；项目不得遮蔽或降级用户配置，所有来源与覆盖关系可见。

**Project MCP activation**：项目 MCP manifest 只声明能力，首次启动或连接必须由 Owner 按配置 digest 显式启用；activation 只确认连接配置与 catalog，不授予其中所有 Capability 自动执行权；每个 Call 仍需独立经过 Lens 管线，配置或 schema 变化后重新确认。

**Hook / Extension**：接入 Lens 生命周期的受控扩展。首条验收纵切中的 Hook 只能观察 typed event/query 并产生可审计的派生输出；不得直接修改 Context、Policy、权限、Call 或 Event。需要改变状态的扩展必须提交 typed command，经过正常的 actor、版本、幂等、权限和审计流程。

**Agent rules**：按 global baseline → project root/nested → global override 合成；override 只高于其他 Markdown，仍低于 Agent config、用户级 Skill、Task material 和 Owner explicit revision。

**Result**：Capability 返回原始结果，Owner revision 可成为新的有效影响事实；两者分别标记 `capability-reported` 与 `owner-asserted`，原始值不覆盖。目标协议中每个已接受的 Call 都有终结 Result：确定失败使用 `ok=false`，无法确认外部副作用使用 `unknown outcome`；两者不能混为普通成功或静默缺失。特化冲突等可修复失败使用稳定错误 code、operation ID、推荐 Capability/schema 和 registry revision，但不得泄露凭据、秘密路径或隐藏 Policy 细节。

**Subagent handoff**：父 Agent 读取子 Agent 的完成、失败或审查结果时产生的显式结果快照；它是可追溯但不可信的工程证据，不携带权限、Policy、Context 或 Capability 授权。父 Agent 采取行动时必须按自己的边界重新生成并审批 Call。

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

**Review LLM**：独立的 Call 审查器，只在 Policy 已选择 `auto-review` 且 Access/Risk/规则允许进入审查时产生本次 `allowed | ask | denied` 结果；`allowed` 不是 Policy、Owner 或权限边界的覆盖授权，review LLM 不能修改 Policy。

**判断权**：V-PRIN-001 保留给 Owner 的四类最终决定权：产品、工程、安全和合并。判断权不可下放给 AI；AI 只提供分析、预审、推荐与执行。
_Avoid_: 与「决策类」「放行判定」混用（口语「决策」覆盖三层，规范书写应分层用词）。

**决策类**：开发流程中经 Owner 显式枚举、可下放给 AI 自主执行的执行层决策类别（如文件命名、版本号递增、格式排版、条目化）。枚举清单是治理文件，新增或调整决策类必须显式修订并留痕；AI 对清单外事项只有建议升级权，无自分类权。当前为 provisional 试点方向，见 [docs/OPEN-DECISIONS.md](./docs/OPEN-DECISIONS.md#od-decision-delegation)。
_Avoid_: 决策（未分层口语）、自主权。

**放行判定**：产品层对单个 Capability Call 的本次放行结论：`auto-approve` 直接执行、`auto-review` 经 review LLM 给出 `allowed | ask | denied`、`ask` 等待 Owner、`deny` 拒绝。放行判定是执行层机制结论，不是判断权下放；`allowed` 不覆盖 Access、Risk、Policy 或 Owner 硬约束。

**Event**：不可变的事实记录，携带 `schemaVersion`；预留 `EventUpcaster` boundary，当前每种 eventType 仅支持现行版本。用户修改、重放、审批和投影变化都产生新事件，不覆盖原始事件。

**Command outcome**：一次 typed command 的可查询幂等处理记录，至少关联 `commandId`、canonical request hash、actor、当前状态/最终结果和事件引用；记录可以先处于 `in_progress`，随后以追加事实形成终态。进程崩溃使处理中断且无法证明已完成时，记录进入 `recovery_required`，不等同于外部副作用的 `unknown outcome`，也不得自动重跑。Owner 处理该状态必须以新的、领域特定的 commandId 重新提交意图，并以 causation ref 关联原 command；不得用通用命令直接重放旧 payload，原 command 不可变。重复提交相同 commandId 与 hash 返回当前 outcome，不重新产生副作用；hash 不同则不是同一意图。它可由 Owner 通过 `command-get` 查询，但不得泄露已脱敏或已删除的秘密 payload。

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
