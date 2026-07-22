# 构想文档内容审计 · 收尾复盘

> 状态：T1–T7 已逐项决策并处置（4 commit）；T4–T8 约 45 条候选已登记为 OPEN-DECISIONS meta 推迟项，本 retro 附录持久化清单。
> 基线：`u/miao@521798a`（PR #7 docs 修复 commit 后）。

## 1. 目标与范围

审计 lens-core 全部**构想文档**（VISION / architecture / domain-model / event-model / permissions / context-control / control-api / plan / subagents / provider-runtime / agent-loop / phase-0-harness_v5 / CONTEXT.md）的内容完整性，找出「可补充或调整」的点。区别于 doc-index-audit（索引/链接审计），本次是**内容/语义审计**。

触发：PR #7 审查在 docs/invariant 维度发现文档契约问题后，进一步全面审计构想文档是否有其他缺口、矛盾或与代码脱节。

## 2. 审计方法

3 个 subagent 分层并行扫描（并发上限 3，符合 pr-review skill 并发约束）：

| 层 | 覆盖文档 | 聚焦 |
|---|---|---|
| 产品/架构/领域 | VISION / architecture / domain-model / CONTEXT | 概念缺口、文档间矛盾、与代码/ADR/OPEN-DECISIONS 脱节 |
| 控制/权限/事件 | event-model / permissions / context-control / control-api | 权限/事件/控制流缺口、边界场景 |
| 执行/runtime | phase-0-harness_v5 / plan / subagents / provider-runtime / agent-loop | 文档契约 vs src/ 代码、执行模型边界 |

每个 subagent 要求**基于事实验证**（读文档 + 读 src/ 核对），**区分真缺口 vs 已推迟**（OPEN-DECISIONS 已记的不算缺口）。

## 3. 发现总览

约 94 条候选，按主题聚类：

| 主题 | 数 | 性质 | 处置 |
|---|---|---|---|
| T1 CONTEXT 术语补全 | 约 18 | 术语表该有却没有 | ✅ 已修 |
| T2 actor 名全统一 | D2 延伸 | ADR-0006/0009 裸 local-anonymous | ✅ 已修 |
| T3 phase-0 ↔ 代码对齐 | 5 | 文档契约与代码脱节 | ✅ 已修 |
| T7 Phase 0 推迟项补 OPEN-DECISIONS | 3 + meta | 避免文档被误读为矛盾 | ✅ 已修 |
| T4 跨文档矛盾统一 | 约 6 | 命名/术语/事件链不一致 | 📋 登记待办 |
| T5 控制/权限/事件概念缺口 | 9 | rule target / budget scope / list query 等 | 📋 登记待办 |
| T6 边界场景缺口 | 约 13 | 竞态 / suspended 通知 / retry 语义等 | 📋 登记待办 |
| T8 表述/结构改进 | 约 17 | 图例 / 措辞 / 过载词 | 📋 登记待办 |

## 4. 决策记录

| 决策点 | 选择 | 理由 |
|---|---|---|
| 处理策略 | 高优先 T1+T2+T3+T7，T4–T8 进 meta 推迟 | 94 条不可能逐个 grill；高优先是"该有却没有/文档错"，明确该修 |
| C-12 Canonical Event vs Event | escape hatch → 推迟 | two-way door，加进 Flagged ambiguities，待全局事件模型落地定 |
| C-13 Context revision vs Window revision | escape hatch → 推迟 | 同上 |
| C-14 Approval 过载 | 加注 Approval mode 条目 | 不改名（避免多文档影响），加注区分三者 |

## 5. 已改动文件（T1–T7，4 commit）

```
3bace2e docs(context): expand glossary with missing terms and relations
        # T1：补 Capability/Owner-direct/Owner-bootstrap/Budget/Detach-Adopt/
        #     ModelPort/LocalSecurityMode/StorageEncryptionProvider/Safety boundary/
        #     Causation-Correlation ref；改 Wait kind/Event schemaVersion/Task Persistent
        #     Reveal 字段/Task state axes/subagent-run/Risk→Approval 映射/Approval 加注；
        #     Flagged ambiguities +4
d287fcf docs(adr): unify local-anonymous actor term in ADR-0006/0009
        # T2：ADR-0006/0009 local-anonymous → owner/local-anonymous（D2 完成）
a345305 docs(phase-0): align harness design with code reality
        # T3：EventStore 补 createRun/hasRun、RunController 补 task/status、
        #     错误码 7 个枚举、fake model 两层、tool.call shortcut 交叉引用
03bf985 docs(open-decisions): record Phase 0 deferred items and audit meta
        # T7：commandId/expectedVersion、loopback Host/Origin/CSRF、event type
        #     命名映射 3 条 + meta（T4–T8 分批）
```

另：`chore(gitignore)` 单独 commit（忽略 `.claude/settings.local.json` + `.claude/kimi/`，非本次审计改动但一并入库）。

## 6. 待办清单（T4–T8，登记至 OPEN-DECISIONS meta 条）

以下候选已识别但本次未处理，登记备查。触发条件见 OPEN-DECISIONS「构想文档审计 — T4–T8 候选分批处理」条。

### T4 · 跨文档矛盾统一（约 6）
- **B2** `permissions.md` §1「Agent 规则」指结构化 Policy，CONTEXT「Agent rules」指 Markdown 合成链 → 区分命名（如「Agent 作用域 Policy」vs「AGENTS.md ruleset」）
- **B4** `event-model.md` §2 用无前缀 `revision-created`，§4 全 `<prefix>.*` 风格 → 统一前缀（`window.revision-created` 等）
- **B5** Policy revision 后 `auto-approve` 立即执行是否产生独立 `call-approved` 事件 → `event-model.md` §4 `policy.*` 补事件链
- **#16** `plan.md` §2 用户捷径 `draft→approved` 与 LLM 合法迁移图未分开画
- **#17** `provider-runtime.md` §1 fallback「5 次」是否适用 compression/review LLM（§3 未说）
- **#18** `agent-loop.md` 与 `provider-runtime.md` partial response 后 Run 终态互补但分散 → 互相引用

### T5 · 控制/权限/事件概念缺口（9）
- **A1** ✅ 方向与首条纵切范围已解决：Policy `rule target` 使用结构化 selector；首条纵切实现 `operationId`、Capability/tool、规范化 workspace-relative path，暂缓 command 与 network/service；不使用自然语言、任意正则或 Shell 相似度；详细字段、有限 matcher 和同层优先级仍见 `od-policy-target-match`
- **A2** 规则引擎组件身份未定义（是否独立组件、与 Policy aggregate 关系、输出形态）
- **A3** Agent/LLM「提议或收紧」Policy 的命令路径未定义（复用 `policy-create`？tighten-only 谁校验）
- **A4** Budget scope 与传播模型未定义（Project/Task/Agent/Run 哪级、子 Agent 继承、并行分摊）
- **A5** ✅ 已解决：列表型 query（`project-list`/`task-list`/`agent-list`/`run-list`）已纳入首条持久化纵切 DoD，并写入 `V-ACC-001` 与 `control-api.md`；HTTP route 和完整分页 schema 仍后置
- **A6** Result revision 事件归属未明确（`call.*` 还是独立 `result.*`；capability-reported/owner-asserted 是事件字段还是 projection 字段）
- **A7** review LLM 接收原文的审计事件类别未指定（`policy.*`？`reveal.*`？记什么 digest）
- **A8** Skill `visibility` / `activation` / auto-load 三者关系未澄清
- **A9** Reveal session「single object」scope 粒度未定义（单 Event/Result/Window entry？）

### T6 · 边界场景缺口（约 13）
- **D1** Policy revision 与并发 `waiting-resolve` 竞态（谁先提交、Wait 是否需 expectedVersion）
- **D2** ✅ 已解决：`command-get` 已纳入首条持久化纵切 DoD，返回幂等 outcome、actor、hash 和 event refs；秘密 payload 仍遵守脱敏/Reveal 规则
- **D3** SSE cursor 指向已 Delete 事件时的行为（tombstone 是否按原 cursor 位置返回）
- **D4** 禁用 loopback 的选项未提供（只用外部 RSA Client 时如何关 loopback 入口）
- **D5**「静态编辑」对 `interrupting` 状态要求「先中断」是递归描述
- **D6** Plan `paused` 时 Run 是否可显式绑定（绑定是否等同 resume）
- **D7** Policy 未匹配规则的默认策略来源/actor/原因字段未明
- **D8** review LLM 原文接收 vs Reveal session 的边界与审计交叉引用
- **#8** 子 Run 进入 `suspended`（budget）时如何通知父 Agent（非 answer 非 attempt-status，父会卡 waiting_subagent）
- **#9** `run-retry` 新 Run 的 `initialPlanRevisionId` 语义（用原 Run 的还是当前 approved）
- **#10** Resume「检查点」未定义（是 transcript/Window 续接还是额外快照）
- **#11** retry「步骤」颗粒度未定义（Call/segment/Run？）
- **#12** `interrupting→idle` 且 Run=completed 的 race 是否允许

### T8 · 表述/结构改进（约 17）
- **E1** `review LLM` vs `review provider/model` 术语统一（CONTEXT 加词条）
- **E2** `subagent-message` 缺独立段落说明（与 `subagent-tell` 差异）
- **E3** eventId 随机段碰撞预算缺具体数值（如「至少 47 bit 熵」）
- **E4** context-control 优先级链中「loaded skills」与 visibility/activate/skill-load 关系
- **E5** 多 Client 中 authenticated 与 anonymous 如何在 API 层区分
- **#19** `plan-patch-apply` 与 Plan revision 关系（patch 是 revision 子字段还是独立 aggregate）
- **#20** `agent-loop.md` §1 图混淆 Agent activity 与 Call/Wait 状态
- **#21** `plan.md` §1「六个公开状态」中「公开」含义不清
- **#22** `provider-runtime.md` §4「实现阶段」指代模糊（Phase 1+？）
- **#23** `subagents.md` §1「tool policy」非规范术语（应 Access/Risk/Policy）
- **#24** `agent-loop.md` §3 末 auto-review 全失败 → waiting_approval 位置不当
- **#25** `provider-runtime.md` §4 SQLite 锁测试与 Phase 0 现状脱节未标注
- **A-2** `architecture.md` §1 图与 §2 表的层名映射不清
- **A-3/A-4** `architecture.md` §3/§5 未区分目标 vs Phase 0 现状（投影重建/control API 行为）
- **V-1** `VISION.md` §4 单 Owner 与 1–5 人团队的协作形态未说明
- **V-2** `VISION.md` §3 透明多维性质未体现（信息流/请示/审计三维度）
- **D-1–D-11** `domain-model.md`：Skill 领域位置、Policy aggregate 身份+Wait 重算、depth 2/并发 5 默认值、subagent-run 是 typed command、Plan completed 是 iteration 级终态、post-terminal segment 无 suspend 原因、Call 涵盖 Owner-direct、Hide 的 actor/范围、Approval 行与 mode 关系、Run/post-terminal 互斥入表、Thread-Task 状态组合矩阵
- **#6/#7** `subagents.md`：depth 定义（root=0 还是 1）、并发 5 作用域（树维度）
- **#13** `provider-runtime.md` §1 fallback「5 次」的配置通道未指明

## 7. 保留的未决项

- **C-12 / C-13**：已进 CONTEXT `Flagged ambiguities`，待全局事件模型 / 领域模型落地时定（非阻塞）。
- **T4–T8**：登记至 OPEN-DECISIONS meta 条 + 本 retro 附录。触发：实现首个 Policy aggregate / Budget / list query 等相关纵切时按 T5 决策；或下次文档治理 sprint 集中处理 T4/T6/T8。
- **`.gitignore` 的 `.claude` 忽略**：非本次审计改动，单独 chore commit 入库。

## 8. 后续建议（非本次范围）

- **T4–T8 处理节奏**：建议按纵切驱动（实现相关功能时顺带处理对应候选），而非集中文档 sprint —— 避免脱离实现空谈契约。
- **审计可重复**：本次 3 subagent 分层扫描方法可固化为文档审计模板（类似 pr-review skill），下次内容审计复用。
- **CLAUDE.md ↔ AGENTS.md**：本次未改 CLAUDE.md/AGENTS.md（只改 CONTEXT/docs），无同步负担。若后续 T4–T8 涉及 CLAUDE.md grounding 或铁律，需同步 AGENTS.md。

## 9. 收尾条件

- [x] 全部构想文档内容审计完成（3 subagent 分层扫描）；
- [x] 约 94 条候选已聚类为 T1–T8；
- [x] T1–T7 逐项 grill 决策并落盘（4 commit）；
- [x] T4–T8 登记至 OPEN-DECISIONS meta 条 + 本 retro 附录持久化；
- [x] `.gitignore` 单独 chore commit；
- [ ] T4–T8 按触发条件分批处理（由人驱动）；
- [ ] 改动经人 review 后按流程合 dev（同 doc-index-audit 待办）。
