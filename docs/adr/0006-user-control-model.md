# 0006 · 以 revision、审批和事件实现用户可操作性

**Status:** accepted（2026-07-19）

## Context

“透明”只有在用户能够操作看到的信息时才足够。用户需要查看和修改 Context、最后一次压缩、Plan、MCP/tool/skill 调用与返回，并能中断、重试和控制 subagent。

## Decision

所有修改发生在静态 Agent 上，并生成 revision/event；原始事实保留。修改与重放分离，外部副作用重放必须展示 payload 并二次确认。风险、Access 和 approval 分离，规则作用域为 global → project → Agent → task → single-call。

## Consequences

用户获得完整控制和恢复能力，但 projection、版本冲突和 UI 展示需要明确区分原始值与有效 revision。默认 L3 deny、未知风险 ask；最终安全策略保持用户可配置。

## Revisit triggers

真实 Coding 任务显示 revision 粒度或审批粒度无法理解时，按事件兼容原则修订投影和交互，不覆盖历史事件。
