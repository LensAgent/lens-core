# Lens Harness · PLAN 08 — Post-v1 / v2 增量演进

日期：2026-08-18
阶段：08 / 08
目标版本：post-v1 / v2

## 0. v2 核心原则

v2 **不是架构重写版本**。

禁止：

- 新建第二套 Agent Runtime
- 替换 Canonical State
- 把 Operation 删除重做
- 重新定义 Effect
- 用新 Plugin Runtime 替换 v1 Plugin
- 用 Event Sourcing 推翻 relational state
- 重新做一套 Prompt IR
- 重新做 Memory
- 让 A2A/MCP 等协议侵入 Kernel

所有变化必须通过 v1 已冻结的 versioned contracts 演进。

---

## 1. Distributed Runtime

扩展：

- multi-device worker
- remote sandbox
- GPU worker
- edge worker
- trusted execution node
- operation placement
- data locality
- capability affinity

仍通过 `RemoteExecutionPort`。

---

## 2. Distributed Agent Process

可增加：

- remote Agent executor
- process migration
- distributed mailbox
- lease fencing
- agent placement

Agent identity / mailbox semantics 不改变。

---

## 3. Advanced Scheduling

增加：

- cost-aware scheduling
- latency-aware routing
- provider health routing
- speculative budget optimization
- resource reservation
- deadline scheduling
- heterogeneous workers

不改变 Operation contract。

---

## 4. Agent Compiler

在 v1 Semantic IR + Execution IR 基础上增加：

- plan optimization
- dependency inference
- parallelization
- dead node elimination
- verification insertion
- resource-aware planning
- static safety analysis

不替换 IR。

---

## 5. Adaptive Harness Profile

允许基于 eval/telemetry 推荐：

- profile version
- segment order
- context policy
- cache policy
- effort policy

运行中的 Attempt 不动态改变。

---

## 6. Advanced Context Compiler

增加：

- model-specific tokenizer adapters
- semantic salience
- learned compaction policy
- hierarchical summaries
- cross-session context
- artifact-aware retrieval
- code-aware slicing
- multimodal context

仍生成 v1 Prompt IR。

---

## 7. Memory Federation

增加：

- multi-device memory sync
- encrypted memory
- team/project memory
- remote vector index
- CRDT/conflict merge
- provenance federation

Memory object identity 不改变。

---

## 8. Protocol Expansion

增加新版本：

- MCP future revisions
- A2A future revisions
- ACP future revisions
- AG-UI
- additional IDE protocols
- enterprise connectors

只新增 Adapter。

---

## 9. Plugin Ecosystem

扩展：

- registry
- signed package
- permissions marketplace
- dependency resolution
- isolation levels
- plugin conformance suite
- reproducible package
- trust reputation

v1 Plugin manifest 保持兼容。

---

## 10. Stronger Sandbox

新增 backend：

- microVM
- Firecracker
- Hyper-V
- container
- gVisor
- Kata
- cloud sandbox
- confidential compute

仍消费 v1 Sandbox Grant。

---

## 11. Advanced Speculation

增加：

- model-based predictor
- tool-sequence predictor
- branch speculation
- speculative subagents
- fallback prefetch
- speculative retrieval
- cost/latency optimizer
- adaptive confidence threshold

仍遵守 v1 Effect speculation contract 和 commit barrier。

---

## 12. Multi-model Agent Runtime

支持：

- planner model
- executor model
- verifier model
- critic model
- local small model
- long-context model
- multimodal model

通过 Runtime Role / Model Profile / Operation 编排，不改变 Agent entity。

---

## 13. Learning from Execution

可离线学习：

- TEL calibration
- routing
- cache strategy
- context retention
- tool prediction
- speculation
- memory retrieval
- agent decomposition

生产 runtime 只加载版本化策略，不在线秘密改写 Kernel 行为。

---

## 14. Enterprise / Multi-user Variant

如果未来需要：

- tenancy
- RBAC
- org policy
- audit retention
- shared workspace
- SSO

应作为外层部署/Access/Policy 扩展。

不要污染单用户 Lens Kernel 的核心 identity。

---

## 15. Performance

重点：

- incremental Prompt IR
- digest cache
- zero-copy artifact
- batched store reads
- prepared statement cache
- async IO
- tokenizer SIMD
- worker pool
- remote cache
- prompt cache hints
- streaming persistence optimization

---

## 16. v2 Definition of Done

v2 成功的标准不是“代码变化很大”，而是：

1. v1 数据可以无损升级。
2. v1 Plugin/Adapter 可以继续运行或明确通过兼容层运行。
3. v1 Agent/Operation/Memory identity 保留。
4. v1 Prompt IR/Effect/Execution IR 可以版本化扩展。
5. 分布式、性能和新协议能力主要通过新 Adapter/Strategy/Backend 实现。
6. 没有第二套 Harness Kernel。
