# Lens Harness v1 · PLAN 07 — Observability、Evals、UI、Testing、Compatibility 与 v1 Contract Freeze

日期：2026-08-18
阶段：07 / 08
目标版本：v1

## 0. 目标

把前六阶段形成的下一代 Harness 作为真正 v1 发布基线冻结，并建立用户控制面、测试、可观测和演进门禁。

---

## 1. Observability Model

统一 trace hierarchy：

```text
Task
Agent
Run
Step
Operation
ModelAttempt
Call
Adapter
Sandbox
Verification
```

每个 span 使用 stable IDs。

---

## 2. OpenTelemetry / GenAI

增加 OTel exporter：

- traces
- metrics
- logs
- GenAI attributes
- operation latency
- token usage
- cache usage
- context budget
- recovery
- effect classes
- sandbox
- speculation

OTel 不是 Canonical State。

---

## 3. Runtime Metrics

至少：

- model latency
- time-to-first-token
- tool latency
- operation queue time
- retry rate
- fallback rate
- cache prefix reuse
- token estimate error
- compaction frequency
- memory retrieval hit
- zero-gain streak
- child agent utilization
- resource conflict
- sandbox startup
- speculation hit rate
- speculation wasted cost
- crash recovery count

---

## 4. Eval Harness

建立离线 Eval：

- tool selection
- context retention
- compaction faithfulness
- memory retrieval
- verification completeness
- loop avoidance
- subagent decomposition
- cache stability
- speculative prediction accuracy
- safety/effect admission

Eval case 可版本化。

---

## 5. Replay / Simulation

基于 Canonical snapshots + Transition Journal 提供 diagnostic replay：

- 不重放真实副作用
- Adapter 使用 recorded/fake receipt
- 验证 deterministic transition
- 对比新旧 compiler/profile

用于回归和迁移验证。

---

## 6. lens-facet 控制面

必须覆盖：

- Task / Agent / Subagent
- Run / Step / Operation
- ModelAttempt
- Context
- Prompt preview
- Token expected/safe
- Memory
- Capability / Skill / Plugin
- Policy / Effect
- Sandbox grant
- User input / permission
- Call / Result / Artifact
- Verification
- Recovery
- Speculation
- Config / Pair
- Logs / diagnostics

---

## 7. User Control

任何高风险操作都有用户可见入口：

- approve/reject
- cancel
- retry
- resume
- recover
- inspect effect
- inspect resource claim
- inspect frozen input digest
- delete memory
- disable plugin
- revoke client

---

## 8. Snapshot / SSE

SSE 继续只通知。

客户端流程：

```text
connect
→ subscription.ready
→ snapshot
→ detail/batch reads
→ state_revision detect gap
→ resnapshot
```

不依赖 event replay 补齐业务状态。

---

## 9. Test Layers

正式恢复：

1. Unit
2. Contract
3. Property
4. Integration
5. Process
6. Recovery
7. Compatibility
8. Security
9. Performance
10. Eval

---

## 10. Priority Tests

### Kernel

- transition determinism
- CAS
- outbox
- recovery
- journal consistency

### Prompt/Model

- Prompt IR ordering
- digest stability
- full request budget
- fallback target-specific compilation
- provider retry frozen identity
- tool ordinal normalization

### Operation

- suspension/resume
- detached
- outcome unknown
- idempotency
- cancellation
- crash

### Effect

- resource conflict
- path normalization
- unknown effect fail-closed
- stage/commit

### Agent

- mailbox
- supervision
- join
- budget
- loop guard

### Memory

- source
- retrieval
- delete
- stale index

### Plugin/Protocol

- compatibility
- MCP
- LSP
- A2A
- ACP

### Sandbox

- grant enforcement
- network
- process tree
- secret isolation

### Speculation

- unsafe denial
- stage discard
- digest match commit

---

## 11. Platform Matrix

Node 24：

- Linux x64
- Windows x64
- macOS x64
- macOS arm64

Bun 若继续声明支持，必须纳入 runtime compatibility。

Sandbox backend 分平台声明，不得以基础 Node build 代替安全验证。

---

## 12. Migration Policy

v1 进入 RC 前冻结 migration rules：

- additive first
- explicit schema version
- backup
- migration transaction
- recovery after migration crash
- downgrade policy
- plugin data migration isolation

---

## 13. Contract Freeze

冻结 v1：

- Canonical entities
- Kernel Command/Transition
- Operation
- Suspension
- EffectContract V2
- ResourceClaim grammar
- Agent Process semantics
- Semantic Agent IR
- Execution IR
- Prompt IR
- Frozen Model Invocation
- Memory
- CapabilityDefinition
- AdapterManifest
- Plugin manifest
- Sandbox Grant
- Transition Journal
- Worker/RemoteExecution protocol
- HTTP API v1
- error codes
- runtime events
- provider-visible fingerprint

v2 只能版本化扩展，不得破坏性替换。

---

## 14. Release Gate

v1 RC 必须：

- typecheck
- lint
- build
- secret scan
- unit/contract/property
- integration
- recovery
- platform compatibility
- security
- migration rehearsal
- archive/restore
- crash rehearsal
- key rotation
- dependency audit
- release evidence

---

## 15. Definition of Done

1. 用户可通过 UI 操作所有核心状态。
2. v1 核心合同冻结。
3. 下一代 Harness 的 Kernel/Operation/Effect/Agent/Memory/Plugin/Sandbox/Speculation 基础均已经在 v1。
4. v2 不需要大规模重构。
5. CI、测试、Recovery、安全和发布证据与实际声明一致。
