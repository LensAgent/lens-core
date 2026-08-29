# Lens Harness v1 后续计划

日期：2026-08-17
范围：`lens-core` 当前仓库，以及需要与 `lens-facet` 协同的用户界面工作。
计划原则：本文件只保留未完成工作。已经完成的仓库卫生、Git 历史清理、推送和审计不再作为计划任务重复列出。

当前阶段：暂不编写测试代码、生成发布证据、运行测试、构建或启动服务。本文件只记录后续实现边界、技术决策和验收条件。

## 1. v1 范围和已确定决策

### v1 平台

v1 对外声明支持 Windows、Linux 和 macOS。平台名称与架构必须分开表达。声明操作系统时，不得暗示所有 CPU 架构都受支持。当前 Adapter Manifest 已出现 `windows-x64`、`linux-x64`、`darwin-x64` 和 `darwin-arm64`。后续必须把这些目标与实际启动检测、平台 Adapter 和发布验证统一。用户文档必须使用 macOS 名称。

### v1 Tokenizer

v1 使用永久的本地 Universal TEL estimator，不把它描述为临时 fallback，也不启动外部 tokenizer。实现依据同目录的 [`tokenizer_design.md`](./tokenizer_design.md)：零依赖、`O(n)`、Unicode-aware、按 run 分类，并同时产出 `expected` 和面向预算的 `safe` 估算。它是模型无关的近似算法，不是任何 Provider 的 exact tokenizer，不能用于账单级计费或声称固定误差。

### `call_ordinal` 决策

`call_ordinal` 必须保留，不能改为从 Full Context 推理。

- 它是同一 ModelAttempt 内 Provider Tool ordinal 的持久化账本键，必须覆盖完整 Tool block 和不完整 Tool block 的 ordinal 空位。
- Full Context 主要保存已提交的 Message、Result 和 Artifact。它看不到未形成 Call 的不完整 block，也不能可靠保留流式 block 的到达顺序、Provider ordinal 或并发完成顺序。
- Call 可以并发执行并乱序完成，但必须按生成顺序分区、按原 ordinal Yield 和重放。插入时间、完成时间、`call_id` 或 RuntimeEvent 都不能替代该顺序。
- Full Context 可以用于未来请求的展示和模型输入。它不能作为执行账本来重建历史 Call 顺序。只有在所有 block 已完整且原始顺序仍被额外保留时，文本顺序才可能辅助推断。这个场景仍不足以替代 `call_ordinal`。

因此，v1 继续使用 `call_ordinal = Provider Tool ordinal`，保留 incomplete ordinal ledger，并将其用于分区 admission、Result Yield、历史分页、Recovery 和副作用账本。

## 2. 当前未完成项

| 分类 | 当前代码事实 | 后续影响 |
|---|---|---|
| Model Adapter 边界 | `AgentRuntime` 只依赖 `ModelGatewayPort`；AI SDK Provider 创建集中在 `apps/server/src/modules/model/model-gateway.ts`。 | 仍需完成 Provider/平台的动态兼容、取消/超时和发布验证。 |
| 平台声明 | Adapter Manifest、启动检测、CI、`AGENTS.md`、Level 1/2/3 和 README 已统一为 Windows、Linux、macOS 及四个已声明架构。 | 三平台实际启动、关闭和发布矩阵仍待验证。 |
| Tokenizer | Context Builder 默认使用 Universal TEL；旧 `mode=unavailable` 只作为配置兼容输入，显式传入不可用 Port 时才会跳过阈值层。 | 仍需完成动态合同验证、Provider usage 校准和完整请求路径验收。 |
| 测试与发布 | `package.json` 没有 `test` script。架构文档仍定义完整测试层次和发布门槛。 | 测试代码和发布证据继续延期。后续必须恢复与风险匹配的验证矩阵。 |
| 提交前防护 | `pnpm run secret-scan` 检查工作树、暂存区、最近 20 个提交和运行态路径忽略规则；不回显疑似凭据内容。 | Provider 侧旧 Key 撤销仍需外部操作。 |

## 3. 后续任务

### P0. 凭据轮换和提交前防护

- 在 Provider 服务端撤销并重新生成此前可能暴露过的旧 Key。只修改当前 Git 文件或清理 Git 历史不能撤销已经进入 Provider 日志、外部日志或第三方系统的凭据。

验收：旧 Key 已在 Provider 侧失效。仓库内 `pnpm run secret-scan` 能够发现新 Secret、运行态数据库、日志、Artifact、构建产物和测试输出，并允许公开模板与架构文档通过。

### P1. 闭合 Kernel / Adapter 合同并统一平台声明

优先级：最高。

- 定义并实现 Kernel-owned 的 Model Gateway Port。Port 只表达 Frozen Provider Request、流事件、结构化 Tool block、usage、错误、取消和超时语义，不暴露 `LanguageModel`、AI SDK 对象或 SDK-specific 类型。
- 将 `ai`、`@ai-sdk/openai`、`@ai-sdk/openai-compatible` 和 `@ai-sdk/anthropic` 的依赖收敛到 Model Adapter。`AgentRuntime` 只依赖 Port 和合同类型。
- 将 `AGENTS.md`、Level 2、相关 Level 3 分册、Adapter Manifest、启动检查、CI/发布矩阵和用户文档统一为 v1 支持 Windows、Linux、macOS。保留架构目标的显式架构列表。Windows/Linux 当前目标为 x64。macOS 按现有 `darwin-x64` 与 `darwin-arm64` Manifest 分别验收。未验收的架构不得写成已支持。
- 固定 Provider Secret 的解析、脱敏、错误和重试边界。Config、Snapshot、RuntimeEvent、日志和诊断只能返回引用或 `<redacted>`。

验收：Kernel 可替换 Provider Adapter。核心模块不导入 SDK。不兼容的平台或 Adapter fail-closed。完整 `runtime_contract_digest` 可解释且稳定。三种 v1 操作系统的声明与实际装配一致。

### P2. Context、永久 Tokenizer 和模型请求完整性

- 保持 Full Context、Work Context、ContextOverride、TurnGroup、Projection、Compaction、Fork 和 Frozen Sampling Round 的不可变边界。
- 按 [`tokenizer_design.md`](./tokenizer_design.md) 实现并接入永久的 Universal TEL estimator：一次 Unicode 扫描、轻量 run segmentation、分类 `Latin/Han/Kana/Hangul/digit/punctuation/code/URL/UUID/hash/emoji/other`，使用稳定的 expected/safe 权重，保持零依赖和 `O(n)`。
- 为该实现定义稳定的 `tokenizer_id`、版本、`TokenizerPort` 行为和近似语义。默认使用该实现，不再以 `unavailableTokenizer` 作为正常 v1 路径。`countTokens`、`slice` 和 `sliceTail` 必须明确使用 expected 还是 safe。它们不能把字符数或 byte 数伪装成 exact token 数。
- Context preparation 应先把实际准备发送给 Provider 的结构表示序列化或转换，再进行估算。UI/诊断使用 expected。context window、chunking、truncation、tool result budget 和 compaction 使用 safe。系统必须保留 `estimated`/`budget_verified` 等可信度标记。
- 每次 Provider 请求前执行 preflight estimate。Provider 返回的可靠 usage 只用于 postflight 诊断和校准。它不得修改已冻结 Attempt、Full Context 或 Canonical State。Provider 拒绝过长输入时仍可进入 Reactive Compaction。
- 完成 Provider Cache 的能力声明、Prefix Manifest、命中/未命中诊断和配置变化边界，确保 Cache 不成为业务事实来源。
- 明确 Compaction 失败、Reactive Compaction、Provider retry、fallback 和显式新 Run retry 的状态转移，并保留 PendingMessage、目标 Message 和 Step pending 标记。

验收：任意 Context 编辑、配置热加载、retry/fallback 或 compaction 都不会修改已冻结 Attempt。近似预算不会被报告为 exact tokenizer。超限和失败路径可解释、可恢复、不可隐式重试。

### P3. Execution、权限隔离和 Recovery

- 保持 Call 先持久化再派发。`call_ordinal` 必须等于 Provider Tool ordinal。完整和不完整 block 都要保留连续 ordinal 账本。分区按生成顺序执行。Result 按 `call_ordinal` Yield。
- 保持 Claim admission 与 `QUEUED -> EXECUTING` CAS 的同进程临界区。不得使用 Full Context、事件顺序、插入顺序或完成顺序推断 Call 的规范执行顺序。
- 给 Worker 的输入、环境变量、工作目录、超时、取消、输出上限、Artifact 和 `outcome_unknown` 建立完整 Port/Adapter 合同。
- v1 的 Worker 仍只是普通 OS 子进程，不得称为 OS Sandbox。真正的 Sandbox Grant、文件/网络/进程权限隔离和平台实现不纳入当前 v1 完成条件。
- 覆盖启动 Recovery、Server shutdown、取消宽限期、无法确认的对象、Call 副作用账本和单一规范化 Result。

验收：冲突资源不会并发执行。乱序完成不会改变生成顺序。崩溃和取消不会重复副作用。已提交 SQLite 状态是唯一事实来源。无法确认的执行明确进入 Recovery 状态。

### P4. Capability、Skill 和 LSP

- 继续以 `CapabilityDefinition`、Assigned/Loaded/Attempt Schema Manifest 和 `CapabilitySearch` 作为模型可见能力边界。
- 补齐 Skill instruction、LSP 和外部工具的 Adapter 合同、版本、Schema、Effect scope、并发分析、取消、超时和持久化语义。
- 保证未知、过期、越权或不兼容能力 fail-closed。历史 Attempt 不因当前 Registry 变化而改写。

验收：任何 v1 可调用能力都有版本化 Definition 和 Policy。Capability 的 materialization、tool order、`call_ordinal` 和执行权限均可追溯。

### P5. 用户控制面和跨仓库集成

- `lens-core` 继续保持后端核心职责。`lens-facet` 负责完整用户可见的控制面，而不是只做状态 Dashboard。
- UI 需要覆盖 Snapshot/SSE 握手、Task/Agent/Session/Run/Step、Context 编辑与 Preview、Capability Assignment/Load、Policy 审批、Call/Result/Artifact、Config、Pair、Recovery、归档和分页历史。
- 所有写操作使用 revision/CAS、幂等键和明确错误。SSE 只传递通知。UI 必须在 `subscription.ready` 后读取 Snapshot，并用 `state_revision` 检测漏失。
- 将用户确认、等待输入、Auto Review、取消、重试和恢复显示为可操作状态，确保用户始终能看到并控制副作用。

验收：常用 Agent 工作流可以在 UI 中完成。断线重连后不会依赖事件补齐状态。高风险 Call 没有隐式执行路径。

### P6. 测试、兼容和发布验收

状态：延期，直到用户明确允许恢复测试代码和发布证据。

- 依照 `docs/architecture/harness-level3/08-testing-and-delivery.md` 恢复 Unit、Contract、Property、Integration、Process、Recovery、Runtime compatibility 和 Performance 层次。一种测试不能替代另一种测试。
- 首先覆盖 Access/Config/Adapter/Store/Context/Tokenizer/Call/Worker/Recovery/SSE 等高风险合同，再补跨模块和进程测试。
- 使用 `package.json` 和 `pnpm-lock.yaml` 的实际命令：`pnpm run typecheck`、`pnpm run lint`、`pnpm run build`、`pnpm run dev`、`pnpm start`。当前没有 `test` script，恢复测试时应明确新增命令和依赖。
- Node.js 是默认运行时。Bun 必须运行同一份业务代码。平台兼容矩阵覆盖 Windows、Linux 和 macOS，并分别覆盖已声明的架构。未完成验证不得写成发布支持。
- 发布前补充可审计的发布证据、迁移策略、Secret 扫描、依赖审计、归档/恢复演练和回滚说明。

验收：每一个 Level 2 I1-I12/A1-A12 不变量都有对应代码路径和适当验证。发布说明不超出实际平台、测试和安全边界。

## 4. 明确延期到 v2

以下能力不属于 v1 完成条件，也不应作为 v1 的隐式依赖：

- **长期 Memory**：独立 Memory 对象、来源/作用域、召回、过期、冲突、隐私、用户查看/编辑/删除，以及与 Context 的注入和撤回合同。
- **Plugin Runtime**：Plugin SDK、插件配置、插件 Route、插件 migration、`Context Build Hook`、安装/升级/卸载、信任和兼容策略。v1 不注册插件字段或 `/api/v1/plugins`，不从工作区 Markdown 加载插件命令。

OS Sandbox 仍不属于当前 v1。是否与 v2 同期实现，待另行定义安全合同、平台实现和验收范围。

## 5. 当前不做和证据等级

- 当前不恢复测试套件、不新增测试数据、不生成发布证据、不运行测试或构建门禁。
- 不把 `waste/` 历史资料整体删除或改写，不把历史机制重新写入当前规范。
- **代码事实**：上文列出的当前源码、架构和配置行为。实施前必须重新核对实际行号。
- **代码推断**：P1-P5 对 v1 Harness 完整性的实现边界和优先级判断，实施时以 Level 2 为准。
- **源码证据不足**：本轮未通过运行时验证断言 Provider、SQLite、Worker、SSE、Tokenizer 或 Recovery 的动态行为已经完成。
- **待运行验证**：P6 的测试、类型检查、Lint、Build、Node/Bun 兼容、三平台启动/关闭、恢复和发布证据。
