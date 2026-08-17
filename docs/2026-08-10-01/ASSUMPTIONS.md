# 架构修复假设、决策与证据边界

## 已确认范围

- `A-001`：本次结论描述 2026-08-11 的最终工作树快照，不只描述 Git HEAD。
- `A-002`：`AGENTS.md`、`CONTEXT.md` 和 Architecture 约束修复方式与规范优先级。静态报告不把这些文件作为实现事实证据。
- `A-003`：静态报告只使用生产代码、测试代码、工程清单、运行配置、migration 和 CI 配置作为证据。
- `A-004`：静态报告不使用 README、既有 `docs/`、`waste/`、历史资料、源码注释、docstring、文件名或目录名意图补全实现事实。
- `A-005`：测试代码只证明测试表达的预期。本轮测试结果只证明当前测试在当前环境通过。
- `A-006`：本轮没有安装或更新依赖。工程门禁使用工作区已有依赖。
- `A-007`：`node_modules/`、`dist/`、`build/`、`coverage/`、`.git/` 和缓存目录不进入静态证据扫描。
- `A-008`：报告使用仓库相对路径和 1 基行号。源码变化后必须重新审计引用。

## 用户决策

- `D-001`：完整实现现行 v1 规范。不得通过删除非插件规范来掩盖实现缺口。
- `D-002`：删除当前 Plugin Runtime、Plugin SDK、插件配置、插件 Route、插件 migration 和 `Context Build Hook`。插件属于 v2+ 候选能力。
- `D-003`：`docs/` 保留仍有开发价值的过程文档。只有彻底弃用或完全失效的文档才移入 `waste/`。
- `D-004`：`docs/2026-8-8/` 保留原路径，并声明快照日期、适用基线和非当前规范状态。
- `D-005`：不得回退修复开始前的工作树修改。重叠文件必须基于当前内容继续修复。
- `D-006`：代码、配置、测试、Level 1/2/3、`CONTEXT.md` 和静态报告必须一致。没有剩余问题时结束 Goal。

## 已确认静态事实

- `E-001`：生产树有 44 个 TypeScript 文件。测试树有 29 个 TypeScript 文件。
- `E-002`：代码和 02A 分册各声明 56 条 Route。其中 54 条属于 `/api/v1`，2 条属于 Health。
- `E-003`：代码和 07 分册各声明 82 个错误码。235 个可静态解析的直接 `lensError()` 调用没有 HTTP status 冲突。
- `E-004`：migration 和 03 分册各声明 26 张表和 17 个索引。43 个 DDL 对象集合相同。
- `E-005`：生产 `LogFields` 和 07 分册各声明 72 个字段。字段集合相同。
- `E-006`：44 个生产 TypeScript 文件形成 153 条唯一相对依赖边。没有未解析边或文件级循环。
- `E-007`：当前 Architecture、根文档、`CONTEXT.md`、`AGENTS.md` 和生命周期文档共 16 个 Markdown 文件。相对链接没有断链。
- `E-008`：静态报告有 16 个要求章节和 12 张 Mermaid 图。报告追踪 5 条核心流程。
- `E-009`：报告有 326 次代码证据引用和 262 个唯一引用。引用文件、行号、非空和非注释检查通过。
- `E-010`：报告覆盖 44/44 个生产 TypeScript 文件和 29/29 个测试文件。每个文件均以完整路径出现。
- `E-011`：`LensStore` 当前为 6351 行。`AgentRuntime` 当前为 2056 行。该集中度是可维护性风险，不证明运行故障。
- `E-012`：最终 `pnpm test` 通过 29 个文件和 155 项测试。`pnpm run typecheck`、`pnpm run lint`、`pnpm run build` 和 `git diff --check` 通过。
- `E-013`：最终工作树仍位于 `u/xiaoqing`。HEAD 仍为 `bea00a57cd0dd31d0fef6ba3327d9ad5bf6cde50`。没有提交、推送或分支切换。

## 待运行验证

- `V-001`：本机没有 Bun。Bun 1.2.21 的 Windows/Linux 共享测试和入口行为待运行验证。
- `V-002`：真实 OpenAI、Anthropic 和 OpenAI-compatible Provider 请求待运行验证。
- `V-003`：TLS 证书加载、HTTPS 握手、LAN 监听和反向代理行为待运行验证。
- `V-004`：Windows 11 x64 和 Linux x64 发布环境待运行验证。
- `V-005`：SQLite WAL 的崩溃、磁盘满、锁竞争和大数据量行为待运行验证。
- `V-006`：Worker 在任意复杂 Windows/Linux 进程树中的终止完整性待运行验证。
- `V-007`：SSE 慢客户端、代理缓冲和长连接网络故障待运行验证。
- `V-008`：shutdown 遇到真实 Provider、外部 Adapter 和未退出 Worker 的行为待运行验证。
- `V-009`：模型 context window、usage 可靠性、Provider cache hit/write 和成本待运行验证。
- `V-010`：部署、升级、回滚、服务自启动和签名缺少机器可读声明。该区域属于“源码证据不足”。

## 已排除推断

- 不根据 Fastify、SQLite、AI SDK 或 Vitest 的常见惯例推断当前项目一定执行某项动态行为。
- 不把 CI 声明当作远程 CI 已通过的证据。
- 不把测试通过当作真实 Provider、TLS、LAN、Bun 或发布环境已经验证的证据。
- 不把 RuntimeEvent、日志、Agent IR、Projection Decision、Processed Context、Cache Plan 或 Provider cache usage 当作 Canonical State。
- 不把 v2+ Plugin 候选能力写成当前运行时合同。

## 变更保护

- 当前分支必须保持 `u/xiaoqing`。
- 当前 HEAD 必须保持 `bea00a57cd0dd31d0fef6ba3327d9ad5bf6cde50`，除非用户明确要求提交或切换分支。
- 不得回退无法确认归属的工作树修改。
- 不得安装或更新依赖。
- 不得提交、推送或创建 PR，除非用户明确授权。
