# Lens Harness v1 · PLAN 06 — Sandbox、WASI、Workspace、Security、Remote Execution 与 Speculative Runtime

日期：2026-08-18
阶段：06 / 08
目标版本：v1

## 0. 目标

v1 直接定义最终安全执行和投机执行边界。即使部分平台实现先标 experimental，合同也必须在 v1 冻结，使 v2 不再重写执行权限模型。

---

## 1. Sandbox Grant Model

EffectContract lower 成 Sandbox Grants：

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

默认无 ambient authority。

---

## 2. Native Sandbox Backend

Windows：

- Job Object
- restricted token / AppContainer 可选
- process tree kill
- filesystem grant
- network policy
- resource limits

Linux：

- namespaces
- cgroups v2
- seccomp
- mount namespace
- user namespace
- network namespace / egress policy

macOS：

- sandbox-exec 替代方案评估
- seatbelt/profile 或受控 helper
- process/resource limit

平台能力不足必须明确降级，不得假装 full sandbox。

---

## 3. WASI Backend

引入 WASI component runtime：

- no ambient FS
- explicit preopened dirs
- explicit network
- env grants
- async stream/future
- capability-oriented execution

适用于：

- plugins
- skill scripts
- converters
- analyzers
- deterministic utilities

不要求 bash/git/python 全部 WASM 化。

---

## 4. Workspace Abstraction

Workspace 不再等同 `process.cwd()`。

定义：

- workspace_id
- root
- snapshot
- worktree
- revision
- write lease
- staged overlay
- artifact root

Operation 只通过 Workspace reference 获取路径。

---

## 5. Staged Workspace

支持 speculative/staged execution：

```text
base workspace
   ↓
overlay/worktree
   ↓
operation writes
   ↓
verification
   ↓
commit / discard
```

所有 stageable Effect 都可复用。

---

## 6. Network Policy

EffectContract 声明：

- hostname
- port
- protocol
- read/write semantics
- credential class

支持 allowlist/denylist。

Secrets 不直接进入 Prompt IR。

---

## 7. Secret Broker

建立 Secret Port：

- env reference
- credential reference
- plugin secret scope
- provider secret
- external account token

Kernel 只保存 reference。

Adapter 在 dispatch 最后一刻解析。

日志、digest、Snapshot 不出现值。

---

## 8. Remote Execution

v1 定义 RemoteExecutionPort：

- submit frozen operation
- stream progress
- cancel
- recover
- fetch artifacts
- report effect receipt

remote worker 必须验证 runtime contract digest。

本地仍是默认 backend。

---

## 9. Speculative Execution

v1 直接实现受限 Speculation。

核心原则：

> Speculator 没有执行权限，只能提交 proposal。

```ts
interface SpeculationProposal {
  predictedOperation: FrozenOperationInput
  confidence: number
  sourceDigest: string
}
```

Kernel 根据 EffectContract 决定 admissible。

---

## 10. Speculation Admission

允许：

- read_only
- deterministic
- idempotent
- stageable write

默认禁止：

- irreversible external write
- payment
- message send
- deployment
- git push
- unknown effect
- credential mutation

---

## 11. Commit Barrier

Speculative Operation 结果先进入 staged receipt。

只有正常 Agent path 后续确认相同 operation digest，才可以：

- reuse
- commit
- expose as canonical evidence

否则 discard。

---

## 12. Speculative Model Calls

也允许模型调用投机：

- fallback prewarm
- likely next-step small model
- alternative reasoning branch

但成本 policy 独立控制。

未采用输出不得进入 Context/Memory。

---

## 13. Security Audit Trail

记录：

- grant
- effect
- policy decision
- user approval
- sandbox backend
- external endpoint
- secret reference class
- outcome
- unknown outcome
- commit/discard

---

## 14. Definition of Done

1. Sandbox Grant 与 EffectContract 打通。
2. Workspace 有稳定 abstraction。
3. Native sandbox / WASI 至少有一种可用安全 backend。
4. Secret value 不进入 Kernel。
5. RemoteExecutionPort 冻结。
6. Speculation 使用 proposal + admission + staged commit。
7. 不可逆 external write 默认禁止 speculation。
8. v2 扩展 sandbox backend 不需要改变 Operation/Effect 合同。
