# 0005 · 采用追加事件与 SQLite 投影

**Status:** accepted（2026-07-19）

## Context

Lens 必须保留原始 Context、调用、返回、审批、修订、重试和副作用，同时支持按 Thread、Agent 和 Run 快速查询。单一可变状态会削弱透明性和恢复能力。

## Decision

采用版本化 typed event envelope 作为事实来源，使用 SQLite 保存事件和查询投影。投影可以从事件重建；用户修改和重试追加新事件，不覆盖原始事件。

## Consequences

审计、cursor 恢复和版本对比更直接，但需要事件 schema 版本、投影迁移和存储增长管理。默认永久保留，删除必须明确确认；本地加密作为可配置能力。

## Revisit triggers

本地 SQLite 无法满足跨进程并发、数据量或恢复要求时，重新评估存储实现，但不得放弃原始事实可恢复性。
