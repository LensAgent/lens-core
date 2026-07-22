# Lens

> **AI + 软件系统工程** —— 把工程纪律写进软件层，人驾驭、AI 执行，全程透明。

**lens-core** 是 Lens 的 headless 后端核心。它实现 Agent loop、History/Window/Effective Context、Plan、权限、MCP/tool/function、Skill、subagent、Compression、事件和历史；provider 只提供 LLM 调用。前端（webui / tui / gui，含移动端）另立，通过 control API 使用核心能力。

> ⚠️ **Pre-alpha · 全局设计期。** Phase 0 的 Harness、HTTP/SSE adapter 和 Demo CLI 已合入 `dev` 并完成自动化功能验证；发布闭环仍等待输入校验与工具 dispatch 的双人专项 review。全局产品模型、完整事件 envelope、权限和持久化仍在设计中。

## 我是……（快速入口）

| 目的 | 从这里开始 |
|---|---|
| 了解产品 | [VISION](./docs/VISION.md) |
| 找文档位置 | [文档地图](./docs/README.md) |
| 新人 / 第一次来 | [藏经阁 · onboarding](./docs/knowledge/onboarding.md) |
| 查术语和当前模型 | [CONTEXT.md](./CONTEXT.md) |
| 查架构和对象 | [架构总览](./docs/architecture.md) · [领域模型](./docs/domain-model.md) |
| 查控制能力 | [Control API](./docs/control-api.md) · [事件模型](./docs/event-model.md) · [Provider/Runtime](./docs/provider-runtime.md) |
| 查信息视图 / 压缩 | [History、Window、Effective Context 与 Compression](./docs/context-control.md) |
| 查权限 / 风险 | [权限模型](./docs/permissions.md) |
| 查 Plan / subagent | [Plan](./docs/plan.md) · [Subagent](./docs/subagents.md) |
| 参与开发 | [工作流](./docs/workflow.md) · [分支](./docs/branching.md) · [代码审查](./docs/code-review.md) |
| 查学习资料 | [藏经阁总索引](./docs/knowledge/README.md) |
| 查未决项 | [OPEN-DECISIONS](./docs/OPEN-DECISIONS.md) |
| AI 助手 | [AGENTS.md](./AGENTS.md) / [CLAUDE.md](./CLAUDE.md) |

## 两大支柱

**1. 驾驭工程（Engineering Mastery）** —— 人作为工程师驾驭整个软件工程过程；AI 是执行器，在工程纪律之内运作。纪律不靠人脑或外部流程维持，而是**写进软件层**：Agent 产出并维护构想、ADR、DoD、决策日志和追溯链。

**2. 透明（Transparency）** —— 信息生命周期对用户全程可见：AI 用了什么上下文、做了什么决策、为什么。Lens 让用户看到 History、Window、每次 LLM 实际收到的 Effective Context、Compression、LLM 流、Call/Result、权限判断、Plan、subagent、事件和最终影响。原始事实保留，Owner revision 产生新版本，不覆盖历史。

> 透明是**看得见**，驾驭工程是**管得住**——两者一体两面，共同对抗 AI 黑盒与失控。

## 为什么做 Lens

AI 协作的瓶颈不是写代码，而是**有效上下文的质与量**与**信息断层导致的返工**。Claude Code / OpenCode 已暴露工具调用与扩展思考，但既不暴露“喂给模型的上下文”本身，也不把软件工程纪律内建为能力。**Lens 补这两层。**

**给谁用**：1–5 人小团队与个人开发者——想用 AI 大幅降本、但不让它接管判断权的人。

## 产品边界

- 首版是通用 Agent 核心，优先验证 Coding 任务。
- 本地优先、全量开源，许可证为 MIT。
- 面向个人与 1–5 人、经验混合的小团队；首版每个运行实例由单一 Owner 控制，多用户共享实例不在首版范围。
- 后端使用 TypeScript，支持 Windows / Linux / macOS。
- Node 与 Bun 为首等 runtime；默认包管理器为 pnpm，构建方向为 tsup。
- 首版通过本机 HTTP control API 交付，不在本仓库内置 UI。
- 不训练模型；多 provider 只负责 LLM 调用，执行控制权属于 Lens。

## 技术栈

| | 后端核心 = 本仓库 | 前端（另立） |
|---|---|---|
| 语言 | TypeScript | 待定 |
| 平台 | Windows / Linux / macOS | Windows / Linux / macOS / Android / iOS |
| 形态 | headless Agent 引擎 | webui / tui / gui |
| 运行时 / 打包 / 测试 | 产品级方案待全局设计；Phase 0 使用 Node.js LTS、pnpm、ESM、tsc、tsx、Vitest | — |

## 项目文档

| 类别 | 文档 | 内容 |
|------|------|------|
| 产品 | [VISION](./docs/VISION.md) | 产品与设计意图、领域骨架、范围、场景、验收和决策映射 |
| 设计 | [Phase 0 Harness 计划](./docs/design/phase-0-harness_v5.md) | Harness 循环、HTTP/SSE 协议、错误恢复、Demo CLI 和测试 DoD |
| 架构 | [架构总览](./docs/architecture.md) · [领域模型](./docs/domain-model.md) | 全局边界与对象关系 |
| 文档 | [文档地图](./docs/README.md) | canonical、专题、决策、参考和历史文档的职责边界 |
| 控制 | [Control API](./docs/control-api.md) · [事件模型](./docs/event-model.md) · [Provider/Runtime](./docs/provider-runtime.md) | 长期 headless 控制与事件方向 |
| 规范 | [开发工作流](./docs/workflow.md) | 六阶段、人机分工、团队运行 |
| 规范 | [分支管理](./docs/branching.md) | GitFlow 变体、验证门、hotfix |
| 规范 | [代码审查](./docs/code-review.md) | 两级 review、AI 预审 + 人签字 |
| 知识 | [藏经阁](./docs/knowledge/README.md) | 团队知识库总索引 |
| 知识 | [术语表](./CONTEXT.md) | 领域语言精确定义 |
| 决策 | [架构决策](./docs/adr/) | ADR 索引 |
| 决策 | [待决事项](./docs/OPEN-DECISIONS.md) | 推迟的决策 + 重访触发 |

## Phase 0

Phase 0 是一个可运行的最小纵切，用于验证模型–工具循环、错误恢复以及 HTTP 命令/查询 + SSE 事件闭环。它只实现 Run-scoped API，不包含 Conversation、Project、Task、Thread、Agent、审批、SQLite 持久化或远程访问。

运行 Demo：

```bash
pnpm demo -- "hello lens"
pnpm --silent demo -- --json "hello lens"
```

Phase 0 使用精简的 `protocolVersion: "0.1"` 事件 envelope；它是探索性兼容产物，并非严格按当前 Lens 方法论完成的首条产品纵切。Phase 0 的缺失能力和简化边界不应干扰全局设计，也不应被误读为首条验收纵切的产品约束。

## 当前路线

1. 完成领域模型、事件模型、Control API 和权限边界。
2. 先用一条“单 Agent、多文件 bugfix＋测试＋权限 Wait＋SQLite 持久事件回放”Coding 纵切验证核心控制闭环。
3. 在单 Agent 纵切稳定后，加入 subagent review 和父子结果交接，验证多 Agent 控制闭环。
4. 以专项场景补齐中断、修订、重放、压缩、权限和跨平台边界。

## 当前阶段

```text
项目启动 ✅ → 构想打磨 ✅ → 全局设计 ⏳ → Phase 0 纵切 ✅ → 完整 Agent 能力 ⬜
```

Phase 0 已完成代码整合和功能验证；在双人专项 review 完成前保持 provisional。全局事件模型、权限管线、持久化和多 Agent 能力继续按全局设计推进。

## 许可证

MIT。完整条款见 [LICENSE](./LICENSE)。
