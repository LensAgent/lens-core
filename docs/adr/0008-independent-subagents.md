# 0008 · subagent 采用独立 Agent 实例

**Status:** accepted（2026-07-19）

**VISION landing:** [VISION](../VISION.md) · `V-DOM-001`–`V-DOM-003`、`V-DOM-005`–`V-DOM-007`

## Context

subagent 需要独立执行、单独中断和独立审计。若共享主 Agent 的 Window、权限或 Compression，Owner 无法判断其实际输入，也无法只停止一个子任务。

## Decision

每个 subagent 创建并绑定一个独立子 Thread；每个 Thread 只绑定一个 Agent。subagent 在该 Thread 内拥有独立 History、Window、Effective Context、Compression、Plan、权限、provider/model、Capability、Skill、事件视图和 Run。默认 Window 全新，仅显式 snapshot 共享；调用方配置以快照继承。默认最大深度 2、并发 5，并受单体和调用树预算限制。

## Consequences

隔离和用户控制更清晰，但需要记录继承关系、结果引用、预算和中断传播。`subagent-run` 支持 wait/parallel：wait 阻塞父 LLM，parallel 允许继续；成功由 subagent-answer 通知，failed/cancelled 由 subagent-attempt-status 通知，父 LLM 始终显式 answer-get。读取结果以带 snapshot refs 的 tool result 进入父 Window，不设置额外用户确认门，完整原文留在 subagent Thread。父 Run 默认等待直属子级；显式 detach 后子 Thread 可继续，并由同一父 Agent 的后续 Run adopt。

## Revisit triggers

多 Agent 真实任务显示独立信息视图的成本或协作损失无法接受时，增加显式共享机制，不恢复隐式全量继承。
