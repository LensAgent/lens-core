# Lens Harness · PLAN 01 — Model / Context 编译链收敛

日期：2026-08-18  
基线：`c0f0d08beac887d0fa61c5328e6c07413a020576`

## 0. 目标

只解决当前已经存在的三个真实问题：

1. Context Builder、Model Compiler、Cache Planner 对“模型实际看到什么”存在平行表示。
2. Universal TEL 当前主要围绕 Context 做预算，而不是完整 Provider-visible request。
3. Frozen Provider Request 与实际 dispatch 参数仍可能存在两份语义来源。
4. v1 需要把 Programmatic Tool Calling 纳入 Model Gateway / Model Harness Profile，而不引入本地 PTC Sandbox。

不在本阶段新增 Kernel Command Bus、Transition Journal、Outbox、Operation Runtime 或其它执行框架。

---

## 1. 唯一 Provider-visible Prompt IR

建立一个内部 Prompt IR，作为 Model Compiler、Cache Planner 和 Token Budget 的共同输入。

建议保留最少字段：

```ts
interface PromptSegment {
  readonly type: string
  readonly container: 'system' | 'messages' | 'tools'
  readonly content: ProviderRequestValue
  readonly sourceDigest: string
  readonly stability: 'stable' | 'dynamic' | 'unknown'
}

interface PromptFrame {
  readonly modelReference: ModelReference
  readonly profileDigest: string
  readonly segments: readonly PromptSegment[]
  readonly digest: string
}
```

不要为暂时没有消费者的字段提前设计复杂 metadata。

### Prompt Segment 至少覆盖

- stable core/system
- capability catalog
- capability instructions / Skill instructions
- tool schemas
- runtime environment（存在时）
- effective context
- pending input
- `programmatic_tool_run` 的模型可见说明（仅在目标模型/Adapter 支持时）

`memory_projection` 不进入当前阶段；未来 Memory 接入时增加新的 segment type 即可。

### 规则

- Model Compiler 只从 PromptFrame materialize 最终 Provider-neutral request。
- Cache Planner 只从同一个 PromptFrame 计算 prefix manifest。
- Token Budget 只从同一个 PromptFrame 计算完整请求预算。
- 不再维护 `buildProviderVisibleSegments()` 与最终 prompt 拼接逻辑两份平行实现。
- `ModelHarnessProfile.context.segmentOrder` 真正参与 segment 排序。
- Prompt IR 是进程内派生对象，不新增持久化业务表。

---

## 2. Frozen Model Invocation

把所有会改变一次模型请求语义的字段冻结到一个对象中。

建议：

```ts
interface FrozenModelInvocation {
  readonly modelReference: ModelReference
  readonly promptFrame: PromptFrame
  readonly tools: readonly ModelToolDefinition[]
  readonly structuredOutput: StructuredOutputContract | null
  readonly sampling: SamplingContract
  readonly configDigest: string
  readonly digest: string
}
```

必须冻结：

- model
- system/messages/tools
- structured output
- reasoning effort
- max output tokens
- tool order
- sampling settings
- profile/config digest

不进入 digest：

- AbortSignal
- timeout controller
- trace handle
- Adapter 内部连接对象

### Retry / Fallback

- provider retry：复用同一 FrozenModelInvocation。
- fallback：从同一固定 Context Source 重新为目标模型编译 PromptFrame + Invocation。
- Reactive Compaction：Context 改变后生成新的 Invocation。

---

## 3. 完整 Request Budget

Universal TEL 继续作为近似 estimator。

### expected / safe

- `expected`：UI 和诊断。
- `safe`：预算和裁剪。
- 始终标记 `estimated`。
- 不声称 exact tokenizer / billing accuracy。

### 预算必须覆盖

- system
- capability catalog
- Skill instructions
- tool description/schema
- runtime environment
- context
- pending input
- `programmatic_tool_run` 的模型可见说明（仅在目标模型/Adapter 支持时）

### 两阶段流程

```text
先估算非 Context 固定开销
        ↓
得到 Context 可用空间
        ↓
Context Projection / Compaction
        ↓
生成完整 PromptFrame
        ↓
最终 full-request preflight
        ↓
dispatch
```

### Compactor

Manual / Automatic / Reactive / Fork Compaction 自己也必须做完整 request preflight。

如果 Compactor 输入自身超限：

- 明确失败；或
- 后续实现简单 deterministic chunk/merge。

不递归无限 Compaction。

---

## 4. Context Compiler 保持简单

当前阶段只保留已有且必要的 Context pipeline：

```text
Full Context
→ Override
→ Work Context
→ Tool Result Budget
→ snip
→ microcompact
→ context collapse
→ 必要时 LLM Compaction
→ PromptFrame
```

可以增加：

- source-aware preservation
- unresolved work preservation
- Artifact reference preservation
- tool-result structured projection

但不要在当前阶段设计：

- learned relevance policy
- embedding retrieval
- cross-session memory
- multimodal context planner
- model-specific optimizer framework

这些有真实需求后再增加。

---

---

## 5. Programmatic Tool Calling 的 Model Contract

PTC 在 Lens 中不是 Agent Compiler，也不是新的执行状态机。

### 5.1 模型侧入口

Lens 对模型暴露两个相关能力：

```text
capability_search
programmatic_tool_run
```

`capability_search` 已由现有 Capability Search 实现，负责发现/加载 Assigned capability。

推荐路径：

```text
ModelAttempt A
  ↓
capability_search
  ↓
LoadedCapabilities 更新
  ↓
ModelAttempt B（冻结新的 Attempt Schema Manifest）
  ↓
programmatic_tool_run
```

PTC 不允许在已经冻结的 ModelAttempt 内修改 Attempt Schema Manifest。

### 5.2 Provider 支持

在 `ModelDescriptor` / Provider Adapter capability 中声明：

```ts
programmaticToolCallingSupported: boolean
```

只有目标模型和 Adapter 支持 PTC 时，Prompt/Tool Compiler 才暴露 `programmatic_tool_run`。

v1 不实现本地 JavaScript PTC runtime，也不使用普通 Node Worker 执行模型生成的程序。

支持 PTC 的 Provider Adapter 将 Lens 的 `programmatic_tool_run` lower 到 Provider 原生 hosted programmatic tool runtime；不支持时该能力不可用。

这样 PTC 不依赖 Sandbox/WASI。

### 5.3 Frozen Invocation

FrozenModelInvocation 必须冻结：

- 是否启用 PTC
- PTC 可访问的 Capability IDs
- 当前 Attempt Schema Manifest digest
- `programmatic_tool_run` schema/version
- PTC 运行限制
- Model Harness Profile 中的 PTC policy/instruction

PTC 运行过程中不得扩大可访问 Capability 集合。

### 5.4 Provider stream normalization

Model Gateway 需要归一化 Provider 的 PTC 事件，至少能够表达：

```text
program started
program-issued tool call
program tool result request/continuation
program output
program failure
```

Provider-specific `program` / `caller` / continuation object 不泄漏到 Agent Runtime。

但必须保存足以建立以下关系的 Lens-owned identity：

```text
programmatic_tool_run Call
        ↓ parent_call_id
nested Capability Call
```

### 5.5 Context 行为

PTC 的中间 Tool Result 不独立写入下一次模型输入。

它们：

- 仍持久化为规范 Call / Result，便于 Policy、审计和 UI 查看；
- 返回给 PTC program；
- 不单独 Yield 到 Full Context；
- 只有 `programmatic_tool_run` 的最终 `program_output` 作为外层 Result Yield 给模型。

这样避免 PTC 的大量中间结果重新膨胀模型 Context。

Artifact references 可以由外层 Result 保留引用。


## 6. Model Gateway 边界

保持已经正确完成的方向：

- Agent Runtime 不 import AI SDK。
- Provider-specific stream / error / structured output 只存在于 Model Gateway Adapter。
- Kernel 只接触 Lens-owned types。

清理重复实现：

- Provider failure classification 只保留一套。
- Tool block normalization 只保留一套。
- 统一 stream 终态：`stream_end` 或 `stream_error`。

---

## 7. Version / Digest 原则

只给**需要跨时间解释或已经持久化**的东西加 version/digest。

需要：

- Prompt compiler version
- PromptFrame digest
- FrozenModelInvocation digest
- Tokenizer id/version
- ModelAttempt preparation metadata version
- provider-visible fingerprint version

不需要给每一个内部 TypeScript interface 单独建立运行时版本管理。

---

## 8. 不做

本阶段明确不做：

- Kernel Transition Journal
- Outbox
- Kernel Command Bus
- Operation Runtime
- Agent Compiler
- Execution IR
- Memory
- Verification
- Speculation
- Remote Execution

---

## 9. Definition of Done

1. Provider-visible 内容只有一个 PromptFrame 来源。
2. Model Compiler、Cache Planner、Budget 不再平行拼接输入。
3. 完整 request 参与 TEL preflight。
4. Compactor 自身也参与预算。
5. FrozenModelInvocation 覆盖所有模型语义输入。
6. provider retry 不重新编译请求。
7. fallback 对目标模型重新编译。
8. AI SDK 不泄漏回 Agent/Context/Store。
9. 不引入新的持久化状态机。
10. PTC 只在 Provider/Adapter 明确支持时暴露。
11. PTC 的中间 Tool Result 不直接进入模型 Context。
12. Provider-specific PTC 对象不泄漏到 Kernel。
