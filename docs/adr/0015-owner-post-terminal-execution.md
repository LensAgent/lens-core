# 0015 · Owner-direct 执行追加 post-terminal segment

**Status:** accepted（2026-07-20）

**VISION landing:** [VISION](../VISION.md) · `V-DOM-007`、`V-CTRL-002`

## Context

Owner 可以直接修改 pending Call、replay 历史 Call 或应用 patch，并明确绕过 Agent Access/Risk/Policy。领域模型又要求每个 Call/Result 属于 Run，而 terminal Run 不能被重开或改写；为两边同时成立，需要表达“同一尝试之后的人类直接动作”。

## Decision

修改 pending Call 时继续原 Run；其他 Owner-direct execution 只允许 open、无非终态 Run/segment 的 Agent，并复用最近 terminal Run，在其下追加 `postTerminal=true` execution segment。Segment 使用独立 `created/running/completed/failed/cancelled` lifecycle，执行时占用 Agent activity，并阻止 Task completion、Archive、Delete；所属 Run 的 terminal status 永不迁移。Agent 从未有 Run 时，先创建并终结 `origin=owner-bootstrap`、`outcome=no_agent_execution` 的 Run，再追加 segment。Task completed 必须先 task-reopen。

## Consequences

所有 Capability Call/Result 继续有 runId，历史执行结论不会被 Owner 后续动作伪造为成功；查询需要分别展示 Run status、segment outcome 和有效影响。代价是 segment 需要自己的取消、unknown-outcome、幂等和审计路径，且不能把 segment 与普通 Agent Run 并发执行。

## Revisit triggers

真实 Owner-direct 长任务证明 segment 无法表达独立预算、重试或跨 Run 责任时，重新评估是否需要更通用的 Execution aggregate；不得通过重开 terminal Run 或让 Call 脱离 Run 解决。
