# 事件模型

## VISION coverage

- Source: [VISION](./VISION.md) §5.3、§6.4、§8.5。
- Covers: `V-EVENT-001`–`V-EVENT-004`、`V-DOM-005`–`V-DOM-009`、`V-TRANS-002`–`V-TRANS-003`、`V-CTRL-003`、`V-CTRL-008`–`V-CTRL-009`、`V-DERIVE-001`–`V-DERIVE-005`。
- Assumptions/open: `V-OPEN-004`、`V-OPEN-006` 影响 transport、事件版本迁移和存储实现；具体 EventUpcaster 策略仍未决。
- Deviations: 无已知产品语义偏离；当前仅实现现行 schemaVersion 和单 writer 是实现阶段边界。
- Validation: 事件 envelope、不可变性、revision、projection 重建、cursor 补发和 Delete 审计必须通过 schema、事务和恢复测试验证。

## 1. Event envelope

所有事件使用版本化 typed envelope：

```text
eventId
eventType
schemaVersion
occurredAt
actor
scope:
  projectId?
  taskId?
  threadId?
  agentId?
  runId?
aggregate:
  type
  id
  version
causationId?
correlationId?
payload
```

`payload` 由 `eventType` 的 JSON Schema 定义。`causationId` 表示直接因果来源，`correlationId` 连接一次用户意图或调用链。

当前只实现每个 eventType 的现行 schemaVersion，并预留 `EventUpcaster` compatibility boundary；没有第二版 schema 前不设计历史升级算法。读取到未知版本必须明确失败并保留原始数据，不猜测解析、不重写 payload。跨版本 projection 重建策略见 [OPEN-DECISIONS](./OPEN-DECISIONS.md)。

`eventId` 同时是全局唯一标识和严格有序 cursor。内部格式由固定宽度 UNIX 毫秒、事件存储在 SQLite 事务中分配并持久化的同毫秒序号、短 UUIDv4 随机段组成；时钟回拨时不得产生小于最后已提交事件的时间部分。客户端必须把 event ID 当作不透明字符串，不解析或自行生成。随机段的精确长度和编码属于存储实现细节，但必须满足碰撞预算并由唯一约束兜底。

`actor` 由服务端根据认证上下文和内部执行主体生成。认证的 Owner 命令同时记录 owner 与可信 clientId；免认证 loopback 命令记录 `owner/local-anonymous`，不能声称可识别具体本地 Client。Agent、review LLM 和系统动作记录各自主体类型及稳定 ID。客户端提交的 actor 字段不作为可信身份来源。

Client 自报的 MAC 地址或设备标签只能作为 unverified metadata 保存，必须与可信 actor 字段分离并在查询结果中明确标记不可验证。

`scope` 按事件所属层级填写，由每个 `eventType` 的 schema 声明必需字段。global 事件可以没有 scope ID；Project、Task、Thread、Agent、Run 事件依次带上自身及祖先 ID，不允许出现缺少祖先的孤立下级 ID。`aggregate` 标识被改变的领域对象及其连续事件版本；修改命令只有在 `expectedVersion` 匹配时才能追加下一版本。Aggregate version 不是 revision ID；Window、Result、Compression、Call 等 revision-bearing object 另使用 `revisionId`、`parentRevisionId` 和必要时的 `baseRevisionId` 形成各自链路，projection 只选择同一对象链上的有效 revision，不跨 aggregate 重绑。

Call、Result、Wait 事件必须带 runId；Call/Result 还带 segmentId，Result 另带 callId，Wait 必须带被阻塞目标引用。每个 provider 输出的 tool-call intent 在工具查找和 schema 校验之前先追加 Call 事实；未知工具或非法参数随后以配对 `call.result(ok=false)` 收束，不进入执行。合法 Call 才继续进入 Access、Risk、Policy 和 approval 管线。Retry 创建的新 Run、Owner replay 在最近 Run post-terminal segment 中创建的新 Call，都使用 causation refs 指向原对象，不改变原对象归属。

## 2. 不可变与 revision

- 原始 LLM 请求、响应、reasoning（provider 返回时）、History、Window、Effective Context snapshot、压缩、调用和返回都保留。
- 用户修改产生带领域前缀的 revision event（例如 `window.revised`、`result.revised`），`revision-created` 只作为非规范性统称，原始内容不覆盖。
- 后续 LLM 只使用有效 revision；修订内容标记 `modified by user`。
- 修改不自动重放；重放是独立 command，必须再次确认。
- Archive 和 Hide 通过追加事件表达，不清理原始事实。Delete 是用户明确确认后从当前实例活动存储物理清除的流程，必须记录操作者、范围和预期影响；备份与外部副本不在保证范围内。完成后只保留不含原始 payload 的最小 tombstone：目标类型、不可逆 ID 摘要、删除时间、actor、范围、因果引用和完成状态。tombstone 解释事件链断口并防止 ID 复用，不得用于恢复原对象。若客户端携带的 SSE cursor 已落入被清除的事件范围，服务端必须返回稳定的 `cursor_invalidated`/resync-required 结果或 tombstone 边界，不得伪造连续补发；客户端必须重新建立明确的同步边界。

## 3. 投影与恢复

SQLite 保存追加事件和投影表，并在同一事务中分配 event ID、递增 aggregate version、保存 command outcome、追加事件和更新核心 projection。任一核心 projection 更新失败则事务回滚；command 成功返回后，query 必须立即看到新状态。投影可以从事件库重建。SSE 使用 event ID 作为不透明 cursor；客户端断线后携带仍有效的最后 cursor，服务端从严格后继位置补发遗漏事件，并以无间隙方式切换到实时流；cursor 被 Delete/tombstone 边界失效时，返回 `cursor_invalidated`/resync-required，不把物理删除伪装成正常连续历史。

首版采用单 writer backend；event ID 分配、commandId 去重、事件追加和同步 projection 更新由该进程在 SQLite 事务中串行协调。多进程 writer 不属于首版保证。

command outcome store 永久保留 commandId、canonical request hash、actor、处理状态、outcome 和 event refs，以阻止晚到重复请求再次产生副作用。首次处理尚未终结时，后续相同 hash 的请求只有在处理 lease 未过期时返回 `in_progress`，不等待、不重新执行；lease 必须有 owner、heartbeat/deadline 和可审计的过期边界。lease 过期必须原子追加 `command.recovery-required` 事实并转为 `recovery_required`，防止进程内 worker 挂死后永久卡住。终结后返回原 outcome。该状态不等于外部副作用的 `unknown outcome`，不得自动重跑，Owner 必须用新的 commandId 提交显式恢复或派生 command，并以 causation ref 关联原 command。原 command 的事件和 outcome 不改写。恢复必须是新的领域 command，不得直接重放旧 payload。它属于审计/幂等底座；projection 重建或进程重启不得丢失去重能力。Delete 命中相关记录时，将其裁剪为只含 commandId、域分离不可逆 digest、actor/time 和 `deleted` outcome 的去重 tombstone，既不恢复 payload，也不释放该 commandId 供再次执行。

## 4. 事件分类

- `project.*`、`task.*`、`thread.*`、`agent.*`：对象创建、Agent close/reopen、级联归档、target-only/with-ancestors 恢复、Task completion intent/完成/重开、配置和 provider/model boundary。
- `command.*`：typed command 接受、`in_progress`、终态 outcome、幂等复用、hash 冲突、`recovery_required` 和新 command 对原 command 的 causation；recovery 必须是新的领域 command，不得把旧 payload 直接重放为隐式新意图；command record 不得绕过领域事件或重复副作用。
- `model.*`：Model Preset/Profile 的创建、revision、显式选择、role→preset resolution、能力需求校验、解析出的 provider/model、fallback/config snapshot、provider attempt、不可用与切换边界；事件不得保存凭据或秘密值，Profile/Preset 选择不伪造 Policy/权限授权。能力不匹配必须记录稳定的 `model_capability_mismatch`，首个持久化输出片段后的模型切换不得被记录为静默 fallback。
- `deletion.*`：删除预览确认、job 创建、分步清理、失败和最小 tombstone 完成。
- `run.*`：Run 创建、启动、暂停、恢复、完成、失败、取消，以及 owner-bootstrap 来源。
- `owner-execution.*`：post-terminal segment 创建、运行、完成、失败、取消与 unknown outcome；不改写所属 Run terminal event。
- `llm.*`：请求 attempt、规范化的流片段/ContentBlock、完成、usage/finish reason、带 `incomplete` Window 标记的部分失败、未产出时的 retry 和 fallback，以及 LLM output loop 与 Capability selection loop detection/interruption。Provider 原始协议只作为 adapter 输入，不成为对外事件 schema；Lens 必须保留足够的 request/response snapshot、Call/Result、检测依据和顺序信息以重建实际发送、接收、选择拒绝与中断边界。
- `history.*`、`window.*`、`effective-context.*`：History 边界、Window revision 持久提交、Effective Context 合成 snapshot。
- `skill.*`：目录查询、`skill-list`、`skill-load`、global baseline/project/global override `AGENTS.md` 自动加载、激活、禁用、版本和来源边界；无需人工审批，不产生虚构的外部 Call/Result。
- `mcp.*`：catalog resolution、shadowing、项目 manifest preview/confirm、配置 digest、启用、失效、连接和禁用；activation 只记录连接/catalog 确认，不伪造逐 Call allow，事件不保存秘密值。
- `compression.*`：触发、provider attempts/fallback、schema failure、原始结果、Owner revision、恢复和 compression-recovery Wait。
- `call.*`：provider tool-call intent、特化 Capability 候选/选择、pending、审批、执行、返回、修改、重放和 Owner-direct override；Call intent 必须先于工具查找和 schema 校验持久化，确定性校验失败也必须产生终结 Result。选择事件必须记录 operation ID、Capability contract version/digest、mapping scope、语义匹配、特化关系、声明来源、registry revision、配置/schema digest、候选、优先级、选择原因和是否发生 Owner 显式通用实现 override；没有唯一最高优先级或语义不可互换时，事件必须记录停止自动选择及 Owner ask 原因；MCP、Skill、Provider 或模型自报的候选不得被记录成已确认优先级；特化 Capability 被拒绝、不可用或执行失败时不得伪造自动 fallback。registry 或 contract 后续 revision 不得重绑已创建 Call，失效的已选 Capability 以确定性失败事件收束。执行时必须按固定 contract 校验输入、Result、effect/Risk、幂等、取消和影响对象事实；可修复特化拒绝 Result 必须保存稳定错误 code、operation ID、推荐 Capability/schema 和 registry revision，且不保存秘密。不兼容 contract 变化只能创建新版本；Override/replay 不得改写原 Call，必须以新的因果关联 Call/Result 表达，并记录版本迁移、Risk/Policy 重算和 Owner 最终确认。
- `verification.*`：测试或其他验证命令的目标、运行环境、配置 snapshot、开始/结束、通过/失败、输出摘要、原始输出 artifact 引用及与 Run/Change 的 causation/correlation；Verification 是结构化工程证据，不覆盖原始 Capability Result。
- `input.*`：Owner message/follow-up 的提交、排队、消费、`user-input` Wait 的创建/解决/失效；事件必须保留队列顺序和目标 request 边界，不把 follow-up 伪装成已发送的当前 request 内容。
- `wait.*`：Wait 创建、解决、失效和取消。
- `budget.*`：预算配置 snapshot、使用量、耗尽、suspended reason、retry 因果和调用树传播；预算耗尽不产生 budget-extension Wait。
- `plan.*`：创建、六态 lifecycle、独立 revision approval（approved/rejected/abandoned）、iteration、Run revision binding timeline 和 patch 应用。
- `progress.*`：Run 内 checklist 的创建、revision、step 状态变化和 Owner/Agent actor；每个事件必须带 runId、aggregate version、causation/correlation，原始 step 事实不可覆盖，projection 必须可从事件重建。Progress 不改变 Plan approval 或 Run lifecycle。
- `subagent.*`：启动 mode、父级 wait/parallel、完成边界自动 waiting、配置、消息、tell、结果通知、attempt-status、answer-get、模型边界、中断、detach 和 adopt 关系；answer handoff 保存原始子 Thread/event refs 和父级读取的 snapshot refs，但不携带权限或 Capability 授权。
- `policy.*`：结构化规则创建或 revision、规范化 target、规则命中、覆盖原因、受影响 active call-approval Wait 重算和 review 结果；未定义 target 或 matcher 不得静默转为 allow/deny。
- `reveal.*`：临时 session 打开/读取/关闭/过期/重启失效，以及 Task Persistent Reveal 开关 revision 和读取审计；事件不复制原文或 bearer grant。
- `authentication.*`：credential 文件 snapshot 加载、外部认证 fail-closed/recovery、RSA restart quarantine 与受限拒绝计数；事件不保存 token、public/private key、nonce、签名或请求 payload。
- `extension.*`：Hook/Extension 的注册或配置 snapshot、typed event/query 观察、派生输出和失败；事件不得把观察者伪装成领域 actor 或授权来源，扩展造成的状态变化必须通过独立 typed command 记录。

Archive 事件逐对象记录 cascade causation；Restore 记录 mode。Projection 必须支持 active child under archived ancestor，不得重新施加继承阻塞。

`task.completed` / `task.reopened` 保存实际 actor；Owner command 与 Agent tool 复用同一领域路径，但不得丢失来源差异。Agent completion intent 与最终 `task.completed` 分开记录；最终事件 causation 指向成功 Run 和 intent，失败或取消导致的 intent 失效也产生事件。

subagent 创建事件中的 origin parent refs 不可变；detach/adopt/close 只追加 currentCustodianRunId 的关系变化，成功或人工关闭子 Agent 时清空当前托管关系，projection 不得用当前托管者覆盖创建因果。

Review attempt、fallback、schema failure 和最终降级 `ask` 都产生 policy/review events；`allowed` 只能表示通过 Policy 已选定的本次 review stage，不得把它记录成 Policy revision 或 Owner authorization；不得把基础设施失败伪装成 review denied 或 allowed。

RSA restart quarantine 的开始、结束和拒绝计数产生不含签名、nonce 或请求 payload 的认证审计事件；隔离期使用单调时钟，不能因 wall-clock 回拨提前结束。

Agent rules/Skill 指令来源与结构化 Policy 必须使用不同事件字段和 projection，不得把自然语言“禁止”记录成已经强制执行的 deny decision。

取消事件记录 cooperative request、grace deadline、受控 adapter escalation 尝试和最终 outcome；跨平台 force-kill 不属于当前持久化纵切承诺。无法确认停止的 Call 使用 `unknown`，termination fence 之后收到的迟到 stream、tool-call 或 Result 只能追加事件，不创建或执行新 Call，也不改写取消时已知事实。

父 Run 仅取消自身时，自动 detach 子 Agent 的关系事件与 run.cancelled 使用同一 correlation，并由取消意图作为 causation；不得留下指向 terminal Run 的 currentCustodianRunId。Interrupt 产生 suspended Run 时不自动改写托管关系。

Policy revision 导致的 Wait 解决和 Call 执行以该 policy event 为 causation source；Policy 提交与各 Call 执行结果分别成为事件，后续执行失败不反向删除或回滚已提交的 Policy 事实。

Capability 原始 Result 先作为该 Call 的有效影响事实；Owner 可以追加 Result revision，使其成为新的有效影响事实。projection 使用最新有效 revision，同时必须保留并展示 `capability-reported` 原值与 `owner-asserted` 修订来源。事件保证每一版本是谁何时声明的，不保证 Capability 或 Owner 对外部世界的描述真实；任何纠正都追加事件，不改写原 Result。

Result revision 不触发已终结 Run 的状态重算。Run terminal event 保持执行当时结论；projection 可附加 owner-corrected impact，但不能用它覆盖 terminal status。

删除流程中的进度事件只能保存非敏感计数、摘要和错误，不得重新复制待删 payload。deletion job 完成后，其过程事件也按最小 tombstone 保留策略裁剪。

目标全局事件模型中，每个已接受的 Capability Call 都必须产生配对的终结 `call.result`：工具不存在、参数无效等确定失败使用 `ok=false`；外部副作用无法确认停止或完成时使用 `unknown outcome`，不得伪装成成功或静默缺失。原始错误与 Result revision 仍分别保留，不覆盖 Call 事实。

Phase 0 子集中，`TOOL_NOT_FOUND` 与 `TOOL_ARGUMENTS_INVALID` 仍不产生配对 `tool.result`，而是以 `harness.error(recoverable=true)` 表达；消费者重建 Phase 0 tool 生命周期时需把这两类 `harness.error` 识别为 tool.call 的失败终止符。这是历史兼容映射，不是目标协议。

## 5. 数据保护

当前唯一存储实现是 SQLite 明文。事件 schema 预留 storage-encryption capability/version metadata，但在加密设计解决前不得写入虚假的 `encrypted` 状态；启用请求必须失败为 `not_implemented`。UI 和 backend logs 不默认输出完整敏感 payload；敏感内容默认脱敏。Owner 可开启 reveal session 连续查看单对象至单 Task scope 的原文，不允许跨 Task；TTL 由 Owner 配置且可显式无限。打开、每次读取、关闭和过期都产生审计事件，事件只保存 grant digest，不保存 bearer grant。

backend 启动时，所有仍 active 的 Reveal session 追加 `reveal-session-invalidated`（reason=`backend_restart`）并失效；grant 验证状态不跨进程恢复。

每个 Task 还包含版本化 `persistentReveal=enabled|disabled` 配置，默认 disabled，不支持更细 filters。enabled 时整个 Task Thread 树的敏感查询跨 backend 重启直接返回原文，无需 bearer；每次读取记录 taskId、configVersion、actor 和目标 refs。只有 Owner command 可以启用，项目文件、Skill 和 Agent不能放宽。
