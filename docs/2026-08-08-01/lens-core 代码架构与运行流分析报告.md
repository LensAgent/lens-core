# lens-core 代码架构与运行流分析报告

> **历史快照，不是当前规范。** 快照日期：2026-08-08。适用基线：本文记录的 33 个 TypeScript 源文件、1 个 SQL migration 和 17 个测试文件对应的当时工作树；未记录可复核 commit，因此不得映射到当前 HEAD。当前行为以 [Level 2](../architecture/harness-level2-architecture.md)、[Level 3](../architecture/harness-level3-architecture.md) 和实际代码为准。分类规则见 [文档生命周期](../DOCUMENT-LIFECYCLE.md)。

> 范围说明：按扫描规则排除 `node_modules`、`dist`、`.git`、`docs`；`waste/` 依 AGENTS.md 为历史资料，不作为当前规范。分析基线为 33 个 TypeScript 源文件、1 个 SQL migration、17 个测试文件。
> 引用约定：`路径:行号` 均经逐一核对；未标注「推测」的结论均为直接读码确认（已确认）。

## 摘要

`lens-core` 是一个单机、单用户、模块化单体的 AI Agent Harness 后端（TypeScript/ESM，Node.js >= 24，pnpm workspace）。代码形态与 README/CONTEXT 描述一致：**Fastify HTTP/SSE 服务 + 单一 SQLite WAL Store + AI SDK 模型网关 + 有序并行 Call 执行**。

核心结论：

1. **架构主链**：入口 → 装配层（`launch.ts`）→ Fastify 路由 → `LensStore`（唯一 SQLite 适配，命令串行化）→ `AgentRuntime`（每 Agent 互斥的微任务循环）→ AI SDK 流式模型 → Tool block 解析 → `DirectCallRuntime`（资源 Claim 并发准入）→ Result 按 `call_ordinal` 写回 Context（`apps/lens/src/launch.ts:30`、`apps/server/src/modules/store/store.ts:5211`、`apps/server/src/modules/agent/runtime.ts:521`、`apps/server/src/modules/execution/direct-call-runtime.ts:115`）。
2. **执行模型是"先持久化、后派发"**：完整 Tool block 才创建 Call，Call 先提交再 `kick`；Run 在等待 Call 期间置 `WAITING`，全部 Call 完成后 `yieldStepIfReady` 一次性把 Result 按序写回 TurnGroup，再唤醒 Agent（`store.ts:879`、`store.ts:1358`）。
3. **无静态导入环**：对全部 33 个文件、108 条内部 import/export 边做 DFS 检测为 `NO_CYCLES`；但存在一个**运行期组合环**：`AgentRuntime ↔ DirectCallRuntime` 通过回调互驱（`launch.ts:78-80` 与 `agent/runtime.ts:591`）。
4. **两类执行入口**：LLM 发起的 `source=llm` Call（走 Policy/Partition），与用户发起的 `source=user` Direct Call（不走 Agent Policy，直接入队）（`server.ts:616`、`store.ts:1996`）。
5. **恢复与关闭是显式状态机**：启动时 `recoverRuntime` 把执行中对象全部终结；关闭时只保留"未确认"对象留给下次 Recovery（`store.ts:3956`、`store.ts:4074`）。
6. **v1 占位项**：Tokenizer 为 `unavailable`（四层投影 token 阈值全部跳过）、Provider Cache 为 `unsupported`、`effectAnalyzerId`/`resultNormalizerId`/`capabilityInput` 配置已声明但未被读取（见 §4.5）。

---

## 1. 代码结构

### 1.1 目录树（已排除上述目录）

```text
lens-core/
├── apps/
│   ├── lens/                    # 可执行入口与装配
│   │   └── src/
│   │       ├── entry/node.ts    # Node 入口：launch() + SIGINT/SIGTERM 优雅退出
│   │       ├── entry/bun.ts     # Bun 入口：仅 launch()，无信号处理
│   │       └── launch.ts        # 依赖装配、启动顺序、关闭顺序（261 行）
│   └── server/
│       └── src/
│           ├── http/server.ts   # Fastify 路由/合同层（961 行）
│           ├── modules/
│           │   ├── access/      # client-identity.ts + pair-store.ts（设备白名单）
│           │   ├── agent/       # runtime.ts（Agent 执行驱动，1065 行）
│           │   ├── capability/  # registry.ts + core.ts（注册表 + 8 个内置能力）
│           │   ├── config/      # schema.ts + runtime.ts（JSONC 配置与热加载）
│           │   ├── context/     # builder.ts + projection.ts（纯函数 Context 管线）
│           │   ├── events/      # event-bus.ts（SSE 事件总线）
│           │   ├── execution/   # direct-call-runtime.ts + worker.ts + artifact-coordinator.ts
│           │   ├── maintenance/ # controller.ts（定时清理）
│           │   ├── model/       # model-gateway.ts（AI SDK Provider 适配）
│           │   ├── plugins/     # runtime.ts（插件发现/激活/迁移）
│           │   ├── policy/      # policy.ts（Policy 决策）
│           │   ├── scheduler/   # concurrency.ts（Resource Claim 冲突分析）
│           │   └── store/       # store.ts（5598 行）+ database.ts（唯一 SQLite 适配）
│           └── shared/          # codec.ts（digest/cursor/JSON）+ mutex.ts
├── packages/
│   ├── contracts/src/           # domain/errors/events/capability/ports（零业务 I/O）
│   └── plugin-sdk/src/          # LensPlugin 契约（仅类型 + 接口）
├── migrations/001-core.sql      # 全部 DDL（STRICT 表 + 状态 CHECK 约束）
├── config/lens.jsonc            # 默认配置；config/pair.json 为运行时生成
└── test/                        # 17 个 vitest 测试（含集成/合同测试）
```

### 1.2 核心模块职责与归属

| 模块 | 文件 | 职责 | 归属关系 |
|---|---|---|---|
| 入口 | `apps/lens/src/entry/node.ts` | 调 `launch()`，注册 `SIGINT`/`SIGTERM` 优雅退出（`node.ts:9-13`） | 只依赖 launch |
| 装配 | `apps/lens/src/launch.ts` | 创建 Config/Pair/EventBus/Store/Runtime 等全部对象，编排启动与关闭 | 依赖 server 全部模块（13 个 import 边） |
| HTTP 合同层 | `apps/server/src/http/server.ts` | 全部 Route、请求校验、TrustedIngress 创建、错误信封、SSE、分页 | 依赖 modules + contracts |
| Access | `apps/server/src/modules/access/*` | 客户端标识规范化（MAC/硬件 ID/浏览器指纹 → sha256 `clientId`）、pair 文件白名单（`client-identity.ts:57-84`、`pair-store.ts:76-117`） | 被 server 依赖；被 launch 实例化 |
| Config | `apps/server/src/modules/config/*` | JSONC 解析、TypeBox Schema 校验、hot/restart 字段区分、文件 watcher、digest（`runtime.ts:50-223`） | 被 launch/server/agent 依赖 |
| Store | `apps/server/src/modules/store/store.ts` | **唯一 SQLite Adapter**：全部业务命令在 `#write` 串行事务中执行，产出 `ChangedEntityRef` + `state_revision` | 被几乎所有模块依赖（最大汇聚点） |
| Context | `apps/server/src/modules/context/*` | provider-neutral 单元构建 → Override 应用 → 四层投影 → 预算计划，纯函数无 I/O（`builder.ts:163`、`projection.ts:143`） | 被 store 与 agent 依赖 |
| Agent Runtime | `apps/server/src/modules/agent/runtime.ts` | 每 Agent 互斥执行循环：BeginStep、ModelAttempt 流、Tool block 解析、Auto Review、三类 Compaction | 依赖 store/model/policy/scheduler/execution |
| Execution | `apps/server/src/modules/execution/*` | Call 准入与执行（lease/限额/资源冲突）、OS 子进程 Worker、Artifact 写入与防竞态 | 依赖 registry/scheduler/store |
| Capability | `apps/server/src/modules/capability/*` | 能力注册/校验/搜索、8 个内置能力实现（文件读写、命令、subagent 三件套等）（`core.ts:25-40`） | registry 依赖 store（类型）；core 依赖 store+worker |
| Model | `apps/server/src/modules/model/model-gateway.ts` | `provider/model` 解析、AI SDK Provider 构造、错误归一化（`model-gateway.ts:30-67`、`90-145`） | 被 agent 依赖 |
| Policy | `apps/server/src/modules/policy/policy.ts` | `ask/auto_approve/scope<=policy` 决策（`policy.ts:12-20`） | 被 agent 依赖 |
| Scheduler | `apps/server/src/modules/scheduler/concurrency.ts` | Claim 冲突、fail-closed 并发分析、分区算法（`concurrency.ts:9-91`） | 被 execution/agent 依赖 |
| Events | `apps/server/src/modules/events/event-bus.ts` | SSE 订阅/缓冲/心跳/`snapshot_required` 溢出关闭（`event-bus.ts:58-176`） | 被 store/launch 依赖 |
| Plugins | `apps/server/src/modules/plugins/runtime.ts` | 插件发现/校验/激活/migration/热替换标记（`runtime.ts:70-178`） | 被 launch 依赖 |
| Maintenance | `apps/server/src/modules/maintenance/controller.ts` | 定时 purge + Artifact GC（默认 1h）（`controller.ts:41-106`） | 被 launch 依赖 |
| Contracts | `packages/contracts/src/*` | 领域类型、错误码、Port 接口、事件类型；禁止 I/O | 被全部模块依赖 |
| Plugin SDK | `packages/plugin-sdk/src/index.ts` | `LensPlugin`/`LensPluginContext`/`AccessPortReplacementDeclaration` | 被 plugins 依赖 |

---

## 2. 运行流

### 2.1 启动流程（Mermaid）

```mermaid
flowchart TD
    A["entry/node.ts 或 entry/bun.ts 调用 launch"] --> B["ConfigRuntime.loadInitial 校验并加载 config/lens.jsonc，失败抛 CONFIG_INVALID"]
    B --> C["loadTls 读取 TLS 证书/私钥"]
    C --> D["PairStore.loadInitial 初始化 config/pair.json"]
    D --> E["创建 EventBus（instance_epoch + digest 元数据）"]
    E --> F["buildComponents"]
    F --> F1["PairStore 校验"]
    F1 --> F2["PluginRuntime.discover 扫描 plugins/ 目录"]
    F2 --> F3["openDatabase：WAL + foreign_keys + migrations/001-core.sql"]
    F3 --> F4["创建 LensStore/CapabilityRegistry/ArtifactCoordinator"]
    F4 --> F5["创建 DirectCallRuntime/AgentRuntime/MaintenanceController"]
    F5 --> F6["registerCoreCapabilities 注册 8 个内置能力"]
    F6 --> F7["plugins.activate 注册插件能力或替换 AccessPort"]
    F7 --> G["createServer 注册全部 Fastify 路由；失败则 createHealthOnlyServer"]
    G --> H["events.start 心跳 + server.listen（host, port）"]
    H --> I["store.recoverRuntime 终结遗留执行对象，失败置 RECOVERY_INCOMPLETE blocker"]
    I --> J["setAgentReadyHandler + 订阅 config/pair/plugin watcher"]
    J --> K["kick 全部 READY Agent + kick 全部 QUEUED Call"]
    K --> L["maintenance.start + readiness.mode = full"]
```

关键点：**服务先 listen，再 Recovery，再 kick**（`launch.ts:67-133`）。若 build 失败，只启动 health-only 服务并暴露 blocker code（`launch.ts:42-58`、`server.ts:698-726`）。注意 `bun.ts` 不注册信号处理，SIGINT 下不会走优雅关闭（`bun.ts:3-4`）——这是 Node/Bun 入口的行为差异（已确认）。

### 2.2 请求/任务处理：用户消息 → Agent Run → Call → Result（Mermaid）

```mermaid
sequenceDiagram
    participant C as 客户端
    participant S as Fastify Server
    participant A as Access
    participant ST as LensStore
    participant AR as AgentRuntime
    participant MG as Model Gateway
    participant DC as DirectCallRuntime
    participant EV as EventBus/SSE
    C->>S: POST /api/v1/agents/:id/messages + Idempotency-Key
    S->>A: onRequest：识别客户端 + pair 白名单校验
    A-->>S: TrustedIngress
    S->>ST: enqueueMessage（消息 + PendingMessage + READY Run，同一事务）
    ST-->>S: 202 message_id / run_id
    S->>AR: kick（agentId）
    AR->>ST: readyRunForAgent + withContextPreparationLock
    AR->>ST: beginStep（Run READY→RUNNING，Step 建为 MODEL_STREAMING）
    AR->>ST: contextBuildSource（Override→四层投影→provider-neutral prompt）
    AR->>ST: prepareAgentAttempt（Loaded Capabilities 快照为 Schema Manifest）
    AR->>MG: streamText：prompt + tools，abortSignal
    MG-->>AR: text / thinking / tool-input-start / tool-call 流
    AR->>EV: 发布 stream.delta
    AR->>ST: createStreamCall（完整 tool block → Call + Partition，同事务）
    AR->>ST: closeModelStream（Step→WAITING_CALLS，Run→WAITING，TurnGroup OPEN）
    AR->>DC: kick（callId）
    DC->>ST: startCall（QUEUED→EXECUTING，校验前置 Partition 完成）
    DC->>CAP: adapter.execute：arguments，AbortSignal
    CAP-->>DC: AdapterOutput（text/structured/artifacts）
    DC->>ST: completeCall（Call→COMPLETED，写入唯一 Result）
    DC->>ST: yieldStepIfReady（全部 Call 完成后，Result 按 call_ordinal 写回 TurnGroup）
    DC-->>AR: onAgentReady（agentId）→ kick（Run 置 READY + tool_continuation_pending）
    ST-->>EV: 提交 entity.changed（state_revision + 1）
    EV-->>C: SSE 推送
```

补充分支（已确认）：

- **Policy 分支**：`decidePolicy` 返回 `WAITING_USER`（ask/无 policy/越权）或 `WAITING_REVIEW`（auto_approve）。Auto Review 在 Call 持久化的同一事务里创建 `kind=auto_review` ModelAttempt（`store.ts:1023-1075`），再由 `#runAutoReview` 用结构化输出复核：approve→`QUEUED`，拒绝/失败→`WAITING_USER`（`agent/runtime.ts:890-973`、`store.ts:1217-1251`）。
- **验证失败 Call**：Capability 未加载/Schema 无效时仍占用原 `call_ordinal` 并创建 `QUEUED` 错误 Call，执行时立即 `failed`（`agent/runtime.ts:794-822`、`direct-call-runtime.ts:159-177`）。
- **不完整 Tool block**：只写 `attempt_tool_ordinals` 账本，不创建 Call（`store.ts:1029-1061`）。
- **重试/回退**：`provider_retry|fallback` 复制源 Attempt 的固定 Manifest/输入摘要，仅当无内容输出且无 Call 才允许（`store.ts:700-815`）；Reactive Compaction 每 Step 最多一次（`agent/runtime.ts:704-746`）。
- **Direct Call**：`POST /api/v1/calls` 幂等键校验 → `QUEUED` → 同一 `kick` 流程，但跳过 Policy/Step/Partition 归属（`server.ts:616-628`）。

### 2.3 错误处理

- 统一错误类型 `LensError`：`code/safeMessage/retryable/httpStatus/details`（`packages/contracts/src/errors.ts:92-110`），错误码枚举见 `errors.ts:1-53`。
- HTTP 层三路分类：LensError→按其状态码；Fastify validation→`SCHEMA_INVALID 400`；其余→`INTERNAL_ERROR 500`，响应信封为 `{error:{code,message,retryable,details}, correlation_id}`（`server.ts:728-757`、`server.ts:871-879`）。
- 模型错误归一化：context-limit / media-too-large / 其他（按 4xx/5xx 与 `isRetryable` 判可重试）（`model-gateway.ts:30-67`）。
- 业务失败终态：`failModelStream` 保存部分文本、取消同 Attempt 的 Auto Review、为已建 Call 的 Attempt 追加 **Side-Effect Ledger**、Run/Step→`FAILED` 并在同一事务补建 `READY` Run（`store.ts:1281-1356`、`store.ts:4827-4913`）。
- 启动/运行期 blocker：build 失败、Recovery 失败都只开 health-only 并返回 503（`launch.ts:42-58, 80-84`、`server.ts:113-146`）。

### 2.4 退出路径（Mermaid）

```mermaid
flowchart TD
    X["SIGINT / SIGTERM（node.ts:9-13）"] --> Y["launch.close"]
    Y --> Y1["停 config/pair/plugin watcher 与订阅；maintenance.stop"]
    Y1 --> Y2["server.close 停止新请求；events.stop 关闭全部 SSE"]
    Y2 --> Y3["agentRuntime.shutdown 与 directCalls.shutdown 并行：abort 全部 AbortController，等待宽限期 5s"]
    Y3 --> Y4["store.finalizeShutdown（unconfirmedAttemptIds，unconfirmedCallIds）"]
    Y4 --> Y5["未确认（in-flight）对象保留，其余 Attempt/Call/Step/Run 置 CANCELLED；EXECUTING Call 记 outcome_unknown；Automatic Compaction Run 置 FAILED（COMPACTION_FAILED）"]
    Y5 --> Y6["store.close 关闭 SQLite"]
    Y6 --> Z["process.exit（0）"]
```

顺序细节：`launch.ts:139-163`。注意 server 先停、运行时再停、Store 最后提交终态；被保留的 in-flight 对象（`unconfirmedAttemptIds`/`unconfirmedCallIds`）留待下次启动 `recoverRuntime` 处理（`store.ts:4074-4315`）。

### 2.5 异步、并发与状态机关键机制

**异步模型**（已确认）：

- Agent 执行是**微任务驱动的串行循环**：`kick` 只把 agentId 加入 `#scheduled` 并用 `queueMicrotask` 触发，每个 Agent 一个 `Mutex`，`#run` 内 `for(;;)` 消费 READY Run（`agent/runtime.ts:111-120, 521-533`）。
- 模型输出用 `for await (part of result.stream)` 增量处理；文本/思考实时发 SSE，Tool part 在**流结束后统一关闭**（`agent/runtime.ts:635-695`）。
- Call 执行是 **lease 制异步调度**：`kick` 在全局 Mutex 内做准入（instanceMax/perAdapterMax/perStepMax + Claim 冲突），成功后 `startCall` 置 `EXECUTING`，再脱离锁执行 `#execute`（`direct-call-runtime.ts:115-152, 159-227`）。
- 事件/心跳：EventBus 每订阅者独立缓冲队列 + waiter，`maxBufferedEvents/maxBufferedBytes` 超限即发 `snapshot_required` 并关闭订阅（`event-bus.ts:134-176`）。

**并发安全边界**（已确认）：

| 层级 | 机制 | 位置 |
|---|---|---|
| SQLite 写入 | 单连接 + `#writeMutex` 串行 + better-sqlite3 同步事务；`state_revision`/collection revision 同事务递增 | `store.ts:5211-5242` |
| Context 编辑/构建 | 每 Session `Mutex`（`withContextPreparationLock`） | `store.ts:602-611` |
| 模型请求 | 每 Attempt 一个 AbortController，shutdown/cancel 统一 abort | `agent/runtime.ts:122-141, 985-1000` |
| Call 准入 | lease 表 + Claim 冲突（`analysesConflict`），`QUEUED→EXECUTING` CAS 与准入在同一临界区 | `direct-call-runtime.ts:115-152`、`scheduler/concurrency.ts:9-42` |
| Call 顺序 | Partition 按生成顺序；serial partition 内唯一 Call；后置 Partition 必须等前置完成 | `store.ts:905-985, 2057-2090` |
| Result 顺序 | `yieldStepIfReady` 仅在全部 Call `COMPLETED` 后按 `call_ordinal` 追加 | `store.ts:1358-1410` |

**状态机**（已确认，CHECK 约束见 `migrations/001-core.sql:84-320`）：

- Run：`READY → RUNNING → WAITING → READY`（tool 续跑）/ `COMPLETED` / `FAILED` / `CANCELLED` / `INTERRUPTED`；`COMPACTION_FAILED` 必须显式 `retry`（`store.ts:1534-1585`）。
- Step：`MODEL_STREAMING → WAITING_CALLS → COMPLETED`，或 `FAILED/CANCELLED/INTERRUPTED`。
- ModelAttempt：`PREPARED → STREAMING → COMPLETED`，或 `FAILED/CANCELLED/INTERRUPTED`；`UNIQUE(step_id)` 保证同 Step 同时只有一个活动 Attempt（`migrations/001-core.sql:471`）。
- Call：`WAITING_REVIEW → QUEUED`（approve）或 `WAITING_USER`；`WAITING_USER → QUEUED`（approve）或 `COMPLETED`（reject/cancel）；`QUEUED → EXECUTING → COMPLETED → YIELDED`；recovery/shutdown 会把 EXECUTING 的 Call 置 `COMPLETED(outcome=interrupted/cancelled, outcome_unknown=1)`（`domain.ts:26-34`、`store.ts:2170-2213`、`store.ts:3956-4072`）。

```mermaid
flowchart LR
    A["WAITING_REVIEW"] -->|"auto review approve"| B["QUEUED"]
    A -->|"auto review 拒绝/失败/超时"| U["WAITING_USER"]
    U -->|"用户 approve"| B
    U -->|"用户 reject/cancel"| F["COMPLETED（cancelled）"]
    B -->|"startCall 分区顺序通过"| E["EXECUTING"]
    E -->|"completeCall"| C["COMPLETED（success/failed/cancelled/interrupted）"]
    C -->|"yieldStepIfReady 同 Step 全完成"| Y["YIELDED"]
    B -->|"cancel/recovery/shutdown"| F
    E -->|"cancel/recovery（outcome_unknown=true）"| F
```

---

## 3. 模块依赖

### 3.1 内部依赖图（Mermaid）

```mermaid
flowchart TD
    subgraph Entry["apps/lens 入口"]
        EN["entry/node.ts 或 bun.ts"] --> LA["launch.ts（装配器）"]
    end
    subgraph HTTP["apps/server/http"]
        HT["server.ts（Fastify 路由）"]
    end
    subgraph Modules["apps/server/modules"]
        AC["access"]
        CF["config"]
        AG["agent/runtime"]
        CA["capability（registry+core）"]
        CX["context（builder+projection）"]
        EV["events/event-bus"]
        EX["execution（direct-call+worker+artifact）"]
        MT["maintenance"]
        MG["model/model-gateway"]
        PL["plugins/runtime"]
        PO["policy"]
        SC["scheduler/concurrency"]
        ST["store"]
    end
    subgraph SharedPkgs["shared + packages"]
        SH["shared（codec+mutex）"]
        PK["packages/contracts"]
        SDK["packages/plugin-sdk"]
    end
    subgraph Ext["外部依赖"]
        F["fastify / typebox / type-provider"]
        AI["ai + @ai-sdk/openai/openai-compatible/anthropic"]
        DB["better-sqlite3"]
        J["json-canonicalize + jsonc-parser"]
    end
    LA --> HT & ST & AG & CA & CF & EV & EX & MT & PL
    HT --> AC & CF & ST & AG & CA & EV & EX & PL & CX
    AG --> CA & CF & CX & EV & EX & MG & PO & SC & ST
    ST --> CX & EV & EX & SH & PK
    CA --> ST & EX
    EX --> CA & SC & ST
    MT --> EV & EX & ST
    PL --> CA & SDK
    MG --> CF
    CX --> CF
    AC --> SH & PK
    CF --> SH & PK
    EV --> SH & PK
    PO --> PK
    SC --> PK
    HT --> F
    AG --> AI
    MG --> AI
    ST --> DB
    CF --> J
    SH --> J
```

（图按实测 108 条内部 import/export 边绘制；`packages/contracts` 被全部业务模块依赖，未逐一画线。）

### 3.2 外部依赖

| 依赖 | 用途 | 位置 |
|---|---|---|
| `fastify` + `@fastify/type-provider-typebox` + `@sinclair/typebox` | HTTP 框架、Schema/校验 | `package.json:10-17` 依赖区、`server.ts:1-9` |
| `ai` + `@ai-sdk/openai` + `@ai-sdk/openai-compatible` + `@ai-sdk/anthropic` | 模型流、工具 schema、结构化输出 | `model-gateway.ts:1-5`、`agent/runtime.ts:1-10` |
| `better-sqlite3` | 唯一 SQLite 适配（同步 API + 事务） | `store/database.ts:1-40` |
| `json-canonicalize` | 确定性 JSON 摘要 | `shared/codec.ts:1-7` |
| `jsonc-parser` | JSONC 解析 | `config/runtime.ts:1-6` |
| 开发期 | `vitest`、`tsx`、`typescript`、`eslint`、`fast-check` | `package.json:19-28` |

### 3.3 循环依赖与耦合风险

1. **无静态循环导入**：对全部 33 个文件、108 条内部边做 DFS，结果为 `NO_CYCLES`（含 `export * from` 边）。`packages/contracts` 是纯叶子层。
2. **运行期组合环（风险）**：`AgentRuntime` 直接持有 `DirectCallRuntime`（调用 `kick`），而 `DirectCallRuntime` 通过 `setAgentReadyHandler` 回调 `AgentRuntime.kick`（`launch.ts:78-80`）。静态无环，但运行期双向驱动，若今后改动须防止递归 kick。
3. **Store 上帝对象（风险）**：`store.ts` 5598 行，兼做查询、命令、Compaction 源、Snapshot、Recovery、Shutdown、分页；10 个模块直接依赖它。它是未来拆分的主要候选。
4. **Store ↔ Context 反向知识**：Store 调 Context Builder 做纯计算，而 Agent Runtime 又调 Store 的 `contextBuildSource` 间接走同一管线；Context 管线内部再依赖 `config/schema`。改动预算/投影参数会同时影响 Store 命令与模型输入，需同步改。
5. **插件信任边界**：插件在进程内 `import()` 执行，可替换 AccessPort 或注册能力，Harness 不隔离插件代码（`plugins/runtime.ts:88-129`、`plugin-sdk/src/index.ts:43-53`）；不兼容替换必须声明 deviations，否则启动失败（`plugins/runtime.ts:211-225`）。

---

## 4. 工作方式

### 4.1 核心工作模式

**请求-响应 + 事件驱动 + 后台循环的组合**（已确认）：

- HTTP 写操作立即返回 `202`（入队消息/建 Call），实际执行由 `kick` 后台驱动；`GET` 走同步读（Snapshot/分页/详情）。
- 状态变更以 **SSE 推送**（`entity.changed` + `stream.delta` + `attention.required` + `runtime.notice`）通知客户端；客户端需先用 `subscription.ready` 再读 Snapshot（事件顺序由 `state_revision` 保证）（`event-bus.ts:87-116`、`server.ts:898-930`）。
- 定时任务两类：`EventBus` 心跳（可配 `heartbeatIntervalMs`）、`MaintenanceController` 每小时清理（`maintenance/controller.ts:41-53`）。
- 外部进程：`command_run` 走 `child_process.spawn` 普通子进程，无 OS Sandbox 承诺，超时/取消/输出上限与进程树终止（`worker.ts:23-107`）。
- 扩展：启动时加载插件（见 4.5）。

### 4.2 关键数据结构

| 结构 | 说明 | 位置 |
|---|---|---|
| `TrustedIngress` | 每个请求的受信入口对象：`source/clientId/clientKind/correlationId/transport/remoteAddress` | `domain.ts:50-60` |
| `ChangedEntityRef` | 每次提交的变更清单（entity_type/entity_id/read_route/revision/change），驱动 collection revision 与 SSE | `domain.ts:62-82` |
| `Page<T>` + 游标 | keyset 分页，游标含 route/filter_digest/collection_revision/checksum | `domain.ts:94-98`、`server.ts:775-869` |
| `ConcurrencyAnalysis`/`ResourceClaim` | 每个 Call 的资源占用描述（`safe/claims/reason`） | `domain.ts:38-48` |
| `Run/Step/ModelAttempt/Call` 状态机 | SQL STRICT 表 + CHECK 约束即数据契约 | `migrations/001-core.sql:84-320` |
| `attempt_capability_schemas` | Attempt 的 Schema Manifest（冻结快照，`schema_manifest_digest`） | `store.ts:682-815`、`migrations/001-core.sql:211-219` |
| `call_partitions` | 有序并行/串行分区；`is_closed` + `completed_at` 控制执行门 | `store.ts:905-985` |
| `context_turn_groups` + `context_items` | TurnGroup（不可拆协议单元）与有序 ContextItem（message/result/artifact/compaction） | `migrations/001-core.sql:348-378` |
| `attempt_side_effect_ledgers` | 失败/取消 Attempt 已发生副作用的可见账本 | `store.ts:4827-4913` |
| `projection_decisions` | 可缓存的投影决定（best-effort 写入失败不影响业务） | `store.ts:3532-3585` |

### 4.3 状态转换边界（核心不变量）

- 每个 AgentSession 最多一个非终态 Run（`idx_one_live_run_per_session`，`migrations/001-core.sql:469`）；普通 Run 终结时若仍有 PendingMessage，同一事务补建新 `READY` Run；`COMPACTION_FAILED` 除外，须显式 retry（`store.ts:4990-4998`、`store.ts:1534-1585`）。
- 每次 Provider 请求一个独立 ModelAttempt；`initial|reactive_compaction` 使用当时 Loaded 快照，`provider_retry|fallback` 复用源 Attempt 固定 Manifest/摘要（`store.ts:700-815`）。
- Call 必须先持久化再派发（`agent/runtime.ts:794-797` 创建后 `kick`）；Result 必须按 `call_ordinal` Yield（`store.ts:1358-1410`）。
- 已提交 SQLite 状态是事实来源；RuntimeEvent/SSE/投影决策缓存不驱动业务状态（`store.ts:5211-5242` 提交后才 publish）。
- Recovery 不自动重试任何中断对象（`store.ts:3956-4072`）。

### 4.4 配置项

配置文件 `config/lens.jsonc`，Schema 见 `config/schema.ts:47-139`。热加载字段之外的 `listen/tls/database/artifacts/plugins` 为重启字段（`config/runtime.ts:29`），`active_config_digest` 只含已生效值（`runtime.ts:205-223`）。

| 分组 | 字段 | 说明 |
|---|---|---|
| 网络 | `listen.host/port`、`tls.enabled/certFile/keyFile` | 重启生效；TLS 开启缺证书直接启动失败（`runtime.ts:143-147`） |
| 存储 | `database.path`、`artifacts.directory` | 重启生效 |
| 模型 | `providers`、`modelRoles(default/compactor/auto-review)`、`providerRouting.retry/fallback` | hot；`provider/model` 引用 |
| 策略 | `policyPresets`、`defaults.policyPreset` | hot；只影响尚未判定的 Call |
| 并发 | `concurrency.instanceMax/perStepMax/perAdapterMax` | hot（`launch.ts:85-90` 订阅更新） |
| Worker | `worker.timeoutMs/outputLimitBytes` | 子进程参数 |
| Context | `contextBudget`、`contextProjection`、`compaction`、`autoReview`、`providerPromptCache` | 前两者被消费；`compaction/autoReview` 仅部分 key 被读取；`providerPromptCache` 目前仅 schema 占位（见 4.5） |
| 运维 | `historyRetention`、`snapshot`、`sse` | 清理/分页/SSE 参数；`tokenizer.mode='unavailable'` |

### 4.5 扩展点与 v1 占位（已确认/推测标注）

- **插件**：目录 `plugins/<id>/lens-plugin.json` + entry；可注册 Capability、声明并应用 SQL migration、替换 AccessPort（仅此三类，无 Route/Hook/Schema 替换实现，`plugin-sdk/src/index.ts:10-58`）。插件目录变化会标记 `pending_restart`（`plugins/runtime.ts:137-178`）。
- **Capability Definition 字段**：`adapterId`/`concurrencyAnalyzerId`/`staticEffectScope`/`defaultAssignment` 被消费（`direct-call-runtime.ts:230-247`、`registry.ts:90-98`）；`effectAnalyzerId`、`resultNormalizerId` 仅声明于 `contracts/capability.ts:21,23`，**全代码库无读取**（推测为预留）。
- **Tokenizer**：`TokenizerPort` 已定义，v1 只注入 `unavailableTokenizer`，token 阈值投影层全部跳过、预算标记 `budget_verified:false`（`projection.ts:17-28, 151-167`、`store.ts:765-769`）。
- **Provider Cache**：`provider_cache_json` 固定写 `{status:'unsupported'}`，`providerPromptCache`/`capabilityInput` 配置未被消费（`store.ts:771`；推测为 v1 占位）。
- **内置能力**：8 个（`capability_search/system_echo/workspace_file_read/workspace_file_write/command_run/subagent_create/subagent_message/subagent_broadcast`），其中 `command_run` 默认不分配给新 Agent（`defaultAssignment:'none'`）（`capability/core.ts:46-202`）。

---

## 5. 自查结果

1. **行号真实性（通过）**：报告引用的全部 `文件:行号` 均通过 `rg -n` 逐一回查确认存在，包括 `launch.ts:30/78-84/127-163`、`store.ts:519/682/879/1115/1358/3956/4074/5211`、`agent/runtime.ts:111/521/794/890`、`server.ts:113/310/616/728/898`、`migrations/001-core.sql` 各表行号等。
2. **Mermaid 语法（通过）**：5 张图（启动、消息处理时序、退出、Call 状态机、模块依赖）的节点标签全部加引号，时序消息已规避裸 ASCII 括号与特殊字符，无未闭合 subgraph/participant，箭头方向与描述一致。
3. **结论与代码一致性（通过）**：所有"已确认"结论均可在引用的代码处直接验证；标注为「推测」的仅限契约字段未使用（`effectAnalyzerId`/`resultNormalizerId`/`capabilityInput`/`providerPromptCache`）这类代码无法进一步证实其意图的项。
4. **范围合规（通过）**：未分析 `docs/` 内容；`waste/` 仅作历史标记；第三方依赖只列名与用途，未展开源码。
5. **遗留说明**：本次为只读分析，未修改任何文件；报告中提及的文档（CONTEXT.md/README）仅用于方向核对，所有结论以源码为准。

---

目标已达成（`tokensUsed: 204641`，耗时约 9 分钟）。如需下一步，我可以：把本报告落盘为 Markdown 文件（如 `analysis/architecture-report.md`），或针对某一模块（如 Store 拆分、DirectCallRuntime 准入）做更深入的专项分析。
