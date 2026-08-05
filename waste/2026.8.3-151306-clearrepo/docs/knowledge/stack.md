# 我们的技术栈速成

> 给“会编程但不熟 TS/Git”或“零基础”的成员。不是完整教程，是起步地图 + 我们的用法。

## TypeScript（我们的主语言）

JavaScript 的超集，加了静态类型。起步只需懂：类型标注、`interface` / `type`、泛型基础、模块、异步和错误处理；其余边写边让 AI 教。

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

Phase 0 的产品级 runtime、持久化和部署工具链仍未最终固化，见 [OPEN-DECISIONS](../OPEN-DECISIONS.md)。Express 仅属于 HTTP/SSE transport adapter；Harness 核心不依赖 Express。

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm test
pnpm demo -- "demo task"
pnpm --silent demo -- --json "demo task"
```

## Node 与 Bun

Node、Bun 是产品方向上的首等 runtime。核心代码应优先使用标准 JavaScript / TypeScript API，并在未来验证文件、进程、网络、SQLite 和取消行为的跨 runtime 兼容性。

## pnpm 与 tsup

- 默认包管理器：pnpm；
- Phase 0 使用 `tsc` / `tsx`；
- 产品级构建方向为 tsup，目标产物为 ESM、CJS 和 `.d.ts`；
- 产品级测试框架和发布基线仍见 [OPEN-DECISIONS](../OPEN-DECISIONS.md)。

## Git（版本控制）

核心概念：仓库 / 提交（commit）/ 分支（branch）/ 合并（merge）。

```bash
git fetch origin
git switch --create u/<your-name>/<task> --track origin/dev
# 小粒度修改、自测、AI 预审、真人 review、提交
git push --set-upstream origin u/<your-name>/<task>
```

不要把未理解的冲突解决方案直接交给 AI；先让它解释双方意图，再由人选择。

## AI 助手

AI 是执行器和老师，不是决策者。先加载项目文档，再让它工作；需要改 Window、Plan 或 Call/Result 时，理解 revision 与事件语义。可参考 [AI 协作](./engineering-with-ai.md)，但必须由人理解并审查结果。

## 环境

- 当前阶段需要在开发机完成完整测试，代码按 Node 跨平台约束实现；
- Windows / macOS CI、Bun 验证和正式发布环境在全局工具链确定后补齐。
