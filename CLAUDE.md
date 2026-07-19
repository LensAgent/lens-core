# CLAUDE.md（Lens 项目）

> 给 Claude Code 等 AI 助手的项目级上下文。内容与 [AGENTS.md](./AGENTS.md) 对齐，修改一处必须同步另一处。

## 项目身份

`lens-core` 是 Lens 的 TypeScript headless 后端核心，支持 Windows / Linux / macOS。

Lens 是独立 Agent harness，以信息透明为入口、以用户可操作性为主旨；AI 负责执行，人全面掌控。两大支柱是 Transparency 与 Engineering Mastery。前端另立，首版通过本机 HTTP control API 使用核心。

## 当前状态

Pre-alpha、全局设计期。Phase 0 Harness、HTTP/SSE adapter 和 Demo CLI 已合入 `dev` 并通过功能验证；发布闭环仍等待输入校验与工具 dispatch 的双人专项 review。完整事件模型、权限、持久化和多 Agent 能力仍在设计。Node / Bun 为产品方向上的首等 runtime，pnpm 为默认包管理器，产品级构建和测试基线仍待确定。

## Grounding 顺序

1. [CONTEXT.md](./CONTEXT.md)
2. [vision](./docs/vision.md)
3. [architecture](./docs/architecture.md)、[domain-model](./docs/domain-model.md)、[event-model](./docs/event-model.md)
4. [context-control](./docs/context-control.md)、[permissions](./docs/permissions.md)、[plan](./docs/plan.md)、[subagents](./docs/subagents.md)
5. [workflow](./docs/workflow.md)、[branching](./docs/branching.md)、[code-review](./docs/code-review.md)
6. [adr](./docs/adr/)、[OPEN-DECISIONS](./docs/OPEN-DECISIONS.md)
7. [藏经阁](./docs/knowledge/README.md)

## 必须遵守

- AI 执行，人决策；不替人做产品、架构、安全或合并决定。
- 先读项目文档再行动；不确定时查文件，不凭空回答。
- 不替成员提交自己无法解释的代码。
- 认证、授权、加密、输入校验和密钥处理必须由人逐行审查。
- 信息不丢失：原始事件不覆盖，修改产生 revision，决策落 ADR，推迟事项落 OPEN-DECISIONS，术语落 CONTEXT。
- 使用小粒度 Conventional Commit。

用户要求 grill、审查或压测计划/设计/决策时，先读 [Grill 方法](./docs/grill-with-docs/METHOD.md)，按方法逐支追问，并提供“我定不了”逃生舱。卡住时走降风险协议。

## 文件规则

- 稳定入口保留原名；并存版本使用 `_v1`、`_v2` 递增，禁用 `final`、`new`、`copy`。
- 废弃内容进入 `waste/`，并记录迁移原因。
- Markdown 数值范围使用 en-dash（`–`），不用半角 `~`。
