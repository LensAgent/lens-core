# Architecture Decision Records

ADR 记录难逆转、存在真实权衡且未来需要解释“为什么”的决定。变量命名、普通默认值和实现细节不单独写 ADR。

## 格式

文件名为 `NNNN-kebab-slug.md`，编号递增。正文至少包含 Status、Context、Decision、Consequences 和 Revisit triggers。新 ADR 不覆盖旧 ADR；已归档的旧版本见 [waste/docs/adr](../../waste/docs/adr/)。

## 当前索引

| ADR | Status | 决定 |
|---|---|---|
| [0004](./0004-independent-agent-harness.md) | Accepted | Lens 自己实现 Agent harness，provider 只负责 LLM |
| [0005](./0005-event-log-and-projections.md) | Accepted | 追加事件＋SQLite 投影作为历史底座 |
| [0006](./0006-user-control-model.md) | Accepted | 以用户可操作性为控制模型，revision 不覆盖原始事实 |
| [0007](./0007-local-http-control-api.md) | Accepted | 首版使用本机 HTTP＋SSE control API |
| [0008](./0008-independent-subagents.md) | Accepted | subagent 是独立 Agent 实例 |
| [0009](./0009-single-owner-control-plane.md) | Accepted | 首版 control plane 采用单 Owner、多 Client |
| [0010](./0010-rsa-request-signing.md) | Accepted | RSA Client 使用逐请求签名与 nonce 防重放 |
| [0011](./0011-user-held-sqlite-encryption.md) | Provisional | 为可迁移整库加密预留边界，具体安全设计推迟 |
| [0012](./0012-persistent-reveal-profiles.md) | Superseded by [0014](./0014-task-persistent-reveal.md) | 旧 Persistent Reveal Profile 方案 |
| [0013](./0013-shared-agent-lifecycle.md) | Accepted | 主 Agent 与 subagent 共用独立于 Run/activity 的 Agent lifecycle |
| [0014](./0014-task-persistent-reveal.md) | Accepted | Persistent Reveal 简化为每 Task 一个 enabled/disabled 开关 |
| [0015](./0015-owner-post-terminal-execution.md) | Accepted | Owner-direct 执行追加 terminal Run 的 post-terminal segment |
| [0016](./0016-orthogonal-task-state-axes.md) | Accepted | Task 的 archiveState 与 completionState 正交 |
| [0017](./0017-structured-policy-rule-targets.md) | Accepted | Policy rule target 使用结构化 selector，不用任意自然语言、正则或 Shell 相似度 |

旧的 GitFlow、后端前端拆分和 MIT ADR 已迁入 [waste/docs/adr](../../waste/docs/adr/)，只作为历史理由，不属于 active ADR。当前 canonical 结果分别由 [branching](../branching.md)、[architecture](../architecture.md) / 根 [README](../../README.md) 和根 [LICENSE](../../LICENSE) 直接规定；不会为它们恢复或新建重申 ADR。

Phase 0 的 HTTP/SSE 细节见 [Phase 0 Harness 设计](../design/phase-0-harness_v5.md)；早期的阶段性 HTTP/SSE 决策 `0004-phase0-http-sse-transport` 已并入 [0007](./0007-local-http-control-api.md)，历史副本在 [waste/docs/adr](../../waste/docs/adr/)，不另建重复 ADR。
