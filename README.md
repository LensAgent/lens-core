# Lens

> **AI + 软件系统工程** —— 把工程纪律写进软件层,人驾驭、AI 执行,全程透明。

**lens-core** 是 Lens 产品的**后端核心**(对标 Claude Code / opencode 的内核)——跨平台的编程 Agent 引擎。它不只生成代码,而是把**软件系统工程的纪律**(构想 / 设计 / 决策 / 验证 / 追溯 / 复盘)作为软件的一等能力内建,让工程过程**可执行、可验证、可追溯**——由人保留驾驭与决策权,AI 负责执行,全程对用户透明。

> ⚠️ **Pre-alpha · 设计期。** 仓库刚启动,已有完整文档与流程规范,尚无可运行代码。

## 我是……(快速入口)

| 你是 | 从这里开始 |
|------|----------|
| 👀 想了解产品是什么 | [构想文档](./docs/vision.md) |
| 🚀 新人 / 第一次来 | [藏经阁 · onboarding](./docs/knowledge/onboarding.md) |
| 🤝 想贡献代码 | [开发工作流](./docs/workflow.md) · [代码审查](./docs/code-review.md) · [分支管理](./docs/branching.md) |
| 🤖 AI 助手 | [CLAUDE.md](./CLAUDE.md) |
| 🔍 找资料 / 学习资源 | [藏经阁总索引](./docs/knowledge/README.md) |

## 两大支柱

**1. 驾驭工程(Engineering Mastery)** —— 人作为工程师驾驭整个软件工程过程;AI 是执行器,在工程纪律之内运作。纪律不靠人脑或外部流程维持,而是**写进软件层**:Agent 产出并维护构想、ADR、DoD、决策日志、追溯链。

**2. 透明(Transparency)** —— 信息生命周期对用户全程可见:AI 用了什么上下文、做了什么决策、为什么。头条维度原型验证后确定,见 [Open Decisions](./docs/OPEN-DECISIONS.md)。

> 透明是**看得见**,驾驭工程是**管得住**——两者一体两面,共同对抗 AI 黑盒与失控。

## 为什么做 Lens

AI 协作的瓶颈不是写代码,而是**有效上下文的质与量**与**信息断层导致的返工**(详见[方法论母本](./docs/reference/以信息为核心的Claude%20code%20AI%20native开发经验_v1.md))。Claude Code / opencode 已暴露工具调用与思考,但既不暴露"喂给模型的上下文"本身,也不把软件工程纪律内建为能力。**Lens 补这两层。**

**给谁用**:1–5 人小团队与个人开发者——想用 AI 大幅降本、但不让它接管判断权的人。

## 技术栈

| | 后端核心 = 本仓库 | 前端(另立) |
|---|---|---|
| 语言 | TypeScript | 待定 |
| 平台 | Windows / Linux / macOS | Windows / Linux / macOS / Android / iOS |
| 形态 | headless Agent 引擎 | webui / tui / gui |
| 运行时 / 打包 / 测试 | 待全局设计,见 [Open Decisions](./docs/OPEN-DECISIONS.md) | — |

## 项目文档

| 类别 | 文档 | 内容 |
|------|------|------|
| 产品 | [构想文档](./docs/vision.md) | 目标 / 范围 / 场景 / 验收 / 风险 |
| 设计 | [Phase 0 Harness 计划](./docs/design/phase-0-harness_v4.md) | Harness 循环、HTTP/SSE 协议、错误恢复、Demo CLI 和测试 DoD |
| 规范 | [开发工作流](./docs/workflow.md) | 六阶段、人机分工、团队运行 |
| 规范 | [分支管理](./docs/branching.md) | GitFlow 变体、验证门、hotfix |
| 规范 | [代码审查](./docs/code-review.md) | 两级 review、AI 预审 + 人签字 |
| 知识 | [藏经阁](./docs/knowledge/README.md) | 团队知识库总索引 |
| 知识 | [术语表](./CONTEXT.md) | 领域语言精确定义 |
| 决策 | [架构决策](./docs/adr/) | ADR 索引 |
| 决策 | [待决事项](./docs/OPEN-DECISIONS.md) | 推迟的决策 + 重访触发 |

## 当前阶段

```
项目启动 ✅ → 构想打磨 ⏳ → 全局设计 ⬜ → 分阶段设计 ⬜ → 实现 ⬜
```

下一步:先按 [Phase 0 Harness 计划](./docs/design/phase-0-harness_v4.md) 完成设计审阅,再进入工具链与实现任务。

## 许可证

以**MIT**许可证开源。
