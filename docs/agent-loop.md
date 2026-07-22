# Agent Loop 与状态机

## VISION coverage

- Source: [VISION](./VISION.md) §5.3–§5.4、§6.3、§8.3–§8.5。
- Covers: `V-DOM-005`–`V-DOM-008`、`V-CTRL-001`–`V-CTRL-003`、`V-EVENT-001`、`V-EVENT-002`、`V-ACC-001`–`V-ACC-002`、`V-DERIVE-001`–`V-DERIVE-005`。
- Assumptions/open: `V-OPEN-004`、`V-OPEN-005`、`V-OPEN-007` 保留 transport、Context 继承和 runtime/toolchain 的实现选择。
- Deviations: 无已知产品语义偏离；当前状态机细节仍需与事件模型和领域 command contract 一起演进。
- Validation: 必须覆盖正常、失败、取消、中断、恢复、retry、Wait、approval、subagent、post-terminal segment 和 Archive/Delete 拒绝路径。

## 1. Agent activity 与一次 Run

```text
idle
  → running
  → LLM response / stream
  → tool-call pending
  → approval 或 user input（如需要）
  → capability execution
  → 回到 running
  → completed / failed
```

Agent 有未完成 active Plan iteration 时，Run 必须绑定其当前 approved revision；revision 尚未批准时拒绝启动。Plan 不存在、已完成或显式暂停时，权限策略可以直接允许无 Plan Run，但仍自动生成最小追溯。

Plan 在当前 Run 已绑定后被 pause，不改变该 Run 的 binding 或推进资格；pause 只影响后续新 Run，不隐式 interrupt、suspend 或 unbind 当前尝试。

Agent lifecycle、Agent activity 与 Run lifecycle 分开投影。所有 Agent 的 lifecycle 为 `open | closed`；Agent 的 `idle` 不表示上一个 Run 成功，Run 自己记录 `created`、`running`、`suspended`、`completed`、`failed` 或 `cancelled`。

每个 Agent 同时最多一个非终态 Run，或一个 active post-terminal Owner execution segment，两者互斥。已有 `created`、`running`、`suspended` Run 或 active segment 时拒绝普通新 Run；并发工作通过独立 subagent 完成。

Post-terminal segment 使用独立 `created/running/completed/failed/cancelled` lifecycle，不改变所属 Run 终态。Segment 执行时 Agent activity=running，并阻止 Task completion、Archive 与 Delete；取消沿用 cooperative、grace、受控 adapter escalation 和 external unknown-outcome 规则。跨平台 force-kill 不属于当前持久化纵切的承诺。

## 2. 合法迁移

### Agent activity

- `idle → running`：启动新 Run 或 resume suspended Run；
- `running → waiting_approval`：创建 `call-approval` 或 `plan-approval` Wait；
- `running → waiting_input`：创建 `user-input` 或 `compression-recovery` Wait；
- `running → waiting_subagent`：执行 `subagent-run(mode=wait)`，或在完成边界发现 open 子 Agent 后，等待子级终结通知；
- `waiting_approval / waiting_input → running`：`waiting-resolve` 解决 active Wait；
- `waiting_subagent → running`：子级通过 `subagent-answer` 或 `subagent-attempt-status` 通知；
- `running / waiting_* → interrupting`：Owner 发起 interrupt/cancel，并记录意图与子级传播选择；
- `interrupting → idle`：活动收束，Run 进入 suspended 或 cancelled；
- `running → idle`：Run 进入 completed 或 failed。

### Agent lifecycle

- Main Agent 只随 `task-complete` 从 open 关闭，随 `task-reopen` 重新打开；
- 子 Agent 的 Run/answer 成功完成时从 open 自动关闭；
- 子 Run failed/cancelled 时只通知父级，Agent 保持 open，等待 retry 或人工 `agent-close`；
- 对 closed 子 Agent 执行 `run-retry` 时，reopen 与新 Run 创建原子提交。

### Run lifecycle

- `created → running`：Run 开始；
- `running → suspended`：interrupt 安全收束；
- `suspended → running`：resume 同一 Run；
- `running → completed / failed / cancelled`：正常完成、失败或 cancel 收束；
- `suspended → cancelled`：显式 cancel，或 retry 时以 `superseded_by_retry` 原子取消；
- terminal Run 不再迁移；Retry 创建具有 causation ref 的新 Run。

非法迁移必须拒绝，并保留受限操作审计记录；不得追加状态迁移领域事件或递增目标 aggregate version。

## 3. 用户输入与中断

### 用户输入队列

LLM 或 Capability 正在执行时，Owner 新提交的消息进入当前 Agent 的 follow-up queue，并记录 message id、actor、队列顺序、目标 Agent 和 causation/correlation；它不修改正在执行的 request snapshot，也不插入当前 provider request。当前活动在安全边界收束后，runtime 按队列顺序把消息追加到下一次 Window，并由后续 LLM request 显式消费。

Follow-up 不等于 interrupt。Owner 必须通过独立 `run-interrupt` 或 `run-cancel` command 控制当前执行；新消息不能隐式中断、重开或改变当前 Run。Agent 明确创建 `user-input` Wait 时，Owner 使用 `waiting-resolve` 提交对应输入，输入作为该 Wait 的 resolution 进入后续 Window；首条纵切不支持把消息实时 steering 注入当前 LLM turn。

### 中断与重试

中断先展示当前 LLM/tool/command，确认后等待活动收束。Interrupt 在安全边界把同一 Run 置为 `suspended`；Resume 从已记录检查点继续，但不会恢复半截调用或自动重放外部副作用。Cancel 先 cooperative cancel；当前纵切只承诺受控 adapter 的 grace deadline、取消升级尝试和 `unknown outcome`，不承诺跨平台 force-kill。无法撤回或确认停止的外部服务请求标记 `outcome=unknown`，Run 仍进入 `cancelled`，但不得声称副作用已停止或回滚。

父 Run cancel 选择“仅父级”时，事务必须把仍 open 的直属子 Agent 自动 detach，清空其 `currentCustodianRunId`，再提交父 Run cancelled；子 Agent 继续运行并可由后续父 Run adopt。Interrupt 只产生可恢复的 suspended Run，不自动 detach。

Retry 永远派生新 Run，保留原始 Run、payload、副作用和失败原因。若原 Run 为 `suspended`，`run-retry` 在一个事务中先将其置为 `cancelled`（reason=`superseded_by_retry`），再创建新 Run，以维持每个 Agent 最多一个非终态 Run。用户必须选择要重试的步骤，查看 payload 与预期副作用，并再次确认；不得自动重放外部副作用。

Provider 自动重试或 fallback 只允许发生在当前 request attempt 尚未持久化任何输出片段时。首个片段出现后的失败不自动重发；部分响应以 `incomplete` 标记进入 Window，失败边界进入事件流，Run 随后进入 `failed`。未闭合或未通过 schema 校验的 tool-call 片段不可执行。

自动 Compression 只能作为下一次 LLM request 前的安全边界步骤执行；活动 LLM/Call 期间不启动。手动 Compression 是 Agent 静态操作，并以 inputWindowVersion 防止并发边界漂移。

Compression fallback 全部失败且 Effective Context 超限时，Agent 进入 waiting_input 并创建 `compression-recovery` Wait；Owner 解决前不发送 provider request，也不静默丢弃 Window 内容。

预算守卫在创建 provider attempt 或 Capability 前后检查可观测的 token/time/provider 资源、attempt 次数、Capability 调用次数和总运行时长；达到配置上限时，Agent 在安全边界停止创建新工作，当前 Run 进入 `suspended`（reason=`budget_exhausted`），不创建 Wait，也不在同一 Run 内扩展预算。首条验收纵切不固化默认数值。Owner 修改预算后必须显式 `run-retry` 派生新 Run；不修改则显式 `run-cancel`，不能把预算耗尽静默记为 completed。

Lens 同时对规范化的 LLM stream 做增量 LLM output loop detection。每个 request attempt 都有不可逆的 termination fence；检测到重复或无进展输出时，立即沿 `AbortSignal`/provider cancellation boundary 中断当前输出，先记录 fence，再保留已收到的 partial output、检测依据和 `llm.loop-detected` 事实。fence 之后迟到的 stream、tool-call intent 或 Result 只能作为迟到事实记录，不得创建或执行新的 Call，不得推进已中断的 Run。provider 不响应取消时，经过当前 adapter 的 grace deadline 后保留 `incomplete` 或 `unknown outcome`，不得声称已停止。不得静默丢弃、把中断标为正常完成，或自动重发相同 request snapshot。检测触发后 Run 进入 `suspended`（reason=`llm_output_loop`），不自动 resume/retry；Owner 查看事实后，必须显式选择修改 Window 后恢复，或派生新 Run 重试。该状态表示可恢复的安全中断，不能假定外部副作用已经回滚。

Lens 另行统计 Capability selection loop：同一 operation ID 的特化冲突、通用工具拒绝或不可用失败在连续无进展时累积独立计数和证据。达到可配置上限时，沿同一取消边界中断当前 provider request，保留原始 Call/Result 和 `capability-selection-loop-detected` 事实，Run 进入 `suspended`（reason=`capability_selection_loop`），不自动选择通用替代、不自动 resume/retry。Owner 可以修改 Window/Policy 后恢复，或通过 Owner-direct `capability-override` 明确执行。

Run 尝试进入 `completed` 前必须检查直属子 Agent 与 execution segment：存在 open 子 Agent 或 active segment 时，父 Run 只能等待、取消/关闭子级或显式 detach。Detach 后子级继续运行，并可由同一父 Agent 的后续 Run adopt。

父 Run 在完成边界发现直属子 Agent 仍 open 时，runtime 自动把 Agent activity 转为 `waiting_subagent` 并记录 `reason=child_open`，不自动发送 `subagent-tell`；子级通过 `subagent-answer` 或 `subagent-attempt-status` 通知后父级恢复。这样 parallel 子级可以被纯等待，不必被要求提前收束。

LLM 的 `task-complete` tool 创建 completion intent，不立即改变 Task。Run 成功收束、Task 下全部子 Agent closed、没有其他非终态 Run 且没有 active segment 时，Run completed 与 Main Agent close、task.completed 按同一收束流程提交；Run failed/cancelled 时 intent 失效。

`auto-review` 的 review provider 列表全部失败时，Agent 转入 waiting_approval 并创建 call-approval Wait；review 基础设施故障本身不自动放行或终结 Run。

Task completed 后 Agent 不接受新 Run；必须先通过 typed `task-reopen` 追加生命周期事件，再继续 Thread。

## 4. 事件优先

状态是可查询的当前投影，事件是事实来源。状态迁移、等待原因、审批、调用、输出和最终影响都进入事件流，保证 API 断线后可恢复。
