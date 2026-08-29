# Lens Harness v1 · PLAN 03 — Effect Contract V2、资源模型、Agent Process、Execution IR 与 Agent Compiler

日期：2026-08-18
阶段：03 / 08
目标版本：v1

## 0. 目标

在已有 EffectScope、ResourceClaim、Agent IR、Subagent 基础上，建立 v1 最终执行内核，使后续 v2 不需要重新定义并发、安全和多 Agent 语义。

---

## 1. Effect Contract V2

当前：

```text
read_only
workspace_write
external
full
```

保留为用户可理解的 policy risk class，但不再承担全部副作用语义。

新增：

```ts
interface EffectContract {
  readonly version: 2
  readonly policyScope: 'read_only' | 'workspace_write' | 'external' | 'full'
  readonly resources: readonly ResourceClaim[]
  readonly idempotency: IdempotencyContract
  readonly reversibility: 'reversible' | 'compensatable' | 'irreversible' | 'unknown'
  readonly determinism: 'deterministic' | 'environment_dependent' | 'nondeterministic'
  readonly externalVisibility: 'none' | 'local' | 'remote'
  readonly commitMode: 'immediate' | 'stageable' | 'transactional' | 'external'
  readonly requiredGrants: readonly GrantRequirement[]
  readonly recovery: RecoveryContract
  readonly speculation: SpeculationContract
}
```

`requiredGrants` 在 v1 只作为 EffectContract 的声明性字段；Sandbox Grant、Native/WASI backend、Network Policy 和 Secret Broker 属于 v2。v1 不得把该字段解释成已经提供强隔离能力。

---

## 2. Resource Model

ResourceClaim 升级为标准 key grammar：

```text
workspace:file:/src/a.ts
workspace:dir:/src
workspace:git:index
workspace:git:refs
process:global
network:host:api.github.com:443
agent:<id>
memory:<scope>
external:<adapter>:<resource>
```

支持：

- read
- write
- exclusive
- hierarchical conflict
- wildcard / scope claims
- normalized path
- platform-independent path identity

所有路径在进入 scheduler 前完成 canonicalization。

---

## 3. Effect Analyzer

CapabilityDefinition 从简单 analyzer id 升级为版本化 Effect Analyzer：

```ts
interface EffectAnalyzer {
  readonly id: string
  readonly version: string
  analyze(input): EffectContract
}
```

未知 analyzer fail-closed。

Manifest 声明 analyzer contract version。

历史 Call 保存 EffectContract digest。

---

## 4. Stage / Commit / Rollback

为 stageable operation 建立：

```text
prepare
stage
verify
commit
rollback/discard
```

典型：

- 文件修改写到临时路径
- patch stage
- artifact stage
- speculative workspace
- staged git worktree

v1 不要求所有 Capability stageable，但 contract 必须完整。

---

## 5. Agent Process Model

固定：

> **Agent = durable logical process。**

Agent 拥有：

- stable agent_id
- mailbox
- one active logical executor
- process state
- parent/supervisor
- child set
- execution budget
- wake reason
- current Run
- suspended operations
- durable checkpoints

不另建与 Agent 重复的 Process business entity；Process semantics 直接附着 Agent。

---

## 6. Durable Mailbox

所有输入统一进入 mailbox：

- user message
- parent agent message
- child agent result
- operation completion
- timer
- recovery signal
- system command

Mailbox item 有：

- sequence
- source
- source digest
- priority
- dedupe identity
- consumed state

PendingMessage 可迁移/演进为 mailbox 的 message subtype，保持兼容。

---

## 7. Wake / Sleep / Wait

AgentRuntime 不再主要依靠 `kick()` + 内存 Set 判断运行权。

Kernel 定义：

```text
READY
RUNNING
WAITING_MAILBOX
WAITING_OPERATION
WAITING_CHILD
WAITING_USER
SUSPENDED
TERMINAL
```

这些可作为派生 process state，不必复制现有 Run status。

Scheduler 通过 durable wake intent 唤醒 Agent。

---

## 8. Supervision

Parent/Child 增加显式 supervision policy：

- independent
- join_on_complete
- cancel_with_parent
- fail_parent_on_child_failure
- collect_all
- first_success
- quorum

Parent 的 policy 必须在创建 Child 时冻结。

禁止通过“Parent 完成后隐式清理全部 Child”这种未声明行为。

---

## 9. Join / Barrier

当前 Subagent Barrier 由 diagnostics 升级为正式执行语义。

新增：

```ts
interface JoinContract {
  kind: 'all' | 'any' | 'quorum' | 'explicit'
  childAgentIds: readonly string[]
  timeoutMs?: number
}
```

Join 是 Execution IR node，不是模型隐藏状态。

---

## 10. Execution IR

新增独立于 Semantic Agent IR 的 Execution IR：

```ts
type ExecutionNode =
  | OperationNode
  | ConditionNode
  | JoinNode
  | BarrierNode
  | VerificationNode
  | CommitNode
  | CheckpointNode
  | SpawnNode
```

每个 node 包含：

- source semantic IDs
- dependencies
- effect contract
- operation reference
- commit policy
- retry/recovery policy
- optional speculation policy

Execution IR 是 Kernel 派生计划，不替代 Canonical State。

---

## 11. Execution IR 来源

v1 支持三种来源：

1. 模型显式产生的 structured planning output。
2. Kernel 对 Tool/Agent actions 的 deterministic lowering。
3. 用户/配置声明的 workflow constraints。

任何 Execution IR node 必须有来源映射。

模型不得直接获得 scheduler 权限；Kernel 验证 IR 后才能 admission。

---

## 11.5 Agent Compiler（v1）

Agent Compiler 消费 Semantic Agent IR，并生成带来源映射的 Execution IR。它是 Kernel 内的确定性编译阶段，不是第二套 Agent Runtime，也不直接执行 Operation。

v1 支持：

- dependency inference
- parallelization
- dead node elimination
- verification insertion
- resource-aware planning
- static safety analysis

编译结果必须保存 compiler version、输入 IR digest、输出 digest 和 diagnostics。编译器不得创建新的 Canonical State、绕过 Policy、授予 scheduler 权限或隐式增加用户要求。

plan_08 中原有的 Agent Compiler 内容已提前到本节；plan_08 只保留后续优化策略。

---

## 12. Budget 与 Quota

Agent Process 支持：

- max model attempts
- max external calls
- max wall time
- max token budget
- max child agents
- max concurrent operations
- max workspace writes

达到限制后进入明确状态，不无限 loop。

---

## 13. Progress / Loop Guard

Executive Runtime 的 Progress Guard 从纯 diagnostics 升级为可配置 guard：

- zero evidence gain threshold
- repeated operation digest
- repeated model request fingerprint
- repeated failure class
- repeated child spawn pattern

默认只诊断；用户/role 可选择启用阻断策略。

---

## 14. Definition of Done

1. EffectScope 与 EffectContract V2 分工明确。
2. 所有执行 Capability 都能生成 EffectContract。
3. Resource Claim 有稳定 grammar 和冲突规则。
4. Agent 是 durable process，mailbox 可恢复。
5. Scheduler 唤醒不依赖内存 `kick()` 作为唯一事实。
6. Subagent supervision / join 是正式合同。
7. Execution IR 独立于 Semantic Agent IR。
8. 模型不能绕过 Kernel 直接执行 Execution IR。
9. Operation、Effect、Agent Process 和 Agent Compiler 已足以承载 v1 Speculation；v2 Sandbox 只能作为外围 Grant/Backend 接入。
