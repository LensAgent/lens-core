# 文档索引审计 · 收尾复盘

> 状态：4 项索引落差已逐项决策并处置；3 项已改文件，1 项接受现状。
> 基线：`u/miao@a1db4c6`（Phase 0 ff merge 后的 dev 最新）。

## 1. 目标与范围

审计 5 个 README（根、`docs/adr`、`docs/grill-with-docs`、`docs/knowledge`、`docs/reference`）与 `CLAUDE.md` / `AGENTS.md` 导航是否反映 Phase 0 整合 + 文档重构后的最新状态，并检测重要文档的索引完整性。

触发：`u/miao` 从 `0f72064` ff merge 到 `a1db4c6`（24 commits）后，需要确认文档入口与代码现状一致。

## 2. 审计方法

| 检查 | 覆盖 | 结果 |
|---|---|---|
| 全仓库相对链接断链 | 52 个 `.md`、158 个链接 | **0 真断链**（6 个"断链"是 grill skill 模板里的 ordering/billing/fulfillment 示例，非真实引用） |
| ADR 索引连续性 | `docs/adr/` 0004–0016 + `waste/docs/adr/` 0001–0004 | 一致 |
| `CLAUDE.md` ↔ `AGENTS.md` 同步 | 正文 diff | 3 处预期差异（标题、副标题含工具名与互引、skill 路径，均为工具身份相关） |
| 根 README 技术栈 vs `package.json` | 声明 vs 实现 | 一致（`tsup` 是产品方向声明，Phase 0 用 `tsc`） |
| 孤儿文档检测 | `docs/` 下未被任何索引引用的 `.md` | 1 个真孤儿（`provider-runtime.md`） |

结论：README 整体最新；4 处索引落差均为 Phase 0 整合 / 文档重构后的清理遗漏，不影响现有导航可用性。

## 3. 发现与处置

| 级别 | 问题 | 决策 | 处置 |
|---|---|---|---|
| 🔴 P1 | `docs/provider-runtime.md` 是孤儿领域文档（Provider/Runtime 边界、fallback、流可见性），无任何索引入口 | 三处全加 | knowledge README 快速入口+全量清单、根 README 快速入口+项目文档表、`CLAUDE.md`/`AGENTS.md` grounding 第 3 步均已加入 |
| 🟡 P2 | `docs/design/waste/waste.log` 是重构遗留，记录的 v1–v4 应迁至根 `waste/`，本身违反"waste 统一在根"规则；含 manifest 未记录的逐版本演进细节 | 并入 manifest 并保留根目录历史副本 | 逐版本演进已并入 `waste/manifest.md` 新增"phase-0-harness 设计版本演进"子节，原日志已迁至 `waste/docs/design/waste/waste.log`，`docs/design/waste/` 目录删除 |
| 🟢 P3 | `docs/adr/README.md` 只说 0001–0003 迁入 waste，未提 `waste/docs/adr/0004-phase0-http-sse-transport`（已并入 0007） | 补一句说明 | ADR README 末句已扩展，点明 waste/0004 的去向、历史副本位置和并入对象 |
| 🟢 P4 | `knowledge/README.md` 第三节只引 `_v1`，未提 reference 无后缀版念头草稿 | 接受现状 | 不动文件；`reference/README.md` 第 9 行已自解释，总索引引权威版 `_v1` 是对的 |

## 4. 已改动文件

```
M  README.md                       # 快速入口 + 项目文档表加 provider-runtime
M  CLAUDE.md                       # grounding 第 3 步加 provider-runtime
M  AGENTS.md                       # grounding 第 3 步加 provider-runtime（与 CLAUDE.md 同步）
M  docs/knowledge/README.md        # 第一节快速入口 + 第二节全量清单加 provider-runtime
M  docs/adr/README.md              # 末句补 waste/0004-phase0-http-sse-transport 去向
M  waste/manifest.md               # 并入 phase-0-harness v1–v4 逐版本演进子节
A  waste/docs/design/waste/waste.log # 保留迁移后的原始历史日志
D  docs/design/waste/waste.log     # 迁入根 waste，清除原路径残留
```

`CLAUDE.md` 与 `AGENTS.md` 的 grounding 改动严格同步，两者仅保留预期工具路径差异。

## 5. 保留的未决项

- **P4（reference 无后缀版）**：按"接受现状"处置。若未来 `reference/` 目录文件增多或命名引发混淆，可重审是否在总索引补说明。当前不阻塞。
- **根 README "构建方向为 tsup"**：属产品方向声明，与 Phase 0 的 `tsc` 实现不冲突。等产品级构建基线确定后再校准，本次不动。
- **skill 模板示例链接**：`.claude/skills/` 与 `.agents/skills/` 下 `CONTEXT-FORMAT.md` 的 ordering/billing/fulfillment 是方法论演示用例，不计为真实断链。若想让示例也可解析，需在 skill 模板层调整，不属于本项目文档治理范围。

## 6. 后续建议（非本次范围）

- **提交粒度**：本次改动建议拆为 2 个 Conventional Commit——`docs(index): wire provider-runtime into navigational indexes`（P1 + P3 的索引类改动）与`chore(waste): merge design waste.log into manifest and remove stray dir`（P2 的清理），符合项目"一个逻辑变更一个 commit"铁律。是否提交、如何拆分，由人决定。
- **回滚**：P2 迁移的历史日志保留在 `waste/docs/design/waste/waste.log`；若需恢复旧路径，应先由人确认是否违反根 `waste/` 统一规则。

## 7. 收尾条件

- [x] 5 个 README + `CLAUDE.md`/`AGENTS.md` 导航完整性已扫描；
- [x] 4 项索引落差已逐项 grill 决策；
- [x] P1/P2/P3 处置已落盘，P4 接受现状已记录；
- [x] `CLAUDE.md` ↔ `AGENTS.md` 改动同步；
- [ ] 改动经人 review 后按建议粒度提交（由人执行）。
