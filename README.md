<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R5 V4 -->

# lens-core

`lens-core` 是 Lens 的后端核心。Lens 是在单台设备上为一个用户运行的可编辑 Agent 执行系统（Agent Harness）。它负责 Agent、Context、模型调用、Capability 执行、结果处理、持久化和恢复。客户端通过 HTTP API 使用这些能力。

> **状态：架构基线，尚无可运行实现。** 当前仓库不包含 `package.json`、应用源码或可用的安装命令。Level 1、Level 2 和 Level 3 架构文档定义了后续实现必须满足的行为。

## 核心约束

- 一个 Lens 实例只服务一个用户。认证用户可以管理整个实例。
- LLM、外部内容、Tool Result、插件、Worker 和远程 Provider 均不可信。
- SQLite WAL 中的已提交状态是客户端的事实来源。内存事件只提示客户端重新读取 Snapshot。
- Step 和 Call 使用创建时冻结的配置快照。后续配置变更不得修改既有执行。
- Capability 必须先持久化 Call，再经过对应检查。系统必须先提交状态，再执行外部动作。
- 异常重启不得自动重试正在执行的 Call。副作用无法确认时，系统必须标记“可能已经执行”。

## 系统路径

```mermaid
flowchart LR
    CLIENT["Web UI / CLI / Extension"] --> ACCESS["Access Server"]
    ACCESS --> AGENT["Agent Runtime"]
    AGENT --> CONTEXT["Context Engine"]
    CONTEXT --> MODEL["Model Gateway"]
    MODEL --> AGENT
    AGENT --> INVOCATION["Invocation Runtime"]
    ACCESS --> INVOCATION
    INVOCATION --> EXECUTION["Execution Runtime"]
    EXECUTION --> RESULT["Result Pipeline"]
    RESULT --> CONTEXT
    AGENT --> STORE["SQLite WAL + Content Store"]
    INVOCATION --> STORE
    RESULT --> STORE
```

用户发起的 Direct Call 使用 `source=user`。模型声明的结构化 Call 使用 `source=llm`。两类 Call 都必须通过 Definition、Schema、目标和 Runtime 配置校验。只有 LLM-owned Call 进入 Policy、Review 和 Approval 流程。

## v1 范围

| 包含 | 不包含 |
|---|---|
| 单进程模块化单体 | 多用户隔离和对象级用户权限 |
| HTTP、SSE 和 Snapshot | 多机调度、故障接管和分布式事务 |
| Agent、Run、Step 和独立 Subagent | 持久任务队列和失联 Worker 自动恢复 |
| 可版本化 Resource 和配置快照 | 完整内部事件历史和 SSE 补发 |
| Direct Call、LLM Call、Policy 和 Review | 在 Server 进程中动态加载用户插件 |
| SQLite WAL、Content Store 和安全审计 | Web UI、CLI 或浏览器扩展的界面实现 |
| 每个 Call 一个受限 Worker | Windows 之外的平台 Sandbox 实现 |

## 实现基线

| 领域 | v1 设计 |
|---|---|
| 语言 | TypeScript `strict`、ESM |
| 运行时 | Node.js 24 LTS 为参考运行时。Bun 运行同一份共享核心 |
| 首发平台 | Windows 11 x64 和 arm64 |
| HTTP | Fastify、TypeBox、Ajv |
| 状态存储 | `better-sqlite3`、SQLite WAL、单连接 FIFO Store Command 队列 |
| 内容存储 | SHA-256 去重。小内容 inline，大内容使用不可变文件 |
| 隔离 | 每个 Call 一个 Worker。Windows 使用 `lens-sandbox-host` |
| 测试 | Vitest、fast-check、Node/Bun 兼容测试、恢复测试和安全测试 |

具体库是 v1 默认实现。替代实现必须保留相同的 Port、事务行为、安全限制和验收条件。

## 文档入口

| 目的 | 文档 |
|---|---|
| 快速理解请求、Agent、Call 和 Result 的主路径 | [Level 1 架构](./docs/architecture/harness-level1-architecture.md) |
| 确认系统行为、安全要求和不变量 | [Level 2 架构](./docs/architecture/harness-level2-architecture.md) |
| 查看 TypeScript、协议、数据库和事务实现 | [Level 3 架构](./docs/architecture/harness-level3-architecture.md) |
| 按实现领域阅读 Level 3 分册 | [Level 3 分册目录](./docs/architecture/harness-level3/) |
| 查询统一术语和对象关系 | [CONTEXT.md](./CONTEXT.md) |
| 查看编码 Agent 的项目规则 | [AGENTS.md](./AGENTS.md) |
| 查看 Claude Code 入口 | [CLAUDE.md](./CLAUDE.md) |

文档冲突时，以 Level 2 的行为和安全约束为准。Level 3 负责实现方法。Level 1 只提供总览。

## 许可证

本项目使用 [MIT License](./LICENSE)。
