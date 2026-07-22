# Agent 架构参考：pi 与 Claude Code

> 状态：只读参考，更新日期：2026-07-21。
>
> 本文把公开资料中的可迁移模式与 Lens 的明确边界分开。它不是 Lens 的 canonical 设计；需要成为产品约束的结论必须回到 `VISION`、专题文档、ADR 或 `OPEN-DECISIONS`。

## 参考来源

- [pi Agent loop](https://github.com/badlogic/pi-mono/blob/main/packages/agent/src/agent-loop.ts)
- [pi SDK](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/sdk.md)
- [pi Extensions](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/extensions.md)
- [Claude Code permissions](https://code.claude.com/docs/en/permissions)
- [Claude Code hooks](https://code.claude.com/docs/en/hooks)
- [Claude Code subagents](https://code.claude.com/docs/en/sub-agents)
- [Claude Code configuration directory](https://code.claude.com/docs/en/claude-directory)

## 可借鉴的结构

| 主题 | pi 的启发 | Claude Code 的启发 | Lens 的吸收方式 |
|---|---|---|---|
| 模型边界 | Agent loop 以内部消息和事件流工作，只在 LLM 边界转换消息 | 产品行为由工具、配置和权限层共同约束 | 采用 Lens-owned `ModelPort.stream()`、规范化 `ContentBlock` 和 Canonical Event；Provider 不拥有 loop |
| 可嵌入性 | SDK 用 session、model registry 和 session manager 组合运行 | 配置目录让不同消费面共享同一套规则来源 | 采用 headless control API、显式 Agent/Thread/Run 和 request snapshot，不把 session 变成隐式全局状态 |
| 扩展 | Extension 可订阅生命周期、注册工具、命令和 session entry | Hook 可在工具调用前后执行验证或阻断 | 首条纵切只允许 read-only observer；改变状态必须提交 typed command，Capability 仍走 Lens 管线 |
| 权限优先级 | 工具调用是 loop 的显式边界 | deny → ask → allow 的顺序与 PreToolUse 拦截点清晰 | 采用 Access → Risk → Policy → review/Wait → execution；Hook 不能放宽 Policy 或绕过 Owner 边界 |
| Subagent | 可通过 SDK/扩展组合自动化任务 | Subagent 有独立配置、工具和生命周期钩子 | 采用独立 Thread/Agent/Context/权限；handoff 只是不可信结果，不携带授权 |
| 资源与持久化 | session entry 让扩展状态可跨重启保存 | 配置、Skill、MCP 和 memory 有来源层级 | 采用 SQLite 事件流、投影和 provenance；Memory 仍是显式、项目隔离的 future source |

## Lens 明确不照搬的部分

1. 不把 pi 或 Claude Code 作为运行时宿主；Lens 自己拥有 Agent loop、事件、权限和工具执行。
2. 不允许 Extension/Hook 直接改 Context、Policy、Call 或 Event；它们只能观察，或通过 typed command 请求改变状态。
3. 不把“模型能看到的工具”当成“模型已经获得执行授权”。工具面、operation ID、contract、Policy 和 Owner 确认是不同层。
4. 不让通用 Shell 通过名称或自然语言相似度取代特化 Capability；例如有 `DeleteFileTool` 时，模型不能静默退回 `rm`。
5. 不采用隐式跨 Run Memory、隐式 Context 继承或子 Agent 授权继承；所有继承必须有 snapshot、provenance 和审计。
6. 不因为 subagent、Hook 或 provider 自报能力而跳过 schema、Risk、Policy、Wait、Result 和 `unknown outcome` 处理。

## 对 Lens 设计的补充检查

参考资料暴露出的关键检查点已经按下列方式落在项目中：

- **请求主线**：见[架构总览 §6](../architecture.md#request-path)，把 command、request snapshot、stream、Capability pending、Result 和 Run 收束串成一条可回放路径。
- **来源层级**：见 [Context 控制](../context-control.md)，区分 AGENTS.md、Skill、Task material、MCP catalog、Policy 和 Owner revision 的来源与信任。
- **扩展边界**：见 [架构总览 §2](../architecture.md#2-分层职责) 与 [permissions](../permissions.md)，扩展不能成为隐藏的第二控制面。
- **独立子 Agent**：见 [Subagent](../subagents.md)，父子关系、detach/adopt、handoff 和权限隔离都显式记录。
- **可恢复事实**：见 [事件模型](../event-model.md)，流片段、Call/Result、Wait、loop detection、revision 和删除 tombstone 都不能被普通日志替代。

仍需真实纵切验证的事项，不在本文中擅自固化：Hook 是否需要可变拦截器、跨 Run Conversation 的公开 API、Memory 的召回策略、全平台 sandbox 原语和多工具并行执行。
