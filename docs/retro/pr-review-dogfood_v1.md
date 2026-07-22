# pr-review skill 首次 dogfood 复盘 · PR #7

> 状态：dogfood 完成；2 个 skill 缺陷已修；双路留档已落。
> 基线：`u/miao@db6c665`（并发 cap commit 后）。

## 1. 目标与范围

`/pr-review` skill 建成后（commit `85d974a`），首次用于真实他人 PR（场景 2 · 审他人 PR），验证：5 维 subagent fan-out 在大 PR 上是否可行、安全升级链判据是否触发、场景驱动输出（gh pr review 评论）是否顺畅、skill 自身缺陷。

审查对象：PR #7「Improve project docs」（作者 XiaoQing235，dev→main 的 Phase 0 发布 PR，87 文件，+8995/-556）。

## 2. 过程

| 步骤 | 动作 | 结果 |
|---|---|---|
| 场景识别 | `gh pr list` + 本地状态 | 唯一 OPEN PR = #7；本地 u/miao 6 commit 无开放 PR；AskUserQuestion 确认场景 2 |
| 取 diff | `gh pr diff 7` → `/tmp/pr7.diff`（10330 行） | OK |
| fan-out | 5 维 subagent | **第一批 5 个并发触发 429 + 分类器不可用，整批雪崩** |
| 并发纠正 | 停多余 agent，改分两批（上限 3） | security/bug/invariant 第一批；test/docs 第二批 |
| subagent 兜底 | security 首次失败重试、test 429 补审、invariant 补审 | 5 维全覆盖 |
| 汇总 | 跨维度去重 + 交叉印证 | 1 🔴 + 9 🟡 + 若干 🟢 |
| 输出 | `gh pr review 7` | 首次 `--body` 裸用失败 → 改 `--comment --body-file` 成功 |

## 3. 暴露的 skill 缺陷

| 缺陷 | 表现 | 处置 |
|---|---|---|
| **并发无上限** | 原写「spawn 5 个并行」，5 个并发撞账户速率限制（429）+ 安全分类器临时不可用，test 直接失败、security 首次失败 | 已修：commit `db6c665`，加「一次最多 3 个，分两批：security/bug/invariant → test/docs」 |
| **`--body` 裸用不可用** | 第四步原写 `gh pr review <N> --body`，实际 gh 不加 `--approve` 时强制要求 `--comment` / `--request-changes` 三选一，裸 `--body` 报错退出 | 已修：同期 `feat(skills)` commit，改 `--comment --body-file` |

## 4. 方法论验证

- **5 维 fan-out 在大 PR 上可行**：每个 agent 聚焦一维 + 事实验证 prompt，产出质量高（行号准确、交叉印证）。
- **跨维度去重有价值**：bug+test+security 三维都点到 SSE 流健壮性；bug+invariant 都点到 append post-terminal —— 合并为单一主题避免重复。
- **docs 维度独立交叉验证**：docs agent 不知道 u/miao 做过 doc-index-audit，独立发现 `docs/design/waste/waste.log` stray 并指出「修复 `c8079a9` 已存在但未合 dev」，印证 u/miao 工作正确。
- **未触发安全升级链**：Phase 0 `src/` 不含可执行认证/加密代码，安全关键内容均在 ADR 文档层 —— 验证升级链判据精度（不误报）。
- **subagent 失败兜底生效**：2 次 agent 失败（分类器、429）均经「重试 / 补审」恢复，未静默丢维度。

## 5. 留档机制

项目当前无 PR 审查报告归档约定（`docs/retro/` 是复盘语义，不宜混用）。本次走双路：

- GitHub PR #7 评论（官方持久、团队可见）；
- `~/notes/pr-007-review_2026-07-20.md`（本地离线 + 方法论沉淀）。

项目级团队共享归档（如 `docs/reviews/`）属治理决策，建议进 OPEN-DECISIONS，不在本次范围。

## 6. 后续建议（非本次范围）

- **skill 长期验证**：「事实验证 prompt」与「subagent 失败兜底」目前是文档约定，需更多 dogfood 覆盖。
- **场景 1 已在 2026-07-22 完成一次自查 dogfood**：对 `codex/vision-canonical-source → dev` 执行五维 fan-out，实际触发安全升级链并发现 skill Shell 示例、sandbox 文档冲突和多个索引/检查器缺口；场景 3 仍待 dogfood。
- **retro 时机**：pr-review skill 每次大改或下次 dogfood 后，增量更新或开 `_v2`。

## 7. 收尾条件

- [x] `/pr-review` skill 首次真实 dogfood（场景 2）完成；
- [x] PR #7 完整审查报告已发（`gh pr review 7 --comment`）；
- [x] 并发缺陷已修（commit `db6c665`）；
- [x] `--comment` 缺陷已识别并修（同期 `feat(skills)` commit）；
- [x] 双路留档（PR 评论 + `~/notes`）；
- [ ] `docs/reviews/` 项目级归档约定（进 OPEN-DECISIONS，由人定）。
