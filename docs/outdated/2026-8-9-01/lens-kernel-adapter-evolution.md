# Lens Kernel 与 Adapter 架构演进

## 1. 文档定位

本文记录 Lens 的目标架构和候选演进路线。

本文不替代 [Level 2 架构](../../architecture/harness-level2-architecture.md)、[Level 3 架构](../../architecture/harness-level3-architecture.md)或 [CONTEXT.md](../../../CONTEXT.md)。稳定不变量仍以 Level 2 为准。

本文中的路线阶段不是发布版本。标记为“候选”或“post-v1”的能力只有在完成 Differential Benchmark、通过显式 Level 2 决策并同步 Level 3 与测试后，才能进入稳定实现。

本文吸收 Agent Harness 生态中的 Model Harness Profile、Context Projection、Prefix Cache、Sampling Transaction、Evidence Runtime、Capability Resolver 和 Agent Process 等设计。

本文把 Lens 设计为一个核心运行系统和一组外围 Adapter。新功能必须先明确属于 Kernel、Port、Strategy 还是 Adapter。

## 2. 目标

Lens 必须同时满足以下目标：

1. Kernel 负责状态、事务、调度、权限、恢复和一致性。
2. Adapter 负责连接模型、能力、执行环境、协议和观测系统。
3. Strategy 负责可替换的上下文、缓存、模型和执行算法。
4. 同一模型可以通过 Model Harness Profile 获得模型特定的行为优化。
5. Context 可以按任务、模型和预算重新编译。
6. Provider-visible Prefix 必须稳定，并且可以诊断 Cache miss。
7. 新 Adapter 可以在不修改 Kernel 状态机的情况下加入或替换。
8. 新 Strategy 可以通过差分评测验证收益，再进入稳定规范。
9. 优化失败只能降级到满足硬约束的有效基线，不得破坏业务执行。
10. 权限、事务和副作用不确定时必须保持保守行为。

## 3. 核心概念

### 3.1 Kernel

Kernel 是 Lens 的核心运行系统。Kernel 持有业务状态的解释权，并负责提交状态变化。

Kernel 包含以下能力：

- Canonical State 和 Store Command；
- Task、Agent、AgentSession、Run、Step、Call 和 Result 生命周期；
- Context 来源视图、Context revision 和 Context Projection；
- ModelAttempt、Frozen Sampling Round、Prepared Model Attempt 和模型流状态机；
- Capability Assignment、Loaded 快照和 Policy；
- Effect scope、Resource Claim、Partition Scheduler 和并发限制；
- Retry、Fallback、Cancel、Shutdown 和 Recovery；
- Cache fingerprint、Prefix Manifest 和输入稳定性；
- RuntimeEvent、Revision 和客户端一致性合同。

Kernel 不得依赖具体的 AI SDK、MCP SDK、LSP 实现、HTTP 框架或 Worker 实现。

### 3.2 Port

Port 是 Kernel 与外围系统之间的只读合同或命令合同。

Port 必须定义：

- 输入和输出结构；
- `port_version`；
- 状态和错误语义；
- 取消和超时语义；
- Effect scope 和并发合同；
- Capability、平台和配置兼容性；
- 是否允许重试；
- 是否需要保留 `outcome_unknown`。

Port 不得暴露 Kernel 的 SQLite 连接、内部可变对象或隐含状态。

### 3.3 Adapter

Adapter 是 Port 的外围实现。Adapter 可以执行 I/O、访问外部服务或运行进程。

Adapter 只能通过 Port 返回结构化结果。Adapter 不得直接创建 Call、修改 Run、写入 SQLite 或绕过 Policy。

Adapter 必须提供 `AdapterManifest`。Manifest 至少包含：

- Adapter ID 和版本；
- 支持的 Port 版本；
- 支持的 Capability 和 Model Reference；
- 平台和运行时限制；
- Effect scope 和并发分析；
- 错误、取消、超时和 Recovery 行为；
- 配置 Schema 和配置摘要；
- Conformance Test 版本。

### 3.4 Strategy

Strategy 是 Kernel 使用的可替换算法。与当前 Level 2 兼容的 Context Strategy 必须是本地、确定性、受限的纯计算。Runtime 必须在调用 Strategy 前物化所需输入。Strategy 不得调用模型、网络、Worker、Plugin Hook 或其他外部服务。

需要外部 I/O 的能力必须通过独立 Port 和显式 Runtime operation 执行。模型摘要必须使用普通 Model Gateway 和 ModelAttempt。它不得作为 Context Strategy 的隐式副作用运行。

Strategy 不拥有 Canonical State。Strategy 的输出必须包含来源、版本、摘要和诊断。

典型 Strategy 包括：

- Context Projection Strategy；
- 内容类型压缩 Strategy；
- Cache Planner Strategy；
- Evidence Gain Strategy；
- Verification Strategy；
- Scheduler Strategy。

Adapter 解决“如何连接外部系统”。Strategy 解决“Kernel 如何计算或选择行为”。两者不得混为一个通用插件接口。

Model Harness Profile 是版本化行为合同，不是 Strategy。Profile resolver 可以选择合同，但 Profile 本身不得执行 I/O、修改状态或携带 retry/fallback Policy。

## 4. 总体结构

```mermaid
flowchart TB
    subgraph Kernel["Lens Kernel"]
        State["Canonical State\nStore Commands"]
        Runtime["Runtime State Machine\nScheduler Policy Recovery"]
        Round["Frozen Sampling Round\nImmutable source inputs"]
        Prepare["Prepared Model Attempt\nTarget-specific derivation"]
        Context["Context Compiler\nProjection Strategy Budget"]
        Tools["Tool Materialization\nOrder preserving"]
        Model["Model Compiler\nSemantic policy and sampling"]
        Frozen["Frozen Provider Request"]
        Segments["Fixed Provider-visible Segments"]
        Cache["Cache Planner\nMetadata only"]
        AttemptMeta["ModelAttempt metadata\nPrefix Manifest and Cache Plan"]
        Evidence["Evidence\nVerification Checkpoint"]
        Ports["Versioned Ports"]
        State --> Runtime
        Runtime --> Round
        Round --> Prepare
        Prepare --> Context
        Prepare --> Tools
        Context --> Model
        Tools --> Model
        Model --> Frozen
        Model --> Segments
        Segments --> Cache
        Cache --> AttemptMeta
        Frozen --> Ports
        Runtime --> Evidence
        Evidence --> State
    end

    subgraph Adapters["Peripheral Adapters"]
        Models["Model Provider\nAI SDK / DeepSeek / OpenAI / Anthropic"]
        Capabilities["Capability\nNative Tool / MCP / LSP / Skill"]
        Execution["Execution\nOS Worker / candidate Remote"]
        Protocols["Protocol\nHTTP / SSE / candidate ACP A2A AG-UI"]
        Persistence["v1 Persistence\nSQLite WAL / Artifact Files"]
        Ops["Observability\nLog / Metric / Trace / Replay"]
    end

    Ports --> Models
    Ports --> Capabilities
    Ports --> Execution
    Ports --> Protocols
    Ports --> Persistence
    Ports --> Ops
```

## 5. Model 能力和性能增强

### 5.1 Model Harness Profile

Provider Adapter 只负责 wire 请求和响应转换。Model Harness Profile 负责模型行为合同。

Profile 可以包含：

- System Prompt Policy；
- Context 段顺序；
- Reasoning Codec；
- Tool Dialect；
- Model Effort Policy；
- Context Policy；
- Cache Policy；
- Model-visible Semantic Policy。

Profile 不包含 Provider 凭据、Policy、Capability 权限、执行权限或 retry/fallback 规则。

Model-visible Semantic Policy 只描述必须保留的模型语义，例如 reasoning state round-trip、Tool Result 顺序、thinking continuation、Prompt 结构、Tool description style 和 effort 约束。它不得规定 `reasoning_content`、`cache_control` 或 Provider block 等 wire 字段名与编码位置。

Provider Adapter 负责把这些 Provider-neutral 语义映射到具体 wire 字段。同一个 Profile 只有在 Adapter 能完整映射其语义要求时才能跨 Provider 复用。Adapter 兼容声明不得反向改变 Profile 语义。

未来的 Profile 可以声明模型 ABI 的恢复约束，例如 reasoning state 是否必须保留、partial response 是否可以续接。该约束只说明“必须保持什么”和“不得做什么”。Provider Routing 仍独立决定是否 retry、retry 次数和 fallback 顺序。该字段是 post-v1 候选，不属于当前 Profile Schema。

同一个 Provider 可以承载多个 Model Harness Profile。不同 Provider 也可以复用同一个 Profile。

### 5.2 内部 Agent IR

`messages[]` 是 Model API 表示，不是 Kernel 的统一事实模型。

Lens 可以定义内部 Agent IR，用于连接 Canonical State、Context Compiler 和 Model Compiler。Agent IR 初期只存在于进程内，不定义外部 DSL，也不替代 SQLite Canonical State。

Agent IR 可以包含以下语义单元：

```text
UserIntent
TaskConstraint
Decision
Observation
ArtifactReference
ToolInvocation
ToolReceipt
Mutation
Verification
Checkpoint
Failure
AgentSpawn
AgentMessage
AgentResult
```

不同 Model Harness Profile 可以把同一个 Agent IR 编译成不同的 Provider-neutral Request。

### 5.3 Tool Materialization

Capability Resolver 必须在创建 Attempt Schema Manifest 时生成一次 canonical tool order。当前稳定 v1 使用 `kind + capability_id + definition_version`，未来可以通过显式架构决策增加 Tool priority、grouping 或其他模型呈现策略。

Tool Materialization 把固定的 Attempt Schema Manifest 转换为本次请求实际使用的 Provider-neutral Tool 输入。它必须保序 materialize，不得自行再次排序。它必须覆盖 `callable_schema` 与 `prompt_instruction` 两种 model surface。

Tool Materialization 至少产生以下数据：

```ts
interface ToolMaterialization {
  readonly schemaManifestDigest: string
  readonly tools: readonly ProviderNeutralToolSchema[]
  readonly instructions: readonly ProviderNeutralInstruction[]
  readonly toolOrderDigest: string
}
```

Model Compiler 必须同时读取 Processed Context、Tool Materialization、目标 Model Harness Profile、Model Reference 和 sampling settings。它不得从当前 Capability Registry 重新读取或补充 Definition。

### 5.4 Prepared Model Attempt

`Prepared Model Attempt` 是从一个 Frozen Sampling Round 为一个目标 Model Reference/Profile 派生的不可变 preparation package。它不是 Canonical State，不是新的 ModelAttempt 实体，也不拥有状态机。

它至少绑定：

- Frozen Sampling Round 的来源 identity；
- 目标 Model Reference 和 Model Harness Profile；
- Context Projection、Context Budget Plan 和 Context Strategy 结果；
- Processed Context；
- Tool Materialization；
- Provider-neutral Request 和 Frozen Provider Request；
- Cache Plan、Prefix Manifest 和 preparation diagnostics；
- `request_fingerprint`、`provider_request_digest`、`profile_digest` 和 `preparation_digest`。

每次 Provider 请求仍创建独立 ModelAttempt。`provider_retry` 创建新的 ModelAttempt，但在进程内复用同一个 Prepared Model Attempt 和 Frozen Provider Request。`fallback` 复用同一个 Frozen Sampling Round，并为目标模型创建新的 sibling Prepared Model Attempt。Reactive Compaction、用户新输入或其他会改变来源事实的操作必须创建新的 Frozen Sampling Round。

当前 Level 2/Level 3 和实现要求 fallback 复用来源 Projection 与 Budget。本文的目标架构允许 sibling Prepared Model Attempt 根据目标 Profile 重新执行 Projection、Budget 和 Context Strategy。这是明确的候选差异；实现前必须先修改 Level 2、Level 3、`CONTEXT.md`、Store metadata 合同和相关测试。

### 5.5 Model–Harness ABI

Provider Adapter 与 Model Harness Profile 必须共同支持模型协议的完整语义，而不只检查请求是否可以发送。

ABI 至少覆盖：

- Reasoning 或 thinking 的保存和回填；
- Tool Call 和 Tool Result 的结构；
- Tool choice 的逻辑顺序；
- Structured Output；
- Streaming 事件；
- Context Window 和 usage；
- Provider-specific `providerOptions`；
- Cache usage 和错误格式。

为兼容当前稳定合同，`request_fingerprint` 继续覆盖完整 Frozen Provider Request，并继续保存到 ModelAttempt `input_digest`。该请求包含 `system`、`prompt`、`tools`、完整 Profile、Model Reference 和 sampling settings。Tool choice、Structured Output Schema 或模型可见 reasoning state 进入请求时，也必须进入该 fingerprint。

候选目标另外定义三个摘要：

- `provider_request_digest` 只覆盖模型实际接收的语义输入，包括 Model Reference、`system`、`messages|prompt`、`tools`、Tool choice、reasoning state、response schema、sampling 和 Provider-visible options。它不覆盖只影响 Lens preparation 但未进入模型语义输入的 Profile 字段。
- `profile_digest` 覆盖完整 Model Harness Profile。
- `preparation_digest` 覆盖 Frozen Sampling Round 来源摘要、`profile_digest`、Compiler 版本、Schema Manifest、Tool order、Context Projection、Budget Plan、Strategy 版本、`provider_request_digest` 和 `request_fingerprint`。

`request_fingerprint/input_digest` 回答“当前 Lens 冻结对象是否完全相同”。`provider_request_digest` 回答“模型实际收到的语义输入是否相同”。`preparation_digest` 回答“Lens 如何从固定来源构造出该请求”。新增字段属于候选 metadata；在 Level 3、Schema、实现和合同测试同步前，不得声称已经持久化。

Provider wire 兼容不等于 Model Harness 行为兼容。Profile、Adapter 和 Conformance Test 必须分别描述这两类兼容性。

## 6. Context VM

Lens 应把 Context 看作 Canonical State 的模型可见投影，而不是 Conversation History 的简单拼接。

```text
Canonical State
      ↓
Context Source View
      ↓
Frozen Sampling Round
      │  Context source + Pending input
      │  Manifest + Config + Routing plan
      │
      ├──────────────────────────────────┐
      ▼                                  ▼
Prepared Model Attempt A          Prepared Model Attempt B
Model/Profile A                   Model/Profile B fallback
      │                                  │
      ├── ContextOverride                ├── ContextOverride
      ├── Projection + Budget            ├── Projection + Budget
      ├── Context Strategy               ├── Context Strategy
      ├── Processed Context A            ├── Processed Context B
      ├── Tool Materialization           ├── Tool Materialization
      ├── Provider-neutral Request A     ├── Provider-neutral Request B
      ├── Cache Plan A                   ├── Cache Plan B
      └── Frozen Provider Request A      └── Frozen Provider Request B
```

Frozen Sampling Round 只固定输入：Context 来源视图、Context revision/高水位、Pending 输入、Attempt Schema Manifest、配置快照和 Routing/Fallback Plan。它不包含 Context Projection、Context Budget Plan、Processed Context 或目标 Profile。这些数据属于目标特定的 Prepared Model Attempt。

Runtime 必须先选择目标 Model Reference 和 Profile，再按该 Profile 的 Context Policy 执行 Projection、Budget 和 Context Strategy。`fallback` 不得读取新的 Context、PendingMessage、Loaded Capabilities 或配置，但目标架构允许它从同一 Round 的固定事实生成不同的 sibling Processed Context。创建 sibling 不得修改或替换来源 Attempt 的 Processed Context。

该目标解决跨模型 Context Window、Prompt Policy 和 Context Policy 差异，但它改变现行 v1 的 fallback 固定 Projection/Budget 合同。迁移前，现行 Runtime 仍必须遵守 Level 2；候选实现不得以本文绕过稳定规范。

### 6.1 Sampling Recovery 边界

当前 v1 不恢复 in-flight Model sampling，也不持久化完整 Frozen Sampling Round、Prepared Model Attempt 或 Frozen Provider Request。进程退出或连接丢失后：

- `PREPARED|STREAMING` ModelAttempt 按稳定 Recovery 合同进入 `INTERRUPTED`；
- Provider 是否完成和最终成本保持 unknown，不得从 partial stream 推断成功、失败或计费结果；
- 未形成完整 Tool block 的内容不得创建 Call；
- partial text/thinking 按 Level 2 保存为 `incomplete=true` 的 Assistant Message；
- 已派发 Call 按 `outcome=interrupted`、`outcome_unknown` 和 Failed Attempt Side-Effect Ledger 合同终结；
- 系统不得自动恢复、retry 或 fallback 该 Attempt。

只有后续获得稳定规范授权的新 Run 才能从 Canonical State 创建新 Frozen Sampling Round。它不是旧 Round 的 exact resume。把完整 Frozen Request 写入 Artifact Store 并支持 exact retry 是 post-v1 候选，必须先定义请求保密、保留期、成本未知、Provider 幂等性和新的 Recovery 合同。

Context Runtime 可以逐步支持以下能力：

- Tool Result Budget；
- `snip`、`microcompact` 和 Context Collapse；
- post-v1 的 JSON、Log、Diff、Code、Test Result 和 HTML 内容类型压缩候选；
- Reversible Context Object；
- 按需 Retrieval；
- Working Memory 和 Checkpoint Projection；
- Compaction 的来源映射和事实保留。

大对象的推荐模型是：

```text
Canonical Result / Artifact
        │
        ├── Full Object
        └── Model-visible Summary + Object Reference
```

Projection 或摘要不得删除原始 Result、Artifact 或 Message。Runtime 必须在调用 Context Strategy 前读取所需对象，并把对象 ID、版本和 digest 放入固定输入。读取失败时，Runtime 必须返回明确诊断，并使用可用的上一级完整投影。

Context Object Store、隐藏 Memory 和新的 Intent 状态在 v1 仍是候选。它们必须先通过 Differential Benchmark，再进入 Level 2 稳定规范。

## 7. Prefix Cache

Cache 优化使用两个独立生命周期。Cache Planner 在派发前计算 metadata-only Cache Plan。Provider Adapter 在请求完成后解析可靠 cache usage。当前 Attempt 的 usage 不能成为该 Attempt 的 Cache Planner 输入。

Kernel 必须负责：

- 稳定的逻辑段顺序；
- Attempt Schema Manifest 的 canonical tool order；
- Tool Materialization 的保序转换；
- Provider-visible fingerprint；
- Prefix Manifest；
- Prefix divergence、显式 stability 和 Prefix Barrier 诊断；
- Cache Plan 与 ModelAttempt 绑定；
- Cache 失效不改变业务行为。

`provider_visible_fingerprint` 覆盖 Provider 声明会参与缓存的有序可见组件。当前基线至少包含 `system`、`messages` 和 `tools`，因此 Tool Schema 和稳定顺序必须进入 fingerprint。Provider 还把 Tool choice、Structured Output Schema 或 reasoning configuration 纳入缓存键时，Adapter capability 必须声明这些组件。Planner 必须覆盖这些组件，或把计划标记为 `indeterminate|unsupported`。

`request_fingerprint`、`provider_request_digest` 与 `provider_visible_fingerprint` 不能混用。第一个覆盖完整 Lens Frozen Provider Request，第二个覆盖模型实际语义输入，第三个只解释 Provider Cache 可见组件和 prefix divergence。

纯 Prefix Cache 还必须区分 Segment 稳定性和 Prefix 可达性。第一个 `dynamic|unknown|ineligible` Segment 是 Prefix Barrier。其后的 Segment 即使自身稳定，也不能计入该纯前缀的 Cache Coverage。Prefix Manifest 必须能表达 barrier 或等价的 `prefix_reachable=false` 结果。

Provider Adapter 可以负责：

- Provider-specific cache hint 映射；
- Provider cache usage 解析；
- Provider cache 错误归一化；
- Provider cache 能力声明。

Cache Planner 不得为了命中缓存而重排、删除、合并或伪造模型输入。稳定性必须来自 Context Compiler、Model Harness Profile、Runtime Schema 或用户配置。Provider Adapter 只声明 cache mode、参与缓存的组件、breakpoint 上限、wire hint 支持和 usage 可靠性。它不得声明 Context 语义稳定性。

v1 的 Cache Planner 在 Frozen Provider Request 之后运行，只生成 Prefix Manifest、fingerprint、Prefix Barrier、breakpoint 计划和诊断。v1 固定 `hints_applied=false`。Planner 或 Adapter 失败时，Runtime 必须继续发送同一个 Frozen Provider Request，并记录诊断。缓存启用和禁用不得改变 Policy、Call、Result、Recovery 或输出顺序。

当前 Frozen Provider Request 是不可变的模型请求对象。它包含 `system`、`prompt`、`tools`、Profile、Model Reference 和 sampling settings。它不包含 Authorization、临时凭据、request/trace ID、deadline、连接头或 AbortSignal。Provider Adapter 可以在每次派发时重建这些 Transport Envelope 字段。`provider_retry` 的逐字复用要求只适用于 Frozen Provider Request。

未来启用 Provider wire hints 前，必须先作出新的 Level 2 决策。该设计必须把语义已经固定的 Provider-neutral Request、Cache Plan、Provider-specific hint 映射和最终冻结对象分成明确阶段。它不得让 Cache Planner 回写 Processed Context，也不得把 Transport Envelope 纳入不可变模型负载。

## 8. Capability 和 Execution Adapter

Kernel 负责 Capability 的 Assignment、Loaded 快照、Catalog、Policy、Call 持久化和顺序执行。

外围 Adapter 负责具体能力：

- Native Tool Adapter；
- MCP Client Adapter；
- LSP Adapter；
- Skill Adapter；
- Browser 或 Computer Adapter；
- Shell、Git 和 Filesystem Adapter；
- Remote Service Adapter。

Capability Runtime 应区分以下步骤：

```text
Discovery
    → Loading
    → Authorization
    → Schema Materialization
    → Call Creation
    → Execution
    → Result Normalization
```

MCP 和 LSP 不得成为 Kernel。大型 Capability Schema 应支持按需加载或稳定 Proxy。动态加载只能影响后续 eligible `initial|reactive_compaction` ModelAttempt。

## 9. Executive Runtime

除模型调用和 Tool 执行外，Lens 还可以为长任务提供 Executive Runtime。

候选能力包括：

- User Intent Ledger；
- Working Checkpoint；
- Evidence Receipt；
- Evidence Gain；
- Zero-Gain Streak；
- Progress Guard；
- Verification Contract；
- Completion Gate；
- Subagent Barrier。

建议按以下顺序接入：

1. 先从 Result、Artifact、ModelAttempt 和 Workspace Receipt 计算 Evidence。
2. 再只记录 Evidence Gain 和 Zero-Gain Streak，不改变运行行为。
3. 再向模型提供显式的 Checkpoint 或 Verification 提示。
4. 最后对声明了验收条件的 Task 启用 Completion Gate。

这些能力必须有明确来源和可见诊断。它们不得依赖模型自行记忆，也不得使用未声明的隐藏 Memory。

## 10. 类操作系统映射

Lens 可以借用操作系统的设计语言，但必须保留边界：

| Lens 对象 | 类操作系统概念 |
|---|---|
| Task / Run | Job / Process Group |
| Agent | Process |
| Step | Scheduling Quantum |
| Context Compiler | Virtual Memory Manager |
| Context Object | Addressable Page or Object |
| Capability / Tool | System Call |
| Policy | Capability Security |
| Model Provider | Remote Reasoning Device |
| Model Harness Profile | Model ABI / Compiler Target |
| Provider Adapter | Device Driver |
| Partition Scheduler | CPU / I/O Scheduler |
| Resource Claim | Lock / Lease |
| Result / Artifact | I/O Completion / File |
| Recovery | Crash Recovery |
| Evidence | Execution Receipt / Provenance |

类比的用途是帮助划分职责。Lens 不承诺提供真正的 OS Sandbox、分布式内核或 Event Sourcing。SQLite 已提交状态仍是唯一 Canonical State。

Store Port 隔离 Kernel 与持久化实现细节，但不授权替换 v1 的事实来源。v1 的 Store 实现是唯一 SQLite Adapter。把 authoritative backend 改为 PostgreSQL、远程 Store 或其他数据库会改变一致性、事务、Recovery 和发布合同，因此必须先更新 Level 2 与对应 Level 3 分册。

## 11. 可替换性规则

### 11.1 依赖方向

依赖方向必须满足：

```text
Contracts → Kernel → Ports → Adapters
```

Adapter 不得被 Kernel 反向导入。Context、Model、Capability 和 Execution 的核心合同不得导入 AI SDK、MCP SDK、LSP SDK 或具体 OS API。

### 11.2 变更隔离

- 新 Provider 只新增 Provider Adapter 和必要的 Model Harness Profile。
- 新 MCP 或 LSP 能力只新增 Capability Adapter。
- 新的本地确定性压缩算法只新增 Context Strategy。调用模型或外部服务的派生流程还必须新增显式 Runtime operation 和 Port。
- 新缓存协议只新增 Cache Planner Strategy 或 Provider Adapter 映射。启用 wire hints 前仍必须完成 Level 2 决策。
- 新执行环境只新增 Execution Adapter。
- 新客户端协议只新增 Protocol Adapter。
- 新观测系统只新增 Observability Adapter。

如果新功能需要修改 Canonical State、事务或状态机，必须先更新 Level 2 和对应 Level 3 分册。

### 11.3 Hook 安全

Hook 可以订阅 Lifecycle Event，但不得直接修改 live Context 或 SQLite。

Hook 必须返回受约束的 Mutation Proposal。Kernel 校验 Proposal 的来源、权限、revision 和不变量后，才能提交。

### 11.4 失败隔离

- Permission、Policy 和安全边界失败使用 fail-closed。
- Observability、Cache diagnostics 和无语义影响的 Cache 优化失败使用 fail-open。
- Context 优化失败只能 fail-open-to-valid-baseline。降级基线必须通过 Context window、必需 Prompt、Schema、输出预留和其他硬约束检查；不存在有效基线时，preparation 必须 fail-closed。
- Model compilation、Schema materialization 或请求完整性失败必须终结 preparation，不得派发部分请求。
- Provider retry 使用 Frozen Provider Request。
- Provider retry 可以重建 Transport Envelope，但不得改变 Frozen Provider Request。
- 外部副作用未知时使用 fail-closed 或 `outcome_unknown`，不得自动重试。
- Adapter 超时和取消必须返回明确的 Receipt。
- Observability 失败不得回滚业务事务。

## 12. 验证和交付

每个可替换模块必须至少提供以下测试：

- Contract Test；
- Error and Cancellation Test；
- Conformance Test；
- Golden IR 或 Request Test；
- Prepared Model Attempt sibling isolation Test；
- Recovery Test；
- Differential Benchmark；
- Runtime Compatibility Test。

Differential Benchmark 必须固定 Model Reference、Profile、Provider-neutral sampling 参数、Capability、Policy、任务语料和故障注入计划。

候选能力必须逐项比较。一次只启用一个候选。评测结果必须同时记录任务正确率、Token、Cache usage、Latency、Cost、Storage growth、Recovery 和副作用重复率。

新 Adapter 只有在 Conformance Test 通过后才能进入默认 Registry。新 Strategy 只有在不变量和差分评测通过后才能成为默认 Strategy。

## 13. 分阶段路线

### P0：Kernel ABI 和性能基线

- 定义 Port、AdapterManifest 和内部 Agent IR。
- 为 Model、Capability、Execution、Protocol、Observability 和 Store Port 合同建立 Fake。Store Fake 只用于合同测试，不代表 v1 可以替换 SQLite authoritative backend。
- 建立 Differential Eval 和 Fault Injection。
- 将当前 Model Gateway、Capability Registry 和 Execution Runtime 逐步收敛到 Port。
- 保持当前业务行为不变。

### P1：v1 Model、Context 和 Cache Runtime

- 增加模型专用 Model Harness Profile。
- 完善 Reasoning Codec、Tool Dialect 和 Provider usage。
- 让 Attempt Schema Manifest 拥有 canonical tool order，并让 Tool Materialization 保序转换。
- 让 `request_fingerprint`、候选 `provider_request_digest` 和 `provider_visible_fingerprint` 覆盖各自合同内的实际 Tool Schema。
- 用显式 Segment stability、Prefix Barrier、Prefix divergence 和 Cache Coverage 诊断替代正文启发式 `Volatility Detector`。
- 分开 preflight Cache Plan 与 postflight Provider cache usage。
- 评估 Reversible Context Object 和按需 Retrieval。

### P1b：post-v1 Context 与 Cache 候选

- 评估内容类型 Context Strategy。
- 评估 Provider wire hints 和 Provider-specific cache hint 映射。
- 评估模型 ABI `recoveryConstraints`。
- 在修改 Level 2/3 后，让 fallback 从同一 Frozen Sampling Round 创建目标 Profile 专属 Prepared Model Attempt。
- 评估 `provider_request_digest` 和 `preparation_digest` 的持久化 Schema。

这些候选不能因为 P1 已完成而自动进入实现。每项候选都需要独立 Differential Benchmark 和 Level 2 决策。

### P2：Executive Runtime 和 Capability Virtualization

- 增加 Evidence Receipt 和 Evidence Gain。
- 增加显式 Intent、Working Checkpoint 和 Verification Contract。
- 增加 Progress Guard、Completion Gate 和 Subagent Barrier 候选。
- 增加 Capability Resolver、Stable Proxy 和按需 Schema 加载。

### P3：多 Agent、协议和执行环境

- 增加 Agent Process、Worktree 和 Write Lease 协同。
- 增加 ACP、A2A 和 AG-UI Adapter。
- 增加 Remote Execution Adapter。
- 在副作用、幂等性和 Recovery 合同稳定后，再评估 speculative execution。
- 在明确的安全边界和隔离需求出现后，再评估 Sandbox Adapter。

## 14. 非目标

本文不定义以下内容：

- Event Sourcing 作为 Canonical State；
- 外部 Provider 的统一万能 Prompt；
- 第三方 Harness 生命周期的统一大接口；
- 隐藏 Memory；
- 没有安全合同的强 Sandbox；
- 通过 Cache 命中改变模型语义；
- v1 的内容类型压缩、正文启发式 `Volatility Detector` 或 Provider wire hint；
- v1 对 in-flight Model sampling 的 exact resume；
- 把 Authorization、trace、deadline 或连接字段固化到 Frozen Provider Request；
- 通过新 Agent 实体绕过当前 Agent 状态机；
- 没有差分评测的性能收益声明。
