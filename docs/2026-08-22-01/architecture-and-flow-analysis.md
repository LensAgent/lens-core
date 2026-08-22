# lens-core 架构与流程分析

- 报告日期：2026-08-22
- 仓库：`FILTERED`
- 分析基线：`HEAD=c6eb3295ac87cf4c568e611d0f671f9e9a0ba37e`
- 快照类型：日期分析快照，不是当前架构规范
- 当前规范入口：`docs/architecture/harness-level2-architecture.md`、`docs/architecture/harness-level3-architecture.md`、`CONTEXT.md`
- 实现基线：当前源码、SQL migration、`package.json`、`pnpm-lock.yaml`、配置模板和 CI

## 1. 结论摘要

`lens-core` 是单设备、单用户、模块化单体形式的 Agent Harness 后端。一个 Node.js 进程装配 Fastify HTTP/SSE、设备白名单、JSONC 配置、SQLite Store、Agent Runtime、Capability Registry、Policy、Model Gateway、Direct Call Runtime、Event Bus 和 Maintenance。普通命令通过独立的 `worker-runner` OS 子进程执行。

系统的核心架构边界是：Kernel 持有 Canonical State、状态机、事务、Policy、资源 Claim、调度、Recovery 和一致性。Provider、MCP、LSP、Worker 和文件系统都通过 Port 或 Adapter 接入。SQLite 已提交状态是业务事实来源。RuntimeEvent、SSE、日志、Projection Decision、Cache Plan、Provider Cache 和 Agent IR 都不能独立驱动业务状态。

核心对象链如下：

```text
Task
  -> Agent
  -> AgentSession
  -> PendingMessage
  -> Run
  -> Step
  -> ModelAttempt
  -> Call
  -> Result / Artifact
```

当前源码覆盖了完整主路径：客户端 Access、Task/Agent 创建、Message 入队、Context Build、ModelAttempt、流式 Tool block、Call Policy、并发分区、Adapter/Worker 执行、Result/Artifact、按 ordinal Yield、Subagent、Compaction、归档、SSE、关闭和 Recovery。

### 1.1 完整性判断

| 项目 | 当前证据 | 判断 |
|---|---|---|
| 生产 TypeScript | `apps/`、`packages/` 共 54 个 `.ts` 文件 | 源码范围完整，功能模块齐全 |
| HTTP | `createServer()` 有 78 个 Route 注册表达式。动态决策模板展开为 3 个具体 Route，因此完整 Server 有 80 个具体注册 | 主 HTTP 表面完整，需按合同做运行验证 |
| 数据库 | 26 张表、17 个核心索引、8 个按序 migration | 持久化模型覆盖主路径和恢复路径 |
| 错误合同 | `packages/contracts/src/errors.ts` 定义 89 个 `ErrorCode` | 错误分类完整，动态映射仍需运行验证 |
| 文档 | Level 1、Level 2、Level 3 根文档、8 个 Level 3 分册、README、术语和生命周期文件 | 规范文档完成度高。部分实现细节仍需要本快照维护 |
| 自动化测试 | `package.json` 没有 `test` 脚本，当前工作树没有测试文件 | 不足以证明发布条件中的 Contract、Integration、Process、Recovery 和 Runtime compatibility 测试 |
| 跨平台与外部服务 | CI 声明 Node 24 的四个平台，但当前报告未运行 Linux、macOS、Bun、真实 Provider、MCP、LSP 或 Worker E2E | `待运行验证` |

### 1.2 发布结论

在“受控单机、同源客户端、已配置 Provider、用户维护 pair 白名单”的 v1 核心实现范围内，项目可以作为候选版本或内部试运行版本。不能仅凭当前静态源码和四项本地门禁宣布为无条件正式版。

正式发布的主要缺口不是小的非主路径 Bug，而是主路径的证据缺口：缺少当前测试套件，缺少真实 Provider/Worker/MCP/LSP/SSE/Recovery 运行证据，缺少完整升级、回滚、部署和运维证明。Level 3 的发布条件明确要求这些测试和跨平台验证，见 `docs/architecture/harness-level3/08-testing-and-delivery.md:700-724`。

## 2. 证据规则和边界

### 2.1 规范优先级

本报告按以下顺序解释行为：

1. Level 2 定义系统行为、不变量和验收边界。
2. Level 3 根文档和八个分册定义 TypeScript、HTTP、SQLite、事务、错误、观测、测试和发布合同。
3. Level 1 解释端到端主路径。
4. `CONTEXT.md` 统一术语。
5. 当前源码、SQL、配置和脚本证明实现事实。
6. `docs/YYYY-MM-DD-XX/`、`docs/outdated/` 和 `waste/` 只用于历史追溯。

如果规范与实现不一致，本报告同时记录两者。历史文档不用于补全当前行为。

### 2.2 事实分级

- **代码事实**：当前 TypeScript、SQL、配置或工程文件直接支持的结论。
- **代码推断**：由模块连接、事务调用和数据关系推导出的行为。报告会给出推理依据。
- **源码证据不足**：当前仓库没有足够声明的结论。
- **待运行验证**：需要真实进程、外部服务、平台或故障注入才能确认的结论。

本报告是静态分析。没有把 Provider 响应、TLS 握手、MCP/LSP Server、Worker 子进程终止、SQLite 崩溃恢复或跨平台行为写成已验证事实。

## 3. 系统定位与边界

### 3.1 产品边界

代码和 Level 2 把 Lens 定义为本地 Agent 执行系统。它面向一个用户，在一台设备上管理 Task、多个 Root Agent、Subagent、Context、模型调用、Capability、Result、Artifact、实时事件和历史。它不是多租户服务，不提供对象级权限，不提供登录 Session，不提供进程级单实例锁，也不提供分布式事务。

### 3.2 外部边界

```mermaid
flowchart LR
    CLIENT["同源 Web / CLI / Extension"] --> ACCESS["Fastify Access Server"]
    ACCESS --> PAIR["pair.json 设备白名单"]
    ACCESS --> KERNEL["Lens Kernel Runtime"]
    KERNEL --> STORE["LensStore"]
    STORE --> SQLITE["SQLite WAL"]
    KERNEL --> MODEL["Model Gateway"]
    MODEL --> PROVIDER["AI SDK Provider"]
    KERNEL --> CAP["Capability Registry"]
    CAP --> EXEC["DirectCallRuntime"]
    EXEC --> ADAPTER["Capability / MCP / LSP Adapter"]
    EXEC --> WORKER["Worker Runner 子进程"]
    EXEC --> FILES["Workspace 和 Artifact 文件"]
    KERNEL --> EVENTS["EventBus"]
    EVENTS --> SSE["SSE 临时通知"]
```

代码事实：只有 Store 导入 `better-sqlite3`。只有 Execution Runtime 启动普通子进程。只有 Access Hook 创建 `TrustedIngress`。Provider Adapter 只在 `model-gateway.ts` 解析。证据分别位于 `apps/server/src/modules/store/database.ts:3-26`、`apps/server/src/modules/execution/worker.ts:74-205`、`apps/server/src/http/server.ts:322-347` 和 `apps/server/src/modules/model/model-gateway.ts:228-268`。

代码事实：Worker 与 Server 使用相同 OS 用户权限。实现提供超时、取消、输出限制和进程树终止，但不提供 OS Sandbox。`docs/architecture/harness-level3/01-stack-and-module-map.md:602-604` 明确说明了这个边界。

### 3.3 不包含的机制

v1 不实现 Plugin Runtime、Plugin SDK、插件配置和插件 Route。v1 也不实现强身份认证、Event Sourcing、外部 Tokenizer 程序、独立 Review 子系统、强 Sandbox、Content Store、隐藏 Memory、SSE 事件回放、进程级单实例互斥和自动重试未知副作用。Auto Review 是 Policy Runtime 的布尔决策，不创建 ModelAttempt。

## 4. 技术栈与工程形态

| 领域 | 实现 |
|---|---|
| 语言 | TypeScript 5.9.3，ESM，NodeNext |
| 运行时 | Node.js `>=24.0.0`。Bun 入口复用同一 `launch.ts` |
| 包管理 | pnpm `11.16.0` |
| HTTP | Fastify `5.11.2` |
| Schema | TypeBox `0.34.52`、Ajv `8.20.0` |
| 数据库 | `better-sqlite3` `13.0.3`，WAL、外键、`synchronous=NORMAL`、5 秒 `busy_timeout` |
| 模型 | AI SDK `7.0.52`，OpenAI、Anthropic、OpenAI-compatible Provider Adapter |
| JSON/摘要 | `json-canonicalize`、`jsonc-parser`、SHA-256 digest |
| 编译 | `pnpm run build` 执行 `tsc -p tsconfig.build.json` |
| 质量门禁 | `typecheck`、`lint`、`build`、`secret-scan` |
| 默认监听 | `127.0.0.1:4317`，配置模板关闭 TLS |

工程约束来自 `tsconfig.json:5-18`：`strict`、`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`、`useUnknownInCatchVariables`、`noImplicitOverride` 和 `noFallthroughCasesInSwitch` 全部开启。

`package.json:11-18` 当前没有 `test` 脚本。仓库也没有测试文件。历史测试文档只描述验收边界，不能证明测试套件存在。

## 5. 总体模块依赖

```mermaid
flowchart TD
    NODE["entry/node.ts"] --> LAUNCH["launch.ts"]
    BUN["entry/bun.ts"] --> LAUNCH
    LAUNCH --> HTTP["HTTP / Access"]
    LAUNCH --> CONFIG["ConfigRuntime"]
    LAUNCH --> STORE["LensStore"]
    LAUNCH --> REG["CapabilityRegistry"]
    LAUNCH --> AGENT["AgentRuntime"]
    LAUNCH --> DIRECT["DirectCallRuntime"]
    LAUNCH --> EVENTS["EventBus"]
    LAUNCH --> MAINT["MaintenanceController"]
    AGENT --> CONTEXT["Context Builder / Projection"]
    AGENT --> MODEL["Compiler / Profile / Gateway"]
    AGENT --> REG
    AGENT --> STORE
    AGENT --> DIRECT
    DIRECT --> REG
    DIRECT --> POLICY["Policy"]
    DIRECT --> SCHED["Concurrency / Partitions"]
    DIRECT --> EXEC["Worker / Artifact / Result"]
    DIRECT --> STORE
    REG --> CORE["Core Capability Adapters"]
    REG --> MCP["MCP Adapter"]
    REG --> LSP["LSP Adapter"]
    MODEL --> AI["AI SDK"]
    STORE --> DB["SQLite Adapter"]
    STORE --> EVENTS
    EVENTS --> SSE["SSE"]
    CONTRACTS["packages/contracts"] --> HTTP
    CONTRACTS --> AGENT
    CONTRACTS --> REG
    CONTRACTS --> MODEL
    CONTRACTS --> DIRECT
```

代码事实：`apps/lens/src/launch.ts:181-285` 是组合根。它构造 Config、Pair、EventBus、Store、Registry、Model Gateway、Direct Call Runtime、Agent Runtime、LSP、Maintenance，并执行 Recovery。`packages/contracts` 不依赖业务模块，只保存只读合同和数据类型。

代码推断：模块依赖没有第二个持久化事实层。Agent Runtime、Direct Call Runtime 和 HTTP 都通过 Store 读取或提交业务状态，因此跨模块状态机仍由 Store 和 SQLite 约束。

## 6. 全部源码模块清单

下面的清单覆盖当前 `apps/`、`packages/`、`migrations/`、`config/` 和 `scripts/` 可见范围。表中的函数名是当前实现的主要入口，不是所有私有辅助函数的逐字复制。

### 6.1 进程入口和装配

| 文件 | 职责和主要入口 |
|---|---|
| `apps/lens/src/entry/node.ts` | Node.js 入口。调用 `launch({ runtime: 'node' })`，打印 URL，监听 `SIGINT`/`SIGTERM`，调用 `close()`。 |
| `apps/lens/src/entry/bun.ts` | Bun 入口。调用同一 `launch({ runtime: 'bun' })`，不分叉业务逻辑。 |
| `apps/lens/src/launch.ts` | `launch()`、`buildComponents()`、TLS 加载、平台映射、Runtime Contract digest、启动和关闭编排。 |
| `apps/worker-runner/src/main.ts` | 子进程端 Worker 协议。读取长度前缀帧，校验请求，执行 `spawn(command,args)`，收集 stdout/stderr/Artifact，编码响应。 |

启动顺序的源码证据位于 `apps/lens/src/launch.ts:51-164`、`apps/lens/src/launch.ts:181-285`。Worker 子进程边界位于 `apps/worker-runner/src/main.ts:33-161`。

### 6.2 HTTP、Access、配置和 Adapter Manifest

| 文件 | 职责和主要入口 |
|---|---|
| `apps/server/src/http/server.ts` | Fastify 创建、TypeBox Schema、Access Hook、保留字段拒绝、全部业务 Route、分页 Cursor、SSE、错误封装、health-only Server。 |
| `apps/server/src/modules/access/client-identity.ts` | `identifyClient()`、`canonicalizeMac()`。规范化 native MAC 或 browser fingerprint，生成 `sha256:` `client_id`。 |
| `apps/server/src/modules/access/pair-store.ts` | `PairStore`。解析、原子写入、首次未知客户端追加、白名单查询、文件监听和撤销订阅。 |
| `apps/server/src/modules/config/schema.ts` | `HarnessConfigSchema`、`HarnessConfig`、模型、Role、Policy、MCP/LSP、Projection、Worker、Snapshot、SSE 等配置 Schema 和语义约束。 |
| `apps/server/src/modules/config/runtime.ts` | `ConfigRuntime`。初始加载、JSONC 解析、Schema/语义校验、Secret 脱敏和恢复、文件替换、热加载、restart-only 字段和 `pendingRestart`。 |
| `apps/server/src/modules/adapters/manifests.ts` | Capability、Provider、核心 Runtime Adapter Manifest 生成，Manifest 集合兼容校验和 digest。 |
| `config/lens.example.jsonc` | 默认配置模板。包括 Provider、四个 Runtime Role、Policy Preset、Universal TEL、并发、Worker、Compaction、保留和 SSE。 |
| `config/pair.example.json` | 空设备白名单模板。 |

Access 是设备白名单，不是强身份认证。每个 `/api/v1/*` 请求都重新计算客户端标识并检查 pair。`apps/server/src/http/server.ts:322-347` 和 `apps/server/src/modules/access/pair-store.ts:79-117` 证明了这一点。

### 6.3 Agent、IR 和 Executive Runtime

| 文件 | 职责和主要入口 |
|---|---|
| `apps/server/src/modules/agent/runtime.ts` | `AgentRuntime`。按 Agent Mutex 调度，消费 PendingMessage，BeginStep，构造 Context，准备 ModelAttempt，处理流式 Tool block、retry/fallback、Reactive/Automatic Compaction、Subagent、Auto Review、shutdown。 |
| `apps/server/src/modules/agent/ir.ts` | `compileAgentIr()`。把 Context 来源编译为带 source map、fact digest、source version 的 Provider-neutral Agent IR。IR kind 包括 `UserIntent`、`TaskConstraint`、`Decision`、`Observation`、`ArtifactReference`、`ToolInvocation`、`ToolReceipt`、`Mutation`、`Verification`、`Checkpoint`、`Failure`、`AgentSpawn`、`AgentMessage`、`AgentResult`。 |
| `apps/server/src/modules/agent/executive-runtime.ts` | `deriveExecutiveSnapshot()`、`verificationContractsFromConfig()`、`executiveDiagnostics()`。派生 User Intent Ledger、Evidence Receipts、Working Checkpoint、Progress Guard、Subagent Barrier 和 Completion Gate。它不新增 Canonical State。 |

`AgentRuntime` 的调度和依赖注入位于 `apps/server/src/modules/agent/runtime.ts:197-244`。IR 类型和编译入口位于 `apps/server/src/modules/agent/ir.ts:6-89`。Executive 派生对象位于 `apps/server/src/modules/agent/executive-runtime.ts:43-160`。

### 6.4 Context 和 Token Budget

| 文件 | 职责和主要入口 |
|---|---|
| `apps/server/src/modules/context/builder.ts` | 构造 Full Context 来源、Override、Work Context、Request Context Frame、PromptFrame、Budget、Context Strategy 和 projection metadata。 |
| `apps/server/src/modules/context/projection.ts` | 四层本地确定性 Projection：`tool_result_budget`、`snip`、`microcompact`、`context_collapse`。保存 Decision 和 source digest。 |
| `apps/server/src/modules/context/universal-tel-tokenizer.ts` | `universalTelTokenizer`。Unicode-aware、模型无关、零外部依赖近似估算器。返回 `expected`、`safe`、字符数和每字符估计。支持 prefix/tail slice。 |
| `apps/server/src/modules/model/prompt-frame.ts` | Prompt 分段、稳定性、来源摘要和 materialization。容器为 `system`、`messages`、`tools`。 |
| `apps/server/src/modules/model/prompt-budget.ts` | 对 Provider-visible request 和每个 segment 计算 token estimate，输出 `within_budget`、`exceeds_budget`、`unknown` 或 `unbounded`。 |

Context 不变量是：Full Context 是持久化事实，Work Context 是可丢弃派生快照。每次 Provider 请求先计算 token estimate。只有本地四层转换后仍超阈值，才允许 Automatic Compaction。`apps/server/src/modules/context/builder.ts:532-692` 和 `apps/server/src/modules/context/projection.ts:130-541` 是主要实现证据。

### 6.5 Model Pipeline

| 文件 | 职责和主要入口 |
|---|---|
| `apps/server/src/modules/model/model-profile.ts` | Model Harness Profile。定义 system prompt、context、semantics、effort、cache 和 PTC 行为。`resolveModelHarnessProfile()` 选择最具体规则。`freezeProviderRequest()` 生成不可变 Frozen Request。 |
| `apps/server/src/modules/model/compiler.ts` | `compileAgentModelRequest()`、`buildAgentPromptFrame()`、`buildToolDescriptors()`。把 Agent IR、Processed Context、Capability Definition、Profile 和采样设置编译为 Provider-neutral 请求。 |
| `apps/server/src/modules/model/cache-planner.ts` | `planProviderPromptCache()`、`findFirstPrefixDivergence()`。生成 metadata-only Prefix Manifest、fingerprint、稳定性、barrier、divergence 和 breakpoint 诊断。不会改变 Provider wire request。 |
| `apps/server/src/modules/model/model-gateway.ts` | `AiSdkModelGateway`、Provider 解析、OpenAI/Anthropic/OpenAI-compatible Adapter、流转换、Tool block ordinal、PTC bridge、usage 归一化、Provider 错误归类。 |

Model Gateway 是唯一导入 AI SDK Provider 的位置。`apps/server/src/modules/model/model-gateway.ts:228-268` 选择 Adapter。`normalizeStream()` 在 `apps/server/src/modules/model/model-gateway.ts:356-460` 把 AI SDK part 转为 `ModelStreamPayload`。

### 6.6 Capability、MCP、LSP 和 Skill

| 文件 | 职责和主要入口 |
|---|---|
| `apps/server/src/modules/capability/core.ts` | 注册核心 Capability 和 Adapter。当前 ID 包括 `capability_search`、`programmatic_tool_run`、`system_echo`、`read_file`、`write_file`、`terminal_command_run`、`edit_file`、`glob`、`grep`、`update_plan`、`update_todo`、`ask_user`、`slash_command_list`、`slash_command_run`、`subagent_create`、`subagent_message`、`subagent_broadcast`、`subagent_wait`、`compact`、动态 Skill 和 `lsp_request`。 |
| `apps/server/src/modules/capability/registry.ts` | `CapabilityRegistry`。定义校验、Manifest 兼容性、注册/替换、Schema 校验、Catalog、搜索、预算、Assignment Snapshot 和 digest。 |
| `apps/server/src/modules/capability/effects.ts` | Capability 的 Effect Scope 和 LSP method 白名单/写入分类。 |
| `apps/server/src/modules/capability/skill-loader.ts` | 从 workspace 的 `skills`、`.agents/skills`、`.codex/skills` 发现 `SKILL.md`，读取 metadata prefix，验证真实路径和 digest，按优先 root 解析冲突。 |
| `apps/server/src/modules/capability/lsp-client.ts` | LSP stdio session、initialize、request/notification、取消、有界关闭、workspace 路径校验和 method 白名单。 |
| `apps/server/src/modules/mcp/client.ts` | MCP `2026-07-28` Streamable HTTP Client。处理 `tools/list`、分页、TTL/cache scope、`tools/call`、JSON-RPC 和 SSE 响应。 |
| `apps/server/src/modules/mcp/adapter.ts` | 把 MCP tool 注册为 Capability。处理 Header binding、MRTR elicitation、continuation、text/image/audio/resource 内容和 Artifact 候选。 |

Assignment、Loaded 和 Attempt Schema Manifest 是三个不同集合。Capability Definition 的 `modelSurfaces` 同时支持 callable schema 和 prompt instruction。完整 Manifest 在 ModelAttempt 创建时冻结，既不随当前 Registry 变化，也不被后续热加载修改。

### 6.7 Policy、调度和执行

| 文件 | 职责和主要入口 |
|---|---|
| `apps/server/src/modules/policy/policy.ts` | `decidePolicy()`。把 Capability Policy 值和 Effect Scope 映射为 `execute`、`wait_user` 或 `wait_review`。 |
| `apps/server/src/modules/scheduler/concurrency.ts` | `claimsConflict()`、`analysesConflict()`、`fileClaim()`、`partitionAnalyses()`。资源键、读写冲突、workspace 越界和 fail-closed 分区。 |
| `apps/server/src/modules/execution/direct-call-runtime.ts` | Direct Call 和 LLM Call 共用的准入、实例/Adapter/Step 并发槽、Active Lease、`QUEUED -> RUNNING` CAS、Adapter 执行、超时、取消、Result、Artifact 和 Yield 触发。 |
| `apps/server/src/modules/execution/worker.ts` | Server 侧 Worker Adapter。启动 `worker-runner`，发送长度前缀帧，处理协议、输出限制、超时、取消和 Windows/Linux 进程树终止。 |
| `apps/server/src/modules/execution/worker-protocol.ts` | Worker version `1.0.0`、64 MiB frame 上限、128 Artifact 上限、编码/解码/响应校验。 |
| `apps/server/src/modules/execution/process-environment.ts` | 只保留 OS 启动所需环境变量，并允许显式环境覆盖。Windows 使用不区分大小写的 key。 |
| `apps/server/src/modules/execution/result-normalizer.ts` | 把 Adapter Output 规范化为一个 Result、文本、structured、错误码、截断标志和 Artifact 候选。 |
| `apps/server/src/modules/execution/artifact-coordinator.ts` | 临时 Artifact 路径注册、原子 rename、引用登记、未引用清理和删除协调。 |

代码事实：Policy 和并发安全是两个独立判断。Effect Scope 不明确时使用 `full`。Concurrency 不明确时使用全局 exclusive Claim。`apps/server/src/modules/execution/direct-call-runtime.ts:359-405` 和 `apps/server/src/modules/scheduler/concurrency.ts:1-91` 体现了该规则。

### 6.8 Store、事件、维护和共享工具

| 文件 | 职责和主要入口 |
|---|---|
| `apps/server/src/modules/store/database.ts` | 打开 SQLite、启用 WAL/外键/同步/超时/内存临时表，按 1-8 顺序原子应用 migration。 |
| `apps/server/src/modules/store/store.ts` | 唯一业务 Store。读模型、写事务、CAS、分页、Snapshot、Task/Agent/Message/Context/Attempt/Call/Result/Artifact、Compaction、Archive/Purge、Cancel、Shutdown、Recovery 和 `state_revision`。 |
| `apps/server/src/modules/events/event-bus.ts` | 内存订阅、`subscription.ready`、heartbeat、sequence、buffer 上限、`snapshot_required`、`instance_epoch` 和 metadata digest。 |
| `apps/server/src/modules/maintenance/controller.ts` | 周期归档 Task 清理和未引用 Artifact GC。失败通过 `runtime.notice` 暴露，下一周期重试。 |
| `apps/server/src/modules/observability/structured-log.ts` | 有界结构化日志记录、字段白名单、冻结和可选 sink。 |
| `apps/server/src/modules/observability/agent-ops.ts` | 有界 AgentOps 诊断记录、敏感 key 脱敏、digest 和 sequence。 |
| `apps/server/src/shared/codec.ts` | `now()`、ID、canonical JSON、digest、UTF-8 长度、Cursor 编解码、JSON 轻量解析和 ASCII control 检查。 |
| `apps/server/src/shared/json-schema.ts` | Ajv draft-7/draft-2020 validator 缓存、Schema value 校验和 record 判断。 |
| `apps/server/src/shared/mutex.ts` | 进程内互斥原语，服务 Agent、Store、EventBus metadata 和 DirectCall 临界区。 |

## 7. 共享合同和核心数据结构

### 7.1 `packages/contracts` 导出面

| 文件 | 内容 |
|---|---|
| `adapter.ts` | `ModelReference`、平台/运行时枚举、`AdapterManifest`、兼容校验。 |
| `capability.ts` | `CapabilityDefinition`、Catalog、AdapterInput/Output、ArtifactCandidate、CapabilityAdapter。 |
| `domain.ts` | Run/Step/ModelAttempt/Call 状态、Outcome、Policy、Effect、ResourceClaim、`TrustedIngress`、ChangedEntityRef、Page。 |
| `errors.ts` | 89 个 `ErrorCode`、`LensError`、`lensError()`、`isLensError()`。 |
| `events.ts` | `stream.delta`、`entity.changed`、`attention.required`、`runtime.notice` 和 Event Envelope。 |
| `mcp.ts` | MCP Client Port、工具描述、Header Binding、完整结果和 `input_required`。 |
| `ports.ts` | Port contract versions、Access/Config/Store/Event、Model Gateway、Execution Registry、Provider Request 和 Model Stream。 |
| `index.ts` | 统一导出。 |

当前 `PORT_CONTRACT_VERSIONS` 包括 `access`、`config`、`store`、`event`、`capability_registry`、`capability_adapter`、`execution`、`result`、`model_gateway`、`tokenizer`、`cache_planner`、`observability` 和 `mcp_client`，均为 `1.0.0`。证据：`packages/contracts/src/ports.ts:8-24`。

### 7.2 对象关系和事实归属

```mermaid
erDiagram
    TASK ||--o{ AGENT : contains
    AGENT ||--|| AGENT_SESSION : owns
    AGENT_SESSION ||--o{ PENDING_MESSAGE : queues
    AGENT_SESSION ||--o{ RUN : executes
    RUN ||--o{ STEP : contains
    STEP ||--o{ MODEL_ATTEMPT : prepares
    MODEL_ATTEMPT ||--o{ CALL : emits
    CALL ||--|| RESULT : has
    RESULT ||--o{ ARTIFACT : references
    AGENT_SESSION ||--o{ CONTEXT_TURN_GROUP : stores
    CONTEXT_TURN_GROUP ||--o{ CONTEXT_ITEM : orders
    AGENT ||--o{ ASSIGNED_CAPABILITY : assigned
    AGENT ||--o{ LOADED_CAPABILITY : loaded
```

代码事实：`agents.is_subagent` 是由 `parent_agent_id` 生成的 STORED 列。系统不保存 `subagent_list`，列表必须按 `task_id + parent_agent_id` 查询生成。跨 Agent Message 复制正文，Result 和 Artifact 可以保留引用。主要 DDL 位于 `migrations/001-core.sql:26-83`、`:139-459`。

### 7.3 Full Context、Work Context、IR 和 Provider Request

| 对象 | 是否持久化 | 作用 |
|---|---|---|
| Full Context | 是。`context_items`、`context_turn_groups`、`context_overrides` | 记录 Session 的全部事实、编辑和 TurnGroup 顺序 |
| Work Context | 作为 ModelAttempt 来源摘要和 Projection metadata 保存。完整派生对象在内存 | 为本次模型请求提供可丢弃、可裁剪的 Context |
| Processed Context | 否，进程内派生 | 对目标 Profile 和 Strategy 处理后的模型输入 |
| Agent IR | 否，进程内派生 | 带来源的 Provider-neutral 语义单元 |
| Frozen Sampling Round | 否，进程内不可变 | 固定本次模型请求可见的输入和采样设置 |
| Prepared Model Attempt | 核心 digest/metadata 持久化 | 把来源、Profile、Projection、Budget、Schema、Tool order、Request digest 固定到 Attempt |
| Provider Request | 完整对象不持久化 | 由 Model Gateway 使用 Frozen Request 发起一次 Provider 请求 |

这样可以让 SQLite 保留可审计的来源和 digest，又避免把 SDK 对象、完整 Provider Request 或隐藏 Memory 作为第二事实层。

## 8. 启动、Readiness 和关闭

### 8.1 启动顺序

```mermaid
sequenceDiagram
    participant E as "Node/Bun Entry"
    participant L as "launch()"
    participant C as "ConfigRuntime"
    participant H as "Fastify"
    participant P as "PairStore"
    participant D as "SQLite/LensStore"
    participant R as "Registry + Runtimes"
    participant V as "EventBus"
    E->>L: "传入 runtime"
    L->>C: "读取并校验 lens.jsonc"
    L->>L: "校验平台、Manifest、TLS"
    L->>H: "监听，保持 health-only"
    L->>P: "加载 pair.json"
    L->>D: "打开 SQLite，应用 migration 1-8"
    L->>R: "构造 Store、Registry、Model、Execution、Agent"
    L->>R: "注册核心 Capability、MCP、LSP"
    L->>D: "recoverRuntime()"
    L->>V: "更新 config/pair/runtime digest"
    L->>R: "kick READY Agent 和 QUEUED Call"
    L->>H: "readiness.mode = full"
```

代码事实：`launch()` 先读取配置并校验，创建 health-only Server，再加载 pair、数据库、Registry、Runtime 和 Recovery。初始化失败时保留 health-only listener，业务依赖不开放。`apps/lens/src/launch.ts:51-164`、`apps/lens/src/launch.ts:181-285`。

`GET /health/live` 只返回 `live` 和 `instance_epoch`。`GET /health/ready` 在 health-only 时返回 `503` 和 blocker。full readiness 返回 `state_revision`、`metadata_revision`、三个 digest、`pending_restart` 和 `CORE_ACCESS_CONTRACT`。实现位于 `apps/server/src/http/server.ts:376-415` 和 `:1261-1305`。

### 8.2 Shutdown 顺序

```mermaid
sequenceDiagram
    participant S as "launch.close()"
    participant H as "HTTP"
    participant A as "AgentRuntime"
    participant D as "DirectCallRuntime"
    participant E as "EventBus"
    participant T as "LensStore"
    S->>H: "停止 ingress"
    S->>A: "停止新 Agent 调度并 abort model/review"
    S->>D: "停止新 Call 并 abort leases"
    S->>E: "关闭 SSE 订阅"
    S->>A: "等待宽限期"
    S->>D: "等待宽限期"
    S->>T: "finalizeShutdown()"
    T-->>S: "提交可确认终态，保留未确认对象"
    S->>T: "关闭 SQLite"
```

代码事实：`AgentRuntime.shutdown()` 和 `DirectCallRuntime.shutdown()` 设置 stopping 标志并取消活动控制器。Store 的 `finalizeShutdown()` 对已确认的 Attempt/Call 提交取消，对无法确认的执行中对象保留非终态。执行中的 Call 副作用不明确时写入 `OUTCOME_UNKNOWN`。证据：`apps/server/src/modules/agent/runtime.ts:235-244`、`apps/server/src/modules/execution/direct-call-runtime.ts:81-92`、`apps/server/src/modules/store/store.ts:5953-6164`。

## 9. HTTP Access、Snapshot 和 SSE

### 9.1 Access

`X-Lens-Client-Kind=native` 要求 `X-Lens-Client-Mac` 和 `X-Lens-Hardware-Id`。MAC 归一化为小写冒号格式。`native` 的 `client_id` 由 MAC 和 hardware ID 的 Base64URL 载荷计算。`browser` 要求 `X-Lens-Browser-Fingerprint`，使用同样的 SHA-256 形式。标识长度上限为 1024 UTF-8 bytes，不允许 ASCII control。

未知客户端第一次请求会以 `isVerified=false` 追加到 pair 文件，然后返回 `403 CLIENT_UNVERIFIED`。Pair 文件最大 1 MiB、4096 条记录。Server 使用临时文件和原子 rename。文件监听解析失败时保留最后有效白名单。证据：`apps/server/src/modules/access/client-identity.ts:43-84`、`apps/server/src/modules/access/pair-store.ts:101-117`、`docs/architecture/harness-level3/02-http-access-contracts.md:76-128`。

这不是强身份认证。系统不使用 Cookie Session、随机 Token、CSRF Token 或 Origin 白名单。LAN 使用 HTTP 时，客户端标识和正文依赖传输层安全，正式部署必须按网络范围决定 TLS。

### 9.2 Fastify 请求处理

业务请求处理顺序是：请求大小限制、客户端标识、pair 授权、TypeBox/Ajv Schema、保留字段拒绝、`TrustedIngress`、业务 Handler、错误 Envelope 和结构化日志。正文不得提交 `source`、`role`、`authority` 或 `client_id`。当前 Server body limit 为 4 MiB。证据：`apps/server/src/http/server.ts:309-372`。

### 9.3 Snapshot

`GET /api/v1/snapshot` 读取未归档 Task、Agent、Session revision、PendingMessage、非终态 Run、当前 Step、ModelAttempt、Partition、Call、attention 和 Capability 摘要。它只返回运行态，不内联全部终态历史和大正文。历史使用分页 Route，正文使用对象 Route。Snapshot 超过 `maxRuntimeEntities` 返回 `413 SNAPSHOT_TOO_LARGE`，不得静默截断。架构合同见 `docs/architecture/harness-level3/02-http-access-contracts.md:225-235`。

### 9.4 SSE 握手

```mermaid
sequenceDiagram
    participant C as "Client"
    participant B as "EventBus"
    participant H as "HTTP SSE"
    participant S as "Snapshot"
    C->>H: "fetch /api/v1/events + identity headers"
    H->>B: "subscribe(clientId)"
    B->>B: "注册订阅、分配 sequence=1"
    B-->>H: "runtime.notice/subscription.ready"
    H-->>C: "SSE ready"
    C->>S: "GET /api/v1/snapshot"
    C->>C: "校验 epoch、revision、digest"
    B-->>C: "缓冲事件按 sequence 应用"
    B-->>C: "heartbeat / entity.changed / attention.required"
```

EventBus 为每个订阅维护独立 `subscription_id`、sequence 和有界队列。队列达到事件数或字节上限时，尝试发送 `runtime.notice/snapshot_required` 并关闭订阅。SSE 不回放历史。客户端必须先订阅和缓冲，收到 `subscription.ready` 后读取 Snapshot，再按 `state_revision` 检测漏失。实现位于 `apps/server/src/modules/events/event-bus.ts:35-224`、`apps/server/src/http/server.ts:1779-1805`。

## 10. SQLite 数据模型和 Migration

### 10.1 数据库初始化

`openDatabase()` 设置 `journal_mode=WAL`、`foreign_keys=ON`、`synchronous=NORMAL`、`busy_timeout=5000` 和 `temp_store=MEMORY`。迁移通过 `database.transaction()` 原子执行，并由 `schema_migrations(owner_id,version)` 幂等跳过已应用版本。证据：`apps/server/src/modules/store/database.ts:8-27`、`:30-94`。

### 10.2 26 张表

| 表 | 作用和关键约束 |
|---|---|
| `instance_state` | 单例全局 `state_revision`。`singleton_id=1`。 |
| `collection_revisions` | 每个分页集合的 revision。 |
| `tasks` | Task 标题、创建/更新、归档和 purge 时间。 |
| `agents` | Task 内 Agent 树。`parent_agent_id` 外键，`is_subagent` 生成列。 |
| `agent_sessions` | 每个 Agent 唯一 Session、Pending/Context 高水位和 Context revision。 |
| `messages` | 正文、role、origin、结构化 JSON、客户端幂等字段。 |
| `pending_messages` | Session 队列和 `pending_seq`。每个 Message 最多一个 PendingMessage。 |
| `runs` | Session 当前执行对象、目标 Message、retry 来源、canonical `state/outcome` 和 legacy `status`。 |
| `steps` | Run 内 ordinal、模型输入、Context 起始 revision、流关闭和 canonical 状态。 |
| `message_ingress_requests` | Message Route 的 client/request replay 和 request digest。 |
| `model_attempts` | `agent` 或 `compaction` Attempt、来源摘要、Profile、Projection、Budget、Schema/Tool digest、usage 和状态。 |
| `attempt_capability_schemas` | Attempt 冻结的 Capability Definition Manifest 和 schema ordinal。 |
| `call_partitions` | Step/Attempt 的 parallel/serial 分区和关闭时间。 |
| `calls` | LLM 或 user Direct Call、Policy、Effect、Concurrency、状态、ordinal、PTC parent、wait/side-effect 字段。 |
| `attempt_tool_ordinals` | 每个 Attempt 的 ordinal 账本。`call` 或 `incomplete`。 |
| `results` | 每个 Call 唯一一个规范化 Result。 |
| `artifacts` | 文件路径、sha256、长度、媒体类型和生产 Call。 |
| `result_artifacts` | Result 到 Artifact 的有序多对多引用。 |
| `context_turn_groups` | singleton、assistant、compaction、side-effect ledger TurnGroup。 |
| `context_items` | Message、Result、Artifact、Compaction 的 Session ordinal 和可见性。 |
| `context_overrides` | TurnGroup/Item/Message part/Call 的 replace 或 append_note。 |
| `attempt_side_effect_ledgers` | 失败、取消、中断 Attempt 的副作用账本和 Context 引用。 |
| `projection_decisions` | 四层 Projection 的输入、高水位、估算器、裁剪和 digest 诊断。 |
| `agent_assigned_capabilities` | Agent 的 Definition Snapshot 和 Assignment digest。 |
| `agent_loaded_capabilities` | Agent 当前 Loaded set 和加载 revision。 |
| `schema_migrations` | `owner_id + version` 迁移登记。 |

核心 DDL 位于 `migrations/001-core.sql:3-466`。核心唯一约束包括每 Session 一个 live Run、每 Step 一个 live Agent Attempt、每 Compaction operation 一个 live Attempt、每 Call 一个 Result、每 Attempt 的 ordinal 唯一和每 Provider Call ID 唯一。

### 10.3 8 个 Migration

| 版本 | 文件 | 变更 |
|---:|---|---|
| 1 | `001-core.sql` | 基础实体、状态、Context、Call、Result、Artifact、Capability Assignment、索引和 migration 表。 |
| 2 | `002-frontend-api.sql` | `frontend_ingress_requests` 和前端请求 replay。 |
| 3 | `003-context-streams.sql` | ModelAttempt Work Context、Request Context Frame 和 Token estimate metadata。 |
| 4 | `004-capability-interactions.sql` | `calls.user_prompt_json` 和 `agent_plans`。 |
| 5 | `005-mcp-mrtr.sql` | `calls.adapter_state_json`，支持 MCP MRTR continuation。 |
| 6 | `006-ptc-parent-call.sql` | `calls.parent_call_id` 和 nested Call 索引。 |
| 7 | `007-lifecycle-state-outcome.sql` | canonical lifecycle 列、历史 backfill、旧列过渡 trigger 和状态索引。 |
| 8 | `008-canonical-lifecycle-authority.sql` | canonical lifecycle 成为权威，旧字段变为 compatibility shadow，live-object partial unique index 改用 canonical 状态。 |

Migration 顺序在 `apps/server/src/modules/store/database.ts:30-73` 固定。`008` 之后，Store 的 guard、查询和 mutation 只能把 `state/lifecycle_state/outcome/wait_reason/yielded_at` 作为权威字段。旧 `status/state` 列保留用于兼容，不是第二套业务状态机。

### 10.4 Store 写事务

`LensStore.#write()` 持有进程内写 Mutex，在 SQLite transaction 内执行 Command。事务成功后递增相关 `collection_revisions` 和全局 `instance_state.state_revision`。提交后更新 EventBus revision，再发布一个 `entity.changed`，最后写结构化日志。事务内不得等待网络、模型、Worker、Compaction 或大文件 I/O。证据：`apps/server/src/modules/store/store.ts:7112-7153`。

## 11. Agent 主流程

### 11.1 Message 到 ModelAttempt

```mermaid
flowchart LR
    M["POST agent message"] --> ACCESS["Access + Idempotency"]
    ACCESS --> MSG["Message + PendingMessage"]
    MSG --> RUN["创建或复用 READY Run"]
    RUN --> STEP["BeginStep"]
    STEP --> SOURCE["固定 Full Context 来源"]
    SOURCE --> OVERRIDE["ContextOverride"]
    OVERRIDE --> EST1["preflight token estimate"]
    EST1 --> PROJ["tool_result_budget -> snip -> microcompact -> context_collapse"]
    PROJ --> EST2["post-projection estimate"]
    EST2 --> COMPACT{"仍超输入阈值?"}
    COMPACT -->|是| LLM["LLM Compaction，追加 Full Context"]
    LLM --> SOURCE
    COMPACT -->|否| WORK["Work Context + Processed Context"]
    WORK --> IR["Agent IR + Executive Snapshot"]
    IR --> FRAME["PromptFrame + Tool Materialization"]
    FRAME --> PROFILE["Profile + Model Compiler"]
    PROFILE --> CACHE["Cache Plan metadata"]
    CACHE --> ATTEMPT["持久化 PREPARED ModelAttempt"]
    ATTEMPT --> CAS["CAS -> RUNNING"]
    CAS --> PROVIDER["Model Gateway stream"]
```

详细步骤：

1. `POST /api/v1/agents/:agent_id/messages` 读取 `Idempotency-Key` 和 `TrustedIngress`，以 client、agent、正文计算 request digest。
2. Store 在一个写事务中创建或重放 Message、PendingMessage 和待运行 Run。Route 返回 `202`，然后 `AgentRuntime.kick()`。
3. Agent Runtime 在 Agent Mutex 内读取当前 Run，`beginStep()` 消费 PendingMessage，固定输入 Message、Goal Message、Context revision 和 high water。
4. Context Builder 组合 Full Context 和 Override。第一次 estimate 只测量本次 Request Context Frame。
5. 如果没有超过输入阈值，直接使用 Work Context。如果超过，按四层本地 Projection 顺序处理，再做 post-projection estimate。
6. 如果仍超过阈值，Automatic Compaction 创建 `attempt_kind=compaction`、`operation_purpose=automatic` 的普通 ModelAttempt。Compaction 失败会终结当前 READY Run，并保留 PendingMessage、Goal Message 和 Step pending 标记。用户必须显式创建新 Run 重试。
7. Context Strategy 生成 Processed Context。Agent IR 编译每个来源单元，并保留 source ID、source version、fact digest、source map 和 semantic kind。
8. Model Profile、PromptFrame、Capability Manifest、Tool Materialization、sampling settings 和 PTC contract 共同冻结 Provider-neutral Request。
9. Cache Planner 只保存 Prefix Manifest、Provider-visible fingerprint、stability/barrier/divergence 和 `hints_applied=false` metadata。
10. Store 在同一事务中创建 `PREPARED` ModelAttempt、Attempt Capability Schema Manifest、source digest、Profile digest、Budget、Request digest 和 ordinal high water。
11. Store CAS 把 Attempt 变为 `RUNNING`。之后 Model Gateway 发起一次独立 Provider 请求。

每次 Provider 请求都创建独立 ModelAttempt。`initial`、`provider_retry`、`fallback` 和 `reactive_compaction` 是 Agent Attempt reason。Compaction Attempt 使用独立 `operation_id`，不创建 Capability Schema Manifest。

### 11.2 Model Stream 和 Tool block

Model Gateway 输出 `text_delta`、`thinking_delta`、`tool_start`、`tool_delta`、`tool_end`、`tool_call`、`tool_result`、`stream_end` 和 `stream_error`。它维护 provider call ID 到 `call_ordinal` 的账本。完整结构化 Tool block 才能创建 Call。未完成 block 仍在 `attempt_tool_ordinals` 保存 `disposition=incomplete`，但不能创建 Call。

普通模型文本不会触发执行。旧 Attempt 的 stream event 不得改变当前 Attempt 或 Run 状态。Provider usage 只用于 postflight 诊断和估算器校准，不能替代 Universal TEL 的请求前预算判断。

### 11.3 Retry、Fallback 和 Reactive Compaction

- Provider retry 只重试模型请求，创建新的 ModelAttempt，不复用旧 Attempt。
- fallback 按 Runtime Role 的 fallback Model Reference 选择下一 Profile，并创建新的 Attempt。
- Context limit 触发 Reactive Compaction 时，每 Step 最多一次。当前 Attempt 先终态，Compactor 追加 Full Context，再创建 `reason=reactive_compaction` 的新 Agent Attempt。
- 已产生 Call 或不明副作用的 Attempt 必须写 Side-Effect Ledger。系统不得把“重新请求 Provider”当作“重新执行 Call”。

## 12. Tool block 到 Call、Policy、分区和 Result

```mermaid
flowchart LR
    BLOCK["完整 Tool block"] --> ORDINAL["保留 call_ordinal"]
    ORDINAL --> DEF["Attempt Manifest Definition + Schema"]
    DEF --> POLICY["Policy + Effect Scope"]
    POLICY --> WAIT{"需要等待?"}
    WAIT -->|ask| USER["WAITING user_input"]
    WAIT -->|auto_approve| REVIEW["WAITING policy_review"]
    WAIT -->|execute| QUEUED["QUEUED"]
    REVIEW --> DECIDE["Auto Review 只保存 boolean"]
    DECIDE --> QUEUED
    USER --> ANSWER["用户 answer"]
    ANSWER --> QUEUED
    QUEUED --> ANALYZE["ConcurrencyAnalysis"]
    ANALYZE --> PART["按生成顺序 parallel/serial Partition"]
    PART --> CLAIM["Instance Claim Coordinator"]
    CLAIM --> CAS["QUEUED -> RUNNING CAS"]
    CAS --> ADAPTER["Capability Adapter / Worker / MCP / LSP"]
    ADAPTER --> NORMALIZE["Result Normalizer"]
    NORMALIZE --> STORE["一个规范化 Result + Artifact"]
    STORE --> YIELD["所有 Call 终态后按 ordinal Yield"]
    YIELD --> NEXT["Tool continuation Step"]
```

### 12.1 Call 生命周期

Canonical Call lifecycle 是：

```text
WAITING(wait_reason=policy_review|user_input)
    -> QUEUED
    -> RUNNING
    -> TERMINAL(outcome=success|failed|cancelled|interrupted)
```

Legacy `calls.state` 映射为 `WAITING_REVIEW`、`WAITING_USER`、`QUEUED`、`EXECUTING`、`COMPLETED` 或 `YIELDED`。`YIELDED` 只适用于 LLM Call，不适用于 Direct Call。

`auto_approve` 先创建 `WAITING/policy_review` Call。Auto Review 不创建 ModelAttempt，不保存模型输入或输出。只有结构化 `approve` 才设置 `auto_review_passed=true` 并进入 `QUEUED`。其他结果设置为 false 并转为 `WAITING/user_input`。用户明确 `approve` 后才允许执行。

### 12.2 并发与资源 Claim

`ResourceClaim` 由 `key + access(read|write|exclusive)` 组成。相同文件、父子目录、`workspace:filesystem` 和全局资源按重叠规则冲突。文件路径必须位于 workspace root。未知 Analyzer、任意进程和未知 LSP method 都 fail-closed 为 serial/exclusive。

`partitionAnalyses()` 按 Tool block 生成顺序构造连续的 parallel 或 serial 分区。前一分区全部终态后，下一分区才可启动。DirectCallRuntime 还维护跨 Agent、Step 和 Direct Call 的 Active Lease，比较实例并发槽、Adapter 槽、Step 槽和 Claim 冲突。

### 12.3 Result、Artifact 和 Yield

Adapter Output 经过 `normalizeAdapterResult()`，每个 Call 只保存一个 Result。大正文进入 Artifact 文件，Store 保存路径、sha256、长度、媒体类型和关系。Artifact 写入使用临时路径和原子 rename。Store 提交失败时删除临时文件并解除协调器登记。

Result 可以乱序完成，但 `yieldStepIfReady()` 只有在 Step 内全部 Call 终态且每个 Call 有 Result 时，才按 `call_ordinal` 整批写入 Context，设置 `yielded_at`，关闭 Step TurnGroup，并启动后续 Tool continuation Step。普通 Call 失败只形成规范化 Result，不直接终结 Run。

## 13. Capability 功能和 Adapter 细节

### 13.1 核心 Capability

| Capability | 主要行为 | 默认安全边界 |
|---|---|---|
| `capability_search` | 在 Catalog 中按 id/name/kind/description/hints 搜索，并按 token budget 返回结果和 continuation | `read_only` |
| `programmatic_tool_run` | Provider-hosted PTC 的 Lens contract descriptor | 由 PTC Contract 控制 |
| `system_echo` | 返回文本和 structured input | `read_only` |
| `read_file` | 读取 workspace 内 UTF-8 文件 | 文件 read Claim |
| `write_file` | 创建或覆盖 workspace 文件 | 文件 write Claim |
| `edit_file` | 按编辑规则修改文件 | 文件 write Claim |
| `glob` | workspace 文件搜索 | filesystem read Claim |
| `grep` | workspace 文本匹配 | filesystem read Claim |
| `terminal_command_run` | 经 Worker 运行命令，限制时间和输出 | `external`，进程 fail-closed |
| `update_plan`、`update_todo` | 写入同一份 Agent Plan | Agent state exclusive |
| `ask_user` | 持久化 `user-question-v1`，等待用户答案 | `WAITING/user_input` |
| `slash_command_list`、`slash_command_run` | 列出和运行 Registry 中已注册的 `/xxx` Command | `slash_command_run` 默认 ask |
| `subagent_create` | 创建 Child Agent，支持 full/compact/none Fork | 配置的 Policy |
| `subagent_message` | 向指定 Subagent 复制正文并入队 | Agent state mutation |
| `subagent_broadcast` | 向同 Task 的目标 Agent 复制正文 | Agent state mutation |
| `subagent_wait` | 等待目标活动 Run 终态或 PendingMessage | read committed state |
| `compact` | 触发手动 Context Compaction | 默认 ask |
| Skill | 读取 workspace Skill instruction | filesystem read Claim |
| `lsp_request` | 通过配置的 LSP stdio Server 查询或有限写操作 | method allowlist 和 workspace Claim |

### 13.2 MCP

MCP 配置是 restart-only executable authority。MCP Adapter 先执行 `tools/list` 发现工具，再把每个工具转换为 Capability Definition。MCP `tools/call` 结果的 text、image、audio、resource 和 resource-link 分别进入文本、Artifact 或 structured Result。`input_required` 保存 `adapter_state_json` 和 MRTR continuation，Call 进入 `WAITING/user_input`，用户回答后重新入队同一个 Call。

Header 参数只能来自 MCP input schema 的受控 `x-mcp-header` 注解。Server 地址必须是绝对 HTTP/HTTPS URL，禁止 URL credentials。Reserved transport headers 不能由用户配置覆盖。证据：`apps/server/src/modules/mcp/client.ts:36-195`、`apps/server/src/modules/mcp/adapter.ts:43-285`、`apps/server/src/modules/config/runtime.ts:346-390`。

### 13.3 LSP

`LspClientPool` 按 Server、workspace 和 session 复用 stdio session。模型只能提供 `server_id`、session、method 和 params，不能提供 command、args 或 cwd。初始化、关闭、exit、`workspace/applyEdit`、opaque execute-command 和取消方法不暴露给模型。路径和 file URI 必须留在 workspace。关闭时发送有界 shutdown/exit，再执行 TERM/KILL。

### 13.4 Worker

Server 侧以 `process.execPath` 启动 `worker-runner`，使用 4-byte big-endian length prefix。协议 version 为 `1.0.0`，单帧上限 64 MiB，Artifact 最多 128 个。stdout、stderr 和总输出都有限制。Windows 使用 `taskkill /T /F` 重试，Unix 使用 process group TERM/KILL。进程树终止是尽力而为，必须在目标平台运行验证。

## 14. Subagent、Fork 和 Context 编辑

### 14.1 Subagent 创建

父 Agent 调用 `subagent_create` 或 HTTP `POST /api/v1/agents/:agent_id/subagents`。Store 创建新的 Agent、Session 和 Context。Child 与 Parent 使用同一个 Agent 实体模型和执行模型。`is_subagent` 来自 `parent_agent_id`，不允许请求体伪造。

### 14.2 三种 Fork

```mermaid
flowchart TD
    CREATE["subagent_create"] --> KIND{"fork_context"}
    KIND -->|full| FULL["复制完整可见 Context"]
    KIND -->|compact| COMPACT["先生成 Compaction，再复制 preserved segment"]
    KIND -->|none| NONE["创建空 Context，仅保留初始输入"]
    FULL --> CHILD["Child Session + 独立 Run"]
    COMPACT --> CHILD
    NONE --> CHILD
```

- `full` 使用父 Context 的固定来源和高水位。
- `compact` 使用 Compactor Model。相同父 Agent、Context revision、high water、输入 digest 和 Compactor 配置的并发请求共享同一个 compact-fork operation。
- `none` 不复制父 Context。Child 仍可以接收 `initial_prompt` 或 `initial_message`。

父子 Agent 用 `subagent_message` 和 `subagent_broadcast` 传递复制后的正文。父 Agent 通过 `subagent_wait` 等待 Child 终态或新消息。

### 14.3 Context 编辑和 Override

Context 支持追加、编辑、Visibility、TurnGroup 原子重排、Override、Result include、Projection reset、手动 Compaction 和普通 Fork。最近一次 Compaction 之前的范围在原 Session 中锁定。所有编辑使用 Context revision CAS，冲突返回 `REVISION_CONFLICT`、`CONTEXT_LOCKED`、`CONTEXT_ORDER_INVALID` 或 `CONTEXT_OVERRIDE_CONFLICT`。

## 15. Provider-hosted PTC

当目标 Model Profile 声明支持 hosted PTC 时，Model Compiler 增加 Lens `programmatic_tool_run` descriptor。OpenAI Adapter 在 wire 边界映射为 Provider-native `programmatic_tool_calling`，并把 `code` 归一化为 Lens `program`。Provider-hosted program 不获得 Store、Adapter、文件系统或凭据句柄。

每一个 nested capability call 都回到 Lens Tool bridge，重新执行当前 Attempt Manifest、Schema、Policy、Effect、Concurrency、Call、Partition、Adapter 和 Result。交互式 Policy 返回 `POLICY_REQUIRES_DIRECT_CALL`，不把 hosted program 挂起等待用户。Nested Result 只在 Store 和 hosted program 内部流转，不进入模型 Context。Yield 只查询 `parent_call_id IS NULL` 的 root Call。Provider 不支持时不暴露入口，也不回退到本地 JavaScript runtime。

静态 PTC 合同和 migration 已存在。真实 Provider caller metadata、single-request 行为、nested ordering、网络失败和 OpenAI Responses 行为仍属于 `待运行验证`。

## 16. HTTP Route 全量清单

### 16.1 统计口径

代码事实：`createServer()` 在 `apps/server/src/http/server.ts:376-1255` 有 78 个 Route 注册表达式。其中 75 个是字面量 `/api/v1` Route，1 个 `for decision in approve/reject/cancel` 模板展开为 3 个具体 Route，另有 2 个 Health Route。也就是完整 Server 的 80 个具体 Route 注册。`createHealthOnlyServer()` 在 `:1291-1303` 再注册相同的两个 Health Route，供初始化阻断阶段使用。

### 16.2 Health、Snapshot、SSE 和 Runtime

| Method | Route | 功能 |
|---|---|---|
| GET | `/health/live` | 存活探针和 `instance_epoch`。 |
| GET | `/health/ready` | readiness、revision、digest、Access contract 和 restart 状态。 |
| GET | `/api/v1/snapshot` | 未归档运行态 Snapshot。 |
| GET | `/api/v1/events` | 带身份 Header 的 SSE 订阅。 |
| GET | `/api/v1/runtime/diagnostics` | readiness、revision、digest、pending restart。 |
| GET | `/api/v1/runtime/logs` | 进程内有界 Structured Log 分页。 |
| GET | `/api/v1/runtime/agent-ops` | 进程内有界 AgentOps 分页。 |
| GET | `/api/v1/runtime/operations` | active/unconfirmed Attempt 和 Call、Scheduler、Recovery、Maintenance 摘要。 |
| GET | `/api/v1/runtime/storage` | SQLite entity counts、Artifact 文件计数、引用计数、pending 计数、字节和 retention。 |

### 16.3 Config 和 Capability Registry

| Method | Route | 功能 |
|---|---|---|
| GET | `/api/v1/config` | 返回脱敏后的当前配置文档。 |
| POST | `/api/v1/config/validate` | 校验 JSONC，返回 valid、normalized digest 和 issues。 |
| PUT | `/api/v1/config` | 带 `expected_file_digest` 的原子配置替换。 |
| GET | `/api/v1/config/options` | 返回模型、Profile、Role、Policy 和 Effect Scope 选择项。 |
| GET | `/api/v1/capabilities` | Catalog 分页、kind 过滤和 query 搜索。 |
| GET | `/api/v1/capabilities/:capability_id` | Capability Definition、Schema、Adapter Manifest 和合同。 |
| GET | `/api/v1/agents/:agent_id/capabilities` | Agent `assigned`、`loaded` 或完整 `catalog` 视图。 |
| GET | `/api/v1/agents/:agent_id/capabilities/:capability_id` | Definition 加 Assignment/Loaded 状态。 |
| POST | `/api/v1/agents/:agent_id/capabilities/refresh` | 按 Runtime Role 刷新 Assignment Snapshot。 |
| POST | `/api/v1/agents/:agent_id/capabilities/load` | 加载 capability IDs，要求 Agent revision。 |
| POST | `/api/v1/agents/:agent_id/capabilities/unload` | 卸载 capability IDs，要求 Agent revision。 |

### 16.4 Task、Agent 和 Message

| Method | Route | 功能 |
|---|---|---|
| GET | `/api/v1/tasks` | active/archived/all Task keyset 分页。 |
| POST | `/api/v1/tasks` | 创建 Task。 |
| GET | `/api/v1/tasks/:task_id` | Task 详情。 |
| GET | `/api/v1/tasks/:task_id/agents` | Root/Child Agent 列表，可按 parent 过滤。 |
| POST | `/api/v1/tasks/:task_id/agents` | 创建 Root Agent，校验 Model、Reasoning Effort、Policy Preset 和 Role Capability。 |
| POST | `/api/v1/tasks/:task_id/archive` | 归档终态 Task，可设 `purge_after`。 |
| POST | `/api/v1/tasks/:task_id/restore` | 按 revision 恢复 Task。 |
| DELETE | `/api/v1/tasks/:task_id` | 受控 purge，检查跨 Task Result/Artifact 引用后删除文件。 |
| GET | `/api/v1/agents/:agent_id` | Agent、Session、Assignment、Loaded 和当前运行摘要。 |
| POST | `/api/v1/agents/:agent_id/messages` | 幂等入队用户 Message，返回 `202` 并 kick Agent。 |
| POST | `/api/v1/agents/:agent_id/cancel` | 按 Run revision 取消 Run、Abort Attempt/Review/Call。 |
| POST | `/api/v1/agents/:agent_id/retry` | 对可重试失败 Run 创建显式新 Run。 |
| GET | `/api/v1/messages/:message_id` | Message 正文和来源。 |
| GET | `/api/v1/pending-messages/:pending_message_id` | PendingMessage 详情。 |

### 16.5 Run、Step、Attempt、Partition 和历史

| Method | Route | 功能 |
|---|---|---|
| GET | `/api/v1/agents/:agent_id/runs` | Run 分页，可按 canonical state/outcome 或 legacy status 过滤。 |
| GET | `/api/v1/runs/:run_id` | Run 详情。 |
| GET | `/api/v1/runs/:run_id/steps` | Step 分页。 |
| GET | `/api/v1/runs/:run_id/timeline` | 组合 Step 和可选 Call 分页，独立 cursor。 |
| GET | `/api/v1/agents/:agent_id/model-attempts` | Agent/Compaction Attempt 分页。 |
| GET | `/api/v1/steps/:step_id/model-attempts` | Step Attempt 分页。 |
| GET | `/api/v1/steps/:step_id/partitions` | Partition 分页。 |
| GET | `/api/v1/steps/:step_id/calls` | Step Call 分页。 |
| GET | `/api/v1/model-attempts/:attempt_id` | Attempt 详情，可选 diagnostics。 |
| GET | `/api/v1/steps/:step_id` | Step 详情。 |
| GET | `/api/v1/steps/:step_id/output` | Step 输出和 Yield 摘要。 |
| GET | `/api/v1/steps/:step_id/goal` | 当前 Goal Message 摘要和 source digest。 |

所有 Store page cursor 绑定 Route、filter digest、collection revision 和 last key。集合 revision 变化时返回 `PAGE_REVISION_CONFLICT`。Cursor 编解码和校验位于 `apps/server/src/http/server.ts:1428-1593`。

### 16.6 Context、Override、Projection 和 Fork

| Method | Route | 功能 |
|---|---|---|
| GET | `/api/v1/agents/:agent_id/context` | Context Item 前向/后向分页。 |
| GET | `/api/v1/context/:context_item_id` | Context Item 详情。 |
| PATCH | `/api/v1/context/:context_item_id` | 按 Context Item revision 编辑正文。 |
| GET | `/api/v1/agents/:agent_id/context/override-targets` | 查询可覆盖 TurnGroup、Item、Message part、Call 目标。 |
| GET | `/api/v1/agents/:agent_id/context-overrides` | Override 分页。 |
| POST | `/api/v1/context-overrides` | 创建 replace/append_note Override。 |
| GET | `/api/v1/context-overrides/:context_override_id` | Override 详情。 |
| PUT | `/api/v1/context-overrides/:context_override_id` | 更新 Override。 |
| DELETE | `/api/v1/context-overrides/:context_override_id` | 按 revision 删除 Override。 |
| POST | `/api/v1/agents/:agent_id/context/visibility` | 原子修改 TurnGroup 可见性。 |
| POST | `/api/v1/agents/:agent_id/context/reorder` | 原子重排 TurnGroup。 |
| POST | `/api/v1/agents/:agent_id/context/projection/reset` | 重置指定 Projection stage。 |
| POST | `/api/v1/agents/:agent_id/context/preview` | 预览 Profile、Projection、Budget 和 estimate。 |
| POST | `/api/v1/agents/:agent_id/context/compact` | 手动 Compaction，可指定 pivot TurnGroup。 |
| POST | `/api/v1/agents/:agent_id/context/fork` | 从指定 TurnGroup Fork 新 Agent。 |
| GET | `/api/v1/agents/:agent_id/context/turn-groups` | TurnGroup 分页。 |
| GET | `/api/v1/agents/:agent_id/context/projection/decisions` | Projection Decision 分页。 |

### 16.7 Call、Result、Artifact 和 Direct Call

| Method | Route | 功能 |
|---|---|---|
| GET | `/api/v1/calls` | 按 source/state/wait_reason/outcome/yielded 分页过滤。 |
| POST | `/api/v1/calls` | 创建幂等 Direct Call。 |
| GET | `/api/v1/calls/:call_id` | Call 详情和执行摘要。 |
| POST | `/api/v1/calls/:call_id/approve` | 批准 Policy Review 或用户等待 Call。 |
| POST | `/api/v1/calls/:call_id/reject` | 拒绝并取消等待 Call。 |
| POST | `/api/v1/calls/:call_id/cancel` | 取消 Call。 |
| POST | `/api/v1/calls/:call_id/answer` | 提交 `ask_user` 或 MCP elicitation 答案。 |
| GET | `/api/v1/results/:result_id` | Result 详情。 |
| POST | `/api/v1/results/:result_id/include` | 把 Result 引用加入指定 Agent Context。 |
| GET | `/api/v1/artifacts/:artifact_id` | Artifact 下载，支持单一 HTTP byte range、ETag 和媒体类型。 |
| POST | `/api/v1/context-items/batch` | 批量 Context Item 读取，最多 1000 ID。 |
| POST | `/api/v1/messages/batch` | 批量 Message 读取。 |
| POST | `/api/v1/results/batch` | 批量 Result 读取。 |
| POST | `/api/v1/calls/batch` | 批量 Call 读取。 |

### 16.8 Subagent

| Method | Route | 功能 |
|---|---|---|
| POST | `/api/v1/agents/:agent_id/subagents` | 幂等创建 Subagent，`fork_context` 为 `full|compact|none`。 |
| POST | `/api/v1/agents/:agent_id/subagent-messages` | 幂等向目标 Agent 复制正文。 |
| POST | `/api/v1/agents/:agent_id/subagent-broadcasts` | 幂等向同 Task 目标 Agent 广播复制正文。 |

### 16.9 共享 Wire Schema 和响应规则

`apps/server/src/http/server.ts:52-183` 定义所有 Route 共用的边界：

| Schema | 约束 |
|---|---|
| `Id` | 1-128 字节，字符为 `A-Za-z0-9._:-`。 |
| `Text` | 1-1,048,576 字节。用于 Message、正文和大多数文本输入。 |
| `ModelRef` | 3-512 字节，形如 `provider/model`。 |
| `Identifier` | 1-64 字符，`A-Za-z0-9._:-`。用于 reasoning effort 和短标识。 |
| `ShortText` | 1-256 字符，最多 1024 UTF-8 bytes。用于 Task/Agent 名称。 |
| `Rfc3339Utc` | UTC RFC3339 字符串。用于 `purge_after`。 |
| `Revision` | 0 到 `Number.MAX_SAFE_INTEGER` 的整数。所有编辑和 CAS 使用它。 |
| `PageQuery` | `limit` 和不透明 `cursor`。默认值和最大值来自 Snapshot config，最大不超过 500。 |
| `BatchIds` | 1-1000 个唯一 ID。 |
| `Idempotency-Key` | 1-128 个 `A-Za-z0-9._:-` 字符。Message、Direct Call 和 Subagent mutation 必须提供。 |

所有成功响应为 `{ data, correlation_id }`。错误响应为 `{ error: { code, message, retryable, details }, correlation_id }`。未知 Route 返回 `ROUTE_NOT_FOUND`。Fastify Schema、保留字段检查、`Idempotency-Key` 检查和错误映射全部在 `server.ts` 内完成。

HTTP 分页不是 offset 分页。Cursor 内含 Route、filter digest、collection revision、last key 和 checksum。Cursor 用在不同 Route、不同过滤器或旧 collection revision 时分别返回 `PAGE_CURSOR_INVALID` 或 `PAGE_REVISION_CONFLICT`。

## 17. 状态机和硬约束

### 17.1 Run、Step、ModelAttempt

| 对象 | Canonical 状态 | 关键转换 |
|---|---|---|
| Run | `READY`、`RUNNING`、`WAITING`、`TERMINAL`，Outcome 为 `success|failed|cancelled|interrupted|null` | PendingMessage 使 Run READY。BeginStep 进入 RUNNING。等待用户或 Call 时 WAITING。Yield、失败、取消、Recovery 后 TERMINAL。 |
| Step | `RUNNING`、`WAITING`、`TERMINAL` | Model stream 期间 RUNNING。等待 Call 或用户期间 WAITING。Stream 关闭且 Call 终态后 TERMINAL。 |
| ModelAttempt | `PREPARED`、`RUNNING`、`TERMINAL` | Prepare 创建 PREPARED。CAS 开始 Provider 后 RUNNING。完成、失败、取消或中断后 TERMINAL。 |
| Call | `WAITING`、`QUEUED`、`RUNNING`、`TERMINAL` | Policy/用户输入等待、分区排队、Lease admission、Adapter 完成。 |

### 17.2 必须成立的不变量

1. `SQLite` 已提交状态是唯一业务事实。
2. `parent_agent_id` 生成 `is_subagent`，Child 列表通过查询生成。
3. 跨 Agent Message 必须复制正文。Result 和 Artifact 可以引用。
4. Full Context 事实不可由 Work Context 本地投影反向改写。
5. ContextOverride 在 Tool Result Budget、`snip`、`microcompact`、Context Collapse 前应用。
6. 每次 Provider 请求创建独立 ModelAttempt。
7. 完整 Tool block 才创建 Call。不完整 ordinal 只写账本。
8. `AttemptSchemaManifest ⊆ LoadedCapabilities ⊆ AssignedCapabilities` 必须相对于同一快照成立。
9. Call 必须先持久化，再派发。Partition 按生成顺序执行。Result 按 `call_ordinal` Yield。
10. Claim admission 和 `QUEUED -> RUNNING` CAS 在同一进程临界区内完成。
11. 每个 Call 最多一个规范化 Result。
12. Auto Review 只保存 boolean，不创建 ModelAttempt。
13. Automatic Compaction 失败不自动重试当前 Run。
14. Recovery 和 shutdown 不自动重试未知副作用。
15. Task 只有在运行对象全部终态后才可归档。Purge 前检查跨 Task Result/Artifact 引用。
16. Runtime Snapshot 只包含未归档运行对象。终态历史使用 keyset pagination。
17. SSE 必须先订阅和缓冲，再在 `subscription.ready` 后读取 Snapshot，并以 `state_revision` 检测漏失。

## 18. 关键端到端流程

### 18.1 用户消息主路径

```mermaid
flowchart LR
    C["Client"] --> A["Identity + Pair"]
    A --> H["Message Route"]
    H --> S1["Store Message/Pending/Run"]
    S1 --> R["AgentRuntime.kick"]
    R --> B["BeginStep + Context Build"]
    B --> P["Prompt/Profile/Cache Plan"]
    P --> MA["ModelAttempt"]
    MA --> G["AI SDK stream"]
    G --> T["text/thinking/tool events"]
    T --> Y["Call or assistant message"]
    Y --> S2["SQLite + RuntimeEvent"]
    S2 --> C
```

### 18.2 Tool Call 主路径

```mermaid
flowchart LR
    T["tool block"] --> C["persist Call"]
    C --> P["Policy"]
    P --> Q["wait or queue"]
    Q --> S["ordered partition"]
    S --> L["claim + CAS"]
    L --> X["Adapter/Worker/MCP/LSP"]
    X --> R["normalize Result"]
    R --> A["persist Artifact"]
    A --> W["yield by ordinal"]
    W --> N["next Step"]
```

### 18.3 Recovery 主路径

```mermaid
flowchart TD
    START["Server startup"] --> DB["open SQLite"]
    DB --> SCAN["scan PREPARED/RUNNING Attempt and active Call"]
    SCAN --> ATTEMPT["terminate Attempt as interrupted"]
    SCAN --> CALL["terminate Call and write Result/side-effect ledger"]
    CALL --> STEP["terminate active Step"]
    ATTEMPT --> STEP
    STEP --> RUN["terminate active Run"]
    RUN --> PENDING["recreate pending Run when allowed"]
    PENDING --> READY["kick scheduler"]
```

Recovery 不恢复原进程内 Frozen Request，不重新执行 Call，不自动创建 Provider retry。存在执行中副作用时保存 `outcome_unknown=true`，让用户显式决定后续动作。

## 19. 文档完成度

### 19.1 已完成的文档层次

| 文档 | 作用 | 当前评价 |
|---|---|---|
| `README.md` | 稳定入口、运行命令、范围、主路径、Access 和实现基线 | 与当前核心边界基本一致 |
| `docs/architecture/harness-level1-architecture.md` | 端到端主路径总览 | 覆盖 Access、Agent、Context、Tool、Scheduler、Result、Recovery、PTC |
| `docs/architecture/harness-level2-architecture.md` | 最高优先级行为和 I1-I12/A1-A12 不变量 | 规则完整，作为验收基线 |
| `docs/architecture/harness-level3-architecture.md` | TypeScript、Port、模块、事务和分册索引 | 提供实现层总览 |
| `01` | 技术栈、模块边界、Adapter Manifest、启动关闭 | 完整 |
| `02/02A` | Access、HTTP、分页、Snapshot、SSE 和全 Route Schema | 完整 |
| `03` | DDL、索引、Context、Artifact、Migration、Canonical lifecycle | 完整 |
| `04` | Task、Agent、Context、Fork、Compaction、Model Runtime | 完整 |
| `05` | Capability、Policy、Claim、分区、Worker、Result | 完整 |
| `06` | Store Command、事务、Cancel、Shutdown、Recovery | 完整 |
| `07` | 错误、Snapshot、RuntimeEvent、日志和观测 | 完整 |
| `08` | 测试层次、性能、兼容和发布条件 | 条件完整，但当前没有对应测试套件 |
| `CONTEXT.md` | 当前术语、状态、对象关系 | 完整 |
| `docs/DOCUMENT-LIFECYCLE.md` | 规范优先级、日期快照、迁移规则 | 完整 |

### 19.2 文档风险和维护项

- 日期快照中的行号、Route 数和状态只适用于 `c6eb329`。代码变化后必须重新生成快照。
- Level 3 根文档的代码组织示例包含历史目录名。发布前应与当前 `apps/server/src/modules` 实际树重新核对。
- 发布文档要求的测试类型和真实平台结果目前是合同，不是当前工作树的执行证据。
- 仓库没有部署、安装包、服务自启动、升级、回滚、备份恢复或签名流程文档。该缺口属于运维发布边界，不影响代码主路径静态解析，但会影响正式生产交付。

## 20. 发布就绪评估

### 20.1 已满足或可由静态门禁确认

- TypeScript 严格配置和 ESM 入口存在。
- Node.js `launch()` 和 Bun 入口共享业务装配。
- SQLite WAL、外键和 1-8 migration 顺序已实现。
- Access、HTTP Schema、错误 Envelope、分页 Cursor、Snapshot、SSE 握手代码已存在。
- Agent、Context、ModelAttempt、Call、Result、Artifact、Subagent、Compaction、Archive、Purge、Shutdown、Recovery 主路径已实现。
- Adapter Manifest、Capability Registry、MCP/LSP/Worker 协议版本校验已实现。
- `secret-scan`、`typecheck`、`lint`、`build` 有 package script 和 CI step。

### 20.2 正式发布前必须补齐的主路径证据

1. 空库迁移和 version 7 到 version 8 升级的保留数据验证。
2. Native/browser Access、pair 热加载、撤销 SSE、loopback/LAN HTTP/HTTPS 验证。
3. 所有 80 个具体 HTTP Route 的 Contract 验证、分页 revision 冲突和 Snapshot 上限验证。
4. SSE `subscription.ready`、缓冲、sequence gap、`snapshot_required` 和重连验证。
5. Agent 树、Message 复制、Context Override、重排、Projection、Fork、Compaction 和 explicit retry 验证。
6. ModelAttempt Manifest、Tool ordinal、incomplete ordinal、Provider retry/fallback、Reactive Compaction 和 Auto Review 验证。
7. Policy、Claim、parallel/serial partition、全局/Adapter/Step 并发槽和 Result ordinal Yield 验证。
8. Worker timeout/cancel/process-tree、输出限制、Artifact 原子写入和迟到输出验证。
9. MCP `tools/list` 分页/cache、MRTR `input_required`、Header binding、结果和 Artifact 验证。
10. LSP stdio initialize、取消、method allowlist、路径越界和关闭验证。
11. shutdown 和 Recovery 故障注入，确认 `outcome_unknown` 和副作用账本行为。
12. Windows 11 x64、Linux x64、macOS `darwin-x64`、macOS `darwin-arm64` Node 验证。若声明 Bun，还要运行同一合同测试。

### 20.3 最终判断

**候选版本判断：可以。** 静态架构、模块边界、持久化模型、HTTP 表面和主要流程已经形成一个完整的 v1 核心实现。

**正式生产版本判断：暂不建议无条件发布。** 阻塞原因是发布条件的主路径测试和运行环境证据尚未形成，不是用户所说的非主要功能 Bug。若发布范围限定为单机内部试用，并在发布说明中明确“Provider、外部协议、跨平台和 Recovery 仍待运行验证”，可以作为受控候选版本交付。

## 21. 待运行验证清单

| 编号 | 项目 | 静态证据 | 需要的运行证据 |
|---|---|---|---|
| V-01 | Node 启动和 readiness | `launch.ts`、health Route | 真实端口、配置、pair、数据库启动 |
| V-02 | SQLite 空库和升级 | 8 个 migration | version 7 fixture、事务中断、数据保留 |
| V-03 | Access/TLS | Header、PairStore、TLS loader | loopback/LAN HTTP/HTTPS 和撤销 |
| V-04 | Provider | AI SDK Gateway | 真实凭据下文本、thinking、Tool block、usage、retry |
| V-05 | Context | Builder、Projection、Universal TEL | 超阈值、Compaction、Unicode 和媒体边界 |
| V-06 | Scheduler | Claim、Partition、Lease | 并行读、写冲突、跨 Agent Claim、槽耗尽 |
| V-07 | Worker | Worker protocol 和 termination | Windows/Linux 子进程、超时、取消、进程树 |
| V-08 | MCP | Client/Adapter | tools/list、分页、input_required、Artifact 和失败隔离 |
| V-09 | LSP | LspClientPool | stdio Server、取消、路径和关闭 |
| V-10 | SSE | EventBus 和 `streamEvents` | handshake race、buffer overflow、gap、重连 |
| V-11 | Recovery/Shutdown | Store methods | 故障注入、unknown side effect、未确认对象保留 |
| V-12 | 平台 | CI matrix 声明 | Windows 11、Linux x64、两种 macOS、Bun |
| V-13 | 发布运维 | 无部署实现证据 | 安装、升级、回滚、备份、启动、日志和签名 |

## 22. 本快照使用的验证命令

以下命令来自当前 `package.json`，不包含不存在的测试命令：

```text
pnpm run typecheck
pnpm run lint
pnpm run build
pnpm run secret-scan
git diff --check
```

命令结果和本报告文件状态应在交付前重新记录。命令通过只能证明静态类型、Lint、编译和 Secret 扫描通过，不能替代 V-01 至 V-13 的运行证据。

## 23. 本次静态验证结果

| 命令 | 结果 | 证明范围 |
|---|---|---|
| `pnpm run typecheck` | 通过，exit code 0 | TypeScript 类型检查通过。 |
| `pnpm run lint` | 通过，exit code 0 | ESLint 规则通过。 |
| `pnpm run build` | 通过，exit code 0 | `tsc -p tsconfig.build.json` 编译通过。 |
| `pnpm run secret-scan` | 通过，exit code 0 | 未发现高置信度凭据模式或应被跟踪的生成文件。 |
| `git diff --check` | 通过 | 当前差异没有空白错误。 |
| 报告路径扫描 | 通过 | 报告引用的源码路径存在。 |
| 报告行号扫描 | 通过 | 报告中的源码行号没有超过当前文件长度。 |
| Markdown 围栏扫描 | 通过 | 报告代码围栏数量成对。 |

上述结果只覆盖当前 Windows 工作树的静态门禁。它们不证明真实 Provider、外部 MCP/LSP、Worker 进程树、TLS、SSE 竞态、SQLite 崩溃恢复、Linux/macOS、Bun 或生产部署行为。

## 24. 附录：Store 公共 API 覆盖

`LensStore` 是最大的 Kernel 状态边界。下面按职责列出当前 `store.ts` 的公共方法，帮助维护者从流程反查实现入口。

### 24.1 读取、批量读取和运行态

```text
contextItemDetail
contextItemsBatch
messagesBatch
resultsBatch
callsBatch
runDetail
stepDetail
stepOutput
runTimeline
frontendReplay
runtimeOperationSummary
storageEntityCounts
artifactStorageSummary
storageStats
snapshot
stateRevision
```

### 24.2 Task、Agent、Message 和 Subagent

```text
createTask
createAgent
enqueueMessage
forkContext
createSubagent
sendSubagentMessage
broadcastSubagentMessage
updateAgentPlan
waitForSubagent
archiveTask
restoreTask
duePurgeTasks
purgeTask
retryRun
cancelRun
withFrontendIngressLock
```

这些方法负责父子 Agent 外键、Message 正文复制、前端 replay、Task 归档条件、Purge 引用检查和 Run retry 的显式新 Run 语义。

### 24.3 Agent Step、Attempt 和流

```text
beginStep
readyRunForAgent
readyAgentIds
loadedCapabilityDefinitions
assignedCapabilityCatalog
failStepPreparation
contextBuildSource
prepareAgentAttempt
failAgentAttemptForRetry
startModelAttempt
markAttemptContentStarted
createStreamCall
recordIncompleteToolOrdinal
closeModelStream
completeAutoReviewPolicy
failModelStream
yieldStepIfReady
modelAttemptsForAgent
latestCompletedAgentPrefixManifest
modelAttemptDetail
currentGoalView
```

这些方法把 PendingMessage 消费、Attempt preparation、Tool ordinal、Call creation、流结束、Auto Review、流失败、整批 Yield 和下一 Step 连接起来。

### 24.4 Call、Result、Artifact 和 Direct Call

```text
createDirectCall
directCallReplay
startCall
pauseCallForUser
completeCall
decideCall
answerCall
callDetail
callExecutionDetail
callsPage
resultDocument
artifactDocument
artifactFile
includeResult
runCallsPage
```

`completeCall()` 同时提交规范化 Result、Artifact 关系、Outcome、Error、截断和 `outcome_unknown`。`decideCall()` 处理 approve/reject/cancel。`answerCall()` 处理用户输入或 MCP continuation。

### 24.5 Context、Projection 和 Compaction

```text
editContext
contextOverrideTargets
contextOverrides
contextOverride
createContextOverride
updateContextOverride
deleteContextOverride
contextPreview
manualCompactionSource
compactForkSource
automaticCompactionSource
reactiveCompactionSource
prepareManualCompactionAttempt
prepareOperationRetryAttempt
completeCompactionAttempt
failCompactionAttempt
failOperationModelAttempt
failAutomaticCompaction
commitManualCompaction
setContextVisibility
reorderContext
resetProjection
cacheProjectionDecisions
projectionDecisionsForAgent
projectionDecisionsPage
turnGroups
contextPage
```

这些方法保证 Full Context revision、high water、Preserved Segment、Projection Decision、Compaction Attempt 和旧 Work Context 失效在 Store 事务内保持一致。

### 24.6 Capability、历史分页、Recovery 和关闭

```text
agentCapabilityDetail
refreshCapabilities
setLoadedCapabilities
loadCapabilitiesFromSearch
taskPage
taskDetail
taskAgents
agentDetail
messageDocument
pendingMessage
runsPage
stepsPage
stepAttempts
stepPartitions
stepCalls
taskAgentCursorKey
modelAttemptCursorKey
callCursorKey
recoverRuntime
finalizeShutdown
persistPartialModelOutput
close
```

### 24.7 错误码分组

`packages/contracts/src/errors.ts:1-93` 的 89 个错误码按边界分为：

| 分组 | 错误码 |
|---|---|
| Access 和请求 | `CLIENT_ID_REQUIRED`、`CLIENT_ID_INVALID`、`CLIENT_UNVERIFIED`、`PAIR_FILE_INVALID`、`PAIR_FILE_CAPACITY`、`REQUEST_TOO_LARGE`、`ROUTE_NOT_FOUND`、`METHOD_NOT_ALLOWED`、`RESERVED_FIELD_FORBIDDEN`、`SCHEMA_INVALID` |
| Config 和 Adapter | `CONFIG_INVALID`、`CONFIG_CONFLICT`、`ADAPTER_INCOMPATIBLE`、`CAPABILITY_DEFINITION_INVALID`、`CAPABILITY_CONFLICT`、`CAPABILITY_UNAVAILABLE` |
| Capability Assignment | `CAPABILITY_NOT_ASSIGNED`、`CAPABILITY_NOT_LOADED`、`SLASH_COMMAND_NOT_FOUND` |
| Task、Agent、Run | `TASK_NOT_FOUND`、`AGENT_NOT_FOUND`、`RUN_NOT_FOUND`、`STEP_NOT_FOUND`、`MODEL_ATTEMPT_NOT_FOUND`、`MESSAGE_NOT_FOUND`、`PENDING_MESSAGE_NOT_FOUND`、`CONTEXT_ITEM_NOT_FOUND`、`AGENT_PARENT_INVALID`、`AGENT_BUSY`、`RUN_TERMINAL`、`RUN_NOT_RETRYABLE`、`REVISION_CONFLICT`、`TASK_ARCHIVED`、`TASK_NOT_ARCHIVABLE`、`PURGE_REFERENCE_CONFLICT` |
| 分页和启动 | `PAGE_CURSOR_INVALID`、`PAGE_REVISION_CONFLICT`、`SNAPSHOT_TOO_LARGE`、`STARTUP_PENDING` |
| Context | `CONTEXT_LOCKED`、`CONTEXT_ORDER_INVALID`、`CONTEXT_GROUP_INVALID`、`CONTEXT_BUILD_FAILED`、`CONTEXT_OVERRIDE_CONFLICT`、`CONTEXT_OVERRIDE_OVERLAP`、`CONTEXT_OVERRIDE_NOT_FOUND`、`FORK_SOURCE_CHANGED` |
| Subagent 和 Message | `SUBAGENT_TARGET_INVALID`、`SUBAGENT_INPUT_REQUIRED`、`MESSAGE_REQUEST_KEY_REQUIRED`、`MESSAGE_REQUEST_KEY_CONFLICT`、`IDEMPOTENCY_KEY_INVALID` |
| Call 和 Policy | `CALL_NOT_FOUND`、`CALL_STATE_CONFLICT`、`CALL_ARGUMENTS_INVALID`、`CALL_WAITING_USER`、`USER_INPUT_INVALID`、`POLICY_PRESET_MISSING`、`POLICY_REQUIRES_DIRECT_CALL`、`DIRECT_REQUEST_KEY_REQUIRED`、`DIRECT_REQUEST_KEY_CONFLICT`、`PARTITION_CONFLICT` |
| Model 和 Compaction | `MODEL_STREAM_FAILED`、`MODEL_ATTEMPT_CONFLICT`、`MODEL_CONTEXT_LIMIT`、`MODEL_MEDIA_TOO_LARGE`、`MODEL_TOOL_BLOCK_INVALID`、`COMPACTION_FAILED` |
| Worker | `CALL_TIMEOUT`、`WORKER_START_FAILED`、`WORKER_EXIT_NONZERO`、`WORKER_TIMEOUT`、`WORKER_CANCELLED` |
| LSP、MCP、Result、Artifact | `LSP_SERVER_UNAVAILABLE`、`LSP_PROTOCOL_ERROR`、`RESULT_NORMALIZATION_FAILED`、`RESULT_TOO_LARGE`、`MCP_SERVER_UNAVAILABLE`、`MCP_PROTOCOL_ERROR`、`MCP_TOOL_EXECUTION_FAILED`、`ARTIFACT_NOT_FOUND`、`RESULT_NOT_FOUND`、`RANGE_NOT_SATISFIABLE` |
| Recovery 和 Store | `OUTCOME_UNKNOWN`、`STORE_BUSY`、`STORE_UNAVAILABLE`、`STORE_CONSTRAINT_FAILED`、`MIGRATION_FAILED`、`RECOVERY_INCOMPLETE`、`INTERNAL_ERROR` |

`LensError` 同时携带安全消息、HTTP status、retryable、details 和可选 cause。HTTP 层只返回 safeMessage 和受控 details，不返回原始异常或 Secret。
