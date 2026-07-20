# 0016 · Task 的归档与完成状态正交

**Status:** accepted（2026-07-20）

**VISION landing:** [VISION](../VISION.md) · `V-DOM-008`

## Context

Archive 表示对象暂不在默认活动层级，Task completion 表示用户目标已经结案；两者既可能独立发生，也需要支持 target-only Restore 后在 archived ancestor 下继续运行。合并成单一 lifecycle 会丢失 WIP 归档、完成后归档或 archived Task reopen 的事实。

## Decision

Project、Task、Thread 使用 `archiveState=active|archived`；Task 另使用 `completionState=open|completed`，Hide 是 projection 标记，Delete 是当前实例物理清除。Archive/Restore 不改变 completionState，task-complete/task-reopen 不改变 archiveState；archived Task 仍可 complete/reopen，但执行仍要求目标 Thread active。Archive/Delete 要求所有 Run/segment terminal 和所有 child subagent Agent closed，Main Agent 可以保持 open。

## Consequences

查询和 command contract 必须返回并校验两条状态轴，避免把 completed、archived、hidden 或 deleted 混为一谈。代价是 UI 要明确展示组合状态，并处理“reopened 但 root Thread 仍 archived”的不可运行组合。

## Revisit triggers

真实用户流程证明组合状态无法理解，或 archived ancestor 下 active child 的恢复/完成语义造成不可接受的误操作时重访；不得恢复单一枚举而丢失历史轴信息。
