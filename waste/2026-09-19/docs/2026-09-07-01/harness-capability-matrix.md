# Harness Capability Matrix

状态定义：**A** 当前责任范围内有完整链路；**B** 已执行但能力有限/有缺陷；**C** 接口或诊断存在、目标能力不完整；**D** 当前无实现；**E** 声明存在但核心执行不消费。A 不代表所有平台/Provider 已验收。质量是本研究判断，不是自动评分；证据均为 `src/` 下的函数或模块。

| Capability | 状态/完整度 | 代码位置 | 质量/影响 | 优先级 |
|---|---|---|---|---|
| Entrypoint/lifecycle | B | `core/host.ts::launchCore` | 正常启动关闭接通；失败回滚/健康恢复有限 | P1 |
| Provider abstraction | B | `runtime/model.ts::AiModelGateway` | 三 Adapter；文本/tool 公共分母 | P0 |
| Model-specific profile | C/E | `runtime/profile.ts` | prompt/effort 有效，semantics 多为声明 | P0 |
| System prompt | B | `context.ts::prepareSource` | 简洁；环境/检索协议不足 | P1 |
| Full Context persistence | B | `store.ts::contextSource` | 历史保留，读取与复制成本高 | P1 |
| Context editing/visibility | B | `store.ts::updateContextItem/setContextVisibility` | 用户可控、revision 检查 | P1 |
| Context overrides | B | `context.ts::prepareSource` | 普通注释有效；tool_calls 不应用 | P0 |
| TurnGroup | B | `store.ts::continueRun` | 有实体，投影/压缩未守整组边界 | P0 |
| Context projection | B | `context.ts` | 四层真实执行，但有协议错误 | P0 |
| Compaction | B | `agent.ts::#summarize` | LLM 摘要接通；输入损失、字节截断 | P0 |
| Overflow recovery | B | `agent.ts::contextLimit/#sample` | 一次 reactive；文本正则，非结构化错误 | P1 |
| Token budgeting | B | `tokenizer.ts`、`agent.ts` | 请求前估算有效；非 exact，compactor 缺完整预算 | P0 |
| Token calibration | E | `model.ts::resolve usageReliable` | 值未用于校准 | P2 |
| Working memory | B | Context/Compaction/Plan | 有可见历史，没有稳定工作集编译 | P1 |
| Semantic/episodic retrieval | D | 无检索器或 embedding 依赖 | 长期任务缺来源化检索 | P3 |
| Agent loop | B | `agent.ts::#runAvailable` | 多步执行真实；end reason/64步有问题 | P0 |
| Planning/replanning | B | `kernel-capabilities.ts::update_plan` | 模型可自行规划，Runtime 不规划 | P1 |
| Verifier/completion gate | C | `diagnostics.ts` | 只有 pending diagnostics | P1 |
| Subagent/delegation | B | `agent.ts::createSubagent` | 真 Child runtime；fork/聚合不足 | P1 |
| Subagent broadcast | B | `kernel-capabilities.ts::#broadcast` | 只到直接 children | P1 |
| DAG/dependency joins | D | 无 scheduler DAG | 非所有任务需要 | P2 |
| Background durable jobs | D | `entry/run.ts` 只有服务生命周期 | 可持续等待不等于持久后台任务调度 | P2 |
| Interrupt/cancel | B | `agent.ts::cancel`、`store.ts::cancelAgent` | 可终止，账本覆盖不一致 | P0 |
| Checkpoint/resume | B | `store.ts::recover/retryAgent` | 事实恢复/显式重开；非任意断点续跑 | P1 |
| Tool registration/schema | A | `capabilities.ts::register` | AJV 输入编译、manifest 验证 | 保留 |
| Tool discovery/loading | B | `kernel-capabilities.ts::capability_search` | deferred loading 有效；token 限额不生效 | P1 |
| Tool output validation | B | `capabilities.ts::execute` | 仅 structured_content 存在时校验 | P1 |
| Tool errors/self-correction | B | `store.ts::yieldResults` | 错误元数据漏回注 | P0 |
| Tool parallelism | A/B | `scheduler.ts`、`agent.ts::#executePartitions` | 真并发、资源冲突串行；范围保守 | P1 |
| Tool timeout | B | Executor/MCP/LSP Adapter | 非全局统一；LSP普通请求无deadline | P1 |
| Tool idempotency | B | ingress keys、PTC providerCalls | ingress replay有；非通用外部副作用exactly-once | P1 |
| Result canonicalization | B | `results.ts`、`store.ts::completeCall` | 标准存储存在，模型可见信息不足 | P0 |
| Large tool output | B | `normalizeOutput`、`artifacts.ts` | 大输出归档，但模型不可直接取回 | P0 |
| Human-in-the-loop | A/B | `ask_user`、Policy、`answerCall` | 等待/回答真实；交互时仍占执行流程 | P1 |
| Permission model | B | `policy.ts`、`core/access.ts` | 分层清楚；拒绝后的事务收尾有缺陷 | P0 |
| OS sandbox | D（Core） | Executor process边界 | 普通进程并非OS隔离 | P2 |
| Shell/filesystem/Git | B | `adapters/executor.ts` | gRPC实现链完整；真实远程本次未验收 | P1 |
| File-change revert | B | `adapters/revert.ts` → Executor | 历史归属清楚；非shell副作用整体回滚 | 保留 |
| Coding-specific workflow | B | read/edit/glob/grep/LSP | 无自动repo-map/lint-test反馈 | P1 |
| Streaming | B | `model.ts`、EventBus、HTTP SSE | text/thinking/tool事件；背压和持久reasoning不完整 | P0/P1 |
| Structured final output | E/D | Profile声明；ModelRequest缺项 | 无可配置response schema/validator | P1 |
| Multimodal | D（模型链） | Artifact接受二进制 | 模型只得到文本/引用 | P1/P3 |
| Hosted PTC | B（未外部验收） | `#executePtcNested`、SDK tool bridge | 真实现，服务能力依赖强 | P2 |
| Native computer-use | D | 无Core工具和模型内容合同 | 对GUI任务限制明显 | P3 |
| Retry/fallback | B | `agent.ts::#sample` | 首内容前有界；无backoff/rate budget | P1 |
| Model routing/adaptive inference | B/D | 固定fallback/effort | 无任务级自适应路由 | P3 |
| Prompt cache | C/E | `cache.ts::planCache` | metadata-only，自动Provider cache另论 | P2 |
| Usage/cost control | B/D | Attempt usage | 仅input/output；成本上限与细分缺失 | P1 |
| Tracing/metrics | B | `observability.ts` | HTTP有，model/call内部未接入 | P1 |
| Event log/rebuild | B | `event-log.ts`、`entry/rebuild.ts` | hash-chain快照；整库写放大，非deterministic replay | P1 |
| Skills | B | `skills.ts` → ContextEngine | 工作区发现、deferred全文注入 | P1 |
| MCP ecosystem | B | `adapters/mcp.ts` | HTTP tools/分页/elicitation；资源/stdio等有限 | P1 |
| LSP ecosystem | B | `adapters/lsp.ts` | allowlist、session、URI校验；资源管理缺口 | P1 |
| Hooks/middleware/plugin | D（公共Runtime） | Fastify hooks不等于Harness扩展API | 先用现有Capability边界 | P2 |
| Evals/benchmarks | D→研究脚本 | package scripts无task eval | 本目录提供机制复现，未构成质量CI | P1 |
| Platform/runtime compatibility | B（声明） | manifest、Node/Bun entry | 本次仅Windows/Node实测 | 验收任务 |

定位：**可编辑、持久化的 general agent runtime，带 coding tools；尚不足以称一流 coding agent harness 或 production agent platform**。功能数量已经越过 wrapper 阶段，但稳定协议、任务效果评测、运行预算和资源治理还没有形成闭环。
