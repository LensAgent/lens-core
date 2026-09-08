# 已实现但不完整、无效或未进入执行链

区分“代码不存在”和“代码存在但效用有限”。下表以 `src/` 搜索、函数完整读取及实验为依据，不用名称推断实现。

| 功能/配置 | 声明或入口 | 实际链路与判断 | 影响 |
|---|---|---|---|
| Profile reasoningStateRoundTrip / thinkingContinuation | `config/schema.ts:35`，`runtime/profile.ts` | **Observed**：没有 Runtime consumer；thinking 仅 SSE，ModelMessage 不承载状态 | required 配置也不能保证原生推理续接 |
| Profile structuredOutput | 同上 | **Observed**：声明 supported/unsupported；ModelRequest 无 response schema，streamText 未设置结构化输出合同 | 不能视为可验证 JSON output 能力 |
| Profile segmentOrder / preserveProviderVisibleOrder | `config/schema.ts:30` | **Observed**：Context 固定顺序；`model.ts::stream` 还把所有 system 提到 instructions | 配置并不控制或保留完整 wire 顺序 |
| Provider Prompt Cache | `runtime/cache.ts::planCache` → `agent.ts::#sample` | **Observed**：计划会计算和持久化，hintsApplied 固定 false；SDK 无 breakpoint hints | Provider 自动 cache 仍可能命中；不能说完全无缓存，但 Lens 的 planner 不带来 wire 优化 |
| cache disabled | `cache.ts::planCache` | **Observed**：仍逐段 token/hash、前缀 digest、fingerprint；1,000 消息实测约 27.5ms | 禁用不免除 planning CPU |
| usageReliable | `model.ts::resolve` | **Observed**：解析后没有校准/诊断 consumer；usage 只有 input/output 总数 | 没有 token estimator 校准、cache hit/cost/推理 token 细分 |
| capabilityInput token limits | `config/schema.ts:142` | **Observed**：catalogMaxTokens/searchResultMaxTokens 没有执行读取 | tool search 返回完整定义，目录可超过配置 token 预算 |
| Context Strategy | `config/runtime.ts::semanticIssues` | **Observed**：仅允许 default，非任意策略接口 | 是明确限制，不是静默失效开关 |
| 四层 Context Projection | `context.ts::prepareSource` | **Observed**：真实执行；microcompact/collapse 破坏协议，snip 可裁掉指令内容 | 有功能但语义不安全，H01 |
| Compaction / preserved segment | `agent.ts::#summarize`、`store.ts::compactContext` | **Observed**：摘要请求来自 projected content，byte 截断；保留按 item | 不是 Full Context prefix 与整组保留 |
| ContextOverride | `context.ts:47`、`:67` | **Observed**：普通 kind/source_id 可以加注释；tool_calls 分支在查 override 前返回 | 针对工具调用的 Override 不会按普通路径应用；不是全面不存在 |
| Full/compact fork | `store.ts::createSubagent` / `#copyContextRange` | **Observed**：full 排除 OPEN group；compact 只有摘要；copy 不复制 override | 子代理输入与名称/设计参考不一致 |
| Plan / Todo | `kernel-capabilities.ts`、`store.ts::updatePlan` | **Observed**：真实持久化，但两工具共用一张计划表；ContextEngine 不读计划表 | 历史工具结果可携带计划，不等于持续 planning/replanning controller |
| Executive / Agent IR | `runtime/diagnostics.ts::derivePreparationDiagnostics` | **Observed**：实际生成 digest/count，写入 preparation；completion_gate_status 只 pending/not_configured | 无 verifier 调用、成功 gate 或 zero-gain 调度；不能宣称自主闭环已实现 |
| Subagent Barrier | `CONTEXT.md` 中术语 | **Observed**：AgentRuntime/diagnostics 中没有运行中的 barrier 决策路径 | Parent 可完成而 children 未终结；不是自动 join |
| subagent_broadcast | Kernel 与 Store 对应函数 | **Observed**：均只选直接 children | child 向 parent/siblings 广播不成立 |
| slash_command_run | `kernel-capabilities.ts::execute` | **Observed / reproduced**：nested arguments 先被 unwrap，command 丢失，compact 失败 | 有入口无正常参数透传；不是本次已证实的 Policy bypass |
| AgentOps / tracing | `observability.ts`、HTTP 读取 Route | **Observed**：record 调用只有 HTTP/host，agent/call 无 instrumentation | 端点存在但无法观察主要 Harness 成本 |
| Recovery ledger | `store.ts::recover` | **Observed**：启动中断有账本，主动取消没有；复现实证 | 不覆盖全部异常终结路径 |
| Artifact | `results.ts`、`artifacts.ts`、HTTP | **Observed**：可靠存储/下载存在，缺模型读取工具与多模态转换 | 模型看见 ID 不等于能使用正文 |
| MCP | `adapters/mcp.ts` | **Observed**：工具分页、HTTP request、elicitation、内容归一化已实现 | 整体读响应后判限；无通用 stdio/资源目录/完整双向流路径；真实生态互操作未验收 |
| PTC | `model.ts::tools`、`agent.ts::#executePtcNested` | **Observed**：Provider hosted bridge 与普通 Call 路径真实存在 | 不是接口空壳；本次未进行真实 hosted Provider E2E |
| 启动健康恢复 | `core/host.ts::launchCore` | **Observed**：失败加入 blocker，后续未见移除路径 | 短暂 Executor/MCP 故障可能要求 Core 重启 |

重要边界：`resetProjection` 清的是历史 decision 行，不是清掉可重用工作缓存，因为 ContextEngine 本就每次重算。冻结 request 保存的是 digest 和部分 preparation，不能据此宣称有 deterministic replay。
