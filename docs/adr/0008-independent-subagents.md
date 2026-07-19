# 0008 · subagent 采用独立 Agent 实例

**Status:** accepted（2026-07-19）

## Context

subagent 需要独立执行、单独中断和独立审计。若共享主 Agent 的 Context、权限或压缩，用户无法判断其实际输入，也无法只停止一个子任务。

## Decision

每个 subagent 拥有独立 Thread、Context、Compression、Plan、权限、provider/model、MCP/tool/skill、事件和 Run。默认 Context 全新，仅显式 snapshot 共享；调用方配置以快照继承。默认最大深度 2、并发 5，并受单体和调用树预算限制。

## Consequences

隔离和用户控制更清晰，但需要记录继承关系、结果引用、预算和中断传播。主 Agent 只接收用户确认后的有效修订结果；完整结果留在 subagent Thread。

## Revisit triggers

多 Agent 真实任务显示独立 Context 的成本或协作损失无法接受时，增加显式共享机制，不恢复隐式全量继承。
