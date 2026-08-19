# Lens Harness v1 · PLAN 02 — Durable Operation Runtime 与统一外部执行语义

日期：2026-08-18
阶段：02 / 08
目标版本：v1

## 0. 目标

把 Lens 从“ModelAttempt + Call 两类特殊执行对象”提升为具有统一 durable operation semantics 的 Harness，同时保留现有实体作为业务层投影。

核心原则：

> **Kernel 调度 Operation，而不是直接调 Tool、Provider 或 Worker。**

现有 ModelAttempt、Call、Compaction、MCP invocation 和 LSP request 都可以映射为 Operation，但 v1 不要求删除原表。A2A、Memory 等 v2 Operation kind 必须复用本合同，不在 v1 实现。

---

## 1. Operation Canonical Model

增加统一 Operation：

```ts
type OperationKind =
  | 'model'
  | 'capability'
  | 'compaction'
  | 'subagent'
  | 'mcp'
  | 'lsp'
  | 'verification'
  | 'system'

type OperationState =
  | 'PREPARED'
  | 'QUEUED'
  | 'RUNNING'
  | 'SUSPENDED'
  | 'DETACHED'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'
  | 'INTERRUPTED'
  | 'OUTCOME_UNKNOWN'
```

Operation 至少保存：

- operation_id
- kind
- owner Agent/Run/Step
- adapter_id / adapter_version
- input digest
- effect contract digest
- resource claims
- timeout/deadline
- idempotency identity
- state
- attempt identity
- external handle
- continuation identity
- result reference
- recovery policy
- revision

---

## 2. 兼容现有实体

不大规模删除：

- ModelAttempt 继续承载模型请求诊断、profile、usage、Prompt IR、Provider metadata。
- Call 继续承载 capability/tool 的用户可见执行语义。
- Compaction 继续有自己的 Context 语义。

新增 Operation 作为统一执行账本：

```text
ModelAttempt ──1:1/1:N── Operation(model)
Call         ──1:1────── Operation(capability)
Compaction   ──1:1────── Operation(compaction)
```

业务对象不直接持有外部执行权，Operation 才是 scheduler / recovery 的执行单元。

---

## 3. Operation Adapter Contract

统一：

```ts
interface OperationAdapter {
  start(input: FrozenOperationInput, signal: AbortSignal): Promise<OperationAdapterEventSource>
  resume?(input: ResumeOperationInput, signal: AbortSignal): Promise<OperationAdapterEventSource>
  cancel?(input: CancelOperationInput): Promise<CancelReceipt>
  recover?(input: RecoverOperationInput): Promise<RecoveryReceipt>
}
```

Adapter 不得：

- 修改 Run/Step/Call/Agent
- 直接写 SQLite
- 绕过 Policy
- 自己重试未知副作用
- 修改已冻结输入

---

## 4. Suspension / Resume

统一用户输入、权限请求、远程等待等暂停模型：

```ts
type SuspensionKind =
  | 'user_input'
  | 'permission'
  | 'external_wait'
  | 'child_agent'
  | 'timer'
  | 'resource_wait'

interface Suspension {
  readonly suspensionId: string
  readonly operationId: string
  readonly kind: SuspensionKind
  readonly request: unknown
  readonly resumeContractDigest: string
  readonly createdAt: string
}
```

恢复必须通过新的 Kernel Command，不能由 Adapter 私自继续。

---

## 5. Detached Operation

用于：

- MCP Tasks
- 长时间构建
- 外部审批
- 远程 job

Operation 可进入 `DETACHED`，持久化：

- remote protocol
- remote operation id
- polling/resume contract
- next check policy
- webhook capability
- cancellation support
- lease / expiry

---

## 6. Idempotency 与副作用账本

每个 Operation 必须声明：

```text
idempotency = none | request_key | adapter_key | naturally_idempotent
```

Kernel 生成稳定 `operation_request_digest`。

禁止：

- OUTCOME_UNKNOWN 后自动重试 non-idempotent operation
- 仅凭超时认为执行失败
- 重新启动无法确认是否完成的外部写操作

---

## 7. Scheduler 接管

当前 DirectCallRuntime 的 admission 迁移为统一 Operation Scheduler：

- global max
- per-adapter max
- per-agent max
- per-step max
- resource claim conflict
- effect policy
- deadlines
- fairness
- priority
- cancellation
- shutdown drain

现有 `call_ordinal` 继续属于 Call / ModelAttempt 语义，不由 Operation Scheduler 推断。

---

## 8. Recovery

启动时：

1. 读取非终态 Operation。
2. 按 adapter manifest recovery contract 分类。
3. 对可 recover 的 Operation 调 `recover()`。
4. 无法确认状态时进入 OUTCOME_UNKNOWN。
5. 只从 SQLite committed state 生成后续 transition。
6. 不根据内存 queue 或旧 SSE event 恢复。

Shutdown：

- 先停止 admission
- 发取消
- 等 grace period
- 记录仍未确认的 Operation
- commit shutdown recovery state
- 再关闭 Store

---

## 9. Operation Event

Adapter event 必须先归一化：

```ts
type OperationEvent =
  | Started
  | Progress
  | OutputDelta
  | SuspensionRequested
  | Detached
  | Completed
  | Failed
  | OutcomeUnknown
```

Event 本身不是 Canonical State。Kernel 处理后产生 transition。

---

## 10. Transactional Outbox 接管 Dispatch

PLAN 01 的 DispatchIntent 在此阶段正式由 Operation Dispatcher 消费。

保证：

- state transition 与 dispatch intent 同事务
- dispatcher 可重复扫描
- dispatch claim 有 CAS / lease
- crash 不丢 dispatch
- crash 不重复提交业务结果

---

## 11. Definition of Done

1. Model、Call、Compaction 至少都可以映射到 Operation。
2. Scheduler 以 Operation 为统一执行单元。
3. 用户等待和权限等待使用 Suspension，而不是各模块特殊状态。
4. Detached remote task 有统一表示。
5. Recovery 基于 Operation contract。
6. OUTCOME_UNKNOWN 禁止隐式重试未知副作用。
7. Adapter 只返回事件/receipt，不直接修改 Canonical State。
8. Transactional Outbox 实际驱动外部 dispatch。
9. 后续 MCP/LSP 以及 v2 的 A2A、Memory 等 Adapter 不需要再建立独立执行状态机。
