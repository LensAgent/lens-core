# Waste 文档迁移清单

本目录保存 Lens 文档重写前的历史版本。历史内容不作为当前 canonical 规范，但保留用于追溯、比较和恢复。

## 迁移规则

- 目录结构镜像迁移前的仓库路径。
- 不直接删除历史文档。
- 每个 canonical 文档的当前定义以仓库根文档、`docs/` 和 `docs/knowledge/` 中的稳定入口为准。
- `docs/grill-with-docs/`、`.agents/skills/`、`.claude/skills/` 和 `docs/reference/` 是方法论或参考依赖，本轮不迁移。

## 本轮迁移

| 原路径 | 历史副本 | 替代 canonical 文档 | 原因 |
|---|---|---|---|
| `README.md` | `waste/README.md` | `README.md` | 产品定位与文档地图整体重写 |
| `CONTEXT.md` | `waste/CONTEXT.md` | `CONTEXT.md` | 术语与关系模型重新确认 |
| `docs/vision.md` | `waste/docs/vision.md` | `docs/vision.md` | 产品边界、场景和验收标准重写 |
| `docs/OPEN-DECISIONS.md` | `waste/docs/OPEN-DECISIONS.md` | `docs/OPEN-DECISIONS.md` | 未决事项按本轮 grill 结果重建 |
| `docs/workflow.md` | `waste/docs/workflow.md` | `docs/workflow.md` | 流程按任务类型裁剪并补充控制闭环 |
| `docs/branching.md` | `waste/docs/branching.md` | `docs/branching.md` | 保留 GitFlow 变体并同步新任务规范 |
| `docs/code-review.md` | `waste/docs/code-review.md` | `docs/code-review.md` | 同步 AI 执行、人最终决策原则 |
| `docs/adr/` | `waste/docs/adr/` | `docs/adr/` | 旧 ADR 归档，新决策重新编号记录 |
| `docs/knowledge/` | `waste/docs/knowledge/` | `docs/knowledge/` | 知识地图与入门内容按新模型重写 |
| `docs/adr/0004-phase0-http-sse-transport.md` | `waste/docs/adr/0004-phase0-http-sse-transport.md` | `docs/adr/0007-local-http-control-api.md` | Phase 0 阶段性 HTTP/SSE 决策并入全局 ADR 0007，避免重复决策 |
| `docs/design/phase-0-harness_v1–v4.md` | `waste/docs/design/phase-0-harness_v1–v4.md` | `docs/design/phase-0-harness_v5.md` | Phase 0 设计历史版本按根 `waste/` 规则归档 |
| `docs/architecture/harness-level1-architecture-revised.md` | `waste/docs/architecture/harness-level1-architecture-revised.md` | `docs/architecture/harness-level1-architecture.md` | Level 1 按当前 Access、Agent、Context、Call 和 Recovery 方案重写 |

## 清理归档（2026-08-03）

| 原路径 | 历史副本 | 替代 canonical 文档 | 原因 |
|---|---|---|---|
| `.agents/skills/`、`.claude/skills/`、`dist/`、`docs/` | `waste/2026.8.3-151306-clearrepo/` | 无 | 仓库结构清理，保留完整历史副本以便追溯 |

## 保留依赖

以下内容不迁移：Grill 方法论、Skill 本体与格式模板、`docs/reference/` 参考母本。它们不是 Lens 当前产品规范，canonical 文档只引用其方法或背景。

## 文档 clean / refactor / rebuild（2026-09-19）

本轮清理把旧架构、Context、Plan、研究和审查体系退出当前文档区。对于仍需保留的混合型入口文件，先保存完整旧版，再在原路径写入仅含项目/工程规则的精简版本。

| 原路径 | 历史副本 | 当前状态 | 原因 |
|---|---|---|---|
| `README.md` | `waste/2026-09-19/README.md` | 原路径保留精简版 | 移除架构、范围、主路径、实现设计与旧文档地图；保留项目入口和运行说明 |
| `AGENTS.md` | `waste/2026-09-19/AGENTS.md` | 原路径保留精简版 | 移除架构设计意图、Context 约束、未来规划和旧 Architecture 依赖；保留工程与维护规则 |
| `CLAUDE.md` | `waste/2026-09-19/CLAUDE.md` | 原路径保留精简版 | 移除旧架构/Context 入口和架构特定约束；保留 Claude Code 最小工作规则 |
| `CONTEXT.md` | `waste/2026-09-19/CONTEXT.md` | 当前区移除 | 统一语境与 Context/架构设计整体等待后续重建 |
| `docs/**` | `waste/2026-09-19/docs/**` | 仅重建 `docs/DOCUMENT-LIFECYCLE.md` | 架构、Plan、研究、审查、快照及配套产物整体归档 |

