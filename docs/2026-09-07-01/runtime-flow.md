# 核心调用链

## 普通工具回路

```mermaid
sequenceDiagram
    participant U as HTTP Client
    participant S as Store / SQLite
    participant A as AgentRuntime
    participant C as ContextEngine
    participant M as AiModelGateway / Provider
    participant T as CallRuntime / Scheduler
    participant E as Capability Adapter
    U->>S: enqueueMessage（Message + Pending + Run）
    U->>A: wake(projectId, agentId)
    A->>S: claimRun（READY → RUNNING，创建 Step）
    A->>C: prepare / prepareSource
    C->>S: contextSource + capabilities
    C-->>A: 工作 messages、estimate、digest
    A->>S: consumePending + createAttempt
    A->>M: stream(request, frozen config)
    M-->>A: text / thinking / toolStart / tool / usage / end
    A->>S: ordinal + Attempt terminal + assistant/tool_calls
    A->>S: createPartition + createCall（Policy）
    A->>T: dispatch（每个分区）
    T->>S: startCall（Claim admission 同步边界）
    T->>E: execute
    E-->>T: CapabilityOutput
    T->>S: completeCall（Result + Artifact IDs）
    A->>T: waitAll（25ms 轮询）
    A->>S: yieldResults（按 ordinal）+ continueRun
    A->>C: 下一 Step 重建输入
    Note over A,M: 无工具则 finishStep；最多 64 Step
```

**Observed**：`http/server.ts` 的 messages POST 在入队后 wake；`agent.ts::#runAvailable` 是主循环；`#sample` 固定 manifest 后逐候选模型调用；`#materializeCalls` 决定 Policy 与分区；`#executePartitions` 分区串行、分区内 dispatch 并行；`calls.ts::#execute` 通过 Scheduler 后调用 Registry；`store.ts::yieldResults` 创建模型可见 tool 消息。`experiments/wire-and-startup.mjs` 以真实 AI SDK、loopback HTTP Provider、SQLite、system_echo 完成两次请求，证明普通回路确实接通。

## 状态与输入时间点

`Store.enqueueMessage` 在 Pending 入队时已创建 ContextItem，而非消费 Pending 时才进入 Context。`#runAvailable` 只在本次 claim 后记录一组 pendingIds；每个下一 Step 的 `contextSource` 又读取所有可见输入。**Inferred**：运行中新到的 Pending 可能先被模型看到，后在新 claim 中被正式消费。其精确交错没有做并发复现，不能把 Pending 表直接等同于“模型尚未见过”的集合。

普通 Call 状态为 `WAITING/QUEUED/RUNNING/TERMINAL`，审批原因单列。Architecture 的 `EXECUTING` 等旧术语不是当前 SQL 实现。Run 中的工具连续回合共用一个 TurnGroup，`continueRun` 沿用旧 group，直到 `finishStep` 才标记完成。

## Retry / Compaction

`#sample` 的候选数组是 primary 重复 N 次加 fallback；SDK 层关闭重试。首个 text/thinking/toolStart 后失败直接退出，不重放已输出模型轮。每个 candidate 从同一 `prepared.source` 派生 Context，降低 fallback 吸收新消息的风险；但不是持久化、可重建的完整 frozen wire request。普通首内容前错误没有按 429/5xx 分类，也没有 backoff/Retry-After。

预算超限先跑本地投影，仍超限才 `#compact`。Reactive overflow 用错误文本正则识别，每 Step 一次。`#summarize` 把 **prepared.messages 的 role/content** 拼接再按字节截断，模型总结后 `Store.compactContext` 按 ordinal 锁定前缀。这里不是文档描述的完整 TurnGroup-aware prefix summarization：toolCalls 字段、被本地裁掉的信息可能根本没有进入总结请求。

## PTC 特殊路径

`model.ts::tools` 为符合条件的工具安装 SDK execute bridge；`AgentRuntime.#createPtcRoot` 保存 hosted program 根 Call；`#executePtcNested` 验证 frozen capabilityIds、父 Call、数量、Assignment、Policy，再复用 CallRuntime/Scheduler。嵌套结果回给 Provider，普通工具结果仍经外层 Yield。

**Observed**：PTC 不是空壳；Adapter 中 OpenAI hosted tool 的创建与 bridge 代码存在。**未验证**：真实 Provider hosted program 的权限、回调顺序、usage 与 nested-call 事件互操作。本次两轮 wire 测试未开启 PTC，不能证明它可在真实账户稳定工作。Core 没有本地 JS PTC fallback，也没有独立 JS Sandbox。

## Subagent 与恢复

HTTP 创建与模型 `subagent_create` 都经过 `AgentRuntime.createSubagent` 和 Store，Child 复用相同 Runtime。完整 fork 只复制 COMPLETE group；当前 Run 的 OPEN group 被排除。compact fork 只注入 summary，没有持久化近期 Preserved Segment 副本；broadcast 实际只发直接孩子。`subagent_wait` 等待持久化状态，缺少 DAG join / 自动结果聚合。

启动 `Store.recover` 会终结中断对象，给正在运行的 Call 标 `outcome_unknown`，对存在 Call 的中断 Step 补账本；它不是 LangGraph 式从节点断点恢复执行。用户主动 cancel/正常异常收尾没有同等 ledger 路径，见 [模块审查](module-review.md)。
