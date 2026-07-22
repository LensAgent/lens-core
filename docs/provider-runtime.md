# Provider 与 Runtime

## VISION coverage

- Source: [VISION](./VISION.md) §2、§5.2–§5.4、§6.1、§8.5。
- Covers: `V-PROD-001`–`V-PROD-003`、`V-PROD-005`、`V-TRANS-001`、`V-TRANS-002`、`V-DOM-003`、`V-DOM-006`、`V-EVENT-001`、`V-EVENT-002`、`V-OPEN-007`、`V-ACC-002`、`V-DERIVE-001`–`V-DERIVE-005`。
- Assumptions/open: provider 选择、fallback、跨 runtime 和测试基线受 `V-OPEN-007` 及对应 OD 约束；不得把当前默认 provider 行为升级为产品承诺。
- Deviations: 无已知产品语义偏离；具体 provider SDK、fallback 次数和 runtime compatibility 仍属于实现验证范围。
- Validation: request snapshot、partial stream、schema failure、fallback、compression recovery、Node/Bun 和三平台 writer 行为必须分别验证。

## 1. Provider 边界

Provider 只实现：

- LLM request / response；
- 流式文本、reasoning 和 tool-call 片段（provider 提供时）；
- 模型能力、上下文限制和错误归一化；这些是 provider 的声明/事实输入，不是 Lens 执行授权。

Provider 不实现 Agent loop、Effective Context 合成、Compression 版本、Plan、权限、Capability 执行、subagent 或事件历史。

Provider 或模型自报的 tool schema、capability declaration 和上下文能力不能创建、启用或提升 Lens Capability。可执行面以 Lens-owned registry 和 Owner 已显式启用的 MCP 为准；MCP catalog、Skill、Provider 和模型可以提供特化候选，但只有 Lens-owned registry 或 Owner 显式确认映射才能表达特化 Capability 的语义关系与优先级。Lens 不对任意 Shell 文本做语义猜测或自动重写。未知、未启用或被特化关系拒绝的模型请求仍先记录 Call，再以可修复的 `call.result(ok=false)` 收束，不得执行；只有 Owner 新提交的 override 意图才能重新选择通用实现。是否在未来把 provider declaration 映射为 catalog 的非授权兼容信息，见 [OPEN-DECISIONS](./OPEN-DECISIONS.md#od-provider-capability-source)。

### 1.1 Model Preset

`Model Preset` 是 Owner 定义的命名模型配置，不是新的 Provider 或 Agent 类型。一个 preset 的最小表达包括：用途/场景描述、primary provider/model、可选的有序 fallback、版本、能力需求（例如视觉输入、tool calling、structured output、最小上下文容量）、`credentialRef`、Lens 可移植核心模型字段和经 Provider adapter schema 校验的 `adapterConfig`。用户可以为视觉、前端、文本、代码等任务维护不同 preset；这些标签是路由与展示信息，不自动改变 Context、Policy、权限或 Capability。Preset 不保存 API key、token 或私钥原文，也不捆绑隐式 system prompt、Skill、工具集或权限策略；`adapterConfig` 不得包含秘密、Prompt 或未定义字段；场景指令、可用工具和授权分别由 Context/Skill、Capability registry 和 Policy 管理。

`credentialRef` 必须是 Owner 管理的 Credential Registry 中已存在的 opaque ID。Credential Registry 由 Owner-only typed command 管理：至少提供创建、查询、修订和撤销/停用语义；安全写入可以由受控 secret adapter 或本地 manifest 完成，通用 request payload、事件、日志和 query 永不返回秘密原文。只有 Owner command 可以创建凭据记录或把 Preset/Profile 绑定到该 ID；Project/Skill/LLM/MCP/Provider metadata 只能引用已配置的 ID，不能创建、覆盖或改写它。Ref 不得编码文件路径、URL、环境变量名或凭据原文；resolver 必须校验 Owner scope、Provider 兼容性和配置状态，并在错误、事件、日志、Context 和 request snapshot 中只保留 ref/digest，不回显秘密。

选择 preset 后，Lens 必须保存 request role、presetId、presetRevision、解析出的 provider/model、credentialRef/config digest、经 adapter schema 校验的 `adapterConfig` digest、实际生效的 fallback/config snapshot 和 request/attempt 关联，但不得保存凭据原文。首条纵切只接受显式 preset 选择；preset revision 只影响后续 request，已发送的 request snapshot 不改写。被 Profile、Agent 或历史 request 引用的 preset revision 不能物理删除，只能退役/停用；停用后新 request 必须返回稳定配置不可用错误，历史 snapshot 仍可查询和回放。Provider adapter 必须在创建/修订 preset 和发送 request 前验证 primary/fallback 是否满足 preset 的能力需求并拒绝非法 `adapterConfig`。只有满足需求且能解析合法 credentialRef 的已配置 fallback 才能被尝试；若没有合适 fallback，返回稳定的 `model_capability_mismatch` 或 credential/config 错误，不得静默丢弃视觉输入、工具调用或 structured output，也不得降级到 preset 之外的模型。自动按场景选择、preset 作用域和其他不可用策略仍见 [OPEN-DECISIONS](./OPEN-DECISIONS.md#od-model-presets)。

### 1.2 Model Profile

`Model Profile` 是 Owner 定义的版本化模型组合，不是新的 Provider 或 Agent 类型。Profile 只引用已存在的 Model Preset，并按 request role 绑定 `executionPreset`、`compressionPreset`、`reviewPreset` 等角色；它不嵌套其他 Profile，也不对 provider/model、fallback、参数或能力要求做字段级 override。需要不同配置时创建新的 Preset revision。Profile 不携带 Prompt、Skill、工具集或 Policy。Owner 显式选择 Profile 后，Lens 保存 profileId、profileRevision、解析出的 presetId/revision 集合；每个后续 request 继续保存 role、实际 provider/model、fallback/config 和 attempt snapshot。Profile revision 只影响后续 request，不改写已解析或已发送的 snapshot。

Lens 与 Provider 之间的目标端口是 Lens-owned typed stream，而不是 provider SDK 的原始返回类型：

```text
ModelRequestSnapshot
        │
        ▼
ModelPort.stream(request, signal)
        │  AsyncIterable<ModelStreamEvent>
        ▼
Lens-owned AssistantTurn / ContentBlock / ToolCall
```

一个响应允许包含 `0..n` 个有序 tool call。`ContentBlock` 至少需要表达文本、Provider 返回的 reasoning、tool-call 和后续可扩展的多模态内容；`ModelStreamEvent` 需要表达 request attempt、partial block、完成、失败、usage、finish reason 和 provider request id。Provider adapter 负责协议转换和错误归一化，Lens runtime 负责 schema 校验、事件持久化、权限、顺序执行、Result 和恢复。现有 `complete(): ModelResult` 只能作为兼容旧 Phase 0 fake model 的过渡 adapter，不是目标核心接口。

Provider stream event 与 Canonical Event 分层：前者是 adapter 到 runtime 的输入，后者是 Lens 对外可回放的事实。Runtime 必须在产生 Call、Result 或状态迁移前，将 provider 的 partial/complete/error 语义转换为可审计的 Lens 事件；未闭合或未通过 schema 校验的 tool call 不得进入 Capability pending 管线。

Lens 支持多个 provider；不同 Agent 可以使用不同 provider/model。fallback 只沿当前 Preset/Profile 已配置的有序链运行；失败次数、重试间隔和可重试错误由该配置与 adapter contract 决定，不在本全局文档固定默认次数。未配置合适 fallback 时必须返回稳定的 provider/config 错误，不得静默引入 preset 之外的模型。

Agent 静态或 suspended 时修改 provider/model，从下一次 LLM request 起生效，可以发生在同一 Run 内；已发送或正在执行的 request 永不改写。每次 request snapshot 保存实际 provider/model，切换追加 model-boundary event。

只有在尚未持久化任何文本、reasoning 或 tool-call 片段时，Lens 才能自动重试或沿当前 Model Preset 已配置的 fallback 链切换。一旦首个流片段进入事件库，该 request attempt 就已对用户可见；后续错误必须保留部分响应并停止自动换模型，避免重复文本、费用或 Call 意图。每个 attempt 的 termination fence 一旦建立，迟到的 partial、tool-call 或 Result 只能记录，不能进入 pending 或继续执行。不得静默引入 preset 之外的 provider/model。部分响应以 `incomplete` 标记进入 Window，供后续 LLM 理解失败上下文；未完整闭合并通过 schema 校验的 tool-call 片段不得进入 pending 管线。

## 2. 可见性

Lens 将 provider 流规范化为事件。provider 支持时展示文本、reasoning、tool-call 片段和状态变化；不支持时退化为完成事件。Lens 不声称能够展示 provider 未返回的隐藏 reasoning。

## 3. Compression 与 review

compression LLM 使用 `compressionPreset` 的有序 provider/model fallback 列表；未配置时才显式沿用当前 Agent 的 `executionPreset`。review LLM 使用独立 `reviewPreset`，默认只接收脱敏数据，不跟随执行 Agent 自动切换。每类 request 都保存 role、preset revision 和实际 provider/model。

review 配置是有序 fallback 列表；只有获得通过 schema 校验的 `allowed/ask/denied` 才算成功。列表全部失败时权限层转为 Owner `ask`，不回退到执行 Agent。

compression 列表只有得到通过结构化摘要 schema 校验的结果才算成功；全部失败且 Effective Context 超限时转为 `compression-recovery` Wait，不自动截断或发送超限请求。

## 4. Runtime 与工具链

- 首等 runtime：Node、Bun；目标平台：Windows、Linux、macOS。
- 默认包管理器：pnpm。
- 构建方向：tsup，输出 ESM、CJS 与 `.d.ts`。
- 测试框架尚未确定；测试接口通过 adapter 隔离具体 runner。

实现阶段必须在 Node 与 Bun 上验证核心事件、状态机、存储和 control API 的兼容性。

同一数据库实例只允许运行一个 writer backend。Node/Bun 与三平台测试必须覆盖实例锁、第二进程发现/拒绝和崩溃后 stale-lock 恢复。
