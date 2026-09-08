# 能力提升的研究证据与可迁移边界

这份清单回答“为什么值得实验”，不提供Lens已经提升多少的承诺。论文材料本次读取原始arXiv摘要，未复现或完整审计论文全部实验；报告数字属于 **Reported-study**。源码机制与本地确定性实验另列，不能混成一个证据等级。

## 一、与Harness能力最相关的11篇研究

| 工作与一手链接 | 验证/研究的机制 | 能支持的判断 | 不能推广的结论 |
|---|---|---|---|
| [ReAct](https://arxiv.org/abs/2210.03629) | 推理与环境行动交替 | 外部观察有助于减少纯语言推理的幻觉/错误传播 | 任意ReAct loop都优秀；也不能把特定环境结果当编码成功率 |
| [SWE-agent](https://arxiv.org/abs/2405.15793) | 专门为LM设计Agent-Computer Interface | 文件导航、编辑、工具反馈的界面能改变Agent任务表现 | 某一种hash/patch格式对所有模型都最佳 |
| [Reflexion](https://arxiv.org/abs/2303.11366) | 任务反馈→语言反思→episodic memory→后续尝试 | 不改权重也能利用试错经验影响下一次决策 | 一次模型输出便学到可靠长期规则；不同试验预算的pass@1直接可比 |
| [Self-Refine](https://arxiv.org/abs/2303.17651) | 同模型生成、反馈、修正 | 某些任务可以通过迭代改进输出 | 自评一定知道自己哪里错，更多轮次一定更强 |
| [Self-correction limits](https://arxiv.org/abs/2310.01798) | 无外部反馈的intrinsic self-correction | 推理任务自纠错可能无效甚至变差 | 不能因此否定带编译/测试反馈的修复，二者条件不同 |
| [LLMCompiler](https://arxiv.org/abs/2312.04511) | planner→task fetching→并行executor | 显式依赖与并行function orchestration能改善某些任务的延迟/成本/准确性 | 给所有任务预编译固定DAG；动态问题也适合无replan静态计划 |
| [Lost in the Middle](https://arxiv.org/abs/2307.03172) | 信息位置与长上下文利用 | 窗口容量不等于可靠召回，输入组织需要任务评估 | 老模型的位置曲线可直接套用2026所有模型 |
| [Test-time compute](https://arxiv.org/abs/2408.03314) | verifier搜索和按难度分配计算 | 不同难度适合不同推理/搜索预算，统一best-of-N不一定高效 | 论文FLOPs收益等于API美元收益；或14倍模型关系可跨任务照搬 |
| [ACE](https://arxiv.org/abs/2510.04618) | 增量playbook生成、反思、整理 | Context adaptation可保留策略/经验，避免不断摘要的brevity bias | 任意“memory表+summary”就是ACE；在线更新天然可信 |
| [GEPA](https://arxiv.org/abs/2507.19457) | 从trace反思生成/测试prompt候选，Pareto组合 | 离线Harness指令优化有系统方法，可学习有用规则 | 把held-out任务用于选择后仍称盲测；未经评估在线改system |
| [RLM](https://arxiv.org/abs/2512.24601) | 长prompt作为外部环境，程序化访问、分解、递归局部调用 | 为超窗口任务提供新求解方式，而非只压缩历史 | 论文后训练RLM-Qwen分支的收益属于纯Harness无权重改变 |

摘要快照与原始网页hash：[sources/index.json](sources/index.json)。没有使用分享聊天中无法独立核实的未来论文名称来支撑建议。

## 二、少量量化结果如何正确引用

**Reported-study**：LLMCompiler摘要报告其任务集相对ReAct至多3.7×延迟加速、6.7×成本节省、约9%准确性提升；它说明编排有潜力，不代表Lens部署后有相同收益。Self-Refine摘要约20% absolute平均改进涉及特定七类任务与早期模型，不能当当代强模型默认增益。SWE-agent的12.5% SWE-bench、87.7% HumanEvalFix是当时系统结果，不是仅ACI单一变化的已审计效应。本报告不拿这些数字给Lens打分。

RLM摘要将若干长上下文任务中的推理时方案与compaction/CodeAct等作比较，同时另有后训练分支。两组结果必须分开；这里只借鉴不改变模型权重的外部上下文求解范式。ACE/GEPA的收益也必须连同任务、反馈、搜索成本和评测切分理解。

## 三、Provider官方证据

### DeepSeek：原生协议会决定模型能否继续工作

[Thinking Mode](https://api-docs.deepseek.com/guides/thinking_mode) 当前明确：带tools参数的后续请求需要完整回传历史reasoning_content，包括没有调用工具的轮次；不带tools时该字段可忽略。还明确部分采样参数在thinking mode无效，effort请求值会映射到实际档位。**Observed-doc**。这支持Lens需要模型协议profile与wire验收，不支持“所有Provider都必须回传明文思维”。

[Context Caching](https://api-docs.deepseek.com/guides/kv_cache) 说明Provider缓存语义；它与Host缓存键、压缩对象store、semantic response cache不能混淆。某条消息更改是否失去cache应按实际wire与usage判断。

### Anthropic：工具发现和程序化组合有实际平台测评

[Advanced tool use](https://www.anthropic.com/engineering/advanced-tool-use) 将Tool Search、PTC、Tool Use Examples分开。官方报告其大工具库MCP评测里Opus 4准确率49%→74%、Opus 4.5为79.5%→88.1%，并报告工具定义相关token显著减少。**Reported-vendor**，不是独立复现，也不是所有任务总token都降低85%。正确含义是：减少无关Schema干扰可能同时改善成本和选择准确率，值得在Lens有大量工具时复测。

[Effective context engineering](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents) 讨论渐进披露、compaction、structured notes、subagents。它提供工程方法，不保证任何自写summary保持语义。对应官方[Skills](https://code.claude.com/docs/en/skills)与[Memory](https://code.claude.com/docs/en/memory)有加载时机和内容边界，不能只学目录名。

### OpenAI：原生内容与成本前沿

[API deployment checklist](https://developers.openai.com/api/docs/guides/deployment-checklist) 明确列出Responses、reasoning effort、assistant phase、tool search、PTC、原生工具、compaction、prompt_cache_key、encrypted reasoning、image detail等影响维度。建议迁移时先保留模型角色和有效effort，用代表任务比较success、latency与各类token及successful-task成本。

本次通过OpenAI Docs检索后读取原页并保存 [快照](sources/openai-deployment.md)。没有执行其中模型请求示例，也未因此更改Lens配置。Claude Code私有完整实现和OpenAI服务端均不在本次源码审计范围。

## 四、证据强弱的实用排序

在Lens的同模型、同任务、同预算held-out A/B > Lens真实任务轨迹与外部验收 > 可复现机制实验 > 固定版本源码链路 > 官方限定场景评测 > 官方功能说明 > 项目README/演示 > 分享聊天或预测。

这不是说源码必须低于任何一次demo；任务分布、实验控制、样本量和可重复性仍需判断。我们已经拿到源码与机制层证据，但没有越级声称真实LLM质量结果。
