<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# Lens Harness 三级架构

状态：后端实现必须遵守本文。

本文说明一级模块和二级约束分别由哪些 TypeScript 组件、协议、数据表和事务实现。本文从 HTTP Server 开始，不定义 Web UI、CLI 或浏览器扩展界面。

二级架构规定系统行为和安全要求。三级架构规定实现方法。两者冲突时，以二级架构为准。

## 阅读指南

三级架构说明如何用代码、协议、数据库和测试实现二级约束。阅读前，读者应先理解二级架构定义的状态、来源、快照、Result 和恢复规则。

建议按以下顺序阅读：

1. 先读本篇的进程组成、代码组织和主要执行顺序。
2. 再读 `01` 和 `02`，确认运行时模块和 HTTP/Access 接口。
3. 再读 `03` 和 `04`，确认 Store、Content、Agent、Context 和 Model Runtime。
4. 再读 `05` 和 `06`，按 Call、Result、事务和恢复顺序核对实现。
5. 最后读 `07` 和 `08`，检查错误、监控、测试和发布条件。

| 术语 | 三级文档中的阅读重点 |
|---|---|
| Port | 模块之间允许调用的 TypeScript 接口。Port 必须保持二级架构定义的行为。 |
| Store Command | 在 SQLite 事务内提交业务状态变更的命令。 |
| Worker | 系统为每个 Call 临时启动的受限子进程。Worker 不得持有数据库连接或可复用凭据。 |
| Snapshot | 客户端读取的 SQLite 已提交状态。内存事件只提示客户端重新读取。 |

## 1. 实现目标

按以下顺序取舍：

1. 保证只有获准的数据和代码可以通过各模块接口，并保证事务要么全部提交，要么全部回滚。
2. 减少持久写入，并减少一次业务变更产生的磁盘写入量。
3. 降低常驻内存和后台活动。
4. 保持 HTTP、SSE 和 Agent 循环的稳定延迟。
5. 让用户可以用 TypeScript 修改 Capability 和插件。

关键实现决策：

| 领域 | 决策 |
|---|---|
| 运行时 | Node.js 24 LTS 或受支持的 Bun，TypeScript strict，ESM |
| 目标平台 | Windows 11 v1，其他平台通过后续 Sandbox Adapter 支持 |
| HTTP | Node 与 Bun 共用 Fastify、TypeBox Schema 和 Ajv 校验 |
| 数据库 | Node 与 Bun 共用 `better-sqlite3`、SQLite WAL 和单连接 FIFO Store Command 队列 |
| SQL | 原生 migration 和显式查询，不使用 ORM |
| 内容 | SHA-256 去重，小正文 inline，大正文写不可变文件 |
| 插件 | TypeScript Plugin SDK，独立 OS 进程执行，不在 Server 中动态加载 |
| Sandbox | 小型原生 `lens-sandbox-host`，Restricted Token、Job Object 和 AppContainer |
| 日志 | Pino 脱敏输出，默认不写本地普通日志文件 |
| 测试 | Vitest、fast-check、Node/Bun 兼容测试、临时 SQLite 和故障注入 |

具体库是 v1 的默认实现，不是必须固定的架构决策。[01 技术栈与模块](harness-level3/01-stack-and-module-map.md)说明选型理由、替代成本和切换条件。

Lens 采用与 Pi 相同的“共享核心加双入口”方式。Node 和 Bun 运行同一份业务代码。两个薄入口只处理启动、打包和运行时诊断。Lens 不使用 Runtime Adapter。

SQLite 默认使用 `synchronous=NORMAL`。该设置可以防止进程崩溃破坏数据库。突然断电仍可能丢失最近事务。如需在突然断电时也保留最近事务，可以切换 `FULL`。该切换不得改变事务行为。

## 2. 进程与组件

### 2.1 Server 和 Worker 进程

`lens.exe` Server 模式是唯一长期运行的应用进程。Node 和 Bun 使用同一份业务代码。系统按需为每个 Call 启动独立的 `lens.exe --internal-worker`。

```mermaid
flowchart LR
    CLIENT["HTTP Client"] --> SERVER["Fastify Server"]
    SERVER --> ACCESS["Access Module"]
    ACCESS --> CORE["lens.exe Server 模式<br>Node.js 或 Bun"]
    CORE --> WORKER["lens.exe --internal-worker<br>每个 Call 独立启动"]
```

Call 结束后，系统立即销毁 Worker。Worker 不得持有数据库连接、Session、可复用凭据或 Server 模块引用。v1 不使用 Worker 池。

### 2.2 请求的主要执行顺序

Server 内部通过 TypeScript Port 连接模块。Agent 先生成 Model Request。模型输出随后交给 Invocation 和 Result 模块处理。

```mermaid
flowchart LR
    ACCESS["Access"] --> AGENT["Agent"]
    AGENT --> CONTEXT["Context"]
    CONTEXT --> MODEL["Model"]
    MODEL --> AGENT
    AGENT -->|"source=llm"| INVOKE["Invocation"]
    INVOKE --> EXEC["Execution"]
    EXEC --> RESULT["Result"]
    RESULT --> CONTEXT
```

用户发起的 Direct Call 从 Access 直接进入 Invocation，并使用 `source=user`。Invocation 通过 Registry 读取 Definition、Schema 和配置快照。Execution 负责连接 Worker、Remote Provider、MCP 或 LSP。

### 2.3 提交状态和发送通知

普通模块不得直接导入 SQLite。只有 Store 可以访问 `better-sqlite3`。Store 必须先提交状态事务，再发布内存事件。

```mermaid
flowchart LR
    MODULES["Server Modules"] --> STORE["Store Actor<br>FIFO Commands · one SQLite connection"]
    STORE --> SQLITE["SQLite WAL"]
    STORE --> CONTENT["Content Store"]
    STORE --> EVENTS["In-memory Event Bus"]
    EVENTS --> SERVER["Fastify Server"]
```

内存事件只用于降低 UI 延迟。如果事件丢失，客户端必须重新读取 Snapshot。Remote Provider、MCP、LSP 和不可信插件都不能决定系统的已提交状态。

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
      main.ts
      bootstrap/
      modules/
        access/
        registry/
        agent/
        context/
        model/
        invocation/
        execution/
        result/
        store/
        content/
        events/
  worker-runner/
    src/
      main.ts
packages/
  contracts/
  plugin-sdk/
migrations/
test/
  contract/
  integration/
  recovery/
  security/
```

`packages/contracts` 只包含 TypeBox Schema、标识符类型、状态枚举和错误码。它不得执行 I/O。`packages/plugin-sdk` 只定义 Worker 协议和插件辅助类型。

两个发布入口都调用共享 `launch.ts`。`launch.ts` 根据启动参数进入 Server 或 Worker 模式。Server 模块通过 TypeScript Port 调用其他模块。只有 `store` 可以导入 `better-sqlite3`。只有 `execution` 可以创建 Worker 或访问 OS keystore。只有 `entry/node.ts` 和 `entry/bun.ts` 可以引用运行时专用的启动或打包 API。

## 4. 主要请求及其事务

| 请求 | 入口 | 处理结果 | 提交事务 |
|---|---|---|---|
| 用户消息 | `POST /api/v1/agents/:id/messages` | Agent Run | `EnqueuePendingMessage` |
| Model Step | Scheduler | Model Gateway | `BeginStep`、`CommitModelOutput` |
| LLM Call | Model Output | Execution Runtime | `CommitModelOutput`、执行前检查、Start、Complete |
| Direct Call | `POST /api/v1/calls` | Direct Result | `CreateDirectCall`、Start、Complete |
| Include | `POST /api/v1/results/:id/include` | Context | `IncludeResult` |
| Subagent | Capability 或 Direct API | 独立 Child | `CreateSubagent`、`EnqueuePendingMessage` |
| Recovery | Server 启动 | 可以派发新工作的状态 | 两个 Recovery 事务和 Approval 到期处理 |

所有写请求必须先保存 Content，再提交 Store Command。Store Command 成功后，系统才发布内存事件。客户端断线后必须重新读取 Snapshot。

## 5. 分册

| 分册 | 内容 |
|---|---|
| [01 技术栈与模块](harness-level3/01-stack-and-module-map.md) | 依赖选择、模块端口、启动和关闭 |
| [02 HTTP 与 Access](harness-level3/02-http-access-contracts.md) | 路由、认证、Cookie、Token、SSE、请求保护 |
| [03 SQLite 与 Content](harness-level3/03-sqlite-schema-and-content-store.md) | DDL、索引、CAS、去重、审计约束 |
| [04 Agent 与 Context](harness-level3/04-agent-context-model-runtime.md) | Scheduler、Run、Step、Subagent、Prompt、Model route |
| [05 调用、执行和 Result](harness-level3/05-invocation-execution-result.md) | 执行前检查、Review、Worker、Credential Broker、Result 处理 |
| [06 事务与恢复](harness-level3/06-transactions-and-recovery.md) | 22 个事务、Finalizer、恢复顺序和竞争 |
| [07 错误与监控](harness-level3/07-errors-events-observability.md) | 错误码、Snapshot、内存事件、日志和指标 |
| [08 测试与交付](harness-level3/08-testing-and-delivery.md) | A1-A13、性能预算、故障注入和发布条件 |

## 6. 每项固定规则在哪里实现

| 二级架构中的固定规则 | 三级实现位置 |
|---|---|
| I1 可信来源 | 02、05 |
| I2 Policy 与 Review | 05、06 |
| I3 Result 信任 | 03、05 |
| I4 PendingMessage | 04、06 |
| I5 Call 在同一事务中结束 | 03、06 |
| I6 Cancel 与 Recovery | 06、07 |
| I7 凭据与主动内容 | 02、05 |
| I8 配置快照 | 03、04、06 |
| I9 Subagent 限制 | 04、06 |
| I10 去重与 Compaction | 03、04 |
| I11 安全审计 | 02、03、06、07 |

## 7. 三级架构固定的内容

三级架构固定以下实现内容：

- TypeScript 模块接口和依赖方向。
- Node/Bun 共享核心、双入口和兼容约束。
- HTTP 路由、Schema、错误码和认证行为。
- SQLite 表、索引、约束和 migration 规则。
- 22 个 DomainStoreCommand 的前置条件，以及每个命令必须在同一事务中提交的变更。
- Scheduler、Model、Worker、Result 和 Recovery 的调用顺序。
- A1-A13 的自动化测试责任。

三级架构不固定 Provider SDK、Windows 之外的 Sandbox Adapter、前端状态管理或界面设计。这些实现必须遵守本文定义的 Port。
