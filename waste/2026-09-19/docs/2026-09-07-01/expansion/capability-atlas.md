# 能力边界：Lens应补什么，补了如何增强模型

本表的“缺失”仅针对当前Lens源码；不是说所有现代Harness必须具备这些机制。状态分为：**基础已有但未闭环、缺少、声明存在未执行、可选实验**。证据参见 [项目深读](competitor-dossiers.md)、[源码索引](code-evidence.md) 和前一轮 `src/runtime`/`src/contracts` 路径。

## 一、模型可利用的信息与状态

| 能力 | Lens当前缺口 | 谁提供了可借鉴实现 | 对LLM的作用 | 默认策略/代价 | 验收 |
|---|---|---|---|---|---|
| 1 原生reasoning/typed item往返 | ModelMessage为text/tool，thinking仅SSE | Codex C01–C03、Reasonix R02/R03 | 保留跨工具推理状态，减少协议失败和重新推导 | 基础能力；按模型合同，不跨Provider搬opaque状态 | wire roundtrip、切模型负例 |
| 2 模型专属行为profile | prompt/effort有；semantics声明未执行 | OpenCode O01/O02 | 工具习惯、推理模式与输入格式匹配 | 版本化、少量profile；避免Provider名字启发式泛滥 | 同模型generic vs tuned消融 |
| 3 稳定的目标/约束工作集 | 用户消息保留，但可能被投影删掉；Executive仅count/digest | Metis M01/M02 | 减少遗忘要求和反复回读历史 | 只引用用户来源，预算化按需重注入 | 约束经过多次压缩仍可达/仍遵循 |
| 4 Plan与当前Step重建 | Plan表不进入ContextEngine | Metis WorkflowRuntime、OMO P02 | 任务进度外置，避免用上下文隐式推断“做到哪” | 非trivial任务才激活；Plan不是用户新增要求 | 编辑Plan后下轮可见，取消不恢复 |
| 5 Context按对象/类型投影 | 通用snip、summary、逐消息collapse | Headroom H02、Codex C01 | 保留异常、符号、字段关系等高价值信息 | 类型路由+fallback；压缩有损需审计 | 关键事实召回率/协议合法性 |
| 6 原始Artifact分段检索 | 存储和HTTP读取有，无模型tool | Headroom CCR H03/H04 | 模型可以主动恢复缺失上下文 | 检索要计入调用/输出预算 | handle可解析、过期显式失败、任务证据取回 |
| 7 协议单元安全压缩/fork | 普通message切片可拆tool pair | Metis M03、Codex C01/C02 | 防止工具思路被切断，维持合法输入 | 基础能力，不靠模型修坏消息 | 多tool、中断、嵌套/fork矩阵 |
| 8 预算化repo map/符号检索 | glob/grep/LSP有，无初始候选缩小 | Aider A01/A02 | 降低搜索分支数，理解跨文件依赖 | 相关性优先，不能只按全局中心性 | 文件/符号Recall@k及真实patch通过率 |
| 9 多模态证据进入模型 | 二进制仅Artifact，不转ModelMessage part | Codex、Provider原生内容合同 | 能处理截图、视觉错误、图表，而非只会保存图片 | 任务需要时激活，分辨率/预算受控 | 图像相关任务、unsupported负例 |
| 10 超窗口递归读取 | 无外部prompt环境/递归chunk查询 | RLM研究 | 用程序访问大输入，把局部推理结果组合成全局答案 | 高阶可选，递归/检索/聚合要有预算 | 跨chunk约束与遗漏错误，含小输入基线 |

## 二、行动接口与反馈

| 能力 | Lens当前缺口 | 参照 | 对LLM的作用 | 默认策略/代价 | 验收 |
|---|---|---|---|---|---|
| 11 完整tool error/uncertainty反馈 | Yield漏outcome/error字段 | Codex C04、Reasonix R03 | 提供纠错方向，区分空成功/失败/未知 | 基础能力 | 下一轮能解释真实错误、无重复副作用 |
| 12 工具用例与可修复错误 | Schema有，少任务相关示例 | Anthropic Tool Use Examples、SWE-agent | 减少猜参数、误解语义，释放推理预算 | 给易错tool小样例，勿给所有tool长文 | argument error rate、首轮有效调用率 |
| 13 版本化编辑接口 | exact string edit有，缺模型友好版本锚点 | OMO hashline、Aider edit formats | 把定位/重抄负担交给Host | 可选实验；短hash不作一致性保证 | stale read、空白、重复文本、碰撞 |
| 14 基于反馈的修复循环 | 工具可测试，但Host不连接显式检查 | Aider A03/A04、Reasonix R06 | 模型根据编译/测试/浏览器结果修正候选 | 用户声明验收；有次数/时间上限 | 修复率、误拒/误接受、禁止测试场景 |
| 15 验证新鲜度 | Executive无有效完成gate | Reasonix R06、Metis M04 | 防“修改前测试通过”被当最终证据 | 基础证据语义，不强加所有项目全测 | 修改后旧receipt失效，依赖影响域 |
| 16 Tool discovery真正闭环 | capability_search有；预算/样例/召回评估不足 | Claude Tool Search、Reasonix | 工具数量大时降低选择干扰 | 小库不强制多一轮搜索 | discovery Recall@k、selection准确率、总成本 |
| 17 程序化工具聚合/过滤 | hosted PTC bridge有，平台真实验收缺失 | Anthropic PTC、Headroom内容处理 | 由代码循环/聚合，模型只消费结论与可追溯引用 | 数学/数据/大量工具结果任务激活 | 中间结果数量、聚合正确率、权限传递 |
| 18 依赖感知DAG执行 | partition+Claim有，无依赖图 | LLMCompiler | 并发取得互不依赖的观察，减少串行推理轮 | 仅显式依赖；不从不完整tool stream猜依赖 | DAG结果正确性、关键路径、动态重规划 |

## 三、执行功能、搜索与学习

| 能力 | Lens当前缺口 | 参照 | 对LLM的作用 | 默认策略/代价 | 验收 |
|---|---|---|---|---|---|
| 19 基于证据的stagnation检测 | diagnostics有，未影响策略 | Reasonix R04/R05 | 对重复搜索/相同失败提示换路线 | 先观测；只读研究不按写入量惩罚 | 无进展识别precision、误中断率 |
| 20 授权范围内continuation | 硬64步、无显式remaining状态续接策略 | OMO P01/P02 | 对过早停止给下一次有效尝试 | 尊重用户stop/cancel；预算耗尽不能隐藏 | completion率与多余轮数共同评估 |
| 21 专门化delegation+证据聚合 | Child真执行，但fork/消息/join有限 | Metis、OMO、Claude/Codex | 不同子问题独立上下文与专长；父只看证据摘要 | 独立read-heavy任务优先 | 父上下文污染、丢失约束、聚合准确率 |
| 22 多候选search+selector | 缺少候选隔离、评估与提交选择 | test-time compute、Aider双阶段 | 提高至少一个候选正确且被选中的概率 | 难题可选；候选错误相关、selector有错 | chosen@1，不能只报oracle pass@k |
| 23 推理预算自适应 | effort固定、fallback主要处理失败 | OpenAI官方、test-time compute | 根据难度/不确定性分配更多推理或检索 | 与降低verbosity区分，保留预算上限 | 同token/同钱/同时间分别比较 |
| 24 Episodic/procedural memory | 历史/summary有，无检索、质量与失效闭环 | Metis M05、Reflexion、ACE | 已验证失败修复/工作流程在相似新任务复用 | 显式来源、过期/冲突、可删；不隐藏新权限 | 新任务transfer、stale memory误导率 |
| 25 持续上下文/策略优化 | 无离线prompt/strategy eval optimizer | ACE、GEPA | 从轨迹与结果学习更有效的指令/经验 | 离线候选→held-out评估→用户控制发布 | 数据隔离、回滚、跨模型负迁移 |
| 26 真实Harness效果评测 | 上轮有机制复现，无模型任务对照 | SWE-agent、Aider/Provider评测方法 | 判断哪些“增强”真正有效，删除无效scaffold | 核心研发能力 | 成功率/成本/干预/Pareto完整报告 |

## 四、主要是间接收益的边界

| 机制 | 为什么值得做 | 为什么不能单独称增强LLM能力 |
|---|---|---|
| Prompt/KV cache | 降低重复前缀成本与TTFT，释放更多搜索/验证预算 | 相同input/output语义下cache通常不直接改善答案；命中率可能因保留垃圾前缀而变高 |
| Sandbox / worktree | 允许安全尝试/并行候选，降低试错损害 | 没有探索+评估+选择，只有更多进程或目录 |
| MCP/ACP/A2A | 扩展工具/客户端/Agent互操作范围 | 协议本身不定义模型如何选择工具、记忆与思考 |
| Background jobs | 让长命令不阻塞交互，允许有意义的并行工作 | 没有依赖/结果消费语义就只是进程管理 |
| Tracing / telemetry | 找到失败原因并优化策略 | 可视化trace不会自动改变模型行为 |
| Rich UI / fleet control | 帮用户组织工作，提高整体工作效率 | 必须证明输入/反馈/调度改变，才能归因到LLM任务表现 |

## Lens最值得形成的能力边界

**Core必须保证**：用户来源与授权、Canonical Context、模型协议、Call/Result副作用、新鲜度引用、预算/取消、可检查的派生输入。

**可替换策略层**：context selection、memory retrieval、任务分解、replan、候选评分、scaffold强度。策略输出是提议或显式派生状态，不拥有隐藏业务事实。

**Capability/Adapter层**：repo map、AST/LSP、浏览器、Artifact读取、Verifier、Provider-native PTC/多模态、Executor隔离。

**离线研发层**：任务语料、失败分类、A/B、prompt优化和迁移验证。不能把实验中的质量阈值未经用户配置就变成产品硬约束。
