# 我们的技术栈速成

> 给"会编程但不熟 TS/Git"或"零基础"的成员。不是完整教程,是**起步地图 + 我们的用法**。深入内容让 AI 助手按场景教你。

## TypeScript(我们的主语言)

- JavaScript 的超集,加了**静态类型**。类型帮你(和 AI)在运行前发现错误。
- 起步只需懂:`类型标注`、`interface` / `type`、`泛型<T>`基础。其余边写边让 AI 教。
- **我们的用法**:运行时(Node / Bun)、打包、测试框架待全局设计阶段定(见 [OPEN-DECISIONS](../OPEN-DECISIONS.md))。定下来后这里补具体命令。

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

## 环境(待补)

- Node / Bun 版本、包管理器、IDE 推荐——等全局设计阶段定了工具链,补到这儿。
