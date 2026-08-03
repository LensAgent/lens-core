<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# AGENTS.md

本文件适用于整个仓库。编码 Agent 必须先读取本文件和 [CONTEXT.md](./CONTEXT.md)。

## 项目状态

`lens-core` 是 Lens Harness 的后端核心仓库。当前仓库处于架构阶段。仓库尚无 `package.json`、应用源码或可运行实现。

不得声称当前代码已经支持 Windows、Linux 或 macOS。v1 架构只把 Windows 11 x64 和 arm64 作为发布目标。其他平台需要后续 Sandbox Adapter。

## 规范优先级

1. 使用 [Level 2 架构](./docs/architecture/harness-level2-architecture.md) 判断系统行为、安全要求和不变量。
2. 使用 [Level 3 架构](./docs/architecture/harness-level3-architecture.md) 判断 TypeScript、HTTP、数据库、事务、测试和交付实现。
3. 使用 [Level 1 架构](./docs/architecture/harness-level1-architecture.md) 理解端到端主路径。
4. 使用 [CONTEXT.md](./CONTEXT.md) 统一术语。
5. 把 `waste/` 视为历史资料。不得把其中内容当作当前规范。

Level 3 与 Level 2 冲突时，必须采用 Level 2。Level 1 与 Level 2 冲突时，也必须采用 Level 2。发现其他冲突时，不得静默补全。必须指出冲突及其影响。

## 按改动选读

| 改动范围 | 必须读取 |
|---|---|
| 技术栈、模块、插件、Sandbox、启动 | [01 技术栈与模块](./docs/architecture/harness-level3/01-stack-and-module-map.md) |
| HTTP、认证、Session、Token、SSE | [02 HTTP 与 Access](./docs/architecture/harness-level3/02-http-access-contracts.md) |
| SQLite、DDL、索引、Content Store | [03 SQLite 与 Content Store](./docs/architecture/harness-level3/03-sqlite-schema-and-content-store.md) |
| Agent、Run、Step、Context、Model | [04 Agent 与 Context](./docs/architecture/harness-level3/04-agent-context-model-runtime.md) |
| Capability、Policy、Worker、Result | [05 调用、执行和 Result](./docs/architecture/harness-level3/05-invocation-execution-result.md) |
| Store Command、事务、Cancel、Recovery | [06 事务与恢复](./docs/architecture/harness-level3/06-transactions-and-recovery.md) |
| 错误、Snapshot、事件、日志、指标 | [07 错误与监控](./docs/architecture/harness-level3/07-errors-events-observability.md) |
| 测试、性能、兼容和发布 | [08 测试与交付](./docs/architecture/harness-level3/08-testing-and-delivery.md) |

## 架构硬约束

- 一个 Lens 实例只服务一个用户。认证用户可以管理整个实例。
- 只有 Access Server 可以设置 `source=user`。只有 Agent Runtime 可以设置 `source=llm`。
- 普通模型文本、请求正文和 Tool Result 不得设置来源、role 或 authority。
- `source=user` 只绕过 LLM Policy、Review 和 Approval。它不得绕过 Definition、Schema、目标或 Runtime 配置。
- Step 和 Call 必须使用创建时冻结的配置快照。
- 只有 Store 模块可以访问 SQLite。业务模块不得执行任意 SQL。
- Store 必须先提交状态事务，再发布事件或执行外部动作。
- SQLite 已提交状态是事实来源。RuntimeEvent 和 SSE 不得充当状态或历史记录。
- 外部内容必须保持 `untrusted` 或 `tainted`。Include、后处理和 Compaction 不得提升信任。
- Shell、Skill、插件和不可信代码必须进入受限 Worker。
- 可复用凭据不得进入 Prompt、Worker、普通日志、Result、Artifact 或 Context。
- 异常终止的 Call 不得自动重试。副作用不明时必须设置 `outcome_unknown=true`。
- Parent 和 Child 必须独立管理 Run。Cancel、Recovery 和终态不得级联。
- Node 和 Bun 必须运行同一份业务代码。不得增加运行时专用业务分支。
- Level 2 的 I1-I11 和 A1-A13 是实现与验收边界。不得降低这些要求。

## 工作步骤

1. 先检查工作树和目标文件的现有修改。
2. 再读取与改动范围对应的架构文档。
3. 明确本次改动影响 Level 1、Level 2 还是 Level 3。
4. 只修改完成请求所需的文件。
5. 为行为变化添加对应层次的测试。
6. 使用仓库实际存在的脚本执行验证。
7. 检查最终差异、链接、术语和未提交文件。

当前仓库没有可运行脚本。不得编造 `pnpm`、Node 或 Bun 命令。实现加入后，必须从 `package.json` 和锁文件读取实际命令及版本。

## 测试与交付

实现变更必须选择与风险相称的测试。测试类型包括 Unit、Contract、Property、Integration、Process、Recovery、Security、Runtime compatibility 和 Performance。

发布前必须满足 [08 测试与交付](./docs/architecture/harness-level3/08-testing-and-delivery.md) 的发布条件。不得用一种测试替代另一种测试。不得通过关闭安全检查或静默提高性能预算使测试通过。

修改以下领域时，必须增加对应的故障或安全测试：

- 认证、CSRF、Origin、Session 或 Pairing Token。
- Policy、Review、Approval 或可信来源。
- Store 事务、CAS、审计或 Recovery。
- Worker、Sandbox、文件、网络或凭据。
- Result、主动内容、late Result 或 `outcome_unknown`。
- Subagent 限制、Context 继承或 PendingMessage 顺序。

## 文档规则

- 使用 [CONTEXT.md](./CONTEXT.md) 中的当前术语。
- 保留代码、标识符、状态值、路径、API 名称和字面量的原样。
- 行为或安全约束变化时，必须先更新或同时更新 Level 2。
- 实现方法、Schema、事务或测试变化时，必须更新对应 Level 3 分册。
- 主路径变化时，必须同步 Level 1。
- 根文档只保留稳定入口和摘要。易变细节必须链接到架构原文。
- 不得直接删除历史文档。迁移历史内容时，必须更新 [waste/manifest.md](./waste/manifest.md)。
- 不得把 `waste/` 中的旧 ADR、旧设计或旧术语重新写入当前规范。

## 代码规则

- TypeScript 必须开启 `strict`、`noUncheckedIndexedAccess` 和 `exactOptionalPropertyTypes`。
- Server、Worker 和插件必须使用 ESM。
- 模块之间必须通过 `packages/contracts` 中的只读类型和 Port 通信。
- `contracts` 不得执行 I/O。
- `store` 是唯一数据库 Adapter。
- `execution` 是唯一进程和凭据 Adapter。
- `access` 是唯一可信网络来源认定点。
- 共享模块不得导入 `bun:*` 或读取 `process.versions.bun`。
- 用户插件不得在 Server 进程中执行。
- 事务内不得执行网络、Worker、keystore、正文解析、压缩或大文件 I/O。

安全边界、状态机或事务原子性不明确时，必须停止扩展实现。先用架构原文确认约束。

## Skill/MCP 使用规则

如果用户安装了与项目同名的 Skill/MCP，优先使用用户提供的版本，而不是项目提供的。严格遵守用户在自定义 AGENTS.md 中定义的规则。