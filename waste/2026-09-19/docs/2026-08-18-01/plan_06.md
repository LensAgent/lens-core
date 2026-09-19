# Lens Harness v1 · PLAN 06 — Workspace、Staged Workspace、Remote Execution 与 Speculative Runtime

日期：2026-08-18
阶段：06 / 08
目标版本：v1

## 0. 目标

在不宣称强 Sandbox 的前提下，冻结 v1 的 Workspace、staged execution、RemoteExecutionPort 和受限 Speculation 合同。Sandbox Grant、Native/WASI backend、Network Policy、Secret Broker 和安全审计实现属于 PLAN 08。

---

## 1. Workspace Abstraction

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

Operation 只通过 Workspace reference 获取路径。Workspace reference 不授予额外文件、网络或进程权限；v1 Worker 仍是普通 OS 子进程。

---

## 2. Staged Workspace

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

Stageable Effect 使用 PLAN 03 的 `EffectContract.commitMode`、ResourceClaim 和 Verification Operation。它不依赖 v1 Sandbox Grant，也不能被描述为安全隔离。

---

## 3. Remote Execution

v1 定义 `RemoteExecutionPort`：

- submit frozen operation
- stream progress
- cancel
- recover
- fetch artifacts
- report effect receipt

Remote worker 必须验证 runtime contract digest，并明确声明其平台、运行时、Effect scope、Recovery 和隔离能力。RemoteExecutionPort 本身不承诺 Sandbox；真正的 Sandbox backend 和安全审计属于 PLAN 08。

本地仍是默认 backend。

---

## 4. Speculative Execution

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

Kernel 根据 EffectContract、幂等性、可逆性和 commit mode 决定 admissible。

---

## 5. Speculation Admission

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

未知 Effect、未知副作用或无法确认 Recovery 的 Operation 必须 fail-closed。

---

## 6. Commit Barrier

Speculative Operation 结果先进入 staged receipt。

只有正常 Agent path 后续确认相同 operation digest，才可以：

- reuse
- commit
- expose as canonical evidence

否则 discard。未采用的结果不得进入 Context、Artifact 或未来 v2 Memory。

---

## 7. Speculative Model Calls

允许模型调用投机：

- fallback prewarm
- likely next-step small model
- alternative reasoning branch

成本 Policy 独立控制。Provider retry/fallback 仍必须遵守 Frozen Model Invocation，且不能把未采用输出写入 Canonical Context。

---

## 8. Definition of Done

1. Workspace 有稳定 reference 和 revision 语义。
2. staged execution 使用统一 EffectContract、ResourceClaim 和 commit barrier。
3. RemoteExecutionPort 冻结，并明确不提供 Sandbox 承诺。
4. Speculation 使用 proposal + admission + staged commit。
5. 不可逆 external write 默认禁止 speculation。
6. v1 不把普通 OS Worker 描述为 Sandbox；Sandbox Grant、Native/WASI、Network、Secret 和 Security Audit 留给 PLAN 08。
