# Plan 工作流

## VISION coverage

- Source: [VISION](./VISION.md) §5.4、§7.1、§8.3。
- Covers: `V-CTRL-003`、`V-DOM-006`、`V-DOM-007`、`V-TRANS-001`–`V-TRANS-003`、`V-ACC-001`、`V-ACC-002`、`V-DERIVE-001`–`V-DERIVE-005`。
- Assumptions/open: `V-SCOPE-004` 保持 Plan 非强制入口；新的 approval、budget 和 iteration 细节必须保留可逆 revision 边界。
- Deviations: 无已知产品语义偏离；本文件只定义 Plan aggregate，不把所有执行强行改造成 Plan 执行。
- Validation: revision、approval、binding、pause、patch、失败和恢复路径必须检查原始事实保留及后续 Run 的 binding timeline。

## 1. 定位

Plan 是可选工作流，不是所有执行的必经门。没有 Plan 时，Agent 可以按权限策略执行，但 Lens 必须记录用户请求、Effective Context snapshot、审批结果、调用链、文件/外部影响和最终结果。

每个 Agent 最多拥有一个 Plan aggregate。新方案、执行阶段和已完成后的后续规划都通过该 Plan 的 revision/iteration 表达，不创建多个并存 Plan。

## 2. 创建与批准

Plan 可以由用户或 LLM 创建：

- 用户提交的 Plan 在提交动作中视为批准；
- LLM 创建的 Plan 必须由用户批准；
- Plan 的 LLM 提议 revision 未批准时，不得把该 revision 用于执行；
- 六个公开状态为 `draft`、`pending_approval`、`approved`、`active`、`paused`、`completed`。

Plan aggregate lifecycle 与 revision approval 分开投影。初始 Plan 仍沿六态主路径演进；Plan 已 active/paused 后，LLM 新 proposal 只把该 revision 的 approvalStatus 置为 pending_approval，Plan lifecycle 保持原状态。旧 approved revision 在新 revision 获批前继续有效。

合法迁移是 `draft → pending_approval → approved → active`、`active ↔ paused`，以及 `active | paused → completed`。用户提交 draft/revision 可直接进入 approved；LLM 提议进入 pending_approval。approved revision 首次被 Run 绑定时进入 active。paused iteration 暂不约束新 Run；resume 前必须存在 approved revision。completed 后，新规划通过 `plan-revise(startNewIteration=true)` 在同一 Plan aggregate 中显式开启下一 iteration。

Plan 一旦有未完成的 active iteration，所有新 Run 必须绑定其当前 approved revision。当前 revision 为 draft/pending_approval 时拒绝 `run-start`；只有 Plan iteration completed 或 paused 后，才能启动不绑定 Plan 的 Run。

`plan-pause` 只影响后续新 Run，不改变已经绑定的当前 Run。当前 Run 保留 binding timeline 并可继续或 resume；pause 不暗含 interrupt、suspend 或 unbind。待该 Run terminal 后，Plan 仍 paused 时新 Run 才可不绑定。

## 3. Revision

Plan 修改产生新 revision。用户提交的 revision 在同一动作中视为批准；LLM 提议的 revision 创建 `plan-approval` Wait，但不使旧 approved revision 失效。批准后按安全边界前移 currentPlanRevisionId；Owner 拒绝将 proposal 保留为 `rejected`，Wait 因 Run failed/cancelled 或 superseded 失效将其保留为 `abandoned`，均不改变旧 revision 的历史批准和有效绑定。已完成 iteration 不覆盖，只能在同一 Plan aggregate 中派生新 iteration/revision。

`plan-revise` 默认只修订当前未完成 iteration。目标已 completed 时，只有显式 `startNewIteration=true` 才能创建下一 iteration；事务记录新 iteration number、初始 revision、actor 和 previousIterationId。用户提交的初始 revision 直接 approved，LLM 提议进入 pending_approval；在非 completed iteration 上携带该标志必须拒绝。

Plan 修改只在后续 Window/Effective Context 中通知 LLM，不自动执行。

Run 对 Plan revision 使用追加绑定时间线：启动时记录 initialPlanRevisionId；active iteration 的新 revision 获批后，在下一次没有活动 LLM/Call 的安全边界追加 binding event 并更新 currentPlanRevisionId。后续 LLM request 使用新 revision，旧绑定、旧 request snapshot 和当时执行事实始终保留。

## 4. Patch 与执行

在应用前，Owner 可以编辑精确文件 diff。原始 patch 永久保留；应用、拒绝、修改和失败都产生事件。Agent/LLM 发起的 patch/command 进入 Capability 管线；Owner 直接 `plan-patch-apply` 按 owner-direct 规则绕过 Agent Access/Risk/Policy，但仍遵守 command schema、版本、幂等和精确 diff 确认。
