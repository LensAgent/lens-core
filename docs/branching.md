# 分支管理策略

## 1. 模型

```text
main  ←  dev  ←  u/<name>-<task>

         u/<name>  (personal sandbox, no PR)
```

- `main`：稳定、可发布；
- `dev`：共享集成分支；
- `u/<name>`：长期个人沙盒，用于实验、WIP 和学习，不直接发 PR；
- `u/<name>-<task>`：短命任务分支，每个逻辑任务独立创建、审查和删除。使用连字符是为了避免 `u/<name>` 作为分支 ref 与嵌套路径冲突。

日常任务分支始终从最新 `origin/dev` 创建，不从含 WIP 的个人沙盒创建。沙盒成果要合入时，整理到新的 `u/<name>-<task>`。发布或文档基线重建等明确任务可以按负责人要求从 `origin/main` 创建任务分支。

## 2. 标准流程

```text
同步基线 → 创建短命任务分支 → 小粒度实现 → 自测
→ AI 预审 → 真人 review → squash merge 到 dev
→ 删除任务分支 → 发布 DoD → merge 到 main
```

开始任务前：

```bash
git fetch origin
git switch --create u/<name>-<task> --track origin/dev
```

任务 squash merge 后删除本地和远端 `u/<name>-<task>`，下一任务重新从最新 `origin/dev` 创建。`u/<name>` 沙盒不参与这条 PR 历史，因此无需在 squash 后重写来维持任务基线。

## 3. 提交与合并

- 使用 Conventional Commits；一个逻辑变更一个 commit；
- 个人沙盒和任务分支只允许作者改写历史；
- PR 为 `u/<name>-<task> → dev`，默认 AI 预审＋1 位真人签字；
- 认证、授权、加密、校验等安全代码增加第 2 位真人 reviewer；
- PR 合并前同步目标分支并重新验证。

## 4. 发布门

`dev → main` 前必须满足：构建、测试、文档链接和变更追溯通过；安全关键变更完成双人审查；未决事项没有被无记录地固化。

## 5. Hotfix

生产或发布阻塞问题从 `main` 创建 `hotfix/<issue>`，完成最小修复和双重验证后合入 `main`，再回合 `dev`。当前项目仍处设计期，hotfix 流程只在产生可运行版本后启用。
