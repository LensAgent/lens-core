# Architecture Decision Records

记录 Lens 的架构决策。一份 ADR 回答“为什么这么做”，而不是“系统长什么样”（后者在设计文档里）。

## 何时写 ADR

同时满足三条件才写，缺一不写：

1. **难逆转** —— 改主意的成本有实际意义；
2. **缺上下文会让人困惑** —— 未来读者会想“为什么这么做？”；
3. **真实权衡** —— 确实有其他选项，且为了具体理由选了当前这个。

## 格式

`NNNN-kebab-slug.md`，NNNN 从 0001 递增。正文至少包含 Status、Context、Decision、Consequences 和 Revisit triggers。

## 当前索引

| ADR | 决定 |
|---|---|
| [0004](./0004-independent-agent-harness.md) | Lens 自己实现 Agent harness，provider 只负责 LLM |
| [0005](./0005-event-log-and-projections.md) | 追加事件＋SQLite 投影作为长期历史底座 |
| [0006](./0006-user-control-model.md) | 以用户可操作性为控制模型，revision 不覆盖原始事实 |
| [0007](./0007-local-http-control-api.md) | 首版采用本机 HTTP＋SSE control API；Phase 0 以其最小 Run-scoped 子集验证闭环 |
| [0008](./0008-independent-subagents.md) | subagent 是独立 Agent 实例 |

旧的 GitFlow、后端前端拆分和 MIT 决策已经迁入 [waste/docs/adr](../../waste/docs/adr/)，本轮 canonical 文档继续沿用其有效结果。

Phase 0 的 HTTP/SSE 细节见 [Phase 0 Harness 设计](../design/phase-0-harness_v5.md)，不另建重复 ADR。
