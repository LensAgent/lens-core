# AGENTS.md(Lens 项目)

> 给 **Codex** 等 AGENTS.md 兼容工具的项目级上下文。进入本仓库时**自动加载**。
> **完整知识地图见 [藏经阁总索引](./docs/knowledge/README.md)**——找任何资料都从那里开始。
> 本文件与 [CLAUDE.md](./CLAUDE.md)(Claude Code 用)内容对齐,**改一处记得同步另一处**。

## 这是什么项目

**lens-core**:Lens 产品的**后端核心**(TypeScript,跨平台 Windows / Linux / macOS,headless Agent 引擎)。前端(webui / tui / gui,含移动端)另立。两大支柱:

- **驾驭工程** —— 把软件系统工程纪律(需求 / 设计 / 决策 / 验证 / 追溯 / 复盘)写进软件层。
- **透明** —— 信息流对用户全程可见。

本质是 **AI + 软件系统工程**,人驾驭,AI 执行。

## 当前状态

Pre-alpha,**设计期**。仓库现有完整文档与流程规范,尚无可运行代码。后端技术栈已定 TS + 跨平台(Win/Linux/macOS);前端另立。后端运行时(Node / Bun)、打包、测试框架待全局设计阶段。

## 团队

5 人,经验参差(含零基础 vibe coder,都有 AI 助手)。分支模型:GitFlow 变体(`main` ← `dev` ← `u/<name>`),见 [branching](./docs/branching.md)。

## Grill 方法论(设计 / 决策审查时启用)

当用户要求"grill / 审查 / 压测"一个计划、设计或决策时:**先读 [docs/grill-with-docs/METHOD.md](./docs/grill-with-docs/METHOD.md) 并严格按它执行**——逐支追问、每问给选项 + 推荐、**永远提供"我定不了"逃生舱**、卡住时走降风险协议(不逼用户决定)、即时沉淀 CONTEXT / ADR / OPEN-DECISIONS。

> Claude Code 版 skill 位于 `.claude/skills/grill-with-docs/`;Codex 版 skill 位于 `.agents/skills/grill-with-docs/`。两者均使用各自工具的项目级 Skill 自动发现机制;通用方法论见本段与 `METHOD.md`。

## AI 工作时的 grounding 顺序

1. 术语 → [CONTEXT.md](./CONTEXT.md)
2. 流程规则 → [workflow](./docs/workflow.md) / [branching](./docs/branching.md) / [code-review](./docs/code-review.md)
3. 决策 → [adr/](./docs/adr/) ;未决项 → [OPEN-DECISIONS](./docs/OPEN-DECISIONS.md)
4. 找资料 / 学习资源 → [藏经阁总索引](./docs/knowledge/README.md)

## 铁律(AI 必须遵守)

- **AI 执行,人决策** —— 不替人做决定,只提供选项与分析。
- **不替零基础成员盲写代码** —— 优先教,见 [engineering-with-ai](./docs/knowledge/engineering-with-ai.md)。
- **安全代码不盲信 AI** —— 认证 / 加密 / 校验类须人逐行审。
- **小粒度提交** —— 约定式提交;一个逻辑变更一个 commit。
- **信息不丢失** —— 决策落 ADR,推迟落 OPEN-DECISIONS,术语落 CONTEXT。

## 团队规范

- 文件版本:`_v1` `_v2` 递增,禁 `final` / `new` / `copy`。
- 废弃文件入 `waste/` 并记原因,不直接删。
- Markdown 数值范围用 en-dash(`–`),禁半角 `~`。
