# 开发工作流与规范

## 1. 六阶段流程

Lens 团队保留六阶段，但按任务类型裁剪：

1. **Grounding**：读 CONTEXT、产品边界、相关架构和未决项，确认术语。
2. **Intent**：明确用户目标、成功标准、范围、受众和约束。
3. **Design / Grill**：需要时启动 Grill，形成设计、ADR 或 OPEN-DECISIONS。
4. **Implementation**：小粒度实现；AI 可以执行，人必须理解和审查。
5. **Verification**：测试、静态检查、事件/文档一致性和安全审查。
6. **Release / Retro**：合并、发布门、复盘并沉淀知识。

文档修订可裁剪实现阶段，但不能跳过 grounding、决策记录和验证。

## 2. 人与 AI 的分工

| 工作 | AI | 人 |
|---|---|---|
| 解释、搜索、提出选项 | 执行 | 选择方向 |
| 代码和测试草稿 | 执行 | 理解、修改、批准 |
| Plan 和调用 | 提议、执行 | 批准、修改、拒绝 |
| 权限与安全 | 分析、预审 | 最终配置和签字 |
| 需求、架构、产品边界 | 提供分析 | 做决定 |

## 3. Plan 与直接执行

Plan 是可选工作流。active Plan 强制绑定 approved revision；没有 active Plan 时可以按权限策略执行，但必须留下最小追溯。Owner 修改 Plan、Window、Compression 或历史 Call/Result 不会自动重放；修改当前 pending Call 则按 owner-direct 规则继续首次执行。

## 4. 文档落盘

- 术语和稳定关系 → `CONTEXT.md`；
- 难逆转且有真实权衡的决定 → `docs/adr/`；
- 暂时无法决定的事项 → `docs/OPEN-DECISIONS.md`；
- 架构和接口 → `docs/architecture.md`、`docs/control-api.md` 等设计文档；
- 踩坑、模式、复盘 → `docs/knowledge/` 下对应目录。

## 5. 信息视图管理

AI 工作前使用精确 Effective Context；Owner 只编辑 Window 或上游来源并产生 revision。Compression、Call/Result 和确认必须保留原始事件。不得把临时聊天决定当作已落盘决策。

## 6. 任务 Definition of Done

- 目标和范围可复述；
- 相关文档、ADR 或 OPEN-DECISIONS 已更新；
- 代码和测试由作者理解；
- 安全相关内容经过人审；
- 事件、日志或文档不会丢失原始事实；
- 通过对应层级 review，并使用 Conventional Commit。

## 7. 团队运行

团队 5 人、经验混合。任务按约 1 天以内粒度拆分；经验不足者配 buddy；AI 预审不能替代真人决策。遇到不懂的代码先让 AI 教，再问 buddy，不以“能跑”为合入标准。
