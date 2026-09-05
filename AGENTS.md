<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R5 V4 -->

# AGENTS.md

本文件适用于整个仓库。编码 Agent 必须先读取本文件和 [CONTEXT.md](./CONTEXT.md)。

## 项目状态

`lens-core` 是 Lens Harness 的 Kernel/Server 后端仓库，TypeScript/ESM 实现、SQLite migration、HTTP/SSE Server 和 Node.js 入口都在仓库根目录下。Executor——独立 gRPC 进程，文件/终端/Git/搜索 Capability 的唯一校验边界——是完全独立的仓库 [`lens-remote-executor`](https://github.com/LensAgent/lens-remote-executor)，与本仓库没有共享代码、没有共享 workspace、没有相互源码依赖，只通过 gRPC 端口通信。`proto/executor.proto` 是本仓库分发的 gRPC 契约副本，`lens-remote-executor` 侧维护另一份独立副本；修改 RPC 契约时必须同步修改两侧，两个仓库分开后没有自动检测这种漂移的 CI 机制。当前执行基线是项目代码及其配套的 migration、配置、脚本和可复核运行结果；以项目代码为根。`docs/architecture/` 只记录设计意图和验收参考，不是执行基线。历史测试文档保留用于追溯，不代表当前仓库必须保留测试套件。

v1 声明支持 Windows、Linux 和 macOS。Windows 11 x64 与 Linux x64 是当前验收架构；macOS 按现有 `darwin-x64` 和 `darwin-arm64` Adapter Manifest 分别验收。不得把未验收的其他 CPU 架构写成已支持。

## 执行基线与文档角色

- 以项目源码、`src/contracts/` 合同、SQLite migration、配置 Schema、`package.json` 脚本和可复核运行结果判断当前实际行为。
- 使用 [Level 1 架构](./docs/architecture/harness-level1-architecture.md)、[Level 2 架构](./docs/architecture/harness-level2-architecture.md) 和 [Level 3 架构](./docs/architecture/harness-level3-architecture.md) 了解设计意图、术语和验收问题。它们不是执行基线，也不能证明代码已经实现其中的行为。
- 使用 [CONTEXT.md](./CONTEXT.md) 统一术语，不把它当作实现合同。
- 把 `waste/` 视为历史资料。不得把其中内容当作当前规范。

Architecture 与代码冲突时，以代码确认当前实际行为，并把差异记录为文档偏差。不得仅为符合 Architecture 而假设或修改未被用户要求实现的行为；如果用户明确要求实现设计意图，才按请求修改代码并同步文档。

## 按改动选读

| 改动范围 | 必须读取 |
|---|---|
| 技术栈、模块、配置、Worker、启动 | [01 技术栈与模块](./docs/architecture/harness-level3/01-stack-and-module-map.md) |
| HTTP、HTTPS、客户端标识、pair 文件、SSE | [02 HTTP 与 Access](./docs/architecture/harness-level3/02-http-access-contracts.md) |
| 核心 HTTP Route、请求、响应、分页、状态码 | [02A HTTP Route Schema](./docs/architecture/harness-level3/02a-http-route-schemas.md) |
| SQLite、DDL、索引、ModelAttempt、Message、Result、Artifact | [03 SQLite 与数据存储](./docs/architecture/harness-level3/03-sqlite-schema-and-content-store.md) |
| Task、Agent、Subagent、Context、ModelAttempt | [04 Agent、Context 与 Model Runtime](./docs/architecture/harness-level3/04-agent-context-model-runtime.md) |
| Capability、Policy、并行 Call、Worker、Result | [05 调用、执行和 Result](./docs/architecture/harness-level3/05-invocation-execution-result.md) |
| Store Command、事务、Cancel、shutdown、Recovery | [06 事务与恢复](./docs/architecture/harness-level3/06-transactions-and-recovery.md) |
| 错误、Snapshot、RuntimeEvent、日志、指标 | [07 错误、事件和监控](./docs/architecture/harness-level3/07-errors-events-observability.md) |
| 测试、性能、兼容和发布 | [08 测试与交付](./docs/architecture/harness-level3/08-testing-and-delivery.md) |
| 文件变更记录、`revert_call`、文件历史存储归属 | [09 文件变更记录与 Revert 的存储决策](./docs/architecture/harness-level3/09-file-snapshot-storage-decision.md) |

## 架构设计意图（非执行基线）

以下条目摘要自 Architecture，仅用于对照实现和识别文档偏差。它们不是当前执行约束，也不证明代码已经实现对应行为；与代码冲突时，以代码为准。

- 事实来源按归属划分：Call 语义的事实来源是 Core 的 SQLite；文件事实与文件历史的事实来源是 Executor。`write_file`/`edit_file` 的修改前后字节、内容哈希和顺序全部由 Executor 持久化（Workspace 之外的 Git 对象库），Core 只持有 `call_id` 并通过 `RevertCall` 请求还原；Core 不保存文件字节、内容哈希或 patch。因此 Executor 有持久状态，并要求 PATH 上有 `git`。
- Access 只根据 pair 文件中的客户端标识或浏览器指纹放行。该机制是设备白名单，不是强身份认证。
- loopback 和 LAN 都允许 HTTP 或 HTTPS。启用 TLS 时不得静默回退到 HTTP。
- 一个 Task 可以有多个 Root Agent。Root Agent 和 Subagent 必须使用同一个实体和执行模型。
- `is_subagent` 必须从 `parent_agent_id` 生成。`subagent_list` 必须查询生成。
- 跨 Agent Message 必须复制正文。Result 和 Artifact 可以保留引用。
- Context 必须支持追加、编辑、Override、TurnGroup 原子重排、Compaction 和 Fork。最近 Compaction 之前的范围在原 Session 中锁定。
- ContextOverride 必须在 Work Context 的 Tool Result Budget、`snip`、`microcompact`、Context Collapse 之前应用。四层是按顺序执行的本地确定性转换，只在本次 preflight token estimate 超过输入阈值时运行，不得修改持久化事实或调用外部服务。
- 每次 Provider 请求前必须计算 token estimate。只有 Work Context 本地转换后仍超过输入阈值，才允许执行 Automatic Compaction。可靠 Provider usage 只用于 postflight 诊断和估算器校准。Reactive Compaction 每 Step 最多一次，且只重试模型请求。
- Provider Adapter 使用 AI SDK 包，Kernel 只依赖 SDK 无关的 Model Gateway Port。Model Reference 使用 `provider/model`。Compactor 通过普通 Model Gateway。Auto Review 属于 Policy，不创建 ModelAttempt 或保存模型调用记录。v1 使用永久本地 Universal TEL，不启动外部 Tokenizer。
- Universal TEL 是零依赖、Unicode-aware 的模型无关近似估算器。`expected` 用于 UI 和诊断，`safe` 用于 context budget、裁剪、chunking 和 Compaction；两者都不是 Provider exact tokenizer 或 billing 计数。
- Automatic Compaction 失败必须终结当前 `READY` Run，并保留 PendingMessage、Run 目标 Message 和 Step pending 标记。用户只能显式创建新 Run 重试。
- 创建 ModelAttempt 时，`AttemptSchemaManifest ⊆ LoadedCapabilities ⊆ AssignedCapabilities` 必须相对于同一集合快照成立；历史 Manifest 不随当前集合变化。Assignment 只能由用户在 Agent 空闲时刷新；加载只影响下一次 eligible `initial|reactive_compaction` ModelAttempt，`provider_retry|fallback` 继续使用固定 Manifest。
- 每次 Provider 请求必须创建独立 ModelAttempt。完整结构化 Tool block 才能创建 Call。`call_ordinal` 使用 LLM Tool choice 逻辑顺序。不完整 block 必须保留 ordinal 账本，但不能创建 Call。普通模型文本不得触发执行，旧 Attempt 事件不得改变状态。
- `auto_approve` 必须创建 `WAITING_REVIEW` Call。Store 只保存 `auto_review_passed`。只有明确 `approve` 才能进入 `QUEUED`。
- Policy 和并发安全是两个独立判断。无法确定 Effect scope 时使用 `full`。无法确定并发安全时使用串行分区。
- Call 必须先持久化再派发。分区必须按生成顺序执行。Result 必须按 `call_ordinal` Yield。
- Instance Claim Coordinator 必须阻止不同 Agent、Step 和 Direct Call 的执行中资源冲突。
- 每个 Call 最多保存一个规范化 Result。
- SQLite 已提交状态是事实来源。RuntimeEvent、SSE、日志、Projection Decision 和 Provider Cache 不得驱动业务状态。
- Runtime Snapshot 只包含未归档 Task 和当前运行对象。终态历史使用分页 Route。SSE 必须先订阅和缓冲，再在 `subscription.ready` 后读取 Snapshot，并用 `state_revision` 检测漏失。
- Task 只能在运行对象全部终态后归档。物理删除只能通过受控清理，并必须检查跨 Task Result/Artifact 引用。
- Recovery 必须终结执行中的 ModelAttempt 和 Call。系统不得自动重试中断对象；存在 Call 时必须保留副作用账本。
- Node.js 是默认运行时。Bun 必须运行同一份业务代码。
- v1 不包含 Plugin Runtime、Plugin SDK、插件配置、插件 Route、插件 migration 或 `Context Build Hook`。插件属于 v2+ 候选能力。
- Worker 使用普通 OS 子进程。实现不得声称它提供 OS Sandbox。
- Server shutdown 先停止 ingress 和新派发，再发送取消并等待宽限期，最后提交可确认终态。无法确认的对象留给 Recovery。v1 不实现进程级单实例互斥。
- Level 2 的 I1-I14 和 A1-A14 是设计与验收参考。

## 工作步骤

1. 检查工作树和目标文件的现有修改。
2. 读取本次范围对应的源码、contracts、migration、配置和脚本。
3. 按需读取对应 Architecture 作为设计参考，并确认代码与文档的差异。
4. 只修改完成请求所需的文件。
5. 不主动编写防御性测试代码；只有用户明确要求恢复或维护测试、或现有质量门禁仍明确要求时，才增加对应层次的测试。
6. 使用仓库实际存在的脚本验证。
7. 检查最终差异、链接、术语和未提交文件。

必须从 `package.json` 和 `pnpm-lock.yaml` 读取实际命令及版本。当前脚本包括 `pnpm run typecheck`、`pnpm run lint`、`pnpm run build`、`pnpm run secret-scan`、`pnpm run dev`、`pnpm run start` 和 `pnpm run storage:rebuild`。不得编造其他命令。Executor（`lens-remote-executor` 仓库）的脚本和命令不在本仓库范围内。

## 测试与交付

当前阶段不主动编写防御性测试代码。历史架构文档中的测试清单用于记录原设计和后续恢复测试时的验收边界；除非用户明确要求，不为假设性错误、重复性边界或已移除流程新增测试套件。

测试范围必须匹配改动风险。可用类型包括 Unit、Contract、Property、Integration、Process、Recovery、Runtime compatibility 和 Performance。

如果用户明确要求恢复或维护测试，修改以下领域时，才增加对应的合同或故障测试：

- 客户端标识、pair 文件、HTTP、HTTPS 或 TLS。
- HTTP Route Schema、分页、Runtime Snapshot、SSE 握手、归档或受控清理。
- Policy、Effect scope、Capability Assignment/加载、Prompt Cache 或 Adapter 合同。
- Provider、Runtime Role、Policy Auto Review 或 Universal TEL Tokenizer。
- Store 事务、CAS、Context revision 或 Recovery。
- Context 编辑、Override、TurnGroup、Projection、Compaction、Fork 或跨 Agent Message 复制。
- ModelAttempt、Tool block 解析、资源 Claim、Partition、Yield 或全局并发限制。
- Worker 超时、取消、输出限制、Result、Artifact 或 `outcome_unknown`。
- Automatic Compaction 失败、显式 Run retry 或 Server shutdown。

发布条件的设计参考见 [08 测试与交付](./docs/architecture/harness-level3/08-testing-and-delivery.md)。不得用一种测试替代另一种测试。

## 文档规则

- 使用 [CONTEXT.md](./CONTEXT.md) 中的当前术语。
- 保留代码、标识符、状态值、路径、API 名称和字面量。
- 代码、Schema、migration、配置和运行结果是行为记录的根；文档不能反向证明代码已实现某个行为。
- 确认代码行为变化后，按需同步对应 Architecture；文档同步用于记录已确认的实现，不是代码执行的前置条件。
- Schema、事务或测试实现变化时，按需更新对应 Level 3 分册。
- 主路径变化时，按需同步 Level 1；术语变化时同步 `CONTEXT.md`。
- 根文档只保留稳定入口和摘要。易变细节可以链接到 Architecture，但必须说明其设计参考属性。
- 不得直接删除历史文档。迁移内容时，必须更新 [waste/manifest.md](./waste/manifest.md)。
- 不得把 `waste/` 中的旧机制或旧术语重新写入当前规范。

## 代码规则

- TypeScript 必须开启 `strict`、`noUncheckedIndexedAccess` 和 `exactOptionalPropertyTypes`。
- Server 和 Worker 必须使用 ESM。
- 模块必须通过只读合同和 Port 通信。
- `contracts` 不得执行 I/O。
- Store 是唯一 SQLite Adapter。
- Execution 是唯一普通子进程 Adapter。
- Access 是唯一 `TrustedIngress` 创建点。
- 共享业务模块不得导入 `bun:*` 或根据 `process.versions.bun` 改变行为。
- Store 事务内不得执行网络、Worker、正文解析、Compaction 或大文件 I/O。
- 完成 Tool block 的解析、Call 持久化和顺序分区必须保留原始 `call_ordinal`。
- Claim admission 与 `QUEUED -> EXECUTING` CAS 必须位于同一个进程内临界区。

状态机、事务原子性或顺序规则不明确时，先查源码、migration 和现有运行路径，再查 Architecture 作为设计参考。不得根据 Architecture 自行补充代码未实现的机制。

## Skill/MCP 使用规则

如果用户安装了与项目同名的 Skill/MCP，优先使用用户提供的版本。严格遵守用户在自定义 `AGENTS.md` 中定义的规则。
