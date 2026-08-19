# Lens Harness · PLAN 05 — Artifact、Context Compression 与 Context Intelligence

日期：2026-08-18

## 0. 目标

继续强化 Lens 最有价值的 Context / Artifact 能力，但不引入 Memory、Verification、Embedding、Knowledge Graph 等当前没有明确需求的系统。

---

## 1. Artifact

Artifact 从“文件路径附件”提升为稳定引用，但保持简单。

建议保存：

- artifact_id
- content digest
- media type
- byte length
- file/backing reference
- producer Call / ModelAttempt
- source refs
- created_at
- retention metadata

如果内容变更，创建新 Artifact，不维护复杂 Artifact 编辑状态机。

当前阶段不需要：

- Artifact workflow state
- staged/committed status
- Artifact branch graph
- complex lineage engine

只要能够从 Result 找到 Artifact，并验证内容 digest 即可。

---

## 2. Tool Result Compression

这是当前 Context 成本优化的核心。

继续支持：

1. Tool Result Budget
2. head/tail snip
3. structured microcompact
4. context collapse
5. LLM Compaction

必须保留：

- 原始 Result
- source IDs
- omitted/retained diagnostics
- Artifact references
- outcome / error

Projection 不能覆盖原始 Result。

---

## 3. Semantic Compression

结合当前既有设计，允许未来接：

- deterministic summarizer
- local small model
- cheap remote model
- main model

但当前不一定需要先设计一个复杂 Compression Runtime。

如果需要抽象，只保留简单接口：

```ts
interface ContextCompressor {
  compress(input: Readonly<CompressionInput>): Promise<CompressionResult>
}
```

结果必须有：

- source digest
- compressor/model id
- output digest
- preserved references

不增加独立状态机。

---

## 4. Context Intelligence

当前阶段只做有确定收益的策略：

- 保留近期完整 TurnGroup
- 优先保留用户目标/约束
- 保留 unresolved work
- 保留 Artifact references
- Tool Result 结构化缩减
- 旧前缀优先压缩

不提前设计：

- learned relevance model
- embedding retrieval
- knowledge graph
- cross-session memory
- dynamic salience training
- verification-driven context
- multimodal retrieval planner

---

## 5. Compaction

保持现有核心语义：

- Full Context 是完整来源。
- Work Context 是可替换派生视图。
- 本地 Projection 不递增 Full Context revision。
- LLM Compaction 才新增 Compaction ContextItem。
- Compaction 前范围锁定。
- Fork 可以从更早位置创建新 Agent/Session。

PLAN 01 的 full-request budget 同样适用于 Compactor。

---

## 6. Cache

Provider Prompt Cache 仍只做优化。

保留：

- segment stability
- prefix manifest
- first divergence
- provider-visible fingerprint

不让 Cache 影响 Canonical State。

Provider-specific cache wire hints 可以之后再做。

---

## 7. Verification

当前阶段全部移至 `plan_08.md`。

不新增：

- Verification Contract
- blocking Completion Gate
- Verification Operation
- test/lint/build evidence system

现有 Executive diagnostics 可以保留，但不继续扩展成 workflow gate。

---

## 8. Memory / Knowledge

全部移至 `plan_08.md`。

当前 Context Compiler 只预留普通 segment extension 能力，不建立 Memory source。

---

## 9. Definition of Done

1. Artifact 有稳定 ID 和内容 digest。
2. Tool Result 压缩不覆盖原始结果。
3. Context projection 全部可追溯到 source。
4. Compaction 仍是唯一持久化摘要路径。
5. Context Intelligence 只做当前确定有价值的简单策略。
6. Verification/Memory/Knowledge 不进入当前阶段。
