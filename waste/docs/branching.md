# 分支管理策略

> 5 人团队 · GitFlow 变体 · 标准软件工程实践。
> 决策理由见 [ADR-0001](./adr/0001-gitflow-variant.md)。

## 模型总览

```
main          受保护 · 只接 dev 验证过的版本(发布 DoD 门)
 ↑
dev           共享集成分支 · 5 人汇合处 · CI 必须常绿
 ↑ (每人小任务粒度、频繁合入;每合走一次 review)
u/alice  u/bob  u/cara  u/dave  u/eve   每人一个长期个人工作台
```

**核心原则**:个人分支是长期**工作台**(给每人掌控感),但往 `dev` 的合并是**小粒度、频繁**的(尽早发现"5 人的活拼起来能不能跑")。不追求速度,但追求尽早暴露集成问题。

## 四个目标 ↔ 模型对应

| 目标 | 由哪部分满足 |
|------|-------------|
| main 稳定与发布质量 | `dev→main` 验证门(CI + 发布 DoD + 人签字) |
| 尽早发现集成能跑通 | 小粒度频繁合 `dev`(不攒一大坨) |
| 代码审查严谨与共识 | 每次合 `dev` 走 AI 预审 + 1 人签字 |
| 个人深度学习与掌控 | 每人一条长期个人分支 |

## 分支命名

| 分支 | 命名 | 说明 |
|------|------|------|
| 主干 | `main` | 受保护,只接验证过的发布 |
| 集成 | `dev` | 5 人汇合,CI 常绿 |
| 个人 | `u/<name>` | 如 `u/alice`,长期工作台,独占 |
| 任务(可选) | `u/<name>/<task>` | 大任务可在个人分支下再切子分支 |
| 热修 | `hotfix/<desc>` | 从 main 拉,修完合 main + 反合 dev |
| 发布 | `release/vX.Y.Z`(按需) | dev 冻结验证后打发布 |

## 单次贡献的标准流程

```bash
# 0. 开始任务前,先把个人分支同步到最新 dev
git checkout u/alice
git fetch origin
git rebase origin/dev          # 拉最新 dev 到个人分支上

# 1. 在个人分支上做小任务(目标 ≤1 天粒度) + 自测

# 2. 提 PR 前,把本次任务的多个 commit squash 成一个
#    (避免 rebase 时每个 commit 重复解冲突)
git rebase -i origin/dev       # 交互式压本次任务的 commit

# 3. 提 PR:u/<name> → dev
#    → AI 预审(自动) → 1 位真人 reviewer 签字
#    → (安全关键代码加第 2 人)
#    → squash merge 进 dev

# 4. dev 攒到可发布 + 过发布 DoD 门 → 合 dev → main(见下)
```

> **rebase 注意**:个人分支只你自己用,别让别人 pull 它(rebase 会改写历史)。要协作的话,从 `dev` 切独立的 feature 分支。

## dev→main 验证门(发布 DoD)

`dev→main` 不是随便合,必须过这道门:

- [ ] CI 全绿(build + unit + e2e)
- [ ] 端到端手动跑通(记录谁、何时跑的)
- [ ] 相关文档已同步(README / CONTEXT / 设计文档)
- [ ] 无阻塞中的 OPEN-DECISIONS
- [ ] CHANGELOG 已填
- [ ] 人确认签字

## hotfix 路径

`main` 挂了,不等 dev:

```
main → 拉 hotfix/<desc> → 修 + 测试 → 合 main → 反合 dev
```

## 个人分支卫生(纪律)

- 长期分支会积实验代码 / 调试残留 → **每周清理一次**。
- 个人分支上废弃的探索:归 `waste/` 或直接删(没进 main 的不留)。
- 别把个人分支当 dump——每个准备合 dev 的任务都应是自洽、自测过的。

## 提交规范(Conventional Commits)

```
<type>(<scope>): <subject>
```

类型:`feat | fix | docs | refactor | test | chore | perf | ci`。有对应 ADR / DoD 的提交在 body 引用(如 `ref: ADR-0001, DoD: phase-1`)。

## 发布

语义化版本(SemVer),从 main 打 tag `vX.Y.Z`。pre-alpha 阶段(0.x.x)不承诺稳定。

## 初始设置(待执行)

```bash
git branch -M main
git checkout -b dev            # 创建集成分支
git push -u origin main dev
# 每位成员各自:
git checkout -b u/<your-name>
```
