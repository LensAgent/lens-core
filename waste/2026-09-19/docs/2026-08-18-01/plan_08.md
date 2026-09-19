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
- 用 Event Sourcing 推翻 relational state
- 重新做一套 Prompt IR
- 让 A2A/MCP 等协议侵入 Kernel

v1 已冻结 Agent Compiler 和 Advanced Context Compiler 的输入、输出、版本和 digest 合同。v2 的 Memory、Knowledge、Plugin、A2A、ACP、Sandbox 和 Testing 必须通过新增的 versioned Port、Adapter、Backend 或 Quality contract 接入，不能改变 Kernel 事实来源。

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

## 4. Agent Compiler 后续优化

Agent Compiler 已提前至 v1 PLAN 03。v2 只增加不改变 v1 输出合同的优化：

- plan optimization
- cost-aware dependency inference
- advanced parallelization
- profile/eval-guided dead node elimination
- richer verification insertion
- resource-aware planning
- static safety analysis

不替换 v1 Semantic IR、Execution IR 或 compiler digest 合同。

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

## 6. Advanced Context Compiler 后续策略

Advanced Context Compiler 已提前至 v1 PLAN 01。v2 在 v1 Prompt IR 合同上增加：

- model-specific tokenizer adapters
- semantic salience
- learned compaction policy
- hierarchical summaries
- cross-session context
- artifact-aware retrieval
- code-aware slicing
- multimodal context

仍生成 v1 Prompt IR，不创建第二套 Context 或 Prompt 事实模型。

---

## 7. Memory / Knowledge

v2 首次建立独立、用户可控、有来源的 Memory 与 Knowledge canonical objects。它们不得变成隐藏 Conversation Cache，也不得通过隐式 Store 注入 Prompt。

Memory 至少保存：

- memoryId
- scope / kind
- body
- sourceRefs
- confidence
- createdAt / updatedAt / expiresAt
- revision
- digest

Memory write 必须通过 Capability / Operation、Policy、来源校验、dedupe/conflict handling 和 revision。用户必须可以 list、inspect、edit、delete、disable、expire 和 clear scope。删除后不能通过隐藏 embedding cache 继续注入。

Memory retrieval 是派生过程：

```text
Canonical Memory
      ↓
Query / Retrieval Strategy
      ↓
Memory Projection
      ↓
v1 Prompt IR extension
```

每次注入保存 memory IDs、revisions、digests、retrieval strategy、relevance score 和 projection digest。FTS、embedding、metadata filter、recency、hybrid rank 和 remote index 都是派生数据，必须支持 tombstone/rebuild。

Knowledge 与 Memory 分离。Knowledge 可来自 workspace files、docs、external resources、MCP resources、user library 和 indexed artifacts；所有注入必须带 source citation。Memory/Knowledge 的用户控制面、迁移和质量验证都属于本 v2。

后续继续增加：

- multi-device memory sync
- encrypted memory
- team/project memory
- remote vector index
- CRDT/conflict merge
- provenance federation

---

## 8. Plugin、A2A、ACP 与 Protocol Expansion

### 8.1 A2A Adapter

v2 建立 A2A Adapter：

- AgentCard discovery
- auth metadata
- Message
- Task
- Artifact
- streaming
- polling
- push notification
- cancel
- extensions

映射保持：

```text
A2A Agent → Remote Agent Descriptor
A2A Task  → Detached Operation
A2A Artifact → Artifact reference
```

远程 A2A Agent 不成为内部 Subagent 实现。

### 8.2 ACP Adapter

v2 建立 Agent Client Protocol Adapter，用于 IDE/editor client：

- session
- user prompt
- permission request
- filesystem/editor context
- terminal capability
- cancellation
- progress
- tool call visualization

ACP 是 Client/Transport Adapter，不成为 Kernel primitive。

### 8.3 Protocol Expansion

继续增加：

- MCP future revisions
- AG-UI extensions
- additional IDE protocols
- enterprise connectors

只新增 Adapter，不让协议侵入 Kernel。

---

## 9. Plugin Runtime / Ecosystem

v2 建立完整 Plugin Runtime：

```text
Plugin Package
  ├─ manifest
  ├─ skills
  ├─ mcp config
  ├─ capability adapters
  ├─ optional LSP
  ├─ assets
  └─ Lens extension metadata
```

Plugin lifecycle 至少支持 install、inspect、enable、disable、upgrade、downgrade、uninstall、compatibility check、permission preview 和 migration preview。Plugin 不得直接注册 HTTP Route、直接写 Store、直接 migration 任意表、绕过 Operation 或注入无版本 Context Hook。

继续增加：

- registry
- signed package
- permissions marketplace
- dependency resolution
- isolation levels
- plugin conformance suite
- reproducible package
- trust/provenance reputation

Plugin 的 Skill、MCP、Capability、LSP 和 Context extension 必须分别经过对应的 v1/v2 Port、Manifest、Policy 和 Operation 边界。

---

## 10. Sandbox / Security Runtime

Sandbox 是 v2 能力。v1 的 EffectContract 可以声明 `requiredGrants`，但 v1 不提供强隔离实现，也不把普通 OS Worker 描述为 Sandbox。

### 10.1 Sandbox Grant

EffectContract lower 成：

```ts
interface SandboxGrant {
  filesystem: ...
  network: ...
  process: ...
  environment: ...
  clock: ...
  random: ...
  device: ...
}
```

默认无 ambient authority。Grant 必须与 Operation、Effect、Policy、用户审批和 adapter manifest 绑定。

### 10.2 Native / WASI Backend

平台 backend 可评估：

- Windows Job Object、restricted token、AppContainer、process tree kill
- Linux namespaces、cgroups v2、seccomp、mount/user/network namespace
- macOS seatbelt/profile 或受控 helper
- WASI component runtime、preopened dirs、显式 network/env grants

平台能力不足必须明确降级，不得声称 full sandbox。WASI 适用于 plugin、skill script、converter、analyzer 和 deterministic utility。

### 10.3 Network / Secret Policy

EffectContract 声明 hostname、port、protocol、read/write semantics 和 credential class；Secret Broker 只向 Adapter 提供 reference，在 dispatch 最后一刻解析。Secret value 不得进入 Kernel、Prompt IR、日志、digest 或 Snapshot。

### 10.4 Sandbox-dependent Remote Execution

Remote sandbox worker 必须支持 frozen operation、progress、cancel、recover、artifact fetch 和 effect receipt，并验证 runtime contract digest。隔离能力、平台限制和安全降级必须进入 AdapterManifest。

### 10.5 Security Audit Trail

记录 grant、effect、policy decision、user approval、sandbox backend、external endpoint、secret reference class、outcome、unknown outcome 和 commit/discard。安全记录不能替代 Canonical State，也不得把 secret value 写入审计数据。

### 10.6 Stronger Backends

继续增加：

- microVM
- Firecracker
- Hyper-V
- container
- gVisor
- Kata
- cloud sandbox
- confidential compute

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

## 16. Testing / Quality / Release

Testing 和正式质量门禁整体属于 v2，不作为 v1 已完成能力或隐含发布承诺。

### 16.1 Eval / Replay / Simulation

建立可版本化的离线 Eval：

- tool selection
- context retention
- compaction faithfulness
- verification completeness
- loop avoidance
- subagent decomposition
- cache stability
- speculation prediction accuracy
- effect admission
- Memory/Knowledge retrieval
- Plugin/Protocol compatibility
- Sandbox grant enforcement

基于 Canonical snapshots + Transition Journal 提供 diagnostic replay：

- 不重放真实副作用
- Adapter 使用 recorded/fake receipt
- 验证 deterministic transition
- 对比新旧 compiler/profile
- 验证 Memory index、Plugin manifest、Sandbox backend 和 migration 行为

### 16.2 Test Layers / Priority

恢复 Unit、Contract、Property、Integration、Process、Recovery、Compatibility、Security、Performance 和 Eval 层。

重点覆盖 Kernel transition/CAS/outbox、Prompt IR、Operation suspension/resume、Effect conflict、Agent mailbox/join、Artifact/Verification、Memory retrieval/delete、Plugin lifecycle、MCP/LSP/A2A/ACP、Sandbox grant/network/process/secret isolation 和 Speculation commit/discard。

### 16.3 Platform / Security Compatibility

Node 24 目标平台：

- Linux x64
- Windows x64
- macOS x64
- macOS arm64

Bun 若继续声明支持，必须纳入 runtime compatibility。Sandbox backend 必须按平台单独验证，不得以基础 Node build 代替安全验证。

### 16.4 Migration Policy

v2 每次 RC 前冻结：

- additive first
- explicit schema version
- backup
- migration transaction
- recovery after migration crash
- downgrade policy
- Memory/Knowledge index rebuild
- Plugin data migration isolation
- Sandbox grant/backend compatibility

### 16.5 Release Gate

v2 RC 必须提供：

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

## 17. v2 Definition of Done

v2 成功的标准不是“代码变化很大”，而是：

1. v1 数据和 Agent/Operation/Artifact identity 可以无损升级。
2. Memory、Knowledge、Plugin、A2A、ACP、Sandbox 和 Testing 各自有版本化合同与迁移路径。
3. v1 Prompt IR、Effect、Execution IR、Agent Compiler 和 Advanced Context Compiler 可以版本化扩展。
4. 分布式、性能、新协议和安全能力主要通过新 Adapter/Strategy/Backend 实现。
5. 完整质量、恢复、安全和发布证据与实际能力声明一致。
6. 没有第二套 Harness Kernel。
