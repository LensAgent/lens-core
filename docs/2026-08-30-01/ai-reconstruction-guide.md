# AI 重构基线包

## 目的与边界

本目录不是产品架构提案，也不是“根据 Architecture 想象的目标设计”。它是 AI 对 Git `016af7f6d29df3360ead85427ebfbac429326b74` 进行等价重写、分层改造或替换实现时必须读取的当前行为基线。

这套材料支持 **在该 Git revision 可访问时** 的完整重写：AI 使用源索引校验输入版本，直接读取带哈希的 TypeScript、SQL、proto 和配置合同，然后以工作流和不变量避免遗漏跨模块语义。它不是源代码备份；不能只凭这几份文档逐字恢复 `store.ts` 的 SQL 或 `runtime.ts` 的所有分支。对该类精确行为，原始源文件和 migration 是唯一权威。

## 使用协议

AI 在生成任何重构设计、替换文件或迁移代码前必须按下列顺序执行。

1. 读取 `ai-reconstruction-source-index.json`，确认目标 checkout 的 `revision`、文件数和所触及文件的 SHA-256 一致。
2. 读取 `package.json`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`tsconfig*.json`、`eslint.config.js`，保留当前 Node/TypeScript/ESM 与脚本合同。
3. 先读取 `packages/contracts/src/`，再读取 `ai-reconstruction-config-schema.json` 与 `proto/executor.proto`。禁止从 HTTP handler 或 Adapter 反推 contracts。
4. 读取 `ai-reconstruction-migration-catalog.json` 和所有列出的 `migrations/*.sql`。DDL、FK、CHECK、trigger、index 以及 migration 顺序必须从 SQL 复写，不能从 Markdown 摘要复写。
5. 读取 `apps/lens/src/launch.ts`、`apps/server/src/http/server.ts`、`runtime-manager.ts`、`store.ts`、`agent/runtime.ts`、`direct-call-runtime.ts`、`event-bus.ts`，再按 `ai-reconstruction-module-graph.json` 追踪依赖。
6. 对要替换的任意路径，先在 `ai-reconstruction-core-symbols.json` 或 module graph 中定位符号与调用方；然后用本文档和 `ai-reconstruction-workflows.md` 检查所涉及流程与不变量。
7. 每个实现切片完成后，比较 API、SQLite、状态转换、事件、错误和外部协议。类型通过不证明行为等价。

## 产物目录

| 文件 | AI 用途 | 权威级别 |
| --- | --- | --- |
| `ai-reconstruction-source-index.json` | 101 个输入文件的路径、范围、行数、字节数和 SHA-256。 | 版本与完整性索引；文件正文仍为权威。 |
| `ai-reconstruction-module-graph.json` | 74 个生产 TypeScript 模块的静态 import、export 和方法行号。 | 导航索引；不替代函数体。 |
| `ai-reconstruction-core-symbols.json` | 启动、HTTP、Project、Store、Agent、Direct Call、EventBus 七个核心文件的细粒度符号表。 | 导航索引。 |
| `ai-reconstruction-route-catalog.json` | 118 条 Fastify route 声明的 method/path/source line；动态模板路由保留模板标记。 | HTTP surface 索引；TypeBox Schema 和 handler 正文仍为权威。 |
| `ai-reconstruction-migration-catalog.json` | 14 个 SQL 文件、DDL 操作行号和 `openDatabase()` 的应用顺序。 | 数据库重建索引；SQL 正文为权威。 |
| `ai-reconstruction-config-schema.json` | 从当前 `HarnessConfigSchema` 原样导出的 TypeBox JSON Schema。 | 配置线缆合同快照。 |
| `ai-reconstruction-executor-protocol.json` | 14 个 gRPC RPC 的请求、响应和 proto 行号。 | Executor surface 索引；`proto/executor.proto` 为权威。 |
| `ai-reconstruction-test-index.json` | 7 个当前 `.test.ts` 文件的路径、行数和 SHA-256。 | 回归证据索引；不能取代源码、contracts 或 migration。 |
| `ai-reconstruction-workflows.md` | 按运行时路径展开的输入、事务、状态和副作用流程。 | 行为复写清单。 |
| `ai-reconstruction-invariants.md` | 不可被分层/重构改变的所有权、顺序和失败语义。 | 重构验收约束。 |
| `current-code-architecture-evidence.md` | 图形与索引的来源说明、模块清单和运行时缺口。 | 人机共读导航。 |
| `lens-core-current-architecture.html` | 可交互的结构图、源文件定位和四个聚焦视图。 | 拓扑辅助，不替代文字合同。 |

## 复写目标

以下目标默认必须同时满足；若新设计有意改变其中任一条，应把它写成显式产品/迁移决策，而不是隐含在重构中。

- TypeScript strict ESM；Node 是默认运行时，Bun 走同一业务启动路径。
- `packages/contracts` 无 I/O，Kernel 通过 Port 与 Adapter 通信。
- Store 是唯一 SQLite Adapter；SQLite 的已提交状态是业务事实源。
- Access 是 `TrustedIngress` 的唯一创建点；pair 文件是设备 allowlist，不是登录认证。
- Project 是运行时隔离粒度；共享物理 Store/SQLite 不等于共享 Project 查询视图、事件或 Capability 状态。
- 每个 Provider 请求有独立 ModelAttempt；每个 Call 至多有一个规范化 Result。
- Tool ordinal、Call partition、Result yield 和 state revision 都是可观察的顺序合同。
- Store transaction 不能等待网络、Provider、Worker、MCP、LSP、Compaction 或大文件 I/O。
- RuntimeEvent、SSE、logs、metrics、trace、cache metadata 与可选 event log 均不能反向驱动业务状态。

逐条来源与失败语义见 `ai-reconstruction-invariants.md`。

## 实施依赖顺序

该顺序是依赖收敛顺序，不是团队/目录组织建议。

1. **基础合同与值对象**：contracts、错误码、稳定 ID/digest/codec、Adapter Manifest、TypeBox config Schema、Executor proto。
2. **持久化内核**：database pragma、全部 migration、LensStore transaction wrapper、state/collection revision、project-scoped Store view、恢复与分页 cursor。
3. **进程生命周期**：ConfigRuntime、PairStore、ProjectRegistry、EventBus、日志/指标、ProjectRuntimeManager 的共享资源构建与 shutdown。
4. **Access Server**：Fastify 生命周期、client identity、TrustedIngress、Project AsyncLocalStorage、HTTP wire Schema、OpenAPI、Snapshot/SSE。
5. **Project Kernel**：CapabilityRegistry、core/MCP/LSP/Executor Adapter、Policy、concurrency、DirectCallRuntime、Artifact/Result。
6. **Agent Kernel**：Context source/projection/token estimate、Agent IR、Prompt/Model profile/compiler/cache planner、ModelGateway、AgentRuntime、compaction/retry/PTC。
7. **操作性模块**：maintenance、content store、event log、observability、worker runner 与 standalone Executor。

不得为了先让 HTTP route 返回成功而跳过 2、3 或 5；那会得到可响应但不等价的服务。

## 核心所有权图（文字版）

```text
launch()
  owns process config / pair / project registry / EventBus / ExecutorClient
  owns ProjectRuntimeManager
    lazily owns shared SQLite -> LensStore -> ArtifactCoordinator + ContentAddressedStore
    lazily owns shared LspClientPool + MaintenanceController
    per Project builds ProjectScoped Store + CapabilityRegistry
      -> DirectCallRuntime + AgentRuntime + ProjectScopedEventBus

Fastify onRequest
  PairStore authorize -> ProjectRuntimeManager.get(project_id)
  -> AsyncLocalStorage(BuiltComponents) -> route handler

route / AgentRuntime / DirectCallRuntime
  -> LensStore command transaction -> committed revision
  -> ProjectScopedEventBus -> EventBus -> SSE notification
```

关键证据：`apps/lens/src/launch.ts:38-207`、`apps/server/src/http/server.ts:433-519`、`apps/server/src/modules/project/runtime-manager.ts:58-198`、`apps/server/src/modules/store/store.ts:9594-9668`。

## 真实外部边界

| 边界 | 输入/协议 | 复写时不得改变的职责 |
| --- | --- | --- |
| HTTP/HTTPS Access | Fastify + TypeBox + pair identity header | 认证/授权、Project 上下文、API Schema、Snapshot/SSE。 |
| SQLite | `better-sqlite3`、WAL、migration 001–013 | 唯一业务事实持久化和 CAS/transaction 边界。 |
| Model Provider | AI SDK stream，`provider/model` | Provider mapping、流事件规范化、取消与 usage 映射。 |
| MCP | Stateless Streamable HTTP，MCP 2026-07-28 | discovery/tool call、协议 header、Result/elicitation continuation。 |
| LSP | 本地 stdio JSON-RPC 子进程 | Workspace containment、initialize/shutdown/cancel、frame 限制。 |
| Executor | gRPC，`proto/executor.proto` | 文件/Git/命令/搜索的外部执行与 workspace path 验证。 |
| Worker Runner | framed stdin/stdout + ordinary OS child process | 命令执行、输出限制、artifact 收集；不是 OS sandbox。 |
| Artifact filesystem | content-addressed files + Store metadata | 文件生命周期与 Result/Artifact 关系。 |

## 不能由静态资料证明的事项

本基线可以完整定位实现合同，但没有在本次生成中实际调用下列依赖：真实 Provider、MCP server、LSP server、Executor TLS/非 loopback、Worker 取消树、文件清理失败、SSE 断线重连。AI 在改动这些边界后必须启动相应进程做集成验证，不能把本文件的源码分析标成运行时证据。
