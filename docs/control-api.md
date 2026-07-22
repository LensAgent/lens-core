# Control API

## VISION coverage

- Source: [VISION](./VISION.md) §5.4、§6.2–§6.5、§8。
- Covers: `V-CTRL-001`–`V-CTRL-009`、`V-DOM-008`–`V-DOM-009`、`V-EVENT-002`、`V-EVENT-004`、`V-SEC-001`–`V-SEC-008`、`V-TRANS-007`、`V-PROD-005`、`V-DERIVE-001`–`V-DERIVE-005`。
- Assumptions/open: `V-CTRL-007`、`V-OPEN-003`、`V-OPEN-004` 保留 HTTP route、外部认证和未来双向 transport 的可逆边界。
- Deviations: 无已知产品语义偏离；首版 HTTP/SSE 与当前单 Owner contract 是 Phase 0/当前实现边界。
- Validation: 每个 command/query 必须核对 schema、actor、状态、expectedVersion、幂等、审计、错误路径和事件结果；API 变更必须回链 VISION ID。

## 1. 目标

Control API 是前端、脚本和用户控制动作进入 Lens 的唯一 headless 入口。它提供 Command、Query 和事件订阅；不把领域事实隐藏在 UI 状态里。

首版实现本机 HTTP 与 SSE，未来提供 WebSocket adapter。HTTP route 形态仍保持可替换，service 层先固定 typed Command/Query 语义。

## 2. 协议规范

- HTTP 与未来 WebSocket 共用同一套领域 command/query/event contract；
- OpenAPI 3.1 描述 HTTP 请求、响应和错误；
- JSON Schema 描述 event envelope 和各类 payload；
- 每个 command 有全局唯一 commandId、服务端确定的 actor、目标对象、payload 和 correlation；
- 修改既有对象的 command 必须携带目标 aggregate 的 `expectedVersion`；创建命令在改变父级成员关系时携带父 aggregate 的 `expectedVersion`；
- 每个 query 只读 projection，不直接修改事件库。核心 projection 与 command event 同事务提交，因此成功响应后的 query 必须立即读到对应 aggregateVersion；不暴露正常写路径的 projector lag。

首版实例只有一个 Owner，但可以有多个 Client。经过认证时，凭据绑定可信 clientId，服务端从认证上下文构造 actor；免认证 loopback 请求统一归因到 `owner/local-anonymous`，并拥有完整 Owner 权限，包括安全不变量以内的 Policy 放宽、Delete、replay 和外部绑定配置。客户端声明的 clientId 仅可作为不可信诊断字段。多用户 membership、role 和按用户授权不属于首版 contract。

版本不匹配时，command 不追加领域变化事件，返回稳定 conflict error code、请求版本、当前版本和刷新目标。客户端必须重新读取后显式合并或重试，不允许静默 last-write-wins。commandId 只负责识别重复提交，不能替代版本检查。

commandId 永久去重。首次处理保存 canonical request hash（含 actor、target、expectedVersion 和 payload）、处理状态、outcome 及相关 refs；处理 owner 必须持有可续租的 lease（owner、heartbeat/deadline）。再次收到相同 commandId 和相同 hash 时，只有在 lease 未过期时才立即返回 `in_progress` 及当前 refs，不阻塞连接、不重新验证为新意图、不追加领域事件、不重复副作用；lease 过期必须原子追加 `command.recovery-required` 事实并转为 `recovery_required`，不得因进程内 worker 挂死而永久返回 `in_progress`。处理已终结时返回原 outcome。不得自动重跑；Owner 处理 `recovery_required` 必须用新的、领域特定的 commandId 重新提交意图，并以 causationId 关联原 command，重新执行对应 schema、expectedVersion、权限、确认和副作用校验。不得提供可直接重放旧 payload 的通用 recovery command，原 command 不可变。相同 commandId 但 hash 不同则返回稳定 `command_id_reused` 错误。

首条持久化纵切必须提供 `command-get` query。它按 commandId 返回 canonical request hash、actor、处理状态、outcome、相关 event/correlation refs 和时间边界，使客户端能区分“首次成功”“幂等复用”“版本冲突”“等待”“失败”“`recovery_required`”和“已删除 tombstone”；对于 recovery/retry，query 还必须显示新旧 command 的 causation 关系。返回内容遵守默认脱敏和 Reveal 规则，不因为查询幂等结果而恢复已删除的秘密 payload。

`recovery_required` 不提供可直接重放旧 payload 的通用 command。Owner 必须重新提交领域特定 command，以新的 commandId 和 causationId 关联原 command，并重新执行 schema、expectedVersion、权限、确认和副作用校验。

## 3. 控制能力

| 能力 | 代表 command/query |
|---|---|
| Project | `project-create/get/list/archive/restore/hide/unhide/delete-preview/delete-confirm` |
| Task | `task-create/get/list/complete/reopen/archive/restore/hide/unhide/delete-preview/delete-confirm` |
| Thread | `thread-create/get/archive/restore/hide/unhide/delete-preview/delete-confirm/message-submit` |
| Information | `history-get`、`window-get`、`window-revise`、`effective-context-get` |
| Compression | `compression-get`、`compression-trigger`、`compression-revise`、`compression-restore` |
| Skill | `skill-catalog-get`、`skill-visibility-set`、`skill-activate`、`skill-disable` |
| MCP | `mcp-catalog-get`、`mcp-enable-preview`、`mcp-enable-confirm`、`mcp-disable` |
| Capability mapping | `capability-mapping-get/list/create/revise/retire` |
| Credential Registry | `credential-get/list/create/revise/revoke`（Owner-only；写入 secret 后只返回 ref/status/digest） |
| Model Preset / Profile | `model-preset-get/list/create/revise/retire/disable/delete`、`model-profile-get/list/create/revise/delete`、`agent-model-profile-set` |
| Call / Result | `call-get`、`call-revise`、`call-replay`、`capability-override`、`result-get`、`result-revise` |
| Reveal | `reveal-session-open/list/close`、`task-persistent-reveal-get/set` |
| Plan | `plan-create`、`plan-get`、`plan-revise`、`plan-pause`、`plan-resume`、`plan-complete`、`plan-patch-apply` |
| Waiting | `waiting-list`、`waiting-resolve` |
| Budget | `budget-get`、`budget-set` |
| Owner execution | `owner-execution-get`、`owner-execution-cancel` |
| Agent | `agent-get/list`、`agent-model-profile-set`、`agent-model-set`（Phase 0 兼容）、`agent-close`、`agent-reopen` |
| Progress | `progress-get/list`、`progress-create/revise`、`progress-step-set` |
| Run | `run-start/get/list/interrupt/resume/cancel/retry` |
| Command | `command-get` |
| Policy | `policy-get/list/create/revise/delete` |
| Subagent | `subagent-run`、`subagent-tell`、`subagent-answer`、`subagent-answer-get`、`subagent-message`、`subagent-interrupt`、`subagent-detach`、`subagent-adopt` |

Agent 管理的 Window、Compression、Plan、Progress、Call/Result 和配置修改遵守目标 Agent 静态规则。执行中的修改必须先中断；replay 必须单独确认。Project/Task/Thread 生命周期命令遵守各自闭包前置条件。

列表 query 读取当前 projection，不产生领域事件。首条纵切保证每次 list query 在一个一致的 projection 读取边界内完成，并保证成功 command 返回后单对象与列表 query 写后可读；`project-list`、`task-list`、`agent-list` 和 `run-list` 至少返回对象版本、必要的父级 refs 和脱敏后的当前摘要。首条纵切不承诺跨分页稳定快照：后续页面可以反映查询期间已提交的新状态；所属 scope、生命周期/运行状态过滤、分页和排序可先采用最小可用实现，不因此固化最终产品 schema。列表结果不是事实来源，断线恢复和审计仍以 event cursor、单对象 query 与 `command-get` 为准。具体 HTTP route 继续由 `V-OPEN-004` 约束，不把 query 名称强行映射为固定 URL。

Capability mapping command 只能由 Owner 创建、修订、禁用或替换 Project mapping revision；项目文件、Skill、MCP manifest、Provider 和模型只能作为候选来源。全局 baseline 与 Project mapping 的实际生效关系、scope、digest 和 revision 必须进入后续 request snapshot。

`agent-model-profile-set` 是目标持久化 contract：绑定一个 Profile revision，从对应 Agent 的下一次 LLM request 生效，并保存解析出的 role→preset revisions、provider/model 与 fallback snapshot。旧 `agent-model-set` 只作为 Phase 0 兼容入口；进入持久化纵切时必须要求其解析为显式 Preset/Profile，或返回稳定的 deprecated/unsupported 错误，不得绕过 credentialRef、能力校验和 request snapshot。未设置 `compression` role 时，服务端才按显式规则回退到 execution preset；review role 不跟随 execution 自动切换。响应返回旧新配置版本，已发送 request 不受影响；Profile/Preset 绑定不改变 Access、Risk、Policy 或 Capability。

被 Profile、Agent 或历史 request 引用的 Model Preset revision 不能通过 `model-preset-delete` 物理删除；服务端必须返回受影响引用并要求改为 `model-preset-retire/disable`。停用只阻止新 request，历史 snapshot 仍可查询和回放；迁移必须通过新的 Preset/Profile revision 完成。未被任何历史 snapshot 或活动引用的 revision 才能按删除 contract 清除。

`progress-*` 是 Run 内 checklist 的 typed projection command/query。写入必须携带 target Run、actor、commandId 和 `expectedVersion`；同一 step 的状态变更追加 `progress.*` 事实，不覆盖原事件。Owner 可以干预，Agent 可以维护，Plan approval 和 Run lifecycle 不因 Progress 变更而改变。

`compression-trigger` 必须携带 inputWindowVersion，只能在没有活动 LLM/Call 的安全边界接受；版本变化时返回 conflict，不在后台把旧 snapshot 的结果静默应用到新 Window。

`run-start` 在 Agent 存在未完成 active Plan iteration 时必须绑定服务端当前 approved planRevisionId；revision 为 draft/pending approval 时拒绝启动。Plan iteration 已完成或暂停时，Run 可以不绑定 Plan。响应与 `run.*` 事件保存 initialPlanRevisionId、currentPlanRevisionId 和 binding timeline。运行中获批新 revision 后，在下一安全边界追加 `plan-revision-bound` 并前移 currentPlanRevisionId；已经发送的 request snapshot 和旧绑定不改写。

Plan command 遵守六态 lifecycle，并把 revision approval 单独投影。active/paused Plan 的 LLM proposal 只创建 pending revision 与 `plan-approval` Wait，旧 approved revision 继续有效；批准后按安全边界更新 Run binding，Owner 拒绝保留 `rejected`，Wait 因 Run failed/cancelled 或 superseded 失效保留 `abandoned`。`plan-pause` 只允许 active，`plan-resume` 只允许 paused 且有 approved revision，`plan-complete` 只允许 active/paused 且无未解决 Plan Wait；非法迁移返回稳定 lifecycle error 并不追加领域变化。

`plan-pause` 只停止 Plan 对后续新 Run 的强制绑定，不中断、不暂停、不解绑已经绑定的当前 Run。当前 Run 保留完整 binding timeline，并可继续或 resume；Plan paused 后，只有该 Run 终态且 Agent 不再有其他非终态执行时，新的 Run 才可选择不绑定 Plan。

`plan-revise` 默认修订当前未完成 iteration。目标 iteration completed 时必须显式携带 `startNewIteration=true`，在同一 aggregate 创建下一 iteration、初始 revision 和 previousIterationId；用户提交直接 approved，LLM 提议 pending_approval。非 completed iteration 携带该标志或 completed iteration 未携带该标志都返回 lifecycle error。

每个 Agent 同时最多一个非终态 Run，或一个 active post-terminal segment，两者互斥。存在 `created`、`running`、`suspended` Run 或 active segment 时，普通 `run-start` 返回稳定 conflict error；并发只能通过创建独立 subagent。

`run-retry` 目标为 suspended Run 时，必须原子执行 `suspended → cancelled(reason=superseded_by_retry)` 与新 Run 创建；任一步失败则均不提交。目标已为 terminal Run 时直接派生新 Run；若所属子 Agent closed，则同一事务先执行 `agent-reopen`。新 Run 保存 originalRunId/causationId。

`run-cancel` 响应与进度事件展示 cooperative、grace-period、受控 adapter escalation 和 unknown-outcome 阶段。完整跨平台 force-kill 不属于当前持久化纵切承诺；无法确认终止的外部请求不阻止最终 cancelled，但必须返回可能持续的副作用 refs。

父 Run cancel 选择仅父级时，必须在同一事务自动 detach 仍 open 的直属子 Agent并清空其 currentCustodianRunId，然后提交父 Run cancelled；子 Agent 继续并可被后续父 Run adopt。父 Run interrupt 进入 suspended，仍可恢复，因此仅父级 interrupt 不自动 detach。

Project 必须显式创建。`task-create` 在一个事务中创建 Task、唯一 root Thread 和 Main Agent；后续 `thread-create` 必须携带 parentThreadId，并在一个事务中创建 subagent 子 Thread 及其一对一 Agent。同一 Task 不允许第二个 root Thread，也不提供脱离 Thread 的 `agent-create`。Project/Task/Thread 的 archiveState 与 Task 的 completionState 分轴；Archive/Restore 不隐式 complete/reopen，task-complete/task-reopen 也不隐式 Archive/Restore。Archive 父对象会级联标记当时全部后代 archived；Restore 支持 `target_only` 与 `with_ancestors`，前者允许 active child 在 archived ancestor 下完全运行。

Create command 要求直接父对象 active，但不检查更高祖先：active Thread 可在 archived Task/Project 下创建 subagent；archived Project/Task/Thread 不能创建其直接子对象。

Owner API command 与 Agent/LLM 内部 tool 共享同一个 `task-complete` domain handler。LLM tool invocation 先遵守 Agent Call 管线，Owner command 按 owner-direct 规则；领域事件和 projection 记录最终 actor，不把 LLM completion 伪装成人类确认。`task-reopen` 是 Owner-only command，因为 completed Task 不允许启动承载 LLM tool 的 Run。

`task-complete`/`task-reopen` 不要求 Task archiveState=active，也不隐式 Restore。reopen 会打开 Main Agent；若其 root Thread 仍 archived，`run-start` 继续因目标 Thread archived 而拒绝，调用方可以另行 target-only Restore。已 target-only Restore 的 active Thread 可在 archived Task/Project 祖先下运行和请求 Task completion。

LLM `task-complete` 只创建与当前 runId 绑定的 completion intent；当前 Run completed、全部子 Agent closed、Task 下无其他非终态 Run且无 active post-terminal segment 时，才在同一事务关闭 Main Agent 并提交 Task 状态。Run failed/cancelled 会使 intent 失效。Owner direct `task-complete` 只允许 Main Agent open 且静态、全部子 Agent closed、全部 Run/segment terminal，并立即提交。

Task completion 的静态条件要求整棵 Task Thread 树的全部子 Agent closed；detached 子级仍计入检查。Detach 只解除 origin parent Run 的完成阻塞，不豁免 Task completion。

completed Task 的 `thread-message-submit` 与 `run-start` 返回稳定 lifecycle conflict；调用方必须先显式执行 `task-reopen`，由该事务重新打开 Main Agent。Reopen 不删除或覆盖原 `task.completed` 事件。

Archive、Hide、Delete 是不同 command 语义：Archive/Restore 改变生命周期，Hide/Unhide 改变默认投影，Delete 进入“从当前实例删除”的物理清除流程。Delete 必须先返回精确范围和影响预览，再由 Owner 发送携带 expectedVersion 的确认 command；普通 archive/hide command 不得隐式升级为 Delete。

Archive 是单步 Owner command：服务端在同一事务计算目标闭包并校验 aggregate versions、Run/segment/子 Agent 前置条件，检查通过后直接级联标记 archived；失败只返回 lifecycle conflict，不产生领域变化。命令响应和事件记录实际闭包与各对象版本，用户发出的 command 本身就是确认，不保存独立 preview digest。目标及后代存在任何非终态 Run、active post-terminal segment 或 open 子 Agent 时拒绝，Main Agent 可以保持 open，waiting/suspended 也阻止归档。调用方必须先显式解决、完成或关闭子级，Archive 不暗含 interrupt/cancel/close。Restore command 要求选择 `target_only` 或 `with_ancestors`；target_only 恢复的对象不受 archived 祖先阻塞，with_ancestors 只恢复祖先链、不恢复兄弟。Hide/Unhide 只影响默认 projection，不受执行状态限制。

Delete 成功响应只返回最小 tombstone reference，不返回已清除 payload。后续 query 命中该引用时返回稳定 `deleted` 状态及允许公开的 tombstone 元数据，不把物理删除伪装成普通 `not_found`。

父对象 Delete 使用两阶段 contract：preview query 计算目标及全部后代的闭包，列出对象、事件、附件、projection、引用和不会被撤销的外部副作用，并返回各 aggregate version 与 scope digest；确认 command 必须回传这些值。范围或版本变化时确认失效。任一 Run/segment 非终态或任一子 Agent open 时拒绝确认，Main Agent 可以保持 open，waiting/suspended 也不例外；Delete 不自动中断、取消或关闭。确认成功后原子创建 deletion job；清理可分步执行并报告失败，只有全部目标清除后才写完成 tombstone。

Delete scope 只覆盖当前实例的活动 SQLite、投影、缓存和附件，不清理 Lens 备份、导出或用户创建的副本。preview 与确认 UI 必须列出这些范围外副本及已知保留周期；响应不得声称数据已从所有介质消失。

Delete 会把 scope 内相关 command outcome 裁剪为去重 tombstone：仅保留 commandId、域分离不可逆 digest、actor/time 和 `deleted` outcome，清除 canonical request/outcome payload 与可逆 refs。后续相同 commandId 返回 `deleted`，不得因原 outcome 被清除而重新执行。

`waiting-resolve` 是解除等待态的统一 command，携带 waitId、expectedVersion 和由 `kind` 判别的 resolution。`call-approval`、`plan-approval`、`user-input` 等 kind 使用独立 JSON Schema；服务端不得接受与 Wait kind 不匹配的万能 payload。批准、拒绝和输入都追加对应 Wait 与目标对象事件。

预算由 `budget-get/set` 管理。达到 token/time/provider budget 时，当前 Run 在安全边界进入 `suspended(reason=budget_exhausted)`，不创建 `budget-extension` Wait，也不得在同一 Run 内继续；Owner 修改预算后必须显式 `run-retry`，否则显式 `run-cancel`。达到预算后不得创建新 LLM/Call/subagent。

用户提交的 Window revision 不创建 Wait；revision event 提交即持久化并影响后续请求，不存在额外 `window-persist-confirm`。用户创建或修改的 Plan 在提交事务中即标记为 approved。LLM 创建或修改 Plan 时才创建 `plan-approval` Wait。`effective-context-get` 返回指定 LLM request 实际发送的精确、有序只读 snapshot 和来源映射，不接受 revision。

`call-revise` 的效果取决于 Call 状态：Owner 修改当前 pending Call 时，command 原子保存 revision、记录 Owner 直接执行意图并解决对应 Wait，随后绕过 Agent Access/Risk/Policy 继续当前 Run；修改历史 Call 只保存 revision，必须通过独立 `call-replay` 才会执行。`call-revise` 或 `call-replay` 不得被 runtime 当作特化失败后的自动 fallback；Owner 要改用通用 Capability 时，必须使用独立 `capability-override` command。Owner replay 同样绕过 Agent Policy，但保留 replay 的影响预览和二次确认。

`capability-override` 是 Owner-direct command：它不修改原 Call，也不自动重放原 Call；它创建新的通用 Capability 执行意图，校验 schema、目标、registry revision 并重新计算 Risk/Policy。Owner 确认是最终授权，不等待 Agent approval，但命令、评估、因果引用和 Result 必须完整审计。

Owner 直接发起的 patch apply、Call replay 或其他 Capability command 不进入 Agent pending/Access/Risk/Policy/approval 管线，只执行 schema、状态、expectedVersion、幂等和目标校验；`capability-override` 是例外，它必须额外计算并展示 Risk/Policy，但 Owner 确认仍是最终授权，不等待 Agent approval。API 必须明确标记 `executionAuthority=owner-direct`，不得伪造 Agent policy decision。修改 pending Call 时继续原 Run；静态或历史 Owner 执行复用目标 Agent 最近 terminal Run，并追加独立 `postTerminal=true` execution segment，原 Run terminal status 不重开。Task completed 时必须先 task-reopen，不能借复用 Run 绕过完成边界。

Post-terminal segment 使用 `created/running/completed/failed/cancelled` lifecycle。每个 Agent 同时最多一个 active segment，且不能与非终态 Run 并存；执行期间 Agent activity=running，并阻止 task-complete、Archive 与 Delete。`owner-execution-cancel` 沿用 cooperative、grace、受控 adapter escalation 和 external unknown-outcome 规则；跨平台 force-kill 不属于当前持久化纵切承诺。

除修改当前 pending Call 外，Owner-direct execution 只允许目标 Agent open、没有非终态 Run且没有 active segment。closed Agent 必须先显式 `agent-reopen`；suspended Run 必须先 resume、cancel 或 retry。Owner command 不自动改变这些状态。

目标 Agent 不存在任何 Run 时，Owner-direct command 在同一事务创建 `origin=owner-bootstrap`、`status=completed`、`outcome=no_agent_execution` 的最小 Run，再创建 post-terminal segment。bootstrap Run 必须明确标记未调用 provider、未执行 Agent loop；它遵守正常 Plan binding，draft/pending_approval 拒绝，approved/active 绑定当前 approved revision，paused/completed 可不绑定。

Result revision 可以改变当前有效影响 projection，但不得改变已终结 Run 的 terminal status。Run query 同时返回原 execution-time status、post-terminal Owner execution segments 与适用时的 owner-corrected impact refs；Owner replay 复用最近 Run 并追加新 Call/Result，Agent retry 才派生新 Run。

Policy 修改会触发所有受影响的 active `call-approval` Wait 按新版本重算；重算与 Wait/decision version 递增、旧 resolution 失效必须原子提交，迟到的旧 `waiting-resolve` 返回 conflict，不得执行旧判定。其他 kind 的 Wait 不参与。`deny` 立即拒绝、`ask` 继续等待、`auto-review` 重新 review、`auto-approve` 立即执行。Policy command 提交前必须预览并确认受影响 Wait、Call payload、旧新 policyVersion、判定和预期动作。Policy revision 一旦提交不因后续单个 Call 执行失败而回滚；每个执行结果独立记录。

Policy 是统一 aggregate。`policy-get/list/create/revise/delete` 使用同一 schema，携带 `scopeType=global|project|agent|task|single-call`、相应 scopeId、结构化 rule target 和 expectedVersion；Owner 可收紧或放宽，Agent/LLM 只能提议或收紧。查询按固定覆盖顺序返回每层版本、actor、规范化 target、命中与最终原因。长期 Policy schema 可表达 operationId、Capability/tool、路径、command 和 network/service target；首条纵切只实现 operationId、Capability/tool 和规范化 workspace-relative path 的精确 typed value，command 与 network/service 延期到对应真实 adapter 出现。Policy schema 不接受任意自然语言、正则或 Shell 相似度作为授权 matcher；不支持的 target 必须显式失败或进入保守的 `ask`，不能静默降级。

API 从首版起使用 `waiting-list` 返回集合，以保留未来支持多个 active Wait 的兼容空间；当前可逆 placeholder 暂时限制每个 Run 最多一个 active Wait，见 [OPEN-DECISIONS](./OPEN-DECISIONS.md)。

`subagent-answer` 只通知父 Agent 成功完成状态和引用，不把答案正文自动注入父 Window。failed/cancelled 子 Run 由 runtime 产生 `subagent-attempt-status` 通知并唤醒父 Agent，但不关闭子 Agent、不伪造 answer。父 Agent 调用 `subagent-answer-get` 时，只有真实成功结果才作为 tool result 追加到父 Window，并固定所读取的子结果 revision/snapshot；无需创建用户确认 Wait。

`subagent-run` 必须携带 `mode=wait|parallel`。wait 在返回 handle 后把父 Agent 置为 waiting_subagent，直到 `subagent-answer` 或 `subagent-attempt-status` 通知；parallel 让父 Agent 立即继续。两种模式都不自动读取答案，恢复/继续后的父 LLM 必须显式调用 subagent-answer-get。parallel 不等于 detach。

`subagent-tell` 由父 Agent 向现有子 Agent 发送 cooperative finish request，表达“请尽快收束并返回”，并携带 `mode=wait|parallel`。wait 在发送后把父 Agent 置为 waiting_subagent，parallel 允许父级继续；它不等于 interrupt/cancel，不强制停止当前工作，也不把子 Agent 直接置为 closed。请求、接收状态和后续结果分别产生事件。

父 Run 有直属 open 子 Agent 时不能完成；在完成边界 runtime 自动转为 `waiting_subagent(reason=child_open)`，也可由父级先用 `subagent-tell(mode=wait)` 请求收束，或取消/关闭子级、执行 `subagent-detach`。Detach 清空 currentCustodianRunId，子 Thread 独立继续；同一父 Agent 的后续 Run 可用 `subagent-adopt` 设置新 custodian 并接受进度和结果。origin parent refs 永不改写。所有动作携带 expectedVersion 并产生关系事件。

子 Agent 的 Run/answer 成功完成时自动执行 `agent-close(outcome=completed)`、清空 currentCustodianRunId 并通知父级；failed/cancelled Run 通知父级但保持 Agent open，等待 retry 或人工关闭。父级或 Owner 只能在子 Agent 没有非终态 Run或 active segment 时执行 `agent-close`，并记录 failed/cancelled/abandoned outcome/reason，同时清空当前托管关系。Main Agent 的 close/reopen 只能由 `task-complete`/`task-reopen` 驱动。

LLM 侧通过内部 `skill-list` 和 `skill-load` 发现、加载 Skill；它们不创建人工 approval Wait，但产生 typed events。Control API 提供 Owner 查询目录、配置默认可见摘要、显式激活和禁用的能力。加载只影响下一次及之后的 Effective Context，不改写已经发送的 request snapshot。

Skill/MCP catalog resolution 固定为 user scope 高于 project scope。同名/同 ID 冲突时 query 返回 selected user source 与 shadowed project source；project command 不得覆盖用户项。

项目 MCP 首次启用采用 preview/confirm：preview 返回 server ID、command/endpoint、配置 digest、env 名称和能力范围；confirm 绑定这些值，但只确认连接配置与 catalog，不对全部 advertised tools 自动 allow。每个 MCP Capability Call 仍独立经过 schema、Access、Risk、Policy 和 approval 管线。digest 或能力 schema 变化后旧启用失效。未启用项目 MCP 不启动、不连接，也不出现在 Agent 可调用 capability 列表中。

## 4. 事件订阅

SSE 以严格有序的 event ID 作为不透明 cursor。客户端断线后携带仍有效的最后 cursor，服务端从其严格后继位置补发遗漏事件，并以无间隙方式切换到实时流。Delete/tombstone 清理导致 cursor 落入已删除范围时，服务端返回稳定 `cursor_invalidated`/resync-required 结果或 tombstone 边界，客户端必须重新建立同步边界，不得伪造连续历史。客户端不得解析或自行构造 cursor。查询接口可按 Project、Task、Thread、Agent、Run、event type 和时间范围过滤。

未来 WebSocket 复用相同 cursor、事件和 command 语义，不另造一套领域模型。

## 5. 访问与认证

- 默认只监听明确的 IPv4/IPv6 loopback 地址且免认证；必须执行 Host allowlist、Origin allowlist、默认拒绝跨域、拒绝 command 的浏览器 simple Content-Type，并要求非简单自定义请求头，以降低 CSRF 与 DNS rebinding 风险。该模式把所有能访问端口的本地进程视为完整 Owner，不能防御其执行敏感 command。
- 外部绑定必须使用预定义 bearer token 或 RSA 签名认证，不允许匿名控制；HTTPS 与明文 HTTP 支持相同认证方式。
- bearer credential 与 RSA Client public-key manifest 由 Owner 指定的单个本地 manifest 提供并支持热重载；control API 不接收 bearer 原文或 private key。文件监听事件只记录路径标识、配置 digest、加载结果和 system actor，不把 credential 值写入事件、日志或 Effective Context。
- manifest 允许原地写入。观察到任一变更后，外部 bearer/RSA authentication 立即整体 fail closed；Lens 等待可配置静默期，并在文件 metadata 与 bytes 稳定后读取 snapshot，校验 schema、文件 owner/ACL、credential ID 唯一性和 digest。任一校验失败都保持 fail-closed，last-known-good credential 不继续生效；loopback 控制仍可用于修复。只有完整新 snapshot 成功加载后外部认证才恢复。
- TLS 是外部绑定的推荐传输，可由 Lens 或受信反向代理终止。用户仍可显式启用明文 HTTP，但 UI 与 backend logs 必须持续显示高风险 warning，并明确说明传输不具备机密性和完整性，攻击者可能窃取或篡改 payload、复制 bearer token、冒充 Client 或重放请求。系统不因明文模式改变其余 API contract，也不宣称 warning 能缓解这些风险。
- RSA 逐请求认证采用 RFC 9421 HTTP Message Signatures 与标准 Content-Digest；首版只允许 `rsa-pss-sha512`，RSA key 至少 3072-bit，不再定义私有 path/query 拼接规范。签名覆盖 method/target、Content-Digest、可信 clientId 载体，并通过受签名参数绑定 keyId、created/expires 和高熵 nonce；服务端必须先验证签名、允许时间窗和 nonce 未使用，再解析为 command。nonce 在当前进程内至少保留到时间窗结束，重复或过期请求使用稳定错误码拒绝。
- nonce 去重状态不跨 backend restart 持久化。每次启动后，RSA authentication 在完整接受窗（过去有效期＋允许未来时钟偏差）内 fail closed，并以单调时钟计算剩余隔离期；期间所有 RSA 请求返回稳定 `rsa_restart_quarantine` 和 retryAfter。不得只拒绝“旧 timestamp”而放行可能在重启前签发的未来时间戳请求。
- 敏感 payload 默认脱敏；Owner 通过 Reveal session 查看原文，每次读取产生审计事件。

敏感原文通过会话级解锁查看。`reveal-session-open` 创建带 scope、expiry 和随机 grant 的会话，`reveal-session-close` 主动关闭；scope 可选单对象、Call、Run、Agent 或 Task，最大不得跨出单个 Task，Task scope 包含其 root/subagent Thread 树。匹配 scope 的 query 携带 grant 后可连续返回原文。认证连接的 session 绑定 clientId；免认证 loopback session 依赖不可预测 bearer grant。grant 本身不得进入事件、日志或 Window，事件只记录 grant digest、scope、actor、打开/读取/关闭/过期。明文外部 HTTP 必须警告 reveal grant 和原文可被窃取。

Reveal TTL 完全由 Owner 配置，Lens 不设置产品硬上限；Owner 可以配置默认 TTL、单次 TTL 或显式无限期。UI/API 必须醒目标记长时与无限 session，列出 active sessions 并允许随时关闭；审计记录配置 actor、scope、开始时间和期限，但不记录 grant 原文。

backend 重启会使全部 Reveal session 失效，包括无限期 session。grant 原文只存在于 Client 和当前 backend 内存；启动后 Owner 必须重新开启会话，不提供 session restore。

每个 Task 自带一份 Owner-only、版本化的 `persistentReveal=enabled|disabled` 配置，默认 disabled，不使用 bearer grant，也不支持 resource/event/field filters。enabled 时，该 Task 的 root/subagent Thread 树的敏感查询跨 backend restart 直接返回原文；每次读取都记录 taskId、configVersion、actor 和目标 refs。`task-persistent-reveal-set` 携带 Task expectedVersion，Agent/LLM、项目文件和 Skill 不能启用。

API/UI 必须持续醒目标记 persistentReveal enabled 的 Task，并明确整个 Task 树长期关闭脱敏。Archive、Hide、complete/reopen 不隐式改变开关；Task Delete 随 Task 一并移除配置并保留最小删除审计。在当前 `trusted-local` 模式下，任何能连接 loopback 的本地进程都是 Owner，能够读取或切换该开关；Task Persistent Reveal 不提供恶意本地进程隔离。

Client 可以自报 MAC 地址或设备标签作为 `unverifiedDeviceHint`。该字段可缺省、不可验证且可能被伪造，只用于 UI 辨认；不得用于认证、授权、Policy 匹配或可信 actor 归因。浏览器无法可靠取得 MAC，跨路由连接的服务端也看不到客户端链路层地址。

首版 control API 不提供数据库加密或 unlock route；请求启用未实现的加密模式返回稳定 `not_implemented`。未来若实现加密，当前 provisional 约束要求解锁材料不进入 HTTP/SSE、事件、日志或 Effective Context，但最终解锁通道仍需安全设计确认。

## 6. 错误与审计

API 错误必须包含稳定 error code、当前状态或版本、适用时的 policy decision、需要的用户动作和相关 event/correlation ID。命令被拒绝、等待、取消、重试或修改都必须进入事件流；纯版本冲突不改变领域事实，但保留受限的操作审计记录。
