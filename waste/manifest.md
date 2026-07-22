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
| `docs/vision.md` | `waste/docs/vision.md` | `docs/VISION.md` | 产品边界、场景和验收标准重写；canonical 文件名统一为大写 |
| `docs/OPEN-DECISIONS.md` | `waste/docs/OPEN-DECISIONS.md` | `docs/OPEN-DECISIONS.md` | 未决事项按本轮 grill 结果重建 |
| `docs/workflow.md` | `waste/docs/workflow.md` | `docs/workflow.md` | 流程按任务类型裁剪并补充控制闭环 |
| `docs/branching.md` | `waste/docs/branching.md` | `docs/branching.md` | 保留 GitFlow 变体并同步新任务规范 |
| `docs/code-review.md` | `waste/docs/code-review.md` | `docs/code-review.md` | 同步 AI 执行、人最终决策原则 |
| `docs/adr/` | `waste/docs/adr/` | `docs/adr/` | 旧 ADR 归档，新决策重新编号记录 |
| `docs/knowledge/` | `waste/docs/knowledge/` | `docs/knowledge/` | 知识地图与入门内容按新模型重写 |
| `docs/adr/0004-phase0-http-sse-transport.md` | `waste/docs/adr/0004-phase0-http-sse-transport.md` | `docs/adr/0007-local-http-control-api.md` | Phase 0 阶段性 HTTP/SSE 决策并入全局 ADR 0007，避免重复决策 |
| `docs/design/phase-0-harness_v1–v4.md` | `waste/docs/design/phase-0-harness_v1–v4.md` | `docs/design/phase-0-harness_v5.md` | Phase 0 设计历史版本按根 `waste/` 规则归档 |

### phase-0-harness 设计版本演进

逐版本演进原因（历史追溯用；canonical 为 `docs/design/phase-0-harness_v5.md`）：

- `phase-0-harness_v1.md`：2026-07-19，Phase 0 HTTP 适配层从 Node 原生 `http` 修订为 Express 5；现行计划为 `_v2`。
- `phase-0-harness_v2.md`：2026-07-19，补充 Conversation 与 Run 的领域边界、Run-scoped history 和 Phase 0 的无会话 API 约束；现行计划为 `_v3`。
- `phase-0-harness_v3.md`：2026-07-19，加入仅用于观察 Phase 0 闭环的 Demo CLI 计划；现行计划为 `_v4`。
- `phase-0-harness_v4.md`：2026-07-19，补充 pnpm demo 的可复制命令和 NDJSON 管道调用方式；现行计划为 `_v5`。

（以上内容原存于 `docs/design/waste/waste.log`，2026-07-20 文档审计后并入本清单；原始日志已迁入 `waste/docs/design/waste/waste.log` 保留。）

## 保留依赖

以下内容不迁移：Grill 方法论、Skill 本体与格式模板、`docs/reference/` 参考母本。它们不是 Lens 当前产品规范，canonical 文档只引用其方法或背景。
