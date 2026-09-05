<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# 05 调用、执行和 Result

状态：设计参考，不是当前执行基线。实际执行行为以项目源码、migration、配置、脚本和可复核运行结果为准。

本册定义 Capability、Policy、Tool block、资源冲突、有序分区、Adapter、Worker 和 Result。

本册使用 canonical lifecycle 字段描述运行时状态：Run 使用 `state=READY|RUNNING|WAITING|TERMINAL` 和独立 `outcome`；Step 使用 `state=RUNNING|WAITING|TERMINAL` 和独立 `outcome`；ModelAttempt 使用 `state=PREPARED|RUNNING|TERMINAL` 和独立 `outcome`；Call 使用 `state=WAITING|QUEUED|RUNNING|TERMINAL`、`wait_reason`、独立 `outcome` 和可空的 `yielded_at`。Migration 007 添加并 backfill canonical 列；migration 008 起 Store 只以 canonical 字段作为 guard、query 和 mutation authority，canonical-to-legacy trigger 维护 `runs.status`、`steps.status`、`model_attempts.status` 和旧 `calls.state` shadow。API、Snapshot、RuntimeEvent 和新实现不得以旧列驱动状态。

## 0. Workspace path input

每个需要本地工作目录的 Adapter Input 都携带绑定 Agent 的 ordered `workspacePaths`。Root Agent 和 Subagent 通过 Store 的 Agent Workspace 解析取得路径；没有 Agent 的 Direct Call 使用 Project 默认 Workspace。第一个路径是相对路径的 primary path，绝对路径可以命中 Workspace 中的任一目录。Workspace 路径必须来自同一 Project，且已由 Executor 校验为真实、允许范围内的目录。

文件读写、编辑、glob、grep、终端命令和 Git 统一通过 Executor 使用 `workspacePaths`；LSP 的配置 `project`、file URI 和已存在祖先的真实路径也必须位于本次 Agent Workspace。并发分析使用相同的 Workspace paths 生成 Resource Claim。Executor 的检查包含 realpath/symlink/junction 边界，但不提供 OS Sandbox；Store 不在事务中执行这些 I/O。

## 1. Capability Registry

Registry 只包含核心装配代码显式注册的 Capability Definition 和 Adapter。

```ts
export type CapabilityKind =
  | 'command'
  | 'function'
  | 'tool'
  | 'mcp'
  | 'skill'
  | 'lsp'

export interface CapabilityDefinition {
  readonly id: string
  readonly version: string
  readonly name: string
  readonly kind: CapabilityKind
  readonly shortDescription: string
  readonly searchHints: readonly string[]
  readonly loadMode: 'eager' | 'deferred'
  readonly modelSurfaces: readonly ('callable_schema' | 'prompt_instruction')[]
  readonly inputSchema?: TSchema
  readonly outputSchema?: TSchema
  readonly inputSchemaDialect?: 'typebox' | 'json_schema'
  readonly promptText?: string
  readonly adapterId: string
  readonly staticEffectScope?: EffectScope
  readonly effectAnalyzerId?: string
  readonly concurrencyAnalyzerId?: string
  readonly resultNormalizerId?: string
  readonly defaultAssignment?: 'all_new_agents' | 'configured' | 'none'
  readonly timeoutMs: number
  readonly outputLimitBytes: number
}
```

Command 必须通过 Tool Definition 暴露给模型。普通文本不能创建 Command Call。

`modelSurfaces` 必须非空且不能重复。包含 `callable_schema` 时 `inputSchema` 必须存在；包含 `prompt_instruction` 时 `promptText` 必须存在。只有 `prompt_instruction` 的 Definition 不注册为 Provider Callable。同一 Skill 可以同时提供指令和 Callable surface，但两部分使用同一个版本和 Definition digest。

每个核心 Capability Adapter 必须通过 01 分册的 AdapterManifest 声明 Port、平台、运行时、Effect scope、并发、错误、取消和 Recovery 兼容。

核心 Registry 中的 `capability_id` 必须全局唯一。重复注册相同 ID 时，Registry 必须以 `CAPABILITY_CONFLICT` 拒绝该 Definition。核心不得按注册顺序覆盖 Definition。

### 1.1 核心交互 Capability

当前 v1 核心装配必须注册以下 Capability。Capability Registry 中的 `kind=command` 只能通过 `slash_command_run` 间接调用，不作为 Provider Callable Tool 直接执行。

| ID | kind | model surface | load mode | 静态 Effect Scope | 默认 Assignment |
|---|---|---|---|---|---|
| `read_file` | `tool` | `callable_schema` | `deferred` | `read_only` | `all_new_agents` |
| `write_file` | `tool` | `callable_schema` | `deferred` | `workspace_write` | `all_new_agents` |
| `terminal_command_run` | `tool` | `callable_schema` | `deferred` | `full` | `configured` |
| `git_run` | `tool` | `callable_schema` | `deferred` | `full` | `configured` |
| `edit_file` | `tool` | `callable_schema` | `deferred` | `workspace_write` | `all_new_agents` |
| `glob` | `tool` | `callable_schema` | `deferred` | `read_only` | `all_new_agents` |
| `grep` | `tool` | `callable_schema` | `deferred` | `read_only` | `all_new_agents` |
| `update_plan` | `tool` | `callable_schema` | `eager` | `workspace_write` | `all_new_agents` |
| `update_todo` | `tool` | `callable_schema` | `eager` | `workspace_write` | `all_new_agents` |
| `ask_user` | `tool` | `callable_schema` | `eager` | `read_only` | `all_new_agents` |
| `slash_command_list` | `tool` | `callable_schema` | `eager` | `read_only` | `all_new_agents` |
| `slash_command_run` | `tool` | `callable_schema` | `eager` | `full` | `all_new_agents` |
| `subagent_wait` | `tool` | `callable_schema` | `eager` | `read_only` | `all_new_agents` |
| `revert_call` | `tool` | `callable_schema` | `deferred` | `workspace_write` | `none` |

核心内置 `/compact` 和未来由 Plugin Runtime 注册的 Command 使用 `kind=command`。它们使用 `prompt_instruction` surface，由 `slash_command_run` 解析 `/` 前缀、校验参数并调用已注册 Adapter。Command 只能来自核心程序或 Plugin 注册，不读取工作区文件；未注册命令返回 `SLASH_COMMAND_NOT_FOUND`。

## 2. Assignment、Catalog、Loaded 与 Attempt Manifest

Capability Resolver 从 `agent_assigned_capabilities` 生成完整 Catalog。Catalog Entry 只包含 `id`、`version`、`kind`、短描述、搜索提示、加载模式、model surfaces 和 Definition digest。完整 Skill 正文、Callable Schema、MCP 描述和 Command/LSP 说明不得进入 Entry。Resolver 可以为大型 Definition 提供稳定 Proxy，但 Proxy 只能解析 Assignment 内的版本化 Definition。

Prompt 中的 Catalog View 是完整 Catalog 的稳定预算视图。它只由 Assignment、load mode 和 Definition metadata 决定，不写入当前 Loaded 标记；先列 eager Entry，再按 `kind + capability_id + definition_version` 填入 deferred Entry。这样，加载 deferred Capability 不会使 Catalog 前缀本身变化。超过 Catalog 预算时，末尾必须包含各 kind 的省略数量和使用 `capability_search` 的机器可读提示。省略只影响目录视图，`capability_search` 仍搜索完整 Catalog。

`capability_search` 是核心 eager Capability：

```ts
export interface CapabilitySearchInput {
  readonly query: string
  readonly kinds?: readonly CapabilityKind[]
  readonly limit?: number
  readonly load?: readonly string[]
}
```

搜索只在当前 Agent Catalog 中执行。核心搜索使用以下确定性规则：

1. 把 ASCII `A-Z` 转为 `a-z`。其他 Unicode code point 保持不变。不得执行 locale-sensitive case folding 或 Unicode normalization。
2. 按一个或多个 ASCII whitespace 拆分 query。忽略拆分产生的空 token。没有 token 时返回 Schema 错误。
3. 对 `capability_id`、`name`、`kind`、`shortDescription` 和每个 `searchHint` 应用相同的 ASCII 大小写转换。
4. 每个 query token 必须是至少一个候选字段的连续 code point 子串。
5. 精确匹配完整 `capability_id|name` 的结果 rank 为 0。前缀匹配完整 `capability_id|name` 的结果 rank 为 1。全部 token 都在 `capability_id|name` 中匹配的结果 rank 为 2。其他匹配结果 rank 为 3。
6. 结果按 `rank + kind + capability_id + definition_version` 升序排列。字符串使用 Unicode code point 顺序，不使用 locale collation。

`limit` 的核心范围为 1-20。`load` 中的 ID 必须来自本次查询结果并仍位于 Assignment；成功后写入 Loaded 集合。Result 返回匹配 Entry、已加载 ID 和 `effective_from=next_eligible_model_attempt`。该值表示下一次 `reason=initial|reactive_compaction` preparation；`provider_retry|fallback` 继续使用固定 Manifest。搜索不得调用外部模型或把 Definition 加入当前流。

`capability_search` 只查询时 Effect Scope 为 `read_only`；携带非空 `load` 时按 Harness 内部状态写入处理，核心默认 Scope 为 `workspace_write`。这两个范围都必须经过 Agent 当前 Policy。Assignment 表示可加载上限，不等于自动批准加载 Call。

### 2.1 Project Skill instruction surface

Project Skill 只来自 Project 默认 Workspace 的 `skills`、`.agents/skills`、`.codex/skills`，按 Workspace path 顺序和该目录顺序确定冲突优先级。每个 root 只发现直接子目录内的 `SKILL.md`；目录名规范化为 `skill:<name>`。Discovery 最多读取前 8192 byte 以取得首个 H1 metadata，不读取正文或 resource。重复 ID 保留优先来源并记录 `capability.skill_conflict`，不得覆盖。

`capability_search.load` 必须先基于该 Agent 已提交的 Assigned Catalog 排序搜索，并确认每个 requested ID 位于本次有界搜索结果且属于 Assignment，再读取完整正文。Loader 每次加载重新解析真实路径并验证仍在其发现 Workspace，拒绝 symlink/junction escape；正文按 SHA-256 digest 复用本地 immutable cache。全部 Skill Definition 必须先完成 Registry replacement validation；该 Agent 的 Assigned Definition refresh 和 Loaded 写入必须在同一个 Store 事务中提交，随后在返回 Call Result 前同步替换 Registry。任一步失败不得提交部分 Agent refresh/load。历史 Manifest 不变，新正文只进入下一 eligible ModelAttempt。`SKILL.md` 中的 resource reference 只是指令正文；读取 resource 必须另走普通 Workspace Capability。

### 2.2 LSP stdio Adapter

`lsp_request` 使用 `kind=lsp`、`adapterId=core.lsp.stdio` 和 deferred/configured Assignment。模型输入仅包含 `server_id`、可选 `session_id`、method 和 params；command、args、project、initialization options、frame limit 和 buffer limit 只能来自 restart-only `lspServers`。Pool 按 `server_id + project + session_id` 复用普通 OS 子进程；子进程环境只包含固定启动 allowlist，不继承 Provider key 或其他 Server Secret。同一 key 的首次 initialize 进入进程内临界区，之后允许协议 request 并发。Pool 最多保留 32 个 session，按最近使用顺序淘汰并关闭最旧 session。AbortSignal 发送 `$/cancelRequest`，进程关闭、stdin 写失败或 protocol failure 后下一次调用创建新 session。Pool closing 后拒绝新请求。Pool close 对已初始化 session 先发送 1 秒有界 `shutdown` 请求，再发送 `exit` 通知；协议关闭失败、无效 frame/header/JSON 或进程未退出时执行有界 TERM/KILL，不能无限阻塞 Server shutdown。

模型 method allowlist 只包含 document sync、diagnostics、hover、definition、references、rename、code action、completion、project diagnostics 和 project symbol。initialize、initialized、shutdown、exit、`$/cancelRequest`、server `project/applyEdit` 和 opaque execute-command 不对模型开放。带 method 和 ID 的 server-to-client request 返回 JSON-RPC `-32601`，不能命中 Lens pending response map；无 ID notification 最多保留 128 条，累计正文不得超过 session buffer limit。Abort 发送 cancel 失败时仍必须拒绝本地 pending request，不能使 Call 永久等待。

配置 project、所有 `file:` URI 和 URI 已存在祖先的真实路径必须位于本次 Agent Workspace。Header 上限为 8192 byte，默认 frame/buffer 上限为 8/16 MiB，且 buffer 必须容纳 frame 加 header。rename/code action 保守使用 `workspace_write` Effect；其余允许方法使用 `read_only`。该 Adapter 与 Server 使用同一 OS 用户，不构成 Sandbox。

### 2.3 MCP Capability Adapter

MCP Tool 的 `CapabilityDefinition` 使用 `kind=mcp`、`modelSurfaces=['callable_schema']`、`inputSchemaDialect='json_schema'`、`staticEffectScope='full'`、`concurrencyAnalyzerId='mcp.http'` 和 `defaultAssignment='configured'`。每个 MCP Server 的工具使用 `mcp.<server-id>.<tool-name>` 命名；超出 ID 长度或字符集时使用包含 Server/Tool digest 的稳定 ID。Registry 不把 MCP 工具当作核心 `tool` 或 `command` 覆盖。

`McpClientPort` 只暴露 `listTools` 和 `callTool`。`McpHttpClient` 实现 MCP `2026-07-28` Stateless Streamable HTTP：每个 request 都是独立 `POST`，同时接受 JSON 和 request-scoped SSE response；它发送 `MCP-Protocol-Version`、`Mcp-Method`、`tools/call` 的 `Mcp-Name`、必要的 `Mcp-Param-*` 和 `params._meta`。它不执行 `initialize`、不使用 Session ID、stdio、旧 HTTP+SSE、Resources、Prompts、Tasks 或 OAuth。

`tools/list` 使用 opaque cursor 继续分页；每页的 `ttlMs` 和 `cacheScope` 仅作为缓存提示。MCP discovery 失败或单个工具的 JSON Schema、工具名或 `x-mcp-header` 无效时，Registry 跳过该 Server/Tool 并记录诊断，不阻断其他 Capability。`x-mcp-header` 只能来自静态可达的 string、integer 或 boolean property，值按 MCP Base64 sentinel 规则编码后写入 `Mcp-Param-*`。

`tools/call` 的完整结果交给 Result normalizer：text 进入文本，image/audio/embedded blob 进入 Artifact，resource link 和 `structuredContent` 进入 structured JSON；`structuredContent` 存在时必须通过 `outputSchema`。MCP `isError=true` 形成 `MCP_TOOL_EXECUTION_FAILED`，协议、Schema、网络和 Server 错误分别形成 `MCP_PROTOCOL_ERROR` 或 `MCP_SERVER_UNAVAILABLE`。

MCP 只接受 MRTR 的 `input_required`，且当前只处理 `elicitation/create` 的 form/url 请求。Form 的顶层 `content` 必须是 MCP 允许的 primitive map 并符合 `requestedSchema`；URL response 必须省略 content。Adapter 返回 `waitForUser` 后，Execution Runtime 使用 `PauseCallForUser` 把请求写入 `user_prompt_json`，把 `requestState`/`inputResponses` 写入 `adapter_state_json`，并释放执行 Lease。用户通过 `AnswerCall` 的 revision CAS 提交 response 后，Call 回到 `QUEUED`，Adapter 以新的 JSON-RPC request ID 重试；`requestState` 只原样回显，不解析或修改。

核心 `capability_search` Adapter 不直接访问 SQLite。它在执行阶段通过 Capability Port 计算匹配，在需要加载时提交 `LoadAgentCapabilities` Store Command，提交成功后才生成规范化 Result。模型流随后失败时不回滚已提交加载；Side-Effect Ledger 会记录该 Call，且新 Definition 仍只对下一次 eligible fresh/reactive ModelAttempt 可见。

用户可以通过 UI 加载或卸载 deferred Capability。加载状态变化只影响后续 `PrepareModelAttempt(reason=initial|reactive_compaction)`，不改变已创建 Attempt；`provider_retry|fallback` 必须复用原 Manifest。eager Capability 不能卸载。加载和卸载都不能改变 Assignment，也不能绕过 Call 时的 Policy。

`PrepareModelAttempt` 从事务中同一时刻的 Assigned/Loaded 集合快照选择本次输入并生成 Attempt Schema Manifest。默认选择全部 eager 和 Loaded deferred Definition；若预算无法容纳完整有效 Callable Schema 或 instruction 正文，Builder 必须返回可诊断的 `MODEL_CONTEXT_LIMIT`，不得截断 Definition 或静默换成别的 Capability。Manifest 按 `kind + capability_id + definition_version` 固定 canonical tool order，并按该顺序把每项实际发送的全部 model surface 复制到 `attempt_capability_schemas`。

Tool Materialization 必须保留 Manifest order，并为 `callable_schema` 与 `prompt_instruction` 生成 Provider-neutral 输入。它不得再次排序、按 Provider 偏好重分组或从当前 Registry 补充 Definition。Model Compiler 和 Provider-visible fingerprint 都必须使用同一个 `tool_order_digest`。

Definition 的 `callable_schema` surface 进入 Provider Tool/Function 容器，`prompt_instruction` surface 进入稳定 Capability Prompt 段。两者都属于 Attempt Schema Manifest 和预算。Model Gateway 和 Call Coordinator 只能使用当前 Attempt Manifest 中包含 callable surface 的 Definition。

Manifest 创建事务必须验证 `AttemptSchemaManifest ⊆ LoadedCapabilities ⊆ AssignedCapabilities`。创建后，Manifest 是 ModelAttempt 的不可变历史输入；卸载 deferred Capability 或刷新 Assignment 只改变后续 Attempt，不能修改历史 Manifest，也不要求历史 Manifest 继续是当前集合的子集。

手动刷新前，既有 Agent 保持原 Assignment Definition JSON 和摘要。Registry 中出现同名新 Definition 时，系统不得静默替换。刷新重建 Assignment 和 Catalog，并只保留摘要仍匹配的 Loaded deferred Definition。

Adapter 在执行前已经不存在时，Call 使用 `CAPABILITY_UNAVAILABLE` 失败。

## 3. Effect Scope

```ts
export type EffectScope =
  | 'read_only'
  | 'workspace_write'
  | 'external'
  | 'full'
```

Definition 可以声明静态范围。动态 Capability 使用 Effect Analyzer。

```ts
export interface EffectAnalysisInput {
  readonly capability: CapabilityDefinition
  readonly arguments: unknown
  readonly resolvedTargets: readonly ResolvedTarget[]
}

export interface EffectAnalysis {
  readonly scope: EffectScope
  readonly reason: string
}
```

以下情况必须返回 `full`：

- 没有静态范围和 Effect Analyzer。
- Analyzer 抛错或超时。
- 参数不能完整解析。
- 目标不能规范化。
- Capability 可以执行任意命令或代码。

Shell 和通用 Command 默认是 `full`。

## 4. Policy

Policy 预设保存在当前热加载配置中。Agent 保存预设名称。

Call Coordinator 在完整 Tool block 到达时：

1. 读取 Agent 的预设名称。
2. 读取当前配置中的 Capability policy。
3. 读取 Effect Scope。
4. 计算 `auto` 或 `ask`。
5. 把使用的 policy 和 scope 写入 Call。

| policy | 自动通过范围 |
|---|---|
| `read_only` | `read_only` |
| `workspace_write` | `read_only`、`workspace_write` |
| `external` | `read_only`、`workspace_write`、`external` |
| `ask` | 无 |
| `auto_approve` | 不直接通过；进入 Auto Review |

范围超过自动通过范围时，Call 进入 `state=WAITING` 且 `wait_reason=user_input`。缺失 preset 或 Capability policy 时，也进入该状态。Policy 为 `auto_approve` 时，Call 进入 `state=WAITING` 且 `wait_reason=policy_review`。Auto Review 明确批准后才进入 `QUEUED`；其他结果进入 `state=WAITING` 且 `wait_reason=user_input`。

Policy Engine 只读取一次当时可见的配置快照。该读取不与配置热加载同步。Policy 热加载只影响之后读取到新值的 Call。现有 `WAITING`、`QUEUED`、`RUNNING` 和 `TERMINAL` Call 不重新判定。

Auto Review 是 Policy Runtime 的异步判定，不是 Model Runtime operation。Policy Runtime 使用 `roles.auto-review`。该 Role 与其他角色使用相同 Schema，但 Auto Review 只读取 `model`、`modelReasoningEffort` 和 `providerRouting`。它不得读取 `policyPreset`、`capabilities` 或 `contextStrategy`，也不得创建 ModelAttempt。

Policy Runtime 从 Step 的 `goal_message_ids_json` 构造 `CurrentGoalView`。该列表是当前 Run 截至该 Step 已消费的全部 PendingMessage 快照。Tool continuation Step 没有消费新 Message 时沿用上一列表。Runtime 按已保存顺序读取这些 Message，并稳定序列化 Message ID、origin、origin Agent、正文 byte length、正文 SHA-256 和正文。完整序列化超过 `autoReview.goalMaxBytes` 时，Runtime 在 UTF-8 code point 边界保留等量头尾正文，并记录省略 byte 数。奇数字节保留给头部。该视图只存在于当前进程。

Auto Review 输入包含固定 Policy prompt、`CurrentGoalView`、Capability Definition 摘要、规范化参数、解析目标、Effect Scope 和 Resource Claim。Policy Runtime 在进程内冻结输入和有效 Role。Retry 和 fallback 必须复用该输入和 Role。每个目标都使用完整 `provider/model` Model Reference。`autoReview.timeoutMs` 覆盖本次判定的全部 retry 和 fallback。Policy Runtime 不运行 Model Harness Profile、Context、Cache、Tool 或 ModelAttempt 流程。

Auto Review 输出只接受以下结构：

```ts
export interface AutoReviewPolicyOutput {
  readonly decision: 'approve' | 'escalate'
}
```

只有结构化 `approve` 表示通过。`escalate`、拒绝性文本、无效结构、超时、Provider 错误、取消或 retry/fallback 耗尽都表示未通过。Store 只保存 `auto_review_passed`。Policy Runtime 不保存 Prompt、响应、reason、错误、usage、Cache、Profile 或尝试记录。结构化日志和 RuntimeEvent 只能引用 Call ID 和最终 boolean，不得记录 Review 模型调用详情。

用户批准后，Call 进入 `QUEUED`。用户拒绝后，Call 形成取消 Result，并以 `state=TERMINAL`、`outcome=cancelled` 结束。

`ask_user` Adapter 不执行外部动作。它的 Call 创建为 `state=WAITING`、`wait_reason=user_input`，并在 `user_prompt_json` 保存：`version=user-question-v1`、问题、可选项、`allowFreeform` 和 `multiSelect`。Policy `ask`、超出允许 Effect Scope 和 Auto Review 未通过也生成同一协议；答案只能通过 `AnswerCall` 校验并提交为 `QUEUED`。

## 5. Tool block

Provider Adapter 必须明确发送 `tool_end` 和稳定 `toolOrdinal`。`toolOrdinal` 按 LLM 返回的 Tool choice 逻辑顺序从 1 开始。Call Coordinator 不使用括号计数或普通文本猜测 Call，也不得按 `tool_end` 时间重新编号。`providerCallId` 必须先通过 04 分册的外部 ID 验证；无效 ID 不得进入本节处理顺序或 Tool ordinal 账本，当前流按 `MODEL_TOOL_BLOCK_INVALID` 失败。

处理顺序：

1. 读取 Provider Call ID 和 `toolOrdinal`。
2. 解析 Capability selector。
3. 解析完整参数 JSON。
4. 从 `attempt_capability_schemas` 读取该 Attempt 实际发送的 Definition。
5. 校验 input Schema。
6. 解析目标。
7. 计算 Effect Scope。
8. 计算 Policy。
9. 计算并发分析。
10. 提交 `CreateStreamCall`。`call_ordinal` 必须等于 `toolOrdinal`。

步骤 2-9 在事务外执行。同一 ModelAttempt 的 Tool block 必须由一个顺序协调器处理。Provider Adapter 必须按 ordinal 交付完整 block。协调器收到连续 ordinal 后立即提交 Call、更新开放分区并唤醒 Scheduler，不等待后续 block 或 `stream_end`。

selector、参数或 Schema 无效，或者 selector 不在当前 Attempt Manifest 时，协调器仍创建 validation error Call。`requested_capability` 保存原 selector 或固定值 `<missing>`。无法解析 Definition 时，`capability_id` 和 Definition 摘要为 `null`；已 Assigned 或 Loaded 但未进入当前 Attempt 时使用 `CAPABILITY_NOT_LOADED`。该 Call 不经过 Policy，固定以 `QUEUED` 进入 serial Partition。轮到该屏障时，系统生成失败 Result，不调用 Adapter。

顺序协调器把 `stream_end` 和 `stream_error` 当作 Attempt 级屏障。它必须按 ordinal 处理此前所有 Tool block。完整 block 调用 `CreateStreamCall`。已确认不完整的 block 调用 `RecordIncompleteToolOrdinal`，但不创建 Call。记录缺口后，协调器立即提交后续已完整的连续 block。全部 ordinal 进入账本后，协调器才提交 `CloseModelStream` 或 `FailModelStream`。协调器不等待 Call 执行完成。满足 04 分册第 12.3 节条件的 Prompt 大小错误先进入 Reactive Compaction。恢复不适用或失败时，协调器才提交 `FailModelStream`。媒体大小错误直接提交 `FailModelStream`。

## 6. 并发分析

```ts
export type ResourceAccess = 'read' | 'write' | 'exclusive'

export interface ResourceClaim {
  readonly key: string
  readonly access: ResourceAccess
}

export interface ConcurrencyAnalysis {
  readonly safe: boolean
  readonly claims: readonly ResourceClaim[]
  readonly reason: string
}
```

Concurrency Analyzer 必须使用完整参数和已解析目标。它不能只使用 Capability 名称。

### 6.1 资源键

资源键必须使用稳定命名空间：

```text
file:<canonical path>
directory:<canonical path>
project:<project id>
url:<canonical URL or authority>
process:<logical process id>
adapter:<adapter id>:<resource>
global:<resource>
```

Windows 文件键使用规范化绝对路径和不区分大小写的比较。Linux 文件键使用规范化绝对路径和区分大小写的比较。无法确认 symlink、Windows junction、别名或父子目录重叠时，Analyzer 返回不安全。

`claimsConflict`（`src/runtime/capabilities.ts`）实现了其中的两条：文件型资源按父子包含关系判定重叠（声明某个目录的 Call 与声明其中某个文件的 Call 必须冲突），并在文件系统不区分大小写的平台（Windows、macOS）上折叠大小写、在 Linux 上保留大小写。非路径资源（`network`、`mcp:<id>`、`agent:<id>`）只按完全相等匹配。折叠和包含判定只会增加冲突、不会隐藏冲突，符合"无法确定并发安全时使用串行分区"。

**symlink、Windows junction 和别名不在 Claim 层解析，而是在 Executor 层不再需要解析。** Claim 计算必须与 `QUEUED -> EXECUTING` CAS 同处一个同步临界区，不能做 I/O，而且文件在 Executor 上（可能是另一台机器），Core 无论如何都无法自己 realpath。因此正确性不依赖 Claim 的路径精度：Executor 按 `WorkspaceFiles.canonical()` 解析出的真实路径给"读旧内容—记录—写盘—确认"整段加锁（`FileHistory.serialize`），同一个文件的两种拼写因此共用一把锁。Claim 在这里的作用是调度优化，不是同一文件并发写的唯一防线。

`revert_call` 的 Claim 优先使用目标 Call 的 **Result** 里 Executor 报告的 `relative_path`——那是 realpath 解析后的路径，所以通过 symlink 写入的目标与任何其他拼写得到同一个资源名。只有还没有 Result 的 Call 才退回请求参数里的 `path`（朴素解析，看不穿链接）。与 `write_file`/`edit_file` 共用同一个资源命名助手。任何无法解析的目标（未知 Call、非文件 Capability、缺少 `path`、跨 Workspace）都退回 `{ resource: '*', mode: 'write' }`。

Adapter 可以定义自己的资源键，但必须包含 Adapter ID。

### 6.2 冲突

两个 Claim 在以下情况冲突：

- 相同或重叠资源上的 write/write。
- 相同或重叠资源上的 write/read。
- 相同或重叠资源上的 read/write。
- 任一 Claim 为 exclusive，且资源范围相交。

read/read 默认兼容。

写操作只有在 Analyzer 明确返回 safe，且资源集合与开放分区兼容时，才可以并发。

### 6.3 Fail-closed

以下情况返回 `safe=false`：

- 没有 Concurrency Analyzer。
- Analyzer 抛错或超时。
- Claim 不完整。
- 目标解析失败。
- 资源别名不明确。
- 实现不能证明调用可以并发。

Fail-closed 结果必须包含 `key=global:unclassified, access=exclusive` 的回退 Claim。该 Claim 让无法分类的 Call 在全实例中串行。

Policy 的 `auto_approve` 不改变该结果。

## 7. 在线分区

Store 使用 Provider Adapter 提供的 Tool choice ordinal 作为 `call_ordinal`。Store 必须拒绝重复、未登记缺口的跳号提交或与 Provider Call ID 不一致的 ordinal。`attempt_tool_ordinals` 必须连续记录 `call|incomplete` disposition。连续完整 block 可以立即进入开放分区并执行。

```ts
export interface PartitionDecision {
  readonly kind: 'parallel' | 'serial'
  readonly joinOpenPartition: boolean
  readonly reason: string
}
```

`isConcurrencySafe(input, openPartition)` 使用 Concurrency Analysis 和开放分区 Claim。

分区算法：

1. 如果没有开放分区，安全 Call 创建 parallel 分区。
2. 如果安全 Call 与开放 parallel 分区兼容，它加入该分区。
3. 如果 Call 不安全或冲突，Store 关闭开放分区。
4. Store 为该 Call 创建一个 closed serial 分区。
5. serial 分区之后的安全 Call 创建新 parallel 分区。
6. 当前 Attempt 的 `stream_end` 关闭最后一个开放 parallel 分区。

Parallel 分区到达队首后可以立即执行。只要该分区仍开放，后续兼容 Call 可以加入并立即争取并发槽。

Serial 分区只包含一个 Call。

## 8. Partition Scheduler

Scheduler 只能启动没有未完成前置分区的 Partition。

Parallel 分区中的 Call 可以并行执行。Execution admission 检查：

- 每 Step 并发上限。
- 实例全局并发上限。
- Adapter 自己的并发上限。

Instance Claim Coordinator 使用一个共享临界区完成以下动作：

1. 比较当前进程中的全部 Resource Claim。
2. 检查实例全局并发上限。
3. 检查 Adapter 并发上限。
4. 对 LLM-owned Call 检查每 Step 并发上限。
5. 保留包含 Claim 和槽的 `ActiveExecutionLease`。
6. 执行 `StartCallExecution` CAS。

CAS 失败时，Coordinator 立即释放 Lease。存在 Claim 冲突或没有可用槽时，Call 保持 `QUEUED`。正常完成时，Result 事务提交后释放 Lease。取消、超时、Model stream 失败或 Run 取消先把 Call 置为 `state=TERMINAL`，但必须等到底层 Adapter Promise settled 或 Worker 进程退出后再释放 Lease。

Lease 释放后，Coordinator 必须同时唤醒 Partition Scheduler 和 Direct Call Coordinator。Recovery 必须先终结旧物理 `EXECUTING` Call，再启动 Coordinator；对外输出使用 `state=RUNNING` 到 `state=TERMINAL` 的 canonical 投影。

`state=WAITING` 的 Call 保留在所属分区，并由 `wait_reason` 区分复核或用户输入。Parallel 分区中的其他可执行 Call 可以执行，但整个 Partition 必须等待复核或用户决定。Serial 分区中的等待 Call 会阻止后续 Partition。

Partition 完成需要：

- Partition 已关闭。
- 所有 Call 已进入 `state=TERMINAL`，并已有规范化 Result。

一个 Call 失败不取消同分区其他 Call。失败也不阻止后续 Partition。

## 9. Call 生命周期

```text
WAITING(wait_reason=policy_review|user_input) -> QUEUED -> RUNNING -> TERMINAL
WAITING(wait_reason=policy_review|user_input) -> TERMINAL(outcome=cancelled)
```

自动通过的 Call 从 `QUEUED` 开始。

`auto_approve` Call 从 `state=WAITING`、`wait_reason=policy_review` 开始。Store 只持久化 Call。Auto Review 明确批准后，Store 写 `auto_review_passed=true` 并进入 `QUEUED`。其他结果写 `auto_review_passed=false`，改为 `state=WAITING`、`wait_reason=user_input`。

Store 使用 canonical state 和 revision CAS。只有成功提交 `QUEUED -> RUNNING` 的执行者可以调用 Adapter。

`outcome` 独立于 state：

- `success`
- `failed`
- `cancelled`
- `interrupted`

`state=TERMINAL` 必须有 Result 和非空 `outcome`。Result 进入 Context 后，Store 设置 `yielded_at`；这不是额外的 Call state，也不改变 `state=TERMINAL`。

## 10. Direct Call

Direct Call 来自已验证客户端。它不属于 Step 或 Partition。

处理顺序：

1. 校验 `Idempotency-Key`。
2. 解析当前 Project 的有效 Workspace。兼容请求提供 `session_id` 时校验同 Project 归属；无 Session 请求以 `wire-request-v2` 计算摘要，兼容请求保留 `wire-request-v1`。
3. 调用 `LookupDirectCallRequest`。摘要一致时立即返回原 Call，冲突时失败。
4. 只有新请求才从当前 Registry 解析 Capability。
5. 解析参数和目标。
6. 校验 Schema。
7. 使用空的开放分区计算 Effect Scope 和 Concurrency Analysis。
8. 调用 `CreateDirectCall`。普通 Capability 在事务中创建带 `concurrency_json` 的 `QUEUED` Call；`ask_user` 创建 canonical `state=WAITING`、`wait_reason=user_input` 的 Call，并以兼容 admission 值 `WAITING_USER` 写入旧列，同时保存 `user_prompt_json`。
9. 提交后等待 Direct Call Coordinator 派发，或等待 `AnswerCall`。
10. 保存规范化 Result。

Direct Call 不经过 Agent Policy。它仍需要可用 Definition 和 Adapter。

Direct Call 也必须经过 Instance Claim Coordinator。它不参加 Step Partition 排序。Direct Call Coordinator 把 admission 交给 Instance Claim Coordinator。该 Coordinator 在共享临界区中检查实例全局并发上限、Adapter 并发上限和 Claim。Direct Call 不占用每 Step 并发槽。

`client_id + Idempotency-Key` 唯一。重复请求的 wire 摘要一致时，Server 返回原 Call。该路径不读取当前 Registry。内容冲突时返回 `DIRECT_REQUEST_KEY_CONFLICT`。

Direct Call 通常停在 `state=TERMINAL`。Include 创建 ContextItem，但不改变 Direct Call state，也不复制 Result。

## 11. Adapter

```ts
export interface CapabilityAdapter {
  execute(
    input: AdapterInput,
    signal: AbortSignal
  ): Promise<AdapterOutput>
}
```

v1 只执行核心装配代码注册的 Adapter。

- Function 可以在 Server 进程内执行。
- MCP 和 LSP 使用对应 Adapter。
- Skill 可以组合 Prompt、Tool 和 Command。
- 进程类 Tool 和 Command 使用 Worker。

Adapter 与 Server 使用相同 OS 用户权限。用户负责 Capability 配置。

## 12. Worker

WorkerSupervisor 使用普通子进程。

它必须设置：

- `cwd`。
- 参数数组。
- 显式环境变量。
- 超时。
- stdout 上限。
- stderr 上限。
- 总输出上限。
- AbortSignal。

Supervisor 只从 Server 环境复制固定的进程启动 allowlist（`PATH`、Windows 启动变量、临时目录和 locale），再合并 Call 显式 `env`。显式值覆盖 allowlist；Windows 的覆盖按变量名大小写不敏感处理。不得把完整 `process.env` 传入 Worker。

超时后，Supervisor 先请求终止，再尽力终止进程树。Windows Adapter 可以使用 Job Object。Linux Adapter 可以使用独立进程组。两种平台都必须遵守相同的超时、取消和 Result 合同。

Harness 不提供 OS Sandbox。Worker 可以使用当前用户能够访问的文件、网络和系统资源。

配置可以向 Adapter 或 Worker 提供凭据。Harness 不承诺隔离这些凭据。日志过滤器必须删除配置 Schema 标记为 secret 的字段。

## 13. Result normalizer

每个 Adapter 输出只经过一次 Result normalizer。

```ts
export interface NormalizedResult {
  readonly text?: string
  readonly structured?: unknown
  readonly artifacts: readonly ArtifactCandidate[]
  readonly truncated: boolean
}
```

Normalizer 必须：

1. 使用 UTF-8 text bytes、canonical JSON structured bytes 和 Artifact payload bytes 计算总输出。
2. 规范化文本编码。
3. 规范化错误。
4. 把超过 64 KiB inline 限制的大 text 或 structured 内容写入 Artifact。
5. 生成一个 Result。

Artifact 必须保持声明格式完整。完整 structured canonical JSON 在剩余总量内时可以写为 `application/json` Artifact；无法完整容纳时必须省略该 payload 并设置 `truncated=true`，不得把 JSON byte 前缀标记为完整 JSON。text 截断必须停在 UTF-8 code point 边界。调用方提供的 Artifact 无法完整容纳时同样省略，不得保留与 media type 不一致的部分文件。text、structured 和全部 Artifact 共同占用 `outputLimitBytes`。

Worker Adapter 在调用 normalizer 前读取 Artifact 时，全部候选共享一个 `outputLimitBytes` 预读取预算。候选声明长度超过剩余预算时必须跳过且不得读取；读取必须限制为声明长度，并在文件长度变化时以 `RESULT_NORMALIZATION_FAILED` 失败。该预读取预算只约束内存占用，normalizer 仍对 text、structured 和 Artifact 执行最终总预算。

系统不得同时保存 Raw Result 和 PreparedResult。

Normalizer 失败时，系统创建 `outcome=failed` 和 `error_code=RESULT_NORMALIZATION_FAILED` 的错误 Result。错误 Result 必须能安全序列化和显示。Adapter 只允许经过一次 normalizer。

## 14. Artifact

Artifact 文件写入应用 Artifact 目录。写入过程：

1. 为稳定路径取得 Artifact Coordinator 锁。
2. 把稳定路径加入 `pending_artifact_paths`。
3. 释放锁，并在临时路径写文件。
4. 计算 SHA-256 和字节长度。
5. 原子移动到稳定路径。
6. 提交 Artifact 和 Result 关系。
7. 在 `finally` 中取得 Artifact Coordinator 锁，并移除 pending 路径。

步骤 3-6 任一步失败时也必须执行步骤 7。清理任务必须从 pending 检查到文件删除一直持有同一把锁，并跳过 `pending_artifact_paths` 中的文件。数据库提交失败时，临时或无引用文件由维护任务清理。

Result 和 Artifact 可以被多个 Agent ContextItem 引用。

## 15. Yield

LLM-owned Result 可以乱序完成。系统不得按完成顺序写入 Context。

只有以下条件都成立时，Store 执行正常 Yield：

- 产生这些 Call 的 ModelAttempt 已 `state=TERMINAL`，且 Step 模型流已关闭。
- 所有 Partition 已关闭。
- 所有 Call 为 `state=TERMINAL`。
- Step 仍为 `state=WAITING`。

Store 先把 Assistant Message ContextItem 写入该 response 的 `OPEN` TurnGroup，再按 `call_ordinal` 追加 Result ContextItem，设置 Call 的 `yielded_at`，最后原子完成 TurnGroup。失败或中断 Attempt 不执行正常 Yield；04 分册定义的 Side-Effect Ledger 负责把已发生副作用带入后续 Context。

## 16. 超时、取消和迟到输出

每个 Call 有独立超时。通用 Capability Adapter 超时使用 `CALL_TIMEOUT`。Worker 子进程超时使用 `WORKER_TIMEOUT`。两者都形成 `state=TERMINAL`、`outcome=failed` 的 Result。

取消先提交状态，再发送 AbortSignal。Call 已开始且副作用无法确认时，Store 设置 `outcome_unknown=true`。`ActiveExecutionLease` 保留到底层执行 settled。Worker 终止可以按有界等待从普通终止升级为强制终止，但 `runWorker` 只能在直接子进程发出 `exit` 或 `close` 后 settle；发出 kill 信号或终止辅助进程退出不能作为 Worker 已退出。冲突或达到并发上限的 Call 在此之前保持 `QUEUED`。Lease 释放后必须重新唤醒两个调度器。

Call 进入 `state=TERMINAL` 后到达的输出是迟到输出。Execution Runtime 丢弃正文并写结构化日志。迟到输出不得：

- 修改 Result。
- 改变 outcome。
- 进入 Context。
- 恢复 Run。
- 启动后续分区两次。
