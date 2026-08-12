# lens-core 静态架构分析报告

- 报告日期：2026-08-11
- 仓库：`FILTERED`
- 分支：`u/xiaoqing`
- 基线 HEAD：`bea00a57cd0dd31d0fef6ba3327d9ad5bf6cde50`
- 分析对象：最终工作树，不限于 HEAD
- 证据口径：生产代码、测试代码、工程清单、运行配置、migration 和 CI 配置

## 1. 执行摘要

`lens-core` 是一个本地 Agent Harness 后端。单个进程装配 HTTP/SSE、客户端白名单、配置、SQLite Store、Agent Runtime、Capability Registry、Policy、模型网关、Call 调度和维护任务。普通命令由独立 Worker Runner 子进程执行。`launch()` 是共同装配入口，Node 和 Bun 入口只传入不同的运行时标识。证据：`apps/lens/src/launch.ts:47`、`apps/lens/src/launch.ts:66`、`apps/lens/src/entry/node.ts:3`、`apps/lens/src/entry/bun.ts:3`、`apps/server/src/modules/execution/worker.ts:75`。

系统的业务事实保存在 SQLite。`LensStore` 串行化业务写入，在事务提交时递增 `state_revision`，然后发布 `entity.changed`。RuntimeEvent、内存日志、AgentOps、Projection Decision 和 Cache Plan 不负责恢复业务状态。证据：`apps/server/src/modules/store/store.ts:132`、`apps/server/src/modules/store/store.ts:5767`、`apps/server/src/modules/store/store.ts:5783`、`apps/server/src/modules/store/store.ts:5790`、`apps/server/src/modules/events/event-bus.ts:141`。

核心 Agent 路径是：消息入队，创建或复用 Run，开始 Step，构造固定 Context 来源，编译 Agent IR 和 Provider Request，持久化 ModelAttempt，再调用 Provider。完整 Tool block 先持久化为 Call，再进入 Policy、分区、资源 Claim、Adapter 执行、Result 规范化和按 `call_ordinal` Yield。证据：`apps/server/src/modules/store/store.ts:251`、`apps/server/src/modules/agent/runtime.ts:1084`、`apps/server/src/modules/agent/runtime.ts:1121`、`apps/server/src/modules/agent/runtime.ts:1147`、`apps/server/src/modules/agent/runtime.ts:1485`、`apps/server/src/modules/execution/direct-call-runtime.ts:155`、`apps/server/src/modules/store/store.ts:1664`。

最终静态核对结果如下：

| 项目 | 结果 |
|---|---:|
| 生产 TypeScript | 44 个文件 |
| 测试 TypeScript | 29 个文件 |
| HTTP Route | 56 条，其中 `/api/v1` 54 条、Health 2 条 |
| 错误码 | 82 个，代码与错误合同集合一致 |
| SQLite 对象 | 26 张表、17 个索引 |
| `LogFields` | 72 个字段，代码与合同一致 |
| 生产相对依赖 | 153 条唯一文件边，未发现循环 |
| 最终测试 | 29 个文件、155 项测试通过 |
| 其他门禁 | typecheck、lint、build、`git diff --check` 通过 |

测试通过只能证明当前测试表达的预期。Provider、TLS、LAN、Bun、真实 Windows 11/Linux 发布环境和完整进程关闭仍有待运行验证项。

## 2. 扫描范围与排除项

### 2.1 纳入范围

- `apps/lens/src/`：进程入口和装配。
- `apps/server/src/http/`：HTTP、SSE、Schema、Access gate 和错误映射。
- `apps/server/src/modules/`：全部生产模块。
- `apps/server/src/shared/`：摘要编码和互斥原语。
- `apps/worker-runner/src/`：Worker wire 协议的子进程端。
- `packages/contracts/src/`：共享合同、错误、事件、Port 和 Adapter Manifest。
- `test/`：29 个测试文件。测试只证明其直接表达的预期。
- `migrations/001-core.sql`、`config/*.json*`、`package.json`、`pnpm-lock.yaml`、`tsconfig*.json`、`.github/workflows/ci.yml`。

### 2.2 排除范围

以下内容没有作为架构事实或流程证据：

- `README*`、既有 `docs/`、`waste/`、设计稿和历史报告。
- `AGENTS.md` 和 `CONTEXT.md`。它们只约束本次工作和术语。
- 源码注释、块注释、文档注释和 docstring。
- `node_modules/`、`dist/`、`.git/`、缓存和生成目录。
- 文件名、目录名和模块名所表达的设计意图。

### 2.3 事实分级

- **静态事实**：可执行代码、Schema、SQL、配置或工程清单直接支持。
- **测试预期**：测试直接表达，但不能证明生产环境已执行。
- **源码证据不足**：扫描范围内没有足够声明。
- **待运行验证**：只能通过真实运行环境确认。

## 3. 技术栈与项目元信息

| 领域 | 静态事实 | 证据 |
|---|---|---|
| 语言与模块 | TypeScript、ESM、NodeNext | `package.json:6`、`tsconfig.json:5` |
| 运行时 | Node `>=24.0.0`；另有 Bun 入口 | `package.json:8`、`apps/lens/src/entry/bun.ts:3` |
| 包管理 | pnpm 11.16.0 | `package.json:5` |
| HTTP | Fastify 5.11.2，TypeBox/Ajv Schema | `package.json:27`、`apps/server/src/http/server.ts:155` |
| 数据库 | `better-sqlite3` 13.0.3，WAL、外键和 5 秒 busy timeout | `package.json:26`、`apps/server/src/modules/store/database.ts:13`、`apps/server/src/modules/store/database.ts:14`、`apps/server/src/modules/store/database.ts:16` |
| 模型 | AI SDK，OpenAI、Anthropic 和 OpenAI-compatible Adapter | `package.json:20`、`package.json:21`、`package.json:22`、`apps/server/src/modules/model/model-gateway.ts:69` |
| 测试 | Vitest 4.1.10 | `package.json:14`、`package.json:40` |
| 编译约束 | `strict`、`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes` | `tsconfig.json:7`、`tsconfig.json:8`、`tsconfig.json:9` |
| 构建 | `tsc -p tsconfig.build.json` | `package.json:11` |
| 开发与启动 | `tsx .../node.ts`；构建后执行 `dist/.../node.js` | `package.json:12`、`package.json:13` |
| CI | Node 24 在 Ubuntu/Windows 执行四项门禁；Bun 1.2.21 执行共享测试 | `.github/workflows/ci.yml:27`、`.github/workflows/ci.yml:29`、`.github/workflows/ci.yml:50`、`.github/workflows/ci.yml:63`、`.github/workflows/ci.yml:97` |

默认配置监听 `127.0.0.1:4317`，TLS 关闭，SQLite 位于 `data/lens.db`，Artifact 位于 `artifacts`。配置声明一个 `openai/gpt-5` Model Reference、四个 Runtime Role、不可用 tokenizer、实例/Step/Adapter 并发限制和 SSE 缓冲限制。证据：`config/lens.jsonc:2`、`config/lens.jsonc:3`、`config/lens.jsonc:4`、`config/lens.jsonc:5`、`config/lens.jsonc:11`、`config/lens.jsonc:15`、`config/lens.jsonc:49`、`config/lens.jsonc:53`、`config/lens.jsonc:59`。

仓库没有容器、服务管理器、安装包或基础设施编排声明。部署拓扑属于源码证据不足。CI 只证明声明了构建和测试矩阵，不证明发布产物已经部署。

## 4. 总体架构

### 4.1 系统上下文图

```mermaid
flowchart LR
    C["原生或浏览器客户端"] -->|"HTTP 或 SSE 请求"| H["Fastify Access Server"]
    H -->|"客户端标识"| P["pair.json 白名单"]
    H -->|"业务命令和查询"| K["Lens Kernel Runtime"]
    K -->|"事务和查询"| S["SQLite Store"]
    K -->|"模型请求"| M["AI SDK Provider Adapter"]
    K -->|"Capability 执行"| E["Execution Runtime"]
    E -->|"命令帧"| W["Worker Runner 子进程"]
    E -->|"正文和 Artifact"| F["Workspace 与 Artifact 文件"]
    K -->|"临时通知"| V["SSE Event Bus"]
    K -->|"进程内诊断"| O["Structured Log 与 AgentOps"]
```

入口是 `createServer()` 和 `launch()`。Access 在业务 Route 前调用 `identifyClient()` 和 `PairStore.authorize()`。Store、模型、执行、SSE 和观测节点分别由 `LensStore`、`resolveLanguageModel()`、`DirectCallRuntime`、`EventBus`、`StructuredLogRecorder`/`AgentOpsRecorder` 实现。证据：`apps/server/src/http/server.ts:155`、`apps/server/src/http/server.ts:183`、`apps/server/src/http/server.ts:184`、`apps/server/src/modules/store/store.ts:131`、`apps/server/src/modules/model/model-gateway.ts:69`、`apps/server/src/modules/execution/direct-call-runtime.ts:44`、`apps/server/src/modules/events/event-bus.ts:35`、`apps/server/src/modules/observability/structured-log.ts:86`、`apps/server/src/modules/observability/agent-ops.ts:11`。

### 4.2 运行形态

生产代码是模块化单体。`launch()` 在一个进程内构造 Config、Pair、EventBus、Store、Registry、Agent Runtime、Direct Call Runtime 和 Maintenance Controller。普通命令使用 Worker Runner 和其子进程。证据：`apps/lens/src/launch.ts:47`、`apps/lens/src/launch.ts:173`、`apps/lens/src/launch.ts:232`、`apps/worker-runner/src/main.ts:49`。

系统没有前端代码、通用 CLI 命令树或消息队列 Consumer。Node/Bun 入口只启动 Server 并处理 `SIGINT`/`SIGTERM`。证据：`apps/lens/src/entry/node.ts:3`、`apps/lens/src/entry/node.ts:13`、`apps/lens/src/entry/bun.ts:3`、`apps/lens/src/entry/bun.ts:13`。

## 5. 模块清单与职责表

| 模块 | 主要职责 | 入口或核心类型 | 直接依赖方向 |
|---|---|---|---|
| `apps/lens` | Node/Bun 入口、TLS、health-only 启动、核心装配、关闭 | `launch()` | Server 和全部核心模块 |
| `http` | Route、TypeBox Schema、Access gate、SSE、分页 cursor、错误映射 | `createServer()` | Access、Config、Store、Runtime、Events |
| `access` | 客户端标识规范化、pair 文件校验和白名单 | `identifyClient()`、`PairStore` | 文件系统、contracts |
| `adapters` | 核心/Capability/Provider Manifest 与兼容校验 | `assertAdapterManifestSet()` | contracts、Config、Registry |
| `agent` | Agent 调度、采样、retry/fallback、Compaction、Auto Review、Agent IR、Executive 派生 | `AgentRuntime`、`compileAgentIr()`、`deriveExecutiveSnapshot()` | Context、Model、Policy、Execution、Store |
| `capability` | 核心 Capability、Catalog、Assignment 输入、Effect 分析 | `CapabilityRegistry`、`registerCoreCapabilities()` | contracts、Execution、Store |
| `config` | JSONC Schema、语义校验、热加载和 restart-only 差异 | `ConfigRuntime` | 文件系统、TypeBox |
| `context` | Context Source、Override、四层 Projection 和 Budget | `buildContextSource()`、`projectContext()` | Config、纯计算、TokenizerPort |
| `events` | 订阅、sequence、heartbeat、缓冲和溢出关闭 | `EventBus` | contracts、内存 |
| `execution` | Claim 准入、Adapter 执行、Worker 协议、Result 和 Artifact | `DirectCallRuntime`、`runWorker()`、`normalizeAdapterResult()` | Registry、Store、文件系统、子进程 |
| `maintenance` | 到期 Task 和未引用 Artifact 清理 | `MaintenanceController` | Store、ArtifactCoordinator、Events |
| `model` | Provider 解析、Profile、Agent 编译、Frozen Request 和 Cache Plan | `resolveLanguageModel()`、`compileAgentModelRequest()` | AI SDK、Config |
| `observability` | 有界结构化日志和 AgentOps 派生诊断 | `StructuredLogRecorder`、`AgentOpsRecorder` | 内存、摘要编码 |
| `policy` | Policy 值到初始 Call state | `decidePolicy()` | contracts |
| `scheduler` | Resource Claim 冲突和有序分区 | `partitionAnalyses()` | contracts |
| `store` | 唯一 SQLite 访问、事务、状态机、分页、Recovery | `LensStore`、`openDatabase()` | SQLite、Events、ArtifactCoordinator |
| `shared` | canonical JSON/digest 和 Mutex | `codec.ts`、`mutex.ts` | Node 标准库 |
| `worker-runner` | 解码单帧请求、运行普通命令、限制输出、编码响应 | `main.ts` 顶层入口 | Node 子进程 API |
| `packages/contracts` | 共享 domain、错误、事件、Port、Capability 和 Adapter Manifest | `index.ts` 导出面 | 不依赖业务模块 |

关键入口证据：`apps/server/src/modules/adapters/manifests.ts:71`、`apps/server/src/modules/agent/runtime.ts:177`、`apps/server/src/modules/capability/registry.ts:24`、`apps/server/src/modules/config/runtime.ts:34`、`apps/server/src/modules/context/builder.ts:170`、`apps/server/src/modules/execution/result-normalizer.ts:15`、`apps/server/src/modules/model/compiler.ts:25`、`apps/server/src/modules/maintenance/controller.ts:39`、`packages/contracts/src/ports.ts:27`。

## 6. 依赖关系与架构边界

### 6.1 模块依赖图

```mermaid
flowchart TD
    EN["Node/Bun Entry"] --> LA["Launch Composition"]
    LA --> HT["HTTP Access"]
    LA --> AR["Agent Runtime"]
    LA --> DR["Direct Call Runtime"]
    LA --> ST["LensStore"]
    HT --> CT["Contracts"]
    HT --> ST
    HT --> AR
    HT --> DR
    AR --> CX["Context Pipeline"]
    AR --> MO["Model Pipeline"]
    AR --> CA["Capability 与 Policy"]
    AR --> ST
    AR --> DR
    DR --> CA
    DR --> SC["Scheduler Claims"]
    DR --> ST
    DR --> WK["Worker 与 Artifact"]
    ST --> DB["better-sqlite3"]
    ST --> EV["Event Bus"]
    MO --> AI["AI SDK"]
    CA --> CT
    SC --> CT
```

图中的连接来自生产 TypeScript 的相对 import/export。44 个生产文件形成 153 条唯一相对文件边，DFS 没有发现文件级循环。组合层通过构造器和回调连接 Agent Runtime 与 Direct Call Runtime。证据：`apps/lens/src/launch.ts:66`、`apps/lens/src/launch.ts:209`、`apps/lens/src/launch.ts:232`、`apps/server/src/modules/agent/runtime.ts:64`、`apps/server/src/modules/execution/direct-call-runtime.ts:13`、`apps/server/src/modules/store/database.ts:3`。

### 6.2 所有权边界

- `LensStore` 是生产代码中唯一导入 `better-sqlite3` 的模块。证据：`apps/server/src/modules/store/database.ts:3`。
- Access 是 `TrustedIngress` 的创建路径。业务 Handler 通过 `requireIngress()` 取得该对象。证据：`apps/server/src/http/server.ts:183`、`apps/server/src/http/server.ts:1092`、`packages/contracts/src/domain.ts:50`。
- 文件 Capability 在 `capability/core.ts` 执行。Artifact 持久化在 `direct-call-runtime.ts` 执行。Store 只保存路径和关系。证据：`apps/server/src/modules/capability/core.ts:297`、`apps/server/src/modules/capability/core.ts:307`、`apps/server/src/modules/execution/direct-call-runtime.ts:360`。
- Provider Adapter 只在 `model-gateway.ts` 解析。Agent Runtime 使用 AI SDK 的统一流接口。证据：`apps/server/src/modules/model/model-gateway.ts:87`、`apps/server/src/modules/agent/runtime.ts:1249`。
- v1 没有 Plugin Runtime、Plugin SDK、插件配置或插件 Route。生产树也没有这些实现。新增扩展代码前必须定义新合同。此结论来自扫描结果，不从目录名推断业务行为。

### 6.3 核心抽象与扩展点

`packages/contracts` 声明 `AccessPort`、`ConfigPort`、`StorePort`、`EventPort`、`ExecutionRegistryPort`、`CapabilityAdapter` 和 `AdapterManifest`。Adapter Manifest 固定 Port 版本、平台、运行时、Effect scope 和兼容合同。启动、Capability 注册和 Provider 解析执行 fail-closed 校验。证据：`packages/contracts/src/ports.ts:27`、`packages/contracts/src/ports.ts:34`、`packages/contracts/src/ports.ts:46`、`packages/contracts/src/capability.ts:64`、`packages/contracts/src/adapter.ts:17`、`packages/contracts/src/adapter.ts:46`、`apps/server/src/modules/adapters/manifests.ts:133`。

Agent IR 是进程内 Provider-neutral 派生对象。编译器为每个单元保存来源 ID、版本、事实摘要和单元摘要。显式 `semantic_kind` 可以产生全部 14 种 IR kind；未提供时按来源类别自动分类。证据：`apps/server/src/modules/agent/ir.ts:6`、`apps/server/src/modules/agent/ir.ts:27`、`apps/server/src/modules/agent/ir.ts:78`、`apps/server/src/modules/agent/ir.ts:128`。

Model Harness Profile、Frozen Provider Request、Cache Planner 和 Executive Snapshot 都是进程内派生对象。Store 保存摘要和 metadata，不把这些对象作为独立业务事实。证据：`apps/server/src/modules/model/model-profile.ts:49`、`apps/server/src/modules/model/model-profile.ts:209`、`apps/server/src/modules/model/cache-planner.ts:79`、`apps/server/src/modules/agent/executive-runtime.ts:88`、`apps/server/src/modules/store/store.ts:1018`。

## 7. 启动和生命周期

### 7.1 程序入口

Node 和 Bun 入口都调用 `launch()`，打印 URL，并在 `SIGINT` 或 `SIGTERM` 时调用 `close()`。证据：`apps/lens/src/entry/node.ts:3`、`apps/lens/src/entry/node.ts:13`、`apps/lens/src/entry/bun.ts:3`、`apps/lens/src/entry/bun.ts:13`。

### 7.2 启动与初始化流程

```mermaid
sequenceDiagram
    participant E as "Node 或 Bun Entry"
    participant L as "launch()"
    participant C as "ConfigRuntime"
    participant H as "Fastify Server"
    participant P as "PairStore"
    participant S as "SQLite 与 LensStore"
    participant R as "Registry 与 Runtimes"
    participant V as "EventBus"
    E->>L: "传入 runtime 标识"
    L->>C: "loadInitial()"
    L->>L: "校验平台、Manifest 和 TLS"
    L->>H: "listen()，保持 health-only"
    L->>P: "loadInitial()"
    L->>S: "openDatabase() 并执行 migration"
    L->>R: "构造 Store、Registry、Agent、Execution"
    L->>R: "registerCoreCapabilities()"
    L->>S: "recoverRuntime()"
    L->>V: "更新 config/pair/runtime digest"
    L->>R: "恢复 READY Agent 与 QUEUED Call"
    L->>R: "启动 Maintenance"
    L->>H: "readiness.mode = full"
```

配置在绑定 listener 前加载。Server 先监听，再加载 pair、打开数据库、注册 Capability 和执行 Recovery。任一步失败时，`buildComponents()` 返回稳定 blocker，业务依赖槽保持为空，readiness 不切到 full。证据：`apps/lens/src/launch.ts:50`、`apps/lens/src/launch.ts:80`、`apps/lens/src/launch.ts:81`、`apps/lens/src/launch.ts:183`、`apps/lens/src/launch.ts:190`、`apps/lens/src/launch.ts:232`、`apps/lens/src/launch.ts:249`、`apps/lens/src/launch.ts:126`。

### 7.3 关闭流程

`close()` 停止配置/pair watcher 和 Maintenance，调用 `server.close()` 停止 ingress，同步触发两个 Runtime 的 stopping 标志，再关闭 SSE。Runtime 在宽限期内等待 Provider/Adapter。Store 随后执行 `finalizeShutdown()`，最后关闭 Server 和 SQLite。证据：`apps/lens/src/launch.ts:132`、`apps/lens/src/launch.ts:140`、`apps/lens/src/launch.ts:144`、`apps/lens/src/launch.ts:150`、`apps/lens/src/launch.ts:156`、`apps/server/src/modules/agent/runtime.ts:215`、`apps/server/src/modules/execution/direct-call-runtime.ts:79`。

## 8. 核心业务流程

### 8.1 用户消息到模型采样

```mermaid
sequenceDiagram
    participant C as "客户端"
    participant H as "HTTP Server"
    participant S as "LensStore"
    participant A as "AgentRuntime"
    participant X as "Context、IR 与 Compiler"
    participant M as "AI SDK Provider"
    C->>H: "POST /api/v1/agents/:agent_id/messages"
    H->>S: "enqueueMessage()"
    S-->>H: "message_id、pending_seq、run_id"
    H->>A: "kick(agent_id)"
    A->>S: "beginStep(run_id)"
    A->>S: "contextBuildSource(agent_id)"
    A->>X: "compileAgentIr() 与 compileAgentModelRequest()"
    A->>S: "prepareAgentAttempt()"
    A->>S: "startModelAttempt()"
    A->>M: "streamModel(Frozen Provider Request)"
    M-->>A: "text、reasoning、tool part、usage"
    A->>S: "closeModelStream() 或 failModelStream()"
```

真实入口是消息 Route。Store 以 idempotency key 保存消息入口结果。Runtime 在每 Agent Mutex 内消费 Run。Context 来源、IR、Profile、Request 和 Executive 摘要在 Provider 调用前固定。证据：`apps/server/src/http/server.ts:376`、`apps/server/src/modules/store/store.ts:251`、`apps/server/src/modules/agent/runtime.ts:204`、`apps/server/src/modules/agent/runtime.ts:1084`、`apps/server/src/modules/agent/runtime.ts:1121`、`apps/server/src/modules/agent/runtime.ts:1147`、`apps/server/src/modules/agent/runtime.ts:1249`、`apps/server/src/modules/agent/runtime.ts:1295`。

### 8.2 Tool block 到 Call、Result 和 Yield

```mermaid
sequenceDiagram
    participant M as "Model Stream"
    participant A as "AgentRuntime"
    participant S as "LensStore"
    participant P as "Policy 与 Partition"
    participant E as "DirectCallRuntime"
    participant D as "Capability Adapter"
    M-->>A: "完整 Tool block 和 call_ordinal"
    A->>P: "Effect、Policy、Concurrency 分析"
    A->>S: "createStreamCall()"
    S-->>A: "已持久化 Call 与初始 state"
    A->>E: "kick(call_id)，仅 QUEUED"
    E->>S: "startCall() CAS"
    E->>D: "execute(arguments, AbortSignal)"
    D-->>E: "AdapterOutput"
    E->>E: "normalizeAdapterResult() 与 Artifact 持久化"
    E->>S: "completeCall()"
    E->>S: "yieldStepIfReady()"
    S-->>A: "全部 Call 已按 ordinal Yield 时唤醒 Agent"
```

Policy 将 `ask`/缺失映射为 `WAITING_USER`，将 `auto_approve` 映射为 `WAITING_REVIEW`，范围内调用进入 `QUEUED`。Store 按安全性建立 parallel 或 serial Partition。Execution 在同一 Mutex 中检查实例、Adapter、Step 和 Claim 冲突，并执行 `QUEUED -> EXECUTING`。证据：`apps/server/src/modules/policy/policy.ts:10`、`apps/server/src/modules/store/store.ts:1255`、`apps/server/src/modules/store/store.ts:1287`、`apps/server/src/modules/execution/direct-call-runtime.ts:128`、`apps/server/src/modules/execution/direct-call-runtime.ts:145`、`apps/server/src/modules/execution/direct-call-runtime.ts:155`。

Adapter 完成后，Result normalizer 统一 outcome、正文、结构化输出、Artifact 和截断。`yieldStepIfReady()` 只在本 Step 全部 Call 终态后提交有序 Context。证据：`apps/server/src/modules/execution/result-normalizer.ts:15`、`apps/server/src/modules/execution/direct-call-runtime.ts:263`、`apps/server/src/modules/execution/direct-call-runtime.ts:266`、`apps/server/src/modules/store/store.ts:1664`。

### 8.3 Context、Override、Projection 和 Compaction

```mermaid
flowchart TD
    CS["SQLite ContextItem、Message、Result、Artifact"] --> SV["Context Source View"]
    OV["ContextOverride"] --> SV
    SV --> U["Provider-neutral Units"]
    U --> T["Tool Result Budget"]
    T --> N["snip"]
    N --> M["microcompact"]
    M --> C["Context Collapse"]
    C --> B["Context Budget Plan"]
    B --> P["Processed Segments"]
    P --> IR["Agent IR"]
    IR --> FR["Frozen Provider Request"]
    B -->|"需要压缩"| CO["Compaction Operation"]
    CO --> CM["Compactor ModelAttempt"]
    CM --> MS["Compaction Message 与新 Context revision"]
```

`buildContextSource()` 组合 Context 和 Override。`projectContext()` 的固定顺序是 Tool Result Budget、`snip`、`microcompact`、Context Collapse。当前 tokenizer 返回 unavailable，因此基于 token 阈值的层会跳过并返回诊断。证据：`apps/server/src/modules/context/builder.ts:170`、`apps/server/src/modules/context/builder.ts:212`、`apps/server/src/modules/context/projection.ts:3`、`apps/server/src/modules/context/projection.ts:143`、`apps/server/src/modules/context/projection.ts:162`。

手动、Automatic、Reactive 和 Compact Fork 都进入 `#runCompactionOperation()`。Compactor 请求使用独立 `kind=compaction` ModelAttempt，不加载 Capability Tool。成功摘要通过 Store 创建 Compaction Message。证据：`apps/server/src/modules/agent/runtime.ts:270`、`apps/server/src/modules/agent/runtime.ts:514`、`apps/server/src/modules/agent/runtime.ts:610`、`apps/server/src/modules/agent/runtime.ts:710`、`apps/server/src/modules/store/store.ts:3246`、`apps/server/src/modules/store/store.ts:3500`。

### 8.4 Direct Call 与 Artifact

```mermaid
sequenceDiagram
    participant C as "客户端"
    participant H as "HTTP Server"
    participant E as "DirectCallRuntime"
    participant R as "CapabilityRegistry"
    participant S as "LensStore"
    participant A as "Capability Adapter"
    participant F as "Artifact 文件系统"
    C->>H: "POST /api/v1/calls"
    H->>E: "create()"
    E->>R: "resolve() 与 validateArguments()"
    E->>S: "createDirectCall()"
    E->>S: "startCall()"
    E->>A: "execute()"
    A-->>E: "AdapterOutput"
    E->>F: "临时文件、原子 rename"
    E->>S: "completeCall() 保存 Result/Artifact 关系"
    C->>H: "GET /api/v1/results 或 /artifacts"
    H->>S: "读取 Result/Artifact metadata"
    H-->>C: "JSON 或文件流"
```

Direct Call 使用独立 idempotency key。它不属于 Step，不进入 `YIELDED`。Capability 解析、Effect/Claim、持久化、CAS 和 Adapter 执行与 LLM Call 共用 Execution Runtime。Artifact 使用临时路径和原子 rename，Store 提交失败时删除已写文件。证据：`apps/server/src/http/server.ts:702`、`apps/server/src/modules/execution/direct-call-runtime.ts:92`、`apps/server/src/modules/execution/direct-call-runtime.ts:107`、`apps/server/src/modules/store/store.ts:2340`、`apps/server/src/modules/execution/direct-call-runtime.ts:388`、`apps/server/src/modules/execution/direct-call-runtime.ts:403`。

### 8.5 Recovery 与关闭

```mermaid
sequenceDiagram
    participant L as "launch() 或 close()"
    participant A as "AgentRuntime"
    participant E as "DirectCallRuntime"
    participant S as "LensStore"
    participant V as "EventBus"
    alt "启动 Recovery"
        L->>S: "recoverRuntime()"
        S->>S: "PREPARED/STREAMING Attempt -> INTERRUPTED"
        S->>S: "EXECUTING Call -> interrupted Result"
        S->>S: "活动 Step/Run -> INTERRUPTED"
        S-->>L: "提交计数和变更"
    else "受控关闭"
        L->>A: "shutdown() 并 abort Provider/Review"
        L->>E: "shutdown() 并 abort Adapter/Worker"
        L->>V: "stop()"
        L->>S: "finalizeShutdown(unconfirmed IDs)"
        S->>S: "提交可确认终态，保留未确认对象"
        L->>S: "close()"
    end
```

Recovery 把活动 Attempt 设为 `INTERRUPTED`，把执行中 Call 终结为 `outcome=interrupted`，并终结所属 Step/Run。它不自动创建 Provider retry 或恢复进程内 Frozen Request。关闭只终结已经确认的对象，未确认 ID 保持活动状态并留给下次 Recovery。证据：`apps/server/src/modules/store/store.ts:4527`、`apps/server/src/modules/store/store.ts:4550`、`apps/server/src/modules/store/store.ts:4554`、`apps/server/src/modules/store/store.ts:4583`、`apps/server/src/modules/store/store.ts:4647`、`apps/server/src/modules/store/store.ts:4686`、`apps/server/src/modules/store/store.ts:4718`。

## 9. 数据、状态与事务

### 9.1 数据流与持久化边界图

```mermaid
flowchart LR
    I["TrustedIngress 与 Provider/Adapter 输入"] --> K["Kernel 校验和状态机"]
    K -->|"Store Command"| T["SQLite 短事务"]
    T -->|"已提交 Canonical State"| D["26 张业务与辅助表"]
    T -->|"state_revision 与 changes"| E["RuntimeEvent"]
    K -->|"派生 metadata"| C["Projection、Cache、Executive"]
    K -->|"大正文"| F["Artifact 文件"]
    C -.->|"不得驱动业务状态"| K
    E -.->|"只通知客户端重新读取"| I
```

所有普通业务写入进入 `#write()`。该方法持有写 Mutex，执行 SQLite transaction，递增集合 revision 和全局 `state_revision`，提交后才发布事件。Projection Decision 使用独立 best-effort transaction，不递增业务 revision。证据：`apps/server/src/modules/store/store.ts:5767`、`apps/server/src/modules/store/store.ts:5770`、`apps/server/src/modules/store/store.ts:5778`、`apps/server/src/modules/store/store.ts:5783`、`apps/server/src/modules/store/store.ts:5790`、`apps/server/src/modules/store/store.ts:3985`。

### 9.2 关系模型

```mermaid
erDiagram
    tasks ||--o{ agents : "包含"
    agents ||--|| agent_sessions : "拥有"
    agents o|--o{ agents : "父子"
    agent_sessions ||--o{ pending_messages : "排队"
    agent_sessions ||--o{ runs : "执行"
    runs ||--o{ steps : "包含"
    steps ||--o{ model_attempts : "采样"
    model_attempts ||--o{ call_partitions : "分区"
    call_partitions ||--o{ calls : "包含"
    calls ||--|| results : "产生"
    results ||--o{ result_artifacts : "关联"
    artifacts ||--o{ result_artifacts : "被引用"
    agent_sessions ||--o{ context_turn_groups : "组织"
    context_turn_groups ||--o{ context_items : "包含"
    context_turn_groups ||--o{ context_overrides : "约束"
    agents ||--o{ agent_assigned_capabilities : "分配"
    agent_assigned_capabilities ||--o{ agent_loaded_capabilities : "加载"
```

ER 连接对应 SQL 外键。主要证据：`migrations/001-core.sql:28`、`migrations/001-core.sql:46`、`migrations/001-core.sql:77`、`migrations/001-core.sql:86`、`migrations/001-core.sql:103`、`migrations/001-core.sql:142`、`migrations/001-core.sql:245`、`migrations/001-core.sql:258`、`migrations/001-core.sql:338`、`migrations/001-core.sql:356`、`migrations/001-core.sql:365`、`migrations/001-core.sql:376`、`migrations/001-core.sql:435`、`migrations/001-core.sql:456`。

### 9.3 主要数据对象

- 26 张表和 17 个索引来自单一核心 migration。证据：`migrations/001-core.sql:3`、`migrations/001-core.sql:460`、`migrations/001-core.sql:468`、`migrations/001-core.sql:488`。
- `agents.is_subagent` 是由 `parent_agent_id` 生成的 STORED 列。证据：`migrations/001-core.sql:29`。
- 每个 Session 最多一个活动 Run。每个 Step 最多一个活动 Agent Attempt。每个 Compaction operation 最多一个活动 Attempt。证据：`migrations/001-core.sql:484`、`migrations/001-core.sql:486`、`migrations/001-core.sql:488`。
- 每个 Call 最多一个 Result。`results.call_id` 具有唯一约束。证据：`migrations/001-core.sql:338`。
- ContextItem 通过 TurnGroup 组织，并用 RESTRICT 保留 Message、Result 和 Artifact 引用。证据：`migrations/001-core.sql:365`、`migrations/001-core.sql:375`、`migrations/001-core.sql:380`、`migrations/001-core.sql:381`、`migrations/001-core.sql:382`。

### 9.4 状态机

#### Call

```mermaid
stateDiagram-v2
    [*] --> WAITING_REVIEW: "auto_approve"
    [*] --> WAITING_USER: "ask 或超范围"
    [*] --> QUEUED: "范围允许或 validation Call"
    WAITING_REVIEW --> QUEUED: "Auto Review approve"
    WAITING_REVIEW --> WAITING_USER: "escalate、失败或超时"
    WAITING_USER --> QUEUED: "用户 approve"
    WAITING_REVIEW --> COMPLETED: "cancel"
    WAITING_USER --> COMPLETED: "reject 或 cancel"
    QUEUED --> EXECUTING: "Claim 与 CAS"
    QUEUED --> COMPLETED: "取消或 Recovery"
    EXECUTING --> COMPLETED: "Result 已保存"
    COMPLETED --> YIELDED: "LLM Call 整批有序 Yield"
    COMPLETED --> [*]: "Direct Call"
    YIELDED --> [*]
```

状态集合由 DDL 约束。Policy、用户决策、执行 CAS、完成和 Yield 的写入分别位于 `decidePolicy()`、`decideCall()`、`startCall()`、`completeCall()` 和 `yieldStepIfReady()`。证据：`migrations/001-core.sql:274`、`apps/server/src/modules/policy/policy.ts:10`、`apps/server/src/modules/store/store.ts:2517`、`apps/server/src/modules/store/store.ts:2401`、`apps/server/src/modules/store/store.ts:2438`、`apps/server/src/modules/store/store.ts:1664`。

#### Run、Step 与 ModelAttempt

```mermaid
stateDiagram-v2
    state "Run" as RUN {
        [*] --> READY
        READY --> RUNNING
        RUNNING --> WAITING
        WAITING --> RUNNING
        RUNNING --> COMPLETED
        READY --> FAILED
        RUNNING --> FAILED
        READY --> CANCELLED
        RUNNING --> CANCELLED
        WAITING --> CANCELLED
        RUNNING --> INTERRUPTED
        WAITING --> INTERRUPTED
    }
    state "Step" as STEP {
        [*] --> MODEL_STREAMING
        MODEL_STREAMING --> WAITING_CALLS
        MODEL_STREAMING --> COMPLETED
        WAITING_CALLS --> COMPLETED
        MODEL_STREAMING --> FAILED
        WAITING_CALLS --> FAILED
        MODEL_STREAMING --> CANCELLED
        WAITING_CALLS --> INTERRUPTED
    }
    state "ModelAttempt" as ATTEMPT {
        [*] --> PREPARED
        PREPARED --> STREAMING
        STREAMING --> COMPLETED
        PREPARED --> FAILED
        STREAMING --> FAILED
        PREPARED --> CANCELLED
        STREAMING --> CANCELLED
        PREPARED --> INTERRUPTED
        STREAMING --> INTERRUPTED
    }
```

DDL 固定三组状态集合。具体转换通过 Store Command 和 revision 条件执行。图没有添加独立 Round 或 Compaction Source 状态机。证据：`migrations/001-core.sql:91`、`migrations/001-core.sql:105`、`migrations/001-core.sql:151`、`apps/server/src/modules/store/store.ts:602`、`apps/server/src/modules/store/store.ts:1221`、`apps/server/src/modules/store/store.ts:1581`、`apps/server/src/modules/store/store.ts:4527`。

## 10. 外部接口和基础设施

### 10.1 HTTP API

静态展开得到 56 条唯一 Route。其中 54 条位于 `/api/v1`，2 条为 `/health/live` 和 `/health/ready`。Call decision 的模板注册展开为 `approve`、`reject` 和 `cancel` 三条。Route 起点、模板和末端证据：`apps/server/src/http/server.ts:216`、`apps/server/src/http/server.ts:243`、`apps/server/src/http/server.ts:717`、`apps/server/src/http/server.ts:743`。

API 分组如下：

| 分组 | 主要入口 | 证据 |
|---|---|---|
| Health、Snapshot、SSE | live、ready、snapshot、events | `apps/server/src/http/server.ts:216`、`apps/server/src/http/server.ts:259` |
| Config、Capability Catalog | get/validate/put config、catalog | `apps/server/src/http/server.ts:266`、`apps/server/src/http/server.ts:285` |
| Task、Agent、Message | 创建、归档、恢复、清理、消息、取消、retry | `apps/server/src/http/server.ts:299`、`apps/server/src/http/server.ts:376`、`apps/server/src/http/server.ts:407` |
| Capability state | 查询、刷新、load、unload | `apps/server/src/http/server.ts:425`、`apps/server/src/http/server.ts:440` |
| 历史分页 | Run、Step、Attempt、Partition、Call | `apps/server/src/http/server.ts:468`、`apps/server/src/http/server.ts:518` |
| Context | 查询、编辑、Override、可见性、重排、Projection、Compaction、Fork | `apps/server/src/http/server.ts:532`、`apps/server/src/http/server.ts:648`、`apps/server/src/http/server.ts:658` |
| Call、Result、Artifact | Direct Call、决策、Result include、Artifact 流 | `apps/server/src/http/server.ts:688`、`apps/server/src/http/server.ts:734`、`apps/server/src/http/server.ts:743` |

分页 cursor 绑定 Route、filter 和 `collection_revision`。旧 revision 或无效 cursor 被拒绝。证据：`apps/server/src/http/server.ts:938`、`apps/server/src/http/server.ts:966`、`apps/server/src/http/server.ts:1017`。

### 10.2 SSE 与后台任务

每个 SSE 订阅有独立 `subscription_id` 和 sequence。订阅建立时先排入 `subscription.ready`。缓冲达到事件数或字节限制时，EventBus 尝试排入 `snapshot_required`，然后关闭订阅。证据：`apps/server/src/modules/events/event-bus.ts:101`、`apps/server/src/modules/events/event-bus.ts:114`、`apps/server/src/modules/events/event-bus.ts:161`、`apps/server/src/modules/events/event-bus.ts:166`。

Maintenance Controller 使用进程内 timer 周期清理到期 Task 和未引用 Artifact。它不是外部消息队列 Consumer。证据：`apps/server/src/modules/maintenance/controller.ts:48`、`apps/server/src/modules/maintenance/controller.ts:61`。

### 10.3 外部服务与文件系统

- Provider：OpenAI、Anthropic 和 OpenAI-compatible AI SDK。证据：`apps/server/src/modules/model/model-gateway.ts:2`、`apps/server/src/modules/model/model-gateway.ts:3`、`apps/server/src/modules/model/model-gateway.ts:4`。
- SQLite：本地数据库文件和 migration。证据：`apps/server/src/modules/store/database.ts:8`、`apps/server/src/modules/store/database.ts:34`。
- 配置与 pair：文件监听、临时文件和原子 rename。证据：`apps/server/src/modules/config/runtime.ts:129`、`apps/server/src/modules/config/runtime.ts:203`、`apps/server/src/modules/access/pair-store.ts:164`。
- Workspace：核心 file read/file write Capability。证据：`apps/server/src/modules/capability/core.ts:297`、`apps/server/src/modules/capability/core.ts:307`。
- Worker：长度前缀 JSON frame，普通 OS 子进程，Windows `taskkill /T` 或 Linux 进程组终止。证据：`apps/server/src/modules/execution/worker-protocol.ts:1`、`apps/server/src/modules/execution/worker-protocol.ts:42`、`apps/server/src/modules/execution/worker.ts:233`、`apps/server/src/modules/execution/worker.ts:240`、`apps/server/src/modules/execution/worker.ts:274`。

没有消息队列、Webhook、远程 Store 或外部 tokenizer 进程。`unavailableTokenizer` 是本地固定实现。证据：`apps/server/src/modules/context/projection.ts:17`。

## 11. 安全、错误处理与可观测性

### 11.1 Access 与授权

原生客户端提交 MAC 和 hardware ID。浏览器提交 fingerprint。Server 对规范化输入计算 SHA-256 `client_id`。未知客户端以 `isVerified=false` 写入 pair 文件，随后返回 `CLIENT_UNVERIFIED`。证据：`apps/server/src/modules/access/client-identity.ts:55`、`apps/server/src/modules/access/client-identity.ts:65`、`apps/server/src/modules/access/client-identity.ts:75`、`apps/server/src/modules/access/pair-store.ts:76`、`apps/server/src/modules/access/pair-store.ts:142`。

该机制是设备白名单，不是强身份认证。源码没有密码、登录 Session、签名 Token 或用户权限模型。若监听地址改为 LAN，身份材料可以被同网络观察者复制。启用 TLS 时 `launch()` 读取证书和私钥；读取失败阻止启动。证据：`apps/lens/src/launch.ts:311`、`apps/lens/src/launch.ts:318`。

Policy 决定 Agent 发起的 Capability 是否自动进入队列、等待用户或等待 Auto Review。Direct Call 由已通过 Access 的用户直接创建，不读取 Agent Policy preset。证据：`apps/server/src/modules/policy/policy.ts:10`、`apps/server/src/modules/execution/direct-call-runtime.ts:92`。

Worker 与 Server 使用同一 OS 权限。代码没有 OS sandbox、容器、低权限用户或 syscall 隔离。Windows/Linux 终止路径只做尽力进程树终止。证据：`apps/server/src/modules/execution/worker.ts:75`、`apps/worker-runner/src/main.ts:49`、`apps/server/src/modules/execution/worker.ts:223`、`apps/server/src/modules/execution/worker.ts:233`、`apps/server/src/modules/execution/worker.ts:240`。

### 11.2 错误处理

`ERROR_CODES` 定义 82 个错误码。`LensError` 保存安全消息、retryable、HTTP status、details 和可选 cause。HTTP 层把未知 Route、方法错误、Schema 错误和内部异常归一化为 ErrorEnvelope。证据：`packages/contracts/src/errors.ts:1`、`packages/contracts/src/errors.ts:88`、`packages/contracts/src/errors.ts:97`、`apps/server/src/http/server.ts:846`、`apps/server/src/http/server.ts:871`。

机械扫描确认 82 个代码错误码全部出现在当前错误合同中。235 个可静态解析的直接 `lensError()` 调用使用 66 个错误码。没有发现与合同 HTTP status 不同的调用。

### 11.3 日志、事件和监控

Fastify 自带 logger 关闭。独立 `StructuredLogRecorder` 默认保留 4096 条记录，并只复制 72 个白名单字段。`AgentOpsRecorder` 默认保留 1024 条记录，对 secret/token/password/api key 等键递归脱敏。证据：`apps/server/src/http/server.ts:157`、`apps/server/src/modules/observability/structured-log.ts:92`、`apps/server/src/modules/observability/structured-log.ts:108`、`apps/server/src/modules/observability/agent-ops.ts:15`、`apps/server/src/modules/observability/agent-ops.ts:39`。

EventBus 只保存每订阅内存队列。它不提供事件重放或持久化。`entity.changed` 携带提交后的 `state_revision`。Snapshot 返回 `state_revision`、`metadata_revision` 和 digest。证据：`apps/server/src/modules/events/event-bus.ts:38`、`apps/server/src/modules/events/event-bus.ts:143`、`apps/server/src/http/server.ts:233`、`apps/server/src/http/server.ts:234`。

源码没有 Metrics exporter、Trace exporter、日志文件 sink 或远程诊断上传。该能力属于源码证据不足。

## 12. 测试架构

测试目录有 29 个 TypeScript 文件。最终运行结果为 29 个文件、155 项测试通过。`package.json` 还定义 typecheck、lint 和 build。CI 在 Ubuntu/Windows 的 Node 24 矩阵运行四项脚本，并声明 Bun 1.2.21 共享测试。证据：`package.json:11`、`package.json:14`、`package.json:16`、`package.json:17`、`.github/workflows/ci.yml:50`、`.github/workflows/ci.yml:97`。

| 测试层 | 文件 | 直接表达的预期示例 |
|---|---|---|
| Access/HTTP | `test/access/client-identity.test.ts`、`test/http/server.integration.test.ts` | 标识规范化、未知客户端、Route/Schema、cursor、SSE；`test/http/server.integration.test.ts:80`、`test/http/server.integration.test.ts:491` |
| Agent | `test/agent/executive-runtime.test.ts`、`test/agent/ir.test.ts`、`test/agent/prompt.test.ts`、`test/agent/runtime.cancel.integration.test.ts`、`test/agent/runtime.sampling.integration.test.ts` | IR、Executive、Prompt、采样、取消、retry/fallback/compaction；`test/agent/ir.test.ts:56`、`test/agent/runtime.sampling.integration.test.ts:446` |
| Capability/Policy | `test/capability/adapter-manifest.test.ts`、`test/capability/registry.test.ts`、`test/capability/workspace-boundary.test.ts`、`test/policy/policy.test.ts` | Manifest、Registry、Assignment、workspace 边界和 Policy |
| Config/Context | `test/config/runtime.test.ts`、`test/context/builder.test.ts` | 配置加载、热更新、Override、Projection 和 Compaction 输入 |
| Events/Maintenance/Observability | `test/events/event-bus.test.ts`、`test/maintenance/controller.test.ts`、`test/observability/agent-ops.test.ts`、`test/observability/structured-log.test.ts` | 订阅隔离、溢出、日志提交顺序、脱敏和清理 |
| Model | `test/model/cache-planner.test.ts`、`test/model/compiler.test.ts`、`test/model/model-gateway.test.ts`、`test/model/model-profile.test.ts` | Profile、Compiler、Gateway 和 Cache Planner |
| Execution/Scheduler | `test/execution/artifact-coordinator.test.ts`、`test/execution/direct-call.integration.test.ts`、`test/execution/result-normalizer.test.ts`、`test/execution/worker-protocol.test.ts`、`test/execution/worker.process.test.ts`、`test/scheduler/partition.test.ts` | Direct Call、lease、Result、Artifact、Worker 协议/进程树和分区；`test/execution/worker.process.test.ts:34`、`test/scheduler/partition.test.ts:7` |
| Store/Recovery | `test/store/database.test.ts`、`test/store/store.integration.test.ts` | migration 原子性、状态机、事务、Yield、Recovery、shutdown、purge；`test/store/database.test.ts:6`、`test/store/store.integration.test.ts:1573` |

本轮没有安装依赖。使用现有依赖执行：`pnpm test`、`pnpm run typecheck`、`pnpm run lint`、`pnpm run build` 和 `git diff --check`。这些结果不替代真实 Provider、TLS、LAN、Bun 或发布平台测试。

## 13. 风险与技术债务

| 级别 | 风险 | 静态依据 | 处理建议 |
|---|---|---|---|
| 高 | pair 文件不是强身份认证。LAN HTTP 会暴露可复制的设备标识 | `apps/server/src/modules/access/client-identity.ts:65`、`apps/server/src/modules/access/pair-store.ts:83` | LAN 使用 TLS，并在威胁模型扩大前增加强认证合同 |
| 高 | Worker 没有 OS sandbox，命令继承 Server 用户权限 | `apps/server/src/modules/execution/worker.ts:75`、`apps/worker-runner/src/main.ts:49` | 把 Capability Policy 当作主要边界；高风险命令使用外部隔离环境 |
| 中 | `LensStore` 约 6351 行，集中事务、查询、映射、Recovery 和日志投影 | `apps/server/src/modules/store/store.ts:131`、`apps/server/src/modules/store/store.ts:4527`、`apps/server/src/modules/store/store.ts:5767` | 在不拆分 SQLite 所有权的前提下，按 Command/Query 映射拆内部文件 |
| 中 | `AgentRuntime` 约 2056 行，组合采样、Compaction、Auto Review 和调度 | `apps/server/src/modules/agent/runtime.ts:177`、`apps/server/src/modules/agent/runtime.ts:710`、`apps/server/src/modules/agent/runtime.ts:1065` | 提取纯 preparation 和 operation coordinator，保留单一状态机 |
| 中 | Worker Windows 进程树终止依赖 `taskkill /T`，只提供尽力保证 | `apps/server/src/modules/execution/worker.ts:233`、`apps/server/src/modules/execution/worker.ts:274` | 发布测试持续覆盖后代终止；需要强保证时使用 Job Object Adapter |
| 中 | 无进程级单实例互斥。两个 Server 可以指向相同 DB/Artifact | 启动代码只有 `openDatabase()`，没有锁文件或系统 Mutex：`apps/lens/src/launch.ts:190` | 运维限制为单进程，或先定义跨进程 Claim/Recovery 合同 |
| 中 | 当前 tokenizer 永远 unavailable，token 阈值 Projection 会跳过 | `apps/server/src/modules/context/projection.ts:17`、`apps/server/src/modules/context/projection.ts:162` | 引入 tokenizer 前先固定 Port、失败和可靠性合同 |
| 低 | Structured Log 和 AgentOps 只有进程内环形缓冲，无持久 sink | `apps/server/src/modules/observability/structured-log.ts:92`、`apps/server/src/modules/observability/agent-ops.ts:15` | 先定义脱敏和失败隔离，再增加 exporter |
| 低 | 单根 package 通过源码相对路径连接 apps/packages，构建边界主要靠 TypeScript | `package.json:2`、`tsconfig.json:18` | 保持依赖图检查；需要独立发布时再建立真实 package 边界 |

未发现生产 TypeScript 文件级循环依赖。未发现当前 Route、错误码、DDL 对象、日志字段或当前架构链接的单边差异。

## 14. 覆盖矩阵

### 14.1 生产代码

| 区域 | 已覆盖文件 | 主要报告章节 |
|---|---|---|
| 入口与装配 | `apps/lens/src/entry/node.ts`、`apps/lens/src/entry/bun.ts`、`apps/lens/src/launch.ts` | 3、4、7、10 |
| HTTP | `apps/server/src/http/server.ts` | 4、7、8、10、11 |
| Access | `apps/server/src/modules/access/client-identity.ts`、`apps/server/src/modules/access/pair-store.ts` | 4、5、10、11 |
| Adapter | `apps/server/src/modules/adapters/manifests.ts` | 5、6 |
| Agent | `apps/server/src/modules/agent/runtime.ts`、`apps/server/src/modules/agent/ir.ts`、`apps/server/src/modules/agent/executive-runtime.ts` | 5、6、8、9 |
| Capability | `apps/server/src/modules/capability/core.ts`、`apps/server/src/modules/capability/effects.ts`、`apps/server/src/modules/capability/registry.ts` | 5、6、8、11 |
| Config | `apps/server/src/modules/config/schema.ts`、`apps/server/src/modules/config/runtime.ts` | 3、5、7、10 |
| Context | `apps/server/src/modules/context/builder.ts`、`apps/server/src/modules/context/projection.ts` | 5、8、9 |
| Events | `apps/server/src/modules/events/event-bus.ts` | 4、7、10、11 |
| Execution | `apps/server/src/modules/execution/artifact-coordinator.ts`、`apps/server/src/modules/execution/direct-call-runtime.ts`、`apps/server/src/modules/execution/result-normalizer.ts`、`apps/server/src/modules/execution/worker-protocol.ts`、`apps/server/src/modules/execution/worker.ts` | 4、5、8、10、11 |
| Maintenance | `apps/server/src/modules/maintenance/controller.ts` | 5、7、10 |
| Model | `apps/server/src/modules/model/cache-planner.ts`、`apps/server/src/modules/model/compiler.ts`、`apps/server/src/modules/model/model-gateway.ts`、`apps/server/src/modules/model/model-profile.ts` | 3、5、6、8、10 |
| Observability | `apps/server/src/modules/observability/agent-ops.ts`、`apps/server/src/modules/observability/structured-log.ts` | 4、5、11 |
| Policy/Scheduler | `apps/server/src/modules/policy/policy.ts`、`apps/server/src/modules/scheduler/concurrency.ts` | 5、8、9 |
| Store | `apps/server/src/modules/store/database.ts`、`apps/server/src/modules/store/store.ts` | 4、5、7、8、9 |
| Shared | `apps/server/src/shared/codec.ts`、`apps/server/src/shared/mutex.ts` | 5、6、9 |
| Worker Runner | `apps/worker-runner/src/main.ts` | 4、5、10、11 |
| Contracts | `packages/contracts/src/adapter.ts`、`packages/contracts/src/capability.ts`、`packages/contracts/src/domain.ts`、`packages/contracts/src/errors.ts`、`packages/contracts/src/events.ts`、`packages/contracts/src/index.ts`、`packages/contracts/src/ports.ts` | 5、6、9、11 |

### 14.2 工程文件与测试

| 区域 | 覆盖状态 |
|---|---|
| `migrations/001-core.sql` | 26 张表和 17 个索引纳入 DDL、ER 和状态分析 |
| `config/lens.jsonc`、`config/pair.json`、`config/pair.example.json` | 当前配置形态和 Access 文件边界已覆盖 |
| `package.json`、`pnpm-lock.yaml`、`pnpm-workspace.yaml` | 运行时、依赖、命令和锁定版本已覆盖 |
| `tsconfig.json`、`tsconfig.build.json`、`eslint.config.js` | 编译、构建和 lint 边界已覆盖 |
| `.github/workflows/ci.yml` | Node/Bun、Windows/Linux 矩阵已覆盖 |
| `test/access/`、`test/agent/`、`test/capability/`、`test/config/`、`test/context/` | 全部测试文件已在第 12 章逐项列出 |
| `test/events/`、`test/execution/`、`test/http/`、`test/maintenance/` | 全部测试文件已在第 12 章逐项列出 |
| `test/model/`、`test/observability/`、`test/policy/`、`test/scheduler/`、`test/store/` | 全部测试文件已在第 12 章逐项列出 |

覆盖矩阵包含全部 44 个生产 TypeScript 文件和全部 29 个测试文件。目录结构只用于核对覆盖，不单独证明职责。

## 15. 待运行验证项

| 编号 | 项目 | 原因 |
|---|---|---|
| V-01 | Bun 1.2.21 在 Windows/Linux 运行共享测试和入口 | 本机没有 Bun。本轮未执行 Bun |
| V-02 | Windows 11 x64 和 Linux x64 发布环境 | 本轮只在当前 Windows 主机执行 Node 测试；没有 Linux 运行证据 |
| V-03 | 真实 OpenAI、Anthropic 和 OpenAI-compatible Provider | 单元/集成测试使用替身，没有外部凭据和网络调用 |
| V-04 | TLS 证书加载、HTTPS 握手和错误启动 | 未生成或加载真实证书 |
| V-05 | LAN 监听、反向代理、客户端标识和撤销传播 | 未启动 Server，也未建立 LAN 客户端 |
| V-06 | SQLite WAL 在崩溃、磁盘满、锁竞争和大数据量下的行为 | 没有故障注入和性能运行 |
| V-07 | Worker 在真实 Windows/Linux 复杂进程树中的终止完整性 | 测试覆盖受控树；任意命令可创建更复杂后代 |
| V-08 | SSE 慢客户端、代理缓冲和长连接网络故障 | 测试覆盖内存和 Fastify 注入，不等同于真实网络 |
| V-09 | shutdown 遇到真实 Provider Promise、外部 Adapter 和未退出 Worker | 静态合同和测试替身通过，真实外部进程仍需验证 |
| V-10 | 模型上下文窗口、usage 可靠性、Cache hit/write 和成本 | 依赖 Provider 实际响应 |
| V-11 | 部署、升级、回滚、服务自启动和签名 | 源码证据不足。仓库没有对应机器可读声明 |

## 16. 自检清单

- [x] 16 个要求章节全部存在。
- [x] 主要生产目录和测试目录全部进入覆盖矩阵。
- [x] 所有关键模块都有职责、入口和依赖说明。
- [x] 5 条核心流程追踪到真实 Route、函数、方法或类型。
- [x] 系统上下文、模块依赖、启动、5 条业务流程、数据流、ER 和状态图均已提供。
- [x] Flowchart 节点和 sequence participant 文字使用引号。
- [x] 每张图的节点和连接都能映射到正文后的代码证据。
- [x] 重要结论提供 `文件路径:行号`。
- [x] 报告没有使用 README、Architecture、历史文档、注释或文件名意图作为实现证据。
- [x] 测试只用于说明预期和本轮验证结果。
- [x] 静态事实、源码证据不足和待运行验证项已分开。
- [x] Route 56/56、错误码 82/82、DDL 43/43、`LogFields` 72/72 一致。
- [x] 44 个生产 TypeScript 文件的 153 条唯一相对依赖边没有循环。
- [x] 当前 Architecture 与根文档的相对 Markdown 链接无断链。
- [x] `pnpm test` 通过 29 个文件、155 项测试。
- [x] `pnpm run typecheck`、`pnpm run lint`、`pnpm run build` 和 `git diff --check` 通过。
- [x] Bun、Provider、TLS、LAN、完整进程行为和发布平台没有被静态结论替代。
