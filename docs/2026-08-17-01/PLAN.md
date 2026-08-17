# Lens Harness 后续计划

日期：2026-08-17
范围：`lens-core` 当前仓库，以及需要与 `lens-facet` 协同的用户界面工作。
本轮边界：只处理仓库卫生、当前配置脱敏和计划记录；不编写测试代码，不生成发布证据，不运行测试、构建或服务。

## 1. 当前基线

### 已完成或本轮完成

- `lens-core` 已具备启动、Access、Config、Task/Agent、Context、Model、Capability、Policy、Execution、Result、MCP、SSE、Observability、Recovery 和 Maintenance 的核心模块。
- CORE-01 至 CORE-22 已有 HTTP Route 注册；具体 Route 合同以 `docs/architecture/harness-level3/02a-http-route-schemas.md` 为准。
- Git 中只保留不含真实凭据、私有端点或 TLS 路径的 `config/lens.example.jsonc`；本地 `config/lens.jsonc` 可能包含这些敏感值，已被 Git 忽略。
- 本地 pair 文件、SQLite、Artifact、日志、构建输出、依赖、Secret 文件、测试输出和生成压缩包已加入 `.gitignore`；已跟踪的历史日志和生成压缩包从 Git 索引移除，但 `waste/` 历史文档仍保留。

### 当前事实与限制

| 分类 | 代码事实 | 影响 |
|---|---|---|
| Model Adapter 边界 | `apps/server/src/modules/agent/runtime.ts:1` 直接导入 `ai`，同时在 Agent Runtime 内调用模型 SDK 相关函数。 | Kernel 与 Provider Adapter 的依赖边界仍未完全闭合。 |
| Provider Adapter | `apps/server/src/modules/model/model-gateway.ts:1-4` 集中创建 AI SDK Provider，但 Agent Runtime 仍持有 SDK 类型和调用路径。 | 需要抽出稳定的 Kernel Model Gateway Port，并把 SDK 类型限制在 Adapter。 |
| 平台声明 | `apps/server/src/modules/adapters/manifests.ts:25` 仍声明 `darwin-x64` 和 `darwin-arm64`；当前项目首发目标只有 Windows 11 x64 和 Linux x64。 | Adapter Manifest、启动检测和发布说明存在平台范围漂移。 |
| Tokenizer | `apps/server/src/modules/context/projection.ts:18-24` 使用 `unavailableTokenizer`；超阈值 Projection 会记录 `tokenizer_unavailable` 并跳过 token 层。 | 当前 token 预算只能作为未验证诊断，不能作为完整 Harness 的可靠预算依据。 |
| 扩展边界 | `AGENTS.md:61-62` 明确 v1 不包含 Plugin Runtime、Plugin SDK 和 OS Sandbox。 | Plugin、Sandbox、Context Build Hook 属于后续范围，不能伪装成当前能力。 |
| 测试与发布 | `package.json:10-15` 只有 `typecheck`、`lint`、`build`、`dev` 和 `start`，没有测试脚本；`docs/architecture/harness-level3/08-testing-and-delivery.md:9-22` 仍定义完整测试层次。 | 本轮不写测试和发布证据；后续必须恢复与风险匹配的验证矩阵。 |

## 2. 完成 Harness 的工作分层

```mermaid
flowchart TD
    H0[仓库与凭据卫生] --> H1[Kernel / Adapter 边界]
    H1 --> H2[Context / Token Budget]
    H1 --> H3[Execution / Sandbox / Recovery]
    H2 --> H4[Capability / Plugin / Skill]
    H3 --> H4
    H2 --> H5[长期 Memory]
    H4 --> H6[用户控制面与 lens-facet]
    H5 --> H6
    H6 --> H7[测试、兼容与发布验收]
```

## 3. 后续任务

### P0. 凭据和仓库卫生

状态：本轮完成清理；外部密钥轮换待执行。

- 立即在 Provider 服务端撤销并重新生成本轮之前已经暴露过的旧 Key。只修改 Git 当前文件不能撤销已经进入历史或外部日志的凭据。
- 建立提交前 secret scan 和忽略规则检查。检查范围应覆盖已跟踪文件、暂存区和最近提交，不把 `<redacted>`、环境变量名称或 `client_id` 摘要误判为 Secret。
- 保持 `config/lens.example.jsonc` 为不含真实凭据、私有端点和 TLS 路径的模板；实际 `config/lens.jsonc` 只在本地存在，Provider Key 通过 `CUSTOM_PROVIDER_1_API_KEY` 等环境变量提供。
- 继续保留 `waste/` 历史资料和当前架构文档；不要用宽泛规则忽略 `docs/`，否则会遮蔽规范和本计划。

验收：当前提交和暂存区没有 Provider Key、pair 数据库、日志、运行态文件或构建产物；旧 Key 已在 Provider 侧失效。

### P1. 闭合 Kernel / Adapter 合同

优先级：最高。

- 定义并实现 Kernel-owned 的 Model Gateway Port。Port 只表达 Frozen Provider Request、流事件、结构化 Tool block、usage、错误、取消和超时语义，不暴露 `LanguageModel`、AI SDK 对象或 SDK-specific 类型。
- 将 `ai`、`@ai-sdk/openai`、`@ai-sdk/openai-compatible` 和 `@ai-sdk/anthropic` 的依赖收敛到 Model Adapter；`AgentRuntime` 只依赖 Port 和合同类型。
- 让 `AdapterManifest` 的平台、Runtime、Effect scope、并发、取消、超时、Recovery 和 Port version 与实际装配一致。v1 只声明 Windows 11 x64 和 Linux x64；Darwin 若要支持必须另立版本和验收范围。
- 固定 Provider Secret 的解析、脱敏、错误和重试边界。Config、Snapshot、RuntimeEvent、日志和诊断只能返回引用或 `<redacted>`。

验收：Kernel 可替换 Provider Adapter；核心模块不导入 SDK；不兼容的平台或 Adapter fail-closed；完整 `runtime_contract_digest` 可解释且稳定。

### P2. Context、Tokenizer 和模型请求完整性

- 保持 Full Context、Work Context、ContextOverride、TurnGroup、Projection、Compaction、Fork 和 Frozen Sampling Round 的不可变边界。
- 为 `TokenizerPort` 选择一个可交付策略：可靠 tokenizer Adapter、受明确误差合同约束的本地估算器，或继续使用 unavailable 但把所有预算决策标记为未验证。不能把 byte/字符数冒充 Provider token。
- 完成估算器校准和 Postflight 诊断：每次 Provider 请求先 preflight estimate；只有本地 Work Context 转换仍超阈值才允许 Automatic Compaction；Provider usage 只用于校准。
- 完成 Provider Cache 的能力声明、Prefix Manifest、命中/未命中诊断和配置变化边界，确保 Cache 不成为业务事实来源。
- 明确 Compaction 失败、Reactive Compaction、Provider retry、fallback 和显式新 Run retry 的状态转移，并保留 PendingMessage、目标 Message 和 Step pending 标记。

验收：任意 Context 编辑、配置热加载、retry/fallback 或 compaction 都不会修改已冻结 Attempt；超限和失败路径可解释、可恢复、不可隐式重试。

### P3. Execution、权限隔离和 Recovery

- 保持 Call 先持久化再派发、按 `call_ordinal` 记录和 Yield、分区按生成顺序执行，以及 Claim admission 与 `QUEUED -> EXECUTING` CAS 的同进程临界区。
- 给 Worker 的输入、环境变量、工作目录、超时、取消、输出上限、Artifact 和 `outcome_unknown` 建立完整 Port/Adapter 合同。
- v1 的 Worker 只是普通 OS 子进程。若目标是具备安全执行能力的完整 Harness，后续必须设计真正的 Sandbox Grant、文件/网络/进程权限隔离和平台实现；在此之前不得把 Worker 称为 Sandbox。
- 覆盖启动 Recovery、Server shutdown、取消宽限期、无法确认的对象、Call 副作用账本和单一规范化 Result。

验收：冲突资源不会并发执行；崩溃和取消不会重复副作用；已提交 SQLite 状态是唯一事实来源；无法确认的执行明确进入 Recovery 状态。

### P4. Capability、Skill、LSP 和 Plugin 扩展

- 继续以 `CapabilityDefinition`、Assigned/Loaded/Attempt Schema Manifest 和 `CapabilitySearch` 作为模型可见能力边界。
- 补齐 Skill instruction、LSP 和外部工具的 Adapter 合同、版本、Schema、Effect scope、并发分析、取消、超时和持久化语义。
- v2+ 再设计 Plugin Runtime、Plugin SDK、插件配置、插件 Route、插件 migration 和 `Context Build Hook`。插件不能通过工作区 Markdown 或未注册命令绕过 Registry、Policy 或 Store。
- 明确插件安装、升级、卸载、信任、版本兼容和历史 Attempt Manifest 的保留策略。

验收：任何可调用能力都有版本化 Definition 和 Policy；未知、过期、越权或不兼容能力 fail-closed；历史 Attempt 不因当前 Registry 变化而改写。

### P5. 长期 Memory

- 当前 Context/Compaction 解决的是 Session 内上下文，不等于长期 Memory。定义独立的 Memory 对象、来源、作用域、用户查看/编辑/删除、召回、过期、冲突和隐私策略。
- Memory 写入必须经过明确 Capability/Policy；模型不能隐式把任意上下文写入长期存储。
- 设计 Memory 与 Context 的只读注入边界、digest、版本和撤回语义，不允许 Memory 直接成为 Canonical State 的旁路。

验收：用户可以发现、修改和删除 Memory；每次注入可追溯到稳定来源；删除和撤回不会留下不可见的有效副本。

### P6. 用户控制面和跨仓库集成

- `lens-core` 继续保持后端核心职责；`lens-facet` 负责完整用户可见的控制面，而不是只做状态 Dashboard。
- UI 需要覆盖 Snapshot/SSE 握手、Task/Agent/Session/Run/Step、Context 编辑与 Preview、Capability Assignment/Load、Policy 审批、Call/Result/Artifact、Config、Pair、Recovery、归档和分页历史。
- 所有写操作使用 revision/CAS、幂等键和明确错误；SSE 只传递通知，UI 必须在 `subscription.ready` 后读取 Snapshot，并用 `state_revision` 检测漏失。
- 将用户确认、等待输入、Auto Review、取消、重试和恢复显示为可操作状态，确保用户始终能看到并控制副作用。

验收：常用 Agent 工作流可以在 UI 中完成，断线重连后不会依赖事件补齐状态；高风险 Call 没有隐式执行路径。

### P7. 测试、兼容和发布验收

状态：按用户要求延期，本轮不写代码、不运行门禁、不生成发布证据。

- 依照 `docs/architecture/harness-level3/08-testing-and-delivery.md` 恢复 Unit、Contract、Property、Integration、Process、Recovery、Runtime compatibility 和 Performance 层次；一种测试不能替代另一种测试。
- 首先覆盖 Access/Config/Adapter/Store/Context/Call/Worker/Recovery/SSE 等高风险合同，再补跨模块和进程测试。
- 使用 `package.json` 和 `pnpm-lock.yaml` 的实际命令：`pnpm run typecheck`、`pnpm run lint`、`pnpm run build`、`pnpm run dev`、`pnpm start`。当前没有 `test` script，恢复测试时应明确新增命令和依赖。
- Node.js 是默认运行时；Bun 必须运行同一份业务代码。发布矩阵只声称 Windows 11 x64 和 Linux x64，除非新增平台合同和验证。
- 发布前补充可审计的发布证据、迁移策略、Secret 扫描、依赖审计、归档/恢复演练和回滚说明。

验收：每一个 Level 2 I1-I12/A1-A12 不变量都有对应代码路径和适当验证；发布说明不超出实际平台、测试和安全边界。

## 4. 当前不做的事项

- 不在本次仓库卫生提交中恢复测试套件或新增测试数据。
- 不把 `waste/` 历史资料整体删除或改写。
- 不把 Plugin Runtime、Plugin SDK、OS Sandbox、长期 Memory 或外部 Tokenizer 宣称为当前 v1 已完成能力。
- 不通过 Git 历史重写假装已经撤销曾经暴露的凭据；旧 Key 必须在 Provider 侧轮换。是否需要历史清理应作为单独的安全操作评估。

## 5. 证据等级

- **代码事实**：本计划第 1 节的路径和行号，以及当前 `git` 状态、`.gitignore` 和配置内容。
- **代码推断**：P1-P6 对完整 Harness 的实现边界和优先级判断，必须在实施时以 Level 2 为准。
- **源码证据不足**：本轮不通过运行时验证断言 Provider、SQLite、Worker、SSE 或 Recovery 的动态行为已经完成。
- **待运行验证**：P7 的全部测试、类型检查、Lint、Build、Node/Bun 兼容、启动/关闭、恢复和发布证据。
