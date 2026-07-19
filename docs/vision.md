# Lens 构想文档（Vision）

## 1. 一句话

Lens 是以信息透明为入口、以用户可操作性为主旨的 Agent harness：AI 负责执行，人全面掌控。

## 2. 要解决的问题

现有编程 Agent 通常能展示部分输出，却不能让用户完整查看和操作：

- 本次 LLM 实际收到的 Context；
- 压缩如何改变了 Context；
- 工具、MCP、skill 的精确调用和返回；
- 权限规则、风险判断和审批原因；
- Plan、subagent、重试和外部副作用之间的关系。

用户因此只能在“相信 AI”与“完全手工”之间二选一。Lens 将这些信息和控制动作做成软件能力，让人可以检查、修改、暂停、恢复和追溯。

## 3. 两大支柱

### 透明（Transparency）

所有影响 Agent 行为的重要信息都可查询：Context、压缩、LLM 流、调用 payload、返回结果、审批、事件和最终影响。原始事实保留，用户修订形成新版本。

### 驾驭工程（Engineering Mastery）

需求、设计、决策、验证、追溯和复盘不是外部纪律，而是 Agent 的一等能力。Lens 自动留下最小追溯，但不替用户决定产品和工程意图。

## 4. 产品范围

### 首版做什么

- 通用 Agent 核心，优先完成 Coding 任务闭环；
- TypeScript headless 后端，支持 Windows / Linux / macOS；
- Agent loop、Context、Plan、权限、MCP/tool/skill、subagent、压缩、事件和历史；
- 多 provider，provider 只负责 LLM；
- 本机 HTTP control API 与 SSE 事件流，未来增加 WebSocket；
- 本地优先、MIT、面向个人与 1–5 人经验混合团队。

### 明确不做

- `lens-core` 不内置 webui、tui、gui 或移动端；
- 不运行在 Codex、Claude Code 或 OpenCode 内，也不把它们当作宿主；
- 不训练基础模型；
- 不把 Plan 设为所有执行的强制入口；
- 不承诺 provider 未返回的隐藏 reasoning。

## 5. 关键用户场景

1. **Context 控制**：用户查看当前有效 Context，修改投影并在下一次 LLM 调用中使用 revision。
2. **安全执行**：LLM 产生工具调用后，Lens 展示精确 payload、风险和规则命中，按审批模式放行、拒绝或等待确认。
3. **工程闭环**：用户或 LLM 创建 Plan；有 Plan 时先批准，执行产生文件、命令和外部影响的追溯链。
4. **多 Agent 协作**：主 Agent 启动独立 subagent，用户可以查看、改模型、发消息、修改其 Context、压缩和工具记录，并单独中断。
5. **信息恢复**：用户断开 API 事件流后按 cursor 补发历史；任何 revision、重试或删除都能找到对应原始事实和操作人。

## 6. 首版验收

以一条“多文件 bugfix＋测试＋subagent review”的 TypeScript Coding 任务作为纵切：

- 可查看有效 Context、压缩、LLM 流和调用链；
- 可在静态状态修改 Context、Plan、压缩和调用记录；
- 工具调用先进入 pending 管线，审批和副作用清晰可见；
- subagent 可创建、查看、修订、切换模型和单独中断；
- Retry 派生新 Run，不覆盖失败尝试；
- API 断线后能按 cursor 恢复事件；
- 完成后可从用户请求追溯到有效 Context、审批、调用、文件影响和结果。

## 7. 约束

- 原始事件不可变，默认永久保留；删除必须明确确认。
- 所有安全相关实现必须经过人逐行审查。
- 运行时默认保守，但安全策略最终可由用户配置；未知风险按 `ask` 处理。
- 当前仓库是设计期，接口先于实现，未决事项集中记录在 [OPEN-DECISIONS](./OPEN-DECISIONS.md)。
