# CLAUDE.md

本文件是 Claude Code 的最小项目入口。完整仓库规则维护在 [AGENTS.md](./AGENTS.md)。

## 启动顺序

1. 完整读取 [AGENTS.md](./AGENTS.md)。
2. 检查当前分支、工作树和已有修改。
3. 按任务范围读取相关源码、Schema、配置、脚本和测试。
4. 从 `package.json`、lockfile 和 CI 确认可用命令。
5. 使用最小充分改动完成请求并进行与风险匹配的验证。

## 约束

- 不根据 `waste/`、旧 README 或历史快照推断当前行为。
- 不编造安装、构建、测试或运行命令。
- 不覆盖用户未授权的已有修改。
- 不把提案、计划或历史架构描述成当前已实现事实。
- 动态行为未经运行验证时明确标记为“待运行验证”。

当前文档治理规则见 [docs/DOCUMENT-LIFECYCLE.md](./docs/DOCUMENT-LIFECYCLE.md)。
