# 目标设计：让模型消费可追溯的任务状态

全文为 **Proposed**，除明确标注的当前源码与实测。不是要求全量重写，也不是现有 Schema/API 文档。优先复用 Store、Context、ModelAttempt、Call/Result 和独立 Executor，只在当前对象无法表达真实责任时新增字段或关系。

## 1. 从当前链路到目标链路

当前入口仍为 HTTP → Store → AgentRuntime → ContextEngine → AiModelGateway → CallRuntime/Scheduler → Adapter → Result/Yield → 下一模型输入。[原调用链](../runtime-flow.md)

目标链路增加三个明确消费者：**工作集进入输入；验证结果进入完成判断；任务反馈进入可选策略选择**。

```mermaid
flowchart TD
    U[用户目标与变更] --> S[Store 规范状态]
    S --> W[派生任务工作集]
    W --> C[协议与来源感知的 Context 选择]
    N[Provider 原生状态] --> C
    C --> G[Provider 编码与请求校验]
    G --> M[模型产生候选行动或回答]
    M --> A[现有 Policy 与 Call 持久化]
    A --> X[执行槽与资源 Claim]
    X --> T[工具或独立 Executor]
    T --> R[结构化 Result 与原文引用]
    R --> S
    R --> V[针对当前候选的验证]
    V --> S
    S --> D[策略选择与完成判断]
    D -->|继续检索或修复| W
    D -->|按明确验收交付或报告未完成| U
```

这是提议中的设计图，不是当前实现图。验证可以由模型显式调用或由授权任务策略触发，但都应有普通执行结果与来源；不能把一个隐藏 judge boolean 当成新 Canonical State。

## 2. 六份需要一起定义的合同

### A. Model-visible Result：状态与正文可独立缩减

当前 [results.ts](../../../src/runtime/results.ts:17) 在大内容时生成 Artifact；[Store.yieldResults](../../../src/store/store.ts:1488) 决定回注形状；[toolResultBudget](../../../src/runtime/context.ts:146) 再按原始字节截断。这是必须一起改的三个消费者。

最小提议形状：

```json
{
  "call_id": "existing-call-id",
  "outcome": "failure",
  "effect_status": "not_started",
  "error": { "code": "ENOENT", "message": "Requested file was not found" },
  "content_status": "partial",
  "preview": "Relevant diagnostic excerpt",
  "sources": [{ "artifact_id": "existing-artifact-id", "range_available": true }]
}
```

这些字段是说明语义的草案，不要求采用相同字面名称。`outcome`、副作用确定性、正文完整性是不同维度，不能用一个 `success` 或 `truncated` 替代。模型收到的 `preview` 可以缩短；结果状态和仍有效的读取入口不应被随意切碎。不是声称错误正文无限保留：超长堆栈也需 preview+引用，但最小错误类别/原因应留下。

Artifact 读取优先使用已有内容存储：按 project/授权主体解析现有 ID，支持范围、返回字节数、编码、EOF 与 missing/expired；检索输出同样有预算。不存在的句柄明确失败，不把 HTTP UI 下载接口等同于模型工具。跨 project 不自动放行；不要为检索把文件历史所有权搬进 Core。

### B. Context：内容、来源和协议原子关系分离

最少区分：用户意图、配置指令、模型普通输出、工具/外部证据、派生摘要、Provider opaque payload。来源类型不等于统一文本 role，尤其不能把工具原文因摘要而自动提升到 system。

协议单元由 Provider 合同解释：一次工具调用与关联结果、所需 reasoning/signature items、必要的调用顺序。Canonical TurnGroup 与 Provider 原子单元可能有交集，但不是同一概念；不要把所有工具历史永远锁成一个巨大块。

构建顺序建议为：读取同一事实 revision → 应用用户 override → 形成有来源的逻辑单元 → 计算固定 frame 下限 → 按任务选择正文/引用 → 编码 Provider 消息 → 最终预算和合法性检查。native payload 不参与任意 substring/summarize。若固定 system/tools/native 必需段已超限，先缩工具集合、切可支持模型或显式处理容量，避免反复总结历史也无法解决。

保留配置可控性：用户可以编辑、隐藏或删除历史。Host 负责显式说明派生依赖受影响，并按已选 Provider 合同处理；不能借“保真”新建一套用户无权修改的事实层。也不需要替用户的每个刻意破坏选择兜底。

### C. Native state：按 Provider 和来源版本保留

当前 [ModelMessage/ModelRequest](../../../src/contracts/model.ts:3) 的 `content: string` 无法完整表达所有原生状态。建议保留 SDK 无关的 discriminated content 与版本化 Provider opaque envelope；通用层能够储存、关联、失效，但不解释或重写 opaque 字节。

不能简单“所有历史一修改就删掉所有 reasoning”，也不能“统一复用旧签名”。需要每个 Adapter 明确：哪些项目必须原样回传，依赖哪段消息/工具轨迹，是否支持服务端 continuation/native compaction，编辑/切模型时如何重启或重建。没有已验证合同的路径选择明确新请求/新分支，不伪造续接。

ModelAttempt 固定当次模型、Schema manifest、编码 profile 与输入状态引用。重试保持相应快照；Provider fallback 重新协商兼容状态，不把另一模型的 opaque payload 当作普通文本夹带过去。可见解释与内部 reasoning 文本不是必须强求的产品输出，不能把“显示思维链”当能力增强。

### D. Working set：计划和记忆必须有真实消费者

当前 [updatePlan](../../../src/store/store.ts:1194) 可持久化 Plan，但 [ContextSource](../../../src/runtime/context.ts:25) 只带 agent/items/overrides/capabilities。第一版应补的是输入消费者与失效语义，而不是先新增向量数据库。

建议每次派生：当前用户目标/约束、当前计划项、已确认事实与来源、未决问题、最近失败、适用检查与取回入口。每条引用 message/result/artifact/版本，标注“用户要求”“模型假设”“工具观察”“验证结论”。短任务可以为空或仅目标，不强制长表。

同一条旧观察可能仍然是真的，但不再与新目标相关；同一成功检查也可能只对旧版本有效。因此要分开 **真实性、相关性、有效版本、指令权威**，不要压成一个置信分数。来源绑定不等于完全正确，模型提炼仍可出错；用户可以直接纠正，下一次派生使用新事实。

第一版采用现有引用和有限依赖字段即可；当出现实际多级失效需求，再增加依赖索引。不要为了“证据图”引入新的图数据库或另造事件总线。SSE/trace 展示决定，不驱动业务状态。

### E. Verification：只证明实际检查过的当前对象

Verifier 是普通 Capability/Adapter 或已有测试命令的结构化结果，包含验收项、被测候选/Executor 版本引用、实际命令/环境、结果、日志引用、覆盖范围。验收项来自用户任务与项目规则，不能自动扩大授权。

若没有便宜可靠的细粒度依赖分析，第一版绑定整个工作区快照/候选版本，并在后续修改后保守标为需重验；后续才优化到影响域。这有额外成本，但语义清晰。文件版本来自 Executor，Core 不自行存文件 hash/字节替代 Executor 事实。

“测试通过”“满足需求”“可以交付”分别表达。测试覆盖不足、环境不可用、用户禁止测试时，保留未验证状态和具体限制；不伪造绿色结果，也不强迫所有任务跑全套测试。修复循环预算耗尽时允许诚实交付部分结果。

研究任务没有编译器 oracle，可通过来源核验、反例查询、结论覆盖和引用位置进行反馈；独立 reviewer/judge 只能提供可能性判断。模型打分相互同意不等于外部真实性。

### F. Execution：等待、容量与副作用分开

当前 [subagent_wait](../../../src/runtime/kernel-capabilities.ts:76) 是普通 Capability；[Scheduler.acquire](../../../src/runtime/scheduler.ts:32) 用同一 lease 容量。提议区分 model request、可运行 tool、纯逻辑 waiter 的预算/容量。最小修复可以只让已知纯等待路径不占子任务必需执行槽，不必立刻写通用 DAG scheduler。

纯等待返回/取消仍应对应可追溯 Call 生命周期；不等于副作用执行中可以让出资源 Claim。具有未知效果的外部命令不得因 timeout 自动重试。Claim admission 与 `QUEUED → RUNNING` 的现有进程内原子边界必须保留；不要把新调度器放在 Store 之外悄悄改状态。

每层 signal relay 必须处理传入已取消、排队取消、启动同步取消和执行中取消；创建者负责完成/异常/取消时清理自己的 relay。研究包 `.prototype.diff` 尚未覆盖真实 Store 状态机，不直接应用。

## 3. 策略运行在哪里

| 操作 | 放置位置 | 不应做的事 |
|---|---|---|
| 本地选择/预算/协议检查 | Context 纯计算或受控本地 Strategy | 同步 prepare 内启动模型、联网或 Worker |
| 模型做计划/反例/候选打分 | 普通 ModelGateway + ModelAttempt，计费计时可见 | 以 hook 名义绕过预算和模型记录 |
| 执行测试、检索、浏览器、代码 | Capability → CallRuntime → Adapter | Strategy 直接修改文件或绕过 Policy |
| 原文/文件版本/候选隔离 | 现有 ArtifactStore / 独立 Executor，按既定归属 | Core 保存外部文件历史作为第二事实来源 |
| 经验整理、prompt 策略选择 | 离线任务或显式后台 Run | 在线无审计修改高优先级规则 |
| 完成状态 | Store 中现有事务边界，必要时扩合同 | UI/日志/模型一句“done”直接决定 |

`ask_user`、显式任务 blocked 和用户 override 是增强的一部分：一个有针对性的问题可能比十轮猜测更有效。但只在信息不可推知且会改变行动时询问；不要把 Harness 变成审批问卷。

## 4. 用一个长任务检验设计是否连通

任务：“修复三个模块间的分页错误，不能改数据库 Schema；用户随后纠正一项 API 行为。”

1. 记录当前用户要求，建立最小工作集；仓库检索先找候选文件，模型决定下一读取。
2. 测试返回超长日志。规范 Result 存状态和 Artifact，下一轮输入只含诊断 preview+原文入口；模型可定点找回真正失败行。
3. 模型给出两个假设并选择一个能区分它们的测试；执行反馈进入同一证据链。不是要求输出隐藏思维，而是可检查的工作假设和下一动作。
4. 修改候选 r1，检查通过；用户变更目标后更新意图 revision。r1 的测试记录仍保留，但不冒充新目标的验收。
5. 如调用 Child，只传目标、约束与相关证据，并要求返回来源/未决项。父任务可继续独立工作；纯等待不占尽子执行容量。
6. 若需要隔离候选，Executor 提供工作区及版本，两个候选分别验证；最终只选择一个进入交付，再检查组合后的结果。
7. Context 压缩或用户编辑历史后，重建工作集与合法协议；依赖旧输入的 native 状态按 Adapter 合同处理，不静默沿用。
8. 最终答复引用当前版本检查与未覆盖部分；报告通过条件、限制和成本。用户取消时停止旧动作，保留已确认/未知副作用。

任何一步只有表/API、没有进入下一输入或执行决定，都不算交付完成。这条流程可以成为首个集成演示与回归场景，但本轮尚未实现。
