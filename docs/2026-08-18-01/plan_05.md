# Lens Harness v1 · PLAN 05 — Memory、Knowledge、Artifact、Verification 与 Context Intelligence

日期：2026-08-18
阶段：05 / 08
目标版本：v1

## 0. 目标

把长期 Memory 和知识管理直接纳入 v1，而不是作为 v2 的大改项。Memory 必须是独立、用户可控、有来源的对象，不允许变成隐藏 Conversation Cache。

---

## 1. Memory Canonical Model

建议：

```ts
interface MemoryRecord {
  memoryId: string
  scope: MemoryScope
  kind: MemoryKind
  body: unknown
  sourceRefs: readonly SourceRef[]
  confidence: number | null
  createdAt: string
  updatedAt: string
  expiresAt: string | null
  revision: number
  digest: string
}
```

Scope：

- user
- workspace
- project
- task
- agent
- plugin
- provider-specific

Kind：

- preference
- fact
- decision
- procedure
- relationship
- environment
- project_state
- semantic_note

---

## 2. Memory Write Policy

模型不得隐式把任意 Context 写入 Memory。

Memory write 必须：

- 通过 Capability / Operation
- 经过 Policy
- 带来源
- 支持用户确认策略
- 有 dedupe/conflict handling
- 有 revision

---

## 3. Memory Retrieval

Memory retrieval 是派生过程：

```text
Canonical Memory
      ↓
Query / Retrieval Strategy
      ↓
Memory Projection
      ↓
Prompt IR Segment
```

每次注入保存：

- memory IDs
- revisions
- digests
- retrieval strategy
- relevance score
- projection digest

---

## 4. 删除与撤回

用户必须可以：

- list
- inspect
- edit
- delete
- disable
- expire
- clear scope

删除后不能继续通过隐藏 embedding cache 注入。

Index 必须支持 tombstone / rebuild。

---

## 5. Semantic Index

v1 可加入向量/全文混合索引，但索引只是派生数据。

支持：

- FTS
- embedding
- metadata filter
- recency
- source scope
- hybrid rank

Embedding Provider 通过 Port/Adapter。

---

## 6. Knowledge Objects

区分 Memory 与 Knowledge Resource。

Knowledge 可来源：

- workspace files
- docs
- external resource
- MCP resources
- user library
- indexed artifacts

Knowledge 注入始终带 source citation。

---

## 7. Artifact Model 扩展

Artifact 增加：

- immutable content digest
- versions
- lineage
- producer Operation
- source refs
- media metadata
- external backing reference
- retention
- user visibility
- staged/committed status

Artifact 不只是文件路径。

---

## 8. Evidence / Verification

Executive Runtime 升级：

- User Intent Ledger
- Verification Contract
- Evidence Receipt
- Working Checkpoint
- Completion Gate

v1 允许 Completion Gate 真正阻止自动完成，但必须由显式 Verification Contract 驱动。

不能从隐藏 Memory 自动添加用户要求。

---

## 9. Verification Operation

支持：

- tests
- lint
- build
- file existence
- structured predicates
- external check
- human approval
- child-agent review

Verification 作为 Operation，有 EffectContract 和 Evidence Receipt。

---

## 10. Context Intelligence

在现有 Projection 上增加：

- relevance-aware retention
- source-aware compaction
- decision preservation
- unresolved-work preservation
- artifact reference preservation
- verification state preservation
- tool-result structured summarization

不得直接覆盖 raw source。

---

## 11. Semantic Compression

定义 `CompressionPort`：

```ts
interface CompressionPort {
  compress(input: FrozenCompressionInput): Promise<CompressionReceipt>
}
```

可使用：

- local small model
- remote cheap model
- main model
- deterministic summarizer

结果必须保存：

- source set digest
- model/compiler version
- summary digest
- preserved references
- confidence/diagnostics

---

## 12. Multi-level Compression

支持：

```text
raw
→ local deterministic snip
→ structured microcompact
→ semantic compression
→ full LLM compaction
```

选择由 Context Policy 决定。

---

## 13. Definition of Done

1. Memory 是独立 Canonical object。
2. Memory write 必须经过 Capability/Policy。
3. Memory injection 完全可追溯。
4. 用户能查看、修改、删除 Memory。
5. Knowledge / Artifact / Memory 三者语义分离。
6. Completion Gate 可以基于显式 Verification Contract 阻止完成。
7. Semantic compression 有 Port、版本和来源。
8. Context Intelligence 不改写原始事实。
