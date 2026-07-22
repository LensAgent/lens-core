# 新人引导 · 从 Day 1 到第一个合入

目标不是马上掌握所有底层，而是能独立完成一个小任务，并理解自己提交的每一处变更。

## Day 1：建立心智模型

1. 读 [README](../../README.md) 和 [VISION](../VISION.md)。
2. 读 [CONTEXT](../../CONTEXT.md)，掌握 Lens、Agent、Thread、Run、History、Window、Effective Context、Plan 和权限术语。
3. 读 [带着判断用 AI](./engineering-with-ai.md)。
4. 了解 [藏经阁总索引](./README.md) 和 grounding 顺序。

## Day 2–3：读流程

1. 读 [工作流](../workflow.md)、[分支](../branching.md) 和 [代码审查](../code-review.md)。
2. 了解 [架构总览](../architecture.md) 和 [Control API](../control-api.md)。
3. 找一位 buddy，先用自己的话解释一次 Agent loop 和权限管线。

## 第一个任务

1. 从最新 `origin/dev` 创建 `u/<name>-<task>` 短命任务分支；个人 `u/<name>` 沙盒不直接发 PR；
2. 选择文档、测试或小修复任务；
3. 让 AI 先解释现状，再提出修改；
4. 自己检查 diff、测试和文档链接；
5. 提交 AI 预审和真人 review；
6. 合入后记录一条可复用经验或踩坑。

## 底线

- 不提交看不懂的内容；
- 不把 AI 输出直接贴进 PR；
- 不跳过 review 或自己批准；
- 安全内容必须双人审查；
- 不用未记录的临时决定替代 ADR 或 OPEN-DECISIONS。
