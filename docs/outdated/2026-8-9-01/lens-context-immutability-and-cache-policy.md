# Lens Context 不可变性与 Cache Policy 设计

## 1. 文档状态

本文是 Lens Kernel 的新设计草案。

本文不修改或替代现有 [Level 2 架构](../../architecture/harness-level2-architecture.md)、[Level 3 架构](../../architecture/harness-level3-architecture.md)和 [Lens Kernel 与 Adapter 架构演进](./lens-kernel-adapter-evolution.md)。现有稳定规范仍以 Level 2 为准。

本文记录以下候选研发决策：

1. Lens 目标 v1 不实现内容类型压缩。
2. Lens 目标 v1 不实现 `Volatility Detector`。
3. Harness 已经完成后处理的 Context 不得主动改写。
4. Lens 必须为未来的压缩 Strategy 保留明确扩展位置。
5. 用户显式修改 Context 时，系统可以重新处理 Context。该操作可以使 Cache 命中率下降。

本文的目标是为后续研发、对比、融入和修改提供一个详细基线。本文不代表这些候选能力已经进入稳定实现。

当前稳定规范与本文目标存在以下已知差异：

| 主题 | 当前稳定 v1 | 本文候选目标 | 进入稳定规范的条件 |
|---|---|---|---|
| volatility | Cache Planner 仍保存自动检测 metadata | 删除正文启发式 `Volatility Detector`，改用显式 stability | 同步 Level 2、Level 3、代码和测试 |
| Provider cache hint | Planner 只保存计划，`hints_applied=false` | 保持 v1 行为；未来 wire hint 另行决策 | 新 Level 2 数据流和 Adapter 合同 |
| Processed Context | 使用 Context Projection、Budget Plan 和 `context_projection_digest` | 增加明确的不可变内部视图 | 证明不改变当前 Context 与 retry/fallback 合同 |
| Context Strategy | 当前四层 Projection 是本地确定性转换 | 只保留本地、同步、无外部 I/O 的 Strategy Port | 独立合同测试和 Differential Benchmark |
| fallback | 固定来源 Projection、Budget 和 Manifest，只重建目标 Profile/Request/Cache metadata | 同一 Frozen Sampling Round 为目标 Profile 生成 sibling Prepared Model Attempt 和 Processed Context | 修改 Level 2、Level 3、`CONTEXT.md`、实现和故障测试 |
| Request digest | `input_digest` 保存含完整 Profile 的 `request_fingerprint` | 保留现有摘要，并增加 `provider_request_digest` 与 `preparation_digest` | 新 Level 3 metadata、Schema、实现和合同测试 |
| Tool order | Runtime/Store 按 `kind + capability_id + definition_version` 排序 | Attempt Schema Manifest 拥有 canonical order，Materializer 只保序 | 固定 Resolver 合同并迁移排序测试 |

本文只优化候选设计。它不把上述目标直接写成已交付能力。

## 2. 决策摘要

### 2.1 内容类型压缩

Lens 的目标 v1 不实现针对 JSON、Log、Diff、Code、pytest、grep、HTML、CSV 或 YAML 的专用压缩器。

Lens 保留通用的 Context Processing Strategy Port。未来的压缩算法可以实现该 Port，但必须经过单独的差分评测和 Level 2 决策。

目标 v1 的 Context Processing Strategy 不根据内容类型改变模型语义，也不在 Provider 请求已经完成后修改模型输入。

### 2.2 Volatility Detector

Lens 的目标 v1 不实现基于内容扫描的 `Volatility Detector`。

系统不得通过正则表达式或启发式自动检测时间戳、UUID、JWT、Hash、随机 ID 或其他动态值，再决定 Cache 资格。

Context Segment 的稳定性必须由 Context Compiler、Model Harness Profile、Runtime Schema 或用户配置显式声明。

如果系统没有稳定性声明，系统不得猜测。系统必须把该 Segment 标记为 `unknown`，并按保守的 Cache Policy 处理。

Prefix fingerprint 仍然可以检测实际内容变化。Fingerprint 只回答“内容是否变化”，不回答“内容是否应该被认为是易变内容”。

### 2.3 Context 不可变

Context Processing 具有明确的完成边界：

```text
Context Source View
    → Frozen Sampling Round
    → Target Model/Profile Selection
    → Context Selection
    → Context Override
    → Context Projection
    → Budget Plan
    → Provider-neutral Segments
    → Processed Context Ready
```

当系统产生 `Processed Context Ready` 后，该 Context 视图不可变。

Harness 不得为了提高 Cache 命中率而执行以下操作：

- 修改已经处理的 Context 正文；
- 重新排序已经处理的 Segment；
- 把动态内容移动到其他位置；
- 删除已处理内容；
- 合并已处理内容；
- 插入新的系统内容；
- 用摘要替换已经完成处理的正文；
- 为了 Cache 命中而从同一来源生成语义不同的 Prompt。

Provider Adapter、Cache Planner、Plugin Hook 和 RuntimeEvent 都不得修改 `Processed Context`。

用户显式编辑源 Context 时，系统必须创建新的 Context revision，并重新构建新的 Processed Context。用户编辑代表用户主动接受这次 Cache 命中率变化。

Harness 可以从同一个 Frozen Sampling Round 为不同目标 Profile 生成新的 sibling Processed Context。该行为不修改旧 Context、不创建新 Context revision，也不得替换已经完成的 Processed Context。它只产生新的不可变派生对象。

## 3. 术语

### 3.1 Context Source View

`Context Source View` 是 Context Builder 在一次处理开始时读取的持久化事实视图。它是 [CONTEXT.md](../../../CONTEXT.md) 中 Frozen Sampling Round 的 Context 来源部分，不是独立的持久化实体。

它至少绑定以下值：

- `session_id`；
- `context_revision`；
- `context_high_water`；
- 有效 Compaction 边界；
- ContextOverride 摘要；
- 本轮已经固定的 Pending 输入和高水位；
- ContextItem、Message、Result 和 Artifact 来源摘要。

Context Source View 不包含目标 Model Harness Profile。后续 Canonical State 的变化不得修改该 View。

### 3.2 Context Processing

`Context Processing` 是从 Context Source View 生成 Processed Context 的本地处理过程。

Context Processing 可以执行已批准的 Context Projection、预算计算和显式 Strategy。它不得调用模型、网络、Worker 或 Plugin Hook。

### 3.3 Frozen Sampling Round

`Frozen Sampling Round` 是 retry/fallback 共用的进程内 Provider-neutral 来源快照。它固定：

- Context Source View；
- Context revision 和 high water；
- Attempt Schema Manifest；
- 本轮 Pending 输入；
- 配置快照；
- Provider retry/fallback 计划。

Frozen Sampling Round 只冻结输入，不包含目标 Model Harness Profile、Context Projection、Context Budget Plan、Processed Context、Tool Materialization、Cache Plan 或 Frozen Provider Request。它没有数据库表、持久 ID、状态机或重启恢复语义。

Runtime 为每个目标模型单独选择 Model Harness Profile。`fallback` 必须复用同一 Frozen Sampling Round，但可以为目标模型生成独立的 Prepared Model Attempt。进程重启后不得从 metadata 重建该 Round。

### 3.4 Prepared Model Attempt

`Prepared Model Attempt` 是从一个 Frozen Sampling Round 为一个目标 Model Reference/Profile 派生的不可变 preparation package。它包含：

- 目标 Model Reference 和 Model Harness Profile；
- Context Projection 和 Context Budget Plan；
- Context Processing Strategy 结果和 Processed Context；
- Tool Materialization；
- Provider-neutral Request 和 Frozen Provider Request；
- Cache Plan、Prefix Manifest 和 preparation diagnostics；
- `request_fingerprint`、`provider_request_digest`、`profile_digest` 和 `preparation_digest`。

Prepared Model Attempt 不是 Canonical State，也不是新的 ModelAttempt 实体。每次 Provider 请求仍创建独立 ModelAttempt。多个 `provider_retry` ModelAttempt 可以在同一进程内复用同一个 Prepared Model Attempt。每个 `fallback` ModelAttempt 使用从同一 Frozen Sampling Round 生成的 sibling Prepared Model Attempt。

### 3.5 Processed Context

`Processed Context` 是 Context Processing 完成后的不可变结果。

它包含：

- 目标 Model Reference 和 `profile_digest` 引用；
- Provider-neutral Segment；
- Segment 的来源对象 ID；
- Segment 的来源版本；
- Segment 的稳定顺序；
- Segment 的摘要和 digest；
- Budget Plan；
- Projection Decision；
- Context Processing Strategy 版本；
- Processed Context digest。该 digest 持久化到现有 ModelAttempt `context_projection_digest` 字段。

`context_projection_digest` 只覆盖有序 Provider-neutral Segment 和来源映射。Context Budget Plan 使用现有 `context_budget_plan_json` 保存。完整 Frozen Provider Request 继续使用 `input_digest` 保存 `request_fingerprint`。三者分别证明本次 preparation 的投影、预算和完整 Lens 冻结对象。

Processed Context 不包含 Tool Schema、完整 Model Harness Profile 或 Transport Envelope。Model Compiler 必须把 Processed Context 与 Tool Materialization、目标 Profile、Model Reference 和 sampling settings 组合成 Provider-neutral Request。该编译不得改写已经完成的 Processed Context。

### 3.6 Tool Materialization

Attempt Schema Manifest 必须拥有 canonical tool order。当前 v1 的 order key 是 `kind + capability_id + definition_version`。候选 Capability Resolver 可以在显式版本化合同下加入 Tool priority、grouping 或模型呈现策略。

`Tool Materialization` 从 Frozen Sampling Round 的 Attempt Schema Manifest 生成本次请求实际使用的 `tools` 和 capability instructions。它必须保留 Manifest 顺序，不得自行再次排序，并生成 `schema_manifest_digest` 与 `tool_order_digest`。

Provider-visible fingerprint 必须包含 Provider 可见的 Tool Schema 和顺序。`request_fingerprint` 必须覆盖完整 `tools` 输入。

### 3.7 Frozen Provider Request

`Frozen Provider Request` 是 Model Compiler 根据 Processed Context、Tool Materialization、Profile、Model Reference 和 sampling settings 生成的不可变模型请求。它包含 `system`、`prompt`、`tools`、Profile、Model Reference 和 sampling settings。

Profile 只定义 Model-visible Semantic Policy，例如 reasoning state round-trip、Tool Result 顺序、thinking continuation、Prompt 结构和 effort 约束。Provider Adapter 负责把这些语义映射为 `reasoning_content`、`cache_control` 或 Provider block 等具体 wire 字段。Profile 不得固定 wire 字段名；Adapter 也不得改变 Profile 语义。

Provider retry 必须复用同一个 Prepared Model Attempt 和 Frozen Provider Request。Fallback 使用同一个 Frozen Sampling Round 为目标模型选择 Profile，并创建 sibling Prepared Model Attempt、Processed Context、Provider-neutral Request 与 Frozen Provider Request。Fallback 必须复用固定的 Context Source View、Pending 输入、Attempt Schema Manifest 和配置快照，但可以按目标 Profile 重新计算 Projection、Budget 和 Strategy。它不得重新读取当前 Context，也不得修改来源 Attempt 的任何派生对象。

Reactive Compaction 提交新的 Context 后，必须使用新的 Context Source View、Frozen Sampling Round 和 Processed Context。

### 3.8 Digest 边界

为兼容当前稳定合同，本设计保留以下含义：

- `request_fingerprint` 覆盖完整 Frozen Provider Request，包括完整 Profile；
- ModelAttempt `input_digest` 继续保存该 `request_fingerprint`；
- `profile_digest` 覆盖完整 Model Harness Profile。

候选目标增加：

- `provider_request_digest`：覆盖模型实际接收的语义输入，包括 Model Reference、`system`、`messages|prompt`、`tools`、Tool choice、reasoning state、response schema、sampling 和 Provider-visible options；
- `preparation_digest`：覆盖 Frozen Sampling Round 来源摘要、`profile_digest`、Compiler 版本、Schema Manifest、Tool order、`context_projection_digest`、Budget Plan digest、Strategy 版本、`provider_request_digest` 和 `request_fingerprint`。

Profile 中没有改变模型实际语义输入的诊断或 Cache Policy 字段可以改变 `request_fingerprint` 和 `profile_digest`，但不得改变 `provider_request_digest`。该差异是预期行为：前者证明 Lens 冻结对象，后者证明模型语义输入。

新增两个 digest 当前没有稳定 Schema 字段。实现前必须决定放入 `provider_cache_json`、新的 preparation metadata，或新增列；该决定必须同步 Level 3、migration 和合同测试。

全部 digest 必须使用版本化 canonical serialization 计算。实现不得用未分隔字符串拼接，也不得让对象遍历顺序、运行时版本或非模型语义 Transport Envelope 隐式改变摘要。

### 3.9 Transport Envelope

`Transport Envelope` 是 Provider Adapter 每次派发时构造的传输字段。它可以包含 Authorization、临时凭据、request/trace ID、deadline、连接头和 AbortSignal。

Transport Envelope 不属于 Frozen Provider Request，也不进入 `request_fingerprint`。Provider retry 可以刷新凭据并重建 Envelope，但不得改变 Frozen Provider Request。

### 3.10 User Context Edit

`User Context Edit` 是用户通过明确 Route 或客户端操作修改 Message、ContextOverride、可见性或排序的操作。

User Context Edit 必须：

- 通过 Store Command 提交；
- 检查 expected `context_revision`；
- 递增 `context_revision`；
- 使受影响的后续 Processed Context 失效；
- 允许重新计算 Provider-visible fingerprint；
- 不要求保留原 Cache 命中率。

Harness 的自动 Projection、Cache Planner、Compaction、Plugin Hook 和 RuntimeEvent 都不是 User Context Edit。

## 4. 总体数据流

```mermaid
flowchart TB
    State["SQLite Canonical State"] --> Source["Context Source View"]
    Source --> Round["Frozen Sampling Round"]
    Round --> Profile["Select Target Model and Profile"]
    Profile --> Select["Context Selection"]
    Select --> Override["ContextOverride"]
    Override --> Projection["Target-specific Projection"]
    Projection --> Budget["Target-specific Context Budget Plan"]
    Budget --> Strategy["Reserved Context Processing Strategy Port"]
    Strategy --> Ready["Processed Context Ready"]
    Round --> Manifest["Attempt Schema Manifest"]
    Manifest --> Tools["Order-preserving Tool Materialization"]
    Ready --> Compile["Model Compiler"]
    Tools --> Compile
    Profile --> Compile
    Compile --> Request["Frozen Provider Request"]
    Request --> Segments["Fixed Provider-visible Segments"]
    Segments --> Cache["Cache Planner preflight metadata"]
    Cache --> Prepared["Prepared Model Attempt"]
    Prepared --> Attempt["ModelAttempt metadata"]
    Prepared --> Provider["Provider Adapter"]
    Envelope["Per-dispatch Transport Envelope"] --> Provider
    Provider --> Usage["Reliable Provider cache usage"]
    Usage --> Attempt
    Round --> FallbackProfile["Select Fallback Model and Profile"]
    FallbackProfile --> Sibling["Repeat target-specific preparation\nSibling Prepared Model Attempt"]
    User["Explicit User Edit"] --> Revision["New Context Revision"]
    Revision --> State
```

v1 的 Cache Plan 不回流到 Frozen Provider Request。`hints_applied=false`。因此，Cache Planner 可以在 Request 冻结后读取固定 Segment，而不会产生时序矛盾。

未来启用 Provider wire hint 前，Level 2 必须先定义新的冻结边界。候选顺序是 `Provider-neutral Request → Cache Plan → Provider hint mapping → Frozen Provider Request`。该顺序不得允许 Planner 修改 Processed Context 或模型语义。

### 4.1 处理阶段

系统必须按以下阶段处理 Context：

1. 读取 Context Source View。
2. 固定 Context 来源、高水位、Pending 输入、Attempt Schema Manifest、配置和 Routing/Fallback Plan，形成 Frozen Sampling Round。
3. 选择目标 Model Reference 和 Model Harness Profile。
4. 选择有效 Context 范围。
5. 应用来源摘要匹配的 ContextOverride。
6. 按目标 Profile 执行结构化 Context Projection。
7. 按目标 Context Window、输出预留和 Profile 生成 Context Budget Plan。
8. 调用已启用的 Context Processing Strategy。
9. 计算 Provider-neutral Segment 和来源映射。
10. 计算 Processed Context digest，并映射到 `context_projection_digest`。
11. 标记 `Processed Context Ready`。
12. 按 Attempt Schema Manifest 的 canonical order 生成 Tool Materialization。
13. 生成 Provider-neutral Request 并冻结 Frozen Provider Request。
14. 计算 `request_fingerprint`、`provider_request_digest`、`profile_digest` 和 `preparation_digest`。
15. 让 Cache Planner 读取固定的 Provider-visible Segment。
16. 完成 Prepared Model Attempt，并保存 ModelAttempt preparation metadata。
17. 使用独立 Transport Envelope 派发 Provider Request。
18. Provider 完成后，把可靠 cache usage 追加到 Attempt 诊断。

Cache Planner 不得回到第 5-10 步修改 Context。Fallback 必须从第 3 步进入新的 target-specific preparation，不得从第 1 步重新读取 Canonical State。

### 4.2 完成边界

Context Processing 在以下数据全部完成后进入 `Processed Context Ready`：

- Context Source View；
- 目标 Model Reference、Profile 和 Context Policy；
- ContextOverride；
- 四层结构化 Projection；
- Budget Plan；
- 所有启用的 Context Processing Strategy；
- Provider-neutral Segment；
- 来源映射；
- Segment digest；
- Processed Context digest，也就是 ModelAttempt 的 `context_projection_digest` 来源。

如果任一必需阶段失败，系统不得产生部分完成的 Processed Context。系统可以按既定的降级规则使用失败前的结果，但必须把降级结果作为新的、完整的 Processed Context 完成一次封存。

Prepared Model Attempt 只有在 Processed Context、Tool Materialization、Frozen Provider Request、全部必需 digest 和 Cache Plan 都完成后才进入 Ready。任何部分对象都不得派发给 Provider。

## 5. Context Processing Strategy Port

### 5.1 Port 目标

该 Port 为未来压缩、引用化或其他 Context 处理保留空间。

目标 v1 不提供内容类型压缩实现。本文只定义 Port 的候选边界和验证要求。

### 5.2 输入

Strategy 输入必须包含只读结构：

- Context Source View；
- 上一阶段的完整 Context Projection；
- Context Budget Plan；
- Model Harness Profile 的 Context Policy；
- Tokenizer 可用性和摘要；
- Strategy 配置；
- 已有 Projection Decision；
- 运行时的 `strategy_version`。

Runtime 必须在调用 Strategy 前物化所需的 Result、Artifact 或其他对象内容。Strategy 输入必须带对象 ID、版本和 digest。Strategy 不得直接读取 SQLite、文件、Object Store 或其他 Port。

### 5.3 输出

Strategy 输出必须包含：

- 完整的 Provider-neutral Segment 列表；
- 每个 Segment 的 source ID；
- 每个 Segment 的 source version；
- Segment ordinal；
- 处理原因；
- 被省略或替换的范围；
- Artifact 或 Object Reference；
- token/byte 估计；
- Strategy ID 和版本；
- 输入 digest；
- 输出 digest；
- 诊断。

输出必须通过 Schema 校验。输出通过校验后，Kernel 才能创建 Processed Context。

### 5.4 不可变要求

Strategy 不得修改输入对象。

Strategy 不得删除 Canonical State 中的 Message、Result、Artifact 或 ContextItem。

Strategy 不得在 Processed Context Ready 之后继续运行。

Strategy 不得依赖 Provider Cache 是否命中。

Strategy 不得为了 Cache 命中率而改变已经确定的 Segment 顺序。

Strategy 失败时，Kernel 必须执行已声明的 `fail-open-to-valid-baseline` 路径。Kernel 不得静默使用不完整输出。

降级基线必须是 Strategy 之前的完整投影，并且必须重新通过以下硬约束：

- 目标模型 Context Window；
- 必需 System Prompt、Pending 输入和 Capability Schema；
- 输出预留与安全余量；
- TurnGroup、Tool Result 和 Provider 协议完整性；
- Profile 声明的必需语义。

基线满足全部硬约束时，Runtime 可以封存该基线为新的完整 Processed Context，并记录降级诊断。基线不满足任一硬约束时，Attempt preparation 必须 fail-closed，不得把已知过长或不完整的请求发送给 Provider。

### 5.5 未来实现的准入条件

未来增加压缩 Strategy 时，必须先回答以下问题：

1. 它是否改变模型语义？
2. 它是否保留原始事实和来源映射？
3. 它是否可以确定性重建？
4. 它是否会改变 Provider-visible Prefix？
5. 它能否在不调用模型、网络、Worker、Plugin Hook 或其他外部服务的条件下完成？
6. 它失败时能否使用上一级完整 Context？
7. 它是否需要新的数据库对象？
8. 它是否会影响 Context revision？
9. 它是否会造成跨 Task 或跨 Agent 引用？
10. 它是否通过 Differential Benchmark 证明收益？
11. 上一级完整 Context 如何证明满足目标模型的全部硬约束？

如果候选需要模型或网络，它不符合 Context Processing Strategy Port。该能力必须使用显式 Runtime operation、普通 ModelAttempt、Result/Artifact 和失败合同，并先取得新的 Level 2 决策。

## 6. 内容类型压缩范围

### 6.1 v1 不实现的内容

以下内容类型压缩器不属于当前实现：

- JSON 结构压缩；
- Log 聚类或日志摘要；
- Diff 专用压缩；
- Code 专用压缩；
- pytest 或测试结果专用压缩；
- grep 或搜索结果专用压缩；
- HTML 专用压缩；
- CSV 或表格专用压缩；
- YAML 或配置专用压缩；
- 基于内容类型自动选择压缩算法。

系统不得因为这些内容类型被识别出来，就自动改变其模型可见正文。

### 6.2 当前允许的处理

当前架构可以继续使用已经定义的结构化 Context Projection，例如：

- Tool Result Budget；
- `snip`；
- `microcompact`；
- Context Collapse。

这些处理必须继续遵守 Level 2 的来源映射、TurnGroup、错误、`outcome_unknown` 和 Artifact 引用规则。

它们不属于内容类型压缩器。它们只执行已经定义的结构化预算和 Context 规则。

### 6.3 未来扩展位置

未来压缩实现只能接入 Context Processing Strategy Port。

未来实现不得：

- 直接修改 Context Builder 的事实读取逻辑；
- 直接修改 Store 中的 Result 或 Artifact；
- 在 Cache Planner 中偷偷压缩正文；
- 在 Provider Adapter 中修改模型输入；
- 在 Hook 中追加不可追踪的摘要；
- 通过改变 Cache 命中率隐式改变业务行为。

## 7. Segment Stability Policy

### 7.1 显式声明

每个 Provider-visible Segment 必须带有显式稳定性声明：

```text
stable
dynamic
unknown
```

声明来源必须是以下来源之一：

- Context Compiler 的固定 Segment 规则；
- Model Harness Profile；
- Runtime Schema 中的显式字段定义；
- 用户配置的稳定性规则。

Provider Adapter Manifest 不得声明 Context Segment 的语义稳定性。它只声明：

- `cache_mode=none|pure_prefix|explicit_breakpoint|multi_breakpoint|segment`；
- 参与缓存键的 Provider-visible component；
- `maximum_breakpoints`；
- wire hint 支持；
- cache usage 是否可靠。

### 7.2 稳定性含义

`stable` 表示系统预计相同来源和版本可以保持相同内容。它不是 Provider 已经命中 Cache 的证明。

`dynamic` 表示该 Segment 的内容预期会随 Round、Pending 输入、运行环境或其他明确来源变化。它通常不应成为稳定 Prefix 的一部分。

`unknown` 表示系统没有足够信息判断稳定性。系统不得自行扫描正文。系统必须使用保守的 Cache Policy，并记录 `stability=unknown`。

稳定性是 Segment 的属性。Prefix 可达性是有序请求的属性。两者不得合并为一个布尔值。

### 7.3 不实现 Volatility Detector

Lens 目标 v1 不实现以下机制：

- UUID 正则检测；
- 时间戳正则检测；
- JWT 检测；
- Hash 检测；
- 随机 ID 检测；
- 基于正文变化频率的自动分类；
- 基于历史命中率的自动重分类；
- 自动把已处理正文移动到 Dynamic Tail。

Fingerprint 可以比较 Segment 是否发生变化。Fingerprint 不得改变 Segment 的稳定性声明。

### 7.4 Prefix Barrier

对于 `cache_mode=pure_prefix|explicit_breakpoint`，第一个 `dynamic|unknown|ineligible` Segment 构成 Prefix Barrier。Barrier 之前的连续合格前缀可以参与 Cache Plan。Barrier 之后的 Segment 即使自身为 `stable`，也必须记录 `prefix_reachable=false`，不能计入该前缀的 Cache Coverage。

示例：

```text
stable A   → eligible
stable B   → eligible
dynamic C  → BARRIER
stable D   → stable, but prefix_reachable=false
stable E   → stable, but prefix_reachable=false
```

Provider 支持独立 Segment Cache 时，Planner 可以按 Adapter capability 使用其他可达性规则。规则必须显式、确定且版本化。

### 7.5 未知稳定性处理

当 Segment 为 `unknown` 时，Cache Planner 必须：

1. 保留原 Segment 内容。
2. 保留原 Segment 顺序。
3. 不为该 Segment 生成稳定 Cache breakpoint。
4. 保存 `stability=unknown` metadata。
5. 不运行正文检测。
6. 不修改后续 Processed Context。
7. 对纯 Prefix Cache 把该 Segment 作为 Prefix Barrier。

v1 对 `unknown` 使用固定保守策略：保留正文，只记录 fingerprint，不为该 Segment 或其后缀生成 breakpoint，不发送 wire hint。Provider Adapter 不得覆盖该语义规则。

## 8. Processed Context 不可变合同

### 8.1 不可变对象

以下对象在完成后必须视为不可变：

- Prepared Model Attempt；
- Processed Context；
- Provider-neutral Segment；
- `context_projection_digest`；
- Frozen Provider Request；
- `request_fingerprint`；
- `provider_request_digest`；
- `profile_digest`；
- `preparation_digest`；
- Prefix Manifest；
- Provider-visible fingerprint；
- Projection Decision 的已使用版本。

内存对象必须使用深复制或深冻结。Store 中的 metadata 必须使用 digest 和 revision 检查来源。

### 8.2 Harness 不得主动改变

以下事件不得修改已经完成的 Processed Context：

- Cache Planner 发现 Cache miss；
- Provider Adapter 返回 Cache usage；
- Provider Adapter 发现 wire 格式差异；
- RuntimeEvent 发布；
- 日志或 Trace 写入；
- Plugin Hook 触发；
- 新的 PendingMessage 到达；
- 配置热加载；
- Capability Catalog 变化；
- 后续 Call 完成；
- Provider retry 发生。

这些事件只能影响新的处理 Round，不能回写旧的 Processed Context。

### 8.3 Retry、Fallback 和 Reactive Compaction

#### `provider_retry`

`provider_retry` 为每次 Provider 请求创建新的 ModelAttempt，但必须在进程内复用同一个 Prepared Model Attempt。以下数据必须逐字不变：

- Processed Context；
- Model Harness Profile；
- Provider-neutral Request；
- Provider-specific settings；
- Frozen Provider Request；
- Prefix Manifest；
- Provider-visible fingerprint；
- Cache Plan；
- `request_fingerprint`、`provider_request_digest`、`profile_digest` 和 `preparation_digest`。

Retry 不得吸收其间新增的 Context、PendingMessage、Capability Load 或配置变化。

Authorization、临时凭据、request/trace ID、deadline、连接头和 AbortSignal 属于 Transport Envelope。Provider Adapter 可以在 retry 时重建这些字段。

#### `fallback`

`fallback` 必须复用原来的 Frozen Sampling Round。它必须保持 Context Source View、Context revision/高水位、Pending 输入、Attempt Schema Manifest、配置快照和 Routing/Fallback Plan 不变。

目标 Model Harness Profile 可以不同。Fallback 必须从固定来源为目标模型创建 sibling Prepared Model Attempt，并可以重新生成 Context Projection、Context Budget Plan、Context Strategy 结果、Processed Context、Tool Materialization、Provider-neutral Request、Frozen Provider Request、Prefix Manifest 和 Cache Plan。Tool Materialization 的内容和 canonical order 仍来自同一个固定 Attempt Schema Manifest。

Fallback 不得修改原 Attempt 的 Processed Context 或其他派生对象。目标 sibling 必须拥有自己的 `context_projection_digest`、Budget Plan、`request_fingerprint`、`provider_request_digest`、`profile_digest`、`preparation_digest`、Prefix Manifest 和 Cache metadata。它不得重新读取当前 Context、PendingMessage、Loaded Capabilities 或配置。

当前 Level 2、Level 3 和 Runtime 实现固定来源 Projection 与 Budget，只为目标 Profile 重建 Request。上述 model-aware fallback 是本文采用的新目标，不是当前 v1 行为。进入实现前必须先修改稳定规范、Store metadata、Runtime preparation 顺序和 fallback 故障测试。

#### Reactive Compaction

Reactive Compaction 提交新的 Compaction ContextItem 后，Context revision 和 Context high water 会变化。

Runtime 必须创建新的 Context Source View、Frozen Sampling Round、Processed Context 和 ModelAttempt。旧 Context 和旧 Processed Context 保持不变。

### 8.4 Recovery

v1 不持久化完整 Frozen Sampling Round、Prepared Model Attempt 或 Frozen Provider Request，也不恢复 in-flight Model sampling。

进程退出或连接丢失后，Recovery 必须遵守当前稳定合同：

- `PREPARED|STREAMING` ModelAttempt 进入 `INTERRUPTED`；
- Provider 是否完成和最终成本保持 unknown，不得从 partial stream 推断；如果后续增加字段，应使用 metadata-only `provider_outcome=unknown` 和 `cost_outcome=unknown`；
- 未形成完整 Tool block 的内容不得创建 Call；
- partial text/thinking 按 Level 2 保存为 `incomplete=true` 的 Assistant Message；
- 已派发 Call 形成 `outcome=interrupted` Result，并在不能确认副作用时设置 `outcome_unknown=true`；
- 存在 Call 时追加 Failed Attempt Side-Effect Ledger；
- 系统不得自动恢复、retry 或 fallback 旧 Attempt。

后续只有新的用户 Message、稳定规范明确允许的显式 retry Route，或其他合法新 Run 入口可以从 Canonical State 创建新 Frozen Sampling Round。该 Round 是新工作，不是旧 Round 的 exact resume。

未来如果要 exact retry，必须把完整冻结 payload 写入受控 Artifact Store，并在 SQLite 保存 object reference 和 digest。该方案必须另行定义 secret redaction、加密、保留期、成本结果未知、Provider 幂等性和重复副作用边界。本文不授权该能力。

### 8.5 用户编辑

用户编辑是唯一可以主动修改 Context 来源正文、可见性或顺序语义的入口。新的 `initial` Sampling Round 可以因 Profile 或 Strategy version 变化而从当前来源生成新派生视图。Fallback 可以从固定 Frozen Sampling Round 生成目标 Profile 专属 sibling Processed Context。两条路径都不能修改旧来源或旧 Processed Context。

用户编辑后：

1. Store 提交新的 Context revision。
2. 系统定位首个受影响的 Context 来源。
3. 该来源之后的旧 Processed Context 和 Cache metadata 不再用于新的 Provider Request。
4. 系统重新生成新的 Context Source View。
5. 系统重新执行 Context Processing。
6. 系统重新计算 Provider-visible fingerprint。
7. 用户接受可能的 Cache 命中率下降。

用户编辑不得触发对旧 ModelAttempt、旧 Result 或旧 Artifact 的回写。

### 8.6 追加新 Context

新 Message、Result、Artifact 或 Compaction 是新的 Canonical State 输入。

新输入不会修改已经完成的旧 Processed Context。下一次 ModelAttempt 可以从新的 Context Source View 生成新的 Processed Context。

如果稳定前缀没有改变，新的 Provider-visible Prefix 可以继续使用相同的 Prefix digest。该复用来自新的处理结果与旧 Segment 的内容一致，不来自 Harness 对旧 Processed Context 的修改。

## 9. Cache Planner 合同

### 9.1 输入

Cache Planner 只读取：

- Frozen Provider Request 对应的完整、有序 Provider-visible Segment；
- Segment 稳定性声明；
- Model Harness Profile 的 Cache Policy；
- Provider Adapter 的 Cache Capability；
- 上一已完成 Attempt 的 Prefix Manifest；
- 上一已完成 Attempt 的可靠 Provider cache usage。

Cache Planner 不读取或修改 Canonical State。Cache Planner 不调用 Context Strategy。

Provider-visible Segment 必须覆盖 `system`、`messages` 和 `tools`。Tool choice、Structured Output Schema 或 reasoning configuration 参与 Provider cache key 时，Adapter capability 必须声明这些 component。Planner 必须纳入 fingerprint，或把计划标记为 `indeterminate|unsupported`。

### 9.2 输出

Cache Planner 只输出 metadata：

- `provider_visible_fingerprint`；
- `provider_visible_fingerprint_version`；
- Prefix Manifest；
- 首个 Prefix divergence；
- Segment 稳定性声明；
- Prefix Barrier 或等价的 `prefix_reachable` 状态；
- Cache eligibility；
- breakpoint 计划；
- 诊断；
- `hints_applied`。

Cache Planner 不输出新的 Prompt 正文。Cache Planner 不输出替换后的 Segment。v1 固定输出 `hints_applied=false`。

### 9.3 Preflight Plan 与 Postflight Usage

Cache Planner 在 Provider 派发前生成 Cache Plan。该 Plan 只能使用上一已完成 Attempt 的可靠 usage。当前 Attempt 的 cache usage 在 Provider 完成后才可用，不能回流为同一 Attempt 的 Planner 输入。

Provider Adapter 在 postflight 阶段解析当前 Attempt 的 cache usage。只有 Provider 明确声明可靠的值才可以写入 ModelAttempt `provider_cache_json`。缺失、部分或估算值必须保持 `unknown|null`。

Cache Plan 与 postflight usage 可以保存在同一 `provider_cache_json`，但必须使用不同字段和写入阶段。追加 usage 不得修改 Prefix Manifest、fingerprint、breakpoint 计划、Frozen Provider Request 或业务状态。

### 9.4 Prefix Divergence

Prefix divergence 只比较相邻 Attempt 的固定 Segment：

```text
segment_added
segment_removed
segment_identity_changed
content_changed
cache_eligibility_changed
```

当用户编辑 Context 时，`content_changed` 可以出现。用户编辑已经授权该变化，不得为了消除 divergence 而恢复旧内容。

当 Cache Planner 发现 divergence 时，它只能记录诊断和计算新的 metadata。它不得修改 Processed Context。

### 9.5 Cache 失败

以下情况不得改变模型语义：

- Cache Planner 失败；
- Provider 不支持 Cache；
- Provider Cache miss；
- Provider Cache usage 缺失；
- Cache breakpoint 不可用；
- Prefix divergence；
- `stability=unknown`；
- Provider Cache Adapter 失败。

系统可以降级为没有 wire hint 的同一个 Frozen Provider Request。系统不得为了 Cache 重新编译或修改已经完成的 Processed Context。

### 9.6 Provider wire hint 准入

v1 不应用 Provider wire hint。未来启用前必须先在 Level 2 中固定以下顺序：

```text
Processed Context + Tool Materialization + Profile + sampling
    → Provider-neutral Request
    → Cache Plan
    → Provider-specific hint mapping
    → Frozen Provider Request
    → per-dispatch Transport Envelope
```

该设计必须证明启用和禁用 hint 时的模型可见语义相同。Planner、Adapter 或 Provider 拒绝 hint 时，Runtime 必须使用同一个 Provider-neutral Request 重新生成无 hint 的 Frozen Provider Request，或在派发前降级。它不得回写 Processed Context。具体失败路径必须在新 Level 2 决策中固定，本文不授权实现。

## 10. 研发实现准备

### 10.1 建议的 Port

以下 Port 只作为候选接口。实现前必须通过 TypeScript Contract Test 验证。

```ts
interface ContextProcessingStrategy {
  readonly id: string
  readonly version: string
  process(input: Readonly<ContextProcessingInput>): ContextProcessingOutput
}

interface ContextProcessingInput {
  readonly sourceView: Readonly<ContextSourceView>
  readonly projection: Readonly<ProviderNeutralSegment[]>
  readonly budgetPlan: Readonly<ContextBudgetPlan>
  readonly modelReference: string
  readonly profileDigest: string
  readonly contextPolicy: Readonly<ModelContextPolicy>
  readonly materializedObjects: readonly Readonly<MaterializedContextObject>[]
}

interface ContextProcessingOutput {
  readonly segments: readonly ProviderNeutralSegment[]
  readonly sourceMap: readonly ContextSourceMapEntry[]
  readonly strategyId: string
  readonly strategyVersion: string
  readonly inputDigest: string
  readonly outputDigest: string
  readonly diagnostics: readonly ContextDiagnostic[]
}

interface ToolMaterialization {
  readonly schemaManifestDigest: string
  readonly tools: readonly ProviderNeutralToolSchema[]
  readonly instructions: readonly ProviderNeutralInstruction[]
  readonly toolOrderDigest: string
}

interface ModelRequestBuildInput {
  readonly processedContext: Readonly<ProcessedContext>
  readonly toolMaterialization: Readonly<ToolMaterialization>
  readonly profile: Readonly<ModelHarnessProfile>
  readonly modelReference: string
  readonly samplingSettings: Readonly<ProviderNeutralSamplingSettings>
}

interface PreparationDigests {
  readonly requestFingerprint: string
  readonly providerRequestDigest: string
  readonly profileDigest: string
  readonly preparationDigest: string
}

interface PreparedModelAttempt {
  readonly sourceRoundDigest: string
  readonly modelReference: string
  readonly profile: Readonly<ModelHarnessProfile>
  readonly processedContext: Readonly<ProcessedContext>
  readonly contextBudgetPlan: Readonly<ContextBudgetPlan>
  readonly toolMaterialization: Readonly<ToolMaterialization>
  readonly frozenRequest: Readonly<FrozenProviderRequest>
  readonly cachePlan: Readonly<CachePlan>
  readonly digests: Readonly<PreparationDigests>
}

interface CachePlanner {
  plan(input: Readonly<CachePlanningInput>): Readonly<CachePlan>
}

interface CachePlanningInput {
  readonly providerVisibleSegments: readonly Readonly<ProviderVisibleSegment>[]
  readonly cachePolicy: Readonly<ModelCachePolicy>
  readonly providerCapabilities: Readonly<ProviderCacheCapabilities>
  readonly previousManifest: readonly PromptPrefixManifestEntry[]
  readonly previousReliableUsage: Readonly<ProviderCacheUsage> | null
}
```

上述接口不允许 Strategy 或 Planner 修改输入。Context Processing Strategy 保持同步纯函数。Runtime 必须在调用前完成对象读取。Attempt Schema Manifest 的输入数组已经是 canonical order；Tool Materialization 必须保序映射。具体字段名称需要与当前 contracts 和 Level 3 设计统一后再实施。

### 10.2 迁移步骤

后续实现必须按以下顺序执行：

1. 记录当前 Context Build、Prefix Manifest 和 Frozen Request 的基线。
2. 先更新 Level 2、Level 3 和 `CONTEXT.md`，把 fallback 从“固定 Projection/Budget”改为“固定 Frozen Round 来源、目标 Profile 专属 preparation”。
3. 增加 Frozen Sampling Round 的 input-only 内部类型，不建立持久化 Round 实体。
4. 增加 Prepared Model Attempt 和 Processed Context 的内部类型，并把 Processed Context digest 映射到 ModelAttempt `context_projection_digest`。
5. 把 Profile 选择移动到 Projection、Budget 和 Context Strategy 之前。
6. 把现有 Context Projection 输出包装为 target-specific Processed Context。
7. 让 Attempt Schema Manifest 生成 canonical tool order，并把 Tool Materialization 改为保序映射。
8. 保留 `input_digest/request_fingerprint`，增加候选 `provider_request_digest`、`profile_digest` 和 `preparation_digest` metadata。
9. 让 Cache Planner 只读取完整 Provider-visible Segment，不只读取 Context 正文。
10. 删除自动内容扫描的 volatility 逻辑。
11. 把 Segment 稳定性改为显式声明，并增加 Prefix Barrier。
12. 分开 preflight Cache Plan 与 postflight Provider cache usage。
13. 增加 Prepared Model Attempt 与 Processed Context 深冻结和 mutation test。
14. 增加 User Context Edit 的 Cache invalidation test。
15. 增加 retry 同 preparation、fallback sibling isolation、Transport Envelope、Reactive Compaction 和 Recovery 的故障测试。
16. 再评估未来 Context Processing Strategy。

### 10.3 当前工作树差异

当前工作树中存在以下历史实现。它们不代表本文的目标设计：

- `apps/server/src/modules/model/cache-planner.ts` 包含基于正文的 volatility 检测；
- `apps/server/src/modules/agent/runtime.ts` 为 Dynamic Tail 设置 volatility metadata；
- `test/model/cache-planner.test.ts` 覆盖 UUID、时间戳和动态字段检测；
- Level 2 9.1、Level 3 Store 合同和当前 Runtime 要求 fallback 复用来源 Projection 与 Budget；
- `apps/server/src/modules/model/model-profile.ts` 把完整 Profile 纳入 `request_fingerprint`，当前没有 `provider_request_digest` 或 `preparation_digest`；
- Store 在生成 Attempt Schema Manifest 时按 `kind + capability_id + definition_version` 排序，尚未把 canonical order 定义为独立 Resolver 合同；
- 现有 Level 2/Level 3 文档仍描述 volatility metadata 和自动稳定性判断。

当前实现已经把 Tool Schema 加入 Frozen Provider Request 和 Provider-visible Segment。本文保留该行为，并把顺序职责收敛到 Manifest canonical order。当前实现也固定 `hints_applied=false`，因此 Planner 在 Request 冻结后运行不会修改请求。当前 Recovery 已把 `PREPARED|STREAMING` Attempt 转为 `INTERRUPTED` 且禁止自动重试；本文只补充对象丢失和 exact resume 的解释，不改变该稳定行为。

本轮不修改这些已有代码和文档。后续开始实现本文决策时，必须先建立迁移分支，再同步代码、测试、Level 2 和 Level 3。

## 11. 对比评测设计

### 11.1 基线

基线必须固定：

- Provider-neutral sampling settings；
- Capability Assignment 和 Loaded 快照；
- Policy；
- Context Source View；
- Context revision 和 high water；
- Pending 输入；
- Attempt Schema Manifest 和 canonical tool order；
- Frozen Sampling Round；
- 每个 lane 的目标 Model Reference 和 Model Harness Profile；
- Provider Adapter 版本；
- 任务和仓库版本；
- 故障注入计划。

### 11.2 必须比较的行为

评测必须证明：

- Cache Planner 不改变 Provider-neutral Request；
- Manifest 决定 canonical tool order，Tool Materialization 不重新排序；
- Tool Schema 和稳定 Tool 顺序进入 `request_fingerprint`、`provider_request_digest` 与 Provider-visible fingerprint；
- Profile-only 非模型语义字段变化可以改变 `request_fingerprint/profile_digest/preparation_digest`，但不改变 `provider_request_digest`；
- Prefix Barrier 之后的稳定 Segment 不计入纯 Prefix Cache Coverage；
- `stability=unknown` 不触发正文检测；
- Cache miss 不改变 Processed Context；
- Cache usage 返回不改变 Processed Context；
- Provider retry 创建新 ModelAttempt，并复用同一个 Prepared Model Attempt 和 Frozen Provider Request，但可以重建 Transport Envelope；
- Fallback 固定 Frozen Sampling Round 的来源事实、Pending 输入、Manifest 和配置，为目标 Profile 生成独立 Projection、Budget、Processed Context、Request 和 Cache metadata；
- sibling Prepared Model Attempt 之间不共享可变对象，也不修改来源 Attempt；
- Reactive Compaction 使用新的 Context revision；
- 用户编辑后可以重新处理 Context；
- 用户编辑会使受影响后缀失效；
- 新追加 Context 不修改旧 Processed Context；
- Context Strategy 失败时只使用满足硬约束的完整降级结果；不存在有效基线时 preparation fail-closed；
- Recovery 将 in-flight Attempt 终结为 `INTERRUPTED`，不从 metadata exact resume，也不自动 retry/fallback；
- 不存在内容类型压缩器；
- 不存在 `Volatility Detector`。

### 11.3 指标

至少记录：

- Task Success Rate；
- Input Tokens；
- Output Tokens；
- Cache Eligible Tokens；
- Cache Hit Tokens；
- Cache Coverage；
- Prefix divergence 次数和位置；
- Processed Context Build latency；
- Cache Planner latency；
- Provider latency；
- Context storage growth；
- Retry 次数；
- Duplicate Side Effect Rate；
- Recovery Success Rate。

不要使用 volatility detection 数量作为指标。本文不实现该能力。

## 12. 验收条件

本文设计进入实现前，必须满足以下条件：

1. 设计文档明确标记当前稳定规范和候选规范。
2. Frozen Sampling Round 只包含不可变来源输入，不包含 Profile、Projection、Budget 或 Processed Context。
3. Profile 选择发生在 target-specific Projection、Budget 和 Context Strategy 之前。
4. Prepared Model Attempt 有明确的完成边界，且不是新的持久化状态机。
5. Processed Context 完成后可以通过 digest 验证未被修改。
6. Processed Context digest 进入 ModelAttempt `context_projection_digest`。
7. Fallback 从同一 Frozen Sampling Round 创建目标 Profile 专属 sibling，不读取更新后的 Canonical State。
8. Provider retry 创建新 ModelAttempt，但复用同一个 Prepared Model Attempt 和 Frozen Provider Request。
9. `request_fingerprint/input_digest`、`provider_request_digest`、`profile_digest` 和 `preparation_digest` 的语义不重叠。
10. Cache Planner 只能读取 Frozen Provider Request 对应的完整 Provider-visible Segment。
11. Cache Planner 不产生 Prompt 正文。
12. Cache Planner 不执行正文 volatility 检测。
13. 稳定性只由 Context Compiler、Model Harness Profile、Runtime Schema 或用户配置声明。
14. `unknown` 稳定性和 Prefix Barrier 有明确的保守处理。
15. Attempt Schema Manifest 决定 canonical tool order，Tool Materialization 只保序。
16. Tool Schema 和顺序进入 Request 与适用的 Cache fingerprint/digest。
17. Profile 只定义 Model-visible Semantic Policy，Provider Adapter 只负责 wire 映射。
18. Preflight Cache Plan 与 postflight Provider cache usage 使用不同生命周期。
19. 用户编辑会递增 Context revision，并可以使后缀 Cache metadata 失效。
20. Harness 不会因为 Cache miss 主动修改 Context。
21. Context Strategy 只能降级到满足硬约束的有效基线。
22. Provider retry 可以重建 Transport Envelope，但不能改变 Frozen Provider Request。
23. Recovery 中断 in-flight Attempt，不自动 exact resume 或 retry/fallback。
24. 当前结构化 Projection 的来源、错误和 TurnGroup 规则保持不变。
25. 未来 Strategy 有独立 Port 和 Conformance Test，并在成为默认值前通过 Differential Benchmark。

## 13. 未决问题

以下问题仍需在对应实现开始前明确：

- 是否需要在 `context_projection_digest` 之外保存 metadata-only Processed Context 来源映射；
- `provider_request_digest` 和 `preparation_digest` 使用新列还是版本化 preparation metadata；
- Frozen Sampling Round 的进程内来源摘要如何版本化，但不把 Round 变成持久实体；
- target-specific fallback 的最大 preparation 次数、CPU/内存预算和故障隔离；
- 用户编辑对 Projection Decision 的精确失效范围；
- 各 Provider 的 cache key component 和 `cache_mode` 声明；
- Provider wire hint 何时可以从 metadata-only 进入 Adapter；
- wire hint 被 Provider 拒绝时的无 hint 降级路径；
- 当前 `volatile` metadata 如何迁移为显式 stability 和 Prefix Barrier 字段；
- 是否需要增加独立的 Processed Context Conformance Test 包。

## 14. 非目标

本文不实现或不授权以下内容：

- JSON、Log、Diff、Code、pytest、grep、HTML、CSV 或 YAML 专用压缩；
- `Volatility Detector`；
- Cache Planner 对正文的自动重写；
- Harness 对已完成 Processed Context 的主动修改；
- 隐藏 Memory；
- Event Sourcing；
- Agent/Harness 集合器或集中控制平台；
- 没有副作用合同的 speculative execution；
- v1 对 in-flight Model sampling 的 exact resume；
- 通过 Cache 命中改变模型语义。
