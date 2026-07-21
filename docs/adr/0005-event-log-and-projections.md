# 0005 · 采用追加事件与 SQLite 投影

**Status:** accepted（2026-07-19）

**VISION landing:** [VISION](../VISION.md) · `V-EVENT-001`–`V-EVENT-004`

## Context

Lens 必须保留原始 History/Window/Effective Context snapshot、Call、Result、审批、revision、重试和副作用，同时支持按 Thread、Agent 和 Run 快速查询。单一可变状态会削弱透明性和恢复能力。

## Decision

采用版本化 typed event envelope 作为事实来源，使用 SQLite 保存事件和查询投影。同一数据库首版只允许一个 writer backend；事件、aggregate version、command outcome 和核心 projection 在同一事务提交，成功 command 后立即可读。统一 envelope 使用由 `eventType` 约束的分层可选 scope，并记录 aggregate type、ID 和 version，因此既能表达 global 事实，也能严格关联 Project、Task、Thread、Agent 与 Run。event ID 由 UNIX 毫秒、事务化持久序号和短 UUIDv4 随机段组成，同时作为严格有序的不透明 cursor。投影可以从事件重建；用户修改和重试追加新事件，不覆盖原始事件。

## Consequences

审计、cursor 恢复和版本对比更直接，但需要事件 schema 版本、projection 重建和存储增长管理。默认永久保留，Delete 必须明确确认；加密目前只有 `StorageEncryptionProvider` 空壳并返回 `not_implemented`，具体设计已推迟。

## Revisit triggers

本地 SQLite 无法满足跨进程并发、数据量或恢复要求时，重新评估存储实现，但不得放弃原始事实可恢复性。
