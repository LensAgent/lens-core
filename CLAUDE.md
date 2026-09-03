<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R5 V5 -->

# CLAUDE.md

本文件是 Claude Code 的项目入口。完整项目规则只维护在 [AGENTS.md](./AGENTS.md)。

## 启动顺序

1. 完整读取 [AGENTS.md](./AGENTS.md)。
2. 完整读取 [CONTEXT.md](./CONTEXT.md)。
3. 检查工作树中的现有修改。
4. 按改动范围读取源码、contracts、migration、配置和脚本；按需读取 Level 1、Level 2 和对应的 Level 3 分册作为设计参考。
5. 确认目标文件和验证方法。

不得只根据本文件推断系统行为。本文件不复制 `AGENTS.md` 的全部规则。

## 执行基线与文档角色

| 用途 | 来源 |
|---|---|
| 当前执行行为 | 项目源码、`core/src/contracts/` 合同、SQLite migration、配置、脚本和运行结果 |
| 设计意图与验收参考 | [Level 1 架构](./docs/architecture/harness-level1-architecture.md)、[Level 2 架构](./docs/architecture/harness-level2-architecture.md)、[Level 3 架构](./docs/architecture/harness-level3-architecture.md) |
| 统一术语 | [CONTEXT.md](./CONTEXT.md)，仅作索引 |

Architecture 不是执行基线。与代码冲突时，以代码确认当前行为，并将差异视为文档偏差。`waste/` 不是当前规范。

## Claude Code 约束

- 不得回退或覆盖用户已有的工作树修改。
- 不得根据空目录、旧 CI 或历史文档编造实现状态。
- 不得编造安装、构建、测试或运行命令。
- 不得引入登录 Session、随机 Token、Review、PreparedResult、Content Store 或 OS Sandbox 等已移除机制。
- 不得把 Root Agent 和 Subagent 实现成两种实体。
- 不得让跨 Agent Message 共享正文记录。
- 不得在配置变化后自动刷新既有 Agent 的 Capability。
- 不得只按 Capability 名称判断并发安全。
- 不得按 Call 完成顺序向 Context 写入 Result。
- 不得把 RuntimeEvent、SSE 或日志描述为业务事实或可回放历史。
- 不得自动重试中断 Call。
- 不得为 Node.js 和 Bun 创建两套业务逻辑。

## 改动要求

1. 使用最小改动完成请求。
2. 保留现有文件结构和用户修改。
3. 以代码实现和运行证据确认行为；确认后按需同步对应 Architecture。
4. 为实现变化增加对应测试。
5. 使用仓库实际存在的命令验证。
6. 在交付前检查差异、链接、术语和状态机。

当前仓库包含可运行实现。类型检查、lint、build、secret scan 和文档结构检查只能覆盖各自范围；动态行为仍以实际代码路径和运行验证为准。

## Skill/MCP 使用规则

如果用户安装了与项目同名的 Skill/MCP，优先使用用户提供的版本。严格遵守用户在自定义 `AGENTS.md` 中定义的规则。
