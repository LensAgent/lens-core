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
