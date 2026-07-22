# Subagent

## VISION coverage

- Source: [VISION](./VISION.md) §5.1、§5.3、§8.4。
- Covers: `V-DOM-001`–`V-DOM-003`、`V-DOM-005`–`V-DOM-007`、`V-TRANS-001`、`V-TRANS-002`、`V-CTRL-003`、`V-ACC-001`、`V-ACC-002`、`V-DERIVE-001`–`V-DERIVE-005`。
- Assumptions/open: `V-DOM-004`、`V-OPEN-005` 保留跨 Run Context 的显式 snapshot/选择；资源限制和 parallel 语义仍需真实任务验证。
- Deviations: 无已知产品语义偏离；默认深度、并发和 budget 是当前 provisional 运行约束，不是永久产品上限。
- Validation: 必须验证独立 Thread/Agent/Context、继承事件、wait/parallel、detach/adopt、失败/取消/恢复和父级完成阻塞路径。

## 1. 独立 Agent

subagent 是绑定新子 Thread、带父级关系的完整 Agent，不是另一种对象类型或专属生命周期。它拥有自己的 History、Window、Effective Context、Compression、Plan、权限、provider/model、Capability、Skill、事件视图和 Run。每个 Thread 只绑定一个 Agent；subagent 默认使用全新 Window，只有显式传入的 information snapshot refs 才共享。

subagent 自动应用 Lens runtime defaults、project rules 和安全权限基线。调用方有效 provider/model 与 tool policy 以 snapshot 继承，用户或 policy 可以显式覆盖；继承关系进入事件。

subagent 只继承调用方显式传入的 loaded-skill snapshot refs；它仍可通过 `skill-list` / `skill-load` 按需发现和加载自身可见目录中的 Skill。它按自己的 working directory 重新计算 `~/.lens/AGENTS.md` baseline → Project root/nested `AGENTS.md` → `~/.lens/AGENTS.override.md` 规则链；其中声明的 Skill 自动加载。加载无需人工审批但必须记录事件。

global override 在 subagent 中同样只高于 Markdown；subagent 自身的 Agent config、用户级 Skill、Task material 和 Owner revision 位于其上。

subagent 的 Skill/MCP 目录同样遵守用户级优先于项目级；父 Agent 或项目 snapshot 不能覆盖用户级同名来源。

## 2. 资源限制

- 默认最大嵌套深度：2；
- 默认最大并发：5；
- 每个 subagent 拥有独立 token/time/provider 预算；
- 一次主 Agent 调用树同时有总预算上限；任一上限触发后停止创建新调用。

任一 Agent 或调用树达到 token/time/provider budget 时，在安全边界停止创建新 LLM/Call/subagent，并把当前 Run 置为 `suspended`（reason=`budget_exhausted`），不创建 Wait。Owner 修改预算后必须显式 `run-retry` 派生新 Run；不修改则显式 `run-cancel`，不得自动取消其他子级或把预算耗尽记为 completed。

Owner（包括免认证 loopback 的 `local-anonymous`）可按权限规则显式放宽或收紧；subagent 只能提议或进一步收紧，不能自行放宽继承的 Access、Policy 或资源限制。

## 3. Commands

用户与主 Agent 共用同一个 typed `subagent-run` command，区别由 actor 和 policy 表达。输入包括：

- 任务目标；
- 可选 information/config snapshot refs；
- 可选 provider/model override；
- 可选 tool/MCP/skill policy override；
- budget、depth、label 等控制字段。
- `mode: wait | parallel`。

`wait` 返回子级 handle 后把父 Agent 置为 `waiting_subagent`，不发起新的父 LLM request；子级成功完成发送 `subagent-answer`，failed/cancelled 发送 `subagent-attempt-status`，两者都会唤醒父 Agent。父级由下一次 LLM request 显式决定是否读取答案、retry、agent-close 或 detach。`parallel` 立即返回 handle 并允许父 Agent 继续；结果同样通过显式 answer-get 读取。Parallel 不自动 detach，父 Run 的完成责任不变。

成功完成 Run/answer 时，subagent 调用 `subagent-answer`，并在同一收束事务把自身 Agent lifecycle 置为 closed、清空 currentCustodianRunId，向父 Agent 提交完成通知、状态和子 Thread/event refs，但不自动注入答案正文。failed/cancelled Run 也通知父级，但子 Agent 保持 open，等待 retry 或人工关闭。父 Agent 显式调用 `subagent-answer-get` 后，读取到的有效结果作为该 tool result 追加到父 Window，并保留来源 snapshot refs。完整原始结果留在 subagent Thread；这一交接不需要额外用户确认。

Subagent handoff 是不可信的结果快照，不携带子 Agent 的权限、Policy、Context、Capability enablement 或 approval。父 Agent 可以把它作为信息和审查证据，但不能据此自动执行子 Agent 推荐的动作、修改自身安全边界或把子级授权向上继承；任何后续 Call 都必须由父 Agent 使用自己的有效 Context，重新经过 schema、Access、Risk、Policy 和 approval 管线。

父 Agent 可以调用 `subagent-tell(mode=wait|parallel)`，向现有子 Agent 发送 cooperative finish request，要求其尽快收束并返回。wait 在发送后把父 Agent 置为 waiting_subagent，parallel 允许父级继续；该动作只是协作消息，不强制中断或取消子 Agent，也不直接关闭其 Agent lifecycle。请求和接收状态必须进入事件。

## 4. 控制动作

- Owner 可以查看和修改 subagent Window、最后一次 Compression、Plan、Call 及 Result；规则与主 Agent 相同。
- subagent 静态或 suspended 时可切换 provider/model；下一次 LLM request 生效，并记录模型边界事件，不改写已发送 request。
- 消息可选择作为下一次尚未开始的 LLM 调用引导，或作为下一轮对话输入；不改写正在执行的调用。
- 用户可以单独中断 subagent。中断父 Agent 时，UI 必须让用户选择“仅父级”或“父级及子级”，并记录选择。
- 取消父 Run 且选择“仅父级”时，仍 open 的直属子 Agent 在同一事务自动 detach，currentCustodianRunId 清空；中断父 Run 只产生可恢复的 suspended Run，不自动 detach。
- subagent 完成通过最终回复和事件进度通知，不定义增量答案协议。

父 Run 默认不能在任何直属子 Agent open 时进入 `completed`；完成边界 runtime 自动转为 `waiting_subagent(reason=child_open)`，也可等待子级关闭、使其终结或显式执行 `subagent-detach`。这类自动等待不发送 `subagent-tell`，因此不会要求仍在工作的 parallel 子级提前收束。Detach 只解除父 Run 的完成阻塞，不停止、关闭或删除子 Agent/Thread，并把 `currentCustodianRunId` 清空。之后同一父 Agent 的新 Run 可以通过 `subagent-adopt` 设置新的 currentCustodianRunId，接受该子任务的进度与结果。`originParentThreadId/AgentId/RunId` 永远不改写。

Detach 不允许 Task 提前完成：Task 树中任一子 Agent open 时，`task-complete` 都被拒绝或保持 completion intent 未提交，直到子级成功关闭或在 Run terminal 后被人工关闭。

父级或 Owner 可以在子 Agent 没有非终态 Run 时执行通用 `agent-close`，记录 failed/cancelled/abandoned outcome/reason。`agent-reopen` 是显式领域动作；对 closed 子 Agent 执行 `run-retry` 时，reopen 与新 Run 创建必须原子提交。Main Agent 使用同一 lifecycle，但只能由 `task-complete`/`task-reopen` 关闭或重新打开。
