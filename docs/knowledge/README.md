# 藏经阁 · 团队知识库(总索引)

> 团队所有显性知识的**总入口**。人查资料、AI 做 grounding,都从这里开始。
> 名字借武侠"藏经阁":积累的经验 / 决策 / 踩坑 / 模式都收这儿,谁都能翻。

---

## 一、快速入口(按"我要干什么"找)

| 你要做什么 | 去这里 |
|-----------|--------|
| 新人第一天,不知道从哪开始 | [onboarding.md](./onboarding.md) |
| 零基础 / 会 vibe coding,先建心智 | [engineering-with-ai.md](./engineering-with-ai.md) ⭐ 最重要 |
| 补 TypeScript / Git | [stack.md](./stack.md) + 本文「三、外部资源」 |
| 要动手写代码(走流程) | [workflow.md](../workflow.md)(六阶段) |
| 要提交 / 切分支 | [branching.md](../branching.md) |
| 要 review 别人代码 | [code-review.md](../code-review.md) |
| 查术语什么意思 | [CONTEXT.md](../../CONTEXT.md) |
| 查"为什么这么决策" | [adr/](../adr/) + [OPEN-DECISIONS.md](../OPEN-DECISIONS.md) |
| 想知道 Phase 0 具体要做什么 | [Phase 0 Harness 设计计划](../design/phase-0-harness_v5.md) |
| 卡住了 | [engineering-with-ai.md](./engineering-with-ai.md)「卡住时」+ 找 buddy |
| 想理解方法论全貌 | [参考文档](../reference/以信息为核心的Claude%20code%20AI%20native开发经验_v1.md) |

## 二、内部文档清单(全量)

| 路径 | 是什么 | 何时读 |
|------|--------|--------|
| `README.md` | 项目门面:是什么 / 为什么 / 技术栈 | 入项目第一眼 |
| `CONTEXT.md` | 术语表(领域语言精确定义) | 遇到不认识的词 |
| `docs/vision.md` | 构想:目标 / 范围 / 场景 / 验收 / 风险 | 想懂产品要做什么 |
| `docs/design/phase-0-harness_v5.md` | Phase 0 Harness、HTTP/SSE、Demo CLI 的完整设计、协议、DoD 和实施拆分 | 开始 Phase 0 前 |
| `docs/workflow.md` | 六阶段流程 + 人机分工 + 团队运行规范 | 动手前、不确定流程时 |
| `docs/branching.md` | GitFlow 变体 + 验证门 + hotfix | 切分支 / 提交时 |
| `docs/code-review.md` | 两级 review + AI 预审 + 人签字 | review 时 |
| `docs/adr/` | 架构决策记录(含 0001-GitFlow) | 想懂"为什么这么做" |
| `docs/OPEN-DECISIONS.md` | 推迟的决策 + 重访触发 | 想知道"还没定什么" |
| `docs/knowledge/onboarding.md` | 新人引导路径 | 新人 Day 1 |
| `docs/knowledge/engineering-with-ai.md` | 带着判断用 AI(四铁律) | 零基础 / 每次 AI 写代码前 |
| `docs/knowledge/stack.md` | TS / Git 速成 | 补语法 / 工具 |
| `docs/grill-with-docs/` | 结构化追问方法论(工具无关;Claude 已内置) | 要把计划 / 决策烤透时 |
| `docs/retro/` `docs/gotchas/` `docs/patterns/` | 复盘 / 踩坑 / 模式 | **懒创建**,有内容才出现 |

## 三、外部学习资源(零基础友好)

> 原则:**别从头读到尾**。卡住时查 + 让 AI 助手交互式教你,比啃文档高效十倍。

**TypeScript / JavaScript**
- [TypeScript 官方文档](https://www.typescriptlang.org/docs/) —— 含中文,概念查阅
- [MDN Web Docs](https://developer.mozilla.org/zh-CN/) —— JS / Web 百科,权威
- [javascript.info(中文)](https://zh.javascript.info/) —— JS 系统教程

**Git**
- [Pro Git(中文)](https://git-scm.com/book/zh/v2) —— 权威书,查阅
- [Learn Git Branching](https://learngitbranching.js.org/?locale=zh_CN) —— 可视化交互练习,强推

**软件工程 / 方法论**
- [以信息为核心的 Claude Code AI Native 开发经验](../reference/以信息为核心的Claude%20code%20AI%20native开发经验_v1.md) —— **我们的方法论母本**
- [Conventional Commits(中文)](https://www.conventionalcommits.org/zh-hans/) —— 提交信息规范

**AI 辅助开发**
- [Claude Code 文档](https://docs.claude.com/en/docs/claude-code) —— 怎么把 AI 助手用对
- 核心心法见 [engineering-with-ai.md](./engineering-with-ai.md) —— 比任何工具文档都重要

> 外部链接自行判断时效性;失效了让 AI 助手找替代。

## 四、给 AI 的说明(grounding 用)

当 AI 助手在本仓库工作时:

1. **先读** 项目根 `CLAUDE.md` + 本索引,建立全局认知。
2. 回答项目相关问题时,grounding 顺序:**CONTEXT(术语)→ workflow / branching / code-review(规则)→ adr(决策)→ 本索引(找资料)**。
3. 不确定就**读对应文档**,不要凭空答(防幻觉)。
4. 零基础成员问问题时,**优先教而不是替写**(见 [engineering-with-ai](./engineering-with-ai.md))。

## 五、怎么贡献(沉淀纪律)

藏经阁活不活,看大家往里写不写。**学到东西就落盘:**

| 时机 | 写到哪 |
|------|--------|
| 踩坑、半小时才搞懂 | `docs/gotchas/` |
| 反复用的好模式 | `docs/patterns/` |
| 阶段 / 任务做完 | `docs/retro/`(复盘) |
| 架构决策 | `docs/adr/` |
| 解释清术语 | 根 `CONTEXT.md` |

> 宁可粗糙也别不写。**没落盘的知识 = 不存在的知识。**

## 六、和 Lens 产品的关系

团队里有"零基础但会 vibe coding"的成员。**vibe coding 不带判断 = Lens 要解决的问题本身**。用藏经阁 + 工程纪律把团队拉起来,就是 Lens 理念的 dogfooding——**我们怎么建 Lens,就怎么学会工程。**
