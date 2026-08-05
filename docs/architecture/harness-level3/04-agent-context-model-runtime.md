<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# 04 Agent、Context 与 Model Runtime

本册定义 Task、Agent、PendingMessage、Run、Step、ModelAttempt、Context、Fork、Compaction 和模型流。

## 1. Task 与 Agent

Task 是 Agent 树的容器。一个 Task 可以有多个 Root Agent。

Root Agent 和 Subagent 使用同一个 `AgentRuntime`。实现不得根据 `is_subagent` 选择另一套状态机。

```ts
export interface AgentRecord {
  readonly agentId: string
  readonly taskId: string
  readonly parentAgentId: string | null
  readonly isSubagent: boolean
  readonly name: string
  readonly model: string
  readonly modelReasoningEffort: string
  readonly policyPreset: string
  readonly revision: number
}
```

`isSubagent` 来自数据库生成列。`subagentList` 来自 `task_id + parent_agent_id` 查询。

创建 Parent 关系时，Store 必须验证：

- Parent 存在。
- Parent 与 Child 属于同一 Task。
- 新关系不形成环。

## 2. AgentSession

每个 Agent 只有一个 AgentSession。Session 保存：

- 当前 Run。
- PendingMessage 顺序号。
- ContextItem 顺序号。
- Context revision。

普通 Context Fork 创建新 Agent 和新 AgentSession。它不在同一个 Agent 下创建第二个 Session。

源 Agent 是 Root 时，Fork Agent 也是 Root。源 Agent 是 Subagent 时，Fork Agent 使用相同 Parent。

## 3. PendingMessage

用户消息、`subagent_message` 和 `subagent_broadcast` 都写入目标 Session 的 PendingMessage。

Store 在一个事务中：

1. 递增目标 Session 的 `pending_seq_high_water`。
2. 创建属于目标 Agent 的 Message。
3. 创建 PendingMessage。
4. 创建或复用非终态 Run。

`BeginStep` 按 `pending_seq` 消费事务开始时已经存在的全部 PendingMessage。新到达的消息保留到下一 Step。

已经发送给模型的输入不得因为新消息而变化。

## 4. Run

每个 AgentSession 最多有一个非终态 Run。

```text
READY -> RUNNING -> WAITING -> RUNNING
  |         |          |
  +-------> COMPLETED
  +-------> FAILED
  +-------> CANCELLED
  +-------> INTERRUPTED
```

- `READY` 表示可以开始 Step。
- `RUNNING` 表示模型流或当前分区正在执行。
- `WAITING` 表示 Call 等待用户或执行结果。

Run 终态后，新用户消息创建新 Run。用户重试也创建新 Run。

## 5. BeginStep

Agent Runtime 准备下一 Step 时，先取得该 Agent 的 Context preparation lock。它持有该锁，直到 Prompt 完成物化。所有直接修改 ContextItem 的操作和其他 Step preparation 必须等待该锁。入队 PendingMessage 不需要该锁。

Runtime 在锁内按以下顺序工作：

1. 固定 Context Budget、Projection、Prompt Cache 和 Compaction 配置快照。
2. 根据上一 Step 的可靠 usage 判断是否需要 Automatic Compaction。
3. 按第 12 节完成可选 Compaction。
4. 调用 `BeginStep`。
5. 为新 Step 构造 Context Budget Plan、Context Projection、Capability Catalog、Attempt Schema Manifest 和 Prompt。
6. 调用 `PrepareModelAttempt` 保存 Attempt metadata、Prefix Manifest 和 Schema 快照。
7. 对本次成功使用的 Projection Decision candidates 尝试 `CacheProjectionDecisions`；失败只记录诊断。
8. 释放 Context preparation lock。
9. 以 CAS 启动 ModelAttempt，再派发 Provider 请求。

`BeginStep` 使用短事务：

1. 验证 Run 为 `READY`。
2. 读取当前 Context revision。
3. 按 FIFO 读取 PendingMessage。
4. 把对应 Message 追加为 ContextItem。
5. 删除已消费 PendingMessage。
6. 创建 `MODEL_STREAMING` Step。
7. 把 Run 设为 `RUNNING`。
8. 保存 Context ordinal 高水位。

锁不覆盖模型请求。Prompt 构造或 `PrepareModelAttempt` 失败时，Runtime 调用 `FailStepPreparation` 以 CAS 结束 Step 和 Run，不派发 Provider。已经消费并追加到 Context 的 PendingMessage 保持已提交；没有创建 Call 时不生成空 Side-Effect Ledger。Automatic Compaction 在 `BeginStep` 前失败时，Runtime 保持 Run 为 `READY`，并返回 `COMPACTION_FAILED`。

Step 保存逻辑轮次开始时的 `context_revision_at_start` 和 `context_high_water`。每次 ModelAttempt 保存自己的 Context revision 和 metadata-only Prefix Manifest。系统不保存完整不可变 Prompt。

## 6. Agent Capability 分配、发现与加载

创建 Agent 时，Capability Registry 计算 Assigned Capabilities。输入包括：

- 核心默认 Capability。
- 插件自动分配。
- 用户配置。
- Parent Assigned Capabilities。该项只用于 Subagent。

Subagent 默认复制 Parent 的 Assigned 和 Loaded 集合。插件自动分配不能借创建 Subagent 绕过 Parent Assignment。

系统把最终 Definition 写入 `agent_assigned_capabilities`，为 eager Definition 写入 `agent_loaded_capabilities`，并从 Assignment 构造稳定 Capability Catalog。`capability_search` 是不可卸载的核心 eager Definition。搜索只返回 Catalog 中的匹配项；加载请求必须再次验证目标仍位于 Assignment。

`PrepareModelAttempt(reason=initial|reactive_compaction)` 从同一事务中验证的 Assigned/Loaded 集合快照生成稳定排序的 Attempt Schema Manifest，并复制包含全部 model surface 的 Definition 到 `attempt_capability_schemas`。`provider_retry|fallback` 则复制上一 Attempt 的固定 Manifest，不读取当前 Loaded 集合。Model Gateway 只发送该 Manifest。Deferred Definition 在 `capability_search` 或用户操作成功加载后，从下一次 eligible fresh/reactive Attempt 生效；当前流不得注入新输入。创建后，Manifest 是独立历史快照，不再与当前 Assigned/Loaded 集合做子集比较。

配置、插件或环境变化后，既有 Agent 不自动刷新 Assignment 或 Loaded 集合。用户只能在 Agent 没有非终态 Run 时调用 `RefreshAgentCapabilities`。刷新后的下一次 `reason=initial` ModelAttempt 使用新集合。加载不等同于刷新，不得新增 Assignment 外 Definition。

## 7. Subagent Tool

### 7.1 `subagent_create`

```ts
export interface SubagentCreateInput {
  readonly name: string
  readonly forkContext: 'full' | 'compact' | 'none'
  readonly model?: string
  readonly modelReasoningEffort?: string
  readonly initialPrompt?: string
  readonly initialMessage?: string
}
```

Task 和 Parent 从调用 Call 推导。模型和推理强度未提供时，Child 使用 Parent 当前值。

Child 取得 Parent 当前 Policy 预设、Assigned Capabilities 和 Loaded Capabilities 的副本。之后的配置热加载按普通 Agent 规则处理。

`initial_prompt` 作为初始 Context Message。`initial_message` 作为首个 PendingMessage。创建 Child 时必须创建 `READY` Run。缺失的可选项不创建空 Message。

`fork_context=none` 时，`initial_prompt` 和 `initial_message` 至少有一项必须是非空字符串。否则 `subagent_create` 返回 `SUBAGENT_INPUT_REQUIRED`，并且不创建 Agent 或 Run。

### 7.2 `fork_context=full`

Context Engine 构造 Parent 当前有效 Context。它复制从最近 Compaction 或第一项到最新项的范围。

- Message 和 Compaction 创建 Child Message。
- ContextItem 使用新的 ID 和 ordinal。
- TurnGroup 和 ContextOverride 映射为 Child 自己的副本。
- Result 和 Artifact 保留引用。
- Parent PendingMessage 不复制。

### 7.3 `fork_context=compact`

Context Engine 先构造 Parent 当前有效 Context，应用 ContextOverride，再按第 9 节前四层生成 Context Projection。它从末尾选择 Preserved Segment，并只把更旧的投影前缀交给 Compactor。选择边界不得拆开 TurnGroup。

```ts
export interface CompactForkCacheKey {
  readonly parentAgentId: string
  readonly contextRevision: number
  readonly contextHighWater: number
  readonly projectionInputDigest: string
  readonly contextOverrideDigest: string
  readonly compactionProviderId: string
  readonly compactionModel: string
  readonly tokenizerId: string
  readonly projectionConfigDigest: string
  readonly compactionConfigDigest: string
}
```

相同 Key 使用 single-flight 和进程内缓存。并发或连续创建的 Child 共享一次 Compactor 调用。

`projectionInputDigest` 使用应用 ContextOverride 后、投影前的规范 Provider-neutral 输入计算。它包含 Context Builder Hook 的具名临时输出，但不把该输出写入数据库。Override、Provider、tokenizer 或任一摘要变化时，系统不得复用旧 Compaction 输出。

Compactor 返回后，Context Engine 必须重新读取 Parent Context revision 和 high-water。任一值变化时，结果失效。系统必须重新构建或返回冲突。

存在摘要时，每个 Child 创建自己的 Compaction Message。每个 Child 都复制 Preserved Segment。Message、已有 Compaction、TurnGroup 和 ContextOverride 复制并映射。Result 和 Artifact 保留引用。Projection Decision 不复制。缓存只复用 Compaction 输出字节，不共享 Child Message。

Compact Fork 不向 Parent 追加 Compaction ContextItem。Server 重启后允许重新压缩。

### 7.4 `fork_context=none`

Child 初始 Context 只包含：

- Child 系统配置。
- `initial_prompt`。

`initial_message` 只进入 PendingMessage。它在首个 `BeginStep` 中加入 Context。缺失的可选项不创建空 Message。

## 8. Agent 消息

### 8.1 `subagent_message`

```ts
export interface SubagentMessageInput {
  readonly targetAgentId: string
  readonly message: string
}
```

目标必须是同一 Task 中的 Subagent。Store 为目标创建新的 Message 和 PendingMessage。

### 8.2 `subagent_broadcast`

Root 调用时，目标是全部直接 Child。

Subagent 调用时，目标是 Parent 和全部兄弟 Agent。调用者不在目标中。

Store 先固定目标列表，再在一个事务中为每个目标创建：

- 新 `message_id`。
- Message 正文副本。
- 独立 `pending_seq`。
- PendingMessage。
- 目标没有非终态 Run 时，创建 `READY` Run。

一个目标失败时，整个 Broadcast 回滚。

## 9. Context Build

Context Builder 先从最大 ordinal 向前读取有效 Context：

1. 读取当前最大 ordinal。
2. 在全部项中向前查找最近的 `kind=compaction`。
3. 如果没有 Compaction，则使用 Session 第一项作为边界。
4. 在边界到最大 ordinal 的范围内过滤不可见项。
5. 反转结果。
6. 验证每个 TurnGroup 完整、连续并且没有被部分隐藏。
7. 解析 Message、Result 和 Artifact 引用。
8. 应用来源摘要匹配的 ContextOverride。
9. 从 Assistant Message 的 Provider-neutral part 和 Result 引用构造 Tool transcript。

Compaction ContextItem 必须进入有效 Context。它是压缩前历史的替代输入。

Result 和 Artifact 可以来自其他 Agent。Message 必须属于当前 Agent。

Context Builder 不接受被 Fork、隐藏或重排拆开的 TurnGroup。`OPEN` Group 不进入新的 ModelAttempt，并阻止以该 Group 为边界的编辑、Compaction 和 Fork。Store 合同应使这种情况只可能来自损坏或不兼容插件；核心 Builder 必须 fail-closed 返回 `CONTEXT_GROUP_INVALID`，不能自行丢弃缺少 Result 的 Tool part。

Context Builder 根据 Provider 窗口、输出预留、安全余量和各段成本生成 Context Budget Plan，再按固定顺序生成临时 Context Projection：

1. Tool Result Budget 替换超过输入预算的 Result 正文。
2. `snip` 裁剪单个过长文本 part 的低价值范围。
3. `microcompact` 按 `call_id` 压缩较旧的完整 Tool turn。
4. Context Collapse 折叠符合配置的较旧完整片段。
5. 加入稳定 System Prompt、动态系统内容、Capability Catalog、Attempt Schema Manifest 中的完整 Definition 和模型配置。
6. Provider Adapter 映射 Tool Call ID 和最终内容块格式。
7. 使用当前 Provider 和模型的 tokenizer 计算最终输入 token，并检查输出预留和安全余量后的硬上限。

Plan 的 `proceed` 表示原输入可直接容纳，`project` 表示应用四层后可容纳，`compact` 表示四层后仍需完整 Compaction，`reject` 表示稳定 Prompt、完整 Schema 或输出预留本身已不可能容纳。`compact` 不授权绕过 Automatic Compaction 的 90% admission：未满足该条件时，当前 preparation 返回 `MODEL_CONTEXT_LIMIT` 和手动 Compaction 建议；Provider 在发出任何内容前拒绝时仍可进入 Reactive Compaction。

前四步生成 Context Projection。后三步组装最终模型输入。每一层接收上一层的输出。`snip` 和 `microcompact` 可以在同一次构建中同时生效。四层计算本身是纯函数，不得修改或创建持久化业务对象；`PREPARED` Attempt 提交后，Runtime 可以通过独立 best-effort `CacheProjectionDecisions` 缓存成功使用的 Decision，Preview 不执行该写入。

四层只使用本地 tokenizer、结构规则和已读取的持久化数据。它们不得调用模型、网络、Worker、Plugin Hook 或其他外部服务。相同输入、tokenizer 和配置必须产生相同投影。

Context Builder 先从应用 Override 后的有效 Context 末尾按完整 TurnGroup 选择 32,000 token 近期片段。配置可以覆盖该值。边界不得拆分 TurnGroup。`microcompact` 和 Context Collapse 只处理该片段之前的内容。Tool Result Budget 和 `snip` 可以处理近期片段中的单个过大内容。

核心预算规则：

- Tool Result Budget 把每个超过 12,000 token 的 Result 投影到 12,000 token 软预算内。它在必需元数据之后从正文头尾保留等量摘录。
- `snip` 处理超过 16,000 token 的单个文本 part。投影使用 8,000 token 软预算。它在必需元数据之后从头尾各取一半摘录。奇数摘录预算把多一个 token 留在头部。
- `microcompact` 处理超过 8,000 token 的较旧完整 Tool turn。结构化投影使用 2,000 token 软预算。
- Context Collapse 把连续的较旧 Assistant 纯文本 part 组成最大片段。片段超过 12,000 token 时，结构化投影使用 2,000 token 软预算。`user`、`system`、Compaction、Tool turn、Result 和 Artifact 不符合折叠条件。

用户配置可以覆盖这些固定值。预算包含省略标记和临时元数据。必需结构元数据超过投影预算时可以突破软预算，但不得删除必需字段。`microcompact` 必须保留 `call_id`、Capability、目标资源、outcome、错误、`outcome_unknown` 和 Artifact 引用。Context Collapse 必须保留有序来源 ID、role、首尾摘录和省略范围。

每个替换片段必须携带临时元数据：层名称、来源对象 ID、替换原因、省略范围和 Artifact 引用。Tool Result Budget 的省略标记必须提供完整 Result 的读取标识。`microcompact` 和 Context Collapse 必须保留 Call outcome、错误、`outcome_unknown` 和 Artifact 引用。

每个投影单元的 Projection Decision 可以写入 `projection_decisions`。Builder 为同一 anchor 和 stage 内的每个单元生成稳定 `decision_key`，因此一个 Message 中多个可裁剪 part 不会互相覆盖。单来源 Decision 使用该来源摘要；跨多个 ContextItem 的 Decision 必须对全部有序依赖项计算 `source_set_digest` 和 `override_set_digest`，`anchor_context_item_id` 只用于归属，不能代替依赖校验。复用前必须逐项匹配键、来源集合摘要、Override 集合摘要、tokenizer ID、阶段版本和配置摘要。不匹配时重新计算。用户重置时删除所选 Decision；它不删除 ContextItem，也不移动 Compaction 边界。

某一层失败时，Context Builder 使用该层之前的投影继续，并记录 `runtime.notice/context_projection_degraded` 诊断。该诊断不是 `LensError`，不得终止 Context Build 或阻止 Provider 请求。Builder 不得输出失败层的部分结果。Provider 或模型没有可靠 tokenizer 时，Runtime 不得用字符数判断是否触发 Automatic Compaction，也不得把估算值标记为已验证硬上限。

Prompt Builder 依次物化稳定核心、稳定项目与 Agent 指令、Catalog、Attempt Schema Manifest、必需动态环境、有效 Context、本轮输入。每段内部稳定序列化；Capability Schema 按 `kind + capability_id + definition_version` 排序。动态时间戳、随机 ID、usage 和诊断不能进入可缓存稳定前缀，非本轮必需的波动环境数据不得默认注入。

Prompt Builder 为每段生成 digest、字节数、token 数、来源版本和缓存资格，形成 Prompt Prefix Manifest。Provider Cache Adapter 只能在最终正文和预算检查完成后附加 Provider 缓存提示。缓存命中、缓存键和缓存内容都不是业务事实，也不得改变 Context Build 结果。Context 编辑使首个变化段及其后缀失效，未变化前缀仍可复用。

Provider Cache Adapter 必须根据 Provider/模型声明的最小可缓存 token、最大断点数和支持的容器确定性选择提示位置。断点不足时，优先保留最长公共稳定前缀和靠近稳定/动态边界的候选；Adapter 不能为命中缓存而重排、合并、截断或删除 Prompt 段。Provider 不支持缓存时原样发送。缓存提示在 Provider 返回任何内容前被拒绝时，Runtime 可以按显式 retry 策略创建一个正文和 Schema 相同、仅移除缓存提示的新 ModelAttempt。

`PreviewContextBuild` 在 Context preparation lock 下读取当前 Context、PendingMessage 高水位、配置、Registry 和 Capability 状态，但不消费 PendingMessage。它按 FIFO 把该高水位内的 PendingMessage 虚拟追加到预览输入，再调用真实 Builder 的纯计算路径，返回 provider-neutral Prompt 段、每段来源、Override、Projection Decision、token 数、Budget Plan、Catalog/Schema 和 Prefix Manifest。Preview 不调用 `BeginStep`、`PrepareModelAttempt`、Provider Cache Adapter 或任何外部服务，也不写 Projection Decision。响应带全部输入摘要；UI 必须在摘要变化时标记 Preview 已过期。

## 10. Context 编辑

### 10.1 编辑

用户可以修改当前 Agent 的 Message。Store 必须验证：

- ContextItem 属于目标 Session。
- ContextItem 引用 Message。
- Message 属于目标 Agent。
- ContextItem 不在最近 Compaction 之前。
- ContextItem 所属 TurnGroup 已 `COMPLETE`。
- `expected_revision` 匹配。

Store 可以直接更新 Message 的普通正文和 revision。系统不保存 MessageRevision 历史。Assistant Message 的结构化 Tool part、Compaction、Failed Attempt Side-Effect Ledger、Result、Artifact 和 Call 不能直接改写；用户使用 ContextOverride 控制它们在后续 ModelAttempt 中的可见表示。Assistant Provider-neutral `text`、`thinking` 和 `tool_use` part 都必须有 Message 内唯一且复制时稳定的 `part_id`。

`SetContextOverride` 使用 `turn_group_id + target_kind + target_key` 精确选择整个 TurnGroup、单个 ContextItem、Assistant `part_id` 或 `call_id`，支持 `replace` 和 `append_note`。Store 验证 selector 属于该 Group，并以目标来源集合摘要防止把旧 Override 套到变化后的来源。同一来源原子不能同时被多个 Override 覆盖；覆盖范围相交时返回 `CONTEXT_OVERRIDE_OVERLAP`。用户可以更新正文或删除 Override，但不能原地改变 selector。Override 先于四层 Projection 应用；审计视图必须同时显示原事实、selector 和 Override。

用户也可以修改未锁定 TurnGroup 的 `visible`。Store 必须对 Group 中所有 ContextItem 写入相同值。`kind=compaction` 的 Group 必须保持可见。修改正文、Override 或可见性都必须递增 Session Context revision。

修改只影响之后的 Context Build。系统不承诺复现修改前的逐字 Prompt。

### 10.2 重排

最近 Compaction ContextItem 是固定边界。用户只能重排该项之后已经 `COMPLETE` 的完整 TurnGroup。

Store 在一个事务中：

1. 验证输入 TurnGroup ID 完整且没有重复。
2. 验证所有 Group 位于未锁定范围并保持内部次序。
3. 把目标 Group 的 ContextItem 移动到临时 ordinal。
4. 按 Group 顺序写入新的连续 ordinal。
5. 递增 Context revision。

## 11. 普通 Fork

用户选择一个已完成 TurnGroup 的末项。Context Engine 从该项向前读取到 Session 第一项。选择 Group 中间、开放 Group 或不存在的项时返回 `CONTEXT_GROUP_INVALID`。

Store 创建同一 Task 中的新 Agent 和 Session。新 Agent 复制源 Agent 的模型、推理强度、Policy 预设、Assigned Capabilities 和 Loaded Capabilities。

复制规则：

- 每个 Message 和 Compaction 正文取得新的 `message_id`。
- 每个 TurnGroup、ContextItem 和适用的 ContextOverride 取得新的 ID、映射和 ordinal。
- Result 和 Artifact 保留引用。
- Projection Decision 不复制。
- 所选项之后的内容不复制。

如果选择位置位于最近 Compaction 之前，新 Agent 不包含该 Compaction。复制后的 Message 可以独立编辑。

## 12. Compaction

### 12.1 完整 Compaction

普通 Compaction 不使用独立持久化任务。

1. Context Engine 构造当前有效 Context，并应用 ContextOverride。
2. Context Engine 按第 9 节前四层生成 Context Projection。
3. Context Engine 从末尾选择 Preserved Segment。
4. Compactor 在事务外总结 Preserved Segment 之前的投影前缀。
5. Context Engine 记录源 Context revision 和高水位。
6. Store 再次验证 revision 和高水位。
7. Store 创建 Compaction Message 和 ContextItem。
8. Store 在 Compaction 之后复制 Preserved Segment。
9. Store 递增 Context revision。

Preserved Segment 使用可配置的 token 软预算。Context Engine 按完整 TurnGroup 从末尾向前选择。一个完整 TurnGroup 可以超过软预算。边界不得拆开 TurnGroup。

Preserved Segment 已覆盖全部有效 Context 时，Context Engine 不调用 Compactor，也不创建空 Compaction。手动和 Automatic Compaction 返回无变化成功。Compact Fork 只复制 Preserved Segment。Reactive Compaction 不可用，并保留原 Provider 大小错误。最终输入已知超过模型限制时，Context Build 返回 `MODEL_CONTEXT_LIMIT`。

摘要必须保留当前目标、用户约束、已完成工作、未完成工作、关键对象 ID、路径、错误、Call outcome、`outcome_unknown` 和下一步。Message、已有 Compaction、TurnGroup 和 ContextOverride 复制并映射。Result 和 Artifact 保留引用。Projection Decision 不复制。

Compactor 使用独立的摘要请求。该请求只包含摘要指令和投影后的旧前缀，不包含 Agent Capability Definition 或 Tool。Model Gateway 不解析该请求中的 Tool block。

Compactor 只接受非空纯文本。摘要默认不能超过 8,000 token。配置可以覆盖该值。空摘要、超限摘要或 Provider 失败时，Compactor 返回 `COMPACTION_FAILED`。它不得截断摘要后提交。

revision 冲突时，Store 不写摘要。调用者可以重新构建。

旧 ContextItem 不删除。最近 Compaction 之前的项在当前 Session 中锁定。

手动 `compact_before(pivot)` 把 pivot TurnGroup 之前的当前有效前缀交给 Compactor，并把 pivot 到最新 Group 固定为 Preserved Segment。pivot 必须是未锁定、已完成 Group 的起点。pivot 之前没有可总结前缀时返回无变化成功。v1 不实现 `compact_from`。

### 12.2 Automatic Compaction

该 Session 最近一个已完成 Step 的最终成功 ModelAttempt 同时满足以下条件时，Runtime 才检查 Automatic Compaction：

- Step 已完成，且全部 Call 已按 `call_ordinal` Yield。
- Run 为 `READY`。
- ModelAttempt 的 `provider_input_tokens`、`provider_output_tokens` 和 `provider_context_window_tokens` 都存在。
- `(provider_input_tokens + provider_output_tokens) / provider_context_window_tokens >= 0.90`。

Runtime 在下一次 `BeginStep` 前生成四层 Context Projection。投影输入低于窗口 90% 时，Runtime 跳过完整 Compaction。投影输入仍达到 90% 时，Runtime 执行完整 Compaction。

usage、窗口大小或可靠 tokenizer 缺失时，Runtime 不得猜测并自动执行完整 Compaction。用户仍可以手动执行。Context Build 确认投影输入超过模型限制时，它返回 `MODEL_CONTEXT_LIMIT`，不得发送已知过长的请求。

### 12.3 Reactive Compaction

Provider 返回 `MODEL_CONTEXT_LIMIT` 时，Runtime 只在以下条件全部满足时尝试 Reactive Compaction：

- Provider 尚未返回任何 text、Tool 或其他内容事件。
- 当前 Step 没有 Call。
- `reactive_compaction_attempted=0`。
- 请求未取消。

Context Engine 重新生成四层 Context Projection，并执行一次完整 Compaction。Store 原子提交 Compaction、Preserved Segment 和 Reactive 尝试标记。Runtime 再使用新 Context 为同一 Step 创建 `reason=reactive_compaction` 的新 ModelAttempt。

一个 Step 最多尝试一次 Reactive Compaction。第二次大小错误、Compaction 失败或 Provider 已返回内容时，Runtime 按模型流失败终结 Step。该流程只重试模型请求。它不得创建或重试 Call。

`MODEL_MEDIA_TOO_LARGE` 不触发 Reactive Compaction。Runtime 直接按模型流失败终结 Step。

## 13. Model Gateway

Model Gateway 把 Provider 流转换为统一事件：

```ts
export type ModelStreamPayload =
  | { readonly kind: 'text_delta'; readonly text: string }
  | { readonly kind: 'thinking_delta'; readonly text: string }
  | { readonly kind: 'tool_start'; readonly providerCallId: string }
  | { readonly kind: 'tool_delta'; readonly providerCallId: string; readonly bytes: string }
  | { readonly kind: 'tool_end'; readonly providerCallId: string }
  | { readonly kind: 'stream_end'; readonly usage?: ProviderUsage }
  | { readonly kind: 'stream_error'; readonly error: LensError }

export interface ModelStreamEvent {
  readonly attemptId: string
  readonly sequence: number
  readonly payload: ModelStreamPayload
}

export interface ProviderUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly contextWindowTokens: number
  readonly cacheReadInputTokens?: number
  readonly cacheWriteInputTokens?: number
}
```

Model Gateway 只在 Provider Adapter 确认三个值可靠时返回 `usage`。部分值或估算值必须省略。

Model stream coordinator gate 必须按 `attempt_id + sequence` 串行处理内容事件、`stream_end`、`stream_error` 和 Reactive Compaction admission。`tool_end` 引发的 Call 持久化也在该顺序内登记。该 gate 必须防止首个内容事件与 retry、fallback 或 Reactive Compaction 同时通过。

只有 Step 当前活动且状态为 `STREAMING` 的 ModelAttempt 可以通过 gate。旧 Attempt、重复 sequence、终态后的事件和不匹配的 Provider Call ID 只写诊断。它们不得追加 Message、创建 Call、关闭 Partition 或改变状态。

首个 text、thinking 或 Tool part 到达时，Store 以 CAS 写入 `content_started_at`。从该时刻开始，该 Attempt 禁止透明 retry 和 fallback。Provider retry、fallback 和 Reactive Compaction retry 都必须先终结当前 Attempt，再通过第 5 节的 preparation 路径创建更高 ordinal 的新 ModelAttempt。

`provider_retry` 直接复用进程内保留的 Provider-neutral Prompt、Context revision、高水位和 Attempt Schema Manifest。`fallback` 从上一 Attempt 的进程内来源视图、固定 revision、高水位和 Schema 快照重新执行目标模型的 tokenizer、预算、Projection 与 Provider 映射。两者都不能重新读取并吸收 Attempt 派发后发生的 Context 编辑、PendingMessage 和 Loaded 集合变化。Reactive retry 使用 Compaction 后的新 revision。Server 重启或物化输入已经丢失时不得重建自动 retry。

普通文本只产生 `stream.delta`。它不得触发 Capability。

Model Gateway 在 `tool_end` 后把完整 block 和 Attempt Schema Manifest 交给 Call Coordinator。Call Coordinator 不等待 `stream_end`，也不读取此后变化的 Loaded Capabilities。

## 14. 模型流结束

`stream_end` 到达后，Runtime：

1. 验证事件属于当前活动 ModelAttempt，并等待此前所有完整 `tool_end` 完成 Call 持久化。
2. 关闭当前开放分区。
3. 保存包含有序 `text`、`thinking` 和 `tool_use` part 的最终 Assistant Message。存在 Call 时只创建不含 ContextItem 的 `OPEN` TurnGroup；没有 Call 时创建单项 `COMPLETE` TurnGroup 和 ContextItem。
4. 把 ModelAttempt 设为 `COMPLETED`，保存可靠 Provider usage 和缓存 usage 诊断。
5. 设置 `steps.stream_closed=1`。
6. 没有 Call 时完成 TurnGroup 和 Step。
7. 有 Call 时把 Step 设为 `WAITING_CALLS`，并把 Run 设为 `WAITING`；Yield 时一次性写入 Assistant 与 Result ContextItem 并完成 TurnGroup。

如果所有 Call 已经 `COMPLETED`，Store 可以立即 Yield。

如果 Assistant 没有 Call，且没有新 PendingMessage，Run 进入 `COMPLETED`。存在新 PendingMessage 时，Run 回到 `READY`。

## 15. 模型流失败

Model Gateway 返回错误时，Runtime 先判断第 12.3 节的 Reactive Compaction 条件。不满足条件或恢复尝试失败时，Runtime 才按普通模型流失败处理。

Provider 尚未返回任何模型内容并且当前 Attempt 没有 Call 时，Runtime 可以依据显式 retry/fallback 配置终结当前 Attempt，再准备新的 ModelAttempt。收到任意 text、thinking 或 Tool part 后禁止该路径。Prompt 大小错误优先按第 12.3 节判断 Reactive Compaction。

最终失败处理先等待此前所有完整 `tool_end` 完成 Call 持久化。Store 把当前 ModelAttempt 设为 `FAILED` 并关闭开放分区。已完成 Result 保持不变。Store 为 `WAITING_USER` 和 `QUEUED` Call 创建取消 Result，并为 `EXECUTING` Call 创建 interrupted Result。Store 按需设置 `outcome_unknown=true`。

Attempt 已输出部分 text 或 thinking 时，Store 保存带 `incomplete=true` 和 `attempt_id` 的不可直接改写 Assistant Message。没有 Call 时，该 Message 使用单项 `COMPLETE` TurnGroup 和 ContextItem。Attempt 已创建 Call 时，Store 等全部 Call 达到 `COMPLETED`，再按 `call_ordinal` 创建 Failed Attempt Side-Effect Ledger Message、`side_effect_ledger` TurnGroup 和可见单项 ContextItem。Ledger 的 `structured_json` 保存 Call selector、outcome、`outcome_unknown`、错误、Result/Artifact ID 和部分 Assistant Message ID；它不创建孤立 Result ContextItem，也不把 Call 标为 `YIELDED`。Message、Group 和 ContextItem 以 `attempt_id` 一起幂等创建，并与 Step、Run 转 `FAILED` 位于同一事务。

事务提交后，Runtime 取消模型和执行中 Adapter。Claim Coordinator 等到底层 Adapter Promise settled 或 Worker 进程退出后，再释放这些执行中 Call 的 `ActiveExecutionLease`，并唤醒两个调度器。失败 Step 不执行正常 Yield，也不自动启动下一次模型请求。没有 Call 时不创建空 Ledger。

新 PendingMessage 保留。用户可以创建新 Run 重试。
