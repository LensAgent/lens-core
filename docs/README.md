# 文档地图

`docs/` 是 Lens 的设计与知识文档区。这里的文件按职责分层；文件所在目录不改变 canonical 优先级。

## 推荐阅读顺序

1. [根 README](../README.md)：产品门面、当前阶段和运行入口。
2. [CONTEXT](../CONTEXT.md)：术语、领域关系和禁止混用的概念。
3. [VISION](./VISION.md)：产品与设计意图的 canonical source。
4. [架构总览](./architecture.md) 与 [领域模型](./domain-model.md)：边界、对象和事实/投影关系。
5. [Agent Loop](./agent-loop.md)、[Context 控制](./context-control.md)、[Provider/Runtime](./provider-runtime.md)、[权限](./permissions.md)：运行时主线与控制边界。
6. [Control API](./control-api.md)、[事件模型](./event-model.md)：外部控制和长期事实。
7. [Plan](./plan.md)、[Subagent](./subagents.md)：可选工作流和多 Agent 协作。
8. [ADR](./adr/)、[OPEN-DECISIONS](./OPEN-DECISIONS.md)：为什么这样决定、还有什么没有决定。

完整导航、学习材料和 grounding 规则见[藏经阁总索引](./knowledge/README.md)。

## 目录职责

| 目录 | 职责 | 是否是当前设计来源 |
|---|---|---|
| `docs/*.md` | 产品、架构、领域、控制和流程专题 | 是，按 VISION 与专题文档职责阅读 |
| `docs/adr/` | 难逆转、有真实权衡的架构决策及其理由 | 是，解释 accepted 决策 |
| `docs/OPEN-DECISIONS.md` | 暂定、推迟和未决事项，以及重访触发条件 | 只提供 placeholder，不得当作最终契约 |
| `docs/design/` | 阶段性设计，当前包含 Phase 0 兼容方案和持久化验收纵切 | 只在对应阶段范围内有效，不反向约束 VISION |
| `docs/knowledge/` | 新人引导、工程协作和技术栈学习材料 | 教学来源，不覆盖产品规范 |
| `docs/reference/` | 外部方法论、架构对照和原始素材 | 只读参考，不直接成为 Lens 决策 |
| `docs/retro/` | 审计、验证和收尾证据 | 历史证据，不替代当前设计 |
| `docs/grill-with-docs/` | 本项目采用的文档化拷问方法说明 | 方法来源，不是产品契约 |

## 修改应该落在哪里

- 解释一个术语或关系：更新根 [CONTEXT](../CONTEXT.md)。
- 改变产品意图、范围或稳定约束：更新 [VISION](./VISION.md)。
- 解释难逆转且有真实取舍的选择：新增或更新 [ADR](./adr/README.md)。
- 暂时不能决定：立即记录到 [OPEN-DECISIONS](./OPEN-DECISIONS.md)，写清 placeholder、可逆性和重访触发条件。
- 展开当前协议、状态机或权限行为：更新对应专题文档，并声明覆盖的 VISION ID。
- 记录阶段性实现、测试证据或审计：分别放入 `design/` 或 `retro/`，不要把阶段限制升级成全局产品约束。

## Phase 0 边界

`docs/design/phase-0-harness_v5.md` 和 `docs/retro/phase-0-harness_v1.md` 只描述 Phase 0 的探索性兼容产物及其证据。Phase 0 的精简事件、内存 EventStore 和 Run-scoped API 不反向约束全局事件模型、持久化纵切或产品领域模型。
