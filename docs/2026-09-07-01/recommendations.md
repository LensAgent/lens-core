# 改进路线与取舍

以下为 **Recommendation**，不是已完成修复。S约局部改动，M跨少数模块，L跨合同/状态链，XL需要新执行系统；不是工期承诺。实施前应把本报告复现转为用户同意维护的最小回归用例，不顺手恢复整套历史测试。

## 优先实施的十项

| 顺序 | 问题与证据 | Proposed design / 模块 | 预期收益 | 风险与复杂度 | 优先级 |
|---|---|---|---|---|---|
| R1 | H02/H08：工具失败不可见，大正文仅Artifact | 在 `contracts/model` / `store.yieldResults` 定义统一可见Result，含 outcome/error/uncertainty/preview；增加 read_artifact 分段检索，复用ArtifactStore | 恢复自纠错与证据可读性；减少无效重复工具 | token略增；preview需UTF-8及JSON语义；M | P0 |
| R2 | H01/H05：projection/compaction拆协议、摘要源丢信息 | ContextEngine先建立完整tool单元和来源映射；summary取Full Context明确前缀，保留段整组复制；统一fork边界 | 长上下文、工具密集任务不因Harness损失协议与约束 | 旧Context编辑/fork语义要明确；L | P0 |
| R3 | H03/H04/H07：结束/失败/取消分叉 | AgentRuntime消费end reason；Store统一Step异常终结事务，处理待派发Call、已完成Result、uncertainty ledger；length标不完整而非成功 | 避免假完成、孤立Call和副作用遗忘 | 不可擅自重试未知副作用；L | P0 |
| R4 | Profile承诺超过ModelMessage | typed content parts/opaque reasoning metadata、response schema与Provider能力验证；unsupported fail clearly | 释放模型原生推理、多模态与结构化输出 | 各Provider语义不同，不可跨Provider搬运opaque状态；L | P0/P1 |
| R5 | H06：同步平方处理、EventLog全库复制 | 投影一次规划/最后校验；有效工作集SQL查询；disabled cache fast path；日志增量+checkpoint+有界队列 | 消除秒级event-loop停顿、磁盘/内存放大 | 估算缓存失效与日志重建格式变化；M/L | P1 |
| R6 | M01/M02：model无预算/限制，等待占资源 | 实例model admission、provider semaphore、Retry-After/backoff、Run time/token/request上限；waiter不占执行slot | 控制成本与并发，缩短故障恢复时间 | 不降低用户可控性；禁止静默重试工具；M | P1 |
| R7 | Executive只是诊断，没有效果基线 | 30–50任务配对eval；仅用户显式verification配置可驱动gate；Verifier结果作为普通Result回注 | 能判断是否“更会完成任务”，减少假完成 | 测试开销/过拟合；不由模型新增用户意图；M | P1 |
| R8 | Child input/消息/结果聚合有限 | 明确full/current boundary，compact保留尾部，覆盖parent/sibling消息语义；显式join、返回可用摘要 | 提升delegation输入质量与主Context信噪比 | 隐式等待/无限派生/共享写冲突；L | P1 |
| R9 | M03/M06：主要内部路径不可见 | model TTFT/stream/end、context阶段、SQL、claim wait、tool execute、compaction/auto-review usage spans；SSE drain背压 | 性能可归因，成本与失败可审计 | 避免记录敏感正文；metrics cardinality有界；M | P1 |
| R10 | 无预算化repo context与可见working memory | 通过Capability提供符号/依赖repo map、artifact检索；用户约束/计划/证据以来源版本进入工作集 | 降低探索回合，提高压缩后连续性 | stale retrieval、记忆污染；保持可见可删除；M | P1/P2 |

## 如果只能做三项

选择 **R1 完整工具反馈、R2 协议安全的 Context、R3 统一执行终结**。这三项直指当前已经复现的能力损失：模型看不到失败、上下文破坏、错误成功或遗留副作用。先让现有模型与工具可靠协作，再谈更多推理预算和Agent数量。这是三个交付主题，不是声称三个小PR可以完成全部工作。

验收应明确：失败工具下一轮能看到错误与可恢复信息；所有裁剪/压缩/fork输入工具协议完整且保留最新目标；任何终结路径都没有属于终态Step的孤立QUEUED Call，并且已发生/未知副作用可被下一轮看见。小型prompt修补不能替代这三项。

如果实际部署已开启EventLog或经常触发Collapse，R5应与R1并行提升到紧急性能修复；这是基于可观测触发条件的调整，不是要求所有用户先优化未触发路径。

## P2：架构与运维

先修LSP初始化失败清理/idle上限/stderr drain，MCP增量限流与生态兼容，startup blocker恢复，purge持久清理清单；收紧关键Store返回类型。给Profile的声明逐项增加真实consumer或删除承诺。Cache hints只有Provider wire和usage都可验证后再启用，不把metadata plan当收益。

扩展只新增少量明确边界，例如 tool completion observation、Context来源注入、用户声明的Verifier。插件不能绕过Policy/Claim/Result。OS sandbox归Executor/部署，依据命令权限的真实威胁模型实现。

## P3：高级能力

在任务eval稳定后实验adaptive routing、并行检索、独立review、动态tool schema、语义记忆与computer-use。每次只改变一个机制或明确的组合，按相同成本比较。多代理并非默认最佳：短任务会多付调度、上下文复制与模型token成本；模型越强，固定的过度planning流程越可能拖慢它。

## 不建议的大重构

不重写全部Kernel、不以更换Node/Bun或增加线程池代替算法修正、不建设第二套event-sourced事实层、不把可见Memory改成隐藏权威、不为通用产品标签加入与单用户编码任务无关的企业功能。Lens最值得发展的差异化是“用户可编辑、可追溯、执行可信的Agent工作台”。
