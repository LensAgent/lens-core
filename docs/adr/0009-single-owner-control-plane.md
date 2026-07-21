# 0009 · 首版采用单 Owner、多 Client control plane

**Status:** accepted（2026-07-19）

**VISION landing:** [VISION](../VISION.md) · `V-SCOPE-001`、`V-CTRL-004`

## Context

Lens 面向个人与小团队，但首版首先验证本地透明控制闭环。若直接支持多人共享实例，需要同时引入用户、membership、role、撤权、并发审计和更复杂的密钥生命周期，显著扩大安全边界。

## Decision

首版每个 Lens 实例只有一个人类 Owner，可由多个代表该 Owner 的 Client 操作。认证连接的事件记录 Owner 与可信 clientId；免认证 loopback 连接记录 `owner/local-anonymous`，并拥有完整 Owner 权限。Client 不能自行声明可信 actor。首版不提供多用户 membership、role 或按用户授权。

## Consequences

认证和授权模型可以先围绕本地单主体闭合，但小团队不能以不同身份共同控制一个实例。默认 loopback 模式把任何可访问端口的本地进程视为 Owner，无法阻止恶意本地进程执行敏感 command。未来增加多用户时必须保持既有 Owner actor 和事件可解释。

## Revisit triggers

首个真实场景要求两位以上用户以不同权限同时操作同一 Project，或需要独立撤销某位成员访问时重访。
