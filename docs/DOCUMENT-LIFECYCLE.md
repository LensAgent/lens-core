# 文档生命周期

本文定义 `lens-core` 文档的分类、优先级和迁移规则，防止历史分析、设计草案或旧行号被误作当前规范。

## 1. 文档分类

| 分类 | 位置 | 作用 | 是否为当前规范 |
|---|---|---|---|
| 行为规范 | `docs/architecture/harness-level2-architecture.md` | 定义行为、不变量和验收边界 | 是，最高优先级 |
| 实现规范 | `docs/architecture/harness-level3-architecture.md` 及分册 | 定义 TypeScript、HTTP、SQLite、事务、测试和交付合同 | 是，不得与 Level 2 冲突 |
| 总览 | `docs/architecture/harness-level1-architecture.md` | 解释端到端主路径 | 是，不得与 Level 2/3 冲突 |
| 术语索引 | `CONTEXT.md` | 统一当前术语 | 是，但不替代 Architecture |
| 使用入口 | `README.md` | 提供稳定入口和简要操作说明 | 否，不得新增 Architecture 未定义的行为 |
| 日期快照 | `docs/YYYY-MM-DD-XX/` | 保存特定日期、特定工作树的分析或设计结果 | 否 |
| 已替代资料 | `docs/outdated/` | 保存仍有追溯价值、但已被当前 Architecture 替代的资料 | 否 |
| 历史废弃资料 | `waste/` | 保存彻底弃用或失效的资料 | 否 |

`AGENTS.md` 定义维护规则，不是产品行为规范。可执行代码、Schema、migration、配置和测试用于判断实现状态；它们与当前 Architecture 不一致时，必须显式记录冲突并修复其中一方。

## 2. 冲突处理

1. Level 2 优先于 Level 3 和 Level 1。
2. Level 3 优先于 Level 1、`CONTEXT.md` 和 `README.md` 的实现细节。
3. 日期快照、`docs/outdated/` 和 `waste/` 不参与当前规范决策。
4. 当前代码与 Architecture 冲突时，不得用历史快照补全或覆盖合同。必须根据变更权限更新代码或当前 Architecture，并同步测试。
5. 无法由静态代码或规范确认的动态行为必须标记为“待运行验证”。

## 3. 日期快照

日期快照的标题后必须包含：

- 快照日期。
- 适用基线，包括当时的 commit；commit 不可得时，写明工作树日期和可复核的文件或数量口径。
- “非当前规范”声明。
- 当前规范入口和本文链接。

快照中的路径、行号、Route 数、文件数、测试数和状态结论只适用于其记录的基线。后续代码变化不会自动更新快照。需要当前结论时必须重新扫描并生成新的日期目录，不得静默改写旧快照的历史结论。

## 4. 更新与迁移

- 行为或不变量变化时，先更新或同时更新 Level 2。
- Schema、事务、错误、Route、测试或交付合同变化时，同步对应 Level 3 分册。
- 主路径变化时，同步 Level 1；术语变化时同步 `CONTEXT.md`。
- 历史分析保留原路径并增加快照声明。它不因发现过时结论而升级为当前规范。
- 仍有开发追溯价值但已被替代的资料移入 `docs/outdated/`。
- 彻底弃用或失效的资料移入 `waste/`，并同步 `waste/manifest.md`。
- 不直接删除历史文档。链接迁移后必须检查仓库内相对链接。

## 5. 当前快照登记

| 路径 | 快照属性 |
|---|---|
| `docs/2026-08-8/` | 2026-08-06 至 2026-08-08 的代码、HTTP、前端和文档对比快照；不代表当前实现 |
| `docs/2026-08-10/architecture-report.md` | 以报告中记录的最终工作树和证据行号为基线的静态架构报告；不替代 Level 1/2/3 |

修改当前规范或代码后，维护者必须检查本表是否需要新增快照登记或更新适用说明。
