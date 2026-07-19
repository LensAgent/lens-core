# 藏经阁 · 团队知识库总索引

这里是 Lens 团队的版本化知识入口。人查资料，AI 做 grounding；重要知识必须落盘，不能只留在聊天记录里。

## 快速入口

| 需要 | 文档 |
|---|---|
| 了解 Lens | [README](../../README.md) · [Vision](../vision.md) |
| 查术语和关系 | [CONTEXT](../../CONTEXT.md) |
| 查架构和对象 | [架构总览](../architecture.md) · [领域模型](../domain-model.md) |
| 查 Agent 控制 | [Agent loop](../agent-loop.md) · [信息视图与 Compression](../context-control.md) |
| 查权限 | [权限模型](../permissions.md) |
| 查 Plan / subagent | [Plan](../plan.md) · [Subagent](../subagents.md) |
| 查 API 和事件 | [Control API](../control-api.md) · [事件模型](../event-model.md) |
| 开始贡献 | [新人引导](./onboarding.md) · [AI 协作](./engineering-with-ai.md) |
| 查工具链 | [技术栈速成](./stack.md) |
| 查流程 | [工作流](../workflow.md) · [分支](../branching.md) · [代码审查](../code-review.md) |
| 查为什么 | [ADR](../adr/) · [OPEN-DECISIONS](../OPEN-DECISIONS.md) |

## 内部文档分层

### 产品与领域

- `README.md`：项目入口；
- `CONTEXT.md`：纯术语与稳定领域关系，不存实现规则或未决事项；
- `docs/vision.md`：目标、范围、场景和验收。

### 架构与控制

- `docs/architecture.md`：分层边界；
- `docs/domain-model.md`：Project、Task、Thread、Agent、Run 等对象；
- `docs/agent-loop.md`：状态机和执行循环；
- `docs/context-control.md`：History、Window、Effective Context、Compression 和 Call/Result revision；
- `docs/permissions.md`：Access、Risk、approval 和 review；
- `docs/plan.md`、`docs/subagents.md`：工作流与多 Agent；
- `docs/control-api.md`、`docs/event-model.md`：headless 接口和历史事实。

### 团队工程

- `docs/workflow.md`：六阶段流程和人机分工；
- `docs/branching.md`：GitFlow 变体；
- `docs/code-review.md`：AI 预审与真人决策；
- `docs/adr/`：不可变架构决策；
- `docs/OPEN-DECISIONS.md`：推迟事项和重访触发。

## Grounding 规则

AI 在本仓库工作时按以下顺序查阅：

1. `AGENTS.md` 或 `CLAUDE.md`；
2. `CONTEXT.md`；
3. 产品、架构、控制和流程文档；
4. ADR 与 OPEN-DECISIONS；
5. 本索引和参考资料。

文档按职责解释：`CONTEXT.md` 决定术语含义，产品/架构/控制文档决定当前行为，accepted ADR 解释仍有效的难逆转选择，OPEN-DECISIONS 只记录未定事项而不提供规则。出现跨职责矛盾时不得按文件距离或 mtime 猜测；停止固化冲突，报告并通过 Grill/决策流程修订 canonical 文档。

## 知识沉淀

| 内容 | 位置 |
|---|---|
| 术语和关系 | `CONTEXT.md` |
| 难逆转决策 | `docs/adr/` |
| 暂未决定 | `docs/OPEN-DECISIONS.md` |
| 踩坑 | `docs/knowledge/gotchas/` |
| 可复用模式 | `docs/knowledge/patterns/` |
| 阶段复盘 | `docs/knowledge/retro/` |

目录按需创建，不为没有内容的类别制造空文档。

## 参考依赖

`docs/grill-with-docs/` 是工具无关的方法论，`.agents/skills/` 和 `.claude/skills/` 是工具 Skill，`docs/reference/` 是方法论母本。本索引引用它们，但不把它们当作 Lens 当前产品规范。
