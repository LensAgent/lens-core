# 分支管理策略

## 1. 模型

```text
main  ←  dev  ←  u/<name>
```

- `main`：稳定、可发布；
- `dev`：共享集成分支；
- `u/<name>`：个人工作台，按小任务提交。

日常任务从最新 `origin/dev` 创建个人分支。发布或文档基线重建等明确任务可以按负责人要求从 `origin/main` 创建。

## 2. 标准流程

```text
同步基线 → 创建/切换个人分支 → 小粒度实现 → 自测
→ AI 预审 → 真人 review → squash merge 到 dev
→ 发布 DoD → merge 到 main
```

开始任务前：

```bash
git fetch origin
git switch --create u/<name> --track origin/dev
```

本次文档重写分支为 `u/xiaoqing`，基线为 `origin/main`。

## 3. 提交与合并

- 使用 Conventional Commits；一个逻辑变更一个 commit；
- 个人分支只允许作者改写历史；
- PR 为 `u/<name> → dev`，默认 AI 预审＋1 位真人签字；
- 认证、授权、加密、校验等安全代码增加第 2 位真人 reviewer；
- PR 合并前同步目标分支并重新验证。

## 4. 发布门

`dev → main` 前必须满足：构建、测试、文档链接和变更追溯通过；安全关键变更完成双人审查；未决事项没有被无记录地固化。

## 5. Hotfix

生产或发布阻塞问题从 `main` 创建 `hotfix/<issue>`，完成最小修复和双重验证后合入 `main`，再回合 `dev`。当前项目仍处设计期，hotfix 流程只在产生可运行版本后启用。
