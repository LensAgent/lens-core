# 0006 · 以 revision、审批和事件实现用户可操作性

**Status:** accepted（2026-07-19）

**VISION landing:** [VISION](../VISION.md) · `V-PRIN-001`–`V-PRIN-003`、`V-TRANS-001`–`V-TRANS-006`、`V-CTRL-001`–`V-CTRL-003`

## Context

“透明”只有在用户能够理解并操作信息来源时才足够。用户需要查看 History、Window、每次请求实际发送的只读 Effective Context，并能修改 Window、最后一次压缩、Plan、MCP/tool/function Call 与 Result、Skill activation，以及中断、重试和控制 subagent。

## Decision

所有修改发生在静态 Agent 上，并生成 revision/event；原始事实保留。修改既有对象的 command 必须携带 `expectedVersion`，版本冲突拒绝写入并要求用户显式刷新、合并或重试，不采用静默 last-write-wins。Agent/LLM Call 使用分离的 Risk、Access、Policy 和 approval 管线；Owner 直接 Capability command 完全绕过该管线，只受 command 自身的 schema、状态、版本、幂等和显式确认契约约束。修改当前 pending Call 的提交表达 Owner 直接执行意图，但修改历史 Call 不执行；replay 仍必须展示 payload 并二次确认。免认证 loopback `owner/local-anonymous` 具有完整 Owner 权限。

Owner 的 Result revision 可以成为新的有效影响事实，但原始 Capability Result 永不覆盖；projection 和 UI 必须明确区分 `capability-reported` 与 `owner-asserted`。

## Consequences

用户获得完整控制和恢复能力，但 projection、版本冲突和 UI 展示需要明确区分原始值与有效 revision。默认 L3 deny、未知风险 ask；最终安全策略保持用户可配置。

## Revisit triggers

真实 Coding 任务显示 revision 粒度或审批粒度无法理解时，按事件兼容原则修订投影和交互，不覆盖历史事件。
