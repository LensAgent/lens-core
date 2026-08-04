# AGENTS.md（Lens 项目）

> 给 Codex 等 AGENTS.md 兼容工具的项目级上下文。完整知识地图见 [藏经阁总索引](./docs/knowledge/README.md)。本文件与 [CLAUDE.md](./CLAUDE.md) 的项目内容必须同步。

## 项目身份

`lens-core` 是 Lens 的 TypeScript headless 后端核心，支持 Windows / Linux / macOS。

Lens 的定位是：独立 Agent harness，以信息透明为入口、以用户可操作性为主旨；AI 负责执行，人全面掌控。两大支柱是 Transparency 与 Engineering Mastery。

前端另立。首版通过本机 HTTP control API 提供能力，不在本仓库内置 UI。

## 当前状态

Pre-alpha、全局设计期。Phase 0 Harness、HTTP/SSE adapter 和 Demo CLI 已合入 `dev` 并通过功能验证；发布闭环仍等待输入校验与工具 dispatch 的双人专项 review。完整事件模型、权限、持久化和多 Agent 能力仍在设计。Node / Bun 为产品方向上的首等 runtime，pnpm 为默认包管理器，产品级构建和测试基线仍待确定。

## Grounding 顺序

1. 术语与领域关系 → [CONTEXT.md](./CONTEXT.md)
2. 产品与设计意图 → [VISION](./docs/VISION.md)
3. 架构与数据模型 → [architecture](./docs/architecture.md)、[domain-model](./docs/domain-model.md)、[event-model](./docs/event-model.md)、[provider-runtime](./docs/provider-runtime.md)
4. 控制语义 → [context-control](./docs/context-control.md)、[permissions](./docs/permissions.md)、[plan](./docs/plan.md)、[subagents](./docs/subagents.md)
5. 流程规则 → [workflow](./docs/workflow.md)、[branching](./docs/branching.md)、[code-review](./docs/code-review.md)
6. 决策与未决项 → [adr](./docs/adr/)、[OPEN-DECISIONS](./docs/OPEN-DECISIONS.md)
7. 学习资料 → [藏经阁](./docs/knowledge/README.md)

## AI 铁律

- AI 执行，人决策；不替人做产品、架构、安全或合并决定。
- 先读项目文档再行动；事实不确定时查文件，不凭空补全。
- 不替零基础成员盲写不可理解的代码，优先解释、示范和验证。
- 认证、授权、加密、输入校验和密钥处理必须由人逐行审查。
- 原始信息不丢失；修改产生 revision/event，产品与设计意图进入 VISION，推迟事项进入 OPEN-DECISIONS，决策理由进入 ADR，术语进入 CONTEXT。
- VISION 是产品与设计意图的 canonical source；设计文档必须声明覆盖的 VISION ID，偏离必须通过 VISION revision、ADR 或 OPEN-DECISIONS 记录。
- 小粒度 Conventional Commit；一个逻辑变更一个 commit。

## Grill 方法

用户定义的 Skill/MCP 永远优先于项目级来源。用户要求审查、压测或 grill 计划/设计/决策时：如果环境中已有用户级 `grill-with-docs`，只加载用户级版本，不加载项目 `.agents/skills/grill-with-docs/`，但提示用户仓库内存在项目 fallback；只有用户级版本不存在时，才使用项目 Skill 与 [Grill 方法](./docs/grill-with-docs/METHOD.md)。按所加载版本逐支追问；用户无法决定时走降风险协议，并即时沉淀 CONTEXT、ADR 或 OPEN-DECISIONS。

场景分工：项目启动初始化与重大功能设计（VISION → HLD → LLD 的批量决策）使用用户级 `design-questionnaire`（多波次问卷，作答后按类型落盘，已用问卷归档 `docs/questionnaires/archive/`）；已有计划/决策/架构/ADR/设计草稿的批量压测使用用户级 `grill-questionnaire`（8 压测维度问卷，只产出发现不替改工件，`design-questionnaire` 收尾后接上 write→review 闭环）；`grill` / `grill-with-docs` 保留给实现期单点二义性深钻；问卷处理中发现的单点深水区，转 grill-with-docs 补刀后再回问卷流程。

## 文件规则

- 稳定入口保留原名；并存版本使用 `_v1`、`_v2` 递增，禁用 `final`、`new`、`copy`。
- 废弃内容迁入 `waste/`，并在 [manifest](./waste/manifest.md) 记录原因，不直接删除。
- Markdown 数值范围使用 en-dash（`–`），不用半角 `~`。
