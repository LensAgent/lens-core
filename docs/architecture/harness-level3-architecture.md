<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# Lens Harness 三级架构

状态：实现必须遵守本文和八个分册。

本文把 [Level 2 架构](./harness-level2-architecture.md) 转换为 TypeScript 模块、HTTP 合同、SQLite 结构、事务和测试责任。Level 2 与 Level 3 冲突时，以 Level 2 为准。

## 阅读指南

| 改动 | 必读分册 |
|---|---|
| 运行时、模块、插件、启动 | [01 技术栈与模块](harness-level3/01-stack-and-module-map.md) |
| HTTP、设备白名单、TLS、SSE | [02 HTTP 与 Access](harness-level3/02-http-access-contracts.md) |
| 核心 Route 的请求、响应和分页 | [02A HTTP Route Schema](harness-level3/02a-http-route-schemas.md) |
| SQLite、表、索引、ModelAttempt、Artifact | [03 SQLite 与数据存储](harness-level3/03-sqlite-schema-and-content-store.md) |
| Task、Agent、Context、ModelAttempt | [04 Agent 与 Context](harness-level3/04-agent-context-model-runtime.md) |
| Capability、Policy、分区、Worker、Result | [05 调用、执行和 Result](harness-level3/05-invocation-execution-result.md) |
| Store Command、事务、Cancel、shutdown、Recovery | [06 事务与恢复](harness-level3/06-transactions-and-recovery.md) |
| 错误、Snapshot、事件、日志 | [07 错误与监控](harness-level3/07-errors-events-observability.md) |
| 测试、兼容、性能和发布 | [08 测试与交付](harness-level3/08-testing-and-delivery.md) |

## 1. 实现目标

- 使用 TypeScript、ESM 和严格类型检查。
- 支持 Windows 11 x64 和 Linux x64。
- Node.js 是默认运行时。
- Bun 运行同一份业务代码和协议。
- Server 使用模块化单体。
- 普通子进程执行进程类 Capability。
- SQLite WAL 保存业务事实。
- RuntimeEvent 只发送临时通知。
- 插件可以替换 Harness 模块并增加 Capability。
- Provider 通过 AI SDK 包接入，并使用 `provider/model` 引用消歧。

v1 不实现强身份认证、独立 Review 子系统、外部 Tokenizer 程序、强 Sandbox、事务审计、Content Store、SSE 事件回放或进程级单实例互斥。Auto Review 使用普通 Model Gateway 和 `kind=auto_review` ModelAttempt。

## 2. 进程与模块

```mermaid
flowchart LR
    CLIENT["Web / CLI / Extension"] --> ACCESS["Access Server"]
    ACCESS --> TASK["Task and Agent Runtime"]
    TASK --> CONTEXT["Context Engine"]
    CONTEXT --> CACHE["Provider Cache Adapter"]
    CACHE --> MODEL["Model Gateway"]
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

Plugin Runtime 可以替换图中的 Port 实现。插件也可以注册 Route、migration、UI 扩展和 Capability。插件代码与 Server 具有相同权限。

只有 Store 可以访问 SQLite。只有 Execution Runtime 可以启动普通子进程。Config Runtime 和 Plugin Runtime 可以读取各自的配置目录。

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
        plugins/
        task/
        agent/
        context/
        model/
        capability/
        policy/
        scheduler/
        execution/
        result/
        store/
        events/
        observability/
  worker-runner/
    src/
      main.ts
packages/
  contracts/
  plugin-sdk/
migrations/
test/
```

`packages/contracts` 保存只读类型、Schema、状态和错误码。它不得执行 I/O。

`packages/plugin-sdk` 保存插件清单、Hook、Port 和 Capability Definition。它不得导入 Server 的内部模块。

`entry/node.ts` 和 `entry/bun.ts` 只处理启动差异。两者必须调用同一个 `launch.ts`。

## 4. 主要执行路径

### 4.1 用户消息

1. Access Server 检查 pair 文件。
2. Store 创建 Message 和 PendingMessage。
3. Agent Runtime 启动或复用当前 Run。
4. Agent Runtime 检查是否需要 Automatic Compaction。
5. `BeginStep` 消费 PendingMessage。
6. Context Builder 应用 Override，构造预算、四层 Projection、Capability Catalog/Schema Manifest 和 Prompt 段。
7. Store 创建 `PREPARED` ModelAttempt。
8. Attempt 以 CAS 进入 `STREAMING` 后，Model Gateway 启动流式请求。

### 4.2 流式 Call

1. Model Gateway 从当前 ModelAttempt 收到完整 Tool block。
2. Call Coordinator 从 Attempt Schema Manifest 解析 Definition、Schema 和目标。
3. Policy Engine 使用当前 Policy 判定。
4. Concurrency Analyzer 生成读写资源集合。
5. Store 使用 Tool choice ordinal 创建 Call 和有序分区。`auto_approve` 在同一事务中创建第一个 Auto Review Attempt。
6. Auto Review 明确批准后，`WAITING_REVIEW` Call 才进入 `QUEUED`。
7. Partition Scheduler 按分区顺序选择 Call。
8. Instance Claim Coordinator 检查全实例执行冲突。
9. Result Pipeline 保存一个规范化 Result。
10. 全部 Call 完成后，Store 按 `call_ordinal` Yield Result，并启动 Tool continuation Step。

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
| 准备模型请求 | ModelAttempt、Schema/Prefix metadata、顺序号 | CAS 后派发 Provider |
| 完整 Tool block | Call、Policy 结果、分区、顺序号；`auto_approve` 还创建 Auto Review Attempt 和固定 input digest | 派发 Auto Review 或尝试派发队首分区 |
| 开始 Call | `QUEUED -> EXECUTING` | 调用 Adapter 或 Worker |
| 完成 Call | Result、`COMPLETED`、outcome | 推进分区 |
| Yield | Assistant/Result TurnGroup、`YIELDED`、Step 状态 | 启动下一次 Context preparation |
| Broadcast | 每个目标的 Message 和 PendingMessage | 通知目标 Agent |
| Compaction | Compaction、Preserved Segment 和 Context revision | 发布 Context 变化 |
| Reactive Compaction | Compaction、Preserved Segment、Attempt 终态和尝试标记 | 创建新 ModelAttempt |
| Recovery | Attempt/Call 中断或取消状态、Side-Effect Ledger | 开放 HTTP 和调度 |

事务内不得等待模型、Worker、网络、Compaction 或配置文件。

## 6. 分册责任

| 分册 | 固定内容 |
|---|---|
| 01 | Port、依赖方向、插件阶段、Node/Bun 和启动顺序 |
| 02/02A | pair 文件、标识 Header、HTTP Route、HTTPS、Runtime Snapshot、分页历史和 SSE |
| 03 | DDL、索引、ModelAttempt、ContextOverride、Capability 状态、Message 复制和 Artifact 文件 |
| 04 | Task、Agent、PendingMessage、Fork、Context 编辑/Projection、Prompt Cache、Compaction 和模型流 |
| 05 | Capability 发现/加载、Definition、Policy、资源冲突、分区、Worker 和 Result |
| 06 | Store Command、提交顺序、Yield、Cancel、shutdown 和 Recovery |
| 07 | LensError、RuntimeEvent、日志和待定项 |
| 08 | 合同、属性、集成、shutdown、恢复和双运行时测试 |

## 7. Level 2 规则映射

| Level 2 | 实现位置 |
|---|---|
| I1 Access 白名单 | 02、07、08 |
| I2-I3 Agent 树 | 03、04、06、08 |
| I4 Message 复制 | 03、04、06、08 |
| I5 Context、Override、Projection 与 Compaction | 03、04、06、08 |
| I6 Capability Assignment、加载与 Manifest | 01、03、04、05、06、08 |
| I7 ModelAttempt 与 Tool block | 03、04、05、06、08 |
| I8 Policy 热加载 | 01、05、06、08 |
| I9 有序分区 | 03、05、06、08 |
| I10 Result、Side-Effect Ledger 与单 Run | 03、04、05、06、08 |
| I11 状态、事件、Projection Decision 与 Cache | 01、02、03、04、07、08 |
| I12 Attempt fencing 与 Recovery | 03、04、06、07、08 |

## 8. 暂定设计

扩展 RuntimeEvent、日志接收器、日志保留、指标、Trace 和诊断正文仍是待定项。RuntimeEvent 基础字段和 Snapshot/SSE 握手已经固定。07 分册定义当前实现基线。插件不得依赖暂定接口保持长期兼容。
