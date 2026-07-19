# 我们的技术栈速成

> 给"会编程但不熟 TS/Git"或"零基础"的成员。不是完整教程,是**起步地图 + 我们的用法**。深入内容让 AI 助手按场景教你。

## TypeScript(我们的主语言)

- JavaScript 的超集,加了**静态类型**。类型帮你(和 AI)在运行前发现错误。
- 起步只需懂:`类型标注`、`interface` / `type`、`泛型<T>`基础。其余边写边让 AI 教。
- **Phase 0 用法**:Node.js LTS + ESM;使用 `tsc` 编译、`tsx` 运行开发/测试代码。

## Phase 0 工具链基线

| 类别 | 选择 |
|------|------|
| 运行时 | Node.js LTS |
| 包管理器 | pnpm |
| 模块格式 | ESM only |
| 编译 | TypeScript `tsc` |
| 开发/测试运行 | `tsx` |
| 测试 | Vitest |
| Phase 0 演示 | `pnpm demo` + Node 内置 CLI API |
| 工具参数校验 | Ajv + JSON Schema Draft-07 |
| Run ID | `uuid` 生成 UUIDv7 |
| HTTP | Express 5 + 原生 response 写入 SSE |

Phase 0 的产品级运行时、持久化和部署工具链仍未最终固化，见 [OPEN-DECISIONS](../OPEN-DECISIONS.md)。

Express 仅属于 HTTP/SSE transport adapter；Harness 核心不依赖 Express。Phase 0 使用 `express.json({ limit: "64kb" })`，SSE 不引入额外 middleware。

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm test
pnpm demo -- "demo task"
pnpm --silent demo -- --json "demo task"
```

## Git(版本控制)

核心概念:**仓库 / 提交(commit)/ 分支(branch)/ 合并(merge)**。其余(暂存区、rebase、解冲突)让 AI 按场景教你。

**我们的分支用法**(详见 [branching](../branching.md)):

```bash
git checkout u/<your-name>                  # 你的个人工作台
git fetch origin && git rebase origin/dev     # 开工前拉最新 dev
# ... 做小任务、自测 ...
git rebase -i origin/dev                       # squash 本次任务的 commit
# 提 PR: u/<your-name> → dev
```

## AI 助手

- 你有 Claude Code / Cursor 之类的助手——**用足它,但用对方式**(见 [engineering-with-ai](./engineering-with-ai.md))。
- 让它读这个仓库的文档后再回答你的问题,准确度高得多。

## 环境

- 当前阶段只要求在开发机完成完整测试；代码按 Node 跨平台约束实现。
- Windows / macOS CI 和正式发布环境在 Phase 0 之后补齐。
