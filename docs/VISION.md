# Lens VISION

> 状态：**规范性上游文档**。本文件定义 Lens 的产品与设计意图，是架构、领域、事件、权限和分阶段设计文档的 canonical source。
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

ID 使用 `V-主题-三位编号`，不绑定章节编号：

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
| V-DOM-003 | stable | 应当 | Context、配置和结果的继承必须显式记录；默认不跨 Agent 或跨 Run 隐式共享。 |
| V-DOM-004 | open | 未决 | Conversation 的公开 API 和跨 Run Context 选择方式尚未确定；设计必须保留显式选择或 snapshot 边界，不得默认自动继承。 |

### 5.2 Context 与信息视图

- **History**：最后一次 Compression 之前的不可修改信息段。
- **Window**：最后一次 Compression 到当前的消息、调用和结果段，是用户可操作的主要信息段。
- **Effective Context**：Lens 合成并实际发送给 Provider 的完整有序输入，可精确只读查看。
- **Compression**：在接近 Provider 限制或 Owner 手动触发时生成的结构化摘要；完整历史可查看，当前有效摘要可以被 revision。
- **Window revision**：Owner 对 Window 投影的版本化修改；不会改写原始事件，不自动重放。

| ID | Status | Level | Requirement |
|---|---|---|---|
| V-TRANS-005 | stable | 必须 | 用户必须能区分原始 History、Window、Compression、Effective Context snapshot 和 revision 后的有效内容。 |
| V-TRANS-006 | stable | 必须 | Owner 不能修改已经发送给 Provider 的 Effective Context snapshot，只能修改 Window 或上游来源以影响后续调用。 |
| V-TRANS-007 | stable | 应当 | 敏感原文应通过受审计的 Reveal session 或 Task Persistent Reveal 查看，默认不在 UI、事件和 backend logs 中泄露。 |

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

### 5.4 Plan、Capability、Wait 与 Result

- Agent 最多拥有一个 Plan aggregate；多个方案或执行阶段通过 revision/iteration 表达。
- Plan 不作为所有执行的强制入口，但有 Plan 时执行必须尊重其批准、绑定和 revision 语义。
- Capability 是 Lens 管理的统一可执行抽象，包含 LLM 产生的 Call 和 Owner-direct command。
- LLM 产生的 Call 必须进入 pending、Access、Risk、Policy 和 approval 管线。
- Wait 表示 Run 暂停推进时的待解决对象，解决动作必须与 Wait kind 对应。
- Result 保留 Capability 原始返回；Owner 可以追加 revision，不能覆盖原始值或反向改写已终结 Run 的状态。

| ID | Status | Level | Requirement |
|---|---|---|---|
| V-CTRL-001 | stable | 必须 | Agent/LLM 产生的 Capability Call 必须经过 Access、Risk、Policy 和 approval 管线。 |
| V-CTRL-002 | stable | 必须 | Owner-direct command 可以绕过 Agent/LLM 安全管线，但必须遵守自身的 schema、状态、版本、幂等、显式确认和审计契约。 |
| V-CTRL-003 | stable | 必须 | Plan、Call、Wait、Result 和 Owner-direct segment 的关系必须可从事件和 projection 中解释。 |

## 6. 执行、控制与安全边界

### 6.1 Provider 与 Runtime

Lens 自己负责 Agent loop、Context、权限、工具执行、历史、事件和恢复。Provider adapter 只负责 LLM 调用、流式输出、能力声明和错误归一化；Harness 只依赖 typed ModelPort，不绑定具体 Provider SDK。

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

### 6.3 权限、风险与审批

权限回答“能否执行”，审批回答“如何放行”。Access、Risk、Policy 和 approval 必须保持概念分离。未知风险按 `ask` 处理；运行时默认保守，但最终安全策略可由 Owner 配置。所有安全相关实现必须由人逐行审查。

| ID | Status | Level | Requirement |
|---|---|---|---|
| V-SEC-001 | stable | 必须 | 未知风险必须进入 `ask`，不得静默自动放行。 |
| V-SEC-002 | stable | 应当 | 默认风险策略应保守，且必须向 Owner 展示风险等级、规则命中和审批原因。 |
| V-SEC-003 | stable | 必须 | 认证、授权、加密、输入校验、密钥处理和外部执行边界必须经过人工安全审查。 |
| V-SEC-004 | provisional | 禁止 | 在本地威胁模型完成前，不得声称 `trusted-local` 能防御恶意本地进程。 |

### 6.4 事实、事件与删除

Event 是不可变事实来源，projection 是查询视图。用户修改、审批、重试、Archive 和 Hide 都通过追加事件表达；Delete 是明确确认后的物理清除流程，不得被描述为普通追加事件。原始事件默认永久保留，删除后只留下不含原始 payload 的最小 tombstone。

| ID | Status | Level | Requirement |
|---|---|---|---|
| V-EVENT-001 | stable | 必须 | 原始事件、原始 LLM 请求/响应、Context snapshot、Call、Result、审批、revision 和重试事实不得被覆盖。 |
| V-EVENT-002 | stable | 必须 | Event 必须能表达 actor、scope、aggregate version、causation 和 correlation，使产品行为可回放和追溯。 |
| V-EVENT-003 | stable | 必须 | Projection 可以重建，但不能成为唯一事实来源。 |
| V-EVENT-004 | stable | 必须 | Delete 必须显式确认并保留最小删除审计，不得承诺备份或外部副本可恢复。 |

### 6.5 敏感信息与存储

当前只实现 SQLite 明文。整库加密预留 `StorageEncryptionProvider` boundary，但在安全设计和人工审查完成前，启用请求必须返回 `not_implemented`，不得用弱加密或字段混淆冒充整库加密。

临时 Reveal session 最大 scope 为单 Task，读取全部审计且 backend 重启后失效。Task Persistent Reveal 是 Task 自带的版本化 `enabled | disabled` 配置，默认关闭；开启后整个 Task Thread 树跨重启返回原文，但每次读取仍审计。该能力继承当前 `trusted-local` 边界。

| ID | Status | Level | Requirement |
|---|---|---|---|
| V-SEC-005 | provisional | 必须 | 在整库加密方案完成跨 Node、Bun、Windows、Linux、macOS 和人工安全审查前，Lens 不得宣称支持加密存储。 |
| V-SEC-006 | stable | 必须 | 敏感原文读取必须受 scope、actor、TTL 或 Task 配置约束，并留下审计事实。 |

## 7. 产品范围、非目标与阶段边界

### 7.1 目标产品能力

目标产品优先完成 Coding 任务闭环，覆盖：

- Agent loop、History、Window、Effective Context 和 Compression；
- Plan、权限、MCP/tool/function、Skill、subagent、Retry 和中断；
- 原始事件、revision、projection、事件恢复和历史追溯；
- 多 Provider，Provider 只负责 LLM；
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

### 7.3 当前实现状态

Phase 0 是可运行的最小纵切，用于验证模型–工具循环、错误恢复以及 HTTP Command/Query + SSE 事件闭环。它只实现 Run-scoped API，不包含完整的 Project、Task、Thread、Agent、Conversation、审批、SQLite 持久化、远程访问和全局 Event envelope。

Phase 0 的精简 `protocolVersion: "0.1"` 事件 envelope、进程内 EventStore 和 RunSnapshot 是验证边界，不是最终产品模型。全局领域事件、持久化、权限管线和多 Agent 能力必须按本 VISION 继续设计，不得从 Phase 0 缺失功能推导产品非目标。

## 8. 关键场景与验收标准

### 8.1 Context 控制

Owner 能查看 History、Window、Compression、每次实际发送的 Effective Context 和全部压缩历史；在安全边界内修改 Window，并使 revision 影响下一次调用而不是篡改已发送 snapshot。

### 8.2 安全执行

LLM 产生 Call 后，Owner 能看到精确 payload、来源、风险、规则命中和审批原因；Call 进入 pending 管线，按审批模式自动放行、自动审查、等待确认或拒绝。

### 8.3 工程闭环

用户或 LLM 可以创建和修订 Plan；执行产生文件、命令和外部影响的追溯链。Plan 不是所有执行的入口，但存在时必须能解释其批准、revision 和 Run binding。

### 8.4 多 Agent 协作

主 Agent 可以启动独立 subagent。Owner 能查看其输入、修改 Window、Compression、模型和配置，发送消息，获取结果，并单独中断、detach、adopt 或关闭它。

### 8.5 信息恢复

Client 断开事件流后能以 cursor 补发遗漏事件；revision、重试、Archive、Hide 和 Delete 都能解释原始事实、当前 projection 和 actor。删除后保留最小 tombstone，不伪造可恢复的原文。

| ID | Status | Level | Requirement |
|---|---|---|---|
| V-ACC-001 | stable | 必须 | 首个完整纵切必须覆盖多文件 bugfix、测试和 subagent review，并能从用户请求追溯到 Effective Context、审批、调用、Result 和声明的外部影响。 |
| V-ACC-002 | stable | 必须 | 验收必须同时检查正常执行、失败、取消、重试、断线恢复、revision 和安全边界，而不能只验证成功路径。 |
| V-ACC-003 | provisional | 应当 | 真实任务验证应至少覆盖三条不同 Coding 任务，以校验 Transparency 三个维度的产品价值。 |

## 9. 设计派生与追溯规则

### 9.1 设计文档必须声明

每份架构、领域、事件、权限、API 或分阶段设计文档都必须说明：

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
| V-OPEN-002 | provisional | 暂定 | 默认 loopback 和 `trusted-local` 只降低网页攻击面，不防恶意本地进程；loopback listener、GUI launcher 或 Persistent Reveal 纵切前必须完成威胁建模。 | [Local process threat model](./OPEN-DECISIONS.md) |
| V-OPEN-003 | open | 未决 | 外部绑定必须认证；Bearer token 与 RSA 是否共存、如何防重放，须在外部绑定实现前完成安全 spike。 | [Bearer token 防重放与外部认证策略](./OPEN-DECISIONS.md) |
| V-OPEN-004 | provisional | 暂定 | Phase 0 使用 HTTP + SSE；未来双向 transport 必须复用相同的 command、event 和 cursor contract。 | [WebSocket 与双向 transport](./OPEN-DECISIONS.md) |
| V-OPEN-005 | open | 未决 | Conversation API 与跨 Run Context 选择待真实客户端需求出现后确定；当前不自动继承 Context。 | [Conversation API](./OPEN-DECISIONS.md) · [跨 Run Context](./OPEN-DECISIONS.md) |
| V-OPEN-006 | provisional | 暂定 | 整库加密只预留 `StorageEncryptionProvider` boundary；在安全设计审查前稳定返回 `not_implemented`。 | [SQLite encryption](./OPEN-DECISIONS.md) |
| V-OPEN-007 | provisional | 暂定 | 产品级 Node/Bun、跨平台 CI、构建和测试基线尚未固化；核心接口保持 runtime-independent。 | [产品级 TypeScript 工具链](./OPEN-DECISIONS.md) · [测试框架与跨 runtime 基线](./OPEN-DECISIONS.md) |

未进入本节正文的 Phase 0 route、工具 timeout、多工具并行、Wait cardinality、事件命名、tool.call 失败形态、commandId/expectedVersion 和 branching 文档事项仍在 OPEN-DECISIONS 中维护，并通过来源映射保持可发现性。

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

### 11.2 Open Decisions

| Open Decision | Status | 是否进入正文 | VISION 落点或处理方式 |
|---|---|---|---|
| [测试框架与跨 runtime 基线](./OPEN-DECISIONS.md#od-test-runtime) | provisional | 仅映射 | 产品级工具链仍未固化；不提前规定测试 runner。 |
| [HTTP route 形态](./OPEN-DECISIONS.md#od-http-route) | open | 仅映射 | V-CTRL-005、V-CTRL-007 只规定 control contract 和安全边界，不固化 route。 |
| [Bearer token 防重放与外部认证策略](./OPEN-DECISIONS.md#od-external-auth) | open | 是 | V-OPEN-003；外部绑定必须认证，具体 bearer 策略需安全 spike。 |
| [WebSocket 与双向 transport](./OPEN-DECISIONS.md#od-websocket) | provisional | 是 | V-OPEN-004；未来 adapter 复用现有 command、event 和 cursor contract。 |
| [透明性的“头条含义”](./OPEN-DECISIONS.md#od-transparency) | provisional | 是 | V-OPEN-001；保留信息流、请示、审计三个维度。 |
| [项目姿态](./OPEN-DECISIONS.md#od-project-posture) | deferred | 是 | V-SCOPE-006；当前 MIT 与本地优先方向不等同于已决定商业或贡献政策。 |
| [无限循环保护是否进入产品行为](./OPEN-DECISIONS.md#od-loop-protection) | deferred | 仅映射 | 真实模型和长任务数据出现前，不固化最大轮次或默认 timeout。 |
| [多工具调用采用顺序还是并行](./OPEN-DECISIONS.md#od-multi-tool) | deferred | 仅映射 | 保留内部扩展边界，不提前选择副作用工具的编排方式。 |
| [Wait cardinality](./OPEN-DECISIONS.md#od-wait-cardinality) | deferred | 仅映射 | 目标模型保留 Wait 集合语义，首版运行时限制不升级为产品承诺。 |
| [真实模型与 provider adapter](./OPEN-DECISIONS.md#od-provider) | deferred | 仅映射 | V-PROD-003 与 ModelPort 先固定 provider 边界，不固化具体 Provider。 |
| [工具 timeout 与强制终止](./OPEN-DECISIONS.md#od-tool-timeout) | deferred | 仅映射 | V-CTRL-001 保留取消和安全边界，不提前承诺跨平台强杀语义。 |
| [Run 历史是否需要持久化](./OPEN-DECISIONS.md#od-run-history) | deferred | 仅映射 | 目标 V-EVENT-001 至 V-EVENT-003 需要可追溯历史；Phase 0 的进程内限制不改变目标。 |
| [Server 是否允许远程访问](./OPEN-DECISIONS.md#od-remote-server) | deferred | 是 | V-CTRL-006、V-OPEN-003；外部绑定不得匿名，必须重新完成安全设计。 |
| [SQLite encryption](./OPEN-DECISIONS.md#od-sqlite-encryption) | deferred | 是 | V-SEC-005、V-OPEN-006；在安全设计和审查前只保留 boundary。 |
| [Phase 0 与全局 Event envelope](./OPEN-DECISIONS.md#od-event-envelope) | provisional | 仅映射 | Phase 0 精简 envelope 不伪造全局身份；未来按版本化迁移衔接。 |
| [Event schema evolution](./OPEN-DECISIONS.md#od-event-evolution) | deferred | 仅映射 | V-EVENT-002 预留 schemaVersion 和 compatibility boundary，不提前选择 upcaster 策略。 |
| [产品级 TypeScript 工具链](./OPEN-DECISIONS.md#od-toolchain) | provisional | 是 | V-OPEN-007；Node/Bun 与跨平台方向保留，产品级基线待验证。 |
| [Local process threat model](./OPEN-DECISIONS.md#od-local-threat) | deferred | 是 | V-SEC-004、V-OPEN-002；`trusted-local` 不得被描述为恶意本地进程防护。 |
| [Conversation API](./OPEN-DECISIONS.md#od-conversation-api) | deferred | 是 | V-DOM-004、V-OPEN-005；当前不公开 Conversation endpoint。 |
| [跨 Run Context](./OPEN-DECISIONS.md#od-cross-run-context) | deferred | 是 | V-DOM-003、V-DOM-004、V-OPEN-005；不自动继承，未来显式选择或 snapshot。 |
| [tool.call 失败协议形态](./OPEN-DECISIONS.md#od-tool-failure) | deferred | 仅映射 | Phase 0 的 `harness.error` 与全局 `call.*` 映射待多消费者出现后确定。 |
| [commandId 去重与 expectedVersion](./OPEN-DECISIONS.md#od-command-id) | provisional | 仅映射 | V-CTRL-005 是全局目标；Phase 0 尚未实现，不得误读为已满足。 |
| [loopback Host/Origin/CSRF 校验](./OPEN-DECISIONS.md#od-loopback-csrf) | provisional | 仅映射 | V-CTRL-006 的安全实现缺口；listener 纵切前完成威胁建模。 |
| [Phase 0 event type 命名映射](./OPEN-DECISIONS.md#od-event-naming) | provisional | 仅映射 | Phase 0 `model.turn` 等短事件名与全局前缀的迁移边界。 |
| [构想文档审计 T4–T8](./OPEN-DECISIONS.md#od-doc-audit) | deferred | 仅映射 | 产品/设计影响已归并到本 VISION；技术、Phase 0 和治理候选继续按触发条件处理。 |
| [branching.md 任务分支命名](./OPEN-DECISIONS.md#od-branching) | deferred | 仅映射 | 文档治理事项，不改变 Lens 产品或设计意图。 |

## 12. 维护与修订

VISION 是活的规范，不是一次性宣传文案。每次产品意图、领域边界、用户控制方式或验收标准发生变化，都必须：

1. 通过 Grill 识别受影响的术语、规范 ID、ADR、OD 和设计文档；
2. 对语义变化创建新 VISION ID，旧 ID 标记 `superseded` 或 `retired`；
3. 同步更新受影响的架构、领域、事件、权限或分阶段设计文档，或明确标记 stale；
4. 运行链接、ID、来源映射和设计覆盖检查；
5. 由人审查产品、安全和不可逆决策，不由 AI 单方面替用户拍板。

本文件的文件名是稳定入口 `VISION.md`，不创建 `VISION_final.md`、`VISION_new.md` 或并行版本文件。历史通过 Git、规范 ID、ADR 和 retro 保留。
