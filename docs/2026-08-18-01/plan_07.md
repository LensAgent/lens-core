# Lens Harness v1 · PLAN 07 — Observability、UI 与 v1 Contract Freeze

日期：2026-08-18
阶段：07 / 08
目标版本：v1

## 0. 目标

把前六阶段形成的 v1 Kernel、Operation、Effect、Agent Process、Prompt Compiler、Capability、Workspace 和 Speculation 合同冻结，并建立用户控制面、运行时观测和 Snapshot/SSE 交互边界。正式 Testing、Eval、Replay、Compatibility、Security、Migration 和 Release Gate 全部移入 PLAN 08。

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
Verification
Speculation
```

每个 span 使用 stable IDs。Observability 只能消费 Canonical State 和 Runtime metadata，不能成为业务事实来源。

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
- zero-gain streak
- child agent utilization
- resource conflict
- speculation hit rate
- speculation wasted cost
- crash/recovery diagnostic count

指标实现和准确性验证属于 v2 Testing/Quality system；v1 只冻结名称、来源和脱敏边界。

---

## 4. lens-facet 控制面

v1 必须覆盖：

- Task / Agent / Subagent
- Run / Step / Operation
- ModelAttempt
- Context
- Prompt preview
- Token expected/safe
- Capability / Skill
- Policy / Effect
- User input / permission
- Call / Result / Artifact
- Verification
- Recovery
- Speculation
- Config / Pair
- Logs / diagnostics

Memory、Plugin 和 Sandbox grant 控制面属于 PLAN 08。

---

## 5. User Control

任何 v1 高风险操作都有用户可见入口：

- approve/reject
- cancel
- retry
- resume
- recover
- inspect effect
- inspect resource claim
- inspect frozen input digest
- revoke client

Memory delete、Plugin disable 和 Sandbox grant 管理属于 PLAN 08。

---

## 6. Snapshot / SSE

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

## 7. Contract Freeze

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
- Agent Compiler
- Prompt IR
- Advanced Context Compiler
- Frozen Model Invocation
- Artifact / Verification contracts
- CapabilityDefinition
- AdapterManifest
- Workspace / staged execution
- Speculation proposal and commit barrier
- Transition Journal
- Worker/RemoteExecution protocol
- HTTP API v1
- error codes
- runtime events
- provider-visible fingerprint

v2 只能版本化扩展，不得破坏性替换上述合同。

---

## 8. Definition of Done

1. 用户可通过 UI 观察和操作 v1 核心状态。
2. v1 Kernel、Operation、Effect、Agent、Prompt、Capability、Workspace 和 Speculation 合同冻结。
3. OTel、Snapshot、SSE、诊断和控制面不成为 Canonical State 来源。
4. Memory、Knowledge、Plugin、A2A、ACP、Sandbox 和正式 Testing 不再是 v1 隐含依赖。
5. PLAN 08 可以通过 v1 Port、IR、Operation、Effect 和 Adapter 合同增量接入延期能力。
