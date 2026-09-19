# Lens Harness v1 · PLAN 01 — Kernel 合同、Provider-visible Compiler、Advanced Context Compiler 与冻结模型调用

日期：2026-08-18
基线：`c0f0d08beac887d0fa61c5328e6c07413a020576`
阶段：01 / 08
目标版本：v1

> 本文件是开发计划快照，不替代 Level 2 / Level 3 Architecture。实施本计划时，行为变化必须同步当前规范。

## 0. 总体目标

从本阶段开始，Lens v1 不再采用“先完成一个较小 v1、再在 v2 重构成下一代 Harness”的路线。

新的版本原则：

1. **v1 尽可能完成下一代 Harness 的核心内部架构。**
2. **v2 不允许重新定义 Canonical State、Agent、Operation、Effect、Prompt IR、Capability 或 Adapter 的核心语义。**
3. v2 只能在 v1 已冻结的 Port、IR、Manifest、状态机和迁移规则上增加实现、协议、优化和分布式能力。
4. 当前 Task / Agent / Session / Run / Step / ModelAttempt / Call / Context / Result / Artifact 不推倒重写；新抽象通过兼容层、引用关系和增量 migration 接入。
5. 所有未来扩展通过版本化合同实现，不允许依靠隐藏状态、特殊分支或第二套 Runtime。

最终主路径：

```text
Canonical State
      ↓
Kernel Transition Engine
      ↓
Semantic Agent IR
      ↓
Context Projection / versioned extensions
      ↓
Provider-visible Prompt IR
      ↓
Cache / Budget / Model Compiler
      ↓
Frozen Model Invocation
      ↓
Model Gateway Port
      ↓
Provider Adapter
```

执行侧将在 PLAN 02/03 扩展为 Operation / Effect / Agent Process，但本阶段先冻结模型侧编译链、Advanced Context Compiler 和 Kernel ABI。Memory projection 是 v2 的可选扩展，不是 v1 Canonical State 或 v1 Prompt source。

---

## 1. 强化现有不变量

### 1.1 Canonical State

- SQLite 已提交状态继续是唯一 Canonical State。
- Conversation History 不是事实来源；它只是 Message / Result / Artifact / Compaction 等对象的用户可见组织形式。
- Work Context、Agent IR、Executive Snapshot、Prompt IR、Cache Manifest、Provider Request 都是派生对象。
- Runtime 内存 Map、Mutex、AbortController、SSE queue、Provider stream event 不得成为恢复所需的唯一事实。

### 1.2 Context

继续保留：

```text
Full Context
   ↓
Context Source View
   ↓
Context Override
   ↓
Work Context Projection
   ↓
Processed Context
```

Full Context 保存来源关系；本地 Projection 不改写 Full Context；LLM Compaction 才能向 Full Context 增加新的 Compaction ContextItem。

### 1.3 Agent IR

当前 Agent IR 固定为 **Semantic IR**，表达：

- UserIntent
- TaskConstraint
- Decision
- Observation
- ArtifactReference
- ToolInvocation
- ToolReceipt
- Mutation
- Verification
- Checkpoint
- Failure
- AgentSpawn
- AgentMessage
- AgentResult

它不得直接承担 scheduler dependency、retry、resource lock、commit barrier 或 speculation 状态。

### 1.4 Provider Adapter

`AgentRuntime`、Context、Store、Policy、Scheduler 等 Kernel 模块不得重新 import AI SDK 或 Provider-specific 类型。

AI SDK 只能存在于 Model Adapter 边界。

---

## 2. 建立唯一 Provider-visible Prompt IR

当前 Context Builder、Model Compiler、Cache Planner 分别维护“模型会看到什么”的部分表示。v1 必须消除这种平行表示。

建议核心合同：

```ts
interface PromptSegment {
  readonly ordinal: number
  readonly container: 'system' | 'messages' | 'tools'
  readonly segmentType: string
  readonly content: ProviderRequestValue

  readonly sourceIds: readonly string[]
  readonly sourceVersion: string
  readonly sourceDigest: string

  readonly stability: 'stable' | 'dynamic' | 'unknown'
  readonly cacheEligible: boolean

  readonly expectedTokens: number | null
  readonly safeTokens: number | null
  readonly tokenEstimateConfidence: 'verified' | 'estimated' | 'unknown'
}

interface ProviderVisibleFrame {
  readonly compilerId: string
  readonly compilerVersion: number
  readonly modelReference: ModelReference
  readonly profileId: string
  readonly profileVersion: number
  readonly segments: readonly PromptSegment[]
  readonly settings: Readonly<Record<string, ProviderRequestValue>>
  readonly digest: string
}
```

字段名可以调整，但语义必须固定。

### 2.1 Segment 覆盖所有模型可见输入

至少包括：

1. `stable_core`
2. `stable_instructions`
3. `capability_catalog`
4. `capability_instructions`
5. `tool_schemas`
6. `runtime_environment`
7. `effective_context`
8. `pending_input`
9. 后续 Profile 明确添加的 Provider-neutral segment

`memory_projection` 只保留为 v2 的 versioned extension point，v1 不生成或持久化 Memory source。

Model Compiler 与 Cache Planner 不得再分别拼装相似内容。

### 2.2 `ModelHarnessProfile.context.segmentOrder` 成为真实编译规则

- Profile 中的 `segmentOrder` 必须决定最终 Provider-visible segment 顺序。
- 缺少必需 Segment 时必须 fail-closed 或产生规范化降级诊断。
- 重复 Segment 在 Schema 阶段拒绝。
- Profile 只改变投影，不改变 Canonical State。
- Profile 变化必须改变 Provider-visible frame digest。

### 2.3 Prompt IR 不是第二份业务事实

允许持久化：

- digest
- compiler version
- source digest
- Segment manifest metadata
- diagnostics

不把完整 Prompt IR 当成新的 Canonical Context 维护。

---

## 3. 统一 Frozen Model Invocation

当前 `ModelGatewayRequest` 同时存在 Frozen Request 与独立的 `tools`、`providerOptions`、`maxOutputTokens`、`output` 等字段。v1 必须消除所有会改变 Provider 请求语义的平行输入。

建议：

```ts
interface FrozenModelInvocation {
  readonly version: 1
  readonly modelReference: ModelReference
  readonly providerVisibleFrame: ProviderVisibleFrame
  readonly structuredOutput: StructuredOutputContract | null
  readonly sampling: SamplingContract
  readonly toolManifest: readonly ModelToolDefinition[]
  readonly profileDigest: string
  readonly configDigest: string
  readonly invocationDigest: string
}
```

### 3.1 冻结对象覆盖

- system / messages / tools 的最终 Provider-neutral 内容
- structured output schema
- reasoning effort
- maximum output token contract
- tool order
- capability definition digest
- Model Harness Profile digest
- config digest
- Prompt IR digest
- provider-neutral sampling settings

### 3.2 不进入冻结 digest 的字段

仅限：

- `AbortSignal`
- dispatch deadline
- trace/span handle
- Adapter 内部连接对象

任何会改变模型看到什么或如何采样的参数都必须被冻结。

### 3.3 Retry / Fallback

- `provider_retry`：复用同一个 Frozen Model Invocation。
- `fallback`：复用同一个 Frozen Sampling Round Source，对目标 Model Reference 重新进行 Profile、Prompt IR、Budget、Cache 和 Invocation 编译，形成 sibling Frozen Invocation。
- Reactive Compaction：修改 Context 后产生新的 Sampling Round 与新的 Frozen Invocation。

---

## 4. 完整 Provider-visible Request Budget

Universal TEL 已经成为默认 estimator，但预算必须从 Context 升级到完整请求。

### 4.1 两阶段预算

```text
Profile / System / Capability / Tool 固定开销
                  ↓
         计算 Context 可用预算
                  ↓
        Context Projection / Compaction
                  ↓
        构造完整 Provider-visible Frame
                  ↓
          Full-request Final Preflight
                  ↓
               Dispatch
```

### 4.2 TEL 语义

- `expected`：UI、诊断、统计、容量趋势。
- `safe`：Context admission、Projection、Tool Result Budget、chunking、Compaction、最终 preflight。
- Universal TEL 永远标记 `estimated`。
- `safe` 是 safety-biased estimate，不声明绝对上界。

### 4.3 必须计入

- System Prompt
- Capability Catalog
- Skill instructions
- Tool descriptions
- Tool JSON Schema
- Runtime environment
- Effective Context
- Pending Input
- 可稳定建模的 Provider-neutral framing overhead

### 4.4 Compactor 也必须预算

Manual / Automatic / Reactive / Fork Compaction 全部生成自己的 Provider-visible Frame 并执行完整 preflight。

禁止默认 `proceed`。

Compactor 自身超限时必须明确失败，或走 deterministic chunk/merge，不允许递归无限 Compaction。

### 4.5 Usage 校准

可靠 Provider usage 只用于 postflight diagnostics：

- expected / actual
- safe / actual
- absolute error
- relative error
- content-class statistics
- model/profile dimension

v1 不在线修改 Universal TEL 权重。权重变化必须提升 estimator version。

### 4.6 Advanced Context Compiler（v1）

Advanced Context Compiler 在 v1 直接消费 Full Context、Work Context、Context Policy、Model Harness Profile 和 Agent IR，并输出唯一的 Provider-visible Prompt IR。它不建立第二套 Canonical State。

v1 固定：

- relevance-aware retention 的确定性策略接口
- source-aware compaction 和 decision/unresolved-work preservation
- artifact reference 与 verification state 的保留接口
- tool-result 的结构化投影接口
- compiler version、source digest、projection decision 和输出 digest
- model/profile-specific tokenizer、learned policy、cross-session Memory、代码感知切片和多模态检索留给 v2

任何 strategy 只能改变投影，不能修改 Full Context、Message、Result、Artifact 或其他持久化事实。

---

## 5. Model Gateway Port 最终闭合

### 5.1 Kernel-owned contract

Model Gateway Port 只暴露 Lens-owned：

- ModelDescriptor
- FrozenModelInvocation
- normalized stream payload
- normalized structured output
- normalized usage
- normalized error
- cancellation / timeout contract

### 5.2 Provider Adapter 独占内容

禁止泄漏回 Kernel：

- AI SDK `LanguageModel`
- Provider stream part
- Provider SDK response object
- Provider-specific error body object
- Provider credential value
- SDK ToolSet / Output object

### 5.3 Error normalization 单一化

删除 Agent Runtime 与 Model Gateway 的重复 failure classification。

统一：

```ts
interface ModelFailure {
  code: ErrorCode
  safeMessage: string
  retryable: boolean
  kind:
    | 'context_limit'
    | 'media_too_large'
    | 'rate_limit'
    | 'auth'
    | 'transport'
    | 'provider'
    | 'other'
}
```

Kernel 只根据归一化结果决定状态转换。

### 5.4 Stream terminal contract

一次模型 stream 只能以一个规范终态结束：

```text
stream_end
或
stream_error
```

Tool block normalization 继续保证：

- ordinal 单调
- provider call id 合法
- start/delta/end/call 关系合法
- incomplete ordinal 可持久化
- invalid block fail-closed

---

## 6. Kernel Transition ABI 与 Transaction Journal

为了保证 v2 不重构 Kernel，本阶段直接定义统一 mutation ABI。

建议：

```ts
interface KernelCommand {
  readonly commandId: string
  readonly kind: string
  readonly inputDigest: string
  readonly expectedStateRevision?: string
}

interface KernelTransitionResult {
  readonly stateRevisionBefore: string
  readonly stateRevisionAfter: string
  readonly changes: readonly ChangedEntityRef[]
  readonly dispatchIntents: readonly DispatchIntent[]
  readonly transitionDigest: string
}
```

### 6.1 Transition Journal

增加 append-only Kernel Transition Journal，用于：

- recovery evidence
- audit
- debugging
- replay diagnostics
- dispatch 对账

它不是 Event Sourcing 的唯一事实来源。

Current Relational State 仍是 Canonical State。

### 6.2 Transactional Outbox

所有产生外部执行的状态转换逐步统一：

```text
BEGIN
  validate command
  update canonical tables
  append transition journal
  append dispatch intent / outbox
  increment state revision
COMMIT

→ dispatcher 执行外部动作
```

SSE EventBus 继续只做 notification / invalidation，不升级为 durable Event Log。

---

## 7. Contract Versioning

必须显式版本化：

- Prompt IR / ProviderVisibleFrame
- FrozenModelInvocation
- Model Gateway Port
- Tokenizer Port
- Provider-visible fingerprint
- ModelAttempt preparation metadata
- Kernel Transition Journal
- DispatchIntent / Outbox schema

所有 digest 必须包含版本号。

---

## 8. 规范同步

实施时同步：

- `CONTEXT.md`
- Level 1
- Level 2
- Level 3 / Store
- Level 3 / Agent Context Model Runtime
- Level 3 / Transactions and Recovery
- Level 3 / Errors Events Observability
- `DOCUMENT-LIFECYCLE.md`

---

## 9. Definition of Done

1. 模型实际可见内容只有一个 Prompt IR / Provider-visible Frame 来源。
2. Cache、Budget、最终 Model Compiler 不再各自拼接输入。
3. `segmentOrder` 成为真实编译规则。
4. 完整 Provider-visible request 参与 token preflight。
5. Compactor request 也参与完整预算。
6. Frozen Model Invocation 完整覆盖模型语义输入。
7. Provider retry 复用冻结 Invocation；fallback 生成 sibling target-specific Invocation。
8. Kernel 不出现 AI SDK / Provider SDK 类型。
9. Provider failure classification 只有一套实现。
10. Universal TEL 继续明确标记 estimated。
11. Kernel Transition / Outbox 基础合同进入 Architecture。
12. EventBus 与 Transition Journal 明确分离。
13. PLAN 02 可以直接消费 DispatchIntent，无需重写 Model / Context 路径。
