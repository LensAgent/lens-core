<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# 01 技术栈与模块

状态：设计参考，不是当前执行基线。实际执行行为以项目源码、migration、配置、脚本和可复核运行结果为准。

本册定义运行时、模块、Port、Adapter、配置和启动顺序。

## 1. 技术参考

| 领域 | 设计参考 |
|---|---|
| 语言 | TypeScript、ESM、`strict` |
| 运行时 | Node.js 优先，Bun 兼容 |
| 平台 | Windows、Linux、macOS；当前验收为 Windows 11 x64、Linux x64、`darwin-x64`、`darwin-arm64` |
| HTTP | Fastify |
| Schema | TypeBox 和 Ajv |
| 数据库 | SQLite WAL、单连接 Store Actor |
| 模型 | AI SDK Provider Adapter；`provider/model` 引用；版本化 Model Harness Profile |
| MCP | MCP `2026-07-28` Stateless Streamable HTTP Client；JSON Schema/Ajv；MRTR |
| Worker | 普通 OS 子进程 |
| 日志 | 有界进程内结构化日志与轮转 JSONL 文件 sink |
| 指标与 Trace | Prometheus 0.0.4 文本 Route；有界进程内 HTTP Trace |

仓库加入实现后，`package.json` 和锁文件固定准确版本。架构文档不得编造尚不存在的安装命令。

## 2. Node.js 与 Bun

`entry/node.ts` 和 `entry/bun.ts` 必须调用同一个 `launch.ts`。共享模块不得：

- 导入 `bun:*`。
- 读取 `process.versions.bun` 后改变业务行为。
- 为 SQLite、Policy、Context 或分区建立运行时专用分支。

入口可以处理运行时和平台专用的信号、打包和启动参数。Port Adapter 可以处理 API 差异，但必须通过同一合同测试。

Node.js 是默认开发、CI 和发布入口。Bun 兼容测试验证相同的 HTTP、数据库和 Worker 合同。

## 3. TypeScript 规则

`tsconfig.json` 必须开启：

```json
{
  "compilerOptions": {
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "module": "NodeNext",
    "moduleResolution": "NodeNext"
  }
}
```

合同类型使用只读字段。模块不得通过共享可变对象传递业务状态。

### 3.1 Kernel、Port、Adapter 与 Strategy

Kernel 负责 Canonical State、状态机、事务、调度、Policy、Recovery 和一致性。Kernel 只依赖 `packages/contracts` 与 Port interface。它不得导入 AI SDK、MCP SDK、LSP SDK、Fastify 内部对象或具体 Worker 实现。

Port 是 Kernel 使用的版本化合同。`PORT_CONTRACT_VERSIONS` 必须声明每个 Adapter Port 的版本。Adapter 必须在 `AdapterManifest.portVersions` 中声明它实现的版本。跨进程 wire Schema 必须声明协议版本。Port 合同必须固定输入、输出、错误、取消、超时、Effect scope、并发安全、平台兼容、retry 资格和 `outcomeUnknown` 语义。Port 不得返回数据库句柄、SDK 对象或内部可变状态。

Adapter 实现一个或多个 Port。每个 Adapter 必须提供 `AdapterManifest`：

```ts
export type ModelReference = `${string}/${string}`

export interface AdapterManifest {
  readonly id: string
  readonly version: string
  readonly portVersions: Readonly<Record<string, string>>
  readonly capabilities: readonly string[]
  readonly modelReferences: readonly ModelReference[]
  readonly platforms: readonly ('windows-x64' | 'linux-x64' | 'darwin-x64' | 'darwin-arm64')[]
  readonly runtimes: readonly ('node' | 'bun')[]
  readonly effectScopes: readonly ('read_only' | 'workspace_write' | 'external' | 'full')[]
  readonly concurrencyContractVersion: string
  readonly errorContractVersion: string
  readonly cancellationContractVersion: string
  readonly timeoutContractVersion: string
  readonly recoveryContractVersion: string
  readonly configSchemaDigest: string
  readonly conformanceTestVersion: string
}
```

v1 使用 `assertAdapterManifestCompatible` 在 Capability 注册、Provider 解析和启动装配时执行 fail-closed 校验。校验覆盖 Adapter ID、已知 Port 版本、Capability 或 Model Reference、当前 `windows-x64|linux-x64|darwin-x64|darwin-arm64` 平台、入口声明的 `node|bun` 运行时、Effect scope 和六类合同版本。`runtime_contract_digest` 纳入排序后的完整 manifest 集合摘要。缺失、重复或不兼容的 manifest 返回 `ADAPTER_INCOMPATIBLE`，不得继续加载该 Adapter。

Adapter 可以执行 I/O，但只能返回 Port 定义的结构化结果。Adapter 不得创建 Call、修改 Run、直接写 SQLite、绕过 Policy 或修改 Kernel 已固定的 Processed Context、Tool order 和 Frozen Provider Request。

Strategy 是 Kernel 内部的可替换算法接口，不是 Port 或 Adapter 替换点。Strategy 不拥有 Canonical State。Context Strategy 必须是同步、本地、确定性的纯函数。Runtime 必须在调用前物化 Result、Artifact 和其他对象。需要模型、网络、Worker 或其他 I/O 的能力必须使用独立 Port 和显式 Runtime operation。

## 4. 模块边界

下表定义逻辑模块边界。它不声称每一行都对应一个同名 TypeScript interface。`packages/contracts/src/ports.ts` 保存跨模块共享的 TypeScript Port。其余边界由只读输入、命令方法、`AdapterManifest` 和对应测试共同约束。

| Port | 主要方法 |
|---|---|
| `AccessPort` | `identifyClient`、`authorizeRequest` |
| `ConfigPort` | `getCurrent`、`subscribe`、`validate` |
| `TaskPort` | `createTask`、`createAgent`、`forkAgent` |
| `AgentPort` | `enqueue`、`startRun`、`cancelRun` |
| `ContextPort` | `readFull`、`getWorkSnapshot`、`build`、`edit`、`setOverride`、`reorder`、`resetProjection`、`compactBefore`、`fork` |
| `ModelPort` | `prepareAttempt`、`stream`、`abort`；支持 `agent|compaction` |
| `TokenizerPort` | `estimateTokens`、`countTokens`、`slice`、`sliceTail`；默认实现为 Universal TEL |
| `CachePlannerPort` | `plan`；只输出 metadata |
| `ProviderCachePort` | `readCacheUsage`；不修改 Request |
| `CapabilityPort` | `resolve`、`buildCatalog`、`loadForAgent`、`buildAttemptManifest`、`refreshAgent` |
| `PolicyPort` | `decide`、`autoReview`、`cancelAutoReview`；Review 不创建 ModelAttempt |
| `ConcurrencyPort` | `analyze`、`isConcurrencySafe` |
| `ExecutionPort` | `execute`、`cancel` |
| `ResultPort` | `normalize`、`storeArtifact` |
| `StorePort` | `executeCommand`、`readSnapshot` |
| `EventPort` | `publish`、`subscribe` |
| `LogPort` | `write` |

Port 返回只读数据，不返回数据库句柄、Fastify 对象或运行时 SDK 对象。Store Fake 只用于 Contract Test。它不授权替换 SQLite authoritative backend。

### 4.1 Project-owned Workspace boundary

`Project` 是持久化领域容器，`Workspace` 是 Project 拥有的工作环境属性。一个 Project 至少有一个 Workspace；Workspace 保存一个或多个按 ordinal 排序的真实 OS 文件夹绝对路径，第一个路径是相对路径操作使用的 primary path。Project Registry 的 `initial_workspace_paths` 只参与数据库首次 bootstrap，之后 SQLite 的 `workspaces` 和 `workspace_paths` 是事实来源。

Project Registry 的 `project_id` 使用 `project:<uuid>` 领域格式，但自动分配的 SQLite/Artifact 存储目录只使用不含领域前缀的 UUID。不得把包含 `:` 的 Project ID 直接作为路径段；该路径在 Windows 无效。

Executor 是 Workspace 路径的唯一校验边界。Project 创建和 Workspace 创建/更新先由 Executor 校验目录存在性、允许父目录、真实路径和去重，再把已解析路径交给 Registry 或 Store；Store transaction 不调用 Executor。文件、命令、Git、glob、grep、LSP 和并发 Resource Claim 都必须接收 Project 内全部 Workspace 的 ordered paths，并把该 Call 绑定 Workspace 的路径排在最前。Project 是一个工作集：Agent 仍然绑定单个 Workspace，该 Workspace 的第一个路径仍然是相对路径解析使用的 primary path，但 Agent 可以读取、搜索和写入同 Project 其他 Workspace 的路径。重复路径去重。Root Agent 默认绑定 Project 默认 Workspace，Subagent/Fork 继承来源 Agent Workspace。Direct Call 没有 Agent 时使用 Project 默认 Workspace。

该取舍是显式的：Workspace 不再是写入边界，`workspace_write` Policy 因此覆盖 Project 内所有 Workspace 路径。文件历史仍按 Call 绑定的 `workspace_id` 记录，因此一次 Call 写入其他 Workspace 的文件时，历史归属该 Call 的 Workspace 而不是文件所在 Workspace；`revert_call` 和 CALL-08 preview 都接收同一个 Project 路径集合，因此仍能还原该文件。跨 Project 没有任何访问。

Executor 持有跨请求状态：`write_file`/`edit_file` 的文件历史存放在 Workspace 之外、由 Executor 独占的 Git 对象库中（`EXECUTOR_STATE_DIR`），`revert_call` 通过 `RevertCall` 由 Executor 执行。Core 不保存文件字节、内容哈希或 patch，只持有 `call_id`。一个状态目录只允许一个 Executor 进程，`git` 因此是 Executor 的部署前置条件。设计与取舍见 [09 文件变更记录与 Revert 的存储决策](./09-file-snapshot-storage-decision.md)。

`projects.root` 和安装根目录不是同一概念。前者只是迁移兼容列并固定为 `.`；后者用于配置、migration、SQLite 和进程级共享资源。Workspace 路径边界由 Executor 的真实路径检查提供，不构成 OS Sandbox。

## 5. 依赖方向

- `contracts` 不依赖其他业务包。
- Access 只依赖合同和业务入口 Port。
- Agent Runtime 可以依赖 Context、Model、Capability、Policy 和 Store Port。
- Context 不得启动 Worker。
- Context 只能通过版本化 token estimator/`TokenizerPort` 请求 token estimate。v1 默认使用零依赖、Unicode-aware 的 Universal TEL，不启动外部 tokenizer；`expected` 用于 UI/诊断，`safe` 用于预算、裁剪、chunking 和 Compaction。estimate 必须标明 `verified|estimated|unknown`，不能把 TEL 近似声称为 Provider exact tokenizer 或 billing accuracy。
- Model Harness Profile 只能通过受约束 Schema 定义稳定模型指令和 Provider-neutral 协议假设。它不得携带 Policy、Capability 权限、Provider 路由或执行权限。
- Cache Planner 可以在进程内读取已经固定的 Provider-visible 段、Provider 缓存能力和历史 Prefix Manifest/cache usage。它只能输出 metadata，不能修改段正文或 Schema。
- Provider Cache Adapter 是读取可靠 usage 的兼容边界。当前架构不应用 wire hints。它不得修改 Context Builder 生成的正文或 Schema。
- Provider Adapter 只负责 wire 映射。它不得把 Adapter 可用当作模型与 Model Harness Profile 行为兼容。
- Policy 不得修改 Call。
- Scheduler 不得直接执行 Adapter。
- Execution 不得访问 SQLite。
- Store 不得调用模型、Worker 或文件解析器。
- Observability 不得驱动业务状态。
- Store Port 隔离 Kernel 与 SQLite 实现细节，但不授权替换事实来源。PostgreSQL、远程 Store 或其他 authoritative backend 必须先修改 Level 2 的一致性、事务和 Recovery 合同。

v1 不加载仓库外运行时代码。所有 Adapter 和 Capability 必须由核心装配代码显式注册。当前核心交互 Capability 包括 `read_file`、`write_file`、`terminal_command_run`、`edit_file`、`glob`、`grep`、`update_plan`、`update_todo`、`ask_user`、`slash_command_list`、`slash_command_run`、`subagent_wait` 和内置 `/compact` Command。`terminal_command_run` 使用普通 OS 子进程；它不提供 OS Sandbox。

## 6. Config Runtime

当前架构使用两个本地文件：

- `config/lens.jsonc`：Harness 配置。
- `config/pair.json`：客户端白名单。

Policy 预设使用单值映射。例如：

```json
{
  "policyPresets": {
    "Read": {
      "capabilities": {
        "subagent_create": "read_only"
      }
    }
  }
}
```

每个 Capability 只能保存 `read_only`、`workspace_write`、`external`、`ask` 或 `auto_approve` 中的一个值。UI 使用单选控件编辑该值。预设名称不改变映射含义。

Config Runtime 使用完整文件替换：

1. 读取文件。
2. 解析 JSONC。
3. 校验 Schema。
4. 生成配置摘要。
5. 原子替换内存中的当前配置。
6. 发布已应用字段和待重启字段。

解析失败时，Config Runtime 保留最后一次有效配置。它不得发布部分配置。

Config Runtime 分别保存观察到的 `file_digest` 和当前 effective config 的 `active_config_digest`。合法文件同时修改 hot 与 restart-only 字段时，effective config 使用新 hot 值和当前进程仍在使用的旧 restart-only 值。待重启值只进入 `pending_restart`。下一次启动成功读取完整文件后，这些值才进入 effective config。Context、ModelAttempt、缓存键、Runtime Snapshot 和 SSE 中的 `config_digest` 都指 `active_config_digest`。`file_digest` 始终覆盖磁盘原文。无效候选文件只改变 `file_digest` 和校验诊断，不得使 effective config 或其摘要变化。

UI 写入配置时，应使用临时文件和原子 rename。UI 应比较读取时的摘要和当前摘要。Agent 可以直接修改文件。配置 Skill 必须要求 Agent 在写入前重新读取文件。

发行包必须提供一个配置 Skill。该 Skill 必须说明配置文件路径、当前 Schema、重读要求、修改步骤、热加载字段和重启字段。Skill 只指导 Agent 修改 `config/lens.jsonc`，不建立第二份配置来源。

### 6.1 热加载字段

以下字段可以热加载：

- Policy 预设。
- Provider 和完整 Role 模板。
- Worker 超时和输出限制。
- 每 Step 和实例全局并发上限。
- Full Context/Work Context 的本地处理预算：Tool Result Budget、`snip`、`microcompact` 和 Context Collapse。
- Context 输出预留、安全余量和 Provider Prompt Cache 提示。
- Capability Catalog View 和 Capability 搜索结果预算。
- Preserved Segment token/byte 软预算、Compaction 模型和 Compaction 配置。
- Auto Review goal byte 预算。
- Executive Runtime 的显式 `executive.verification` 合同。
- 新 Agent 的 Capability 自动分配规则。
- 日志级别和暂定事件选项。
- Task 归档保留期、受控清理模式和 Runtime Snapshot 上限。

以下字段需要重启：

- 监听地址和端口。
- TLS 开关、证书和私钥。
- SQLite 路径。
- Artifact 目录。
- `persistence.eventLog` 和 `persistence.contentStore`。
- `observability.logs` 文件 sink 和 `observability.traces` 容量。
- `mcpServers` endpoint、Header、timeout 和 output limit。
- `lspServers` command、args、project、initialization options 和 frame/buffer limits。
- 核心 migration。

Config Runtime 必须报告 `applied_hot` 和 `pending_restart`。它不得假装已应用需要重启的字段。

### 6.2 Observability 默认值

`observability` 可以省略。省略字段时，Runtime 使用以下 restart-only 默认值：

```json
{
  "observability": {
    "logs": {
      "enabled": true,
      "path": "data/logs/lens.jsonl",
      "maxFileBytes": 16777216,
      "maxFiles": 5,
      "retentionDays": 14
    },
    "traces": {
      "capacity": 4096
    }
  }
}
```

`observability.logs.path` 必须是 project 内的相对路径。文件 sink 的轮转、保留、失败隔离和敏感字段边界见 07 分册。Prometheus Route 始终可用，不增加 endpoint、认证或 exporter 配置。Trace 只保存 HTTP 安全字段，不提供 OTLP 或外部 Collector。

Agent Runtime 在创建 Agent Frozen Sampling Round 时固定 Full Context source、Pending 输入、Manifest、token estimator、配置和 Routing/Fallback Plan。Work Context Snapshot、Profile、Projection、Budget、Strategy 和 Request 属于每个 target-specific Prepared Model Attempt。手动、Automatic、Reactive 和 Compact Fork Compaction 在创建初始 Frozen Compaction Operation Source 前固定 operation purpose、Full Context revision/high-water、Full/Work source digest、RequestContextFrame/Projection/Prefix digest、Preserved Segment selection、有效 `roles.compactor`、配置与 Routing/Fallback Plan。热加载只影响之后创建的 Agent Round 或 Compaction operation source。既有 Prepared Model Attempt 不得改读新配置。Policy Runtime 在派发 Auto Review 前固定进程内输入和有效配置。该快照不写入 Store。

### 6.3 Context 预算默认值

`config/lens.jsonc` 可以覆盖以下字段。任一字段缺失时，Config Runtime 使用对应核心默认值。

```json
{
  "contextBudget": {
    "outputReserveTokens": 16000,
    "safetyMarginTokens": 4096
  },
  "tokenizer": {
    "mode": "universal_tel",
    "version": 1
  },
  "capabilityInput": {
    "catalogMaxTokens": 8000,
    "searchResultMaxTokens": 4000
  },
  "contextProjection": {
    "toolResultMaxTokens": 12000,
    "snip": {
      "triggerTokens": 16000,
      "retainedTokens": 8000
    },
    "microcompact": {
      "triggerTokens": 8000,
      "projectedTokens": 2000
    },
    "contextCollapse": {
      "triggerTokens": 12000,
      "projectedTokens": 2000
    }
  },
  "compaction": {
    "preservedSegmentTokens": 32000,
    "preservedSegmentBytes": 131072,
    "summaryMaxTokens": 8000
  },
  "autoReview": {
    "timeoutMs": 30000,
    "goalMaxBytes": 32768
  },
  "executive": {
    "verification": []
  },
  "providerPromptCache": {
    "enabled": true,
    "minimumEligiblePrefixTokens": 1024,
    "maximumBreakpoints": 4
  }
}
```

token 配置值是固定 token 数，不按模型窗口缩放，也不使用模型档案。Universal TEL 的 `expected` 只用于 UI/诊断，`safe` 用于 Context Budget、裁剪、chunking 和 Compaction；两者都不是 Provider exact tokenizer 或 billing 计数。Capability Catalog View 和 `capability_search` 仍使用固定 byte 软上限时，必须明确标记该上限不是 token 估算。两条路径都必须保留完整 Entry 边界、明确省略计数和继续搜索提示，不得截断单个 Entry。`preservedSegmentBytes` 是 UTF-8 byte 数，默认值为 131072。`autoReview.goalMaxBytes` 是 UTF-8 byte 数，默认值为 32768。`autoReview.timeoutMs` 默认值为 30000。该超时覆盖一次 Auto Review 判定的全部 retry 和 fallback。预算值和超时必须是正整数。`maximumBreakpoints` 可以为 0，用于禁用 breakpoint 计划。`retainedTokens` 和两个 `projectedTokens` 不得大于对应 `triggerTokens`。`outputReserveTokens + safetyMarginTokens` 不小于模型窗口时，本次 Context Build 返回 `MODEL_CONTEXT_LIMIT`，不得静默缩小用户配置。无效覆盖使整个新配置失效。

`executive.verification` 是 v1 唯一的 Verification Contract 配置来源。每项包含唯一 `id` 和非空 `description`，最多 128 项。Runtime 为每项生成 `config:executive.verification:<id>` 来源 ID、固定 source version 和内容 digest。普通用户 Message 只形成 UserIntent；v1 不从自由文本、Result、Artifact 或模型输出猜测 Verification。该配置可以热加载，但只影响之后创建的 Prepared Model Attempt 诊断。

Context Budget Plan 使用 Provider 声明的窗口、Universal TEL 和这两个预留值计算本次 `input_threshold`。每次请求必须先生成 token estimate；Universal TEL 的 `safe` 值用于预算，`expected` 值用于诊断，Plan 标记 `estimated` 和 `budget_verified=false`，但仍可用版本化 estimator 决定是否执行 Work Context 本地转换。系统不得宣称估算值等于 Provider 可靠 usage。Automatic Compaction 使用本次 preflight estimate，可靠 usage 只用于 postflight 诊断和 estimator 校准。

`providerPromptCache.enabled=false` 时，Cache Planner 生成 `status=disabled` 的 metadata。`minimumEligiblePrefixTokens` 和 `maximumBreakpoints` 只控制 breakpoint 计划，不得改变段正文、段顺序或 ModelAttempt 的业务语义。当前架构不把计划映射到 Provider wire，并在 Agent Attempt 中固定记录 `hints_applied=false`。

Cache Planner 必须使用版本化 JCS 规则读取固定 Provider-visible 段和显式 `stable|dynamic|unknown` 声明，并生成 metadata-only Prompt Prefix Manifest。计划结果至少包含 `status=unsupported|disabled|indeterminate|ineligible|planned`、`fingerprintVersion`、`providerVisibleFingerprint`、breakpoint ordinals、Segment stability、Prefix Barrier、`prefixReachable`、首个 Prefix divergence 和诊断。Planner 不得扫描正文猜测稳定性，也不得把无可靠 usage 记为命中或节省。Planner 失败时，Runtime 生成 `status=indeterminate`、`cache_planner_failed`、当前 fingerprint version、原段 fingerprint 和空 Manifest，原样发送未加 cache hint 的 Frozen Provider Request。

手动、Automatic、Reactive 和 Compact Fork Compaction 都使用 Frozen Compaction Operation Source 中固定的 `roles.compactor`。Child Model Reference 和 reasoning effort 只控制新 Child Agent，不控制 Compact Fork 的 Compactor。

### 6.4 Provider 与 Runtime Role

Model Harness Profile 使用受约束只读结构：

Profile 组合 System Prompt Policy、Context 段顺序、Reasoning Codec、Tool Dialect、Model Effort Policy、Context Policy、Cache Policy 和 Model-visible Semantic Policy。以下结构固定这些概念的 Provider-neutral 表达。Provider Adapter 只负责 wire 映射。

```ts
export interface ModelHarnessProfile {
  readonly id: string
  readonly version: number
  readonly systemPrompt: {
    readonly sourceVersion: string
    readonly content: string
    readonly container: 'system'
  }
  readonly context: {
    readonly segmentOrder: readonly string[]
    readonly preserveProviderVisibleOrder: true
    readonly allowExternalTransforms: false
  }
  readonly semantics: {
    readonly reasoningStateRoundTrip: 'required' | 'optional' | 'forbidden'
    readonly thinkingContinuation: 'required' | 'optional' | 'forbidden'
    readonly toolResultOrder: 'call_ordinal'
    readonly structuredOutput: 'supported' | 'unsupported'
    readonly toolDescriptionStyle: string
    readonly recoveryConstraints: {
      readonly partialResponseResume: 'forbidden'
      readonly preserveReasoningState: boolean
    }
  }
  readonly effort: {
    readonly allowed: readonly string[]
    readonly default: string
  }
  readonly cache: {
    readonly enabledByDefault: boolean
    readonly minimumEligiblePrefixTokens: number
    readonly maximumBreakpoints: number
    readonly segmentStability: Readonly<Record<string, 'stable' | 'dynamic' | 'unknown'>>
  }
}
```

核心提供版本化 `generic` Profile。Profile resolver 读取目标 Provider 模型的显式 `harnessProfile` 引用；没有引用时使用 `generic`。返回值必须深复制并冻结。Profile 及其 digest 进入 Frozen Provider Request 和 ModelAttempt preparation metadata。Profile 不允许增加 Secret、Policy、Capability Assignment、Effect Scope、执行权限或 retry/fallback 规则。Agent retry/fallback 由 Provider Routing 与 Frozen Sampling Round 控制；Compaction retry/fallback 由 Provider Routing 与 Frozen Compaction Operation Source 控制。

Profile 的 Model-visible Semantic Policy 可以定义 reasoning state round-trip、Tool Result 顺序、thinking continuation、Prompt 结构、Tool description style、effort 约束和恢复限制。它只能说明必须保留的语义。它不得固定 `reasoning_content`、`cache_control` 或 Provider block 等 wire 字段名，也不得决定 retry 次数或 fallback 顺序。

Kernel 使用进程内 Agent IR 连接 Canonical State、Context Compiler 和 Model Compiler。IR 单元至少支持 UserIntent、TaskConstraint、Decision、Observation、ArtifactReference、ToolInvocation、ToolReceipt、Mutation、Verification、Checkpoint、Failure、AgentSpawn、AgentMessage 和 AgentResult。每个单元携带来源 ID/version/digest。不同 Profile 可以把同一 IR 编译为不同 Provider-neutral Request。Agent IR 不持久化为第二套事实模型。

核心使用 AI SDK Provider 包。首发包包括：

- `@ai-sdk/openai-compatible`
- `@ai-sdk/openai`
- `@ai-sdk/anthropic`

每个核心 Provider Adapter 必须声明 package、factory、配置 Schema、Provider-neutral 容器与 sampling 参数的 wire 映射、Tool/stream 能力、缓存提示能力、usage 可靠性和错误映射。核心不得假定不同 AI SDK 包使用相同 factory export。

Adapter 声明只证明 wire 兼容。Profile resolver 为同一 Model Reference 独立选择模型行为合同。核心不得因为 Adapter 可用而跳过 Profile 解析，也不得让 Profile 选择改变 Provider factory 或 Secret。

Runtime 必须把冻结的 `model_reasoning_effort` 传给 Provider Adapter。Adapter 再映射到 AI SDK `providerOptions`：OpenAI 使用 `openai.reasoningEffort`，Anthropic 使用 `anthropic.effort`，OpenAI-compatible 使用 Provider ID 的 camelCase key 和 `reasoningEffort`。该映射结果属于 Frozen Provider Request 的 sampling settings，并进入 `request_fingerprint`。配置值不能只写入 ModelAttempt metadata。

`providers.<provider>.models[<model-id>].harnessProfile` 可以省略。省略时使用核心内置、版本化的 `generic` Profile。显式引用时，目标必须存在于 `modelHarnessProfiles`，否则整个配置无效。Model map key 是 Provider 内部模型 ID；外层 Provider key 与它组合后必须形成有效的完整 Model Reference。

所有运行角色使用同一个完整 Role Schema：

```ts
export interface RuntimeRoleDefinition {
  readonly model: ModelReference
  readonly modelReasoningEffort: string
  readonly policyPreset: string | null
  readonly capabilities: readonly string[]
  readonly contextStrategy: string | null
  readonly providerRouting: {
    readonly retryMaxAttempts: number
    readonly fallback: readonly ModelReference[]
  }
}
```

`roles.agent`、`roles.subagent`、`roles.compactor` 和 `roles.auto-review` 都必须存在并使用该结构。Agent 和 Subagent 可以使用全部字段。它们的 `policyPreset` 必须引用现有预设。Agent、Subagent 和 Compactor 在 v1 必须使用 `contextStrategy=default`。Compactor 必须使用 `policyPreset=null` 和 `capabilities=[]`。Auto Review 必须使用 `policyPreset=null`、`capabilities=[]` 和 `contextStrategy=null`。这些空值表达字段不适用。它们不得授予 Capability、Policy 或执行权限。每个 Role 的 reasoning effort 必须同时被主模型和所有 fallback 模型的有效 Profile 允许。

配置使用以下结构。该结构参考 OpenCode 的 Provider 分组方式，但字段和语义由 Lens 定义。

```json
{
  "modelHarnessProfiles": {
    "coding": {
      "version": 1,
      "systemPrompt": {
        "sourceVersion": "coding-system-v1",
        "content": "You are an agent running in the Lens Harness. Use only the capabilities exposed in this request.",
        "container": "system"
      },
      "context": {
        "segmentOrder": ["system", "project", "catalog", "tools", "context", "input"],
        "preserveProviderVisibleOrder": true,
        "allowExternalTransforms": false
      },
      "semantics": {
        "reasoningStateRoundTrip": "optional",
        "thinkingContinuation": "optional",
        "toolResultOrder": "call_ordinal",
        "structuredOutput": "supported",
        "toolDescriptionStyle": "concise",
        "recoveryConstraints": {
          "partialResponseResume": "forbidden",
          "preserveReasoningState": false
        }
      },
      "effort": {
        "allowed": ["low", "medium", "high"],
        "default": "medium"
      },
      "cache": {
        "enabledByDefault": true,
        "minimumEligiblePrefixTokens": 1024,
        "maximumBreakpoints": 4,
        "segmentStability": {
          "system": "stable",
          "project": "stable",
          "catalog": "dynamic",
          "tools": "dynamic",
          "context": "dynamic",
          "input": "dynamic"
        }
      }
    }
  },
  "providers": {
    "openai": {
      "adapter": "@ai-sdk/openai",
      "options": {
        "apiKey": { "env": "OPENAI_API_KEY" }
      },
      "models": {
        "gpt-5": {
          "contextWindowTokens": 400000,
          "harnessProfile": "coding"
        }
      }
    },
    "local": {
      "adapter": "@ai-sdk/openai-compatible",
      "options": {
        "baseURL": "http://127.0.0.1:11434/v1",
        "apiKey": { "env": "LOCAL_MODEL_API_KEY", "optional": true }
      },
      "models": {
        "gpt-5": { "harnessProfile": "coding" }
      }
    }
  },
  "roles": {
    "agent": {
      "model": "openai/gpt-5",
      "modelReasoningEffort": "medium",
      "policyPreset": "Read",
      "capabilities": [],
      "contextStrategy": "default",
      "providerRouting": {
        "retryMaxAttempts": 2,
        "fallback": ["local/gpt-5"]
      }
    },
    "subagent": {
      "model": "openai/gpt-5",
      "modelReasoningEffort": "medium",
      "policyPreset": "Read",
      "capabilities": [],
      "contextStrategy": "default",
      "providerRouting": {
        "retryMaxAttempts": 2,
        "fallback": ["local/gpt-5"]
      }
    },
    "compactor": {
      "model": "openai/gpt-5",
      "modelReasoningEffort": "medium",
      "policyPreset": null,
      "capabilities": [],
      "contextStrategy": "default",
      "providerRouting": {
        "retryMaxAttempts": 2,
        "fallback": ["local/gpt-5"]
      }
    },
    "auto-review": {
      "model": "openai/gpt-5",
      "modelReasoningEffort": "medium",
      "policyPreset": null,
      "capabilities": [],
      "contextStrategy": null,
      "providerRouting": {
        "retryMaxAttempts": 2,
        "fallback": ["local/gpt-5"]
      }
    }
  },
  "tokenizer": {
    "mode": "universal_tel",
    "version": 1
  }
}
```

Provider ID 可以使用 `custom-provider-1`、`custom-provider-2` 等不含 `/` 的自定义标识。Provider 的 `options` 兼容 OpenCode 风格：`apiKey` 可以是直接字符串，也可以是 `{ "env": "ENV_NAME", "optional": true }`；`baseURL` 用于指定服务地址。直接字符串只在服务端解析和调用时使用，Config HTTP 响应必须返回 `<redacted>` 占位符，并在用户提交未修改的占位符时保留原值。

每个 Role 的 `providerRouting.fallback` 最多包含 16 个唯一 Model Reference。Agent、Subagent 和 Compactor 按配置顺序逐个 preparation。Runtime 每次只构造一个 sibling Prepared Model Attempt。前一个 Attempt 已按可重试失败终结且不再需要发送后，Runtime 才构造下一个 sibling。该顺序把 CPU 工作限制为 fallback 列表长度，并避免同时保留多个大型 Processed Context。每个 sibling 仍受目标 Context Window、Context Budget Plan、Server request size 和 preparation failure 合同约束。Auto Review 可以在进程内按同一顺序尝试目标，但不得保存尝试记录。

`modelReasoningEffort`、Model Harness Profile 的 `effort.allowed` 和 `effort.default` 长度必须为 1 至 64 个字符。值必须匹配 `[A-Za-z0-9._:-]+`。Role 的值必须同时存在于主模型和全部 fallback 模型的有效 Profile 中。

Provider ID 长度为 1 至 128，必须匹配 `[a-z0-9][a-z0-9._-]*`，并且不得包含 `/`。Model Reference 不得超过 512 个字符或 512 个 UTF-8 byte。它使用第一个 `/` 分隔 Provider ID 和 Provider 内模型 ID。Provider 内模型 ID 必须非空。它不得包含 ASCII control 或 whitespace，但可以包含 `/`。`openai/gpt-5` 与 `local/gpt-5` 是不同模型。

Role `model`、fallback 和 `AdapterManifest.modelReferences` 必须通过与 HTTP `ModelRefSchema` 相同的 `lens-model-ref` 校验。Provider model map key 必须是能与外层 Provider ID 组合成有效 Model Reference 的内部模型 ID。Config Runtime、Model Gateway、Profile 和 Context Runtime 按完整引用的第一个 `/` 定位 Provider 和内部模型 ID；完整引用仍是不可拆分的公共路由键。Provider Adapter 把已解析的内部模型 ID 映射为 Provider wire model ID。该 wire ID 不得写回配置、Store、HTTP、RuntimeEvent、日志、指标或诊断。

`apiKey` 可以保存 OpenCode 风格的直接字符串，或只保存环境变量名称的 `{ "env": "ENV_NAME", "optional": true }` 引用。Config Runtime 在调用 Adapter 前读取对应值。Snapshot、HTTP 响应和日志不得返回 secret 值；Config HTTP 文档中的内联值必须使用 `<redacted>` 占位符。Adapter Schema 可以把其他字段标记为 secret。

Agent、Subagent 和 Compactor 通过相同 `ModelPort`、Provider Adapter、retry/fallback 和错误归一化路径执行。Root Agent 创建时默认读取 `roles.agent`。Root Agent HTTP 请求可以覆盖 model、reasoning effort 和 Policy preset。Subagent 创建时默认读取 `roles.subagent`。`subagent_create` 只允许覆盖 model 和 reasoning effort，不允许调用 Agent 覆盖 Policy 或 Capability 选择。所有模型覆盖必须引用已配置模型，reasoning effort 必须被目标 Profile 允许。Store 必须把最终有效值写入 Agent 和 Assignment。Compactor 不加载 Capability Schema，也不解析 Tool block。

`roles.agent.capabilities` 和 `roles.subagent.capabilities` 只能列出 Registry 中 `defaultAssignment=configured` 的 Capability ID。未知 ID、`all_new_agents` ID 或 `none` ID 都使配置无效。Root Agent Assignment 是全部 `all_new_agents` Definition 与 `roles.agent.capabilities` 选择的并集。Subagent Assignment 是全部 `all_new_agents` Definition 与 `roles.subagent.capabilities` 选择的并集，再与 Parent 当前 Assignment 取交集。Subagent Loaded 集合也必须与该结果取交集。Capability 刷新使用同一规则。v1 不提供把 `defaultAssignment=none` Definition 加入 Agent Assignment 的 Route。

Policy Runtime 读取 `roles.auto-review`，并通过 PolicyPort 的模型判定实现调用 Provider Adapter。所有尝试必须复用同一 Auto Review 输入和有效 Role。Policy Runtime 不调用 `PrepareModelAttempt`，不运行 Profile、Context、Cache 或 Tool 流程，也不保存模型调用记录。

Role 选择运行参数。Profile resolver 再对 Role 的 Model Reference 选择 Model Harness Profile。不同 Provider 的同名模型可以匹配不同 Profile rule；同一 Adapter 下的不同模型也可以匹配不同 rule。Auto Review 不运行 Profile resolver。

`TokenizerPort` 是本地估算输入和输出合同。输入包含 Provider-neutral 内容和稳定序列化版本；输出包含 `expected`、面向预算的 `safe`、tokenizer ID/version 和可靠性。v1 默认实现是永久的 Universal TEL，不启动外部程序。`tokenizer.mode=universal_tel` 且 `version=1` 是规范配置；旧的 `mode=unavailable` 只作为本地配置兼容读取，运行时仍使用 Universal TEL。

### 6.5 历史保留

```json
{
  "historyRetention": {
    "purgeMode": "manual",
    "purgeArchivedAfterDays": null
  },
  "snapshot": {
    "maxRuntimeEntities": 50000,
    "pageSizeDefault": 100,
    "pageSizeMax": 500
  },
  "sse": {
    "heartbeatIntervalMs": 15000,
    "maxBufferedEvents": 1024,
    "maxBufferedBytes": 1048576
  }
}
```

`purgeMode` 为 `manual|after_days`。`after_days` 要求 `purgeArchivedAfterDays` 为正整数。受控清理仍必须通过 Store 引用检查。达到 Runtime Snapshot 上限时，Access 返回 `SNAPSHOT_TOO_LARGE` 和归档建议，不得静默截断。

`historyRetention` 只清理已归档 Task 图。当前架构永久保留全局 Direct Call 及其 Result 和 Artifact，以维持幂等重放与审计。实现必须把该行为视为存储增长限制，不能把 Direct Call 误纳入 Task 清理。

`heartbeatIntervalMs` 范围为 1000 至 60000。`maxBufferedEvents` 范围为 16 至 10000。`maxBufferedBytes` 范围为 65536 至 16777216。Event Bus 对每个订阅者分别应用两个缓冲上限。

## 7. v1 扩展边界

v1 不包含 Plugin Runtime、Plugin SDK、插件配置、插件 Route、插件 migration 或 `Context Build Hook`。运行时只加载仓库内注册的核心 Adapter、Model Harness Profile、Cache Planner、Capability Definition、并发分析器和 Result normalizer。配置中的未知扩展字段必须使配置无效。

新增插件能力属于 v2+ 架构变更。维护者必须先定义加载权限、兼容、失败隔离、状态摘要、migration 所有权和 Conformance Test，再修改 Level 2。

既有 Agent 不自动取得新增或变化的 Assigned Capability。用户必须调用 `RefreshAgentCapabilities`。刷新只允许在 Agent 没有非终态 Run 时执行，并使用当时的核心 Registry。`LoadAgentCapabilities` 只能把 Assigned 集合中的 Definition 加入 Loaded 集合，并从下一次 eligible `initial|reactive_compaction` Frozen Sampling Round 生效；`provider_retry|fallback` 继续使用固定 Manifest。加载不要求 Agent 空闲，也不能重建 Assignment。

### 7.1 Capability Virtualization 与外围协议

Capability Resolver 可以为大型 Capability Definition 提供稳定 Proxy、Catalog 搜索和按需 Schema 加载。Proxy 只能解析到 Agent Assigned Capabilities。加载只影响下一次 eligible Frozen Sampling Round，不能修改当前 Manifest、绕过 Policy 或直接执行 Adapter。

MCP、LSP、Skill、Browser、Computer、Shell、Git、Filesystem 和 Remote Service 都是 Capability Adapter。ACP、A2A、AG-UI 和 Remote Execution 都是 Protocol 或 Execution Adapter。它们不得成为 Kernel，也不得引入 Project Federation、Dashboard 控制平面或第三方 Harness 生命周期统一接口。

MCP Client Adapter 位于 `apps/server/src/modules/mcp/`，通过 `packages/contracts/src/mcp.ts` 的 `McpClientPort` 与 Kernel 边界通信。`McpHttpClient` 只发送每请求 `POST`，支持 JSON 或 request-scoped SSE response，跟随 `tools/list` opaque cursor，并按 `ttlMs`/`cacheScope` 保存有界工具目录缓存。它不执行 `initialize`、不创建 `Mcp-Session-Id`，也不回退到 stdio 或旧 HTTP+SSE。`McpToolAdapter` 把已发现工具映射为 `kind=mcp`，使用 JSON Schema/Ajv 校验参数和输出，并把 `x-mcp-header` 的静态可达 primitive 参数镜像到 `Mcp-Param-*`。

启动装配按 Server 隔离 MCP discovery。网络错误、JSON-RPC 错误、无效 Schema、重复或不支持的工具只记录诊断并跳过对应 Server/Tool；它们不阻断 Lens readiness。MCP 请求声明 `elicitation.form|url`，`input_required` 通过 canonical `state=WAITING`、`wait_reason=user_input` 的 Call 和 `calls.adapter_state_json` 持久化 MRTR continuation；version 1 至 version 6 的兼容 Call 列仍为 `WAITING_USER`，`requestState` 作为 opaque string 原样回显。MCP 的 Effect Scope 固定为 `full`，`mcp.http` 没有更细并发分析时使用 fail-closed serial Claim。

Worktree 和 Write Lease 必须映射为版本化 Resource Claim。Instance Claim Coordinator 必须在同一临界区完成 Claim admission、并发槽保留和 `QUEUED -> RUNNING` CAS；兼容 Call 列仍写为 `EXECUTING`。Lease 不得建立第二套持久锁或绕过 `outcome_unknown`。

v1 使用 `capability_search` 作为稳定 Proxy。它只解析 Agent 的 Assigned Capability。非空 `load` 只能修改 Loaded 集合。`read_file`、`write_file` 和 `edit_file` 使用规范绝对路径 Resource Claim。任意进程执行使用保守的全局独占 Claim。v1 不持久化独立 Worktree 或 Write Lease 实体。执行期间的进程内 Resource Claim 就是 Write Lease。Runtime 只能在同一 Instance Claim Coordinator 临界区取得和释放该 Lease。

### 7.2 Executive Runtime 与 AgentOps

Executive Runtime 从用户 Message 构造 User Intent Ledger，并从显式 `executive.verification` 配置构造 Verification Contract。Result、Artifact、ModelAttempt 与 Project Receipt 只能构造 Evidence Receipt、Evidence Gain、Zero-Gain Streak、Progress Guard、Working Checkpoint、Checkpoint、Completion Gate、Subagent Barrier 和诊断；它们不得生成或改写 Intent/Verification。所有派生对象携带来源 ID/version/digest，且不得成为 Canonical State 的替代来源。

v1 把终态 ModelAttempt 记录为 ModelAttempt Evidence。`state=TERMINAL`、`outcome=interrupted` 的 ModelAttempt 的 `outcomeUnknown` 为 `true`。v1 把 `effect_scope=workspace_write|full` 的终态 Call 及其 Result 和 Artifact 记录为 Project Receipt。Working Checkpoint 汇总当前 Evidence Receipt 的来源和 digest。Progress Guard 比较当前 Frozen Sampling Round 与该 Round 之前最近一次 Executive Snapshot 的 Evidence Set digest。digest 不变时，`evidenceGain=0`，并递增 `zeroGainStreak`。digest 变化时，`evidenceGain=1`，并把 `zeroGainStreak` 重置为 `0`。首次派生的 `evidenceGain` 等于当前 Evidence Receipt 数量。同一 Frozen Sampling Round 的 `provider_retry|fallback` 必须复用固定的 Executive 来源和 Progress Guard，不得重读 live 状态。

v1 Subagent Barrier 读取当前 Agent 的直接 Child Agent 和这些 Child 的非终态 Run。存在 `READY|RUNNING|WAITING` Child Run 时，状态为 `waiting`。否则状态为 `clear`。该 Barrier 只记录来源、digest 和诊断，`blocking=false`。它不得阻止 Parent Agent 完成，也不得创建新的持久状态。

Runtime 必须先只记录 Intent、Evidence 与 Progress Guard 诊断。向模型提供 Intent、Checkpoint 或 Verification 时，内容必须作为显式、可预览的 Context 输入。Completion Gate 只能检查用户已声明的验收条件。任何派生失败都不得静默改写 Task、Run、Step、Call 或 Result。

v1 的 `AgentOpsRecorder` 只实现进程内有界诊断：默认最多保留 1024 条不可变记录，使用单调 sequence、ISO 时间、事件名、递归脱敏 attributes 和记录 digest。当前 Agent Runtime 只记录 preparation 派生诊断。Recorder 不调用 Store、不发布 RuntimeEvent、不驱动业务状态，也没有 stdout、文件、Metric、Trace、Replay 或外部 exporter。后续 Observability Adapter 可以导出这些数据，但必须先固定 07 分册待定的接收器合同；失败不得回滚业务事务。Replay 只能用于诊断和评测，不能用事件重建 Canonical State。

### 7.3 类操作系统职责映射

该映射只用于划分职责，不承诺真正的 OS Sandbox、分布式内核或 Event Sourcing。

| Lens 对象 | 类操作系统职责 |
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
| Resource Claim / Write Lease | Lock / Lease |
| Result / Artifact | I/O Completion / File |
| Recovery | Crash Recovery |
| Evidence Receipt | Execution Receipt / Provenance |

## 8. Worker

Execution Runtime 为进程类 Capability 启动普通子进程。Worker 使用 4-byte big-endian 长度前缀 JSON 协议。每个请求和响应必须包含 `protocolVersion` 和 `callId`。

```ts
export interface WorkerRequest {
  readonly callId: string
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly timeoutMs: number
  readonly stdoutLimitBytes: number
  readonly stderrLimitBytes: number
  readonly outputLimitBytes: number
}
```

Worker 返回退出码、signal、stdout、stderr、耗时和 Artifact 清单。Execution Runtime 必须限制 stdout、stderr 和总输出。

Worker 与 Server 使用相同的 OS 用户权限。Harness 不承诺文件、网络、凭据或系统调用隔离。

## 9. 启动顺序

1. 读取启动参数。
2. 读取并校验 `config/lens.jsonc`。
3. 按已校验的 listener 和 TLS 配置绑定 HTTP 或 HTTPS，并进入 health-only 模式。启用 TLS 时不得回退到 HTTP。绑定失败使进程退出。
4. 读取并校验 `pair.json`。
5. 打开 restart-only 轮转日志 sink，并构造进程内指标与 Trace recorder。日志 sink 失败只记录 drop，不阻断 readiness。
6. 打开 SQLite；默认只启用 SQLite/WAL 主路径。配置启用 `persistence.eventLog` 时，同时启用低开销 mutation capture，并在 SQLite 提交后追加兼容记录。启动只读取 Event Log 尾部 digest；尾部不可读时只禁用该兼容层，不阻断 SQLite readiness。完整 hash chain 在 `storage:rebuild` 读取日志时校验。
7. 按 `owner_id=core` 和 version 顺序执行已知核心 migration。当前顺序是 `001-core.sql` version 1、`002-frontend-api.sql` version 2、`003-context-streams.sql` version 3、`004-capability-interactions.sql` version 4、`005-mcp-mrtr.sql` version 5、`006-ptc-parent-call.sql` version 6、`007-lifecycle-state-outcome.sql` version 7、`008-canonical-lifecycle-authority.sql` version 8、`009-project-session-hierarchy.sql` version 9、`010-control-surface.sql` version 10、`011-workspaces.sql` version 11 和 `012-project-workspace-integrity.sql` version 12。Migration 011 创建 Project-owned Workspace、WorkspacePath 和 Agent 的 `workspace_id` 绑定，并从旧 `projects.root` 回填默认 Workspace。Migration 012 保存 Direct Call 的有效 Workspace，并用 trigger 强制 Project、Task、Session、Agent 和 Workspace 关系。
8. 构造核心模块。
9. 建立 Capability Registry。
10. 执行 Recovery。
11. 启动 Scheduler，并把已绑定 listener 原子切换到 full-ingress 模式。

health-only 模式只处理 `/health/live`、`/health/ready` 和 `POST /health/shutdown`。其他请求在 Access、Schema 或 Handler 之前返回当前 readiness 的 `503 ErrorEnvelope`，不得创建 `TrustedIngress`。步骤 4-9 失败时，不启动 Scheduler，也不开放业务 ingress；进程保留 health-only listener，让 `/health/ready` 暴露稳定阻断 code，并让 `POST /health/shutdown` 仍能优雅停止该进程。配置在 listener 绑定前无效、TLS 初始化失败或端口绑定失败时，进程直接退出，此时不能承诺 Health Route 可达。

### 9.1 可执行入口与组件标识

Core 以 `lens-core` 可执行入口分发（`package.json` 的 `bin` 指向 `dist/entry/node.js`，该文件带 `#!/usr/bin/env node`）。`pnpm run start` 与该入口是同一份代码。

组件标识的唯一来源是安装后的 `package.json`：顶层 `version` 是独立软件版本，`lens.component` 是组件类型，`lens.protocols` 是 `facet-core-api` 和 `core-executor-rpc` 两个独立整数协议版本。外部管理程序需要在进程未运行时读取这些值（更新之后、启动之前），因此它们不能只存在于运行中的 Server 响应里；源码中也不得保留第二份手写副本。

`src/core/identity.ts` 每进程读取一次该文件，路径以模块自身的 `import.meta.url` 为锚点，与 `proto/executor.proto` 同理：进程 `cwd` 是组件的应用根目录，不是包的安装目录。Health Route 和 MCP `clientInfo` 都从这里取值。

### 9.2 stdio 独立性

Core 可以作为脱离启动方的独立进程运行，因此不得依赖启动方的 stdin/stdout/stderr 管道。启动横幅写入 stdout 之前先注册 `process.stdout` 的 `error` 处理器：继承管道的读端关闭后写入会**异步**抛出 EPIPE（stream `error` 事件），`try`/`catch` 看不到它，默认处理会结束进程。诊断输出走 Observability 日志 sink，不受影响。

### 9.3 默认 Workspace 的位置

启动时创建的默认 Workspace 指向 `<root>/workspace`，不是 app root 本身。app root 下有 `config/lens.jsonc`（Provider API key）和 `config/pair.json`（客户端白名单）；把 app root 当作默认 Workspace 会把两者放进 Agent 文件 Capability 唯一允许触及的目录里——`read_file` 能读到凭据，而对 pair 文件的 `write_file` 能让 Agent 把自己的客户端标记为已验证，从而把文件写权限升级为 Access 绕过。该目录在启动时按需创建。

只影响首次创建默认 Project 的安装（`store.defaultProject() ?? createProject(...)`）。已存在默认 Project 的安装仍指向旧路径，本次没有提供迁移。

## 10. 关闭顺序

1. 停止接受新请求。
2. 关闭新的模型和 Call 派发。
3. 关闭 SSE 订阅。
4. 取消模型流和 Worker。
5. 等待配置的宽限期。
6. 使用 `FinalizeShutdown` 提交可确认的终态。
7. 关闭 Store。
8. 关闭日志接收器。

shutdown 开始后，Runtime 禁止 retry、fallback、Reactive Compaction、Auto Review、新 Step 和新 Call 派发。Policy Runtime 必须取消进程内 Auto Review。宽限期内已经确认完成的操作仍按正常完成路径提交。无法确认结果的执行中 Call 和 Model Runtime Provider 请求保持非终态，并在下次启动时由 Recovery 处理。

该顺序是普通 Cancel 规则的 Server shutdown 特例。Server 在发送取消后等待宽限期，并在宽限期后提交可以确认的终态。普通用户 Cancel 仍先提交终态，再发送取消信号。

该顺序的触发入口是 `POST /health/shutdown`（02A）——外部管理程序使用的是组件自身的控制路径，不是 OS 信号。`launchCore()` 只把请求通过 `LensRuntime.shutdownRequested` 交给调用方，不自己结束进程：决定退出属于入口模块，否则 `launch()` 无法作为库使用，外部控制请求会终止一个不属于 Core 的进程。`SIGINT`/`SIGTERM` 处理器保留给交互式终端，但不是对外声明的停止机制。

上述顺序整体受 `shutdown.graceMs` 约束（可选，默认 30000，热生效）。任何一个阶段无法settle——Worker 不响应取消、LSP 子进程不退出——都不得把进程永久挂住：无界等待的唯一出路是强制终止，而强制终止会丢弃整个有序关闭。宽限期到达后 `close()` 返回，进程照常退出；已提交状态不会丢失（SQLite/WAL 崩溃安全），无法确认的对象按本节既有规则留给下次启动的 Recovery。宽限期耗尽会在 Observability 记录 `reason=grace_expired`，该记录在 `observability.close()` 之前写入，否则它会写进已经关闭的 sink。



## 11. Provider-hosted PTC Adapter

`apps/server/src/modules/model/model-gateway.ts` 是唯一导入 AI SDK Provider 的 Model Gateway Adapter。`apps/server/src/modules/model/compiler.ts` 只生成 Provider-neutral 的 `programmatic_tool_run` descriptor；Kernel 和 `AgentRuntime` 不依赖 Provider-native tool 名称。

当前 PTC lowering 规则固定为：

| Lens contract | OpenAI Adapter wire contract |
|---|---|
| `programmatic_tool_run` | `programmatic_tool_calling` |
| `program` + frozen `capabilityIds` | `code` + `fingerprint` |
| program result | `result` + `status` |
| Lens Tool bridge | AI SDK local tool execution callback |

Provider Adapter 要求 Provider program input 同时包含 string `code` 和 `fingerprint`，随后丢弃 `fingerprint`、把 `code` 归一化为 Lens Call 的 `program`，并注入当前 Frozen Attempt 的 `capabilityIds`。Provider-native program Call 仍由 normalized `tool-call` 事件进入 `AgentRuntime`，再由 Store 创建根 Call。Provider-native `program-output` 进入 normalized `tool-result`，并完成同一根 Call。Provider caller metadata 的 `caller.type=program` 和 `caller.callerId` 只用于建立 `parent_call_id`，不作为业务状态来源。Root program 与全部 nested bridge Call 必须在这一次 Provider request 内结束；Lens 不保存或恢复 Provider continuation，也不在同一 ModelAttempt 中发送后续请求。

Project Skill loader 在 Project runtime 初始化时使用 Project 默认 Workspace 的路径顺序，按 `skills`、`.agents/skills`、`.codex/skills` 的顺序发现直接子目录中的 `SKILL.md`。Discovery 只读取 8 KiB metadata prefix；同一 `skill:<normalized-directory>` ID 由优先 root 胜出。合法 `capability_search.load` 在确认 ID 属于本次预算后搜索结果后才读取正文，按正文 digest 复用或替换 Registry Definition，并通过 Store 刷新该 Agent 的 Assignment digest。正文变更只影响下一 eligible Attempt。Discovery 和每次 load 都重新验证真实路径位于 Workspace，禁止 symlink/junction escape；正文中的 resource reference 仍由普通 Workspace Capability 读取，不形成隐藏 I/O。当前 Workspace 切换不会热刷新全局 Project Registry；需要显式加载或后续 runtime 初始化才能获得新的 Skill Definition。

`lsp_request` 的模型参数只有 `server_id`、可选 session ID、method 和 params。`lspServers` 是 restart-only executable authority；模型不能提供 command、args 或 cwd。`LspClientPool` 按 server/Workspace/session 复用 stdio session，自动 initialize，并由 AbortSignal 发送取消。Pool close 对已初始化 session 发送 1 秒有界 `shutdown` 请求和 `exit` 通知，再对未退出进程执行有界 TERM/KILL；生命周期方法不经过模型输入。模型 method allowlist 不包含 initialize、shutdown、exit、`$/cancelRequest`、`project/applyEdit` 或 opaque execute-command；server-to-client request 返回 JSON-RPC `-32601`，不能被数字 ID 误判成 response。file URI、配置 project 和已存在祖先的真实路径必须留在本次 Agent Workspace；header、frame、buffer 和 notification queue 都有界。

`007-lifecycle-state-outcome.sql` 增加 canonical lifecycle 列、历史 backfill 和 legacy-to-canonical 过渡 trigger。`008-canonical-lifecycle-authority.sql` 删除这些过渡 trigger，改为 canonical-to-legacy shadow trigger，并把唯一 live Run/Attempt 索引切到 canonical 字段。`009-project-session-hierarchy.sql` 增加 Project、aggregate Session 和层级回填。当前 Store 的 guard、查询和 mutation 以 canonical 字段为权威；legacy-only mutation 不反向投影。旧列和 CHECK 仍保留用于无损兼容，不是第二套业务状态机。
