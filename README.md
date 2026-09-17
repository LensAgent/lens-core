<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R5 V4 -->

# lens-core

`lens-core` 是 Lens Harness 的 Kernel/Server 后端仓库。它在单台设备上为一个用户管理 Task、Agent、Context、模型调用、Capability、Result、持久化和恢复。客户端通过 HTTP API 使用这些能力。

> **状态：v1 核心实现基线。** 当前执行行为以项目源码、`src/store/schema.ts`、配置、脚本和可复核运行结果为准，以项目代码为根。当前早期开发版本直接创建新 Schema，不包含兼容或 migration 路径。`docs/architecture/` 记录设计意图和验收参考，不是执行基线。

## 仓库结构与 Executor 的关系

本仓库就是 Kernel/Server 本身，仓库根目录直接是一个可安装、构建、运行的 Node.js 项目。Executor——文件、终端、Git 和搜索 Capability 的唯一校验边界——是完全独立的仓库 [`lens-remote-executor`](https://github.com/LensAgent/lens-remote-executor)：两个仓库没有共享代码、没有共享依赖、没有共享 workspace，只通过 gRPC 端口通信。

- `src/contracts/` — 只读、无 I/O 的类型合同（Adapter/Capability/Domain/Model/Port），仅本仓库使用。
- `src/execution/lsp-process.ts` — 本仓库自己的 LSP 子进程管理，不经过 Executor；与 `lens-remote-executor` 的终端/Git 子进程运行器是两份独立维护、不共享文件的实现。
- `proto/executor.proto` — 本仓库分发的 gRPC 契约副本；`lens-remote-executor` 侧维护另一份独立副本。**两份副本目前靠人工保持一致**——修改 RPC 契约时必须同步修改两侧。拆分前两者同处一个仓库时有 CI 的 `proto-drift` job 做字节级比对；拆分后暂时没有跨仓库的等价机制，这是已知的手工同步风险点。

## 开发与运行

要求 Node.js 24 或更高版本。v1 声明支持 Windows、Linux 和 macOS；当前验收目标为 Windows 11 x64、Linux x64、macOS `darwin-x64` 和 `darwin-arm64`。

```bash
pnpm install
pnpm run typecheck
pnpm run lint
pnpm run build
pnpm run secret-scan
pnpm run dev
```

默认配置模板位于 `config/lens.example.jsonc`。运行前复制为本地的 `config/lens.jsonc`；该本地配置可能包含 Provider API key、私有 `baseURL` 或 TLS 路径，已被 Git 忽略。首次启动会创建 `config/pair.json`；未知设备先以 `isVerified=false` 写入，用户确认并改为 `true` 后才允许访问。生产环境需要按配置提供 Provider API key，并根据监听网络决定是否启用 TLS。

配置和 `pair.json` 的相对路径都以进程 `cwd` 为根，因此安装后运行时应把 `cwd` 设为该组件自己的应用根目录，而不是任意目录。

### 可执行入口与停止

包以 `lens-core` 可执行入口分发，与 `pnpm run start` 是同一份代码：

```bash
lens-core                        # 已安装的包
node dist/entry/node.js          # 构建产物
```

进程标识和版本可以从 Health Route 读取，不需要配置：

```bash
curl -s http://127.0.0.1:4317/health/live
# {"data":{"status":"live","instance_epoch":"...","component":"lens-core",
#          "software_version":"0.1.0",
#          "protocols":{"facet-core-api":4,"core-executor-rpc":3},"pid":18420}, ...}
```

`software_version` 和 `protocols` 的唯一来源是 `package.json`（顶层 `version` 与 `lens` 段），因此外部管理程序也能在进程未运行时读取同样的值。两个协议版本是独立整数，与相邻组件按严格相等比较；`facet-core-api` 对应 Facet，`core-executor-rpc` 对应 Executor，改动跨进程契约时必须同步递增两侧。

优雅停止使用组件自身的控制路径，不使用 OS 信号：

```bash
curl -X POST http://127.0.0.1:4317/health/shutdown
# 202 {"data":{"status":"stopping", ...}}
```

该 Route 位于 `/api/v1/` 之外，因此不经过 readiness 闸门和 `pair.json` 白名单——停止一个不就绪的 Core 是主要用例。作为补偿，它只接受 loopback 调用方，来自其他地址的请求返回 `403 SHUTDOWN_FORBIDDEN`；`listen.host` 配成 LAN 地址时这一点尤其重要。`SIGINT`/`SIGTERM` 仍然可用于交互式终端。

Executor 是独立部署的 gRPC 进程，来自 [`lens-remote-executor`](https://github.com/LensAgent/lens-remote-executor) 仓库，`pnpm run dev` 不会自动启动它。本地开发需要单独 clone 该仓库并启动，否则依赖 Executor 的 Route（例如 Project 文件夹浏览）会返回 `EXECUTOR_UNAVAILABLE`：

```bash
git clone https://github.com/LensAgent/lens-remote-executor.git
cd lens-remote-executor
pnpm install
pnpm run build
EXECUTOR_ALLOWED_PARENT_DIR="$HOME" EXECUTOR_AUTO_VERIFY=true pnpm run dev
```

Executor 需要 PATH 上有 `git`：`write_file`/`edit_file` 的文件历史由 Executor 独占持有，存在一个 Workspace 之外的 Git 对象库中（`EXECUTOR_STATE_DIR`，默认 `executor-state/`），`revert_call` 通过 `RevertCall` RPC 由 Executor 执行。Core 不保存文件字节、内容哈希或 patch。一个状态目录只允许一个 Executor 进程。历史只在 Core 显式删除时回收（Task 物理删除和 `POST /api/v1/runtime/maintenance/run`），Executor 不自己过期历史。单次 `write_file`/`edit_file` 的内容上限为 8 MiB，gRPC 消息上限两侧同为 16 MiB。

`EXECUTOR_ALLOWED_PARENT_DIR` 限定可浏览/创建 Workspace 的根目录，未设置时默认为 Executor 进程自身的 `cwd()`。使用 `$HOME` 而不是仓库目录，是因为 WebUI 的 "New Project" 文件夹浏览器直接把该目录作为默认起始位置——设为仓库目录会让浏览器只能看到这一个 checkout，设为 `$HOME` 才能匹配原生 Finder/Explorer"默认从主目录开始"的习惯，并允许为任意目录创建 Project。`EXECUTOR_AUTO_VERIFY=true` 仅用于受控本地开发，跳过 Executor 自身 `config/pair.json` 的人工审批；生产部署应省略该变量并手动审批调用方。`config/lens.jsonc` 的 `executor.address` 必须与 Executor 实际监听地址一致（默认 `127.0.0.1:50051`，对应 `EXECUTOR_PORT`）。

Executor 的部署、Capability 校验边界和 Access 细节记录在 [`lens-remote-executor` 的 README](https://github.com/LensAgent/lens-remote-executor#readme)，本仓库不重复维护。

## 设计要点

- 一个 Task 可以包含多个 Root Agent。每个 Agent 也可以包含多个 Subagent。
- Root Agent 和 Subagent 使用同一个 Agent 实体和执行模型。Parent 关系只由 `parent_agent_id` 表示。
- Full Context 保留 Session 的全部上下文事实。Work Context 是用于 LLM 请求的可替换派生流。每次请求先计算 token estimate，超阈值时才在 Work Context 上按顺序执行本地 Tool Result Budget、`snip`、`microcompact` 和 Context Collapse。本地处理不改写 Full Context。LLM Compaction 才会追加 Full Context 并重建 Work Context。最近一次 Compaction 之前的范围在原 Session 中锁定。
- Capability 使用 Assigned、Loaded 和 Attempt Schema Manifest 三层集合；Manifest 同时容纳 Callable Schema 和 Skill instruction 等 model surface。轻量 Catalog 与 `capability_search` 支持按需加载。
- 每次 Provider 请求使用独立 ModelAttempt。没有前序 ordinal 缺口时，当前 Attempt 的完整 Tool block 会立即创建 Call。Scheduler 按资源冲突构造有序并行分区。
- Provider Adapter 使用 AI SDK 包接入；Kernel 通过 SDK 无关的 Model Gateway Port 调用模型。模型用 `provider/model` 消歧。Compactor 使用普通 Model Gateway。
- Universal TEL 是永久的本地模型无关近似估算器。`expected` 用于 UI/诊断，`safe` 用于 context budget、裁剪、chunking 和 Compaction；不声称 exact tokenizer 或 billing accuracy。
- Auto Review 属于 Policy。`auto_approve` 只保存 Call 是否通过，不保存模型调用记录。只有明确批准的 Call 才进入执行队列。
- Prompt 使用稳定分段和 metadata-only Prefix Manifest。Provider Cache 只优化命中，不限制 Context 编辑或改变业务状态。
- 每个 Capability 只保存一个 Policy 值。Policy 热加载不重新检查已经完成判定的 Call。
- 每个 Call 只保存一个规范化 Result。Context 可以引用 Result 和 Artifact。
- Server 启动时把中断的执行标记为 `INTERRUPTED`。系统不自动重试。
- Runtime Snapshot 只返回当前运行状态。终态历史使用分页 Route，终态 Task 可以归档和受控清理。
- 持久化使用 SQLite WAL 和唯一 Store Adapter。可选 `persistence.eventLog` 只记录提交后的完整状态，用于独立 replay/rebuild；可选 `persistence.contentStore.mode=content_addressed` 复用相同 Artifact bytes。两者都不替代 SQLite Canonical State。

## 主路径

```mermaid
flowchart LR
    CLIENT["Web UI / CLI / Extension"] --> ACCESS["Access Server"]
    ACCESS --> TASK["Task / Agent Runtime"]
    TASK --> CONTEXT["Context Engine"]
    CONTEXT --> CACHE["Cache Planner"]
    CACHE --> MODEL["ModelAttempt / Model Gateway"]
    MODEL --> STREAM["Tool block parser"]
    STREAM --> POLICY["Policy Engine"]
    POLICY --> SCHEDULER["Partition Scheduler"]
    SCHEDULER --> EXECUTION["Execution Runtime"]
    EXECUTION --> RESULT["Result normalizer"]
    RESULT --> CONTEXT
    TASK --> STORE["SQLite WAL"]
    SCHEDULER --> STORE
    RESULT --> STORE
```

模型文本本身不会触发执行。Provider 完整结束一个结构化 Tool block 后，Harness 才创建 Call。并发分析使用操作类型、目标资源和读写 Claim。分区按生成顺序执行，Result 按 `call_ordinal` 写回 Context。

## Access

Server 可以监听 loopback 或 LAN。两种网络都可以使用 HTTP 或 HTTPS。

- 原生客户端每次请求提交 MAC 和硬件 ID。
- 浏览器每次请求提交浏览器指纹。
- 未知客户端会写入 `config/pair.json`，初始值为 `isVerified=false`。
- 用户手动把 `isVerified` 改为 `true` 后，客户端可以访问实例。

该机制是本地设备白名单，不是强身份认证。Lens 不使用登录 Session、随机 Token、CSRF 校验或 Origin 校验。用户负责网络和传输安全。启用 TLS 时，Server 不会回退到 HTTP。

## v1 范围

| 包含 | 不包含 |
|---|---|
| 单用户、单机、模块化单体 | 多用户隔离、对象级权限和进程级单实例互斥 |
| loopback/LAN 上的 HTTP 或 HTTPS | 强客户端身份认证和自动证书管理 |
| Task、多 Root Agent 和 Subagent | 多机调度和分布式事务 |
| 可编辑 Context、Override、分级投影、Compaction 和 Fork | 旧 Prompt 的逐字重建保证 |
| Skill、LSP、Tool、Function、MCP、Command 和按需加载 | 配置变化后自动刷新既有 Agent 的 Assignment |
| 版本化 Kernel Port 和核心 Adapter | Plugin Runtime、Plugin SDK、`Context Build Hook` 和 Worker OS 权限隔离 |
| 有序并行 Call 和资源冲突检测 | 中断 Call 的自动重试 |
| 单一规范化 Result、Artifact、有界 Runtime Snapshot 和分页历史 | 可回放的完整事件历史 |

## 实现基线

| 领域 | v1 设计 |
|---|---|
| 语言 | TypeScript `strict`、ESM |
| 运行时 | Node.js 优先。Bun 运行同一份业务代码 |
| v1 平台 | Windows、Linux、macOS；当前验收为 Windows 11 x64、Linux x64、`darwin-x64`、`darwin-arm64` |
| HTTP | Fastify、TypeBox、Ajv |
| 状态存储 | SQLite WAL、单连接 Store Actor |
| 可选持久化 | hash-chained 完整状态 Event Log、Artifact content-addressed layout；默认关闭/使用普通文件布局 |
| Provider | AI SDK Provider 包、`provider/model` 和统一 Runtime Role |
| Tokenizer | 永久本地 Universal TEL；expected/safe 近似，不用于 exact tokenizer 或 billing |
| Worker | 普通 OS 子进程、超时、取消和输出限制 |
| 扩展 | v1 只包含核心 Adapter；插件是 v2+ 候选能力 |
| 模型输入 | ModelAttempt、稳定 Prompt 分段、可选 Provider Cache 提示 |
| 通知 | RuntimeEvent、`state_revision`、SSE 握手和有界进程内 AgentOps 诊断；外部日志接收器待定 |

具体库是当前代码使用的实现。替代实现是否可用，以公开 Port、代码行为和运行验证为准；Architecture 只提供设计参考。

启用完整 Event Log 后，可以用 `pnpm run storage:rebuild -- --event-log data/lens.events.jsonl --output data/rebuilt.db` 生成独立 SQLite projection。该日志不是运行时事实源；本地默认不引入 PostgreSQL 或 MySQL Server。

## 文档入口

| 目的 | 文档 |
|---|---|
| 确认当前执行行为 | 项目源码、`src/contracts/` 合同、`src/store/schema.ts`、配置、脚本和运行结果 |
| 查看本次完整重写的实现地图与运行证据 | [2026-09-01 当前重写实现](./docs/2026-09-01-01/current-rewrite-implementation.md) |
| 理解端到端设计意图 | [Level 1 架构](./docs/architecture/harness-level1-architecture.md) |
| 对照行为、不变量和验收意图 | [Level 2 架构](./docs/architecture/harness-level2-architecture.md) |
| 对照 TypeScript、HTTP、数据库和事务设计 | [Level 3 架构](./docs/architecture/harness-level3-architecture.md) |
| 查看完整核心 HTTP Route 合同 | [02A HTTP Route Schema](./docs/architecture/harness-level3/02a-http-route-schemas.md) |
| 追踪前端合同、实现和测试证据 | [Frontend Contract Traceability](./docs/architecture/frontend-contract-traceability.md) |
| 按实现领域读取 Level 3 | [Level 3 分册目录](./docs/architecture/harness-level3/) |
| 判断当前规范、日期快照和历史资料的优先级 | [文档生命周期](./docs/DOCUMENT-LIFECYCLE.md) |
| 查询统一术语 | [CONTEXT.md](./CONTEXT.md) |
| 查看编码 Agent 规则 | [AGENTS.md](./AGENTS.md) |
| 查看 Claude Code 入口 | [CLAUDE.md](./CLAUDE.md) |

Architecture 文档用于设计对照，不是执行基线。与源码、直接 Schema、配置或运行结果冲突时，以项目代码为根，并把差异视为文档偏差。

## 许可证

本项目使用 [MIT License](./LICENSE)。
