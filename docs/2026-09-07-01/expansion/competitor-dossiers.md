# 八类代表项目：具体如何改变LLM的工作条件

本轮重点为Metis、Reasonix、OpenCode、oh-my-openagent、Headroom、Aider、Codex、Claude Code。前七项检查固定版本源码，最后一项使用官方公开资料。Headroom是上下文组件，oh-my-openagent是依附/适配已有Harness的增强层，不当作八个同构CLI排名。每个证据ID在 [源码索引](code-evidence.md) 中有完整GitHub commit permalink和行号，片段保存在 [code-evidence.json](code-evidence.json)。

## 1. Wholiver/metis：把执行功能外置到Host

**版本/栈（Observed-code）**：`decb315`，package 1.1.15；TypeScript/Node，vendor中的metis-agent-core/metis-ai，SQLite MemoryCoordinator，CLI/SDK等接口。当前已明显不同于分享对话描述的旧working-memory字段。

**真实路径**：`AgentSession` 从ResourceLoader获取工具、Skill、Agent、规则和Memory overview → 构造InstructionStack → `WorkflowRuntime.freeze` 固定模型、messages、工具与dispatcher → 执行工具 → 写workflow checkpoint与Memory checkpoint → 下一次组装输入。M01/M02/M07。

**提升机制一：当前状态重建。** `_appendWorkflowCheckpoint`提取当前目标、workflowPlan、recentTurn，MemoryCoordinator排队提炼/整理；下一输入通过`getMemoryOverview`回注。它不是只在数据库里保存memory而没人读。M01/M02/M05。Host可以承担“我做到哪、什么值得记住”的部分负担，预期改善长任务连续性；代价是抽取错误、过时知识、额外模型调用和同步SQLite成本。

**提升机制二：强执行与验收纪律。** `PerformanceRuntime`维护gate frontier，检查证据所属gate和角色，要求实现者、reviewer、verifier等具有独立身份；某些gate要求已有review/verification且没有live subagent。`AgentSession`在Build入口实际检查performance_gate能力，并启动/steer该Runtime，非仅UI。M02/M04。它把“模型说完成”变成Host验证的状态迁移，但独立agent身份不保证独立推理错误；证据文本也不天然是真实测试结果。

**提升机制三：结构化Context。** `findCutPoint`允许在user/assistant边界切分，不在toolResult处切，默认保留近期token段；避免因大工具轮就丢掉调用配对。M03。比较Lens按message截断，这是清晰可迁移的协议保真机制。

**提升机制四：Child结果交付。** 运行状态设置pause；结果被序列化交付，在发送一份完成结果前release pause，并显式允许主Agent根据其余子任务决定继续或等待。M06。不能把当前版本描述成“所有Child结束前主Agent绝对不工作”。

**不宜照搬**：对所有任务强制一串G0–G7 gate与多个审查者，可能让强模型小任务付出过多流程成本；Memory fallback提取和类别启发式也需要质量评估。更合适的是用户可选择的任务级scaffold强度，而非默认把Lens变成固定SOP执行器。

**Lens映射**：现有Plan/Executive主要是存储/diagnostics；应把来源化状态用于实际输入，把显式验收用于有限、可中止的反馈回路。保留“用户要求为权威”，不把模型提炼的Memory升级为新的要求。

## 2. DeepSeek-Reasonix：协议保真与证据驱动的持续执行

**版本/栈**：`401fca4`；Go 1.26/toolchain 1.26.6，多Provider abstraction、持久conversation/projection与工具执行体系。当前不能再概括为只支持DeepSeek。

**路径**：`ContextManager.Prepare` → 可见projection → Provider normalization → Context/Provider hooks → `freezeProviderRequest` → sampling recovery → clean terminal commit → Tool round → Evidence/Progress/Readiness → next request。R01/R02/R03/R04/R08。

**协议增强**：冻结消息、工具顺序、Temperature、ResponseFormat以及ThinkingBlocks/ResponsesItems等；重试不重新吸收活动状态。run_loop只在clean terminal后把reasoning/signature/items和tool calls提交，截断工具参数有专门处理。R02/R03。与Lens只持久化普通text/tool相比，这是还原底层模型原生工作状态；它主要恢复本来可用却可能被通用封装损坏的能力。

**进度增强**：ProgressTracker以new read、新命令、新失败、mutation等receipt计算增量；2/4/6个zero-gain round分别触发nudge/pivot/stop或replan。当前Goal scope下第6次要求replan并重置epoch，非Goal scope下可能要求最终答复。R04/R05。避免“成功运行同一工具却没有新知识”，比单纯64步限制更贴近执行能力。

**关键反例**：当前连续超过6个look-only round会把新读的gain也归零。这对需要广泛只读调查的任务可能误报；修改文件得高分也不等于接近用户目标。不要把其手写权重当通用的“知识增益函数”。Lens应先观察，再按任务类别启用，而非直接复制2/4/6。

**验收增强**：`finalReadinessCheckFor`检查最近write之后是否有对应成功project check、未完成todo与obligation，并有Plan/禁止测试/loop-guard等分支。R06。这种“验证必须新于最后修改”的新鲜度语义，是Lens可以直接学习的关键能力。

**缓存与工具经济性**：cache lineage key包含workspace/session/model，排除timestamp/message count/projection hash。R07。稳定request降低偶然cache miss；但Provider的缓存单位、TTL和调度仍决定实际命中，Host key本身不是缓存命中保证。

**不宜照搬**：多层guard、arbiter、recovery、hook之间的状态组合很复杂；过强完成门禁可能形成新循环。Lens更适合先做最小的来源化EvidenceView、一次有效策略转向和用户可控预算。

## 3. OpenCode：通用模型适配的真实收益与成本

**版本/栈**：`ecbc6cc`，package 1.18.29；TypeScript/Bun/Effect、AI SDK、多Provider、MCP/LSP/Skill、session/part数据模型。

**路径**：SessionPrompt组装Agent/规则/工具 → SystemPrompt选择model prompt → ProviderTransform编码messages/options → model stream → Processor保存parts/工具结果 → prune/compaction → 下一输入。O01–O04以及对应session模块。

**实际适配**：system.provider为GPT/Codex、Gemini、Claude、Kimi等选专用prompt，DeepSeek仍走default分支；transform对DeepSeek assistant reasoning与interleaved字段实际处理，且将reasoning_content放回compatible Provider options。O01/O02。它既不是“完全没有DeepSeek适配”，也没有源码证据足以证明“有default prompt所以变笨”。

**Context策略**：prune跳过受保护工具，对较旧的completed tool part做标记；压缩请求包含工具call描述和旧结果标记。O03。相较Lens直接切messages，更接近以结构化part为单元。但被保存的完整历史、投影标记和实际发出内容仍应分别评估，不能只说“有summary”。

**缓存**：transform里确实构造各Provider的cacheControl选项，和Lens `hintsApplied=false`不同。O04。是否由具体模型选用及真实cache命中仍需wire/usage验证，不把所有Provider统称显式breakpoint缓存。

**Lens值得学的东西**：Provider policy是“原生协议、内容形态、工具风格、采样参数、Context策略”的组合，不只是把model string替换进请求。先保存协议对象，再按目标模型编译；fallback不能盲目复用另一模型的opaque reasoning。

**要验证的争议**：同DeepSeek snapshot、同effort实际映射、工具权限、上下文预算、任务与重试上限，分别跑Lens/OpenCode/Reasonix；拆分prompt适配、reasoning roundtrip和工具反馈的单独效应。主观体验可以提出问题，不能替代该实验。

## 4. oh-my-openagent：可插拔的行为与工具增强

**版本/栈**：`a470d3d`，5.0.0-beta.48；TypeScript/Bun monorepo，rules/delegate/hashline/memory等core包，omo-opencode/omo-codex等Adapter。仓库当前没有旧`src/`根布局。

**路径**：Adapter创建enabled hooks → session事件触发continuation → 重新读取todo/活动背景任务/取消状态 → 生成remaining-tasks消息 → dispatchInternalPrompt → 底层Harness下一轮执行。P01/P02/P06。

**能力收益假设**：模型提前结束时，Host提醒未完成todo，使它有额外机会完成工作。当前实现有cancel/recovery/已交还parent/背景任务/stop guard/冷却与去重检查，并非“永远再发continue”。这种授权边界值得保留，否则增强自主性会变成违背停止意图。

**工具接口增强**：hashline把read输出变为行号+短锚点，编辑校验锚点，错位时返回局部上下文和新引用。P03/P04。可减少LLM重复抄写长old_string、定位行号和处理空白的负担，属于SWE-agent论文讨论的ACI方向。

**默认与反例**：hashline_edit默认false（P05）；本机直接执行其纯函数发现`const value = 12;`与`const value = 14;`在同一行都产生`HX`，validator接受后一内容对应的旧引用。短hash不是抗碰撞版本合同，更不是权限边界。若Lens试用此设计，应保留完整版本/内容比对，并在可选工具里比较真实edit成功率，不给已有字面量合同强加未请求的hash要求。

**不宜照搬**：大量Hook可以增强单个环节，也会造成互相注入、重复continue、难解释的执行行为。Lens先提供几个显式、有顺序和数据合同的扩展点，不追求相同Hook数量。

## 5. Headroom：压缩必须连接可恢复读取

**版本/栈**：`e67b3c8`，0.37.0；Python+Rust/maturin、tokenizer、typed内容压缩、SDK/proxy。它优化请求和回注，不替代完整Agent Runtime。

**路径**：ContentRouter按code/JSON/search/log/text选处理器 → CompressionStore保留原内容/metadata → 压缩结果加handle → CCRToolInjector暴露headroom_retrieve → CCRResponseHandler识别请求、取回内容并调用后续模型 → 返回结果。H02/H03/H04/H06。Proxy确实组装injector与handler，后者受配置开关控制；并非只有一个孤立检索函数。

**能力意义**：能把稀疏有用信息从大量日志/JSON中提出来，又给模型取回未展示部分的机会。与Lens把>64KiB正文置null而没有模型读取工具相比，差异是整条“压缩—寻址—读取—推理”回路，而不只是压缩算法。

**边界**：压缩后的视图仍是有损的。原文在store不等于模型一定会检索；TTL/eviction、scope、marker存续、混合client tool调用、最大retrieve轮数都会限制恢复。H04对CCR+普通client tools混合输出选择交给客户端，不伪造普通工具结果，这是重要责任边界。

**两个不能照搬的假设**：CacheAligner当前detector-only，不自动改system（H01）；CompressionStore把从未retrieve便被evict的对象记为“compression success”（H05），只是一种弱反馈。模型可能不知道缺证据，仍自信答错。Lens应把retrieval行为和任务验收联结，而不是用retrieve少证明质量高。

**Lens路线**：先给现有Artifact提供模型侧preview+范围读取，不立即引入整套Headroom proxy或ML压缩器；原始日志/JSON/代码按类型保留不同证据，用户约束、协议state、异常栈关键行和verifier失败不得静默概括掉。

## 6. Aider：高信息密度的编码接口与修复反馈

**版本/栈**：`5dc9490`；Python、tree-sitter解析、NetworkX图排名、LLM Provider与多种coder/edit format。

**检索路径**：`RepoMap.get_repo_map` → 定义/引用tags → file graph与个性化PageRank → 排名分配到symbols → 二分挑选可容纳的tag集合 → 渲染repo map进入模型。A01/A02。它替LLM承担第一轮“代码在哪、谁依赖谁”的缩小搜索空间工作；不会让LLM直接猜符号索引。

**反馈路径**：`Coder.run_one`循环send_message → apply_updates → lint/test → 错误进入reflected_message → 下一模型调用；有max_reflections上限。A03/A04。auto_lint=true，auto_test=false；错误修复还受确认控制。这个收益来自外部编译/测试反馈，不是泛泛地叫模型“再想一遍”。

**思考与编辑分离**：ArchitectCoder让architect产出方案，再选择editor_model/edit format，清空editor的cur/done messages，使用方案执行编辑。A05。可把难规划交给强模型，把机械编辑交给适合格式的模型；但方案缺信息时editor会失明，第二次调用也有成本。不是所有任务都值得双模型。

**Lens路线**：repo map做可选Capability/索引，返回候选符号和源码出处；Verifier普通结果进入同一Call事实链。根据任务规模激活architect/editor，不为小编辑多加一步模型。

## 7. Codex：typed history和模型原生执行界面

**版本/栈**：`c977cc0`；公开Rust/Tokio代码，typed Responses items、异步tool runtime、Context history和Compaction。公开源码不是服务端模型实现，本报告不声称审计了Codex全部产品。

**路径**：session/turn组织sampling和follow-up → history.for_prompt归一化 → Provider client → stream event/tool dispatch → tool output envelope → 回到sampling；`History.normalize_history`实际调用ensure_call_outputs_present、remove_orphan_outputs和不支持媒体的转换。C01/C02/C06。缺失输出时明确生成aborted，不是让tool协议处于不完整状态。

**模型状态**：History具有ResponseItem::Reasoning(encrypted_content)，其token计算也区别过去reasoning与当前输入。C03。官方部署文档另明确保留reasoning.encrypted_content、assistant phase、正确的Responses机制。它展示的不是“更多reasoning文本”，而是原生推理续接的数据合同。

**工具错误与并行**：ToolCallRuntime区分Fatal和可返回给模型的failure_response，保留advertise该工具的StepContext，依据tool_supports_parallel调度，并记录timing/tracing。C04。与Lens所有权相似，但错误回注/原生内容更完整；不能凭Rust或async就说更快。

**Compaction**：有initial context reinjection的显式策略，区分中途compaction后summary位置与后续完整重注入。C05。真正应借鉴的是压缩后重建模型所需规则/上下文，而不是只保存一句摘要。

**Lens路线**：Profile要约束内容编码与stop/continuation语义；保留public typed协议边界，避免把SDK返回的信息一律降成string。Native compaction/hosted工具只在Provider合同成立时启用。

## 8. Claude Code：渐进披露与按任务隔离上下文

**证据边界**：本次使用官方Skill/Memory/Context Engineering/Advanced Tool Use资料及上一轮的官方产品说明，没有把私有完整Runtime当作已读取源码。官方工程测评与当前Lens实测不是同一个基准。

**上下文来源**：常驻基础规则/必要说明；Skill先暴露description，再按匹配加载body；项目/目录规则与Memory有加载范围，长历史通过compaction、笔记和独立subagent上下文处理。不是把全部工具、所有规则、所有记忆永久塞入system。

**工具发现与程序化组合**：官方Tool Search资料明确defer_loading、搜到后展开schema；PTC把过滤/循环/聚合放在程序环境，减少中间结果占用模型窗口；Tool Use Examples补足Schema表达不了的调用习惯。需要区分平台可选特性和Claude Code特定版本默认接线。

**能力证据**：Anthropic报告在自己的大工具库MCP评测中，Tool Search提高部分模型的准确率；这是直接的“Context配置能影响任务表现”证据，但不是所有工具场景都增益的保证，更不能复制数字到Lens。详见[文献证据](research-evidence.md)。

**Lens路线**：按需加载内容、模型友好的工具样例、可恢复结果处理、独立调查者返回压缩证据。不要从“Claude Code体验好”反推一个通用巨大system prompt就是诀窍；模型、权限、工具、训练与工作流都可能是混杂因素。

## 总体比较

这些系统分别优化：Metis的执行纪律、Reasonix的协议与证据状态、OpenCode的多模型适配、OMO的行为/工具插件、Headroom的Context信息密度、Aider的代码导航与外部纠错、Codex的原生内容与生命周期、Claude生态的渐进披露。没有一个项目的源码数量或功能列表能替代同任务成功率比较。

Lens可保留其SQLite事实、Call/Result与资源Claim骨架，把上述机制接成“模型确实能消费的证据”，无需同时变成这八种产品。
