# Lens Harness · PLAN 02 — 最小运行时状态系统

日期：2026-08-18

## 0. 目标

不新增 Generic Operation、Suspension、Detached、Agent Process 等状态系统。

只保留当前真正需要回答的几个问题：

- 一个 Run 是否还要继续执行？
- 当前 Step 是否还没结束？
- 一次模型请求是否已经派发/结束？
- 一个 Capability Call 是否等待用户、排队、执行或结束？

其它信息用字段、时间戳、结果或派生查询表达，不创建新状态。

---

## 1. 状态设计原则

### 1.1 State 与 Outcome 分离

不要用：

```text
COMPLETED
FAILED
CANCELLED
INTERRUPTED
```

同时表达“生命周期位置”和“结束原因”。

统一思路：

```text
state = 当前生命周期位置
outcome = 终态结果
```

终态统一叫 `TERMINAL`。

例如：

```text
state = TERMINAL
outcome = failed
error_code = ...
```

### 1.2 不为可派生信息建状态

例如：

- Agent 是否 idle：从 non-terminal Run 查询。
- Task 是否执行中：从 Agent/Run 查询。
- Call 是否已经 Yield：看 `yielded_at`。
- Step 当前在 model 还是 call 阶段：从 active ModelAttempt / Call 推导。
- Run 为什么 WAITING：从当前未完成 Call / user prompt 查询。

---

## 2. Agent / Task

### Agent

**不新增 persisted execution status。**

Agent 只保存：

- identity
- parent_agent_id
- model/profile/policy defaults
- Session

UI 可派生：

```text
idle / active / waiting
```

但不是 Canonical enum。

### Task

不增加运行状态。

只保留：

- identity
- archive/purge lifecycle
- Agent collection

---

## 3. Run 状态

建议：

```ts
type RunState =
  | 'READY'
  | 'RUNNING'
  | 'WAITING'
  | 'TERMINAL'

type RunOutcome =
  | 'success'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
  | null
```

### 语义

- READY：存在待消费目标，但尚未开始本次运行。
- RUNNING：正在推进 Step 或准备下一个 Step。
- WAITING：正在等待当前 Step 的用户输入/Call 完成等外部条件。
- TERMINAL：该 Run 不再继续。

允许：

```text
READY → RUNNING
READY → TERMINAL
RUNNING → WAITING
RUNNING → TERMINAL
WAITING → RUNNING
WAITING → TERMINAL
```

TERMINAL 不可离开。

---

## 4. Step 状态

Step 只需要：

```ts
type StepState =
  | 'RUNNING'
  | 'WAITING'
  | 'TERMINAL'

type StepOutcome =
  | 'success'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
  | null
```

不再用状态区分：

```text
MODEL_STREAMING
WAITING_CALLS
```

阶段可以派生：

- 有 active ModelAttempt → model
- 模型流结束且存在未终结 Call → calls
- 全部完成 → terminal

如果 UI 需要，可返回只读 `phase` 字段，但不持久化第二套状态。

---

## 5. ModelAttempt 状态

```ts
type ModelAttemptState =
  | 'PREPARED'
  | 'RUNNING'
  | 'TERMINAL'

type ModelAttemptOutcome =
  | 'success'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
  | null
```

语义：

```text
PREPARED → RUNNING → TERMINAL
PREPARED → TERMINAL
```

Provider retry / fallback 继续创建新的 ModelAttempt，不在同一 Attempt 内循环改状态。

---

## 6. Call 状态

Call 需要同时覆盖用户等待和执行，因此：

```ts
type CallState =
  | 'WAITING'
  | 'QUEUED'
  | 'RUNNING'
  | 'TERMINAL'

type CallWaitReason =
  | 'user_input'
  | 'policy_review'
  | null

type CallOutcome =
  | 'success'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
  | null
```

### 允许迁移

```text
WAITING → QUEUED
WAITING → TERMINAL
QUEUED → RUNNING
QUEUED → TERMINAL
RUNNING → TERMINAL
```

### `YIELDED` 不再是状态

改为：

```text
yielded_at: timestamp | null
```

因为 Yield 是结果交付事实，不是 Capability execution lifecycle。

### `outcome_unknown`

保留独立字段：

```text
outcome_unknown: boolean
```

它影响 Recovery / retry，但不扩展状态枚举。

---

## 7. PendingMessage

继续使用现有 PendingMessage FIFO。

不创建新的 Durable Mailbox 系统。

现阶段：

- user message
- agent message

继续通过 PendingMessage 进入下一 Run/Step。

未来如果真的出现 timer / external task / process signal，再扩展 inbox，而不是现在提前设计通用 mailbox。

---

## 8. Recovery

Recovery 只扫描现有持久对象：

- non-terminal Run
- non-terminal Step
- non-terminal ModelAttempt
- non-terminal Call

原则：

- SQLite committed state 是唯一恢复依据。
- 内存锁、queue、controller 不参与恢复真相。
- Call `outcome_unknown=true` 时禁止自动重试有副作用调用。
- Provider request 是否重试仍按 ModelAttempt retry/fallback contract。
- 启动后重新调度 `QUEUED` Call 和 `READY` Run 即可。

---

---

## 9. Programmatic Tool Calling 的 Call 状态

PTC 不增加新的状态枚举。

### 9.1 外层 Call

`programmatic_tool_run` 是一个普通 Call：

```text
QUEUED → RUNNING → TERMINAL
```

它自己的调用首先经过 `programmatic_tool_run` 对应 Policy。

允许执行该外层 Call **不代表**授权它内部调用任何其它 Capability。

### 9.2 嵌套 Call

PTC program 每发起一次 Tool 请求，都创建普通 Call，并增加一个必要的关系字段：

```ts
parent_call_id: string | null
```

其中：

```text
parent_call_id = programmatic_tool_run.call_id
```

Nested Call 继续使用普通：

- Schema validation
- Policy
- Effect
- ResourceClaim
- Scheduler
- Adapter
- Result

不建立 `ProgramCallState` 或 `PTCOperation` 表。

### 9.3 Policy 需要用户交互时

v1 不让 Provider-hosted program 长时间悬挂等待用户。

如果 PTC 内部 Capability 的 Policy 结果需要：

- 用户确认；
- 用户输入；
- 其它交互式 WAITING；

则该嵌套调用不进入长期 WAITING，而返回规范错误：

```text
POLICY_REQUIRES_DIRECT_CALL
```

给 PTC program。

program 可以停止并把该结果返回模型；模型之后通过普通 direct Tool Call 发起需要审批的调用。

因此：

- Policy 没有被绕过；
- 不新增 PTC suspension 状态；
- 不把 Provider-hosted runtime 绑到用户交互生命周期。

### 9.4 Yield

Nested PTC Call 的 Result：

- 保存到 Store；
- 返回 PTC runtime；
- 不单独设置 `yielded_at`；
- 不单独进入 Full Context。

只有外层 `programmatic_tool_run` Result 被 Yield。

### 9.5 Recovery

如果进程在 PTC 运行期间崩溃：

- 外层 `programmatic_tool_run` Call 终结为 interrupted；
- 正在 RUNNING 的 nested Call 按现有 Effect/recovery 规则处理；
- 无法确认副作用时设置 `outcome_unknown=true`；
- v1 不恢复 Provider-hosted program 的执行位置。


## 10. 不增加 Operation 表

当前只有 ModelAttempt 和 Call 两类主要外部执行。

它们已经有：

- identity
- state
- input
- result
- retry/recovery 语义

再加一张 Operation 表会重复：

```text
ModelAttempt.state
Call.state
Operation.state
```

因此当前阶段不引入 Generic Operation Runtime。

如果未来 MCP Task、A2A remote task、长期异步 job 真正出现，再根据实际共同点抽象。

---

## 11. 不增加 Journal / Outbox

当前 Lens 是：

- 单进程
- 单 SQLite
- 本地 scheduler

现有持久行本身就能承担 durable queue：

```text
Call(state=QUEUED)
Run(state=READY)
```

启动扫描即可恢复。

因此不增加：

- Transition Journal
- DispatchIntent table
- Transactional Outbox

如果未来真的出现跨进程/跨机器 delivery，再设计可靠投递机制。

---

## 12. Definition of Done

1. 只有 Run / Step / ModelAttempt / Call 保存执行生命周期。
2. Agent / Task 不新增执行状态。
3. State 与 Outcome 分离。
4. Call WAITING 使用 wait_reason，不增加多个等待状态。
5. YIELDED 变成字段而非状态。
6. 不存在 Operation/Suspension/Detached 状态机。
7. 不存在 Transition Journal / Outbox。
8. Recovery 只依赖现有 SQLite 对象。
9. PTC 复用 Call 状态机，只增加 `parent_call_id` 关系。
10. PTC nested Result 不独立 Yield 到 Context。
