# 0013 · 主 Agent 与 subagent 共用 Agent lifecycle

**Status:** accepted（2026-07-19）

**VISION landing:** [VISION](../VISION.md) · `V-DOM-005`–`V-DOM-007`

## Context

Task completion、父 Run 收束、Archive 和 Delete 都需要判断子级责任是否已经终结。若把 subagent 建成独立对象或直接从最后一个 Run 推导终态，会分别造成重复的 Agent 模型，或无法稳定表达 retry、detach/adopt 与迟到结果。

## Decision

主 Agent 与 subagent 是同一种完整 Agent；subagent 只多出 origin parent 和 current custodian 关系，不另设对象类型或专属生命周期。所有 Agent 使用独立于 activity 与 Run 的 `open | closed` lifecycle。子 Agent 成功完成 Run/answer 时自动关闭；failed/cancelled 后保持 open，等待 retry 或人工关闭。通用 `agent-close`/`agent-reopen` 记录 outcome/reason；对 closed 子 Agent 的 retry 原子执行 reopen 与新 Run 创建。Main Agent 只随 `task-complete`/`task-reopen` 关闭或重开。父 Run 仅取消自身时，仍 open 的直属子 Agent 自动 detach。

## Consequences

同一 Agent 可以保留多个 Run 尝试，同时又有稳定的责任终态供 Task、Archive、Delete 和父 Run 检查。代价是 projection 必须明确展示 lifecycle、activity、Run 三条状态轴，并区分“Run 失败但 Agent 仍 open”与“Agent 已人工关闭”。Archive/Delete 要求子 Agent closed，但允许 Main Agent 保持 open，以便处理未完成 WIP Task。

## Revisit triggers

当真实多 Agent 纵切证明 child Thread 需要承载多个并行责任，或 Agent close/reopen 无法无歧义表达重试、结果交接和 Task completion 时重访；不得退回从最后一个 Run 静默推导 Agent 终态。
