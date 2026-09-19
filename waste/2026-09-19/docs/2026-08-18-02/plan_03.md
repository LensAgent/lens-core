# Lens Harness · PLAN 03 — Effect、Resource 与 Agent/Subagent 最小执行语义

日期：2026-08-18

## 0. 目标

保留真正影响安全、并发和恢复的规则；移除为未来 Speculation、Sandbox、Agent Compiler 预埋的复杂字段和状态。

---

## 1. Effect Contract 保持最小

当前 `EffectScope` 继续保留：

```text
read_only
workspace_write
external
full
```

增加的 Effect 分析只需要回答当前 Runtime 真正使用的问题：

```ts
interface EffectAnalysis {
  readonly scope: EffectScope
  readonly claims: readonly ResourceClaim[]
  readonly idempotency:
    | 'unknown'
    | 'idempotent'
    | 'request_key'
  readonly recovery:
    | 'safe_retry'
    | 'do_not_retry_if_unknown'
}
```

当前阶段不加入：

- reversibility
- determinism
- externalVisibility
- commitMode
- requiredGrants
- speculation contract

这些字段当前没有消费者。

---

## 2. ResourceClaim

继续使用：

```ts
interface ResourceClaim {
  readonly key: string
  readonly access: 'read' | 'write' | 'exclusive'
}
```

只规范当前真实使用的资源：

```text
workspace:file:<normalized-path>
workspace:dir:<normalized-path>
workspace:filesystem
workspace:git:index
workspace:git:refs
agent:<id>
process:global
external:<adapter>:<resource>
```

不要现在设计完整的通用资源 URI / wildcard language。

### 路径

- 在进入 concurrency analyzer 前 normalize。
- Windows/Linux/macOS 的 path identity 要确定性。
- workspace 外路径默认 fail-closed 或使用 broader claim。

---

## 3. Effect Analyzer

Capability 可以继续通过 analyzer ID 选择实现。

需要：

- analyzer 有稳定 ID
- 未知 analyzer fail-closed
- Call 保存最终 effect scope / resource claims
- 历史 Call 不依赖当前 analyzer 重新计算

不需要为 analyzer 再建立独立 Plugin/Runtime 系统。

---

## 4. 并发

Scheduler 继续只根据：

- instance limit
- per-adapter limit
- per-step limit
- ResourceClaim conflict

判断 admission。

不加入：

- speculative reservation
- distributed lease
- resource marketplace
- deadline scheduler
- fairness policy framework

有实际 starvation 问题后再设计。

---

## 5. Agent / Subagent

保留当前简单模型：

```text
Task
 ├─ Root Agent
 └─ Root Agent
       ├─ Subagent
       └─ Subagent
```

关系只由：

```text
parent_agent_id
```

表达。

不新增 Agent Process entity 或 persisted process status。

---

## 6. Subagent 输入与结果

继续使用：

- `subagent_create`
- `subagent_message`
- `subagent_broadcast`
- PendingMessage
- Result / Artifact

Parent/Child 之间不建立新的 message bus。

---

## 7. Subagent 生命周期

当前阶段保持简单：

- Child 是独立 Agent。
- Parent 完成不自动删除 Child。
- Parent 取消不隐式取消 Child，除非以后明确增加功能。
- Parent 可以查询 Child 状态。
- Subagent Barrier 继续作为 diagnostics/辅助信息，不升级成复杂 Join/Supervision 状态机。

当前阶段不设计：

- supervision policy matrix
- quorum
- first_success
- collect_all
- durable join node
- process lease
- wake/sleep state machine

---

---

## 8. Programmatic Tool Calling 与 Policy

PTC 不拥有独立权限模型。

三层调用全部进入现有 Policy：

```text
capability_search
      ↓ Policy

programmatic_tool_run
      ↓ Policy

PTC program → nested Capability
      ↓ Policy
```

硬规则：

1. `programmatic_tool_run` 的 Policy 只决定是否允许使用程序化编排能力。
2. 外层 Call 的批准不能继承为 nested Capability 的批准。
3. 每一个 nested Call 使用目标 Capability 自己的 Policy。
4. 每一个 nested Call 重新执行 Effect / ResourceClaim 分析。
5. PTC runtime 不得到直接 Adapter handle、Store handle、filesystem handle 或 credential。
6. PTC 只能通过 Lens 提供的 Tool Call bridge 请求 Capability。
7. `programmatic_tool_run` 禁止递归调用自身。
8. v1 的 PTC program 不在运行中调用 `capability_search` 动态扩大 Capability 集；需要新 Tool 时结束当前 program，由模型走 direct `capability_search`。


## 9. Execution IR / Agent Compiler

全部移至下一开发阶段。

当前 v1 不建立：

- Execution IR
- dependency inference
- parallelization compiler
- dead node elimination
- verification insertion
- plan optimization
- static agent program compiler

现在模型产生 Tool Call，Kernel 按 Tool Call / Effect / ResourceClaim 执行即可。

未来如果确实需要“计划编译”，再从现有 Agent IR 出发增加，不影响当前 Canonical State。

---

## 10. Progress Guard

现有 Executive Runtime 的 Progress Guard 保持 diagnostics。

不在当前阶段把：

- zero gain
- repeated operation
- repeated model request

自动升级为阻断规则。

如果未来出现真实 loop 问题，再根据 telemetry 增加最小 guard。

---

## 11. Definition of Done

1. Effect 只保存当前 Policy/Concurrency/Recovery 真正需要的信息。
2. ResourceClaim 可以稳定判断本地冲突。
3. 未知 Effect/Claim fail-closed。
4. Agent/Subagent 不增加新的 Process 状态系统。
5. Subagent 不增加 Supervision/Join 状态机。
6. Execution IR / Agent Compiler 全部延期。
7. 当前运行路径仍然是 Tool Call → Policy/Effect → Scheduler → Adapter → Result。
8. PTC nested Call 与 direct Call 使用同一 Policy / Effect / Scheduler 路径。
