# Lens

一个把"软件系统工程"内建于软件层的透明编程 Agent。AI 执行,人驾驭,全程透明。

## Language

**Lens**:
产品名。一个以信息为核心的透明编程 Agent,= **后端核心 + 多形态前端**。两大支柱:驾驭工程 + 透明。
_Avoid_: the agent / the tool(指代产品时统一用 Lens)

**lens-core**:
Lens 的**后端核心**(本仓库)。TS,跨平台 Windows / Linux / macOS,headless Agent 引擎——产出透明信息(上下文流、决策、追溯),供前端消费。
_Avoid_: backend、服务端(指代本仓库 / 后端核心时用 lens-core)

**Harness**:
驱动一次模型–工具协作循环的 lens-core 核心概念。
_Avoid_: server、Agent server(服务边界不等同于循环核心)

**Run**:
一次从任务输入开始，到终止状态结束的 Lens 执行尝试。
_Avoid_: request、session(它们可能只描述通信或模型上下文)

**Conversation（对话）**:
未来面向用户的连续交互容器,可包含多个 Run,但不等同于一次执行。
_Avoid_: 会话、Session(可能指模型上下文或通信状态)

**Canonical Event**:
描述 Run 生命周期或中间结果、可以按顺序回放的统一事件记录。
_Avoid_: log(普通日志不一定属于 Run 的可回放事实)

**Context(上下文)**:
喂给模型的全部信息——文件、检索结果、对话历史、系统提示等。AI 协作的瓶颈(有效上下文的质与量)。
_Avoid_: 输入、prompt(Context 指模型可见的全部信息;prompt 多指单轮指令)

**驾驭工程(Engineering Mastery)**:
人作为工程师**驾驭**整个软件工程过程并保留决策权;AI 作为执行器在工程纪律之内运作。区别于"AI 替代工程师"或"AI 辅助写代码"——人管判断与决策,AI 管执行。
_Avoid_: AI 主导工程、自动化工程(强调人是驾驭者,不是被驾驭者)

**软件层实现软件工程(Software-layer Engineering)**:
把软件系统工程的纪律(需求 / 设计 / 决策 / 验证 / 追溯 / 复盘)作为软件的一等能力**内建于软件**,而非靠人脑或外部流程维持。Agent 产出并维护工程产物,使工程过程可执行、可验证、可追溯。
_Avoid_: 文档驱动开发(强调纪律是软件能力,不是文档堆砌)

**藏经阁(Team Knowledge Base)**:
团队知识库的代号。以 Markdown 文档库为骨干,沉淀显性知识(onboarding / ADR / 复盘 / 模式 / 踩坑),供人查阅与 AI grounding。位于 `docs/knowledge/`。
_Avoid_: wiki、知识站(强调它是仓库内、版本化的文档库,不是外部 wiki)

## Relationships

- **驾驭工程** 落地的手段是 **软件层实现软件工程**:纪律被写进软件,人才能驾驭而非被 AI 牵着走。
- **透明** 与 **驾驭工程** 一体两面:透明 = 看得见,驾驭 = 管得住。
- 一次任务中,**Context** 的质量决定 AI 输出质量;**软件层工程** 决定输出是否扎实、可追溯。
- **Harness** 驱动一个 **Run**;一个 Run 产出有序的 **Canonical Events**;客户端消费这些事件。
- 一个 **Conversation** 可包含多个 **Run**;一个 **Run** 最多属于一个 Conversation。
- 不同 Run 默认不共享 **Context**;未来若需要连续上下文,应通过显式 Context 选择定义。

## Flagged ambiguities

- **「透明 / Transparency」** 有三种候选头条含义(信息流可见 / 执行前请示 / 决策可审计可回滚),另有「驾驭工程」作为上位框架候选,头条未定。详见 [docs/OPEN-DECISIONS.md](./docs/OPEN-DECISIONS.md)。
- **「驾驭工程 / 软件层软件工程」** 当前为方向性定义,精确定义随全局设计细化。
- **「Harness」与「server」** 曾被混用;本阶段约定 Harness 指模型–工具循环核心,server 指承载它并对外通信的进程边界。
- **「Conversation」的公开 API 与跨 Run Context 选择方式** 尚未确定;当前只固定其与 Run 的领域关系,详见 [docs/OPEN-DECISIONS.md](./docs/OPEN-DECISIONS.md)。
