# Lens Harness 深度研究报告

**阅读导航**：[阅读指引和摘要](reading-guide.md) · [研究文件列表](research-files.md)。首次阅读或选择专题时从这里开始。

> **未来设计（2026-09-08）**：[能力路线、目标合同与竞争策略](future-design/README.md)。已导入后续研究 ZIP，并在 Node24 复核关键机制；提出 18 个工作包和 8 类能力增益实验。

> **2026-09-08 扩展**：[竞品深读、26 项能力缺口与 LLM 能力增强方案](expansion/README.md)。新增固定版本源码证据、机制实验和真实任务评估设计。

研究日期：2026-09-07。代码基线：`3b974c47f84ca154e748b9ee02b62ee2384ddbbe`。研究范围为当前 `lens-core` 源码、合同、Schema、配置、执行链与隔离实验；生产代码未修改。研究方法来自独立文件《Lens Harness 深度研究任务.md》。

**结论：Lens 已经是一个有实质能力、值得继续发展的持久化 Agent Runtime，但目前还不能称为优秀的一流 Harness，也没有充分发挥底层模型能力。** 它最强的是可检查的执行事实与用户可编辑 Context；主要瓶颈则发生在模型与这些事实之间：Context 会破坏工具协议，工具错误与大输出无法完整回到模型，异常终结和模型结束语义不一致。下一步应先保证信息保真与执行闭环，再增加智能策略。

本报告标记：**Observed**＝代码/实验直接证明；**Inferred**＝依据真实链路判断；**Hypothesis**＝待进一步验证；**Recommendation**＝改进方案。评分与产品定位属于研究判断，不是客观排行榜。

## 1. 当前到底是什么

**Observed**：已完成实际的 `HTTP → Pending/Run → AgentRuntime → ContextEngine → AI SDK → Call/Policy/Scheduler → Adapter → Result/Yield → 下一模型请求` 回路。48个src TypeScript文件约8,981行，核心是单SQLite、明确的Run/Step/Attempt/Call/Result对象、多Project/Workspace、Root/Child共用Runtime，以及独立gRPC Executor。

本次用真实AI SDK、模拟HTTP Provider、SQLite和system_echo跑通两轮；模拟Executor下完整Core实际ready=200。它已超过API wrapper/tool-calling framework阶段，最适合定位为 **单用户、可编辑、可追溯的通用Agent Runtime，带编码工具链**。距离成熟coding harness还缺稳定协议、工具证据回注、验证闭环和运行预算；距离production platform还缺长期/跨平台/真实服务验收及资源治理。

[实际架构图](architecture.html) · [架构分析](architecture.md) · [调用链](runtime-flow.md) · [完整能力矩阵](harness-capability-matrix.md)

## 2. 最重要的问题

| 级别 | 问题 | 证据与实际影响 |
|---|---|---|
| High | H01 Context投影/Compaction拆开工具协议 | `context.ts::prepareSource`、`store.ts::compactContext`；复现孤立tool result，可能被Provider拒绝 |
| High | H02 工具失败元数据未回注 | `store.ts::yieldResults`；DB的ENOENT下一请求不可见，模型失去纠错依据 |
| High | H03 忽略模型结束原因、丢reasoning状态 | `agent.ts::#sample`、`contracts/model.ts`；length/filter受控流仍Run success，thinking只SSE |
| High | H04 Policy拒绝留下半批Call | `agent.ts::#materializeCalls`；Run failed但前一Call仍QUEUED，已复现 |
| High | H05 摘要和fork输入不完整 | `#summarize`、`createSubagent`；摘要用已投影文本，full fork排除当前OPEN目标，compact fork无近期复制 |
| High（条件触发） | H06 同步平方处理与全库日志写放大 | Collapse 1,000×1KiB约9.33秒；EventLog开启后150条2KiB输入生成约80MiB日志 |
| High | H07 cancel与异常结束缺统一副作用账本 | `cancelAgent/finishStep/recover`；主动取消后和后续Recovery均无ledger，已复现 |
| High（长输出任务） | H08 大输出存Artifact却无模型检索工具 | `normalizeOutput`在64KiB以上content置null；HTTP能读不等于模型能读 |
| Medium | Model并发、预算、超时和内部观测不足 | Scheduler只限Call；没有model admission/成本上限；agent-ops无内部record调用 |
| Medium | 声明能力未兑现及资源边界缺口 | Profile语义/cache hints/Executive多为metadata；MCP整读后限额、SSE无socket背压、LSP生命周期有限 |

详细文件/函数、触发条件、反例和修复方向见 [模块审查](module-review.md)。没有把未实测的泄漏、任意权限绕过或跨平台失败写成已确认Critical问题。

## 3. 是否发挥了模型能力

**Inferred**：相较无工具单次API，Lens通过执行、迭代、持久上下文与子代理放大了模型的任务范围；相较正确实现的现代Harness，它又丢失了模型完成复杂任务所需的信息与反馈。因此“具有amplification机制”和“充分释放模型”不是同一结论。

最大损失不在默认prompt过长。默认prompt只有一句，缺的是：工具错误完整性、模型协议连续性、长上下文保真、可取回的大结果，以及可靠的完成判定。修复这些后，context prioritization、repo map、显式working memory、选择性delegation、verifier和按预算routing都有潜力，但本次**未测真实模型任务成功率，不能宣称提升百分比**。

[模型能力分析与Raw/Lens/Improved配对实验设计](model-capability-analysis.md)。Harness改变任务条件与反馈，不改变基础模型的intrinsic能力。

## 4. 已有功能与缺失能力

**Observed**：Skill全文注入、MCP tools分页/elicitation、PTC hosted bridge、工具并行、持久Plan、Compaction都真实存在，不能一律说是空壳。另一方面，Profile reasoning/structured output语义缺consumer，cache hints不发到wire，Executive只写diagnostics，Plan表不进入稳定工作集，slash参数链故障，full/compact fork不满足直觉上的完整继承。

优先缺口是typed model parts/原生输出合同、Artifact检索、可靠异常终结、Provider/Run预算、明确Verifier、任务eval、模型/工具内部tracing和来源化工作集。Memory/规划/并发不是越多越好：先保证已有工具结果和上下文可靠，再按任务评测增加机制。

[无效或有限功能清单](implemented-but-ineffective.md) · [能力缺口的价值/难度/Core归属](missing-capabilities.md)

## 5. 性能与资源是否合理

**Observed（本机Windows/Node受控实验）**：

| 指标 | 实测 | 必须保留的边界 |
|---|---:|---|
| 新进程加载host源码+tsx | wall 1.05–1.35秒 | 不是compiled production完整冷启动 |
| 模块已加载后Core启动至ready | 284ms | 1次；模拟Executor；无真实模型请求 |
| 零模型延迟、磁盘SQLite文本回合 | p50 14.2ms，p95 28.6ms | 30轮，wake至终态，含测试轮询 |
| 一次即时工具+下轮模型闭环 | p50 61.1ms，p95 75.9ms | 模型替身，无远程工具时间 |
| 正常Context 10/100/1,000×1KiB | 0.43/2.08/22.02ms | prepareSource，不含source SQL读取 |
| 单独Collapse，1,000×1KiB | 9.33秒 | 压力配置，不是默认每轮；500项profile阻塞timer2.8秒 |
| 新进程仅导入host RSS | 133–137MiB | 含SDK/框架/tsx，不是活跃多Agent值 |
| EventLog enabled，150次入队 | 约80MiB日志；heap净增约63.5MiB | fsync=false，默认关闭；净差不是长期泄漏率 |
| 12个独立工作，Call并发1/4 | 296/74ms，实测最大并发1/4 | 证明是真并行，不是模型任务吞吐测试 |

**Inferred**：短任务默认路径的本地开销可接受，通常不是模型秒级延迟的主因；但长Context与enabled EventLog有严重放大路径，不能称性能成熟。RAM基线对Node多SDK后端不异常，现有证据却不足以保证多Agent/LSP/慢SSE客户端资源有界。20次完成调用仍保留20个Scheduler abort listener是已确认问题；长时OS thread/fd/socket泄漏率未测。

[性能分析](performance.md) · [资源分析](resource-usage.md) · [benchmark与原始数据](benchmarks/README.md)

## 6. 相比先进Harness

**Observed（官方资料）/Inferred（差距）**：Codex在typed item、resume/steer/background terminal、并发与OS sandbox控制上更完整；Claude Code把上下文获取、执行、验证、规则/记忆/子代理隔离连接得更直接；OpenCode给出实用角色与可调steps；Aider有预算repo map和lint/test回注；LangGraph有明确checkpointer与跨thread store；PydanticAI有output schema/validator、UsageLimits和运行/队列并发限制。Lens在这些实际闭环上落后，而不只是少几个工具名。

Lens值得保留的相对强项是：**统一的持久Call/Result与Policy、用户可编辑Canonical Context、Root/Child统一实体、全实例资源Claim、Executor自有文件历史**。这些相对薄SDK集成是有价值的产品化设计；对成熟对手的绝对领先尚无实证。四层投影、metadata Cache/Executive当前不能算领先点。

[六个系统的逐项比较、一手引用与覆盖边界](competitor-comparison.md)。没有同条件横向性能/成功率数据，不给虚构排名。

## 7. 最值得做的十项与三项

**Recommendation，按优先顺序**：

1. R1：完整Result错误/不确定性回注，加Artifact预算化读取。
2. R2：按完整工具协议单元构造、裁剪、压缩和fork Context。
3. R3：统一正常、不完整、拒绝、失败、取消的终结与副作用账本。
4. R4：typed model parts、reasoning state、结构化输出与Provider能力验证。
5. R5：去除Collapse重复估算与EventLog全库复制，缩小每轮工作集。
6. R6：Provider并发/重试退避与Run时间、token、请求预算。
7. R7：建立任务eval与用户显式Verifier完成闭环。
8. R8：修正Child输入、广播、join与结果聚合。
9. R9：接通内部tracing/usage、SSE背压和资源观测。
10. R10：预算repo map、检索与来源化可见working memory。

**只能做三项：R1、R2、R3。** 先让模型得到正确证据和合法上下文，并让执行结果可信。这比立刻增加Memory数据库、planning层或更多子代理更可能改善当前任务表现。若部署已启用EventLog或常触发Collapse，R5应作为紧急性能修复并行推进。

完整设计、收益、风险、S/M/L/XL复杂度和P0–P3路线见 [recommendations.md](recommendations.md)。

## 8. 分维度评分

标尺：3＝有明显能力断点；5＝可用但可靠性/验证有限；7＝较成熟且关键路径有持续验证；9＝多场景、长期与比较证据充分。分数为研究判断；整体不是机械平均。

| Dimension | Score /10 | 依据 |
|---|---:|---|
| Architecture | 6 | 事实/执行边界有价值；宽Document与三大协调模块集中 |
| Agent Runtime | 5 | 真多轮/Child；结束语义、Policy异常与固定64步限制 |
| Context Engineering | 3 | 有丰富控制，协议/摘要/fork保真存在已复现缺陷 |
| Tool System | 5 | AJV/Claim/Result完整骨架；错误与Artifact回注断点 |
| Model Capability Utilization | 4 | effort/PTC部分利用；reasoning/多模态/结构化不足 |
| Reliability | 4 | SQLite/CAS/Recovery有价值；取消和半批Call不一致 |
| Performance | 5 | 短路径毫秒级；条件触发平方热点达到秒级 |
| Resource Efficiency | 5 | 默认基线可接受；日志/监听器/LSP/背压限制 |
| Extensibility | 5 | Skill/MCP/LSP已接通；通用hooks与Provider高级语义有限 |
| Observability | 3 | HTTP与Attempt metadata；model/call关键成本未接入 |
| Developer Experience | 5 | 丰富控制面；配置假承诺、缺持续task eval |
| Overall Harness Maturity | 4.5 | 可研究和使用的Runtime，尚未稳定且充分释放模型能力 |

## 9. 验证范围与下一阶段

已完成13个命名限制/缺陷复现、真实AI SDK两轮wire、完整host smoke、Context/tool/history/EventLog benchmark、Inspector CPU profile、Scheduler并发验证、源码与证据索引，以及六个代表系统官方资料比较。数字不代表13个独立bug，多个用例覆盖同一机制。

未执行真实模型A/B、真实PTC/MCP/LSP/远程Executor全链路、长时压力、Linux/macOS/Bun、跨Harness同机比较。没有通过现有静态检查就认定设计正确；本研究复现本身也不等于完整质量保障。

达到一流Harness的路径是：**协议与副作用正确性 → 明确任务验收与预算 → 真实模型配对eval → 长时/故障/多平台验证 → 用证据挑选检索、Memory、routing与delegation策略**。Lens的核心机会是把“用户可控的执行事实”转化为模型真正可用、可验证的信息，而不是继续堆叠只有名义的高级层。

过程材料：[repository map](research-notes/repository-map.md)、[调用链笔记](research-notes/call-chain-notes.md)、[实验说明](experiments/README.md)、[验证记录](research-notes/verification.md)。
