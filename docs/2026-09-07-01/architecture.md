# 实际架构与所有权

基线 `3b974c47f84ca154e748b9ee02b62ee2384ddbbe`。**Observed** 指代码直接证明或受控实验结果；**Inferred** 指从调用链推导的影响；**Hypothesis** 指尚需实验；**Recommendation** 是建议。所有路径以仓库根目录为基准。

[可交互架构图](architecture.html) · [核心回路](runtime-flow.md) · [源文件与符号索引](research-notes/source-inventory.json)

## 系统模型

Lens 是单用户、多 Project/Workspace/Task/Session/Agent 的持久化 Agent Runtime。它不是 API wrapper；但也不是已验收的 production agent platform。Core 处理模型、Context、Policy 和 Call 事实；独立 Executor 通过 gRPC 处理文件、进程、搜索、Git 和文件历史。LSP 进程仍由 Core 启动，MCP HTTP 也由 Core 直接访问，因此“所有外部执行都在 Executor”不成立。

| 层 | 实际组成 | 所有权与依赖 |
|---|---|---|
| 入口 | `src/entry/node.ts` → `entry/run.ts` → `launch.ts` → `core/host.ts::launchCore` | 读取配置、初始化数据库、Recovery、连 Executor、注册能力、监听 HTTP |
| 协议 | `contracts/{domain,model,capability,adapter,ports}.ts` | 无 I/O；ModelMessage 只有文本和 toolCalls，没有通用多模态/reasoning part |
| 组合 | `core/host.ts`、`runtime/projects.ts::ProjectRuntimes` | 一个实例共享 Scheduler、Store、模型 Gateway、LSP；每 Project 有 Registry、AgentRuntime、CallRuntime、ContextEngine |
| 持久化 | `store/store.ts`、`schema.ts`、`database.ts` | 单连接 better-sqlite3，WAL/NORMAL；事务提交后发布事件；当前使用直接 Schema，不执行历史 migration |
| Agent | `runtime/agent.ts` | Promise/AbortController 活动表；64 Step 上限；模型与工具交替执行 |
| Context | `runtime/context.ts`、`tokenizer.ts` | 全部可见源项读取 → 最近 Compaction 工作范围 → Override/Skill/Profile → 估算 → 四级本地变换 |
| Model | `runtime/model.ts`、`profile.ts`、`cache.ts` | AI SDK 7.0.52，三种 Provider Adapter；重试策略在 AgentRuntime，SDK `maxRetries: 0` |
| Tool | `capabilities.ts`、`policy.ts`、`calls.ts`、`scheduler.ts` | AJV 输入验证，Effect/Policy，Claim admission 与 startCall 同步连续执行，执行后 Result/Artifact 处理 |
| 扩展 | `kernel-capabilities.ts`、`skills.ts`、`adapters/{mcp,lsp,executor,revert}.ts` | 内建工具与文件型 Skill、HTTP MCP、LSP；不是通用插件生命周期 |
| 派生面 | `events.ts`、`diagnostics.ts`、`observability.ts` | SSE、IR 摘要、Executive 诊断；这些不构成独立业务决策系统 |

## 值得保留的边界

**Observed**：`Store.#write` 先事务、后 EventBus；`CallRuntime.#execute` 在 Scheduler admission 后执行 Adapter；Result 以 Call 为唯一来源；`Store.createAttempt` 固化 schema 清单与 request digest；`AgentRuntime.#sample` 在首内容后禁止普通 Provider retry。这些约束减少了“文本被当工具”、重复派发以及 UI 派生状态反向驱动业务的风险。

**Inferred**：相较在应用回调中随意调用工具的 SDK 集成，这是一套较好的可检查执行底座。优势来自状态与副作用的显式表达，不来自类数量或 Architecture 文档中的术语。

## 抽象的实际形态

**Observed**：尽管存在 `ModelGateway` 接口，AgentRuntime 构造器直接依赖 `AiModelGateway`、具体 Store 和 ConfigRuntime。Store 的公共返回大量使用 `Document = Record<string, Json>`，导致调用端反复检查字段类型。`AgentRuntime` 为 855 行，`Store` 为 1,989 行，`http/server.ts` 为 963 行。复杂性主要集中在这三个协调点，并非普遍的过度分层。

**Recommendation**：先收紧实际交换的 Agent/Run/Call/PreparedContext 类型，再按事务责任抽取 Store 内部模块；不需要先建设新 Port registry 或完整依赖注入框架。

## 生命周期限制

`launchCore` 启动检查把 Executor/MCP 失败放进 `blockers`；后续没有定期移除成功恢复的 blocker。`/api/v1/*` 因此可能一直 health-only，直至重启。启动发现 MCP 逐服务串行，单服务多页 tools/list 也串行。正常 close 有资源清理，但没有统一的 Model/Call shutdown grace deadline，也没有对启动中途失败的统一 rollback。

独立 Executor 的比较基线为本地 `a37074916112aba2848ee6e57ec4d8f9f8285a54`，只读取其进程执行边界，不对该仓库做全面审计。`src/execution/process.ts::runProcess` 使用 shell:false、环境白名单、超时和进程树终止；这些不等于 OS Sandbox。

## 图的验证

Archify showcase：9/9、0 error、0 warning；9 个源码引用已按 Git revision 验证。四种桌面 viewport 的浅/深色自动检查通过，已查看 2048×1320 浅色截图。首次 Chrome 自动定位失败后，使用已安装 Chromium-based Edge 完成检查；没有修改交付 HTML 来绕过验证。截图自动 receipt 的 `visualReview: pending` 是工具原始状态，人工查看记录在此，不改写该 receipt。

- specification SHA-256：`f614af76a48760c1c7e6970a56fa44dfed8096af8dd00266148c05cb8ef95d15`
- HTML SHA-256：`6f79bccdc9b422e5496ecbb5d85e202fba7ca93dffc6921494ff21a814b77332`
- [viewport receipt](architecture.visual-check.json)
