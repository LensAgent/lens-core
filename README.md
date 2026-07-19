# Lens

Lens 是一个以信息透明为入口、以用户可操作性为主旨的独立 Agent harness：AI 负责执行，人全面掌控。

`lens-core` 是 Lens 的 headless 后端核心。它实现 Agent loop、History/Window/Effective Context、Plan、权限、MCP/tool/function、Skill、subagent、Compression、事件和历史；provider 只提供 LLM 调用。前端（webui / tui / gui，含移动端）另立，通过 control API 使用核心能力。

> **Pre-alpha · 设计期。** 当前仓库以产品、架构和工程规范为主，尚无可运行代码。

## 快速入口

| 目的 | 从这里开始 |
|---|---|
| 了解产品 | [构想文档](./docs/vision.md) |
| 查术语和当前模型 | [CONTEXT.md](./CONTEXT.md) |
| 查架构 | [架构总览](./docs/architecture.md) · [领域模型](./docs/domain-model.md) |
| 查控制能力 | [Control API](./docs/control-api.md) · [事件模型](./docs/event-model.md) |
| 查信息视图 / 压缩 | [History、Window、Effective Context 与 Compression](./docs/context-control.md) |
| 查权限 / 风险 | [权限模型](./docs/permissions.md) |
| 查 Plan / subagent | [Plan](./docs/plan.md) · [Subagent](./docs/subagents.md) |
| 参与开发 | [工作流](./docs/workflow.md) · [分支](./docs/branching.md) · [代码审查](./docs/code-review.md) |
| 查学习资料 | [藏经阁总索引](./docs/knowledge/README.md) |
| 查未决项 | [OPEN-DECISIONS](./docs/OPEN-DECISIONS.md) |

## 两大支柱

### 透明（Transparency）

Lens 让用户看到 History、Window、每次 LLM 实际收到的 Effective Context、Compression、LLM 流、Call/Result、权限判断、Plan、subagent、事件和最终影响。原始事实保留，Owner revision 产生新版本，不覆盖历史。

### 驾驭工程（Engineering Mastery）

Lens 把需求、设计、决策、验证、追溯和复盘写进软件层。人决定是否执行、如何授权和何时重试；AI 在有效规则内执行。

透明解决“看得见”，驾驭工程解决“管得住”。

## 产品边界

- 首版是通用 Agent 核心，优先验证 Coding 任务。
- 本地优先、全量开源，许可证为 MIT。
- 面向个人与 1–5 人、经验混合的小团队；首版每个运行实例由单一 Owner 控制，多用户共享实例不在首版范围。
- 后端使用 TypeScript，支持 Windows / Linux / macOS。
- Node 与 Bun 为首等 runtime；默认包管理器为 pnpm，构建方向为 tsup。
- 首版通过本机 HTTP control API 交付，不在本仓库内置 UI。
- 不训练模型；多 provider 只负责 LLM 调用，执行控制权属于 Lens。

## 当前路线

1. 完成领域模型、事件模型、Control API 和权限边界。
2. 用一条“多文件 bugfix＋测试＋subagent review”Coding 纵切验证完整控制闭环。
3. 以专项场景补齐中断、修订、重放、压缩、权限和跨平台边界。

## 许可证

MIT。完整条款见 [LICENSE](./LICENSE)。
