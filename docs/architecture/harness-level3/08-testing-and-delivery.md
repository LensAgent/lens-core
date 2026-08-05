<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# 08 测试与交付

本册定义测试层次、关键属性、Node/Bun 兼容、恢复验证和发布条件。

当前仓库没有 `package.json` 或可运行实现。实现加入前，文档检查是唯一可执行验证。实现加入后，实际命令以 `package.json` 和锁文件为准。

## 1. 测试层次

| 类型 | 责任 |
|---|---|
| Unit | Parser、Policy、资源键、冲突判断、Context 扫描 |
| Contract | Port、Plugin SDK、HTTP、Worker、Model stream |
| Property | Agent 树、顺序号、分区、Result 顺序 |
| Integration | SQLite、Config、Plugin、Agent loop、SSE |
| Process | Worker、超时、取消、进程树终止 |
| Recovery | 各提交点崩溃和重启 |
| Runtime compatibility | Node.js 与 Bun |
| Performance | 建立基线并发现回退 |

一种测试不能替代另一种测试。

## 2. Access 测试

必须覆盖：

- loopback HTTP。
- loopback HTTPS。
- LAN HTTP。
- LAN HTTPS。
- 原生客户端 Header。
- 浏览器指纹 Header。
- 未知客户端写入 `isVerified=false`。
- 用户手动修改为 `true`。
- Server 写回前重读并合并已存在记录。
- 外部编辑与 Server rename 并发时采用最后写入者生效。
- pair 文件热加载。
- 无效 pair 文件保留最后有效值。
- 每次请求重新检查白名单。
- Server 不签发登录 Token 或 Cookie Session。
- 请求正文不能覆盖 `source` 或 `client_id`。

测试必须明确证明 MAC、硬件 ID 和浏览器指纹是客户端声明值。测试不得把它们当作不可伪造凭据。

## 3. Config 与 Plugin 测试

必须覆盖：

- 完整配置成功热加载。
- 部分无效配置不生效。
- 需要重启的字段返回 `pending_restart`。
- UI 摘要冲突。
- Agent 修改文件后的热加载。
- 插件发现、清单校验和启动顺序。
- 核心与插件 migration 顺序。
- 插件 Capability 自动分配给新 Agent。
- 既有 Agent 不自动更新 Assignment 或 Loaded 集合。
- Agent 有非终态 Run 时拒绝手动刷新。
- 用户手动刷新后，新 ModelAttempt 使用新 Assignment。
- 旧 Call 不因刷新而变化。
- `PrepareModelAttempt` 创建时，`AttemptSchemaManifest ⊆ LoadedCapabilities ⊆ AssignedCapabilities` 相对于同一事务快照成立。
- 活动或历史 Attempt 的 Manifest 在 deferred Capability 卸载和 Assignment 刷新后保持逐字不变；Snapshot 读取历史 Attempt 时不要求它仍是当前 Loaded/Assigned 集合的子集。
- Capability Catalog 不包含完整 Skill 正文或 Callable Schema，并按稳定规则生成预算视图。
- Catalog View 省略的 Definition 仍能被 `capability_search` 从完整 Catalog 找到。
- `capability_search` 搜索结果确定、限制在 Assignment 内，`load` 只能使用本次结果。
- Deferred Capability 加载和卸载只影响下一次 eligible `initial|reactive_compaction` ModelAttempt，当前 Attempt Schema Manifest 保持逐字不变。
- 在 `provider_retry|fallback` 两次 preparation 之间发生 UI load 或 unload 时，新 Attempt 仍使用原 Manifest；之后下一次 eligible `initial|reactive_compaction` Attempt 才读取当前 Loaded 集合。
- eager Capability 不能卸载，Assignment 外 Capability 不能加载。
- Attempt Schema 按 `kind + capability_id + definition_version` 稳定排序并保存对应摘要。
- 纯 `callable_schema`、纯 `prompt_instruction` 和双 surface Definition 都保存完整 Manifest 并映射到正确 Provider 容器；instruction-only Definition 被伪造为 Tool selector 时只能形成 validation error，不能执行 Adapter。
- 完整 Schema 或 Skill 正文超过预算时拒绝 ModelAttempt，不截断 Definition。
- Policy 配置界面每行只能选择一个值。
- 预设名称变化不改变其中的 Policy 映射。
- Context Projection 和 Compaction 配置热加载只影响之后开始的 Context preparation。
- Automatic Compaction 阈值固定为 90%，不能由配置覆盖。
- 未配置预算时使用核心默认值：输出预留 `outputReserveTokens=16000`、安全余量 `safetyMarginTokens=4096`、Catalog View `catalogMaxTokens=8000`、Capability 搜索结果 `searchResultMaxTokens=4000`、Tool Result Budget `toolResultMaxTokens=12000`、`snip=16000/8000`、`microcompact=8000/2000`、Context Collapse `12000/2000`、Preserved Segment `preservedSegmentTokens=32000`、Compaction summary `summaryMaxTokens=8000`、最小缓存前缀 `minimumEligiblePrefixTokens=1024`。
- 用户可以覆盖任一 Context 预算，未覆盖字段继续使用核心默认值。
- 非正整数或输出预算大于触发预算时，整个新配置不生效。

插件可以修改 Harness。合同测试只验证插件声明的 Port 和运行时兼容范围。

## 4. Agent 树属性

Property test 必须生成多 Task、多 Root 和多层 Child。

每个生成状态都必须满足：

- Parent 与 Child 属于同一 Task。
- Parent 图无环。
- `is_subagent = (parent_agent_id != null)`。
- `subagent_list` 等于反向 Parent 查询结果。
- 一个 Agent 只有一个 AgentSession。
- 每个 Session 最多一个非终态 Run。

Fork、关系修改和并发创建后必须重新检查这些属性。

## 5. Message 与 PendingMessage 属性

必须覆盖：

- `pending_seq` 单调增加。
- 删除已消费行后，序号不复用。
- `BeginStep` 只消费事务开始时存在的消息。
- 新消息不改变已经发送的模型输入。
- `subagent_message` 创建目标自己的 Message。
- Broadcast 为每个目标创建不同 `message_id`。
- Broadcast 任一目标失败时全部回滚。
- 每个 PendingMessage 生产路径都创建或复用非终态 Run。
- AgentSession 不保存 Current Run 指针；新 Run、终态后再次入队和并发入队都通过唯一索引得到最多一个非终态 Run。
- Result 和 Artifact 可以跨 Agent 引用。
- Message 不能跨 Agent 引用。

## 6. Context 测试

必须覆盖：

- 没有 Compaction 时扫描到第一项。
- 有多个 Compaction 时只使用最近一项及之后内容。
- 不可见项不能隐藏或绕过最近 Compaction 边界。
- Compaction ContextItem 本身进入模型输入。
- 最近 Compaction 之前不能编辑或重排。
- 最近 Compaction 之后可以编辑和重排。
- 未锁定普通 Message 可以直接编辑；Result、Artifact、结构化 Tool part、Compaction 和 Side-Effect Ledger 只能通过 ContextOverride 改变模型视图。
- Override 不修改来源事实，审计视图同时返回来源和 Override。
- Override 可以分别选择完整 TurnGroup、ContextItem、Assistant `part_id` 和 `call_id`；同一 Assistant response 含多个 Tool Call 时，只改变被选中的 part 或 Tool turn。
- Store 拒绝不属于目标 TurnGroup 的 selector，并以 `CONTEXT_OVERRIDE_OVERLAP` 拒绝覆盖来源范围相交的 Override。
- Assistant Provider-neutral part 的 `part_id` 在 Message 内唯一，并在 Compaction、Fork 和跨 Agent Message 正文复制时保持稳定。
- Override 的来源摘要冲突时拒绝应用和提交。
- 新建、更新、删除 Override 递增 Context revision，只影响后续 ModelAttempt。
- 已创建 ModelAttempt 的 revision、Projection、Schema 和 Prompt 段不因之后编辑变化。
- Compaction ContextItem 不能设为不可见。
- text、thinking、全部 Tool Call 和 Result 形成完整 TurnGroup。
- 可见性、重排、Fork、Projection 和 Compaction 不能拆分 TurnGroup。
- Group 中间位置、`OPEN` Group 和损坏 Group 返回 `CONTEXT_GROUP_INVALID`，不得静默丢弃 Tool part。
- 普通 Fork 复制到所选位置。
- Fork Message 使用新 ID。
- Fork Result 和 Artifact 保留引用。
- 从 Compaction 前 Fork 后，新 Agent 可以编辑复制内容。
- 普通 Fork 只接受完整 TurnGroup 末项，不能产生缺少 Result 的 `tool_use` part。
- Tool Result Budget、`snip`、`microcompact` 和 Context Collapse 严格按顺序执行。
- `snip` 和 `microcompact` 可以在同一次 Context Build 中同时生效。
- 四层 Context Projection 不创建或修改 Message、Result、Artifact、ContextItem 和 Call。
- 四层 Context Projection 不调用模型、网络、Worker、Plugin Hook 或其他外部服务。
- 相同阶段输入、tokenizer 和配置产生相同投影。
- Projection Decision 只有在 stable `decision_key`、来源、Override、tokenizer、阶段版本和配置摘要全部匹配时复用；同一 Message 的多个 part 使用不同键，跨多个 ContextItem 的 Decision 使用全部有序依赖的聚合来源与 Override 摘要，不能只校验锚点。
- 任一 Decision 输入变化时重新计算；用户重置不修改来源事实或 Compaction 边界。
- `PrepareModelAttempt` 事务不写 Projection Decision。只有成功提交的 `initial|reactive_compaction` Attempt 可以把本次实际使用的 candidate 交给独立 `CacheProjectionDecisions`。
- `CacheProjectionDecisions` 验证 anchor/高水位/键/Builder metadata；缓存禁用、candidate 无效、约束冲突、Store busy 或写入失败时整批回滚，但已提交 Attempt、Step/Run、Context revision、输入和 Provider 派发行为保持不变。retry/fallback 不携带 candidate，也不用旧来源覆盖当前 Session Decision。
- 必需结构元数据超过软预算时完整保留，并记录实际 token 数。
- Tool Result Budget 和 `snip` 的省略片段包含来源 ID、省略范围和 Artifact 引用。
- 完整 Result 可以通过对象 Route 读取，且正文没有被投影修改。
- `microcompact` 和 Context Collapse 不拆开 `tool_use + Result`。
- 投影保留 Call outcome、错误、`outcome_unknown` 和 Artifact 引用。
- Context Collapse 不折叠 `user`、`system`、Compaction、Tool turn、Result 或 Artifact。
- 任一投影层失败时，下一层接收失败层之前的完整投影，并产生 `runtime.notice/context_projection_degraded`；该诊断不形成 HTTP `LensError`，也不阻止 Provider 请求。
- 静态 System Prompt 的 Cache 提示不改变模型输入或业务状态。
- Context Budget Plan 覆盖 `proceed|project|compact|reject`，并验证输出预留和安全余量后的最终硬上限。
- Budget Plan 不替代或改变 Automatic Compaction 的可靠 usage 90% admission。
- 未满足 90% admission 时，Budget Plan 的 `compact` 返回显式错误和手动建议，不得自行执行 Automatic Compaction；`reject` 不得发送请求。
- Prompt 段稳定排序，不把时间戳、随机 ID、usage 或诊断插入稳定前缀。
- Context 编辑只使首个变化段之后的缓存后缀失效，未变化前缀 digest 保持相同。
- Provider Cache hit、miss、unsupported、过期、Adapter 抛错和完全禁用产生相同正文、Schema、Call、Result 和 Recovery 行为。
- Provider 缓存最小 token、最大断点数和容器限制产生确定性断点；断点不足不能重排或截断 Prompt 段。
- 缓存提示在首内容前被拒绝时，只能通过新 ModelAttempt 移除提示后重试；正文和 Schema digest 必须保持相同。
- Plugin Memory 的持久内容只通过 Message、Artifact 或 Capability 输入出现；临时 Hook 内容在 Build 预览和 Prefix Manifest 中有来源，不能隐藏注入。
- Context Build Preview 与相同快照下的真实纯计算结果一致，返回来源和完整 provider-neutral 段；它不消费 PendingMessage、不创建业务对象、不写 Projection Decision、不调用 Provider/Capability/Cache，输入摘要变化后可检测过期。
- 完整 Compaction 只总结 Preserved Segment 之前的前缀。
- Preserved Segment 从末尾按完整 turn 选择，且允许单个 turn 超过软预算。
- Preserved Segment 覆盖全部有效 Context 时不创建空 Compaction。
- 没有可压缩前缀时，手动和 Automatic Compaction 无变化成功，Reactive Compaction 保留原 Provider 错误。
- Compactor 请求不暴露 Capability 或 Tool，Tool 外形输出不能创建 Call。
- 空摘要、超过 `summaryMaxTokens` 的摘要和 Compactor Provider 失败都返回 `COMPACTION_FAILED`，且不提交截断摘要。
- 完整 Compaction 复制 Message 和已有 Compaction 正文，并引用原 Result 和 Artifact。
- 完整 Compaction 和 Fork 复制并映射 TurnGroup 与适用 ContextOverride，不复制 Projection Decision。
- `compact_before(pivot)` 只接受未锁定完整 TurnGroup 起点，准确保留 pivot 到最新 Group。
- Compaction 和 Preserved Segment 在一个事务中全部提交或全部回滚。
- Context revision 或高水位冲突时不保存摘要和 Preserved Segment。
- 可靠 usage 达到和低于 90% 边界时得到正确 Automatic Compaction 决定。
- 投影后低于 90% 时跳过完整 Compaction。
- usage、窗口或可靠 tokenizer 缺失时不自动执行完整 Compaction。
- Automatic Compaction 等到 TurnGroup 完成且全部 Result 已 Yield，并在下一次 `BeginStep` 前执行。

测试不要求逐字重建编辑前的历史 Prompt。

## 7. Subagent Fork 测试

`fork_context=full` 必须：

- 复制 Parent 当前有效 Context。
- 不复制最近 Compaction 之前的无效历史。
- 不复制 Parent PendingMessage。
- 复制 Message 正文。
- 引用 Result 和 Artifact。

`fork_context=compact` 必须：

- 先构建有效 Context。
- 再按固定顺序生成四层 Context Projection。
- 选择不拆分 TurnGroup 的 Preserved Segment，并在存在较旧前缀时调用 Compactor。
- 为每个 Child 创建独立 Preserved Segment Message，并在存在摘要时创建独立 Compaction Message。
- 为每个 Child 引用原 Result 和 Artifact。
- 相同缓存 Key 只调用一次 Compactor。
- Projection 配置变化后不复用旧结果。
- 投影前 Hook 输出摘要变化后不复用旧结果。
- ContextOverride、Provider 或 tokenizer 变化后不复用旧结果。
- Parent Context revision 变化后不复用旧结果。
- Parent Context high-water 变化后不复用旧结果。
- Server 重启后允许重新压缩。
- 不修改 Parent Context。

`fork_context=none` 不得继承 Parent Context。

`fork_context=none` 必须拒绝同时缺少非空 `initial_prompt` 和 `initial_message` 的请求。`initial_message` 只能先进入 PendingMessage，并在首个 `BeginStep` 中进入 Context。

## 8. Policy 测试

五个 policy 与四个 Effect Scope 必须使用表驱动测试。

必须验证：

- `read_only` 只自动通过只读。
- `workspace_write` 自动通过工作区读写及以下范围。
- `external` 自动通过外部及以下范围。
- `ask` 始终等待用户。
- `auto_approve` 自动通过全部已验证 Call。
- Analyzer 缺失或失败时，Scope 为 `full`。
- preset 或 Capability policy 缺失时等待用户。
- Policy 热加载只影响新 Call。
- 现有 `WAITING_USER` 不重新判定。
- Direct Call 不经过 Agent Policy。

## 9. 有序分区属性

Property test 必须生成 Tool block 序列、资源 Claim、分类错误、完成顺序和并发上限。

### 9.1 顺序属性

对任意 Partition `P[n]`：

```text
start(P[n]) >= complete(P[n - 1])
```

后一个 Partition 不得提前启动。

### 9.2 冲突属性

在任意同时执行区间内，不得存在以下 Claim：

- write/write 冲突。
- write/read 冲突。
- read/write 冲突。
- exclusive 与重叠资源。

该属性必须覆盖不同 Agent、不同 Step 和 Direct Call。

分类失败、超时或不完整 Claim 必须生成 serial Partition，并取得 `global:unclassified` exclusive Claim。

### 9.3 并发属性

兼容 read/read Call 应在 Parallel Partition 到达队首后尽早启动。LLM-owned Call 执行数不得超过每 Step 和实例全局上限。Direct Call 不使用每 Step 上限，但必须遵守实例全局和 Adapter 上限。

后续兼容 Call 可以加入仍开放的队首 Parallel Partition。

### 9.4 Yield 属性

无论完成顺序如何：

```text
yielded_call_ordinals = sorted(original_call_ordinals)
```

所有 Call 必须先进入 `COMPLETED`。Store 才能执行 Yield。

### 9.5 失败隔离

一个 Call 失败、超时或取消后：

- 同 Partition 其他 Call 继续。
- 后续 Partition 继续。
- 失败 Result 保持原始 ordinal。
- Result 仍按原始顺序 Yield。

## 10. Model stream 测试

使用 Provider fake 逐字节发送：

- Text delta。
- Tool start。
- 分片 JSON。
- Tool end。
- 多个连续 Tool block。
- Tool 后继续输出文本。
- Stream end。
- Stream error。
- Thinking delta。
- 带旧 `attempt_id` 的迟到、重复和乱序事件。

Call 只能在 Tool end 后创建。普通文本和 Markdown JSON 不得创建 Call。

每次 Provider 请求必须创建独立 ModelAttempt。`PrepareModelAttempt`、`StartModelAttempt`、首内容 CAS 和终态转换必须覆盖竞争测试。只有 `STREAMING` 的当前 Attempt 可以产生 Message 或 Call。

Provider retry 和 fallback 必须覆盖：首内容前且无 Call 时允许、每次创建更高 Attempt ordinal、收到任意 text/thinking/Tool part 后禁止、旧 Attempt 事件被 fencing、provider retry 复用逻辑 Prompt、fallback 固定来源 revision 和 Schema 集、其间的 Context 编辑/PendingMessage/Loaded 变化不进入新 Attempt，以及进程重启后不恢复 retry。

完整 Tool block 必须在 Stream end 前进入 Policy 和 Scheduler。

Stream end 或 Stream error 必须等待此前 Tool end 完成 Call 持久化，但不能等待 Call 执行完成。

Stream error 必须关闭当前 Attempt 的开放 Partition。已完成 Result 保持不变。所有未完成 Call 必须形成取消或 interrupted Result。存在 Call 时必须创建按原 ordinal 排列的 Failed Attempt Side-Effect Ledger，并保留 Result/Artifact 引用和 `outcome_unknown`。执行中 Call 的 `ActiveExecutionLease` 必须保留到底层执行 settled。失败 Step 不执行正常 Yield，也不自动启动下一次模型请求。

失败前有部分 text/thinking 且无 Call 时，必须创建 `incomplete=true` 的单项完整 TurnGroup；有 Call 时，Ledger 必须引用部分 Assistant Message，不能创建孤立 Result ContextItem。

Provider usage 测试必须覆盖三项可靠值、部分值、估算值和完全缺失。只有三项可靠值可以保存并参与 Automatic Compaction。

Reactive Compaction 必须覆盖：

- 首个内容事件前的 `MODEL_CONTEXT_LIMIT`。
- Compaction 提交后为同一 Step 创建新的 `reason=reactive_compaction` ModelAttempt。
- 同一 Step 最多尝试一次。
- 第二次大小错误按模型流失败处理。
- 已收到 text 或 Tool 事件时不尝试。
- 已创建 Call 时不尝试。
- 用户取消后不尝试。
- Compaction 失败时不发送第二个模型请求。
- Reactive retry 不创建或重试 Call。
- 内容事件与 Reactive 提交并发时，Model stream coordinator gate 只允许一个分支生效。
- `MODEL_MEDIA_TOO_LARGE` 直接终结 Step，且不执行 Compaction 或第二次模型请求。

## 11. Worker 与 Result 测试

Worker 测试必须覆盖：

- 正常退出。
- 非零退出。
- 启动失败。
- 超时。
- AbortSignal。
- stdout 上限。
- stderr 上限。
- 总输出上限。
- 尽力终止进程树。

Result 测试必须覆盖：

- 每 Call 只有一个 Result。
- 文本规范化。
- 结构化 JSON。
- Provider-neutral Assistant `text` 和 `tool_use` part。
- Fork 后的 Tool Call ID 和 Result 映射。
- 截断。
- 大内容转 Artifact。
- Artifact SHA-256 和长度。
- Artifact 稳定路径在 Result 提交前保持 pending，清理任务不得删除。
- pending 路径的添加、移除和清理删除使用同一个 Artifact Coordinator 锁。
- 文件写入、hash、move 和数据库事务失败后，`finally` 移除 pending 路径。
- Normalizer 失败生成错误 Result。
- 迟到输出不修改 Result。

测试不得声称 Worker 具有 OS Sandbox。

## 12. Store 与事务测试

每个 Store Command 必须测试：

- 成功事务。
- revision 冲突。
- 关系冲突。
- 唯一约束冲突。
- 事务回滚。
- RuntimeEvent 发布失败。
- 提交后动作失败。

事件或日志失败不得回滚业务状态。

`PrepareModelAttempt`、`CacheProjectionDecisions`、`FailStepPreparation`、`StartModelAttempt`、`MarkAttemptContentStarted`、`CreateStreamCall`、`CompleteCall`、`YieldStepResults`、`CommitCompaction` 和 `CommitReactiveCompaction` 必须使用并发竞争测试。

`BeginStep` 提交后，Prompt 构造失败和 `PrepareModelAttempt` 失败测试必须验证 `FailStepPreparation` 以 CAS 终结 Step/Run、保留已经消费的 Message、没有活动 Attempt，且不创建空 Ledger。retry/fallback 或 Reactive Compaction 后无法创建下一 Attempt 时覆盖同一合同。

`CommitReactiveCompaction` 测试必须验证 Step/Attempt 状态、首内容为空、无 Call、未尝试标记、Context CAS、Attempt/Step CAS、正文复制、Override 映射、引用保留和原子回滚。

Direct Call 测试必须验证请求摘要冲突、Concurrency Analysis、回退 exclusive Claim、实例全局上限和 Adapter 上限。测试还必须验证无 Step、无 Partition 的执行和完成分支。

取消、超时、Model stream 失败和 Run 取消测试必须验证：Call 可以先进入终态，但 `ActiveExecutionLease` 只能在 Adapter Promise settled 或 Worker 进程退出后释放。Lease 保留期间，Claim、每 Step 槽、实例槽和 Adapter 槽都保持占用。

并发 admission 竞争测试必须证明 Claim 检查、三个并发上限、Lease 保留和 `StartCallExecution` CAS 位于同一临界区。Lease 释放测试必须证明 Partition Scheduler 和 Direct Call Coordinator 都会重新检查 `QUEUED` Call。

Snapshot 测试必须覆盖 Task、Agent、AgentSession、Message、PendingMessage、Run、Step、ModelAttempt、Attempt Schema、Side-Effect Ledger、Partition、Call、TurnGroup、ContextItem、ContextOverride、Capability Assignment/Loaded、Result、Artifact 和 attention。Ledger Snapshot 必须稳定返回 Attempt、Step、Message、TurnGroup、ContextItem 和 termination kind 的映射。Message 正文必须能通过对象 Route 读取。Projection Decision 和缓存诊断只在显式诊断视图中出现。

## 13. Recovery 测试

故障注入至少覆盖：

- `BeginStep` 提交后、模型派发前。
- `PrepareModelAttempt` 提交后、`StartModelAttempt` 前。
- `StartModelAttempt` 提交后、Provider 请求发送前。
- 首内容 CAS 前后。
- 模型流中。
- Call 创建后、派发前。
- `EXECUTING` 提交后、Worker 启动前。
- Worker 已启动、Result 提交前。
- Result 提交后、Partition 推进前。
- 所有 Result 完成后、Yield 前。
- Yield 提交后、下一 Step 前。
- Compactor 返回后、`CommitCompaction` 前。
- Compaction 和 Preserved Segment 提交后、下一 `BeginStep` 前。
- `CommitReactiveCompaction` 提交后、模型重试派发前。
- Reactive 模型重试派发后、收到首个事件前。

验收结果：

- `EXECUTING` Call 不自动重试。
- 可能有副作用时设置 `outcome_unknown=true`。
- 从未执行的 `QUEUED` Call 最多首次派发一次。
- `MODEL_STREAMING` Step 转为 `INTERRUPTED`。
- `PREPARED` 和 `STREAMING` ModelAttempt 转为 `INTERRUPTED`，旧事件不能复活它们。
- 中断 Attempt 存在 Call 时生成可供下一次 Context Build 读取的 Side-Effect Ledger ContextItem，且不重复生成。
- 同一 `attempt_id` 的失败、取消与重复 Recovery 竞争最多提交一组 Side-Effect Ledger Message、TurnGroup 和 ContextItem，并且只递增一次 Context ordinal 与 revision。
- `WAITING_CALLS` Step 因执行中 Call 被 Recovery 中断时，已经 `COMPLETED` 的 ModelAttempt 保持不变，只有 Step/Run 进入 `INTERRUPTED`。
- 可安全完成的 `WAITING_CALLS` Step 可以执行 Yield。
- 已提交 Result 不重复创建。
- Recovery 完成前不启动 Instance Claim Coordinator。
- 已提交的 Reactive Compaction 不重复提交，模型请求也不自动重试。

## 14. Node.js 与 Bun

相同共享测试套件必须在 Windows 11 x64 和 Linux x64 上运行。Node.js 是两个平台的必测运行时。声明 Bun 兼容时，Bun 必须在声明支持的两个平台上运行同一套测试：

- Contracts。
- HTTP。
- SQLite。
- Plugin SDK。
- Model fake。
- Partition Scheduler。
- Worker 协议。
- Recovery。

运行时或平台专用测试只验证入口、信号、路径和 Adapter 差异。它不能替代共享合同测试。

平台测试还必须覆盖：

- Windows 路径不区分大小写，Linux 路径区分大小写。
- symlink、Windows junction、别名和父子目录的保守冲突判断。
- Windows 进程树和 Linux 进程组的超时与取消。
- SQLite、Artifact 原子写入、Config rename 和 Worker 输出限制。

默认发布先验证 Node.js。Bun 兼容失败时，发布状态必须明确，不得把未通过版本声明为兼容。

## 15. 性能基线

首个可运行实现必须测量：

- 空闲内存。
- Snapshot 延迟。
- Store queue wait。
- Context Build。
- Context Projection 各层和 token 计算。
- Context Budget Plan、Capability Catalog/Schema 物化和 Prompt 分段 digest。
- Provider Prompt Cache 启用与禁用时的请求延迟、命中率和 token usage。
- 完整 Compaction 与 Preserved Segment 复制。
- Tool block 到 Call 创建的延迟。
- Parallel Partition 启动延迟。
- Worker 启动。
- Result normalizer。

架构阶段不编造数值预算。实现取得基线后，维护者把预算写入测试配置和本册。

性能优化不得改变分区顺序、冲突规则或 Result 顺序。

## 16. 发布条件

发布前必须满足：

- migration 从空库和上一版本升级成功。
- Access 白名单合同通过。
- Config 和 Plugin 合同通过。
- Agent 树与 Message 复制属性通过。
- Context、Fork 和 Compaction 测试通过。
- ModelAttempt、Capability 发现/加载、Prompt 分段和 Provider Cache 合同通过。
- Policy 表驱动测试通过。
- 有序分区属性通过。
- Worker 和 Result 测试通过。
- Recovery 故障注入通过。
- Windows 11 x64 和 Linux x64 的 Node.js 测试通过。
- 声明支持 Bun 时，对应 Windows 11 x64 和 Linux x64 测试通过。
- 文档链接、术语、DDL 和状态值一致。

RuntimeEvent 和日志的待定项不阻止实现原型，但发布说明必须列出尚未固定的合同。
