# Lens Harness · PLAN 08 — 下一开发阶段（内部“v2”）

日期：2026-08-18

## 0. 定位

这里的“v2”不是产品 release 2.0。

它只是当前开发阶段完成后的**下一轮迭代**，可以理解为内部 `v1.0.1`、`v1-next`，甚至未来会继续出现 plan_09、plan_10、plan_114514。

因此：

- 功能延后到这里不代表未来必须保持兼容。
- 当前阶段也不需要为了这些功能提前设计大量字段、状态和 Port。
- 真正实现时以当时需求重新评估，但不应无理由推翻 Canonical State / Context / Capability 等已验证核心。

---

## 1. Testing / Quality

产品进入更稳定阶段后再建立：

- Unit
- Contract
- Property
- Integration
- Process
- Recovery
- Compatibility
- Security
- Performance

以及：

- Eval Harness
- replay/simulation
- migration rehearsal
- release evidence

当前阶段不提前规定完整测试矩阵。

---

## 2. MCP

所有 MCP 后续支持都移至本阶段重新评估：

- Tasks
- stdio
- prompts
- resources
- OAuth
- initialize/session
- additional transport
- future spec revision
- cache/session behavior

现有 MCP 实现是否继续扩展，以届时产品需求决定。

---

## 3. Speculation

Speculation 整体延后。

届时再评估：

- speculative model calls
- speculative tool calls
- speculative subagents
- prediction
- admission
- staged execution
- commit/discard
- cost control

在没有真实 latency 数据前不提前冻结 SpeculationContract。

---

---

## 3.5 Programmatic Tool Calling 后续能力

PTC 基础能力已经进入当前阶段，下一阶段只评估高级能力：

- 非原生 Provider 的本地/兼容 PTC runtime；
- program 内动态 tool search；
- interactive Policy suspension/resume；
- PTC crash resume；
- 更强的 program limits；
- program-level tracing/eval；
- provider portability；
- citations/native Artifact 的更完整透传；
- 与未来 Sandbox/WASI 的本地 PTC runtime 集成。

这些能力不能绕过现有 per-call Policy。


## 4. Agent Compiler / Execution IR

整体延后。

只有出现明确需求，例如：

- Tool/Agent dependency planning
- 并行 plan
- repeated workflow
- structured long-running plan
- static effect validation

再设计：

```text
Semantic Agent IR
→ Execution IR
→ Agent Compiler / optimizer
```

不要预先承诺：

- DCE
- dependency inference
- auto parallelization
- verification insertion

具体 passes 根据真实 workload 决定。

---

## 5. Verification

整体延后：

- Verification Contract
- Completion Gate
- Verification Operation
- test/lint/build evidence
- human approval evidence
- child review

届时仍需遵守一个原则：

> 只有用户或明确配置声明的 Verification 条件可以阻止完成，不能让模型隐式增加用户要求。

---

## 6. AG-UI / A2A / ACP

全部在有明确互操作需求后实现。

### AG-UI

作为现有 Snapshot/RuntimeEvent 的 Adapter，不进入 Canonical State。

### A2A

如果需要 remote agent interoperability，再设计 Adapter。

远程 Agent 不应自动等同内部 Subagent。

### ACP

如果需要 IDE/editor 第三方协议接入，再作为 Client Adapter 实现。

---

## 7. Memory / Knowledge

有跨 Session 记忆需求后再设计独立 Memory。

原则：

- 用户可见
- 可编辑/删除
- 有来源
- 不作为隐藏 Context cache
- retrieval 是派生过程

不要现在预埋 Memory 字段进 Agent/Context。

---

## 8. Plugin Runtime

等 Capability/Skills/LSP 当前实现稳定并出现外部扩展需求后，再设计：

- install
- enable/disable
- upgrade
- manifest
- trust
- package lifecycle
- plugin-owned adapters

Plugin 不能绕过 Capability / Policy / Store。

但具体 package/trust/sandbox 字段届时再定。

---

## 9. Sandbox / WASI

等确实需要执行不可信第三方代码时再设计。

可能包括：

- Windows restricted process
- Linux namespace/seccomp/cgroup
- macOS sandbox helper
- WASI
- network grants
- secret broker

当前普通 Worker 不升级为 Sandbox。

---

## 10. Remote / Distributed Execution

当前计划中**不保留 Remote Execution 功能**。

如果未来真的出现：

- 多设备 worker
- 云端 worker
- GPU worker
- distributed agent

届时作为一个新的产品需求重新设计，而不是认为当前架构已经承诺支持。

---

## 11. Advanced Context / Memory Retrieval

有真实数据后再评估：

- embedding retrieval
- learned relevance
- semantic salience
- model-specific tokenizer
- cross-session context
- code-aware slicing
- multimodal context
- adaptive compaction

继续输出到现有 Prompt IR 即可。

---

## 12. Observability / OTel

如果需要接入外部可观测系统，再增加：

- OpenTelemetry
- GenAI attributes
- metrics
- trace backend

当前 Structured Log / RuntimeEvent 足够。

---

## 13. Future State Rule

下一阶段仍遵守：

> **不要因为新功能就先增加状态。**

新增 state 的判断标准：

1. 它是否代表持久、不可从现有事实可靠推导的生命周期？
2. Crash Recovery 是否必须知道它？
3. 是否存在至少两个真实行为会根据该 state 产生不同 transition？

三个问题不能同时给出明确答案时，优先用：

- 普通字段
- timestamp
- outcome
- derived view
- query

而不是新增状态枚举或状态机。

---

## 14. 过度设计检查表

任何新系统实现前问：

- 有没有现有对象可以表达？
- 能否用一个字段代替一张表？
- 能否用 timestamp/outcome 代替一个 state？
- 能否用函数/Adapter 代替 Runtime？
- 有没有真实 consumer？
- 有没有真实 crash/recovery 要求？
- 是否只是为了“以后可能需要”？
- 删除它后当前产品会少什么能力？

如果最后一个问题答案是“当前不会少任何能力”，默认不实现。
