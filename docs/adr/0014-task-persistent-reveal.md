# 0014 · Persistent Reveal 是 Task 自带开关

**Status:** accepted（2026-07-19）

**VISION landing:** [VISION](../VISION.md) · `V-TRANS-007`、`V-SEC-006`

## Context

ADR-0012 把长期 Reveal 设计成可带 profileId、scope 和 filters 的独立 Profile aggregate。实际需求是让某个 Task 始终开启原文；独立 Profile、双布尔状态和细粒度 filters 增加了不需要的对象与组合语义。

## Decision

每个 Task 自带一份版本化 `persistentReveal=enabled|disabled` 配置，默认 disabled。它没有独立 profileId，不支持 resource/event/field filters；enabled 即对整个 Task root/subagent Thread 树长期返回敏感原文，跨 backend restart 保持。只有 Owner 可以切换，命令使用 Task expectedVersion；每次读取记录 taskId、configVersion、actor 和目标 refs，不记录原文。临时 Reveal session 继续提供带 bearer、可过期的更细查看能力。

## Consequences

长期 Reveal 的状态、归属和 Delete 语义变得单一：Archive、Hide、complete/reopen 不改变开关，Task Delete 自然移除配置。代价是长期 Reveal 粒度固定为整个 Task，无法只开启某个 Call、字段或事件。在 `trusted-local` 模式下，任何可访问 loopback 的本地进程仍具有完整 Owner 权限，本决定不提供恶意本地进程隔离。

## Revisit triggers

真实使用证明整个 Task 粒度造成不可接受的原文暴露，且临时 Reveal session 无法覆盖细粒度长期查看需求时，重新评估 filters；不得恢复含义重叠的 enabled/alwaysOn 双布尔。
