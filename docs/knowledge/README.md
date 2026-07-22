# 藏经阁 · 团队知识库（总索引）

> 团队所有显性知识的总入口。人查资料、AI 做 grounding，都从这里开始。

## 一、快速入口（按“我要干什么”找）

| 需要 | 文档 |
|---|---|
| 了解 Lens | [README](../../README.md) · [VISION](../VISION.md) |
| 不知道文档该放哪 | [文档地图](../README.md) |
| 新人第一天，不知道从哪开始 | [新人引导](./onboarding.md) |
| 零基础 / 会 vibe coding，先建心智 | [AI 协作](./engineering-with-ai.md) |
| 查术语和关系 | [CONTEXT](../../CONTEXT.md) |
| 查架构和对象 | [架构总览](../architecture.md) · [领域模型](../domain-model.md) |
| 查 Agent 控制 | [Agent loop](../agent-loop.md) · [Provider/Runtime](../provider-runtime.md) · [信息视图与 Compression](../context-control.md) |
| 查权限 | [权限模型](../permissions.md) |
| 查 Plan / subagent | [Plan](../plan.md) · [Subagent](../subagents.md) |
| 查 API 和事件 | [Control API](../control-api.md) · [事件模型](../event-model.md) |
| 查工具链 | [技术栈速成](./stack.md) |
| 查流程 | [工作流](../workflow.md) · [分支](../branching.md) · [代码审查](../code-review.md) |
| 查为什么 | [ADR](../adr/) · [OPEN-DECISIONS](../OPEN-DECISIONS.md) |
| 想知道 Phase 0 具体要做什么 | [Phase 0 Harness 设计计划](../design/phase-0-harness_v5.md) |
| 想查看 Phase 0 收尾证据 | [Phase 0 retro](../retro/phase-0-harness_v1.md) |
| 卡住了 | [AI 协作](./engineering-with-ai.md)“卡住时”+ 找 buddy |

## 二、核心内部文档清单

| 路径 | 是什么 | 何时读 |
|------|--------|--------|
| `README.md` | 项目门面：是什么 / 为什么 / 技术栈 | 入项目第一眼 |
| `CONTEXT.md` | 术语表（领域语言精确定义） | 遇到不认识的词 |
| `docs/VISION.md` | 产品与设计意图：领域骨架 / 约束 / 范围 / 场景 / 验收 / ADR-OD 映射 | 生成或理解全局设计 |
| `docs/README.md` | 文档职责、阅读顺序、修改落点和 Phase 0 边界 | 进入 `docs/` 或判断文档应放哪里 |
| `docs/design/phase-0-harness_v5.md` | Phase 0 Harness、HTTP/SSE、Demo CLI 的完整设计、协议、DoD 和实施拆分 | 实现、收尾和 review 时 |
| `docs/design/persistence-vertical-slice_v1.md` | 持久化验收纵切的范围、DoD 和明确非目标；不反向约束 VISION | 规划首条持久化纵切时 |
| `docs/retro/phase-0-harness_v1.md` | Phase 0 验证证据、边界和发布 review gate | 合入 dev 后收尾时 |
| `docs/retro/` | 文档审计、内容审计和 PR review dogfood 记录 | 追溯治理审计或 review 方法时 |
| `docs/architecture.md` | 分层边界、事实与投影、运行时和控制边界 | 设计全局模块时 |
| `docs/domain-model.md` | Project、Task、Thread、Agent、Run 等对象 | 讨论领域对象时 |
| `docs/agent-loop.md` | Agent loop 状态机、中断和重试 | 讨论运行行为时 |
| `docs/provider-runtime.md` | Provider 边界、多 provider fallback、流可见性 | 讨论 provider/runtime 时 |
| `docs/context-control.md` | Context、revision、压缩和调用修改 | 讨论上下文时 |
| `docs/permissions.md` | Access、Risk、approval 和 review | 讨论权限时 |
| `docs/plan.md`、`docs/subagents.md` | Plan 工作流与多 Agent | 讨论工作流时 |
| `docs/control-api.md`、`docs/event-model.md` | headless 控制接口和长期事件事实 | 讨论全局 API 时 |
| `docs/reference/README.md` | 外部架构与学习资料索引 | 查阅参考资料时 |
| `docs/workflow.md` | 六阶段流程 + 人机分工 + 团队运行 | 动手前、不确定流程时 |
| `docs/branching.md` | GitFlow 变体 + 验证门 + hotfix | 切分支 / 提交时 |
| `docs/code-review.md` | 两级 review + AI 预审 + 真人签字 | review 时 |
| `docs/adr/` | 架构决策记录 | 想懂“为什么这么做” |
| `docs/OPEN-DECISIONS.md` | 推迟的决策 + 重访触发 | 想知道“还没定什么” |
| `docs/knowledge/` | onboarding、AI 协作和技术栈速成 | 学习和贡献时 |
| `docs/grill-with-docs/` | 结构化追问方法论 | 要把计划 / 决策烤透时 |
| `docs/reference/agent-architecture-comparison.md` | pi 与 Claude Code 的公开架构参考及 Lens 的取舍 | 讨论 Agent loop、Hook、权限、扩展和 subagent 时 |

## 三、外部学习资源（零基础友好）

> 别从头读到尾。卡住时查资料，再让 AI 助手按场景交互式教你。

**TypeScript / JavaScript**

- [TypeScript 官方文档](https://www.typescriptlang.org/docs/)
- [MDN Web Docs](https://developer.mozilla.org/zh-CN/)
- [javascript.info（中文）](https://zh.javascript.info/)

**Git**

- [Pro Git（中文）](https://git-scm.com/book/zh/v2)
- [Learn Git Branching](https://learngitbranching.js.org/?locale=zh_CN)

**软件工程 / 方法论**

- [以信息为核心的 Claude Code AI Native 开发经验](../reference/以信息为核心的Claude%20code%20AI%20native开发经验_v1.md)
- [Conventional Commits（中文）](https://www.conventionalcommits.org/zh-hans/)

## 四、给 AI 的说明（grounding 用）

当 AI 助手在本仓库工作时：

1. 先读项目根 `AGENTS.md` 或 `CLAUDE.md`，再读本索引；
2. 项目相关问题按 **CONTEXT（术语）→ VISION（产品与设计意图）→ architecture / workflow / branching / code-review（模型与规则）→ ADR（决策理由）→ OPEN-DECISIONS（未决）** grounding；
3. 不确定就读对应文档，不凭空补全；
4. 零基础成员问问题时，优先教而不是替写；
5. 遇到 Phase 0 与全局设计差异，先按 Phase 0 设计的明确边界工作，不把精简协议误认为最终产品模型。

文档按职责解释：`CONTEXT.md` 决定术语含义，`VISION.md` 决定产品与设计意图，架构/领域/控制文档展开当前行为，accepted ADR 解释仍有效的难逆转选择，OPEN-DECISIONS 只记录未定事项而不提供最终规则。出现跨职责矛盾时不得按文件距离或 mtime 猜测；停止固化冲突，报告并通过 Grill/决策流程修订 canonical 文档。

## 五、怎么贡献（沉淀纪律）

| 时机 | 写到哪 |
|------|--------|
| 踩坑、半小时才搞懂 | `docs/gotchas/` |
| 反复用的好模式 | `docs/patterns/` |
| 阶段 / 任务做完 | `docs/retro/` |
| 架构决策 | `docs/adr/` |
| 解释清术语 | 根 `CONTEXT.md` |
| 暂时无法决定 | `docs/OPEN-DECISIONS.md` |

目录按需创建，不为没有内容的类别制造空文档。没落盘的知识 = 不存在的知识。

## 六、和 Lens 产品的关系

团队里有“零基础但会 vibe coding”的成员。vibe coding 不带判断正是 Lens 要解决的问题本身；用藏经阁 + 工程纪律把团队拉起来，就是 Lens 理念的 dogfooding。
