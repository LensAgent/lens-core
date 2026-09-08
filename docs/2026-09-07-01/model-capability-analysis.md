# Harness 如何放大或限制模型能力

> **2026-09-08 扩展**：[竞品深读、26 项能力缺口与 LLM 能力增强方案](expansion/README.md)。新增固定版本源码证据、机制实验和真实任务评估设计。

## 判断

**Inferred**：与纯文本单次 API 调用相比，Lens 通过工具、持久 Context、迭代和 Child Agent 扩大了可完成任务的范围；与正确保留模型协议、提供完整工具反馈的现代 Harness 相比，它又在多个关键边界丢失信息。当前更准确的描述是“有放大能力的执行底座，但尚未充分释放模型能力”。本次没有真实模型任务成功率对照，不能给出降低或提高多少百分比。

## Prompt

**Observed**：`profile.ts` 默认 system prompt 只有一句；ContextEngine 额外注入加载的 Skill、agent Override 和历史 system 信息；Gateway 再把所有 system 提到 instructions。没有默认超长 prompt 的证据。缺的是任务环境、工具检索入口、失败处理、Artifact 获取、验证习惯等稳定而简洁的高价值信息。技能全文会持续进入 system，未按当前相关性管理；应先测所加载的真实 Skill token 占比，不能仅凭支持 Skill 就认为有 context engineering。

**Recommendation**：用少量、可版本化、模型相关的指令固定工具与验证协议。保留用户约束，不替用户新增验收标准。不要用更长 prompt 掩盖 runtime 错误。

## Context 与工具反馈

**Observed**：H01/H02/H05/H08 已分别证明协议裁剪错误、错误元数据丢失、摘要/fork 输入缺口和大输出转 Artifact。**Inferred**：这些故障直接减少模型可用信息，是比“模型够不够聪明”更靠前的瓶颈。失败反馈完整后，模型才有依据选择 alternative path；大输出可分段读取后，才能做定位和验证。

当前模型输入不读取 `agent_plans` 或独立 Memory store。计划主要靠工具结果留在历史里，Compaction 一旦丢掉，持久 Plan 表不会自动把它补回来。建议以“目标/约束/当前计划/已验证证据/未完成事项”的可见工作集进入 Context，并绑定来源版本；自动检索不得把历史意见升级成新用户要求。

## Agent Loop

**Observed**：64 次硬限制；没有工具就终结，不消费 end reason；executive.verification 不 gate；工具分区等全部终态后才 Yield。**Inferred**：复杂任务可能过早停下、把被截断回答当完成；但模型可以在工具循环里自行 planning/replanning，并非只能单次 completion。

**Recommendation**：让正常完成、输出不完整、需要用户输入、预算耗尽和不可恢复错误成为不同结果。用户明确配置 verifier 时，以实际 Result 证据决定是否完成；失败后只把检查结果送回模型，不强制无限“反思”。

## Provider 特性

| 特性 | 当前利用情况 | 后果 |
|---|---|---|
| reasoning effort | 按 Adapter 映射字符串，真实两轮 compatible 请求已发送 | 是有作用的配置；尚未验证所有 Provider 的模型级允许值 |
| reasoning continuity | SSE text 有，opaque item/signature 没有 | 不能忠实支持要求 round-trip 的协议 |
| structured output | Profile 声明 supported，但无 ModelRequest schema | 无类型化终答、output validator/retry |
| cached input | Provider 可能自动命中；Lens 不发提示、不记录细分 usage | 优化与核算无法证实 |
| multimodal | ModelMessage 文本化；MCP 图片只存 Artifact | 视觉/音频工具反馈不进入模型能力链 |
| native tools / computer use | hosted PTC 是专门例外；其他没有通用 lowering | 多 Provider 统一层目前偏向最低公共文本/tool 集合 |
| parallel tool calls | 保留 ordinal，分区和 Scheduler 真并行 | 已有 amplification；MCP 每 server write claim、kernel 全局能力键会压缩并发 |

## 可证伪的能力提升实验设计

本次 mock experiments 验证的是机制，**不是模型能力 benchmark**。真实 A/B 应固定模型版本、采样配置、初始仓库、工具权限、输出预算和同一任务集合。

| 组 | 条件 | 目的 |
|---|---|---|
| Raw | 直接 Provider API，同一工具定义和最小 loop，保留协议/错误；另列纯文本单次调用 | 区分模型基础能力与工具访问收益，不让 Raw 因没工具天然输 |
| Lens | 当前 commit、相同工具/权限/预算 | 建立实际成功率与成本基线 |
| Improved | 每次只改变一项：Result envelope、整组 Context、verifier 或 retrieval | 测单机制收益与交互，不把模型升级混入 Harness 改进 |

建议 30–50 个固定任务：文件定位、跨文件修复、长错误日志、压缩后继续、工具失败改路、被取消后恢复、双子代理调查；每任务至少 3 次配对重复。机器可判验收（测试通过/目标 diff/文件事实），盲评只补主观质量。记录 success、false-completion、重复副作用、输入/输出/cache token、成本、模型等待、Harness CPU、p50/p95 wall time。给出 paired bootstrap 区间，不只报最好样本。

初期假设排序：完整错误反馈与 Artifact retrieval > 无损协议/约束保留 > 明确 verifier > 预算化检索 > 选择性 delegation > 自动 routing。后两项更可能以更多 token 换表现，必须对同成本比较。

Harness 不改变底层模型的 intrinsic reasoning 能力；它改变模型在有限窗口、工具信息、时间和验证反馈下能够实现的任务表现。不能把工具失败导致的错误归因于模型，也不能把更多模型调用直接称为更聪明。
