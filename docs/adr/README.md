# Architecture Decision Records

记录 Lens 的架构决策。一份 ADR 回答"**为什么**这么做",而非"系统长什么样"(后者在设计文档里)。

## 何时写 ADR

**同时满足三条件**才写,缺一不写:

1. **难逆转** —— 改主意的成本有实际意义。
2. **缺上下文会让人困惑** —— 未来读者会想"为什么这么做?"
3. **真实权衡** —— 确实有其他选项,且为了具体理由选了当前这个。

> 多数决定不值得 ADR(变量命名、文件组织、默认值都是双向门,直接做)。

## 格式

`NNNN-kebab-slug.md`,NNNN 从 0001 递增。正文可短到一段:背景 + 决策 + 为什么。可选加 Status / Considered Options / Consequences。

## 索引

- [0001 · 采用 GitFlow 变体(而非 trunk-based)](./0001-gitflow-variant.md) — 5 人团队选定分支策略,以四目标权衡否决 trunk-based。
- [0002 · lens-core 是后端核心,前端另立](./0002-backend-core-split.md) — 后端 / 前端拆分;后端 headless 引擎,前端多形态消费透明信息。
- [0004 · Phase 0 采用 HTTP + SSE 作为 C-S transport](./0004-phase0-http-sse-transport.md) — Phase 0 用 HTTP 承载命令/查询,SSE 承载 server-to-client 事件流,不引入 WebSocket 双工复杂度。

候选(待写):产品级运行时选型、模型接入层架构、工程产物(ADR / DoD / 追溯链)在数据模型里的一等地位等。
