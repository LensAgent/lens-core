# 与六个代表性 Harness 的比较

> **2026-09-08 扩展**：[竞品深读、26 项能力缺口与 LLM 能力增强方案](expansion/README.md)。新增固定版本源码证据、机制实验和真实任务评估设计。

比较对象：Codex、Claude Code、OpenCode、Aider、LangGraph、PydanticAI。前四项代表用户直接使用的编码 Harness，后两项代表可编程 agent runtime。不能把 SDK 缺少默认 shell sandbox 与编码产品的缺少 sandbox 同等扣分。Lens 代码基线固定；外部材料为 2026-09-07 获取的一手文档快照，未固定外部 release，也未运行横向性能 benchmark。

## 一手资料

| 对象 | 已实际读取的来源 | 本地证据 |
|---|---|---|
| Codex | [App-server](https://learn.chatgpt.com/docs/app-server)、[Subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents)、[Approvals/security](https://learn.chatgpt.com/docs/agent-approvals-security) | `research-notes/sources/codex-*.md`，OpenAI Docs MCP获取 |
| Claude Code | [How it works](https://code.claude.com/docs/en/how-claude-code-works)、[Subagents](https://code.claude.com/docs/en/sub-agents)、[Sandbox](https://code.claude.com/docs/en/sandboxing) | `claude-loop/subagents/sandbox.txt` |
| OpenCode | [Agents](https://opencode.ai/docs/agents/)、[Permissions](https://opencode.ai/docs/permissions/) | `opencode-agents/permissions.txt` |
| Aider | [Repository map](https://aider.chat/docs/repomap.html)、[Linting and testing](https://aider.chat/docs/usage/lint-test.html) | `aider-repomap/testing.txt` |
| LangGraph | [Persistence](https://docs.langchain.com/oss/python/langgraph/persistence) | `langgraph-persistence.txt`；旧 durable-execution URL重定向到同文，不能计作第二份独立证据 |
| PydanticAI | [Agents](https://ai.pydantic.dev/agents/)、[Output](https://ai.pydantic.dev/output/) | `pydantic-agents/output.txt`，保存了示例和具体API |

[抓取状态、重定向、hash](research-notes/sources/index.json)。早期 Codex URL 403/404 与直接请求失败已记录，最终使用成功的官方 MCP 页面，不把失败页面当证据。对方产品内部源码未在本次审计，因此“Observed”只表示文档明确展示/声明，不是本地实现验收。

## Codex：完整交互协议与任务控制

**Observed（官方）**：App-server 明确 thread/start/resume/fork、turn/start/steer/interrupt/completed、history compaction、background terminal list/terminate、tokenUsage 更新；ThreadItem 包含 image/user content、reasoning、command execution、file change 等类型。安全文档把 OS sandbox 与审批策略分开；Subagents 有实例并发配置、专门角色/model/effort，并说明额外token成本与上下文隔离价值。

**Lens 差距**：模型输入的 typed content 比 Codex 的 item 协议弱，reasoning/图像缺真实回路；后台 terminal 只有同步 RPC 等待，没有可继续控制的会话工具；model并发没有对应预算。Lens 的完整持久化 Call 表和 Context 编辑粒度有自身价值，但本次不能证明比 Codex 更可靠。**值得借鉴**：先做 typed item 生命周期、显式中断与token预算，不复制所有产品表面功能。

## Claude Code：探索、行动、验证与隔离上下文

**Observed（官方）**：核心工作流明确 gather context → act → verify；CLAUDE.md/auto memory/Skill 是可解释的上下文来源；subagent 独立窗口或 fork，返回摘要，减少父上下文污染；文件 checkpoint、权限和 sandbox 分层。文档说明工具、MCP、hooks、技能和代码智能插件进入同一工作流。

**Lens 差距**：没有内建验收反馈；Skill只能工作区发现后全文注入；fork 当前目标丢失；compact fork未保留近期事实；文件型memory没有内建读取合成策略。**值得借鉴**：受控的“近期工作集 + 来源化记忆 + 结果摘要”，工具验证后再完成。无需把自动记忆做成隐藏事实或强制每任务多代理。

## OpenCode：小而实用的模式与可调迭代预算

**Observed（官方）**：有 Build/Plan primary agent、General/Explore 等subagent、隐藏compaction agent；agent可配置prompt/model/permission。`steps` 控制迭代上限；未设置时持续到模型停止或用户中断，达到上限有专门总结提示。额外配置可映射到model/provider选项。

**Lens 差距**：硬编码64次以 failed/STEP_LIMIT_EXCEEDED终止；角色只有固定schema的一组字段，Profile不少语义不消费；Plan工具是持久化列表而非模式。**值得借鉴**：用户可控步骤/成本预算与退出说明，少数用途明确的角色。没有同机实测，不能说OpenCode更快。

## Aider：编码信息密度与检查回注

**Observed（官方）**：repo map用文件依赖图排名选取符号信息，受token预算约束并随聊天动态调整；lint/test可以在修改后执行，并把错误交回模型修正。它的优势不是通用编排更多，而是高频编码工作流的闭环更直接。

**Lens 差距**：read/glob/grep/LSP依靠模型自己组织，没有预算化repo map；Result错误遗漏和Artifact-only大输出削弱最基本的修复反馈。**值得借鉴**：把repo map做成可替换Capability，将明确的lint/test verifier回注；不需要把整个语言索引器塞进Core。

## LangGraph：显式状态与恢复语义

**Observed（官方）**：checkpointer保存thread graph state，可支持interrupt、人机交互、time travel和fault tolerance；store保存跨thread应用数据。文档也明确内存checkpointer重启会丢失、持久backend选择及checkpoint增长需要retention。

**Lens 差距**：SQLite事实恢复后中断Run终结，只有Compaction失败的显式retry；无通用执行checkpoint continuation。**Lens 相对强项**：Call/Result/Policy/文件副作用是统一内建领域语义；在LangGraph通用节点中，这类语义通常需应用构建。**值得借鉴**：把checkpoint与跨任务memory分开，并明确哪些节点可重放；不让恢复默认重做工具副作用。不能仅因有SQLite就宣称与graph checkpoint等价。

## PydanticAI：类型化输出、反馈与预算

**Observed（官方）**：Agent有output_type、工具和依赖类型；NativeOutput映射Provider JSON Schema，output validator可抛ModelRetry反馈；UsageLimits限制output tokens、requests等；ConcurrencyLimit(max_running,max_queued)控制运行与队列，等待能进入tracing。文档给出实际API代码，而不只是功能名。

**Lens 差距**：structuredOutput只是Profile声明，Document字段宽泛；只有Call并发、缺model运行与队列上限、无成本控制。**值得借鉴**：响应类型进入ModelRequest、Provider capability validation、机器可读重试原因和实例预算。Lens比SDK应用默认多出用户可编辑持久Context、Call事务与Executor文件历史边界，但这不是模型表现胜出的证据。

## 维度对照

表中“未核实”是本次来源覆盖不足，不是对方不存在该能力。

| 维度 | Lens | 编码产品侧参照 | 可编程Runtime侧参照 |
|---|---|---|---|
| Agent loop | 真多步；stop reason忽略 | Claude明确验证循环；OpenCode可调steps；Codex typed turn终结 | PydanticAI验证/retry |
| Context | 可编辑历史+四级投影，有协议缺陷 | Aider预算repo map；Claude隔离Child上下文；Codex显式compaction | LangGraph thread checkpoint |
| Tool架构 | Registry/AJV/Call/Result/claims | Codex command/file item生命周期；Claude built-ins+MCP | PydanticAI函数工具/类型/validator |
| Planning | Plan表与工具历史 | OpenCode Plan模式，Codex plan通知 | 图/策略由应用定义；本次未审查LangGraph planner |
| Subagent | 真Child，无可靠自动join | Codex/Claude隔离与结果汇总；OpenCode角色 | PydanticAI多Agent能力有文档，但本次不评价调度细节 |
| Concurrency | Call级限额；model未限制 | Codex subagent并发上限 | PydanticAI运行+队列限制 |
| Memory | 显式Context/summary，没有检索 | Claude规则与可见auto memory文档 | LangGraph thread与跨thread store分离 |
| Checkpoint | 中断终结+账本，非通用resume | Codex thread resume/fork；Claude文件checkpoint | LangGraph checkpointer |
| Sandbox | Core无OS隔离，Executor普通进程 | Codex/Claude有OS隔离策略 | SDK通常由宿主承接，不能机械比较 |
| Permissions | capability政策，full_access明确 | OpenCode可按agent配置；Codex/Claude双层策略 | PydanticAI工具/输出约束不等同OS权限 |
| Observability | HTTP有；agent/call spans未接入 | Codex event/tokenUsage surfaces | PydanticAI tracing与并发等待span |
| Extensibility | Skill/MCP/LSP；无公共hooks | Claude hooks/skills/MCP；OpenCode agent配置 | PydanticAI capabilities/validators，LangGraph节点 |
| Provider支持 | 三AI SDK Adapter | OpenCode model/provider选项；Codex/Claude偏本家优化 | PydanticAI多Provider且NativeOutput有兼容说明 |
| Model专项优化 | effort/PTC有；reasoning/cache不完整 | Codex typed reasoning/image输入；Claude与自家模型紧密适配 | PydanticAI原生结构化与能力限制 |
| Coding工作流 | 基础工具+LSP+revert | Aider repo map、自动lint/test；Claude验证回路 | 通用SDK需业务层补 |
| Performance | 有本机机制实测 | 无同条件横向数据 | 无同条件横向数据 |
| Reliability | 事务骨架强，异常终结有洞 | 仅核实公开恢复/控制合同，未故障注入 | LangGraph持久checkpointer；PydanticAI类型/预算 |
| Developer experience | HTTP控制面丰富；配置语义有假承诺 | OpenCode/Claude直接工作流更完整 | PydanticAI结构化API更明确 |

## 领先、独特与取舍

**能支持的相对优势**：对比薄SDK集成，Lens把持久Call、Policy、Context revision、Result顺序和文件历史归属做成统一产品语义，用户能检查和编辑输入事实。单SQLite在单用户场景部署成本低，确定性的资源Claim比“工具默认并行”更适合共享Workspace写操作。Root/Child同实体降低两套Runtime漂移。

**不能支持的领先宣称**：没有统一任务评测，也未同机部署六个对手，不能说Lens成功率、吞吐、延迟、恢复可靠性第一。四层Context投影不是现成领先点，当前有协议错误；metadata-only Cache/Executive也不能计为领先能力。

**差异化分类**：可编辑Canonical Context、统一Call/Result与Executor文件历史边界有价值；同步SQLite与保守Claim是工程取舍；重复全库日志和忽略end reason是缺陷；高级Profile语义与Executive是未完成设计。下一阶段应把前两类兑现，修复第三类，并让第四类先通过实验再扩张。
