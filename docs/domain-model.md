# 领域模型

## VISION coverage

- Source: [VISION](./VISION.md) §5、§8。
- Covers: `V-DOM-001`–`V-DOM-009`、`V-TRANS-005`–`V-TRANS-007`、`V-CTRL-003`、`V-CTRL-009`、`V-EVENT-001`–`V-EVENT-003`、`V-DERIVE-001`–`V-DERIVE-005`。
- Assumptions/open: `V-DOM-004`、`V-OPEN-005` 保留 Conversation API 与跨 Run Context 的显式选择边界；具体状态矩阵在本文件维护。
- Deviations: 无已知产品语义偏离；Phase 0 未实现的 Project/Task/Thread 全局持久化不改变本领域目标。
- Validation: 状态轴、父子关系、Archive/Restore、completionState 与 Run/Agent lifecycle 的约束在后续章节逐项核对；实现必须覆盖正常、拒绝和恢复路径。

## 1. 层级关系

```text
Project
└─ Task
   └─ Root Thread
      └─ Main Agent
         ├─ Run
         │  ├─ Call
         │  │  └─ Result
         │  ├─ Wait
         │  ├─ Progress
         │  ├─ Owner execution segment
         │  │  └─ Call → Result
         │  └─ subagent-run
         │     └─ Child Thread
         │        └─ Subagent
         │           └─ Run ...
         ├─ History / Window / Effective Context / Compression / Revision
         └─ Plan
```

## 2. 核心对象

| 对象 | 含义 | 关键约束 |
|---|---|---|
| Project | 工作区、项目规则和持久配置边界 | 可有多个 Task |
| Task | 用户目标及其最小追溯范围 | 恰好一个 root Thread；Owner 与 Agent/LLM 都可走同一 typed command 请求完成 |
| Thread | 连续对话和 Agent 的持久化边界 | 绑定且仅绑定一个 Agent；除唯一 root 外必须有 parentThreadId |
| Agent | Thread 内的执行主体 | 属于且仅属于一个 Thread；拥有独立信息视图、权限、模型、事件视图和 `open | closed` lifecycle |
| Model Preset | Owner 定义的命名 Provider/Model 配置 | 绑定用途、primary provider/model、可选 fallback 和版本；选择影响后续 request snapshot，不改变权限或 Context 边界 |
| Model Profile | Owner 定义的版本化 Model Preset 组合 | 按 request role 引用 Preset；不嵌套 Profile，不携带 Prompt、Skill、工具集或 Policy；选择后解析 snapshot |
| Capability registry / mapping | Lens-owned operation contract 与 Owner 确认的特化/优先级映射 | contract 可全局复用；Owner mapping 默认按 Project 隔离，项目来源只能提供候选；request 固定实际 scope/revision，历史 Call 不重绑 |
| Run | Agent 在所属 Thread 中的一次执行尝试 | 每个 Agent 同时最多一个非终态 Run；可暂停恢复；Retry 派生新 Run；terminal 后可追加 Owner-only post-terminal execution segment而不重开状态 |
| Progress | Run 内 Agent 维护的实时 checklist projection | step 只能是 `pending`、`in_progress` 或 `completed`；与 Plan 正交；变更追加 `progress.*` 事实并可由事件重建 |
| Execution segment | Run 内一次有边界的执行阶段 | primary segment 对应原 Run 尝试；terminal Run 可追加 Owner-only post-terminal segment，使用独立 lifecycle |
| History | 最后一次 Compression 之前的信息段 | 不可修改；没有 Compression 时为空 |
| Window | 最后一次 Compression 及之后的当前信息段 | 用户可创建 revision，原始事件不覆盖 |
| Effective Context | 实际发送给 provider 的完整有序输入 | 精确只读展示；由来源层与 Window 合成 |
| Compression | Effective Context 的结构化压缩结果 | 历史全部可见，只有当前末次可创建 revision |
| Plan | Agent 可选且最多一个的执行工作流 aggregate | 六态生命周期；以 revision/iteration 演进，不允许并存多个 Plan |
| Call | MCP/tool/function 的一次可执行调用 | 属于且仅属于一个 Run；先 pending，再风险判断和审批；Skill activation 不属于 Call |
| Result | Call 的原始返回与有效 revision 链 | 属于一个 Call；Capability 原值保留，Owner revision 可成为有效影响事实 |
| Wait | 暂停 Run 推进、等待外部决定或输入的对象 | 属于且仅属于一个 Run；有稳定 waitId、kind、目标引用、版本和 resolution schema |
| Approval | Wait 的一种 resolution | 与 Access、Risk 分离；可批准或拒绝 Call/Plan |
| Policy | global 到 single-call 的规则 | 后层可覆盖前层，必须显示原因 |
| Event | 不可变领域事实 | 所有 revision 和重试都追加新事件 |

Project、Task、Thread 各自具有 `archiveState=active | archived`。Task 另有正交的 `completionState=open | completed`；Archive/Restore 不隐式改变 completionState，task-complete/task-reopen 也不隐式改变 archiveState。父对象 Archive 会级联把当时的全部后代分别标为 archived；Restore 可以只恢复目标，或恢复目标与祖先链。active child under archived ancestor 是合法且完全可运行的状态。Hide 只改变默认查询投影，Delete 是需要用户明确确认的物理清除流程。创建 Thread 时必须在同一事务中创建并绑定唯一 Agent，Agent 不脱离 Thread 单独创建。

所有 Main Agent 与 subagent 使用同一套 `open | closed` Agent lifecycle；subagent 只是带 origin/current-custodian 关系的完整 Agent，不是另一种对象。Agent lifecycle 与 activity、Run lifecycle 分轴。closed Agent 保留全部历史但拒绝新 Run；close 记录 outcome/reason，reopen 必须是显式领域动作。

Archive 是单步 Owner command：在同一事务计算目标闭包并校验 aggregate versions、Run/segment/子 Agent 前置条件，检查通过后级联标记 archived；失败不产生领域变化。目标闭包内全部 Run terminal、全部 post-terminal segment terminal，且所有 subagent 角色的子 Agent closed 时才可提交；Main Agent 可以保持 open。waiting、suspended 或 active segment 会阻止 Archive；Archive 不自动 interrupt/cancel/close。Restore `target_only` 只激活目标并允许完全运行；`with_ancestors` 同时激活祖先链。Hide 不改变生命周期，可在执行期间使用。

创建新子对象只要求其直接父对象 active，不继承检查更高祖先：active Thread 即使位于 archived Task/Project 下也可创建 subagent；archived Project 不能创建新 Task，archived Task/Thread 不能创建其直接子对象。

`task-create` 在一个事务中创建 Task、唯一 root Thread 和 Main Agent。后续 Thread 必须携带 parentThreadId，并作为 subagent 子节点创建；同一 Task 不允许第二个 root Thread。

Task completion 不从 Run 状态静默推导。Owner 通过 control API、Agent/LLM 通过内部 tool 调用同一个 `task-complete` domain handler；完成事件记录 actor。`task-reopen` 只能由 Owner 发起，因为 completed Task 不存在可承载 LLM tool 的新 Run。

Task completionState 与 archiveState 完全正交：archived Task 仍可 complete/reopen，两个 command 都不自动 Restore。reopened Task 的 Main Agent 会 open，但只有其 Thread 自身 active 时才能启动 Run；因此 target-only Restore 的 active Thread 可以在 archived Task/Project 祖先下继续执行。

Agent/LLM 在 Run 内调用 `task-complete` 时只创建 completion intent。只有发起 Run 最终 `completed`、Task 下全部子 Agent closed、没有其他非终态 Run且没有 active post-terminal segment，收束事务才同时关闭 Main Agent 并提交 `task.completed`；Run failed/cancelled 时 intent 失效。Owner 只能在 Main Agent open 且静态、全部子 Agent closed、全部 Run/segment terminal 时直接完成。

Detach 只解除父 Run 完成阻塞，不解除 Task 责任。Task 下存在任何 open 子 Agent（无论是否 detached）时，Owner command 或 Agent completion intent 都不能使 Task completed。

completed Task 不接受新消息或新 Run，必须先显式 `task-reopen`。Reopen 在同一事务重新打开 Main Agent、追加新事件并保留此前 completion 事实，不由消息提交隐式触发。

Delete 完成后，目标对象及其被选中范围内的内容不再存在，只保留不含原始 payload 的最小 tombstone。tombstone 不是领域对象的可恢复版本，查询必须明确返回 `deleted` 而不是伪造缺失对象。

删除 Project、Task 或 Thread 时，scope 是目标及全部后代的闭包。Delete 不撤销已发生的文件、进程、网络或外部服务副作用；范围内所有 Run/segment 必须 terminal、所有 subagent 角色的子 Agent 必须 closed，Main Agent 可以保持 open。waiting、suspended 或 active segment 也阻止确认；Delete 不自动中断、取消或关闭 Agent/Run/segment。

Wait 使用判别联合建模；`call-approval`、`plan-approval`、`user-input`、`compression-recovery` 等 kind 各自拥有独立 JSON Schema。预算耗尽不创建 Wait，而是把当前 Run 置为 suspended；用户修改预算后显式 retry，或显式 cancel。`waiting-resolve` 必须引用 waitId 和 expectedVersion，其 resolution 必须匹配该 Wait 的 kind。

Plan lifecycle 合法迁移为 `draft → pending_approval → approved → active`、`active ↔ paused` 和 `active | paused → completed`。首次被 Run 绑定时进入 active；paused 不约束新 Run；completed iteration 只能通过 `plan-revise(startNewIteration=true)` 在同一 aggregate 中显式派生下一 iteration。Revision approval 与 aggregate lifecycle 分轴：active/paused Plan 的 LLM proposal 只使该 revision pending_approval，不使 Plan lifecycle 回退，也不使旧 approved revision 失效；proposal 被拒绝保留为 `rejected`，因 Run 失败/取消或 superseded 失效保留为 `abandoned`。Run 保存 initialPlanRevisionId 和追加式 binding timeline；新 revision 获批后，在下一安全边界追加 `plan-revision-bound` 并前移 currentPlanRevisionId，旧绑定与已发送 Effective Context 不改写。

Call、Result、Wait 不直接挂在 Agent 根级：Run 聚合 primary 与 post-terminal execution segment、Call 和 Wait，Call 再聚合 Result；Call 记录所属 segmentId。Agent retry 通过 causation refs 派生新 Run；Owner replay 复用目标 Agent 最近 Run，在 terminal status 之后追加独立 `postTerminal=true` execution segment 和新 Call/Result，不迁移或改写原对象。

active Wait 的最终基数尚未确定。当前可逆 placeholder 是每个 Run 同时最多一个 active Wait，但查询从一开始返回集合，避免未来放宽基数时破坏 API。

## 3. Agent lifecycle、activity 与 Run lifecycle

Agent lifecycle 是执行主体的持久可用性：`open` 或 `closed`。Main Agent 只由 `task-complete` 关闭、由 `task-reopen` 重新打开。子 Agent 的 Run/answer 成功完成时自动关闭并清空 currentCustodianRunId；failed/cancelled Run 只通知父级并保持 Agent open，等待 retry 或由父级/Owner 在没有非终态 Run时执行 `agent-close`。人工 close 也清空当前托管关系。对 closed 子 Agent 执行 retry 时，`agent-reopen` 与新 Run 创建在同一事务提交。

closed Agent 必须没有非终态 Run、active segment 或 active Wait，Agent activity 固定为 `idle`；查询仍可读取其历史和结果。

Agent activity 表示执行主体当前是否可接受动作：

`idle`、`running`、`waiting_approval`、`waiting_input`、`waiting_subagent`、`interrupting`。

- `idle`、`waiting_approval`、`waiting_input`、`waiting_subagent` 可编辑；这些状态下目标 Agent 没有正在执行的 LLM/tool/command，子 Agent 可以独立运行。
- `running`、`interrupting` 不可编辑。
- 中断或取消请求先使 Agent 进入 `interrupting`，活动安全收束后 Agent 回到 `idle`。

Run lifecycle 单独记录一次执行尝试：`created`、`running`、`suspended`、`completed`、`failed`、`cancelled`。`suspended` 是可恢复状态；其余后三者是终态，不关闭 Thread，也不是 Agent activity。

Run 终态记录执行当时结论，后续 Result revision 或 Owner post-terminal execution 不反向改变 `completed/failed/cancelled`。查询并列展示 execution-time status、post-terminal Owner segments 和 owner-corrected impact，不得把历史终态重写为另一个状态。

同一 Agent 同时最多存在一个 `created`、`running` 或 `suspended` Run，或一个 active post-terminal execution segment，两者互斥。Agent 内执行串行化；并发任务必须创建具有独立 Thread/Agent 的 subagent。

Post-terminal segment lifecycle 为 `created`、`running`、`completed`、`failed`、`cancelled`。它不改变所属 Run terminal status；执行期间 Agent activity 为 running，并与非终态 Run 互斥。取消沿用 cooperative → grace period → force（仅受控进程）与 unknown-outcome 规则。

除修改当前 pending Call 外，Owner-direct execution 只允许目标 Agent open、没有非终态 Run且没有 active segment；closed 或 suspended 状态必须先通过独立 command 处理，不得由 Capability command 隐式 reopen、resume 或 cancel。

Owner-direct 执行目标 Agent 从未有 Run 时，同一事务创建 `origin=owner-bootstrap`、`status=completed`、`outcome=no_agent_execution` 的最小 Run，再在其下创建 post-terminal segment；bootstrap Run 不伪装成 LLM/Agent 执行。它遵守 Plan binding：approved iteration 首次绑定时进入 active，active iteration 绑定当前 approved revision，draft/pending_approval 时拒绝，paused/completed 时可不绑定。

- Interrupt 收束当前活动后把 Run 置为 `suspended`，Agent 回到 `idle`；
- Resume 从已记录检查点继续同一 Run，不续接半截 LLM/tool/command，也不自动重放外部副作用；
- Cancel 收束当前活动后把 Run 置为 `cancelled`，Agent 回到 `idle`；
- Retry 保留原 Run 的历史并派生带因果引用的新 Run；若原 Run 为 `suspended`，同一事务先将其置为 `cancelled`，reason=`superseded_by_retry`，再创建新 Run。

Cancel 使用 cooperative → grace period → force（仅受控子进程）的升级流程。无法确认终止的外部请求不会阻止 Run 进入 `cancelled`，但相关 Call 必须标记 `outcome=unknown` 和可能持续的副作用。

## 4. 身份与关联

事件使用分层 scope：global 事件不要求对象 ID；Project、Task、Thread、Agent、Run 级事件依次关联自身及祖先 ID。每个事件另以 `aggregateType`、`aggregateId`、`aggregateVersion` 标识被改变的领域对象。subagent 永久保存 `originParentThreadId`、`originParentAgentId`、`originParentRunId`、`depth` 和 information/config snapshot 引用；当前托管关系使用可空 `currentCustodianRunId`，通过 detach/adopt 事件演进。
