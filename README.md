# lens-core

> **新用户请从 [Lens Agent](https://github.com/LensAgent/lens-agent) 开始。** 新版将 Kotlin Core、Go Executor 和 Web 界面放在同一仓库。本页介绍分仓版 TypeScript Core，用于运行旧环境、复现行为和维护已有集成。

Core 管理项目、工作区、会话和 Agent 运行。它接收浏览器请求，组装模型上下文，调用模型和工具，保存运行记录，并把进度送回界面。要追踪一次对话，可以从 HTTP 请求沿着运行时查到模型适配器、工具调用和持久化记录。

## 三个服务怎样协作

| 服务 | 默认地址 | 职责 |
| --- | --- | --- |
| [Facet](https://github.com/LensAgent/lens-facet) | `http://127.0.0.1:4173` | 浏览器工作台、连接管理、同源代理 |
| Core | `http://127.0.0.1:4317` | HTTP 协议 13、设备权限、模型调度、会话与存储 |
| [Executor](https://github.com/LensAgent/lens-remote-executor) | `127.0.0.1:50051` | gRPC 协议 28、工作区文件、搜索和终端 |

三仓均选用 `dev`。在三个终端中分别启动 Executor、Core、Facet。模型请求由 Core 发出，文件路径和终端命令由 Executor 所在机器解释。浏览器与 Core 的配对、Core 与 Executor 的配对分别管理。

## 从源码启动

需要 Node.js 24 或更新版本、pnpm 11.16.0 和 Git。需要从源码编译原生模块时，请准备 Python 和本机 C/C++ 构建工具。

```sh
git clone -b dev https://github.com/LensAgent/lens-core.git
cd lens-core
pnpm install --frozen-lockfile
pnpm run dev -- init
```

`init` 从 [模板](config/lens.example.jsonc) 创建 `config/lens.jsonc`，保留已有配置。它只初始化文件，不启动服务或测试连接。以仓库根目录为工作目录，按以下顺序配置。

1. 在 `providers` 中核对模型提供商、适配器和模型 ID。模板的 OpenAI 示例从进程环境读取 `OPENAI_API_KEY`。在启动 Core 的环境中提供凭据，避免写进模板。
2. 根据模型填写 `contextWindowTokens` 和 `maxOutputTokens`，核对角色引用的模型和支持的推理强度。模板示例值只适用于相应模型。
3. 将 `executor.address` 指向执行服务。保留默认值可连接同机的 50051 端口。多执行端配置与 TLS 示例见模板。
4. 运行 `pnpm run dev`。使用其他配置时运行 `pnpm run dev -- --config config/lens.jsonc`。默认数据库位于 `data/lens.db`。

### 首次连接

打开 Facet，发起连接并核对页面显示的客户端身份。在 Core 根目录另开终端，将下方占位符替换为该身份。使用自定义配置时，审批命令也要带相同的 `--config`。

```sh
pnpm run pair:approve -- --client "<CLIENT_ID>"
```

默认只授予 `project.read`。仅在自己控制的设备上需要完整管理能力时，才在命令末尾加 `--strong-trust`。可用 `--project-ids` 传入项目 ID 的 JSON 数组限制范围。将命令输出的配对凭据填回对应客户端，重新签发会替换旧凭据。不要把输出贴进 Issue。

Core 首次联系 Executor 时会发起独立配对。由执行端管理员核对申请并批准，再为工作区授权目录。在 Facet 创建项目、选择工作区和模型，先发送一条无需工具的消息，再尝试读取工作区中的测试文件。这样能分别检查模型连接和执行权限。

### 排查连接问题

- 访问 [存活检查](http://127.0.0.1:4317/health/live) 确认 HTTP 服务响应，再看 [就绪检查](http://127.0.0.1:4317/health/ready) 返回的组件状态。两者都不能替代一次真实模型调用。
- 浏览器可以连接但无法操作时，检查设备权限和项目范围。能对话但文件操作失败时，检查 Executor 地址、配对及目录授权。
- 更换工作目录会影响默认配置和数据路径。迁移前停止服务，备份配置、数据库和相关运行数据，避免把私有状态提交到 Git。

## 工具和上下文

[配置模板](config/lens.example.jsonc) 的 `roles` 指定各角色的模型、推理强度和可用工具。主 Agent 和子 Agent 可分别配置。修改提供商或模型 ID 后，检查角色引用是否仍对应有效条目。

- **项目操作**。先用 `glob`、`grep` 缩小范围，再读取目标文件。编辑、补丁和终端操作还要通过执行端的授权检查。
- **长任务**。工作台可以显示任务清单、用户问答及子 Agent 的进度。调试执行过程时可从 [PTC](src/runtime/ptc.ts) 追踪程序化工具调用，从 [Skills](src/runtime/skills.ts) 查看技能加载逻辑。
- **模型上下文**。模型配置可以单独设置 `compactionThresholdTokens`，未设置时沿用提供商配置。上下文压缩和提供商提示缓存分别控制历史内容与请求缓存，排查时应分别检查。

## 技术栈和源码入口

| 位置 | 适合从这里开始的工作 |
| --- | --- |
| [src/entry](src/entry) / [src/config](src/config) | Node.js、TypeScript ESM、命令行及 JSONC 配置 |
| [src/http](src/http) / [src/contracts](src/contracts) | Fastify 路由、请求响应结构和校验 |
| [src/core](src/core) / [src/runtime](src/runtime) | 会话、访问控制、Agent 运行与上下文 |
| [src/adapters](src/adapters) / [PTC Worker](src/runtime/ptc-worker.ts) | AI SDK、MCP、QuickJS、gRPC 和工具执行 |
| [src/store](src/store) | SQLite 与 better-sqlite3 存储 |

## 编译和贡献

```sh
pnpm run typecheck
pnpm run lint
pnpm test
pnpm run build
pnpm start
```

编译会重建 `dist`，启动入口是 `dist/entry/node.js`。先停止占用同一端口和数据库的开发进程。运行时仍需要依赖、配置及 [RPC 定义](proto/executor.proto)。

从 `dev` 建立主题分支，提供最小复现、预期行为和验证结果。改 HTTP 合同时同步检查 Facet 的类型与契约测试。改 RPC 时同步更新 Executor 的同名 proto，记录两边的提交版本。

新功能和面向新版的贡献请前往 [Lens Agent](https://github.com/LensAgent/lens-agent)。维护分仓版时请阅读 [贡献与工程规则](AGENTS.md)，在提交说明中列出影响范围和已运行的检查。

## 许可

本仓库采用 [Apache License 2.0](LICENSE)。第三方组件保留各自的许可条款，相关声明见 [NOTICE](NOTICE)。
