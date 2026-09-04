<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# Lens Harness 三级架构

状态：实现设计参考，不是当前执行基线。实际执行行为以项目源码、migration、配置、脚本和可复核运行结果为准。

本文把 [Level 2 架构](./harness-level2-architecture.md) 中的设计意图映射为 TypeScript 模块、HTTP 合同、SQLite 结构、事务和测试责任。本文不建立当前实现优先级；与项目代码冲突时，以项目代码为根，并将差异视为文档偏差。

## 阅读指南

| 改动 | 必读分册 |
|---|---|
| 运行时、模块、Adapter、启动 | [01 技术栈与模块](harness-level3/01-stack-and-module-map.md) |
| HTTP、设备白名单、TLS、SSE | [02 HTTP 与 Access](harness-level3/02-http-access-contracts.md) |
| 核心 Route 的请求、响应和分页 | [02A HTTP Route Schema](harness-level3/02a-http-route-schemas.md) |
| SQLite、表、索引、ModelAttempt、Artifact | [03 SQLite 与数据存储](harness-level3/03-sqlite-schema-and-content-store.md) |
| Task、Agent、Context、ModelAttempt | [04 Agent 与 Context](harness-level3/04-agent-context-model-runtime.md) |
| Capability、Policy、分区、Worker、Result | [05 调用、执行和 Result](harness-level3/05-invocation-execution-result.md) |
| Store Command、事务、Cancel、shutdown、Recovery | [06 事务与恢复](harness-level3/06-transactions-and-recovery.md) |
| 错误、Snapshot、事件、日志 | [07 错误与监控](harness-level3/07-errors-events-observability.md) |
| 测试、兼容、性能和发布 | [08 测试与交付](harness-level3/08-testing-and-delivery.md) |
| 文件变更记录、Revert、Artifact diff/压缩存储决策 | [09 文件变更记录与 Revert 的存储决策](harness-level3/09-file-snapshot-storage-decision.md) |

## 1. 实现目标

- 使用 TypeScript、ESM 和严格类型检查。
- v1 声明支持 Windows、Linux 和 macOS；当前验收目标是 Windows 11 x64、Linux x64、macOS `darwin-x64` 和 `darwin-arm64`。
- Node.js 是默认运行时。
- Bun 运行同一份业务代码和协议。
- Server 使用模块化单体。
- 普通子进程执行进程类 Capability。
- SQLite WAL 保存业务事实。
- RuntimeEvent 只发送临时通知。
- v1 只加载仓库内的核心 Adapter 和 Capability。插件属于 v2+ 候选能力。
- Provider Adapter 通过 AI SDK 包接入，并使用 `provider/model` 引用消歧；Kernel 只依赖 SDK 无关的 Model Gateway Port。
- Lens 使用 Kernel、versioned Port、AdapterManifest 和可替换 Strategy。Kernel 不导入具体 Provider、MCP、LSP 或 Worker SDK。
- 版本化 Model Harness Profile 定义 Provider-neutral 模型行为合同。Profile 不属于 input-only Frozen Sampling Round。
- Provider Adapter wire 兼容与模型对 Profile 的行为兼容分别声明和验证。
- Runtime 为每个目标 Profile 生成不可变 Prepared Model Attempt 和 Processed Context。
- Cache Planner 只生成 metadata-only Prefix Manifest、Provider-visible fingerprint、stability/barrier/divergence 诊断和 breakpoint 计划。当前架构不应用 Provider wire hints。
- Agent IR、User Intent Ledger、Evidence、Progress Guard、Verification、Capability Virtualization、Worktree/Write Lease 和 AgentOps 必须是带来源的派生视图或现有状态机扩展，不能建立隐藏事实层。

当前架构不实现 Event Sourcing、强身份认证、独立 Review 子系统、外部 Tokenizer 程序、Plugin Runtime、Plugin SDK、`Context Build Hook`、强 Sandbox、事务审计、Content Store、隐藏 Memory、新 Agent 实体、内容类型压缩、正文 `Volatility Detector`、Provider wire cache hint、in-flight exact resume、SSE 事件回放、进程级单实例互斥或 Agent/Harness 集中控制平台。Auto Review 属于 Policy Runtime。它不创建 ModelAttempt，也不保存模型调用记录。

## 2. 进程与模块

```mermaid
flowchart LR
    CLIENT["Web / CLI / Extension"] --> ACCESS["Access Server"]
    ACCESS --> TASK["Task and Agent Runtime"]
    TASK --> ROUND["Frozen Sampling Round\ninput only"]
    ROUND --> PREPARE["Prepared Model Attempt"]
    PREPARE --> CONTEXT["Processed Context\nStrategy + source map"]
    PREPARE --> TOOLS["Tool Materialization"]
    CONTEXT --> COMPILER["Model Compiler"]
    TOOLS --> COMPILER
    COMPILER --> CACHE["Cache Planner\nmetadata only"]
    CACHE --> MODEL["Model Gateway"]
    MODEL --> PROVIDER["Provider Adapter"]
    MODEL --> CALLS["Call Coordinator"]
    CALLS --> POLICY["Policy Engine"]
    CALLS --> PARTITION["Partition Scheduler"]
    PARTITION --> EXECUTION["Execution Runtime"]
    EXECUTION --> WORKER["Worker Process"]
    EXECUTION --> RESULT["Result Pipeline"]
    TASK --> STORE["Store Actor"]
    CALLS --> STORE
    RESULT --> STORE
    STORE --> SQLITE["SQLite WAL"]
    STORE --> EVENTS["RuntimeEvent Bus"]
```

只有 Store 可以访问 SQLite。只有 Execution Runtime 可以启动普通子进程。Config Runtime 只能读取配置目录。

## 3. 代码组织

```text
apps/
  lens/
    src/
      entry/
        node.ts
        bun.ts
      launch.ts
  server/
    src/
      bootstrap/
      modules/
        access/
        config/
        agent/
        context/
        model/
        capability/
        policy/
        scheduler/
        execution/
        store/
        events/
        maintenance/
        observability/
  worker-runner/
    src/
      main.ts
packages/
  contracts/
migrations/
test/
```

`packages/contracts` 保存只读类型、Schema、状态和错误码。它不得执行 I/O。

`entry/node.ts` 和 `entry/bun.ts` 只处理启动差异。两者必须调用同一个 `launch.ts`。

## 4. 主要执行路径

### 4.1 用户消息

1. Access Server 检查 pair 文件。
2. Store 创建 Message 和 PendingMessage。
3. Agent Runtime 启动或复用当前 Run。
4. Agent Runtime 固定 Full Context 来源和当前 Work Context Snapshot。
5. `BeginStep` 消费 PendingMessage。
6. Context Builder 构造 RequestContextFrame，每次请求先计算 token estimate；只有超阈值才在 Work Context 上按顺序执行本地 Tool Result Budget、`snip`、`microcompact` 和可选 Context Collapse，然后再次 estimate。
7. 本地处理后仍超阈值时，Context Engine 通过 LLM Compaction 追加 Full Context、递增 Context revision，并从新的 Full Context 重建 Work Context；通过阈值后才创建 input-only Frozen Sampling Round。
8. Profile resolver 选择目标 Model Harness Profile。Runtime 从 Work Context 执行 Context Strategy，封存 Processed Context，并从固定来源编译 Agent IR。
9. Runtime 按 Manifest canonical order 执行 Tool Materialization。Model Compiler 从 Agent IR、Processed Context、Tool Materialization、Profile 和 sampling settings 冻结 Provider Request。
10. Cache Planner 生成 Prefix Manifest、Provider-visible fingerprint、stability/barrier/divergence 和 breakpoint 计划，并记录 `hints_applied=false`。
11. Store 只保存 source kind/digest、Agent IR digest、Profile ID/version/digest、Full/Work Context digest、Projection、Budget、Strategy、Tool order、Request digest、Prefix 和 Cache metadata，并创建 `PREPARED` ModelAttempt。完整 Frozen Sampling Round、Agent IR、Profile、Work Context、Processed Context、Provider Request 和 Prepared Model Attempt 只保留在当前进程。
12. Attempt 以 CAS 进入 `state=RUNNING` 后，Model Gateway 通过独立 Provider Adapter 启动流式请求；SQLite 旧的 `STREAMING` 只作为兼容写列。

### 4.2 流式 Call

1. Model Gateway 从当前 ModelAttempt 收到完整 Tool block。
2. Call Coordinator 从 Attempt Schema Manifest 解析 Definition、Schema 和目标。
3. Policy Engine 使用当前 Policy 判定。
4. Concurrency Analyzer 生成读写资源集合。
5. Store 使用 Tool choice ordinal 创建 Call 和有序分区。`auto_approve` Call 从 `state=WAITING`、`wait_reason=policy_review` 开始。
6. Policy Runtime 完成 Auto Review 后，Store 只保存 `auto_review_passed`。明确批准的 Call 才进入 `QUEUED`。
7. Partition Scheduler 按分区顺序选择 Call。
8. Instance Claim Coordinator 检查全实例执行冲突。
9. Result Pipeline 为成功或普通失败保存一个规范化 Result。单个 Call 失败不终结 Run。
10. 本 Step 全部 Call 进入 `state=TERMINAL` 并拥有 Result 后，Store 按 `call_ordinal` 整批 Yield Result、设置 `yielded_at`，并启动 Tool continuation Step。

### 4.3 Subagent

1. Agent 调用 `subagent_create`。
2. Context Engine 执行 `full`、带 Preserved Segment 的 `compact` 或 `none` Fork。
3. Store 创建 Subagent、Session 和 Context。
4. Child 使用独立 Run。
5. Parent 与 Child 通过复制后的 PendingMessage 通信。

## 5. 事务边界

| 动作 | 事务内 | 提交后 |
|---|---|---|
| 用户消息 | Message、PendingMessage、顺序号 | 调度 Agent |
| 准备模型请求 | ModelAttempt、Full/Work Context source、Round/source、Profile、Projection、Budget、Strategy、Tool order、Request、Prefix/Cache metadata、顺序号 | CAS 后派发 Provider |
| 完整 Tool block | Call、Policy 结果、分区和顺序号 | 派发进程内 Auto Review 或尝试派发队首分区 |
| 开始 Call | `QUEUED -> RUNNING` | 调用 Adapter 或 Worker |
| 完成 Call | Result、`TERMINAL`、outcome | 推进分区 |
| Yield | Assistant/Result TurnGroup、`yielded_at`、Step 状态 | 启动下一次 Context preparation |
| Broadcast | 每个目标的 Message 和 PendingMessage | 通知目标 Agent |
| Compaction | Full Context 中的 Compaction、Preserved Segment 和 Context revision；失效旧 Work Context | 发布 Context 变化并重建 Work Context |
| Reactive Compaction | Full Context 中的 Compaction、Preserved Segment、Attempt 终态和尝试标记 | 重建 Work Context 并创建新 ModelAttempt |
| Recovery | Attempt/Call 中断或取消状态、Side-Effect Ledger | 开放 HTTP 和调度 |

事务内不得等待模型、Worker、网络、Compaction 或配置文件。

## 6. 分册责任

| 分册 | 固定内容 |
|---|---|
| 01 | Kernel/Port/Adapter/Strategy、AdapterManifest、Agent IR、Model Harness Profile、Provider 兼容边界、v1 扩展边界、Node/Bun 和启动顺序 |
| 02/02A | pair 文件、标识 Header、HTTP Route、HTTPS、Runtime Snapshot、分页历史和 SSE |
| 03 | DDL、索引、ModelAttempt preparation digest、Profile/Cache metadata、ContextOverride、Capability 状态、Message 复制和 Artifact 文件 |
| 04 | Task、Agent、PendingMessage、Fork、Context Source View、Processed Context、Strategy、Profile、Cache Planner、Compaction 和模型流 |
| 05 | Capability 发现/加载、Definition、Policy、资源冲突、分区、Worker 和 Result |
| 06 | Store Command、提交顺序、Yield、Cancel、shutdown 和 Recovery |
| 07 | LensError、RuntimeEvent、preparation/Evidence/AgentOps 日志和待定项 |
| 08 | Contract、Conformance、Golden IR/Request、Differential Benchmark、集成、shutdown、恢复和双运行时测试 |

## 7. Level 2 规则映射

| Level 2 | 实现位置 |
|---|---|
| I1 Access 白名单 | 02、07、08 |
| I2-I3 Agent 树 | 03、04、06、08 |
| I4 Message 复制 | 03、04、06、08 |
| I5 Context、Override、Processed Context、Strategy 与 Compaction | 03、04、06、08 |
| I6 Capability Assignment、加载与 Manifest | 01、03、04、05、06、08 |
| I7 Frozen Sampling Round、Prepared Model Attempt、ModelAttempt 与 Tool block | 01、03、04、05、06、08 |
| I8 Policy 热加载 | 01、05、06、08 |
| I9 有序分区 | 03、05、06、08 |
| I10 Result、整批 Yield、Side-Effect Ledger 与单 Run | 03、04、05、06、08 |
| I11 Canonical State、Agent IR/Evidence、Processed Context、事件与 Cache | 01、02、03、04、06、07、08 |
| I12 Attempt fencing 与 Recovery | 03、04、06、07、08 |
| I13 完整前端 HTTP、CAS、分页与诊断安全边界 | 02、02A、03、06、07、08 |
| I14 派生 OpenAPI 与有界本地可观测性 | 01、02、02A、07、08 |

## 8. 扩展准入

扩展 RuntimeEvent、外部日志接收器、外部指标协议、Trace Exporter、采样、OTLP 和诊断正文仍是待定项。RuntimeEvent 基础字段、Snapshot/SSE 握手、轮转 JSONL、Prometheus 0.0.4 Route 和有界进程内 HTTP Trace 是本文记录的设计参考。当前实现仍以项目代码为根。

Agent IR、Context Object、User Intent Ledger、Evidence、Progress Guard、Checkpoint、Verification Contract、Completion Gate、Capability Virtualization、Worktree/Write Lease、AgentOps、ACP/A2A/AG-UI Adapter 和 Remote Execution 都使用统一架构，不按发布版本分组。08 分册定义它们的 Conformance Test 和 Differential Benchmark 门槛。扩展不得破坏 I1-I14，也不得建立隐藏 Memory、集中控制平面、新 Agent 实体或第二套状态机。
