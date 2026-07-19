# Architecture Decision Records

ADR 记录难逆转、存在真实权衡且未来需要解释“为什么”的决定。变量命名、普通默认值和实现细节不单独写 ADR。

## 格式

文件名为 `NNNN-kebab-slug.md`，编号递增。正文至少包含 Status、Context、Decision、Consequences 和 Revisit triggers。新 ADR 不覆盖旧 ADR；已归档的旧版本见 [waste/docs/adr](../../waste/docs/adr/)。

## 当前索引

| ADR | 决定 |
|---|---|
| [0004](./0004-independent-agent-harness.md) | Lens 自己实现 Agent harness，provider 只负责 LLM |
| [0005](./0005-event-log-and-projections.md) | 追加事件＋SQLite 投影作为历史底座 |
| [0006](./0006-user-control-model.md) | 以用户可操作性为控制模型，revision 不覆盖原始事实 |
| [0007](./0007-local-http-control-api.md) | 首版使用本机 HTTP＋SSE control API |
| [0008](./0008-independent-subagents.md) | subagent 是独立 Agent 实例 |

旧的 GitFlow、后端前端拆分和 MIT 决策已经迁入 waste，本轮 canonical 文档继续沿用其有效结果。
