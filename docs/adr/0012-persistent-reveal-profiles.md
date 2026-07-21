# 0012 · 使用 Persistent Reveal Profile 长期开启原文

**Status:** superseded by ADR-0014（2026-07-19）

**VISION landing:** [VISION](../VISION.md) · superseded history; current product direction is `V-TRANS-007` and `V-SEC-006` via ADR-0014。

## Context

临时 Reveal session 依赖 bearer grant，并在 backend 重启后失效。Owner 还需要为特定 scope 持久开启原文；若直接持久化 bearer，会增加秘密保管、轮换和跨 Client 分发问题，而该需求本质上是长期关闭一部分脱敏策略。

## Decision

新增 Owner-only Persistent Reveal Profile。Profile 保存单对象至单 Task scope、可选 resource/event/field filters、enabled/alwaysOn、actor 和版本；匹配读取不需要 bearer，跨 backend 重启自动生效，每次读取仍记录 profileId 审计。Agent、项目文件、Skill 和项目配置不能创建或放宽 Profile。临时 Reveal session 继续使用 bearer，并在重启后全部失效。

## Consequences

长期 Reveal 被准确表达为持久配置，而不是伪装成长寿命 session；代价是 enabled scope 长期返回敏感原文。在当前 `trusted-local` placeholder 下，任何能访问 loopback 的本地进程都被视为 Owner，能够使用或修改 Profile，因此本 ADR 不提供恶意本地进程隔离保证。UI 必须持续醒目标记 active Profiles。

## Revisit triggers

Local process threat model 得出 authenticated-local、ACL IPC 或独立服务模式时，重新评估 Profile 的 actor binding、启动激活和读取授权；不得静默降低既有审计记录。
