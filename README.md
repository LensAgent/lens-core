# lens-core

分仓版 Lens 的 TypeScript / Node.js 后端 Core 与 Agent Harness 运行时（`@lensagent/core` `0.1.4`）。

> [!IMPORTANT]
> **新用户与新功能贡献请前往统一主仓库 [LensAgent/lens-agent](https://github.com/LensAgent/lens-agent)。**
>
> `lens-agent` 是新一代单仓库实现，集成 Kotlin Core、Go Executor、隔离 QuickJS PTC Worker、Sponge Mixin Mod Loader 以及全新的 React 19 / Ktor Facet 工作台。本仓库（分仓版 TypeScript Core）目前作为公开历史与维护基线保留，仅用于运行旧环境、复现原有行为（迁移基线提交 `91bd4c4`）或维护协议 `facet-core-api: 13` / `core-executor-rpc: 28` 的已有集成。

## 项目定位与系统架构

Core 是 Lens 分仓架构的权威状态与编排中枢，负责项目/工作区/会话/运行状态持久化、HTTP/SSE API、设备配对与细粒度权限校验、模型网关、上下文组装与压缩、工具调度、MCP 连接管理以及 Executor gRPC 调用。

```text
+---------+     HTTP / SSE      +---------------+     HTTP / SSE (13)     +-----------+     gRPC (28)     +---------------+
| Browser | <-----------------> |  lens-facet   | <---------------------> | lens-core | <---------------> | lens-executor |
+---------+   same-origin /api  | :4173 (Proxy) |   no CORS preflight     |   :4317   |   Pair v2 + Grant |    :50051     |
                                +---------------+                         +-----------+                   +---------------+
```

| 组件 | 仓库与默认分支 | 默认监听 | 协议版本 | 职责边界 |
| --- | --- | --- | --- | --- |
| Facet | [LensAgent/lens-facet](https://github.com/LensAgent/lens-facet)（`dev`） | `http://127.0.0.1:4173` | `facet-core-api: 13` | 浏览器工作台与同源反向代理（转发 `/api`、`/health`） |
| **Core（本仓库）** | [LensAgent/lens-core](https://github.com/LensAgent/lens-core)（`dev`） | `http://127.0.0.1:4317` | `facet-core-api: 13` / `core-executor-rpc: 28` | 权威状态（SQLite）、鉴权、模型调度、上下文与工具编排 |
| Executor | [LensAgent/lens-remote-executor](https://github.com/LensAgent/lens-remote-executor)（`dev`） | `127.0.0.1:50051` | `core-executor-rpc: 28` | 独立文件、搜索、文件历史与 PTY 终端执行边界 |

三仓均应检出 `dev` 分支并保持协议版本一致。模型请求由 Core 直接发出，工作区文件路径与终端命令由目标 Executor 所在主机解析和执行。

## 核心特性与设计边界

### 权威状态与 zstd 冷热存储

- **SQLite 权威库**：默认位于 `data/lens.db`（`better-sqlite3`），通过 `state_revision`、`metadata_revision` 与 `instance_epoch` 维护强一致状态同步语义；SSE、日志、追踪与进程内调度租约均不是权威历史。
- **冷热分层压缩**：`StorageTemperature`（[`src/store/storage-temperature.ts`](src/store/storage-temperature.ts)）默认按每分钟轮询、30 分钟闲置阈值异步执行 zstd 压缩与按需预热；业务正文与 JSON 载荷采用新格式，不能直接打开旧格式数据目录，详情见 [zstd 存储说明](docs/2026-10-24-01/zstd-storage.md)。
- **可选事件日志与离线工具**：启用 `persistence.eventLog`（默认路径 `data/lens.events.zlog`）后可配合 `storage:decode`、`storage:rebuild`、`storage:repair` 进行只读解码、库重建与日志修复。

### HTTP/SSE 接口与传输安全

- 基于 Fastify 5、TypeBox 与 AJV 校验请求体，提供 [`GET /api/v1/openapi.json`](src/http/routes/config.ts) 描述文档。
- 非回环 `/api/v1/*` 请求默认强制 HTTPS（否则返回 `HTTPS_REQUIRED`）；`POST /health/shutdown` 仅接受 loopback 来源并返回 `202` 触发优雅退出。
- Core 不响应 CORS 预检，浏览器客户端必须经由 Facet（或等价同源反向代理）访问。

### 模型网关与上下文引擎

- **多提供商接入**：通过 Vercel AI SDK v7（OpenAI / Anthropic / Google / OpenAI-compatible）统一调用；模型引用格式为 `provider/model`。
- **显式参数透传**：`reasoningEfforts` 原样发送端点声明的推理强度字符串，不按模型名猜测思考模式或预算；`promptCache` 支持 `implicit`、OpenAI 显式断点与 Anthropic 前缀锚点缓存；支持重试与回退路由，以及提供商/社区模型目录查询。
- **上下文分层**：区分持久化上下文（Persisted Context）与瞬时编译结果（Prepared Context）。确定性投影（Snip）在上下文窗口达 60% 时启动，保留最近 15 个工具结果，更早且超过 1500 估算 token 的结果保留头 800 + 尾 400 token；模型驱动的 Compaction 默认阈值为 `window > 12000 ? min(window - 12000, ceil(window * 0.95)) : max(1, ceil(window * 0.75))`，并至少保留 5000 估算 token（按完整消息/工具交互边界对齐），同时支持闲置压缩。

### 能力、工具与扩展

| 类别 | 内置能力 | 说明与边界 |
| --- | --- | --- |
| 编排与核内工具 | `capability_search`、`capability_load`、`wait_tools`、`cancel_tool`、`get_tool_result`、`artifact_read`、`artifact_search`、`history_search`、`history_read`、`skill`、`todo`、`ask_user`、`subagent_create`、`subagent_interrupt`、`agents_send_messages`、`list_agents`、`list_sessions`、`wait_agents`、`get_system_time`、`sleep_milliseconds`、`system_echo` | 按 Agent 分配与加载状态控制暴露与执行，调用受策略预设（`policyPresets`）与审批约束 |
| 本地 PTC | `programmatic_tool_run` | 基于 `quickjs-emscripten` 的隔离沙箱（[`src/runtime/ptc.ts`](src/runtime/ptc.ts)），通过 `localPtc.timeoutMs`、`maxToolCalls` 与 `nativeCapabilities` 控制超时、子调用上限与原生工具披露名单 |
| 文件与终端（Executor） | `read_file`、`view_image`、`edit_file`、`patch_file`、`glob`、`grep`、`terminal_command_run`、`terminal_interact`、`terminal_read`、`list_terminals` | 经 gRPC 委托给 Executor；`view_image` 支持 PNG/JPEG/GIF/WebP（单张 ≤ 5 MiB，持久化为 Artifact）；终端截图/状态渲染依赖 `@xterm/headless`、`@napi-rs/canvas` 与 `@fontpkg/unifont` |
| 网页工具 | `web_search`、`web_fetch` | 默认仅允许公网地址（私有地址需 `full_access`）；支持通过 `NODE_USE_ENV_PROXY=1` 或 `--use-env-proxy` 启用 Node 标准环境代理 |
| 工作区 Skills | `skills/`、`.agents/skills/`、`.codex/skills/` | 仅对通过共享文件系统探针校验的本地 Executor 路径加载，远端路径不会被 Core 直接读取 |
| MCP 服务器 | `mcpServers` 配置 | 支持 stdio 与 HTTP/HTTPS 传输；单个 MCP 不可用会独立降级，不影响 Core 整体就绪；支持 `POST /api/v1/config/mcp-servers/:server_id/refresh` 刷新工具发现 |

### 多执行端路由

- `executor`：默认主执行端（`remote`），地址示例 `127.0.0.1:50051`。
- `localExecutor`：可选本机执行端（仅允许 loopback 地址，例如 `127.0.0.1:50052`）。
- `executors`：可选命名执行端映射；任何非回环地址均要求配置 `tls.enabled: true`。

## 环境要求、技术栈与核心依赖

- **Node.js**：`>=24.0.0`
- **pnpm**：`11.16.0`（与 CI 一致）
- **Git**：克隆仓库与跨仓对比所需（若在同一机器运行 Executor，Executor 运行时也强依赖 `PATH` 中的 `git`）
- **原生模块构建工具**：`better-sqlite3`（以及 `pnpm-workspace.yaml` 允许构建的 `esbuild`、`protobufjs`）在缺少预编译产物时需要 Python 与 C/C++ 工具链
- **CI 验证平台矩阵**：Linux x64（`ubuntu-latest`）、Windows x64（`windows-latest`）、macOS x64（`macos-15-intel`）与 macOS arm64（`macos-15`）

| 领域 | 依赖与版本（来源：`package.json`） | 用途 |
| --- | --- | --- |
| 语言与运行 | `typescript 5.9.3`、`tsx 4.21.0`、`eslint 9.39.2` | ESM + strict TypeScript 编译、开发运行与静态检查 |
| HTTP 与校验 | `fastify 5.12.5`、`@sinclair/typebox 0.34.52`、`ajv 8.20.0` | REST/SSE 服务、Schema 定义与运行时校验 |
| 模型与 MCP | `ai 7.0.52`、`@ai-sdk/openai 4.0.30`、`@ai-sdk/anthropic 4.0.30`、`@ai-sdk/google 4.0.34`、`@ai-sdk/openai-compatible 3.0.23`、`@modelcontextprotocol/client 2.3.1` | 多模型网关与 MCP 客户端池 |
| 存储与序列化 | `better-sqlite3 13.0.3`、`json-canonicalize 2.0.0`、`jsonc-parser 3.3.1`、`yaml 2.9.1` | SQLite 权威存储、规范化摘要、JSONC 与 YAML 解析 |
| 沙箱与 RPC | `quickjs-emscripten 0.32.0`、`@grpc/grpc-js 1.14.4`、`@grpc/proto-loader 0.8.1` | 本地 PTC 沙箱与 Executor gRPC 客户端 |
| 终端与网页 | `@xterm/headless 6.0.0`、`@xterm/addon-unicode-graphemes 0.4.0`、`@napi-rs/canvas 1.2.1`、`@fontpkg/unifont 15.0.1`、`htmlparser2 12.0.0`、`dom-serializer 3.1.1`、`turndown 7.2.4` | 终端快照渲染与网页解析/Markdown 转换 |

## 安装、配置与运行指南

### 1. 克隆、安装与初始化配置

```sh
git clone -b dev https://github.com/LensAgent/lens-core.git
cd lens-core
pnpm install --frozen-lockfile
pnpm run dev -- init
```

`init` 会从 [config/lens.example.jsonc](config/lens.example.jsonc) 生成 `config/lens.jsonc`（使用自定义路径时追加 `-- --config <file>`），若目标已存在则保留原文件且不做覆盖或校验。所有相对路径均以进程工作目录（`cwd`）为根。

按需编辑 `config/lens.jsonc`：

1. **模型提供商与凭据**：在 `providers` 中确认 `adapter`、模型 ID、`contextWindowTokens`、`maxOutputTokens` 与 `reasoningEfforts`。模板默认从环境变量 `OPENAI_API_KEY` 读取密钥，请勿将真实密钥写入模板或提交进 Git。
2. **角色配置**：检查 `roles`（`agent`、`subagent`、`compactor`、`auto-review`）引用的 `model`、`modelReasoningEffort` 与 `policyPreset`。
3. **Executor 连接**：确认 `executor.address` 与实际监听地址一致（默认 `127.0.0.1:50051`）。远端地址必须启用 `tls.enabled: true` 并配置可信 CA。

### 2. 启动 Core

**PowerShell**

```powershell
$env:OPENAI_API_KEY = '<YOUR_API_KEY>'
pnpm run dev
```

**Bash**

```bash
export OPENAI_API_KEY='<YOUR_API_KEY>'
pnpm run dev
```

指定自定义配置文件：`pnpm run dev -- --config path/to/lens.jsonc`。

### 3. 配置热生效与重启边界

依据 [`src/config/runtime.ts`](src/config/runtime.ts)，配置变更分为两类（状态可通过 `GET /health/ready` 的 `pending_restart` 查看）：

| 类别 | 顶层字段 |
| --- | --- |
| **仅重启生效（11 项）** | `listen`、`tls`、`database`、`executor`、`localExecutor`、`executors`、`artifacts`、`pairPath`、`persistence`、`observability`、`mcpServers` |
| **支持热更新** | `providers`、`modelHarnessProfiles`、`roles`、`policyPresets`、`concurrency`、`worker`、`localPtc`、`slashCommands`、`autoReview`、`executive`、`providerPromptCache`、`historyRetention`、`snapshot`、`sse`、`shutdown` |

### 4. 配对与授权模型（Pair v2）

Core 与浏览器（Facet）、Core 与 Executor 使用**两套独立**的 Pair v2 凭据体系，详见 [配对与权限系统](docs/2026-10-28-01/authorization-system.md)。

#### 浏览器日常配对（HttpOnly Cookie，无需复制凭据）

1. 打开 Facet，前端自动调用 `POST /api/v1/pair/start`（Core 下发 `HttpOnly; SameSite=Strict` Cookie，名称形如 `lens-pair-<16位哈希>`）→ `POST /api/v1/pair/confirm`，在 Core 的 `config/pair.json`（参考 [config/pair.example.json](config/pair.example.json)，`schema_version: 2`）写入一条 `state: "pending"` 记录。
2. **默认提议权限**：首个来自本机的待审批客户端会提议全部 15 项权限与 `project_ids: ["*"]`；后续本机客户端提议 8 项操作员权限（不含配置/配对/完全主机权限）；远端客户端默认仅提议 `["project.read"]`。
3. **批准连接**：通过 Launcher 批准，或由本机管理员在 `config/pair.json` 中核对 `client_id` 后将对应记录设为 `state: "active"`、`isVerified: true`（**保留原 `credentialHash` 不变**）并将顶层 `revision` 加一。Core 通过 `fs.watch` 与每秒轮询自动重载。
4. 回到 Facet 点击重试，浏览器将凭 `HttpOnly` Cookie 自动建立连接，**无需在界面粘贴任何凭据**。

#### 管理员 CLI 恢复 / Bearer Token 签发（`pair:approve`）

```sh
pnpm run pair:approve -- --client "<CLIENT_ID>" [--strong-trust] [--project-ids '["*"]'] [--config config/lens.jsonc]
```

> [!WARNING]
> **`pair:approve` 不是浏览器日常配对粘贴流程。**
>
> [`src/entry/pair.ts`](src/entry/pair.ts) 会生成一条**全新的**随机 Bearer Token 并覆盖 `config/pair.json` 中该客户端的 `credentialHash`（同时递增 `auth_epoch` 与 `policy_revision`），然后将明文输出到 stdout：
>
> - 它适用于受信任管理员的显式恢复或供 CLI/API 客户端通过 `Authorization: Bearer <token>` 访问（携带该头访问 `GET /api/v1/pair/status` 也可刷新 Cookie）。
> - Facet UI 没有粘贴 Token 的输入框；对已配对浏览器执行 `pair:approve` 会导致该浏览器原有 Cookie 立即失效。
> - 默认仅授予 `project.read`；加 `--strong-trust` 才会授予全部 15 项权限；`--project-ids` 接受去重项目 ID 的 JSON 数组（`[]` 或 `["*"]`）。切勿将输出贴入 Issue 或日志。

#### 权限全集（`ACCESS_PERMISSIONS`，共 15 项）

定义于 [`src/contracts/authorization.ts`](src/contracts/authorization.ts)：

`project.read`、`project.write`、`project.create`、`run.start`、`run.cancel`、`file.read`、`file.write`、`process.execute`、`network.use`、`host.full_access`、`config.read`、`config.write`、`credential.reveal`、`pair.manage`、`runtime.manage`。

#### Core 到 Executor 的配对与运行 Grant

Core 首次连接 Executor 时会以独立原生身份发起 `PairStart` → `PairConfirm` 并在执行端管理员批准后生效；每次运行再下发短期 `ExecutionGrant`（取启动时权限与当前权限交集，受 Executor 本机目录策略上限约束）。

### 5. 健康检查与优雅停止

| 端点 | 方法与访问限制 | 作用 |
| --- | --- | --- |
| `/health/live` | `GET` | 确认 HTTP 进程存活并返回 `instance_epoch` |
| `/health/ready` | `GET` | 报告就绪状态（未就绪返回 `503`）、`state_revision`、`metadata_revision`、各类摘要与 `pending_restart` |
| `/health/shutdown` | `POST`（仅 loopback） | 返回 `202 { status: "stopping" }` 并按 `shutdown.graceMs`（默认 `30000`）顺序关闭 |

### 6. 常见故障排查

| 现象 | 排查方向 |
| --- | --- |
| 启动报 `CONFIG_INVALID` / 未找到配置文件 | 在工作目录执行 `pnpm run dev -- init`，或显式传入 `--config <file>` |
| 浏览器返回 `HTTPS_REQUIRED` | 非回环客户端访问 `/api/v1/*` 必须走 HTTPS；本机开发请使用 `127.0.0.1`/`localhost` 并经 Facet 同源代理 |
| 浏览器提示等待审批或凭据失效 | 检查 `config/pair.json` 对应 `client_id` 的 `state`、`isVerified`、`permissions` 与 `project_ids`；确认没有误用 `pair:approve` 覆盖浏览器 Cookie |
| 可以对话但文件/终端工具失败 | 检查 `executor.address`、Core 与 Executor 是否完成独立配对、以及 Executor 目录策略/授权范围 |
| 配置修改后不生效 | 核对 `GET /health/ready` 的 `pending_restart`，上述 11 项重启字段需重启 Core |

## 仓库目录与源码导航

| 路径 | 职责与关键入口 |
| --- | --- |
| [`src/entry/`](src/entry) | CLI 入口：[`node.ts`](src/entry/node.ts)、[`run.ts`](src/entry/run.ts)、[`init.ts`](src/entry/init.ts)、[`pair.ts`](src/entry/pair.ts)、[`decode-storage.ts`](src/entry/decode-storage.ts)、[`rebuild.ts`](src/entry/rebuild.ts)、[`repair-storage.ts`](src/entry/repair-storage.ts) |
| [`src/config/`](src/config) | JSONC 加载、Schema 校验、热更新与受管文件列表：[`runtime.ts`](src/config/runtime.ts)、[`schema.ts`](src/config/schema.ts) |
| [`src/contracts/`](src/contracts) | 内部端口、领域与权限定义：[`authorization.ts`](src/contracts/authorization.ts) |
| [`src/core/`](src/core) | 服务装配、Pair v2 存储与安全策略：[`host.ts`](src/core/host.ts)、[`access.ts`](src/core/access.ts) |
| [`src/http/`](src/http) | Fastify 服务、SSE 推流与分组路由：[`server.ts`](src/http/server.ts)、[`sse.ts`](src/http/sse.ts)、[`routes/`](src/http/routes) |
| [`src/runtime/`](src/runtime) | Agent 循环、上下文与压缩、模型网关、调度器、PTC 与 Skills：[`agent.ts`](src/runtime/agent.ts)、[`context.ts`](src/runtime/context.ts)、[`compaction.ts`](src/runtime/compaction.ts)、[`model.ts`](src/runtime/model.ts)、[`calls.ts`](src/runtime/calls.ts)、[`scheduler.ts`](src/runtime/scheduler.ts)、[`ptc.ts`](src/runtime/ptc.ts)、[`skills.ts`](src/runtime/skills.ts)、[`kernel-capabilities.ts`](src/runtime/kernel-capabilities.ts) |
| [`src/adapters/`](src/adapters) | 外部边界适配器：[`executor.ts`](src/adapters/executor.ts)、[`executor-router.ts`](src/adapters/executor-router.ts)、[`mcp.ts`](src/adapters/mcp.ts)、[`terminal.ts`](src/adapters/terminal.ts)、[`web.ts`](src/adapters/web.ts) |
| [`src/store/`](src/store) | SQLite 仓库、冷热存储与事件日志：[`store.ts`](src/store/store.ts)、[`schema.ts`](src/store/schema.ts)、[`storage-temperature.ts`](src/store/storage-temperature.ts)、[`event-log.ts`](src/store/event-log.ts) |
| [`config/`](config) | 配置与审计模板：[lens.example.jsonc](config/lens.example.jsonc)、[pair.example.json](config/pair.example.json)、[audit.json](config/audit.json) |
| [`proto/executor.proto`](proto/executor.proto) | Core 侧维护的 Executor gRPC 契约副本（需与 Executor 逐字节同步） |
| [`scripts/`](scripts) | 测试运行器、循环依赖检查、跨仓协议比对与 BetterLeaks 扫描脚本 |

## 编译、部署、测试与验证

| 命令 | 作用 |
| --- | --- |
| `pnpm run dev` | 使用 `tsx` 直接启动 `src/entry/node.ts` |
| `pnpm run dev -- init [--config <file>]` | 从模板初始化配置文件（不覆盖已有文件） |
| `pnpm run build` | 清理 `dist` 并执行 `tsc -p tsconfig.build.json`（`prepack` 自动调用） |
| `pnpm start` | 运行构建产物 `node dist/entry/node.js`（安装包二进制名为 `lens-core`） |
| `pnpm run typecheck` | 执行 `tsc -p tsconfig.json --noEmit` |
| `pnpm run lint` | 执行 `eslint .` 与 [`scripts/check-import-cycles.mjs`](scripts/check-import-cycles.mjs) |
| `pnpm test` | 运行 [`scripts/run-tests.mjs`](scripts/run-tests.mjs)（`node --import tsx --test scripts/test-*.mjs`） |
| `pnpm run pair:approve -- --client <ID>` | 管理员恢复 / 签发新 Bearer Token（详见上方警告） |
| `pnpm run storage:decode -- <file> [out]` | 解码 `.blob`、`.zst` 或 `.zlog`（可选输出到新文件） |
| `pnpm run storage:rebuild -- --event-log <log> --output <db>` | 从事件日志重建新的 SQLite 数据库 |
| `pnpm run storage:repair -- --event-log <log> --output <out>` | 修复受损事件日志并写入新文件 |
| `pnpm run betterleaks` | 通过 [`scripts/betterleaks.mjs`](scripts/betterleaks.mjs) 扫描当前工作树及新增未跟踪文件（使用 `--redact --regex-engine stdlib`） |

### 跨仓库契约校验

与相邻 `lens-remote-executor` 检出核对 `core-executor-rpc` 版本号及规范化 `proto/executor.proto` SHA-256：

```sh
node scripts/check-executor-contract.mjs ../lens-remote-executor
```

### 生产运行

```sh
pnpm install --frozen-lockfile --prod
pnpm run build
node dist/entry/node.js --config config/lens.jsonc
```

部署目录需保留 `config/`、`proto/executor.proto`、`dist/` 与运行时依赖，并在启动前停止占用同一端口和数据库的旧进程。

## 相关文档、贡献指南与许可证

- [AGENTS.md](AGENTS.md) — 仓库级工程规则与代码约束。
- [CLAUDE.md](CLAUDE.md) — Agent 最小入口说明。
- [CONTEXT.md](CONTEXT.md) — 当前术语、事实边界与阅读地图。
- [docs/2026-09-19-01/current-system-architecture.md](docs/2026-09-19-01/current-system-architecture.md) — 系统架构快照。
- [docs/2026-10-24-01/zstd-storage.md](docs/2026-10-24-01/zstd-storage.md) — zstd 存储格式说明。
- [docs/2026-10-28-01/authorization-system.md](docs/2026-10-28-01/authorization-system.md) — Pair v2 与权限系统设计及验收范围。
- [docs/document-lifecycle.md](docs/document-lifecycle.md) — 文档治理与归档规则。

> 注意：`waste/` 目录仅保存历史归档资料，不作为现行实现依据；核实行为时请以当前源码、Schema、测试与可复核运行结果为准。

### 贡献方式

- 新功能与面向新一代架构的贡献请提交至 **[LensAgent/lens-agent](https://github.com/LensAgent/lens-agent)**。
- 维护分仓版时，请从 `dev` 切出分支并保持改动聚焦；提交说明需列出影响范围与实际运行的检查（`typecheck`、`lint`、`test`、`build` 及 `betterleaks`）。
- 修改 HTTP 契约时同步核对 `lens-facet` 类型与契约测试；修改 gRPC 契约时同步更新 `lens-remote-executor` 的 `proto/executor.proto` 并执行 `check-executor-contract.mjs`。

### 许可证

本项目采用 [Apache License 2.0](LICENSE)，版权与第三方声明见 [NOTICE](NOTICE)。
