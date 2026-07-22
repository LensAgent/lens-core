# Lens VISION

> 状态：**规范性上游文档**。本文件定义 Lens 的产品与设计意图，是架构、领域、事件、权限和其他下游设计文档的 canonical source。
>
> 本文件不是 API schema、事件 payload、数据库结构或算法的全文替代品；它规定设计必须满足什么，下游文档展开具体如何实现。

## 1. 文档身份与阅读规则

### 1.1 权威关系

- `VISION.md` 是 Lens 当前产品与设计意图的唯一 canonical source。
- [CONTEXT](../CONTEXT.md) 定义术语和概念关系，不承担完整规范。
- [架构总览](./architecture.md)、[领域模型](./domain-model.md) 和专题文档展开 VISION 的约束。
- [ADR](./adr/) 记录难逆转选择的权衡、理由和后果，不替代 VISION 的当前结论。
- [OPEN-DECISIONS](./OPEN-DECISIONS.md) 记录暂定、推迟和未决事项，不得把未决项当作最终契约。
- [retro](./retro/) 保存历史审计和过程证据，不是当前设计的事实来源。

当文档之间出现冲突时，不得按文件更新时间或距离猜测。先停止固化冲突，识别受影响的 `VISION` 条目，再通过 VISION revision、ADR 或 OPEN-DECISIONS 修订 canonical 文档。

### 1.2 规范等级

每条规范同时具有 `Status` 和 `Level`：

| 字段 | 值 | 含义 |
|---|---|---|
| `Status` | `stable` | 当前稳定约束，指导新设计 |
| `Status` | `provisional` | 当前方向，设计必须保留可逆性 |
| `Status` | `open` | 尚未决定，设计不得将其固化为最终契约 |
| `Status` | `superseded` | 已被新条目取代，只保留历史追溯 |
| `Status` | `retired` | 不再适用，只保留退出原因 |
| `Level` | 必须 | 不可违反的产品或领域约束 |
| `Level` | 应当 | 默认设计方向；偏离时必须说明理由 |
| `Level` | 可以 | 允许的设计选择 |
| `Level` | 禁止 | 明确的产品、权限或安全边界 |
| `Level` | 暂定 | 当前 placeholder，不得当作最终定案 |
| `Level` | 未决 | 设计只能保留可逆边界，不能替用户拍板 |

规范条目的 ID 永不复用。语义不变的澄清保留原 ID；语义变化时旧条目标记为 `superseded` 并分配新 ID；不再适用时标记为 `retired`。

ID 使用 V-主题-三位编号（此处为格式示意，不是可引用的 ID），不绑定章节编号：

```text
V-PROD-001   产品目标
V-PRIN-001   设计原则
V-DOM-001    领域不变量
V-CTRL-001   控制边界
V-TRANS-001  透明性要求
V-SCOPE-001  范围与非目标
V-ACC-001    验收要求
V-DERIVE-001 设计派生规则
```

正文先用自然语言解释概念，再用规范条目表达可追溯约束。下游设计文档必须引用这些 ID，而不是依赖易变的行号。

## 2. Lens 是什么

### 2.1 一句话

Lens 是以信息透明为入口、以用户可操作性为主旨的独立 Agent harness：AI 负责执行，人全面掌控。

### 2.2 产品与仓库边界

Lens 是产品，包含后端核心和未来的多形态前端；`lens-core` 是本仓库中的 TypeScript、跨平台、headless 后端核心。前端通过 control API 和事件流消费核心能力，不能反过来成为领域事实来源。

`Harness` 指驱动一次模型–工具协作循环的核心概念；承载它并提供通信边界的进程才是 server。Provider 只提供 LLM 请求、流式响应、能力声明和错误归一化，Agent loop、权限、工具执行、上下文、历史和追溯由 Lens 管理。

| ID | Status | Level | Requirement |
|---|---|---|---|
| V-PROD-001 | stable | 必须 | Lens 必须独立拥有 Agent harness 与用户控制能力，不把 Codex、Claude Code 或 OpenCode 当作宿主。 |
| V-PROD-002 | stable | 必须 | `lens-core` 必须保持 headless、跨 Windows / Linux / macOS，并通过稳定的控制边界供前端消费。 |
| V-PROD-003 | stable | 必须 | Provider 只能负责 LLM 能力，不能拥有 Lens 的 Agent loop、工具执行、权限、历史或用户控制。 |
| V-PROD-005 | provisional | 应当 | Lens 应支持多个 Provider/Model、Owner 定义的 Model Preset 和组合多个 Preset 的 Model Profile，用于视觉、前端、文本、代码等不同场景；Preset 的核心字段使用 Lens 可移植 schema，Provider 专有参数放在经 adapter schema 校验的 `adapterConfig` 中，禁止秘密、Prompt 和未定义字段；被 Profile、Agent 或历史 request 引用的 Preset revision 不得物理删除，只能退役/停用，停用只阻止新 request，迁移必须创建新的 Preset/Profile revision；Profile 只允许一层引用 Preset，不允许 Profile 嵌套 Profile，也不做 provider/model、fallback、参数或能力要求的字段级 override；需要不同配置时创建新的 Preset revision；Preset 可声明视觉输入、tool calling、structured output、最小上下文容量等能力需求；模型配置选择必须显式、可追溯，不能根据自然语言隐式改变；每次选择必须形成可追溯的 Profile/Preset/config/request snapshot，且不改变权限或 Context 控制边界。 |
| V-PROD-006 | provisional | 应当 | Lens 应内置最小核心工具集作为 Lens-owned 一等 Capability：`read`/`grep`/`glob`（只读）、`edit`/`write`/`bash`（副作用）、`apply_patch`（复用 plan-patch 契约）；MCP 作为外部扩展。这是 V-PROD-001 独立 harness 的试金石——工具的 Call/Result/revision/脱敏必须全受 Lens 控制，不得整体外委给 MCP。 |
| V-PROD-007 | provisional | 应当 | Provider 能力声明应包含 `cache_support` 与 `price`；Effective Context snapshot 组装时应标记静态前缀（system prompt、AGENTS.md 规则链、Skill 摘要、内置工具 schema）为 cacheable，动态段（Window、Call Result）不 cache；Lens 应提供累积 token/USD 的 cost projection（见 V-TRANS-008）。 |

## 3. 要解决的问题与目标用户

### 3.1 问题

现有编程 Agent 往往展示部分输出，却不能让用户完整查看、理解和操作：

- LLM 实际收到的完整 Effective Context；
- Compression 如何改变 Window 和后续输入；
- Skill、MCP、tool、function 的来源、精确 Call 和 Result；
- 权限规则、风险判断、审批原因和执行前后的状态；
- Plan、subagent、重试、revision 与外部副作用之间的关系；
- 失败尝试、断线、删除和修订之后仍可追溯的事实链。

用户因此只能在“相信 AI”和“完全手工”之间选择。Lens 要把这些信息和控制动作做成软件能力，让用户检查、修改、暂停、恢复、重放和追溯，而不替用户决定产品或工程意图。

### 3.2 目标用户

首版面向个人开发者和 1–5 人、经验混合的小团队，优先验证 Coding 任务闭环。首版每个运行实例只有一个 Owner，可以由多个 Client 代表该 Owner 操作；不支持同一实例内多人 membership、role 或独立项目成员权限。

| ID | Status | Level | Requirement |
|---|---|---|---|
| V-PROD-004 | stable | 应当 | Lens 应优先解决 Coding 任务中的上下文、执行控制和工程追溯问题。 |
| V-SCOPE-001 | stable | 禁止 | 首版禁止把多人共享同一 Lens 实例的独立身份、角色或项目成员权限当作已支持能力。 |

## 4. 核心原则

### 4.1 Transparency

透明不是单一的“显示日志”，而是三个相互关联的维度：

1. **信息流可见**：用户能看到影响 Agent 行为的有效信息、原始信息、来源和修订关系。
2. **执行前可请示**：对需要用户判断的 Capability Call、Plan 或高风险动作，系统能展示风险和原因，并在需要时等待 Owner 决定。
3. **执行后可审计与恢复**：用户能追溯事实、审批、调用、Result、revision、重试和外部影响，并能在安全边界内修订、重放或恢复。

当前领先假设是先以信息流可见作为入口，同时为执行前请示和执行后审计预留完整设计边界；三者的产品侧重仍需真实任务验证。

| ID | Status | Level | Requirement |
|---|---|---|---|
| V-TRANS-001 | stable | 必须 | 用户必须能查看 History、Window、每次 LLM 实际收到的 Effective Context、Compression、LLM 流、Call、Result、审批、事件和有效影响。 |
| V-TRANS-002 | stable | 必须 | 已发送的 Effective Context snapshot 和原始事实不得被用户 revision 覆盖；修改必须产生可追溯的新表达，并只影响后续调用。 |
| V-TRANS-003 | stable | 必须 | 原始 Capability Result 必须保留；Owner revision 可以成为新的有效影响事实，但必须明确标记为 `owner-asserted`。 |
| V-TRANS-004 | provisional | 应当 | 产品应同时支持信息流可见、执行前请示和执行后审计三个透明维度；真实任务验证前不得把任一维度宣称为唯一头条含义。 |

### 4.2 User operability

用户可操作性意味着用户不只是观看者。Owner 能在安全边界内查看、修改、禁用、重排和恢复 Lens 管理的信息，也能中断、取消、重试和单独控制 subagent。所有控制动作必须保留原始事实和因果关系。

| ID | Status | Level | Requirement |
|---|---|---|---|
| V-PRIN-001 | stable | 必须 | AI 负责执行，Owner 保留产品、工程、安全和合并判断权。 |
| V-PRIN-002 | stable | 必须 | 用户控制必须通过显式领域 command、状态、版本、幂等和审计约束表达，不能依赖 UI 的隐式行为。 |
| V-PRIN-003 | stable | 必须 | 修改、审批、重放、归档、隐藏、删除和重试都必须能追溯到 actor、因果和结果。 |

### 4.3 Engineering Mastery

需求、设计、决策、验证、追溯和复盘不是只靠人脑或外部流程维持的纪律，而应成为 Agent 的一等能力。Lens 自动留下最小但可用的追溯，不替用户决定产品和工程意图。

| ID | Status | Level | Requirement |
|---|---|---|---|
| V-PRIN-004 | stable | 必须 | 设计、实现和验证必须能从产品意图追溯到领域约束、决策、实现和证据。 |
| V-PRIN-005 | stable | 应当 | Lens 应把构想、设计、决策、验证和复盘连接为可操作的信息链，而不是只生成一次性文本。 |
| V-PRIN-006 | provisional | 应当 | Engineering Mastery（驾驭工程）应成为 Lens 的核心产品能力：需求、变更、验证、决策和证据应形成可操作、可追溯的工程闭环；透明和用户可操作性既是入口，也是该闭环的支撑。具体自动化程度和证据粒度由下游设计与真实任务验证逐步收敛。 |

## 5. 产品与领域模型

### 5.1 持久化与执行层级

Lens 的持久化和执行关系为：

```text
Project → Task → Thread → Agent → Run
```

- 一个 Task 恰好拥有一个 root Thread 和 Main Agent。
- 其他 Thread 是带 parent 引用的 subagent 子节点；每个 Thread 绑定且仅绑定一个 Agent。
- 主 Agent 与 subagent 是同一种完整 Agent；subagent 只增加来源和当前托管关系，不另设对象类型或专属生命周期。
- Agent 拥有独立的 History、Window、Effective Context、Compression、Plan、权限、Provider/model、Capability、Skill、事件视图和 Run。
- Conversation 是未来面向用户的连续交互容器，可以包含多个 Run，但不等同于一次执行；当前跨 Run Context 默认不自动继承。

| ID | Status | Level | Requirement |
|---|---|---|---|
| V-DOM-001 | stable | 必须 | 每个 Task 必须拥有且仅拥有一个 root Thread；每个 Thread 必须绑定且仅绑定一个 Agent。 |
| V-DOM-002 | stable | 必须 | subagent 必须使用独立 Thread 和 Agent，不得隐式共享主 Agent 的 Context、权限、Compression 或运行配置。 |
| V-DOM-003 | stable | 应当 | Context、配置和结果的继承必须显式记录；默认不跨 Agent 或跨 Run 隐式共享。Subagent handoff 只传递可追溯的不可信结果快照，不携带权限、Policy、Context 或 Capability 授权；父 Agent 后续行动必须重新经过自身控制管线。 |
| V-DOM-004 | open | 未决 | Conversation 的公开 API 和跨 Run Context 选择方式尚未确定；设计必须保留显式选择或 snapshot 边界，不得默认自动继承。 |

### 5.2 Context 与信息视图

- **History**：最后一次 Compression 之前的不可修改信息段。
- **Window**：最后一次 Compression 到当前的消息、调用和结果段，是用户可操作的主要信息段。
- **Effective Context**：Lens 合成并实际发送给 Provider 的完整有序输入，可精确只读查看。
- **Compression**：在接近 Provider 限制或 Owner 手动触发时生成的结构化摘要；完整历史可查看，当前有效摘要可以被 revision。
- **Memory**（future）：跨 Run 持久化、**主动召回**并影响后续 Effective Context 的显式 Context source；必须项目隔离、Owner 可查看/修改/删除、带版本与 provenance。不得隐式写入或自动跨 Run 召回。与 Traceability 区分：Memory 主动影响未来决策，Traceability 只被动查询已发生事实。
- **Traceability**：对已发生事实（Requirement、Change、Call/Result、Verification 等）的被动查询与追溯，基于事件流 + causation/correlation ref + projection，跨 Run 持久；不主动影响未来 Effective Context。工程纪律追溯链（Requirement→Change→Verification）走 Traceability，不需等 Memory 落地（见 V-DOM-010）。
- **Window revision**：Owner 对 Window 投影的版本化修改；不会改写原始事件，不自动重放。

| ID | Status | Level | Requirement |
|---|---|---|---|
| V-TRANS-005 | stable | 必须 | 用户必须能区分原始 History、Window、Compression、Effective Context snapshot 和 revision 后的有效内容。 |
| V-TRANS-006 | stable | 必须 | Owner 不能修改已经发送给 Provider 的 Effective Context snapshot，只能修改 Window 或上游来源以影响后续调用。 |
| V-TRANS-007 | stable | 应当 | 敏感原文应通过受审计的 Reveal session 或 Task Persistent Reveal 查看，默认不在 UI、事件和 backend logs 中泄露。 |
| V-TRANS-008 | provisional | 应当 | 成本（token/USD）应作为透明支柱的延伸对用户可见（cost projection），与 Effective Context、Call/Result、审批同属可审计信息（见 V-PROD-007）。 |
| V-DOM-010 | provisional | 应当 | Traceability（被动追溯已发生事实，事件 + projection，跨 Run 持久）与 Memory（主动召回影响未来 Effective Context，future）必须区分；工程纪律追溯链走 Traceability，不得因 Memory 推迟而阻塞。 |

### 5.3 Agent、Run 与状态轴

- **Run** 是 Agent 在所属 Thread 中的一次具体执行尝试。
- Agent lifecycle、Agent activity 和 Run lifecycle 是三个正交状态轴。
- Interrupt 暂停同一 Run，Cancel 终结 Run，Retry 派生新的 Run，不覆盖失败尝试。
- Run 终止后，仍 open 的 Agent 可以继续使用；closed Agent 必须显式 reopen 后才能创建新 Run。
- Owner-direct execution 可以在 terminal Run 下追加 post-terminal execution segment，但不重开或改写原 Run 的 terminal 状态。

| ID | Status | Level | Requirement |
|---|---|---|---|
| V-DOM-005 | stable | 必须 | Agent lifecycle、Agent activity 和 Run lifecycle 必须分别表达，不能从其中一个状态轴静默推导另外两个。 |
| V-DOM-006 | stable | 必须 | Retry 必须派生新 Run；原 Run 的事实、状态和失败尝试不得被覆盖。 |
| V-DOM-007 | stable | 必须 | Owner-direct execution 不得通过重开 terminal Run 或让 Capability Call 脱离 Run 来表达。 |
| V-DOM-008 | stable | 必须 | Project、Task、Thread 的 `archiveState` 与 Task 的 `completionState` 必须保持正交；Archive/Restore 不得隐式 complete/reopen，complete/reopen 也不得隐式 Archive/Restore；active child under archived ancestor 是合法状态。 |
| V-DOM-009 | provisional | 应当 | 应新增轻量 Progress domain：Run 内 Agent 维护的实时 checklist（step: `pending`/`in_progress`/`completed`），用户可见可干预、默认存在；与 Plan 正交——Plan 是需审批的工作流契约（重/可选，V-SCOPE-004），Progress 是实时进度视图（轻/默认）。一个 Run 可同时有 Plan + Progress，也可只有 Progress。 |

### 5.4 Plan、Capability、Wait 与 Result

- Agent 最多拥有一个 Plan aggregate；多个方案或执行阶段通过 revision/iteration 表达。
- Plan 不作为所有执行的强制入口，但有 Plan 时执行必须尊重其批准、绑定和 revision 语义。
- Capability 是 Lens 管理的统一可执行抽象，包含 LLM 产生的 Call 和 Owner-direct command。
- LLM 产生的 Call 必须进入 pending、Access、Risk、Policy 和 approval 管线。
- Wait 表示 Run 暂停推进时的待解决对象，解决动作必须与 Wait kind 对应。
- Result 保留 Capability 原始返回；Owner 可以追加 revision，不能覆盖原始值或反向改写已终结 Run 的状态。

| ID | Status | Level | Requirement |
|---|---|---|---|
| V-CTRL-001 | stable | 必须 | Agent/LLM 产生的每个 provider tool-call intent 必须先记录为可追踪 Call；合法 Capability Call 随后必须经过 Access、Risk、Policy 和 approval 管线，工具不存在或参数无效的 intent 以失败 Result 收束且不得执行。 |
| V-CTRL-002 | stable | 必须 | Owner-direct command 可以绕过 Agent/LLM 安全管线，但必须遵守自身的 schema、状态、版本、幂等、显式确认和审计契约。 |
| V-CTRL-003 | stable | 必须 | Plan、Call、Wait、Result 和 Owner-direct segment 的关系必须可从事件和 projection 中解释。 |

## 6. 执行、控制与安全边界

### 6.1 Provider 与 Runtime

Lens 自己负责 Agent loop、Context、权限、工具执行、历史、事件和恢复。Provider adapter 只负责 LLM 调用、流式输出、能力声明和错误归一化；Harness 只依赖 typed ModelPort，不绑定具体 Provider SDK。

Lens 支持多个 Provider/Model，并允许 Owner 定义命名的 Model Preset 与组合多个 Preset 的 Model Profile。Preset 至少表达用途/场景描述、primary provider/model、可选的有序 fallback、版本、能力需求和非秘密模型参数；Profile 按 request role 绑定 `executionPreset`、`compressionPreset` 和 `reviewPreset`。Profile/Preset 选择必须显式且不根据自然语言隐式切换；未配置 Compression preset 时才显式回退到 execution preset，Review 不跟随执行 Agent 自动切换。Preset 和 Profile 不携带隐式 system prompt、Skill、工具集或权限策略；这些分别由 Context/Skill、Capability registry 和 Policy 表达。选择后，Profile/Preset revision、实际解析结果、配置版本和 request snapshot 必须可追溯。它们是模型路由与配置对象，不是权限、Policy、Context source priority 或 Capability 授权对象；自动按场景路由、作用域、fallback 细节和可用性策略见 [OPEN-DECISIONS](./OPEN-DECISIONS.md#od-model-presets)。

Node 与 Bun 是产品方向上的首等 runtime，pnpm 是默认包管理器；产品级构建、测试和跨 runtime 基线仍需验证。

### 6.2 Owner、Client 与 Control API

首版每个 Lens 实例只有一个 Owner，可以由多个 Client 代表该 Owner 操作。认证 Client 具有可信 clientId；免认证 loopback 连接统一记录为 `owner/local-anonymous`，不声称能够识别具体本地进程。

Control API 负责 Command、Query、事件订阅、认证和错误；它不能绕过领域规则自行改变事实。首版使用本机 HTTP Command/Query 与 SSE 事件流，未来 WebSocket 必须复用同一事件、cursor 和 command contract。

| ID | Status | Level | Requirement |
|---|---|---|---|
| V-CTRL-004 | stable | 必须 | 首版 control plane 必须围绕单 Owner、多 Client 闭合，不得在未设计 membership、role 和撤权前引入多人身份。 |
| V-CTRL-005 | stable | 必须 | 所有外部控制必须经过 command schema、状态、版本和幂等校验。 |
| V-CTRL-006 | provisional | 应当 | 默认应使用 loopback；外部绑定必须显式开启并经过认证和独立安全设计。 |
| V-CTRL-007 | open | 未决 | HTTP route 形态、Bearer token 防重放策略和 WebSocket 是否必要，不能在第一个真实前端出现前被最终固化。 |
| V-CTRL-008 | stable | 必须 | Lifecycle Hook/Extension 只能观察 typed event/query 并产生可审计的派生输出，不得直接修改 Context、Policy、权限、Call 或 Event；需要改变状态时必须提交 typed command，经过正常控制、权限和审计流程。 |
| V-CTRL-009 | stable | 必须 | 当 Agent/LLM 自动选择 Capability 时，匹配必须依据 Lens-owned registry 或 Owner 显式确认的、版本化结构化 operation ID 与 Capability contract；contract 至少包含不可变 contract version、输入 schema、Result schema、effect/Risk、幂等、取消和影响对象。不兼容变化必须创建新的 contract version，不得原地重绑已有 request、Call 或 Result；历史 Call 使用新版本必须由 Owner 显式 replay/override。Lens-owned operation contract 可以是全局的；Owner 的优先级映射默认按 Project 隔离，全局 baseline 必须允许 Project 显式禁用或替换，但只能由 Owner command 创建 mapping revision，项目文件、Skill、MCP manifest、Provider 或模型只能提供候选；实际 mapping scope/revision 必须进入 request snapshot。不得依据工具名称、自然语言相似度或模型猜测。registry 必须能表达特化关系和版本化优先级；副作用不可互换的候选必须表达为不同语义操作；没有唯一最高优先级时必须交给 Owner 决定，不得按注册顺序或模型偏好暗中选择。MCP、Skill、Provider 或模型自报元数据不能自我授予优先级、创建 Capability 或扩大执行面。满足能力、配置和权限要求的特化 Capability 必须优先于通用 Capability。模型可见工具面按语义重叠限制：通用 Capability 可继续用于不重叠的操作，重叠操作由 registry/Policy 阻止。每个 request snapshot 必须固定 registry revision 和模型可见工具面；revision 只影响后续 request，不得重绑已发送 request 或 pending Call。Effective Context 应优先提供特化工具；Lens 不得猜测或重写任意 Shell 文本。通用 `shell.execute` 不自动等价于其中的具体操作；需要限制具体 Shell 命令时由结构化 Policy 表达。模型仍请求通用实现时，结构化 Call 必须拒绝并返回可修复错误；特化 Capability 被拒绝、不可用或执行失败时，不得由 Agent 静默退回通用实现。Owner-direct command 可以显式选择通用 Capability，但必须展示特化候选、独立校验 schema/目标/registry revision、重新计算 Risk/Policy 并记录为 override；它不修改原 Call，Owner 确认是最终授权。 |

### 6.3 权限、风险与审批

权限回答“能否执行”，审批回答“如何放行”。Access、Risk、Policy 和 approval 必须保持概念分离。未知风险按 `ask` 处理；运行时默认保守，但最终安全策略可由 Owner 配置。所有安全相关实现必须由人逐行审查。

| ID | Status | Level | Requirement |
|---|---|---|---|
| V-SEC-001 | stable | 必须 | 未知风险必须进入 `ask`，不得静默自动放行。 |
| V-SEC-002 | stable | 应当 | 默认风险策略应保守，且必须向 Owner 展示风险等级、规则命中和审批原因。 |
| V-SEC-003 | stable | 必须 | 认证、授权、加密、输入校验、密钥处理和外部执行边界必须经过人工安全审查。 |
| V-SEC-004 | provisional | 禁止 | 在本地威胁模型完成前，不得声称 `trusted-local` 能防御恶意本地进程。 |
| V-SEC-007 | provisional | 应当 | Lens 应提供有边界的执行环境：在平台能力允许时支持 workspace-write、网络白名单和 OS 级隔离；在不能提供同等隔离的平台，必须明确暴露 cwd、输出、超时、进程归属和取消限制。取消、强制终止和无法确认的外部结果必须保留可审计的 unknown-outcome 语义，不得伪造跨平台安全等价。 |
| V-SEC-008 | provisional | 应当 | 在权限层（untrusted material 不自动提升权限）之上，应增加行为层注入防护：副作用工具（`bash`/`edit`/`write`）若 payload 引用 untrusted 来源（工具结果/文件/MCP）且含疑似指令，即使 Policy 允许也应触发 `ask`；与 sandbox（V-SEC-007）正交——行为层防劫持，sandbox 限爆炸半径。 |

### 6.4 事实、事件与删除

Event 是不可变事实来源，projection 是查询视图。用户修改、审批、重试、Archive 和 Hide 都通过追加事件表达；Delete 是明确确认后的物理清除流程，不得被描述为普通追加事件。原始事件默认永久保留，删除后只留下不含原始 payload 的最小 tombstone。

| ID | Status | Level | Requirement |
|---|---|---|---|
| V-EVENT-001 | stable | 必须 | 原始事件、原始 LLM 请求/响应、Context snapshot、Call、Result、审批、revision 和重试事实不得被覆盖。 |
| V-EVENT-002 | stable | 必须 | Event 必须能表达 actor、scope、aggregate version、causation 和 correlation，使产品行为可回放和追溯。 |
| V-EVENT-003 | stable | 必须 | Projection 可以重建，但不能成为唯一事实来源。 |
| V-EVENT-004 | stable | 必须 | Delete 必须显式确认并保留最小删除审计，不得承诺备份或外部副本可恢复。 |

### 6.5 敏感信息与存储

敏感信息存储必须预留 `StorageEncryptionProvider` boundary；在整库加密方案完成安全设计和人工审查前，不得声称支持加密存储、用弱加密冒充整库加密或以字段混淆替代加密。

临时 Reveal session 最大 scope 为单 Task，读取全部审计且 backend 重启后失效。Task Persistent Reveal 是 Task 自带的版本化 `enabled | disabled` 配置，默认关闭；开启后整个 Task Thread 树跨重启返回原文，但每次读取仍审计。该能力继承当前 `trusted-local` 边界。

| ID | Status | Level | Requirement |
|---|---|---|---|
| V-SEC-005 | provisional | 必须 | 在整库加密方案完成跨 Node、Bun、Windows、Linux、macOS 和人工安全审查前，Lens 不得宣称支持加密存储。 |
| V-SEC-006 | stable | 必须 | 敏感原文读取必须受 scope、actor、TTL 或 Task 配置约束，并留下审计事实。 |

## 7. 产品范围与非目标

### 7.1 目标产品能力

目标产品优先完成 Coding 任务闭环，覆盖：

- Agent loop、History、Window、Effective Context 和 Compression；
- Plan、权限、MCP/tool/function、Skill、subagent、Retry 和中断；
- 原始事件、revision、projection、事件恢复和历史追溯；
- 多 Provider，Provider 只负责 LLM；
- 用户可定义的多 Provider/Model 场景化 Model Preset；
- headless control API 与事件流；
- Owner 对上下文、Call/Result、Plan 和 subagent 的可操作控制。

### 7.2 首版明确不做

| ID | Status | Level | Requirement |
|---|---|---|---|
| V-SCOPE-002 | stable | 禁止 | `lens-core` 首版不内置 webui、tui、gui 或移动端。 |
| V-SCOPE-003 | stable | 禁止 | Lens 首版不训练基础模型，也不承诺 Provider 未返回的隐藏 reasoning。 |
| V-SCOPE-004 | stable | 禁止 | Plan 不是所有执行的强制入口。 |
| V-SCOPE-005 | stable | 禁止 | 首版不提供多人 membership、role 或项目成员授权。 |
| V-SCOPE-006 | provisional | 应当 | Lens 应保持本地优先，并以 MIT 许可发布；公开贡献政策和商业姿态仍需单独确认。 |

## 8. 关键场景与验收标准

### 8.1 Context 控制

Owner 能查看 History、Window、Compression、每次实际发送的 Effective Context 和全部压缩历史；在安全边界内修改 Window，并使 revision 影响下一次调用而不是篡改已发送 snapshot。

### 8.2 安全执行

LLM 产生 Call 后，Owner 能看到精确 payload、来源、风险、规则命中和审批原因；Call 进入 pending 管线，按审批模式自动放行、自动审查、等待确认或拒绝。MCP activation 只确认连接配置和 catalog，不授予其中所有 Capability 自动执行权；每个 MCP Call 仍独立经过 schema、Access、Risk、Policy 和 approval 管线。Review LLM 只能在 Policy 选定 `auto-review` 后给出本次审查结果，`allowed` 不得覆盖 Access、Risk、Policy 或 Owner 规则。

### 8.3 工程闭环

用户或 LLM 可以创建和修订 Plan；执行产生文件、命令和外部影响的追溯链。测试执行必须同时产生最小结构化 Verification 事实，包含测试目标、运行环境、通过/失败、输出摘要和与 Run/Change 的因果引用；追溯图谱应允许继续扩展，但不强制某一固定节点集合。Plan 不是所有执行的入口，但存在时必须能解释其批准、revision 和 Run binding。

### 8.4 多 Agent 协作

主 Agent 可以启动独立 subagent。Owner 能查看其输入、修改 Window、Compression、模型和配置，发送消息，获取结果，并单独中断、detach、adopt 或关闭它。父 Agent 读取的子结果是可追溯但不可信的证据，不自动授予父级权限或改变其 Context/Policy；父级后续行动必须重新经过自身 Call、权限和审批管线。

### 8.5 信息恢复

Client 断开事件流后能以 cursor 补发遗漏事件；revision、重试、Archive、Hide 和 Delete 都能解释原始事实、当前 projection 和 actor。删除后保留最小 tombstone，不伪造可恢复的原文。

| ID | Status | Level | Requirement |
|---|---|---|---|
| V-ACC-001 | stable | 必须 | Lens 的核心执行闭环必须支持流式 LLM、多 Capability Call、权限 Wait、follow-up、独立 interrupt/cancel/resume、精确 Effective Context snapshot 及 provenance/trust、可观测可取消的预算守卫、LLM 输出循环与 Capability selection loop 的安全中断、可追踪的 Call/Result（包括确定失败和 unknown outcome）、持久事件日志、重启回放、投影重建、command 幂等与版本冲突、recovery_required、断线续接和对象查询；用户请求必须能追溯到 Context、审批、Call、Result、Verification 和声明的外部影响。特化 Capability 的 operation ID、contract、优先级、工具面限制、registry revision 和 Owner override 也必须可追溯。 |
| V-ACC-002 | stable | 必须 | 验收必须同时检查正常执行、失败、取消、重试、断线恢复、revision 和安全边界，而不能只验证成功路径。 |
| V-ACC-003 | provisional | 应当 | 真实任务验证应覆盖具有代表性的不同 Coding 任务，以校验 Transparency、User operability 和 Engineering Mastery 三个产品支柱的价值。 |
| V-ACC-004 | provisional | 应当 | Lens 应支持独立 subagent 的 review、父子结果交接、独立 Context/权限、父级等待与取消传播，并保持原始子 Thread 事实可回放；子结果不得携带授权，父级后续 Call 必须重新经过自身管线。 |
| V-ACC-005 | provisional | 应当 | 每个 Task 至少应能关联 Requirement（用户请求/目标）、Change（文件 diff/commit/Run）和 Verification（测试事实），形成可追溯三段链；Design、Decision、Work item 和 Evidence 可以在此基础上扩展。 |
| V-ACC-006 | provisional | 应当 | 缺少追溯关联时，Run 可以完成，但必须标记 `traceability gap` 供 Owner 事后补全；纪律应成为可见欠债，而不是无解释的硬阻塞。 |

## 9. 设计派生与追溯规则

### 9.1 设计文档必须声明

每份架构、领域、事件、权限、API 或实现设计文档都必须说明：

- 来源：对应的 VISION 章节和规范 ID；
- 覆盖：满足了哪些 `stable` 或 `provisional` 条目；
- 假设：依赖了哪些暂定方向；
- 未决：哪些 `open` 条目被保留为可逆边界；
- 偏离：与 VISION 不同的地方及对应 ADR 或 OD；
- 验证：如何证明设计满足相关 VISION 条目。

### 9.2 变更传播

| ID | Status | Level | Requirement |
|---|---|---|---|
| V-DERIVE-001 | stable | 必须 | 设计文档不得静默偏离 VISION；偏离必须先形成 ADR、OD 或 VISION revision。 |
| V-DERIVE-002 | stable | 必须 | VISION 的规范变化必须列出受影响的下游设计文档，并同步更新或明确标记它们为 stale。 |
| V-DERIVE-003 | stable | 必须 | ADR/OD 的状态变化必须同步回 VISION 正文或来源映射表。 |
| V-DERIVE-004 | stable | 应当 | 新的产品意图应先更新 VISION，再生成或修改下游设计；单纯实现选择可以直接进入对应技术文档和 ADR。 |
| V-DERIVE-005 | stable | 必须 | 设计和验证结果必须引用稳定 VISION ID，不得依赖行号或临时文件名。 |

## 10. 暂定方向与未决事项

本节只保留会影响产品或设计方向的事项；完整的 Why、Reversibility 和 Revisit when 仍以 [OPEN-DECISIONS](./OPEN-DECISIONS.md) 为准。

| ID | Status | Level | 当前方向与设计限制 | 来源 |
|---|---|---|---|---|
| V-OPEN-001 | provisional | 暂定 | Transparency 同时覆盖信息流、执行前请示和执行后审计；真实任务验证前不固化唯一头条含义。 | [透明性的“头条含义”](./OPEN-DECISIONS.md) |
| V-OPEN-002 | provisional | 暂定 | 默认 loopback 和 `trusted-local` 只降低网页攻击面，不防恶意本地进程；实现 loopback listener、GUI launcher 或 Persistent Reveal 前必须完成威胁建模。 | [Local process threat model](./OPEN-DECISIONS.md) |
| V-OPEN-003 | open | 未决 | 外部绑定必须认证；Bearer token 与 RSA 是否共存、如何防重放，须在外部绑定实现前完成安全 spike。 | [Bearer token 防重放与外部认证策略](./OPEN-DECISIONS.md) |
| V-OPEN-004 | provisional | 暂定 | 各类 control transport 必须复用相同的 command、event 和 cursor contract；具体 transport 形态保持可逆。 | [WebSocket 与双向 transport](./OPEN-DECISIONS.md) |
| V-OPEN-005 | open | 未决 | Conversation API 与跨 Run Context 选择待真实客户端需求出现后确定；当前不自动继承 Context。 | [Conversation API](./OPEN-DECISIONS.md) · [跨 Run Context](./OPEN-DECISIONS.md) |
| V-OPEN-006 | provisional | 暂定 | 整库加密只预留 `StorageEncryptionProvider` boundary；在安全设计审查前稳定返回 `not_implemented`。 | [SQLite encryption](./OPEN-DECISIONS.md) |
| V-OPEN-007 | provisional | 暂定 | 产品级 Node/Bun、跨平台 CI、构建和测试基线尚未固化；核心接口保持 runtime-independent。 | [产品级 TypeScript 工具链](./OPEN-DECISIONS.md) · [测试框架与跨 runtime 基线](./OPEN-DECISIONS.md) |
| V-OPEN-008 | provisional | 暂定 | Memory 是未来显式、项目隔离、Owner 可控的 Context source；不得隐式写入或自动跨 Run 召回。 | [跨 Run Memory](./OPEN-DECISIONS.md#od-memory) |
| V-OPEN-009 | superseded | — | 旧条目把 Engineering Mastery 与阶段性实施计划绑定，已由 `V-OPEN-010` 取代。 | [工程纪律产品化细节](./OPEN-DECISIONS.md#od-eng-mastery-mvp) |
| V-OPEN-010 | provisional | 应当 | Engineering Mastery 是产品能力而非单阶段计划；Lens 应持续把需求、变更、验证、决策和证据连接为可追溯、可操作的工程闭环，具体自动化程度和证据粒度由下游设计与真实任务验证收敛。 | [工程纪律产品化细节](./OPEN-DECISIONS.md#od-eng-mastery-mvp) |

具体 transport、工具 timeout、多工具并发、Wait cardinality、流式响应存储粒度、Run 内 Turn/RequestAttempt、事件命名、commandId/expectedVersion 和其他实现选择仍在 OPEN-DECISIONS 或专题设计文档中维护，并通过来源映射保持可发现性。

## 11. ADR / OPEN-DECISIONS 来源映射

本表保证 VISION 能覆盖当前设计来源；映射不表示所有来源内容都进入规范正文。

### 11.1 Active ADR

| 来源 | Status | 当前结论在 VISION 中的落点 |
|---|---|---|
| [ADR-0004](./adr/0004-independent-agent-harness.md) | accepted | §2 Provider / Harness 边界；V-PROD-001、V-PROD-003 |
| [ADR-0005](./adr/0005-event-log-and-projections.md) | accepted | §6.4 事实、事件与删除；V-EVENT-001 至 V-EVENT-004 |
| [ADR-0006](./adr/0006-user-control-model.md) | accepted | §4.2、§5.2、§5.4；V-PRIN-001 至 V-PRIN-003、V-TRANS-001 至 V-TRANS-006 |
| [ADR-0007](./adr/0007-local-http-control-api.md) | accepted | §6.2 Control API；V-CTRL-004 至 V-CTRL-007 |
| [ADR-0008](./adr/0008-independent-subagents.md) | accepted | §5.1、§5.3、§8.4；V-DOM-001 至 V-DOM-003 |
| [ADR-0009](./adr/0009-single-owner-control-plane.md) | accepted | §3.2、§6.2；V-SCOPE-001、V-CTRL-004 |
| [ADR-0010](./adr/0010-rsa-request-signing.md) | accepted | §10 V-OPEN-003；具体签名契约仍由 Control API / ADR 维护 |
| [ADR-0011](./adr/0011-user-held-sqlite-encryption.md) | provisional | §6.5、V-SEC-005、V-OPEN-006 |
| [ADR-0012](./adr/0012-persistent-reveal-profiles.md) | superseded | 仅保留 superseded 历史，当前结果由 ADR-0014 表达 |
| [ADR-0013](./adr/0013-shared-agent-lifecycle.md) | accepted | §5.3、V-DOM-005 至 V-DOM-007 |
| [ADR-0014](./adr/0014-task-persistent-reveal.md) | accepted | §5.2、§6.5、V-TRANS-007、V-SEC-006 |
| [ADR-0015](./adr/0015-owner-post-terminal-execution.md) | accepted | §5.3、§5.4、V-DOM-007、V-CTRL-002 |
| [ADR-0016](./adr/0016-orthogonal-task-state-axes.md) | accepted | §5.1、§5.3；V-DOM-008；具体 Task state matrix 仍由 domain-model 维护 |
| [ADR-0017](./adr/0017-structured-policy-rule-targets.md) | accepted | §6.3；V-CTRL-001、V-CTRL-005、V-CTRL-009、V-SEC-001 |

### 11.2 Open Decisions

| Open Decision | Status | 是否进入正文 | VISION 落点或处理方式 |
|---|---|---|---|
| [测试框架与跨 runtime 基线](./OPEN-DECISIONS.md#od-test-runtime) | provisional | 仅映射 | 产品级工具链仍未固化；不提前规定测试 runner。 |
| [HTTP route 形态](./OPEN-DECISIONS.md#od-http-route) | open | 仅映射 | V-CTRL-005、V-CTRL-007 只规定 control contract 和安全边界，不固化 route。 |
| [Bearer token 防重放与外部认证策略](./OPEN-DECISIONS.md#od-external-auth) | open | 是 | V-OPEN-003；外部绑定必须认证，具体 bearer 策略需安全 spike。 |
| [WebSocket 与双向 transport](./OPEN-DECISIONS.md#od-websocket) | provisional | 是 | V-OPEN-004；未来 adapter 复用现有 command、event 和 cursor contract。 |
| [透明性的“头条含义”](./OPEN-DECISIONS.md#od-transparency) | provisional | 是 | V-OPEN-001；保留信息流、请示、审计三个维度。 |
| [项目姿态](./OPEN-DECISIONS.md#od-project-posture) | deferred | 是 | V-SCOPE-006；当前 MIT 与本地优先方向不等同于已决定商业或贡献政策。 |
| [无限循环保护与 LLM 输出循环检测](./OPEN-DECISIONS.md#od-loop-protection) | provisional | 是 | `V-ACC-001` 要求预算守卫和输出循环及时中断；默认数值、检测算法和 Run lifecycle 映射待真实任务验证。 |
| [多工具调用采用顺序还是并行](./OPEN-DECISIONS.md#od-multi-tool) | provisional | 是 | `V-ACC-001` 要求支持多 Capability Call；并发编排和副作用调度细节保持可逆。 |
| [Wait cardinality](./OPEN-DECISIONS.md#od-wait-cardinality) | deferred | 仅映射 | 目标模型保留 Wait 集合语义，首版运行时限制不升级为产品承诺。 |
| [真实模型与 provider adapter](./OPEN-DECISIONS.md#od-provider) | deferred | 仅映射 | V-PROD-003 与 ModelPort 先固定 provider 边界，不固化具体 Provider。 |
| [工具 timeout 与强制终止](./OPEN-DECISIONS.md#od-tool-timeout) | provisional | 是 | `V-ACC-001` 要求受控 adapter 的 timeout、取消、输出限制和 unknown outcome；完整 OS sandbox 与跨平台 force-kill 的细节待安全设计。 |
| [Run 历史是否需要持久化](./OPEN-DECISIONS.md#od-run-history) | provisional | 是 | `V-EVENT-001` 至 `V-EVENT-003` 和 `V-ACC-001` 要求可追溯的持久事件历史；具体存储实现由专题设计确定。 |
| [Server 是否允许远程访问](./OPEN-DECISIONS.md#od-remote-server) | deferred | 是 | V-CTRL-006、V-OPEN-003；外部绑定不得匿名，必须重新完成安全设计。 |
| [SQLite encryption](./OPEN-DECISIONS.md#od-sqlite-encryption) | deferred | 是 | V-SEC-005、V-OPEN-006；在安全设计和审查前只保留 boundary。 |
| [Event schema evolution](./OPEN-DECISIONS.md#od-event-evolution) | deferred | 仅映射 | V-EVENT-002 预留 schemaVersion 和 compatibility boundary，不提前选择 upcaster 策略。 |
| [流式响应的持久化粒度](./OPEN-DECISIONS.md#od-stream-capture) | deferred | 仅映射 | 保留 `StreamCapture` 可恢复边界，不提前固化 delta、artifact 与 Canonical Event 的具体分配。 |
| [Run 内 Turn 与 Provider request attempt](./OPEN-DECISIONS.md#od-run-turn-attempt) | deferred | 仅映射 | Run、Execution segment 和 Call 保持公开边界；Turn/attempt 的额外对象化保持可逆。 |
| [产品级 TypeScript 工具链](./OPEN-DECISIONS.md#od-toolchain) | provisional | 是 | V-OPEN-007；Node/Bun 与跨平台方向保留，产品级基线待验证。 |
| [跨 Run Memory](./OPEN-DECISIONS.md#od-memory) | provisional | 是 | V-OPEN-008；未来作为显式、项目隔离、Owner 可控的 Context source。 |
| [Model Preset / Profile](./OPEN-DECISIONS.md#od-model-presets) | provisional | 是 | V-PROD-005；Preset 是单模型叶配置，Profile 组合多个 Preset；自动路由、作用域和更复杂组合细节待收敛。 |
| [Local process threat model](./OPEN-DECISIONS.md#od-local-threat) | deferred | 是 | V-SEC-004、V-OPEN-002；`trusted-local` 不得被描述为恶意本地进程防护。 |
| [Conversation API](./OPEN-DECISIONS.md#od-conversation-api) | deferred | 是 | V-DOM-004、V-OPEN-005；当前不公开 Conversation endpoint。 |
| [跨 Run Context](./OPEN-DECISIONS.md#od-cross-run-context) | deferred | 是 | V-DOM-003、V-DOM-004、V-OPEN-005；不自动继承，未来显式选择或 snapshot。 |
| [Capability Call 失败的结果协议](./OPEN-DECISIONS.md#od-tool-failure) | provisional | 是 | 全局协议统一使用配对 `call.result`；确定失败为 `ok=false`，`unknown outcome` 单独表达；历史 adapter 可保留兼容映射。 |
| [commandId 去重与 expectedVersion](./OPEN-DECISIONS.md#od-command-id) | provisional | 仅映射 | V-CTRL-005 和 V-ACC-001 的全局控制要求；具体 outcome/recovery contract 由 Control API 设计展开。 |
| [loopback Host/Origin/CSRF 校验](./OPEN-DECISIONS.md#od-loopback-csrf) | provisional | 仅映射 | V-CTRL-006 的安全实现缺口；实现 listener 前完成威胁建模。 |
| [构想文档审计 T4–T8](./OPEN-DECISIONS.md#od-doc-audit) | deferred | 仅映射 | 产品与设计方向进入本 VISION；技术和文档治理事项继续留在专题文档与 retro。 |
| [Policy rule target 详细 schema 与匹配器](./OPEN-DECISIONS.md#od-policy-target-match) | provisional | 仅映射 | 结构化 selector 已由 ADR-0017 确定；详细字段、有限 matcher 和同层冲突优先级仍待首个 Policy aggregate 验证。 |
| [工程纪律产品化细节](./OPEN-DECISIONS.md#od-eng-mastery-mvp) | provisional | 是 | `V-PRIN-006`、`V-OPEN-010`、`V-ACC-005` 和 `V-ACC-006` 固化产品方向；自动化程度、证据粒度和验证方式仍由下游设计与真实任务验证收敛。 |

## 12. 维护与修订

VISION 是活的规范，不是一次性宣传文案。每次产品意图、领域边界、用户控制方式或验收标准发生变化，都必须：

1. 通过 Grill 识别受影响的术语、规范 ID、ADR、OD 和设计文档；
2. 对语义变化创建新 VISION ID，旧 ID 标记 `superseded` 或 `retired`；
3. 同步更新受影响的架构、领域、事件、权限或分阶段设计文档，或明确标记 stale；
4. 运行链接、ID、来源映射和设计覆盖检查；
5. 由人审查产品、安全和不可逆决策，不由 AI 单方面替用户拍板。

本文件的文件名是稳定入口 `VISION.md`，不创建 `VISION_final.md`、`VISION_new.md` 或并行版本文件。历史通过 Git、规范 ID、ADR 和 retro 保留。
