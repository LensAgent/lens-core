# 缺失能力与必要性

> **2026-09-08 扩展**：[竞品深读、26 项能力缺口与 LLM 能力增强方案](expansion/README.md)。新增固定版本源码证据、机制实验和真实任务评估设计。

这不是“先进 Harness 应该有的所有功能”的采购清单。Lens 当前最值得建设的是让已有执行链可靠地产生任务证据。严重缺陷见 [module-review](module-review.md)，本文件讨论增量能力。

| 能力 | 当前证据/缺口 | 模型任务价值 | Core 归属 | 难度 / 优先级 |
|---|---|---|---|---|
| 协议完整的消息表示 | `contracts/model.ts` 无 reasoning metadata/多模态 part/结构化输出配置 | 保留原生能力，减少错误请求 | 是，Provider lowering 在 Adapter | L / P0 |
| Artifact 预算化检索 | 只有 HTTP download，无模型 read_artifact | 大文件、日志、图片工具结果才能继续利用 | 是，内容处理在 Adapter | M / P0 |
| 统一非正常终结 | cancel/Policy/stream failure 与 Recovery 不一致 | 避免重复副作用与漏结果 | 是 | M / P0 |
| 可恢复执行 checkpoint | SQL 能保留状态，恢复策略是终结而非 continuation | 长任务宕机后减少人工重建 | 是，必须区分已提交 Call 与待执行工作 | L / P1 |
| 任务级时间/成本/请求预算 | 固定 64 Step，仅 Call 并发限制 | 防 runaway、按复杂度分配推理量 | 是；用户可调 | M / P1 |
| Provider rate-limit admission | 无 model semaphore、Retry-After/backoff | 多 Agent 可用性、成本与吞吐 | 是，共享实例层 | M / P1 |
| 明确验收的 verifier | executive.verification 仅 diagnostics | 提升完成真实性，支持修复-复测 | 小 core gate + 用户定义 Capability | M / P1 |
| 可见 working memory 与 retrieval | Context 历史/summary 有；无跨任务检索器/版本化记忆消费 | 保留约束与证据，降低重复搜索 | 检索工具可扩展；引用和失效语义在 Core | M / P1 |
| 编码型 repo context | 基础 read/glob/grep/LSP；无预算化符号/依赖地图 | 降低探索回合与无关 token | Capability/外部索引服务，非 Store 内置 | M / P1 |
| 专门化子代理与聚合 | 统一 Child runtime 已有；无 join/依赖图/自动结果摘要消费 | 并行检索、独立验证、限制主上下文污染 | Runtime 协议少量支持，策略可选 | L / P1 |
| Evals 与回归语料 | package scripts 没有 task-success eval，现阶段无常驻测试套件 | 决定新机制是否实际改善效果 | 开发基础设施 | M / P1 |
| 标准流 tracing 与成本明细 | 有 HTTP logs、Attempt 总 token；无模型 TTFT/工具等待/摘要成本 | 定位失败与投入产出 | 是，metadata-only | M / P1 |
| 声明式 hooks | 无通用 before/after tool/context extension pipeline | 测试回注、外部规则与观测接入 | 先少数只读/显式可写 hook，避免权限旁路 | M / P2 |
| OS 级隔离 | Executor 普通进程和路径检查不限制命令的全部副作用 | 授权后仍能约束命令读写和网络 | Executor/部署，不应塞入 Core | L / P2；取决于部署信任模型 |
| adaptive routing / inference-time scaling | 仅固定 fallback 和 effort | 按任务难度升级模型、独立复核 | 可选 policy，不默认多模型 | L / P3 |
| computer-use / 原生托管工具 | Core ModelMessage 和目录没有完整链路 | 对 GUI/视觉任务价值高，普通编码不必优先 | Provider/Capability Adapter | L / P3 |
| episodic / semantic memory | 无 embedding/RAG 实现 | 多会话任务潜在有益，污染与过时风险大 | 显式可见、可删检索 Capability | L / P3 |

## 不建议现在加入的机制

**Recommendation**：不先加任意代码执行的插件 Runtime、不创建第二套状态机或全局锁、不把向量库当强制依赖、不自动引入隐藏长期记忆、不把每个任务都变成多 Agent + reflection + verifier。当前 Result/Context 错误会被这些层放大。单用户用途也不需要先做多租户 RBAC/企业 SSO。

工具语义正确、可观察的执行证据、预算和用户控制，比一份很长的 system prompt 更接近 Lens 当前的核心需求。`update_plan` 可以保留简单清单，先不把它升级为自造复杂 DAG 框架；只有真实任务需要 dependency-aware execution 时再扩大。
