# Lens Harness v1 · PLAN 05 — Artifact、Verification 与 Context Intelligence

日期：2026-08-18
阶段：05 / 08
目标版本：v1

## 0. 目标

把 Artifact、Evidence、Verification 和 Context Intelligence 纳入 v1，并保持它们可追溯、可审计、可由用户控制。Memory 与 Knowledge Object 不属于 v1，完整定义移入 [PLAN 08](./plan_08.md)。

---

## 1. Artifact Model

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

Artifact 不只是文件路径。Result 可以保留 Artifact reference，但 Artifact 的内容、版本和生命周期必须由 Canonical State 与 Content Store 合同管理。

---

## 2. Evidence / Verification

Executive Runtime v1 继续维护：

- User Intent Ledger
- Verification Contract
- Evidence Receipt
- Working Checkpoint
- Completion Gate

Verification Contract 只能来自显式 `executive.verification` 配置。Completion Gate 只能检查已经声明的 Contract；当前 v1 继续记录 `not_configured|pending_explicit_verification` 诊断，不从普通 Message、模型输出或隐藏 Memory 增加用户要求，也不宣称阻断完成。

---

## 3. Verification Operation

Verification 作为 Operation，有 EffectContract 和 Evidence Receipt。v1 支持：

- file existence
- structured predicates
- external check
- human approval
- child-agent review

Test、lint、build、Recovery rehearsal 和其他正式质量验证属于 v2 Testing/Quality system，不作为 v1 Verification Operation 的默认实现。

---

## 4. Context Intelligence

在现有 Projection 上增加：

- relevance-aware retention
- source-aware compaction
- decision preservation
- unresolved-work preservation
- artifact reference preservation
- verification state preservation
- tool-result structured summarization

不得直接覆盖 raw source。所有投影必须提供 source IDs、source version、source digest、projection decision 和输出 digest，并交给 PLAN 01 的 Advanced Context Compiler 生成 Prompt IR。

---

## 5. Semantic Compression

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

Compactor request 仍必须遵守 PLAN 01 的完整 Provider-visible budget 和 Frozen Model Invocation。

---

## 6. Multi-level Compression

支持：

```text
raw
→ local deterministic snip
→ structured microcompact
→ semantic compression
→ full LLM compaction
```

选择由 Context Policy 决定。所有层都只能产生派生 Projection 或 Compression Receipt，不能改写 Canonical Context。

---

## 7. Definition of Done

1. Artifact 有 immutable digest、版本、来源、producer Operation 和 staged/committed 状态。
2. Verification Contract 有明确来源，Evidence Receipt 可追溯。
3. Verification Operation 不绕过 Policy、Operation 或 Store。
4. Completion Gate 不从隐藏 Memory 或模型输出推断要求。
5. Context Intelligence 不改写原始事实。
6. Semantic compression 有 Port、版本和来源。
7. Memory、Knowledge、Embedding Index 和用户 Memory 控制面全部留给 PLAN 08。
