# 阅读指引和摘要

更新日期：2026-09-08。本文说明本次 Lens Harness 研究的文档关系、主要结论和阅读顺序。完整路径与文件用途见 [研究文件列表](research-files.md)；[README.md](README.md) 继续作为研究总入口。

## 一、先知道四组材料各自回答什么

| 材料 | 核心问题 | 阅读入口 | 证据性质 |
|---|---|---|---|
| 第一轮：现状与机制审计 | Lens 实际实现了什么，哪里有问题？ | [原始总报告](README.md) | 当前源码、真实调用链、隔离复现、模拟 Provider wire、benchmark/profiling |
| 第二轮：竞品与能力扩展 | 其他 Harness 怎样帮助模型，Lens 缺什么？ | [扩展报告](expansion/README.md) | 7 个固定版本开源项目、Claude 官方资料、42 段源码、26 项能力缺口、7 条机制实验 |
| 外部后续研究包 | 单模块分析还遗漏了什么组合问题？ | 本地原始包位置见 [文件列表](research-files.md)；可直接读 [本机复核](future-design/evidence-review.md) | 来源权限、取消四格消融、等待占槽、Result 再截断、合成评测基础 |
| 第三轮：未来设计与竞争路线 | Lens 应做哪些功能，怎样形成竞争力？ | [未来设计总报告](future-design/README.md) | 导入包的 Node24 复核、18 个工作包、目标合同、竞争策略、8 类前沿实验；功能设计尚未实施 |

它们是递进关系。第一轮描述当前行为；第二轮建立参考机制；外部研究与本机复核补充跨层证据；第三轮据此提出未来方案。最后写的设计文档不能反向证明功能已存在。

## 二、推荐阅读路线

### 路线 A：我要决定 Lens 下一步做什么

1. [未来设计总报告](future-design/README.md)：先掌握定位、三个优先工作流和竞争场景。
2. [竞争定位](future-design/competitive-position.md)：明确跟谁比、在哪些任务上比、怎样证明优势。
3. [18 个能力工作包](future-design/capability-roadmap.md)：查看功能范围、复杂度、依赖、接受标准和暂缓事项。
4. [目标设计与合同](future-design/design-contracts.md)：理解 Store、Context、Provider、工具、验证和 Executor 的责任边界。
5. [前沿能力实验](future-design/frontier-experiments.md)：探索超越修复缺陷后的能力空间及反例。

这是当前最推荐的主线。遇到想核实的结论，再回到下面的证据路线，不必先读完全部采集脚本和 JSON。

### 路线 B：我要判断现有代码是否值得信任

1. [原始总报告](README.md)：成熟度、重要问题、性能量级与紧急优先级。
2. [实际调用链](runtime-flow.md) 和 [架构分析](architecture.md)：建立真实系统模型；需要图示时打开 [交互架构图](architecture.html)。
3. [模块审查](module-review.md) 和 [存在但无效的功能](implemented-but-ineffective.md)：定位实现缺口与执行消费者。
4. [实验说明](experiments/README.md)、[性能](performance.md)、[资源占用](resource-usage.md)：判断结论来自什么输入与环境。
5. [新增证据复核](future-design/evidence-review.md)：查看后续跨模块反例和本机重跑边界。

### 路线 C：我要研究如何提升 LLM 任务表现

1. [竞品深读](expansion/competitor-dossiers.md)：看具体源码机制、默认开关与不宜照搬的地方。
2. [26 项能力地图](expansion/capability-atlas.md)：看当前缺口、作用、代价和验收。
3. [模型能力增强方案](expansion/amplification-design.md)：理解工作集、检索、验证、搜索和 Memory 的作用链。
4. [论文与官方证据](expansion/research-evidence.md)：核对研究支持范围，尤其是无反馈自纠错、检索遗漏和多候选误选的反例。
5. [真实任务评估计划](expansion/evaluation-plan.md) 和 [前沿实验](future-design/frontier-experiments.md)：把功能设想转为可证伪的效果实验。

## 三、研究摘要

### 当前定位：有实质能力的 Runtime，尚未充分释放模型能力

**Observed**：Lens 已有真实的 `HTTP → Store → AgentRuntime → ContextEngine → ModelGateway → Call/Policy/Scheduler → Adapter → Result/Yield → 下一模型请求` 回路，具备持久状态、用户可编辑 Context、Child Runtime 和独立 Executor。

**Inferred**：其核心基础有价值，但目前最明显的瓶颈位于执行事实和模型之间：工具错误与大输出不能完整回注，Context 可破坏协议、丢失目标或提升工具来源权限，原生推理状态和结束原因处理不足；取消、终态和资源清理也有跨层缺口。[当前判断](README.md) · [新增证据](future-design/evidence-review.md)

### 能力增益：先避免损失，再增加求解手段

恢复协议、完整结果和正确终结，主要是减少 Harness 对模型能力的损失。进一步增强任务表现的机制包括：

- 可检索的原始证据和来源明确的工作集，使长任务保持目标并找回细节。
- 模型友好的代码导航、编辑与程序计算，减少定位、格式和机械操作负担。
- 真实且绑定当前候选版本的验证，使模型能够利用错误与反例修正结果。
- 按任务启用的规划、专业调查、候选搜索与可靠选择器，使额外计算产生有用探索。
- 经验证、可撤销的经验检索，帮助相似新任务少走弯路。

这些机制并非普遍有效：更多上下文会增加干扰，Memory 会过时，多 Agent 会共享错误，自我反思未必提供新信息。缓存和并发主要释放预算，不能单独证明模型“更聪明”。[机制与限制](expansion/amplification-design.md)

### 性能：短路径与压力热点应分开看

原始报告测量了 Context、工具数量、历史增长、EventLog、启动与调度等开销。后续本机复核再次确认强制 Collapse 的重复扫描增长：100/200/400 项输入累计扫描约 274 万/1,089 万/4,342 万字节。这个证据支持优化重复全量扫描，不是默认请求延迟、生产 p95 或跨竞品速度排名。[性能报告](performance.md) · [benchmark](benchmarks/README.md) · [本机复核](future-design/evidence-review.md)

### 竞争方向：优秀单 Agent，加可干预长任务

**Proposed**：Lens 应定位为“用户可干预、证据可追溯、能持续验证的多模型任务 Harness”。先在跨文件修复、长证据调查、用户中途纠正后的继续任务三类场景建立竞争资格。

潜在差异化是：用户纠正一个目标或旧事实后，系统保留有效证据、使相关旧结论/验证失效、合法续接模型，然后继续任务。现有可编辑 Context 和持久状态为此提供基础，但整条链尚未实现，也未证明优于竞品。[竞争路线](future-design/competitive-position.md)

### 优先级：两个“三项”并不冲突

| 层次 | 三项内容 | 用途 |
|---|---|---|
| 原报告 R1/R2/R3 | 完整 Result/Artifact；协议安全的 Context；终结与副作用一致性 | 当前紧急正确性修复 |
| 未来三个工作流 | 长任务不丢目标且证据可取回；当前版本验证与有限纠错；按需计算与真实效果评估 | 包含前置修复的能力建设 |

取消、终态与未知副作用是共同前置；原生 Provider 协议要提前参与 Context 设计。评测基线应在修复前冻结，但不必等待大量付费实验才修确定性缺陷。Result 与 Context、CallRuntime 与 Scheduler 等交互要联合验收。[紧急建议](recommendations.md) · [建设路线](future-design/capability-roadmap.md)

## 四、阅读时怎样判断证据强弱

| 标记或材料 | 可以说明什么 | 不能说明什么 |
|---|---|---|
| Observed / Observed-code | 命名源码路径或指定实验中的实际行为 | 所有场景、所有 Provider 和部署均如此 |
| Inferred | 有证据支撑的影响或设计判断 | 已经测得任务收益 |
| Hypothesis / Proposed / Recommendation | 值得验证的机制、尚未实现的方案 | 当前代码已经具备能力 |
| 模拟 Provider wire / 隔离模块实验 | 对应调用链、协议形状或局部机制 | 真实云模型质量、完整远程 Executor 和长期稳定性 |
| 论文摘要 / 官方评测数字 | 特定研究或厂商报告的结果与方法线索 | Lens 的实测提升百分比 |
| 原始 JSON / profiler / hash | 可复查的采集结果和版本对应关系 | 单凭文件存在就证明实验设计充分 |

本研究尚无真实模型任务成功率 A/B，因此不能宣称 Lens 已达到或超过一流 Harness。原报告分维度评分属于当时的研究判断，不是客观竞品排行榜。

## 五、版本和归档关系

- 第一轮生产基线为 `3b974c4`；研究主体提交为 `edb51c4`，任务书与路径整理为 `98e8763`。
- 第二轮竞品扩展以 `98e8763` 为 checkout 基线，交付提交为 `12eb62c`。
- 外部研究包基线为 `98e8763`；本机在 `12eb62c` 上核对五份参与复核源码一致，使用 Node24 重跑关键机制。
- 第三轮未来设计交付为 `4217e00`。以上研究没有实施所提议的生产功能。

日期目录保留不同阶段的原始证据；后续复核不覆盖先前环境的性能数字。`data/` 下的私有对话、完整上游 checkout、原始 ZIP 和运行副本仅本地保存；已提交报告与精选证据在克隆仓库后可读。所有逐文件说明见 [研究文件列表](research-files.md)。
