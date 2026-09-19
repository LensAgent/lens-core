<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# 08 测试与交付

状态：设计参考，不是当前执行基线。实际执行行为以项目源码、migration、配置、脚本和可复核运行结果为准。

本册定义测试层次、关键属性、Node/Bun 兼容、恢复验证和发布条件。

当前仓库使用 `pnpm@11.16.0`，锁文件格式为 `9.0`。实际验证命令以 `package.json` 和 `pnpm-lock.yaml` 为准，包括 `pnpm run typecheck`、`pnpm run lint`、`pnpm run build` 和 `pnpm run secret-scan`。文档改动还必须执行术语、链接、围栏和 `git diff --check` 检查。

## 1. 测试层次

| 类型 | 责任 |
|---|---|
| Unit | Parser、Policy、资源键、冲突判断、Context 扫描 |
| Contract | Port、HTTP、Worker、Model stream |
| Property | Agent 树、顺序号、分区、Result 顺序 |
| Integration | SQLite、Config、Agent loop、SSE |
| Process | Worker、超时、取消、进程树终止 |
| Recovery | 各提交点崩溃和重启 |
| Runtime compatibility | Node.js 与 Bun |
| Performance | 建立基线并发现回退 |

一种测试不能替代另一种测试。

## 1.1 SQLite-first 与兼容存储验证

必须证明默认配置不创建 Event Log，且 Store 仍使用 SQLite/WAL、单连接写入、短事务、分页 revision 和 Recovery 路径。启用 `persistence.eventLog.enabled=true` 后，必须证明业务提交先成功，再追加 hash-chained JSONL record；关闭或写入失败不得改变 SQLite 结果。完整日志可以使用以下命令重建独立 projection：

```bash
pnpm run storage:rebuild -- --event-log data/lens.events.jsonl --output data/rebuilt.db
```

重建后必须比较 SQLite `state_revision`、关键实体计数、`PRAGMA foreign_key_check` 和 `PRAGMA quick_check`。该命令只接受完整生命周期日志；它不是 Event Sourcing 的业务运行路径。启用 `persistence.contentStore.mode=content_addressed` 时，验证相同 bytes 共享 digest 路径、不同 Artifact metadata 仍独立存在，并证明 purge 不会删除仍被其他 Artifact row 引用的文件。性能验证至少记录冷启动 migration 时间、首个 Snapshot、常用分页查询、Store mutation latency、数据库 page count/WAL size 和 Artifact bytes；兼容层关闭时不得把 Event Log I/O 纳入主路径。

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
- `client_id` 使用固定 payload、UTF-8、base64url 和 SHA-256 规则，原生与浏览器实现生成相同结果。
- 超长客户端标识、pair 文件 byte 上限和记录数上限返回稳定错误，且不写部分记录。
- 未验证记录不改变 `pair_digest`。验证或撤销记录会改变摘要。
- 撤销验证会关闭该 `client_id` 的现有 SSE 订阅。
- 浏览器通过带 Header 的 `fetch()` 读取 SSE。核心 Route 不依赖标准 `EventSource` 或跨源 CORS。

测试必须明确证明 MAC、硬件 ID 和浏览器指纹是客户端声明值。测试不得把它们当作不可伪造凭据。

## 3. Config 与 Adapter 测试

必须覆盖：

- 完整配置成功热加载。
- 部分无效配置不生效。
- 无效文件只改变 `file_digest` 和校验诊断。`active_config_digest`、ModelAttempt 和缓存键保持不变。
- Config PUT 的无效正文返回 `CONFIG_INVALID`，且不写磁盘，不改变 digest、pending 状态或 `metadata_revision`。Config validate Route 从不写文件。
- 同一合法文件同时修改 hot 与 restart-only 字段时，`active_config_digest` 覆盖新 hot 值和旧 restart-only 值。重启成功后，新 restart-only 值才进入摘要。
- `@ai-sdk/openai-compatible`、`@ai-sdk/openai` 和 `@ai-sdk/anthropic` Adapter 的配置 Schema 与 factory 映射通过合同测试。
- 每个 Port version、AdapterManifest、平台/runtime、Effect scope、并发、取消、超时、Recovery 和 Conformance Test version 必须匹配。缺失或不兼容声明必须 fail-closed。
- Adapter 不得创建 Call、修改 Run、写 SQLite、绕过 Policy 或改变 Processed Context、Tool order 和 Frozen Provider Request。
- Context Strategy 只能接收深冻结只读输入，不能执行 I/O。Mutation test 必须证明输入和已完成输出不能被 Strategy 或 Adapter 修改。
- `provider/model` 按第一个 `/` 分隔。Provider model map key 使用内部模型 ID；外层 Provider ID 与该 key 组合后必须通过完整 Model Reference 校验。Provider ID 的长度、首字符、小写和字符集不合法时拒绝。Provider 内模型 ID 的后续 `/` 保持不变。不同 Provider 的同名模型不会互相覆盖。
- `roles.agent`、`roles.subagent`、`roles.compactor` 和 `roles.auto-review` 都必须存在，并通过同一个完整 `RuntimeRoleDefinition` Schema。
- Agent 和 Subagent 可以使用全部 Role 字段。Compactor 必须使用 `policyPreset=null` 和 `capabilities=[]`。Auto Review 必须使用 `policyPreset=null`、`capabilities=[]` 和 `contextStrategy=null`。空字段不得授予 Policy、Capability 或执行权限。
- 每个 Role 的 `model` 和 `providerRouting.fallback` 项都必须是完整 `provider/model`。裸模型名或独立 `provider + model` 字段使整个配置无效。
- Role 配置、Store、HTTP、RuntimeEvent、结构化日志、指标和诊断必须逐字保留同一完整 Model Reference。Provider `models` map 的 Provider-local key 是唯一例外；除 Provider Adapter 的进程内 wire 映射外，任何边界不得拆分或改名该公共标识。
- Model Harness Profile 必须通过受约束 Schema，具有稳定 ID、版本、规范化正文和 digest。Profile 中出现 Provider、Secret、Policy、Capability Assignment、Effect Scope、执行权限或 retry/fallback 字段时，配置整体无效。
- Model Reference 可以省略显式 Profile 并回退到内置版本化 `generic` Profile；显式 `harnessProfile` 必须引用存在的配置项。Provider Adapter wire 兼容和模型 Profile 行为兼容必须分别校验；Adapter 可用不能替代行为兼容声明。
- Profile 热加载只影响之后创建的 target-specific Prepared Model Attempt。已创建 Round 的来源快照和既有 preparation 的 Profile ID/version/digest 保持不变。
- Secret 可以是直接 Provider 值或环境变量引用；Config Route 只返回 `<redacted>` 或引用，日志不得返回 secret 值。
- Universal TEL `TokenizerPort` 必须在零依赖、Unicode-aware、O(n) 的约束下返回稳定的 `expected`/`safe` 估算；`expected` 用于 UI/诊断，`safe` 用于预算、裁剪、chunking 和 Compaction。两者都必须标记为 `estimated`，不得声称 exact tokenizer 或 billing accuracy。规范配置为 `tokenizer.mode=universal_tel`、`version=1`；旧的 `mode=unavailable` 只允许作为兼容输入读取。
- 需要重启的字段返回 `pending_restart`。
- `mcpServers` 的 endpoint、静态 Header、环境变量 SecretReference、timeout 和 output limit 作为完整 restart-only 集合处理；配置响应只返回脱敏 Header，MCP transport headers 不可被配置覆盖。
- MCP discovery 使用 `tools/list` 分页、opaque cursor、`ttlMs`/`cacheScope`，有效工具注册为 `kind=mcp`；单 Server/Tool 的网络、协议、重复名称或 Schema 错误只记录诊断，不阻断其他 Server 或 readiness。
- MCP Streamable HTTP 请求固定发送 `MCP-Protocol-Version`、`Mcp-Method`、必要的 `Mcp-Name`/`Mcp-Param-*` 和 `params._meta`；不发送 initialize 或 Session ID，并正确支持 JSON 与 request-scoped SSE response。
- MCP `tools/call` 的 `structuredContent` 按任意 JSON 值保存并按 output Schema 校验；image/audio/resource blob 形成 Artifact，`isError=true` 形成 `MCP_TOOL_EXECUTION_FAILED`。
- MCP `input_required` 只接受声明的 `elicitation.form|url`；Form response 的 primitive content 必须符合 `requestedSchema`，URL response 不带 content；canonical `state=WAITING`、`wait_reason=user_input`、`adapter_state_json`、revision CAS 和新的 JSON-RPC request ID 必须贯通 MRTR。
- UI 摘要冲突。
- Agent 修改文件后的热加载。
- 配置包含未知插件字段时必须 fail-closed。
- v1 Route 清单不得出现 `/api/v1/plugins`。
- 启动只执行核心 migration，并只注册核心 Capability。
- 既有 Agent 不自动更新 Assignment 或 Loaded 集合。
- Agent 有非终态 Run 时拒绝手动刷新。
- 用户手动刷新后，新 ModelAttempt 使用新 Assignment。
- 旧 Call 不因刷新而变化。
- `PrepareModelAttempt` 创建时，`AttemptSchemaManifest ⊆ LoadedCapabilities ⊆ AssignedCapabilities` 相对于同一事务快照成立。
- 活动或历史 Attempt 的 Manifest 在 deferred Capability 卸载和 Assignment 刷新后保持逐字不变；分页历史 Route 读取旧 Attempt 时不要求它仍是当前 Loaded/Assigned 集合的子集。
- Capability Catalog 不包含完整 Skill 正文或 Callable Schema，并按稳定规则生成预算视图。
- Catalog View 省略的 Definition 仍能被 `capability_search` 从完整 Catalog 找到。
- `capability_search` 搜索结果确定、限制在 Assignment 内，`load` 只能使用本次结果。
- Deferred Capability 加载和卸载只影响下一次 eligible `initial|reactive_compaction` ModelAttempt，当前 Attempt Schema Manifest 保持逐字不变。
- 在 `provider_retry|fallback` 两次 preparation 之间发生 UI load 或 unload 时，新 Attempt 仍使用原 Manifest；之后下一次 eligible `initial|reactive_compaction` Attempt 才读取当前 Loaded 集合。
- eager Capability 不能卸载，Assignment 外 Capability 不能加载。
- 核心 Capability 注册包含 `read_file`、`write_file`、`terminal_command_run`、`edit_file`、`glob`、`grep`、`update_plan`、`update_todo`、`ask_user`、`slash_command_list`、`slash_command_run` 和 `subagent_wait`；旧 ID 不得出现在当前 Registry 或配置中。
- `update_plan` 与 `update_todo` 写入同一 Agent Plan，首次和后续 revision、Agent revision、Snapshot/detail 和 `entity.changed` 一致。
- `ask_user`、Policy `ask` 和 Auto Review escalation 都产生 `state=WAITING`、`wait_reason=user_input`、`user-question-v1`；错误 revision、错误选项、自由文本限制和 multi-select 限制返回 `USER_INPUT_INVALID`，成功回答只产生一个规范化 Result。
- `/compact` 和未来由 Plugin Runtime 注册的 Command 通过 `slash_command_list` / `slash_command_run` 暴露；未知命令、未注册命令和重复 Registry ID 必须 fail-closed。Command 不得从工作区 Markdown 文件加载。
- `subagent_wait` 在目标 Run 终态或目标消息进入当前 Agent PendingMessage 后返回，超时/取消不改变目标状态，也不丢失 PendingMessage。
- Attempt Schema Manifest 按 `kind + capability_id + definition_version` 固定 canonical tool order。Tool Materialization 必须保序，并保存 `schema_manifest_digest` 与 `tool_order_digest`。
- 纯 `callable_schema`、纯 `prompt_instruction` 和双 surface Definition 都保存完整 Manifest 并映射到正确 Provider 容器；instruction-only Definition 被伪造为 Tool selector 时只能形成 validation error，不能执行 Adapter。
- 完整 Schema 或 Skill 正文超过预算时拒绝 ModelAttempt，不截断 Definition。
- Policy 配置界面每行只能选择一个值。
- 预设名称变化不改变其中的 Policy 映射。
- Context Projection 和 Compaction 配置热加载只影响之后开始的 Context preparation。
- Cache Planner 配置热加载只影响之后创建的 Prepared Model Attempt。已冻结 Prefix Manifest、Provider-visible fingerprint 和 Provider-neutral 输入保持不变。
- 每次模型请求必须先计算 token estimate。只有 estimate 超过 `input_threshold` 才允许执行 Work Context 本地转换；本地转换后必须再次 estimate，仍超阈值才允许 LLM Compaction。可靠 Provider usage 不替代 preflight estimate，只用于 postflight 诊断和 estimator 校准。
- 未配置预算时使用核心默认值：输出预留 `outputReserveTokens=16000`、安全余量 `safetyMarginTokens=4096`、Catalog View `catalogMaxTokens=8000`、Capability 搜索结果 `searchResultMaxTokens=4000`、Tool Result Budget `toolResultMaxTokens=12000`、`snip=16000/8000`、`microcompact=8000/2000`、Context Collapse `12000/2000`、Preserved Segment `preservedSegmentTokens=32000` 和 `preservedSegmentBytes=131072`、Compaction summary `summaryMaxTokens=8000`、Auto Review `goalMaxBytes=32768`、最小缓存前缀 `minimumEligiblePrefixTokens=1024`。
- 用户可以覆盖任一 Context 预算，未覆盖字段继续使用核心默认值。
- 非正整数或输出预算大于触发预算时，整个新配置不生效。

Adapter 合同测试只验证 AdapterManifest 声明的 Port 和运行时兼容范围。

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

## 4.1 Project-owned Workspace 属性

必须覆盖：

- 空库和 version 10 数据库执行 `011-workspaces.sql` 后，每个 Project 至少有一个 Workspace、恰有一个默认 Workspace，旧 `projects.root` 只回填为默认 Workspace 的初始路径。
- Project 创建必须提交一个或多个初始路径；Workspace 创建、更新和删除必须验证 Project 归属、路径顺序、唯一性、真实目录、允许父目录和 symlink/junction escape。
- `project:<project_id>:workspaces` collection revision 在 Workspace 成员、路径或 wire 字段变化时递增；无关 Project 或 Task mutation 不得使其 cursor 失效。Workspace 更新使用 revision CAS。
- Root Agent 默认绑定 Project 默认 Workspace；Subagent、普通 Fork 和 Compact Fork 继承来源 Agent Workspace；空闲 Agent 才能切换到同 Project 的其他 Workspace，活动 Agent 返回 `AGENT_BUSY`。
- 默认 Workspace 不能删除；非默认 Workspace 在活动 Agent、绑定 Agent 或 revision 冲突时必须拒绝删除。切换 Project 默认 Workspace 不得自动改写既有 Agent 的 `workspace_id`。
- 文件、命令、Git、glob、grep、LSP 和并发 Claim 都必须使用目标 Agent 或 Direct Call 的 ordered Workspace paths；Direct Call 未指定 `workspace_id` 时使用 Project 默认 Workspace；Workspace 路径约束不得被误称为 OS Sandbox。
- `create_if_missing` 在 Store transaction 之前执行时，后续 Store/Registry 失败留下的已创建空目录必须属于可诊断的已知边界。
- version 11 数据库升级到 migration 012 后，已有 Direct Call 绑定默认 Workspace；新 Direct Call 可以绑定同 Project 的任意 Workspace，且 concurrency Claim、实际执行和保存的 `workspace_id` 一致。
- 数据库 trigger 拒绝空或跨 Project 的 Task/Session/Agent/Workspace 关系、错误 Root Agent、跨 Task/Session Parent 和缺失 Direct Call Workspace；合法 Root Agent、Subagent、Fork 与 Direct Call 创建仍可在一个 Store transaction 中提交。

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
- 相同用户 Message Idempotency-Key 和摘要返回原 Message、Pending sequence 和 Run。
- 同一键绑定不同目标或正文时返回 `MESSAGE_REQUEST_KEY_CONFLICT`。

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
- Override 的 fact/source digest 使用版本化 JCS 和固定来源顺序。来源摘要冲突时拒绝应用和提交。Compaction 和 Fork 映射 selector 后必须按新 ID 和事实重算 digest。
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
- Full Context 必须保留 `system`、`user`、`tool_list`、`tool_choice`、`tool_result`、Artifact、Compaction 和来源关系；Work Context 必须带 Full Context revision/high water、RequestContextFrame digest、source map 和 Work digest。
- 每次 Context preparation 必须在冻结 Provider Request 前计算一次 token estimate，并记录可信度、estimator ID/version 和 `input_threshold`。
- estimate 不超过阈值时必须复用或直接使用 Work Context，不得执行 `snip` 或 `microcompact`；estimate 超过阈值时，Tool Result Budget、`snip`、`microcompact` 和 Context Collapse 严格按顺序作用于 Work Context。
- 本地 Work Context 转换可以在同一次逻辑请求中同时生效，但必须在完成后再次 estimate；它们不得创建或修改 Message、Result、Artifact、ContextItem、Call 或 Full Context revision。
- 本地转换不调用模型、网络、Worker 或其他外部服务；相同 Full/Work source、RequestContextFrame、estimator 和配置产生相同 Work Context。
- Projection Decision 只有在 Full Context source、Work Context source、RequestContextFrame、Override、tokenizer/estimator、阶段版本和配置摘要全部匹配时复用；同一 Message 的多个 part 使用不同键，跨多个 ContextItem 的 Decision 使用全部有序依赖，不能只校验锚点。
- 真实 Context preparation 可以复用匹配的有界进程内 Work Context Projection；Full Context 仅追加新 Work 段时延续活动 Work Context 并追加尾部，Pending 输入变化只重新执行当前 request estimate，不重复已完成的本地裁剪。进程重启、缓存淘汰或任一 Decision 输入变化时从 Full Context 重新计算；只读 Preview 不填充活动缓存，用户重置不修改来源事实或 Compaction 边界并清除该缓存。
- `PrepareModelAttempt` 事务不写 Projection Decision。只有成功提交的 `initial|reactive_compaction` Attempt 可以把本次实际使用的 candidate 交给独立 `CacheProjectionDecisions`。
- `CacheProjectionDecisions` 验证 anchor/Full Context high water/Work source/RequestContextFrame/键/Builder metadata；缓存禁用、candidate 无效、约束冲突、Store busy 或写入失败时整批回滚，但已提交 Attempt、Step/Run、Full Context revision、输入和 Provider 派发行为保持不变。retry/fallback 不携带 candidate，也不用旧来源覆盖当前 Work Context Decision。
- 必需结构元数据超过软预算时完整保留，并记录实际 token 数。
- Tool Result Budget 和 `snip` 的省略片段包含来源 ID、省略范围和 Artifact 引用。
- 完整 Result 可以通过对象 Route 读取，且正文没有被投影修改。
- `microcompact` 和 Context Collapse 不拆开 `tool_use + Result`。
- 投影保留 Call outcome、错误、`outcome_unknown` 和 Artifact 引用。
- Context Collapse 不折叠 `user`、`system`、Compaction、Tool turn、Result 或 Artifact。
- 任一投影层失败时，下一层接收失败层之前的完整投影，并产生 `runtime.notice/context_projection_degraded`；该诊断不形成 HTTP `LensError`，也不阻止 Provider 请求。
- Frozen Sampling Round 只包含 Full Context Source View、Full Context revision/high water、Pending 输入、Attempt Schema Manifest、token estimator、配置和 Routing/Fallback Plan。Profile、Work Context Snapshot、Projection、Budget、Processed Context、Tool Materialization、Cache Plan 和 Request 不得进入 Round。
- Profile 选择必须发生在 target-specific Projection、Budget 和 Context Strategy 之前。不同目标 Profile 可以从同一 Round 产生不同的 sibling Processed Context。
- Processed Context 必须保存有序 Segment、Full Context source ID/version、Work Context digest、RequestContextFrame digest、来源映射、Projection、Budget、Strategy ID/version 和 `context_projection_digest`。完成对象必须深冻结。
- Cache miss、cache usage、Provider Adapter、RuntimeEvent、新 PendingMessage、配置热加载、Capability 变化、后续 Call 和 retry 都不能修改已完成 Processed Context。
- Context Strategy 输出必须通过 Schema。失败时只允许使用重新通过全部硬约束的完整基线。基线无效时 preparation fail-closed，不得派发 Provider。
- JSON、Log、Diff、Code、pytest、grep、HTML、CSV 和 YAML 内容不得触发专用压缩或自动算法选择。
- Model Harness Profile 的 `systemPrompt` 作为 `stable_core` 段进入 Provider-neutral 输入和 Prompt Prefix Manifest；完整 Profile 进入 Frozen Provider Request。Profile 版本或正文变化时，`input_digest` 或 Provider-visible fingerprint 必须变化。
- Prompt Prefix Manifest 只包含 fingerprint version、ordinal、container、段类型、来源版本、byte/token 数、digest、`stability`、缓存资格、`prefix_reachable`、breakpoint 和原因，不包含段正文。
- Cache Planner 使用版本化 JCS 规则产生稳定 Provider-visible fingerprint。相同有序 Provider-visible 段和算法版本必须得到相同值；任一 container、段类型或正文变化必须得到不同值。Cache Plan 的 `provider_visible_fingerprint_version` 与 Prefix Manifest 的 `fingerprint_version` 必须可区分算法演进。
- 每个 Segment 的 `stable|dynamic|unknown` 只能来自 Context Compiler、Profile、Runtime Schema 或用户配置。正文包含 UUID、时间戳、JWT、Hash 或随机 ID 时，不得触发自动 stability 分类。
- `unknown` 保留正文和顺序，不生成稳定 breakpoint。纯 Prefix Cache 中第一个 `dynamic|unknown|ineligible` Segment 形成 Prefix Barrier；其后 `stable` Segment 必须 `prefix_reachable=false`。
- 没有比较基线或可靠 cache usage 时，divergence 或 usage 必须为 `unknown|null`，不得猜测命中或节省。
- 静态 System Prompt 的 Cache hints 不改变模型输入或 Canonical State。
- Context Budget Plan 必须覆盖 Work Context 的 `reuse|local_project|compact|reject`，并验证输出预留和安全余量后的 `input_threshold`。
- Budget Plan 必须以本次 token estimate 作为 Automatic Compaction 的 preflight admission；可靠 Provider usage 不替代 estimate。
- estimate 不超阈值时必须返回 `reuse`；超阈值后本地 Work Context 处理仍超阈值时才进入 `compact`；`reject` 不得发送请求。
- Prompt 段稳定排序，不把时间戳、随机 ID、usage 或诊断插入稳定前缀。
- Context 编辑只使首个变化段之后的缓存后缀失效，未变化前缀 digest 保持相同。
- Cache Planner 的 `planned|ineligible|indeterminate|unsupported|disabled` 状态、可靠 cache usage 是否存在以及 Planner 降级，都必须产生相同正文、Schema、Policy、Call、Result、Recovery 和输出顺序。
- Provider 缓存最小 token、最大断点数和容器限制产生确定性 hints；断点不足不能重排、合并、截断、删除或生成 Prompt 段。
- breakpoint 计划只写入 Agent Attempt metadata，并记录 `hints_applied=false`；Provider 请求中不得出现由 Cache Planner 注入的 wire 标记。
- Preflight Cache Plan 只能读取上一已完成 Attempt 的可靠 usage。Postflight usage 追加不得修改 Manifest、fingerprint、breakpoint、Request 或 Canonical State。
- Cache Planner 抛错必须覆盖真实 Runtime 路径：Agent Attempt 保存 `status=indeterminate`、`cache_planner_failed`、当前 fingerprint version、原段 fingerprint 和空 Manifest，Provider 仍收到未加 cache hint 的 Frozen Provider Request，Step/Run 不失败。
- Memory 的持久内容只通过 Message、Artifact 或 Capability 输入出现，不能隐藏注入。
- 用户编辑必须递增 Context revision，使受影响来源后的旧 Processed Context 和 Cache metadata 不再用于新请求，但不能回写旧 ModelAttempt、Result、Artifact 或 Processed Context。
- Context Build Preview 与相同已提交 Context 快照、目标 Model Reference 和 Profile 下的 Builder 纯计算结果一致。响应返回目标 Model Reference、Profile ID/version/digest、Provider-neutral 段、来源映射、Projection Decision、诊断和 Budget Plan。Preview 不消费或虚拟追加 PendingMessage，不创建 Frozen Sampling Round 或其他业务对象，不写 Projection Decision，也不调用 Provider、Capability 或 Cache Planner。任一 Context/Pending 水位、配置摘要、Registry 摘要或 Profile digest 变化后可检测过期。
- Manual、Automatic、Reactive 和 Compact Fork Compaction 必须使用有效 `roles.compactor` 配置、Registry 摘要和同一个 Full/Work Context Build 管线。Frozen Compaction Operation Source 保存 Full Context source、Work Context、RequestContextFrame/Projection/Prefix digest。Automatic 失败必须提交 `COMPACTION_FAILED` Run。Reactive 失败必须终结当前 Step 和 Run。
- 完整 Compaction 只总结 Preserved Segment 之前的前缀。
- Preserved Segment 从末尾按完整 turn 选择，且允许单个 turn 超过软预算。
- Preserved Segment 使用 Universal TEL 的 `safe` token 软预算；明确的 UTF-8 byte 规则仍不得记录为 token 数。测试必须证明 `expected` 只用于 UI/诊断、`safe` 才用于预算和裁剪。
- Preserved Segment 覆盖全部有效 Context 时不创建空 Compaction。
- 没有可压缩前缀时，手动和 Automatic Compaction 无变化成功，Reactive Compaction 保留原 Provider 错误。
- Compactor 请求不暴露 Capability 或 Tool，Tool 外形输出不能创建 Call。
- 空摘要、超过 `summaryMaxTokens` 的摘要和 Compactor Provider 失败都返回 `COMPACTION_FAILED`，且不提交截断摘要。
- Automatic Compaction 失败时，关联 `READY` Run 进入 `state=TERMINAL`、`outcome=failed`、`error_code=COMPACTION_FAILED`。PendingMessage、Run 目标 Message 和两个 Step pending 标记保持不变。系统不自动重试。
- 用户修改 Provider 或 Compactor 后，`RetryFailedRun` 创建关联旧 Run 的新 `READY` Run。它复制 Run 目标 Message 和两个标记，但不新增或复制 Message。无 PendingMessage 的首个 Subagent Step 和 Tool continuation 都可以重试。
- Manual Compaction 失败只终结同步 HTTP 请求。Reactive Compaction 失败终结当前 Step 和 Run。
- 完整 Compaction 复制 Message 和已有 Compaction 正文，并引用原 Result 和 Artifact。
- 完整 Compaction 和 Fork 复制并映射 TurnGroup 与适用 ContextOverride，不复制 Projection Decision。
- `compact_before(pivot)` 只接受未锁定完整 TurnGroup 起点，准确保留 pivot 到最新 Group。
- Compaction 和 Preserved Segment 在一个事务中全部提交或全部回滚。
- Context revision 或高水位冲突时不保存摘要和 Preserved Segment。
- estimate 在阈值上下得到正确的 Work Context `reuse|local_project|compact` 决定。
- 本地 Work Context 处理后不超阈值时跳过 LLM Compaction；处理后仍超阈值时只创建一次 Compaction operation。
- estimate 为 `estimated|unknown` 时保留 `budget_verified=false`，不得把 byte/字符数写成可靠 token；无法证明可发送时返回 `MODEL_CONTEXT_LIMIT` 或进入 Reactive Compaction。
- Automatic Compaction 在请求前、TurnGroup/Result 来源可用且 preparation lock 持有时执行；成功提交后必须重建 Work Context 并重新 preflight。

测试不要求逐字重建编辑前的历史 Prompt。

## 7. Subagent Fork 测试

`fork_context=full` 必须：

- 复制 Parent 选定的 Full Context 范围，并保留其 `system`、`tool_list`、`tool_choice`、`tool_result` 和来源关系。
- 不把 Parent 的 Work Context 裁剪正文写成 Child Full Context 事实。
- 不复制 Parent PendingMessage。
- 复制 Message 正文。
- 引用 Result 和 Artifact。

`fork_context=compact` 必须：

- 先构建 Parent Full Context 和 Work Context。
- 只有 preflight estimate 超过阈值时才按固定顺序生成 Work Context 本地转换。
- 选择不拆分 TurnGroup 的 Preserved Segment，并在存在较旧前缀时调用 Compactor。
- 为每个 Child 创建独立 Preserved Segment Message，并在存在摘要时创建独立 Compaction Message。
- 为每个 Child 引用原 Result 和 Artifact。
- 相同缓存 Key 只调用一次 Compactor。
- Work Projection 配置变化后不复用旧结果。
- Full Context source、Work Context source 或 RequestContextFrame 摘要变化后不复用旧结果。
- ContextOverride、Provider、Profile、tokenizer 或 estimator 变化后不复用旧结果。
- Parent Full Context revision 变化后不复用旧结果。
- Parent Full Context high-water 变化后不复用旧结果。
- Server 重启后允许重新压缩。
- 不修改 Parent Context。

`fork_context=none` 不得继承 Parent Context。

`fork_context=none` 必须拒绝同时缺少非空 `initial_prompt` 和 `initial_message` 的请求。`initial_message` 只能先进入 PendingMessage，并在首个 `BeginStep` 中进入 Context。

Subagent 创建的 `READY` Run 必须设置 `initial_step_pending`。即使没有 `initial_message`，首个 `BeginStep` 也从复制或初始 Context 启动，并原子清除该标记。

## 8. Policy 测试

五个 policy 与四个 Effect Scope 必须使用表驱动测试。

必须验证：

- `read_only` 只自动通过只读。
- `workspace_write` 自动通过工作区读写及以下范围。
- `external` 自动通过外部及以下范围。
- `ask` 始终等待用户。
- `auto_approve` 在同一事务中只创建 `state=WAITING`、`wait_reason=policy_review` 的 Call，并使 `auto_review_passed=null`。事务不得创建 ModelAttempt、operation、Profile、Cache 或 Review 实体。Policy Runtime 只能在该事务提交后解析 Auto Review 模型并派发 Provider。模型解析、Provider 初始化或 API key 初始化失败必须提交 `auto_review_passed=false`，并把 Call 改为 `state=WAITING`、`wait_reason=user_input`。
- Auto Review 只有结构化 `approve` 能使 Call 进入 `QUEUED`。
- 明确 `approve` 使 `CompleteAutoReviewPolicy` 写 `auto_review_passed=true`。`escalate`、拒绝性文本、无效输出、超时、Provider 失败、取消或 retry/fallback 耗尽都写 `auto_review_passed=false`。
- `auto_review_passed=false` 的 Call 进入 `state=WAITING`、`wait_reason=user_input`。用户随后批准该 Call 时，该字段仍保持 `false`。
- Auto Review 不接收 Capability Schema。Tool 外形输出不能创建 Call。
- `CurrentGoalView` 使用 Step 固定的 Run 目标 Message 快照，并按 byte 预算确定性裁剪。没有新 PendingMessage 的 Tool continuation Step 仍包含该 Run 的原始目标。Store 不保存该视图或其 digest。
- Policy Runtime 只读取 `roles.auto-review` 的 `model`、`modelReasoningEffort` 和 `providerRouting`。它不得读取该 Role 的空 Policy、Capability 或 Context 字段。
- Auto Review retry/fallback 复用同一进程内输入和有效 Role。每个目标使用完整 `provider/model`。`autoReview.timeoutMs` 必须限制整个判定，不得按 Attempt 重置。该路径不运行 Profile、Context、Cache、Tool 或 ModelAttempt 流程，也不保存 Prompt、响应、reason、错误、usage 或尝试记录。进程重启后不得恢复 retry/fallback。
- `CompleteAutoReviewPolicy` 必须用 Call state、`expected_revision` 和 `auto_review_passed IS NULL` 执行 CAS。并发取消、用户操作、shutdown 或 Recovery 获胜后，迟到结果只能丢弃。
- Call、Run、模型流或 shutdown 取消 `state=WAITING`、`wait_reason=policy_review` 时，Store 写 `auto_review_passed=false` 并形成取消 Result。Policy Runtime 在提交后取消进程内请求。
- Analyzer 缺失或失败时，Scope 为 `full`。
- preset 或 Capability policy 缺失时等待用户。
- Policy 热加载只影响新 Call。
- 现有 `state=WAITING` 的 Call 不重新判定。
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

所有 Call 必须先进入 `state=TERMINAL` 并拥有规范化 Result。Store 才能执行 Yield。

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
- 多个按逻辑顺序开始但交错 delta 和结束的 Tool block。
- 较早 block 不完整、较晚 block 完整的序列。
- Tool 后继续输出文本。
- Stream end。
- Stream error。
- Thinking delta。
- 带旧 `attempt_id` 的迟到、重复和乱序事件。

Call 只能在 Tool end 后创建；Adapter 交付完整结构化输入时使用 `tool_call`，Runtime 必须等待这两个事件。普通文本和 Markdown JSON 不得创建 Call。

Provider Tool choice ordinal 必须从 1 连续分配，并在 start/delta/end 中保持不变。较晚 block 先完成时必须缓冲。前序 ordinal 成为 `call` 或 `incomplete` 账本项后，后续完整 block 必须立即创建并争取执行，不等待 `stream_end`。`call_ordinal` 必须等于 Tool ordinal。

每次 Provider 请求必须创建独立 ModelAttempt。`PrepareModelAttempt`、`StartModelAttempt`、首内容 CAS 和终态转换必须覆盖竞争测试。只有 `state=RUNNING` 的当前 Attempt 可以产生 Message 或 Call；物理 `STREAMING` 只保留为兼容写列。

Provider retry 和 fallback 必须覆盖：首内容前且无 Call 时允许、每次创建更高 Attempt ordinal、收到任意 text/thinking/Tool part 后禁止、创建 Call 后禁止、旧 Attempt 事件被 fencing、其间的 Context 编辑/PendingMessage/Loaded/Profile 热加载不进入新 Attempt，以及进程重启后不恢复 retry。

`provider_retry` 必须复用同一个 Prepared Model Attempt。Processed Context、Profile、sampling、Provider-neutral Request、Frozen Provider Request、Schema/Tool order、Budget、Prefix Manifest、Cache Plan 和全部 digest 必须逐字相同。Transport Envelope 可以使用新凭据、trace ID、deadline 和 AbortSignal，但不能进入 Request digest。

Fallback 目标测试必须分别覆盖 Adapter wire 兼容和模型 Profile 行为兼容。Runtime 从同一 Frozen Sampling Round 为目标模型创建 sibling Prepared Model Attempt，并重新执行 Profile 解析、Projection、Budget、Context Strategy、Tool Materialization、Provider-neutral Request、Frozen Provider Request 与 Cache Plan。它不得重新读取当前 Context、PendingMessage、Loaded 集合或配置。Sibling 必须深冻结、不得共享可变对象，也不得修改来源 Attempt。目标不兼容或重建失败时，Runtime 终结该 fallback。

Compaction retry/fallback 还必须覆盖：上一 operation Attempt 必须是允许 retry 的 `state=TERMINAL`、`outcome=failed` Attempt、`content_started_at IS NULL`、成功 `state=TERMINAL`、`outcome=success` Attempt 后不能再创建 Attempt，以及 `FailOperationModelAttempt` 与下一次 preparation 的 CAS 竞争。

每个 Compaction Attempt 的 Frozen Compaction Operation Source digest、Profile/Processed Context/Request/preparation digest、Prefix Manifest 和 Cache metadata 必须与实际 Prepared Model Attempt 对应。`provider_retry` 必须逐字复制来源 metadata；fallback 必须保存目标 sibling 的新 metadata，不能复制旧目标值。

Digest 测试必须分别验证 `context_projection_digest`、`request_fingerprint/input_digest`、`profile_digest`、`provider_request_digest` 和 `preparation_digest` 的覆盖范围。只改变 Profile 的非模型语义诊断字段可以改变 `request_fingerprint/profile_digest/preparation_digest`，但不得改变 `provider_request_digest`。对象遍历顺序、Transport Envelope 和运行时版本不得隐式改变摘要。

手动、Automatic、Reactive 和 Compact Fork Compaction 必须覆盖配置热加载竞态：初始 operation Attempt 创建前固定配置；Attempt metadata、retry/fallback plan、Profile、`model_reasoning_effort` 的 AI SDK `providerOptions` 映射和实际请求必须来自同一快照。OpenAI、Anthropic 和 OpenAI-compatible 的 Adapter 映射分别验证 `openai.reasoningEffort`、`anthropic.effort` 和 camelCase Provider key 下的 `reasoningEffort`。

完整 Tool block 必须在 Stream end 前进入 Policy 和 Scheduler。

Stream end 或 Stream error 必须等待全部已知 Tool ordinal 写入 `call|incomplete` 顺序账本，但不能等待 Call 执行完成。最终 Assistant Message 不能为 `incomplete` ordinal 创建伪 `tool_use` part。

Yield 必须把 Run 设为 `READY + tool_continuation_pending`。没有新 PendingMessage 时，下一次 `BeginStep` 仍创建 Tool continuation Step，并清除标记。存在新 PendingMessage 时，同一 Step 同时消费消息并继承 Tool Result。

普通 Call 的 validation error、Adapter 错误、非零退出、超时和 Result normalizer 错误必须各自形成唯一规范化 Result。单个失败不得终结 Step/Run、取消同分区其他 Call 或阻止后续分区。Store 必须等待本 Step 全部 Call `state=TERMINAL`，再在一个事务中按 `call_ordinal` 整批 Yield 成功和失败 Result。

Stream error 必须关闭当前 Attempt 的开放 Partition。已完成 Result 保持不变。所有未完成 Call 必须形成取消或 interrupted Result。存在 Call 时必须创建按原 ordinal 排列的 Failed Attempt Side-Effect Ledger，并保留 Result/Artifact 引用和 `outcome_unknown`。执行中 Call 的 `ActiveExecutionLease` 必须保留到底层执行 settled。失败 Step 不执行正常 Yield，也不自动启动下一次模型请求。

失败前有部分 text/thinking 且无 Call 时，必须创建 `incomplete=true` 的单项完整 TurnGroup；有 Call 时，Ledger 必须引用部分 Assistant Message，不能创建孤立 Result ContextItem。

Provider usage 测试必须覆盖三项可靠值、部分值、估算值和完全缺失。只有三项可靠值可以保存并参与 Automatic Compaction。

Reactive Compaction 必须覆盖：

- 首个内容事件前的 `MODEL_CONTEXT_LIMIT`。
- Compaction 提交后为同一 Step 创建新的 Frozen Sampling Round 和 `reason=reactive_compaction` ModelAttempt。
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

- 4-byte big-endian 长度前缀 JSON 的分片、多帧、超限和不完整 frame。
- 请求与响应的 `protocolVersion` 和 `callId` fencing。
- 正常退出。
- 非零退出。
- 启动失败。
- 超时。
- AbortSignal。
- stdout 上限。
- stderr 上限。
- 总输出上限。
- `exitCode`、`signal`、stdout、stderr、耗时、Artifact 清单和三种 truncated 标记。
- 尽力终止进程树。

Result 测试必须覆盖：

- 每 Call 只有一个 Result。
- 文本规范化。
- 结构化 JSON。
- text、structured 和 Artifact payload 共同占用同一个总量上限。
- structured JSON 只有完整 payload 可以使用 `application/json`；超限时不得保存部分 JSON。
- text 截断保持合法 UTF-8，调用方 Artifact 不保存与 media type 不一致的部分 payload。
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

结构化日志测试必须覆盖：

- recorder 容量、单调 `sequence`、稳定 `digest` 和不可变快照。
- 字段白名单拒绝 Prompt、正文、凭据和 Worker 完整环境。
- HTTP 成功、失败和成功修改的 `audit` 记录。
- Store 日志只在事务和 `state_revision` 提交后出现。
- Agent 与 Compaction ModelAttempt 的 preparation、CAS 派发、Provider 派发、首内容和终态。
- Call 的 `state=RUNNING` 与终态（兼容列 `EXECUTING`），以及 Capability Adapter 和 Worker 的开始、完成与失败。
- recorder 和异步 sink 抛错不改变业务结果。sink rejection 必须递增 `droppedSinkWrites`。

SQLite 集成测试必须执行完整 DDL，并启用 `PRAGMA foreign_keys=ON`。测试必须覆盖 `agent|compaction` 两种 ModelAttempt kind 的 owner NULL 组合、source kind/digest、Profile ID/version/digest、Request/preparation/Projection/Budget/Strategy/Schema/Tool order/Prefix/Cache metadata、Compaction 的 null Tool order 和占位 Cache metadata、Call source/state/outcome/`auto_review_passed` 组合、三项 usage 的 all-or-none 约束、LLM `provider_call_id` 非空、Direct Call `provider_call_id` 为空、partial unique 的 NULL 行为，以及 Tool ordinal 账本四元组错配。测试还必须拒绝孤儿或跨 Session owner，并在每组用例后执行 `PRAGMA foreign_key_check` 和 `PRAGMA quick_check`。

Preparation metadata 测试必须证明 Store 不能新增 format 1 行。新 Attempt 必须使用 format 2，并写齐全部必需字段，包括非 null `provider_cache_json`。DDL 中 format 1 的可空摘要必须保持可读，Route 必须返回 `null`。当前测试不得声称 `001-core.sql` 会把旧数据库转换为 format 1。

`001-core.sql` 至 `009-project-session-hierarchy.sql` 必须分别把 DDL/DML 和对应 `schema_migrations` 行原子提交。故障注入必须覆盖 DDL、DML 和写版本行失败。空库必须依次到达 version 9；已有 version 8 数据库必须保留原数据并原子升级到 version 9；version 9 失败时，version 8 schema 和数据保持不变，重新启动可以重试。验证必须证明八个 canonical-to-legacy trigger 存在、旧 trigger 已删除、legacy-only mutation 不改变 canonical 状态、唯一 live-object 索引使用 canonical 字段，以及 Call `QUEUED -> RUNNING -> TERMINAL/success -> yielded_at` 同时满足旧 CHECK 和 shadow projection。

Cache Planner 不得把旧 `volatile` 或 Dynamic Tail metadata 转换或读取为 Segment stability。Format 2 Attempt 只能写显式 `stable|dynamic|unknown` 和 Prefix Barrier。

Store 合同测试必须验证：`provider_retry` 逐字复制来源 Attempt 的全部 preparation metadata；fallback 固定 `source_digest`、Context revision/high water、适用的 Pending/配置来源和 Schema Manifest，同时接受 Runtime 提供的目标 Profile、Projection、Budget、Strategy、Tool Materialization、Request、Prefix/Cache metadata 和新 digest。Agent fallback 必须保持 Frozen Sampling Round `source_digest`。Compaction fallback 必须保持 Frozen Compaction Operation Source `source_digest`。来源 Attempt 已产生内容、Call、不是最新可重试失败或字段不满足约束时，整个 preparation 必须回滚。

`PrepareModelAttempt`、`PrepareOperationModelAttempt`、`CacheProjectionDecisions`、`FailStepPreparation`、`FailAutomaticCompactionRun`、`RetryFailedRun`、`StartModelAttempt`、`MarkAttemptContentStarted`、`CreateStreamCall`、`RecordIncompleteToolOrdinal`、`CompleteAutoReviewPolicy`、`FailOperationModelAttempt`、`CompleteCall`、`YieldStepResults`、`CommitCompaction` 和 `CommitReactiveCompaction` 必须使用并发竞争测试。

`CompleteCall` 与 `YieldStepResults` 竞争测试必须混合 `success|failed|cancelled|interrupted` Result 和乱序完成。任何 Call 尚未 `state=TERMINAL` 时不得写入部分 TurnGroup 或部分 Yield；全部完成后必须一次提交完整 Assistant Message、按 ordinal 排列的全部 Result、全部 Call 的 `yielded_at` 和 Tool continuation 标记。

`BeginStep` 提交后，Prompt 构造失败和 `PrepareModelAttempt` 失败测试必须验证 `FailStepPreparation` 以 CAS 终结 Step/Run、保留已经消费的 Message、没有活动 Attempt，且不创建空 Ledger。retry/fallback 或 Reactive Compaction 后无法创建下一 Attempt 时覆盖同一合同。

`CommitReactiveCompaction` 测试必须验证 Step/Attempt 状态、首内容为空、无 Call、未尝试标记、Context CAS、Attempt/Step CAS、正文复制、Override 映射、引用保留和原子回滚。

Compaction Attempt 必须覆盖 prepare、start、首内容、complete、fail、retry、fallback、旧 Attempt fencing 和进程重启不恢复 retry。测试必须验证 Compaction purpose 与 Run/Step owner。

Auto Review 必须覆盖进程内 retry/fallback、配置快照、Call revision fencing 和进程重启不恢复请求。Store 只能观察 `auto_review_passed=null|true|false`。测试不得依赖或断言 Review Attempt、Prompt、响应、usage、Profile、Cache、错误详情或尝试历史。

Run retry 测试必须证明 `RetryFailedRun` 只接受最近的 `COMPACTION_FAILED` Run，并复制目标 Message 和两个 Step pending 标记。普通模型失败、Step preparation 失败和 Recovery `state=TERMINAL`、`outcome=interrupted` Run 在没有新 Message 时必须返回 `RUN_NOT_RETRYABLE`。新用户 Message 必须创建独立 Run。

Direct Call 测试必须验证请求摘要冲突、Concurrency Analysis、回退 exclusive Claim、实例全局上限和 Adapter 上限。测试还必须验证无 Step、无 Partition 的执行和完成分支。

取消、通用 `CALL_TIMEOUT`、Worker `WORKER_TIMEOUT`、Model stream 失败和 Run 取消测试必须验证：Call 可以先进入终态，但 `ActiveExecutionLease` 只能在 Adapter Promise settled 或 Worker 进程退出后释放。Worker timeout/cancel 测试必须在 Promise settle 后立即确认直接子进程已经退出，不能用发出 kill 信号或终止辅助进程退出代替。Lease 保留期间，Claim、每 Step 槽、实例槽和 Adapter 槽都保持占用。

并发 admission 竞争测试必须证明 Claim 检查、三个并发上限、Lease 保留和 `StartCallExecution` CAS 位于同一临界区。Lease 释放测试必须证明 Partition Scheduler 和 Direct Call Coordinator 都会重新检查 `QUEUED` Call。

Task Archive 和 Controlled Purge 测试必须覆盖：

- 存在非终态 Run、Step、ModelAttempt 或 Call 时拒绝归档。
- 归档后拒绝 Message、Run、Call、Context 和 Capability 修改。
- 未清理的 Task 可以恢复。
- 归档后 Task 从 Runtime Snapshot 消失。恢复后 Task 和当前运行摘要重新出现。
- `historyRetention.purgeMode=manual|after_days` 和正整数天数校验使用配置与维护测试。
- `expected_revision` 冲突不执行归档、恢复或清理。
- 跨 Task Result/Artifact 引用和 pending Artifact 写入阻止清理。
- 数据库对象按 03 第 14 节的叶到根顺序在一个事务中删除，任一引用冲突全部回滚。
- 真实 SQLite 图必须包含多层 Parent/Subagent、Run retry chain、Side-Effect Ledger、ContextOverride、ContextItem 的 Message/Result/Artifact `RESTRICT` 引用和 owner-scoped collection revision。清理后 `foreign_key_check` 必须为空。
- Artifact 文件只在事务提交后删除。删除失败可以重试，不恢复数据库对象。

Runtime Snapshot 测试必须覆盖未归档 Task、Agent、AgentSession、PendingMessage、非终态 Run、当前 Step、关联 ModelAttempt/Partition/Call、attention 和 Capability Assignment/Loaded 摘要。它不得枚举完整终态历史或正文。达到实体上限时必须整体返回 `SNAPSHOT_TOO_LARGE`，不能截断。

历史 Route 必须覆盖 02A 第 2 节定义的 keyset、opaque cursor、过滤摘要、`collection_revision`、`PAGE_CURSOR_INVALID` 和 `PAGE_REVISION_CONFLICT`。无关集合的事务不得使 cursor 失效。同一集合任一 item 的返回字段变化必须使 cursor 失效。Message、ModelAttempt、Call、Result、Artifact 和 ContextOverride 必须能从摘要追踪到对象 Route；Partition 等 owner-scoped 摘要可以追踪到明确的分页 Route。归档 Task 的历史页在清理前保持稳定。

HTTP Contract test 必须为 02A 的每个核心 Route 验证 TypeBox Params、Query、Headers、Body、success、error、保留字段、状态码和 Content-Type。测试必须覆盖默认值、未知或重复 query、严格 integer/boolean 转换、共享 ID/digest/RFC 3339/UTF-8 文本/Model Reference Schema、Provider ID、MCP/LSP server ID 与 MCP header name 的实际 record key 规则、数组唯一性和上限、超过 1000 个 Group 的完整 Context 重排、Projection stage 枚举、缺失或重复 Idempotency-Key 和稳定 wire digest。空的响应正文和空配置候选必须可编码，普通 Message/Context 请求空正文必须拒绝。外部配置文件超过 2 MiB 时，Config GET 必须返回完整文件摘要、`content=null`、`content_omitted=true` 和规范 uint64 十进制 byte 大小，不返回超限正文。外部 `provider_call_id` 可以包含 Opaque ID 禁止但 Provider Schema 允许的 Unicode 或空格，ASCII control 和超过 byte 上限的值必须在 Provider ingress 和 Store 两层拒绝，并按 `MODEL_TOOL_BLOCK_INVALID` 终结流。Session、Message 和 Direct Call 缺少 Header 必须分别在通用 Schema 错误前返回 `428 SESSION_REQUEST_KEY_REQUIRED`、`428 MESSAGE_REQUEST_KEY_REQUIRED` 和 `428 DIRECT_REQUEST_KEY_REQUIRED`。Artifact 下载必须单独覆盖 `200`、单 Range `206`、`ETag`、`Content-Range` 和 `416`。

CORE-01 至 CORE-35 和 CALL-07 的 Contract test 还必须覆盖：detail 关联引用和敏感字段排除；四条 Batch Route 的 1 至 1,000 个唯一 ID、请求顺序、`missing_ids` 和同一 `state_revision`；CORE-09 的 Step/Call 独立 cursor 及 `(step_ordinal, call_ordinal, call_id)` 跨 Step 顺序；CORE-10 至 CORE-12 的持久化 replay、摘要冲突、目标校验和广播拓扑；TurnGroup 的真实多页和 Context revision 冲突；Projection Decision 的真实多页和独立 collection revision 冲突；Projection 写入和 reset 不改变 Context revision 或 `state_revision`；Step Output 的 `none|partial_attempt|assistant_message`；Capability assignment；Goal 截断与 source digest；Config options 和 Runtime diagnostics/storage；Task/Agent/PendingMessage CAS、Agent busy、完整 Pending 集合冲突；Session Timeline 过滤、分页与 revision；Artifact metadata 的路径排除、Direct Call 空归属和索引过滤；CORE-22、CORE-23 和 CORE-35 诊断窗口的敏感字段边界、`limit` 上限与 `after_sequence` 读取；实际 Route/Schema 派生的 OpenAPI 与 Access 安全描述；Prometheus 0.0.4 格式与低基数 label；CALL-07 的 user question、policy approval 与 MCP form/url answer 校验。CORE-10 至 CORE-12 缺少、重复或非法 `Idempotency-Key` 必须返回 `400 IDEMPOTENCY_KEY_INVALID`。

Revision wire 测试必须覆盖 `0`、JavaScript safe integer 边界以上的合法值、SQLite int64 最大值、前导零、负数、20 位溢出和非数字。`state_revision` 和 `metadata_revision` 必须使用精确整数比较；测试必须包含字符串字典序与数值顺序相反的值。`collection_revision` 必须分别覆盖规范十进制、`<task revision>:<archived_at>` 和 digest，并且只能执行完整字符串相等比较。

Health 测试必须证明 `/health/live` 和 `/health/ready` 不要求客户端 Header，也不创建 `TrustedIngress`。health-only listener 绑定后，pair 文件无效、migration 失败、Store 不可用或 Recovery 未完成时，ready 必须返回对应 503；其他路径必须在 Access 前返回同一 readiness 错误。响应不得泄露路径、Secret 或原始异常。初始配置、TLS 或端口绑定失败时进程退出，且不得回退到另一个 listener。

Context Preview 测试必须证明新增 PendingMessage 只改变 `pending_seq_high_water` 时，旧 Preview 也会被判为过期。响应必须同时返回 Context 两项水位、PendingMessage 高水位、配置摘要、Registry 摘要和完整 `budget_plan`。Budget Plan 测试覆盖 Universal TEL 的 expected/safe 双值、legacy `unavailable` 兼容配置、未知 Context Window、输出预留、安全余量、最大输入、超限数量和 `budget_verified=false`。未知 token 值必须为 `null`，不得使用 byte 或字符数代替。

Capability Catalog HTTP 测试必须覆盖 kind 枚举、ASCII 大小写折叠、非 ASCII 精确匹配、token AND 语义、四级 rank、无 locale 排序、live Registry `catalog_digest` cursor 和任一 Entry wire 字段变化后的失效。Registry 必须拒绝重复 `capability_id`。ContextOverride target Route 必须返回合法 selector、原事实读取引用、不透明 `source_digest`、覆盖冲突状态和 Session `context_revision`。客户端回传当前 digest 时创建成功，来源变化或回传旧 digest 时返回 `CONTEXT_OVERRIDE_CONFLICT`。

Message 幂等测试必须在原 PendingMessage 已被 `BeginStep` 消费后重放请求，并从 `message_ingress_requests` 返回原 `message_id`、`pending_seq` 和 `run_id`。Direct Call 幂等测试必须在 Definition 删除或升级后返回原 Call，不进入 Registry 解析。

Session 创建幂等测试必须覆盖首次创建、相同键和摘要重放、相同键不同摘要冲突、并发重复请求和关闭再重开 SQLite 后重放。每种重放都只能保留一个 aggregate Session、Root Agent、AgentSession、初始 Message/PendingMessage、`READY` Run 和 replay 行。MAINT-01 测试必须覆盖 `confirm=true`、缺失/false/额外字段、后台 cycle 并发时的 `skipped_running=true`、成功计数和响应/日志不含 Artifact 路径。

SSE Integration test 必须覆盖：

- `subscription.ready` 是每个订阅的 sequence 1，且后续事件在该订阅内连续递增。
- 订阅后缓冲事件，再读取 Runtime Snapshot。
- 握手期间正常提交时，Snapshot revision 可以大于 ready 水位。Snapshot 覆盖的业务和 metadata 事件被幂等丢弃，不得形成重握手活锁。
- Snapshot revision 小于 ready、相同 metadata revision 对应不同摘要、sequence gap 或业务 revision gap 触发重新握手。连续 `entity.changed` 只读取引用对象，不触发完整握手。
- `entity.changed` 对每个提交只发一个完整 change 集合。
- PendingMessage 创建事件必须携带对象 revision `0`；编辑和重排事件携带提交后的 revision；消费和撤回事件携带删除前的最后 revision。创建或修改事件的对象 Route 返回完整 `PendingMessageSummary`；消费竞态和删除事件返回 `404 PENDING_MESSAGE_NOT_FOUND`，客户端据此移除本地项。
- state revision gap、`metadata_revision` 前进、heartbeat、三个 digest 变化和 `instance_epoch` 变化触发重新握手。
- 缓冲区满时发送 `snapshot_required` 或直接断开。
- B 建立订阅并收到自己的 `subscription.ready` 时，A 的下一业务事件或 heartbeat sequence 仍连续。A 或 B 的单独 `snapshot_required` 不能在另一订阅中产生 sequence gap。
- Store 事件入队顺序与 `state_revision` 提交顺序一致。
- RuntimeEvent 入队失败不回滚业务事务，且后续心跳发现遗漏。
- Metadata 更新必须在 write lock 内按“替换可见状态、递增 `metadata_revision`、更新 mirror、入队 notice、释放锁”执行。Snapshot 和 subscription admission 不得读取新 revision 与旧状态的组合。
- 非 `entity.changed` publication 在入队前不含两个 revision。`entity.changed` 只携带 Store 提交的 `state_revision`。Event Bus 入队时从 mirror 补齐其余 revision，fanout 时才加入 `instance_epoch|subscription_id|sequence`。
- SSE 成功响应固定使用 `200` 和规定 Header。frame 使用 UTF-8、LF、单行 compact JSON 和完整空行。建连前错误返回 `ErrorEnvelope`，建连后错误发送 `snapshot_required` 或直接关闭。`maxBufferedBytes` 按完整待发送 frame byte 计算。

## 13. Shutdown 与 Recovery 测试

### 13.1 Shutdown

必须覆盖停止 ingress 和新派发、发送取消、宽限期、`FinalizeShutdown` CAS 和关闭 Store 的顺序。

故障测试必须验证：

- shutdown 开始后不创建 ModelAttempt retry、fallback、Reactive Compaction、Auto Review 或其进程内 retry/fallback、新 Step 或新 Call 派发。
- Prepare 与 Start 之间触发 shutdown 时，从未派发的 `state=PREPARED` Agent 和 Compaction Attempt 直接进入 `state=TERMINAL`、`outcome=cancelled`，不等待 Recovery。Agent、Automatic、Reactive 和 Manual/Fork owner 分别按 06 分册规则终结。
- 宽限期内确认完成的 Provider 和 Call 使用正常完成路径。
- 已确认 abort 的 Attempt、Call、Step 和 Run 在宽限期后提交 `state=TERMINAL`、`outcome=cancelled`。
- `state=RUNNING` Step（兼容列 `MODEL_STREAMING`）在 Provider abort 已确认但未收到正常 stream end 时，也设置 `stream_closed` 并与无 Call 的 Run 一起提交 `state=TERMINAL`、`outcome=cancelled`。
- 部分模型输出和已有 Call 形成可见 Side-Effect Ledger。
- `state=WAITING`、`wait_reason=policy_review` 的 Call 写 `auto_review_passed=false` 并形成取消 Result。Policy Runtime 在提交后取消进程内 Auto Review。
- Worker 未退出、Provider Promise 未 settled 或副作用无法确认时保留非终态，交给下一次 Recovery。
- shutdown CAS 不覆盖并发提交的正常终态。

### 13.2 Recovery

故障注入至少覆盖：

- `BeginStep` 提交后、模型派发前。
- `PrepareModelAttempt` 提交后、`StartModelAttempt` 前。
- `StartModelAttempt` 提交后、Provider 请求发送前。
- 首内容 CAS 前后。
- 模型流中。
- Call 创建后、派发前。
- `state=WAITING`、`wait_reason=policy_review` 的 Call 创建后、Auto Review 完成前。
- Auto Review 结果返回后、`CompleteAutoReviewPolicy` 提交前。
- `state=RUNNING` 提交后、Worker 启动前（兼容列为 `EXECUTING`）。
- Worker 已启动、Result 提交前。
- Result 提交后、Partition 推进前。
- 所有 Result 完成后、Yield 前。
- Yield 提交后、下一 Step 前。
- Compactor 返回后、`CommitCompaction` 前。
- Compaction 和 Preserved Segment 提交后、下一 `BeginStep` 前。
- `CommitReactiveCompaction` 提交后、模型重试派发前。
- Reactive 模型重试派发后、收到首个事件前。

验收结果：

- `state=RUNNING` Call 不自动重试（兼容列为 `EXECUTING`）。
- 可能有副作用时设置 `outcome_unknown=true`。
- 从未执行的 `QUEUED` Call 最多首次派发一次。
- `state=RUNNING` Step（兼容列为 `MODEL_STREAMING`）转为 `state=TERMINAL`、`outcome=interrupted`。
- `state=PREPARED` 和 `state=RUNNING` ModelAttempt 转为 `state=TERMINAL`、`outcome=interrupted`，旧事件不能复活它们。
- shutdown 已确认 abort 或 Recovery 中断 Automatic Compaction 时，通过持久化 purpose 和 owner Run 把 `READY` Run 设为 `state=TERMINAL`、`outcome=failed`、`error_code=COMPACTION_FAILED`，并保留 PendingMessage、Run 目标 Message 和两个 Step pending 标记。Manual/Fork Compaction 不修改 Run。
- `state=WAITING`、`wait_reason=policy_review` 的 Call 形成取消 Result，并写 `auto_review_passed=false`。Recovery 不恢复 Auto Review，迟到结果不能覆盖该状态。
- 中断 Attempt 存在 Call 时生成可供下一次 Context Build 读取的 Side-Effect Ledger ContextItem，且不重复生成。
- 同一 `attempt_id` 的失败、取消与重复 Recovery 竞争最多提交一组 Side-Effect Ledger Message、TurnGroup 和 ContextItem，并且只递增一次 Context ordinal 与 revision。
- `state=WAITING` Step（兼容列为 `WAITING_CALLS`）因执行中 Call 被 Recovery 中断时，已经 `state=TERMINAL` 的 ModelAttempt 保持不变，只有 Step/Run 进入 `state=TERMINAL`、`outcome=interrupted`。
- `state=WAITING` Step 无论是否存在 `state=RUNNING` Call 都进入 `state=TERMINAL`、`outcome=interrupted`。未执行 Call 取消，已终态 Call 保持不变，Recovery 不执行 Yield，也不在启动后派发该 Step 的 `QUEUED` Call。
- 普通失败、Cancel、shutdown 或 Recovery 终结 Run 时，如果同一 Session 仍有 PendingMessage，终结事务创建只承接这些消息的新 `READY` Run；它不复制旧目标或 pending 标记，也不恢复旧执行。`COMPACTION_FAILED` 不创建该后继 Run。
- 已提交 Result 不重复创建。
- Recovery 完成前不启动 Instance Claim Coordinator。
- 已提交的 Reactive Compaction 不重复提交，模型请求也不自动重试。
- 数据库中的 input/Profile/Prefix/Cache metadata 不足以恢复完整 Provider-neutral 来源视图。进程重启后不得据此创建 `provider_retry|fallback` Attempt。

## 14. Node.js 与 Bun

相同共享测试套件必须在 Windows 11 x64、Linux x64、macOS `darwin-x64` 和 `darwin-arm64` 上运行。Node.js 是这些平台的必测运行时。声明 Bun 兼容时，Bun 必须在已声明支持的平台上运行同一套测试：

- Contracts。
- HTTP。
- SQLite。
- Model fake。
- Partition Scheduler。
- Worker 协议。
- Recovery。

运行时或平台专用测试只验证入口、信号、路径和 Adapter 差异。它不能替代共享合同测试。

平台测试还必须覆盖：

- Windows 路径不区分大小写，Linux 路径区分大小写。
- symlink、Windows junction、别名和父子目录的保守冲突判断。
- Windows 进程树、Linux 进程组和 macOS 子进程树的超时与取消。
- SQLite、Artifact 原子写入、Config rename 和 Worker 输出限制。

默认发布先验证 Node.js。Bun 兼容失败时，发布状态必须明确，不得把未通过版本声明为兼容。

CI 使用 `ubuntu-latest`、`windows-latest`、`macos-13` 和 `macos-14` hosted runner 运行 Node 24 全量脚本，分别校验 Linux x64、Windows x64、macOS `darwin-x64` 和 `darwin-arm64`；CI 还运行 `pnpm run secret-scan`。声明 Bun 兼容时，固定 Bun 1.2.21 必须在相同平台矩阵上运行共享 Vitest 套件。GitHub 的 Windows hosted runner 不是 Windows 11 产品环境证明；正式发布仍必须在 Windows 11 x64、Linux x64 和已声明的 macOS 架构目标机执行本节平台测试。CI 结果不得替代该发布门槛。

### 14.1 Agent IR、Executive Runtime 与 AgentOps

Golden IR test 必须证明相同 Canonical State、来源版本和 Compiler version 产生相同 Agent IR、来源映射和 digest。不同 Model Harness Profile 可以产生不同 Provider-neutral Request，但不得改变 IR 来源事实。

User Intent Ledger、Evidence Receipt、Evidence Gain、Zero-Gain Streak、Progress Guard、Working Checkpoint、Verification Contract、Completion Gate 和 Subagent Barrier 必须覆盖来源缺失、来源变化、旧 digest、部分失败、`outcome_unknown` 和 Recovery。User Intent Ledger 不得从模型输出或隐藏 Memory 增加要求。派生结果不得写回来源事实，也不得在用户未声明验收条件时阻止完成。

Capability Virtualization 和 stable Proxy 必须复用 Assignment、Loaded、Attempt Schema Manifest 和 Policy。Worktree/Write Lease 必须转换为 Resource Claim，并与实例 Claim admission、`QUEUED -> RUNNING` CAS、取消、超时和 Recovery 竞争测试共用同一临界区。ACP、A2A、AG-UI 和 Remote Execution 只作为 Adapter 参加 Conformance Test，不得创建集中控制平面或第二套 Agent 状态机。

## 15. 性能基线

首个可运行实现必须测量：

- 空闲内存。
- Snapshot 延迟。
- Store queue wait。
- Context Build。
- Context Projection 各层和 token 计算。
- Context Budget Plan、Capability Catalog/Schema 物化和 Prompt 分段 digest。
- Processed Context、Context Strategy、Tool Materialization 和 Prepared Model Attempt build latency。
- Cache Planner 的 Provider-visible fingerprint、stability/barrier/divergence 诊断开销，以及启用与禁用时相同 Frozen Sampling Round 的 input/preparation digest。
- Provider Prompt Cache 启用与禁用时的请求延迟、命中率和可靠 token usage。
- Model Harness Profile 与 Provider Adapter/模型兼容检查开销。
- 完整 Compaction 与 Preserved Segment 复制。
- Tool block 到 Call 创建的延迟。
- Parallel Partition 启动延迟。
- Worker 启动。
- Result normalizer。

架构阶段不编造数值预算。实现取得基线后，维护者把预算写入测试配置和本册。

性能优化不得改变分区顺序、冲突规则或 Result 顺序。

### 15.1 Differential Benchmark 与扩展准入

新增或替换 Model/Profile、Context Strategy、Cache Planner、Provider/Capability/Execution/Protocol/Observability Adapter、Agent IR compiler、Context Object、Evidence/Verification、Capability Virtualization、Worktree/Write Lease、AgentOps 或 Remote Execution 时，评估必须满足：

1. 一次只改变一个候选，并与当前 Level 2 基线比较。
2. 两组使用相同任务语料、初始 Canonical State、Frozen Sampling Round 来源、Model Reference/Profile、Provider-neutral sampling 参数、Capability/Policy、Adapter version 和故障注入计划。
3. 非确定性模型使用多次独立 Sampling Round。报告必须保留原始样本、失败样本和不确定性，不能只展示最佳结果。
4. 至少比较 Task Success Rate、Tool block/Call 正确性、Policy 越界、普通 Call 失败隔离、`outcome_unknown`、Duplicate Side Effect Rate、Recovery Success Rate、input/output token、Cache Eligible/Hit Tokens、Cache Coverage、Processed Context/Planner/Provider latency、成本和存储增长。
5. Cache Planner、Context Strategy 或 Provider 差异必须通过固定 Frozen Sampling Round 隔离。候选不得借不同 Profile、Prompt、Schema 或 sampling 参数获得不可归因的结果。
6. 候选不得破坏 I1-I14。出现不变量回退时，报告必须单独列出，不能用平均质量或性能收益抵消。
7. 新 Adapter 必须通过 Contract、Error/Cancellation、Conformance、Golden IR/Request、Recovery 和 Runtime Compatibility Test。新 Strategy 必须通过来源保真、确定性、mutation、有效基线降级和 Differential Benchmark。
8. 维护者必须根据 benchmark 结果作出显式 Level 2 决策，并同步受影响 Level 3 与测试，扩展才可以成为默认实现。

一次分析报告、单模型结果、单次运行或报告生成时的代码快照都不能成为稳定规范。

### 15.2 实现依赖顺序

实现使用统一架构，但必须遵守依赖顺序：

1. 先固定 Kernel ABI、Port version、AdapterManifest、Fake、Conformance Test、Golden IR/Request、性能基线和故障注入。
2. 再实现 Model Harness Profile、Agent IR、Prepared Model Attempt、Processed Context、Tool Materialization、显式 Segment stability、Prefix Barrier 和 preflight/postflight Cache 生命周期。
3. 再接入 Reversible Context Object、按需 Retrieval、Evidence/Verification、Capability Virtualization、Worktree/Write Lease 和 AgentOps。
4. 最后接入 ACP、A2A、AG-UI、Remote Execution 和其他外围 Adapter。它们不得改变 Kernel 状态机或产品边界。

每一步都必须保持当前业务行为或通过显式 Level 2 决策改变行为。后一步不能绕过前一步的合同和测试。

Speculative execution 只有在副作用、幂等性和 Recovery 合同稳定后才能进入 Differential Benchmark。Sandbox Adapter 只有在安全边界和隔离需求明确后才能进入同一准入流程。两者都不能借实现依赖顺序取得默认支持状态。

## 16. 发布条件

发布前必须满足：

- 空库按顺序原子应用 `001-core.sql` version 1 至 `013-sessionless-direct-calls.sql` version 13。已有 version 10/11/12 数据库原子升级到 version 13，并保留原数据、Project、aggregate Session、默认 Workspace、Direct Call Workspace、Call/Result/Artifact 外键、`calls.user_prompt_json`、`calls.adapter_state_json` 和 `calls.parent_call_id`。记录旧名称 `workspace-session-hierarchy` 的真实 version 10 数据库还必须先原子应用 `009-workspace-to-project-compat.sql`，保留旧 Workspace-era Project/Task/Session/Agent 归属和历史调用，再继续 version 11/12/13。
- Windows、Linux 和 macOS 上创建 Project 时，领域 ID 保持 `project:<uuid>`，SQLite/Artifact locator 的自动目录只使用 `<uuid>` 路径段；Windows 不得因 `:` 非法路径字符留下无法打开的 Registry 记录。
- Access 白名单合同通过。
- 完整 HTTP Route Schema、Runtime Snapshot、历史分页和 SSE 握手合同通过。
- Config 和 Adapter 合同通过。
- Agent 树与 Message 复制属性通过。
- Context、Fork 和 Compaction 测试通过。
- ModelAttempt、Frozen Sampling Round、Prepared Model Attempt、Processed Context、Model Harness Profile、Context Strategy、Tool Materialization、Capability 发现/加载、Cache Planner 和 Provider Cache 合同通过。
- Policy 表驱动测试通过。
- Auto Review boolean-only Policy 生命周期和 `agent|compaction` 两种 ModelAttempt kind 的生命周期测试通过。
- 有序分区属性通过。
- Task Archive 和 Controlled Purge 测试通过。
- Worker、普通 Call 失败隔离、整批 Yield 和 Result 测试通过。
- MCP Client Port、Streamable HTTP、tools/list 分页/缓存提示、tools/call Header 镜像、JSON Schema、MRTR elicitation、`adapter_state_json` 和 Server 级失败隔离测试通过。
- shutdown 和 Recovery 故障注入通过。
- `pnpm run secret-scan` 通过；扫描覆盖工作树、暂存区和最近提交，并确认运行态数据库、日志、Artifact、构建物和测试输出路径不会被提交。
- 07 分册定义的结构化日志管线、轮转 JSONL 容量与保留、sink 失败隔离、Prometheus 低基数指标、有界 HTTP Trace 和关键 ModelAttempt/Call 记录合同通过。
- Windows 11 x64、Linux x64、macOS `darwin-x64` 和 `darwin-arm64` 的 Node.js 测试通过。
- 声明支持 Bun 时，已声明平台和架构上的 Bun 测试通过。
- 文档链接、术语、DDL 和状态值一致。

扩展 RuntimeEvent、外部日志接收器、外部指标协议、Trace Exporter、采样和 OTLP 的待定项不阻止实现原型。Fastify 的 `logger: false` 不得关闭 07 分册定义的独立 `StructuredLogRecorder`。发布说明必须列出尚未固定的外部接收器合同。Snapshot/SSE 握手、进程内结构化日志管线、轮转 JSONL、Prometheus 0.0.4 Route 和有界进程内 HTTP Trace 不属于待定项。未通过 Differential Benchmark、Conformance Test 和显式 Level 2 决策的扩展不得作为默认或已支持机制发布。

## 17. Provider-hosted PTC delivery boundary

当前交付必须验证 PTC 的静态合同和本地状态流：Provider capability gating、Lens-to-Provider lowering、`parent_call_id` migration、ordinal continuity、root/nested Policy、`POLICY_REQUIRES_DIRECT_CALL`、nested Result 不进入 Context、root-only Yield、Provider result normalization、单次 Provider request 且无 continuation persistence、Recovery 不重试和 secret-scan 覆盖。真实 Provider hosted-program event/caller metadata 仍需带有效凭据的 runtime 验证。

当前阶段不新增测试套件。根据仓库 `AGENTS.md`，使用现有 `pnpm run typecheck`、`pnpm run lint`、`pnpm run build` 和 `pnpm run secret-scan` 作为实际质量门禁；这些命令不能声称证明真实 Provider hosted runtime、外部模型行为、性能、跨平台或安全隔离。真实 Provider PTC、OpenAI Responses 行为、网络失败和 nested tool ordering 仍需后续 Contract/Integration/Runtime compatibility 验证。
