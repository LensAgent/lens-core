# 技术栈速成

这是一张起步地图，不替代官方文档。具体实现命令必须以仓库最终配置为准。

## TypeScript

重点先掌握：`type`、`interface`、函数类型、泛型、模块、异步和错误处理。Lens 的领域对象和 control API contract 需要稳定类型与运行时校验共同约束。

## Node 与 Bun

Node、Bun 是首等 runtime。核心代码应优先使用标准 JavaScript / TypeScript API，并在两个 runtime 上验证文件、进程、网络、SQLite 和取消行为。

## pnpm 与 tsup

- 默认包管理器：pnpm；
- 构建方向：tsup；
- 目标产物：ESM、CJS 和 `.d.ts`；
- 测试框架尚未确定，见 [OPEN-DECISIONS](../OPEN-DECISIONS.md)。

## Git

常用流程：

```bash
git fetch origin
git switch --create u/<your-name>/<task> --track origin/dev
# 小粒度修改、自测、提交
git push --set-upstream origin u/<your-name>/<task>
```

不要把未理解的冲突解决方案直接交给 AI；先让它解释双方意图，再由人选择。

## AI 助手

AI 是执行器和老师，不是决策者。先加载项目文档，再让它工作；需要改 Window、Plan 或 Call/Result 时，理解 revision 与事件语义。
