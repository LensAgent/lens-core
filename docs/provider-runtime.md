# Provider 与 Runtime

## VISION coverage

- Source: [VISION](./VISION.md) §2、§5.2–§5.4、§6.1、§8.5。
- Covers: `V-PROD-001`–`V-PROD-003`、`V-TRANS-001`、`V-TRANS-002`、`V-DOM-003`、`V-DOM-006`、`V-EVENT-001`、`V-EVENT-002`、`V-OPEN-007`、`V-ACC-002`、`V-DERIVE-001`–`V-DERIVE-005`。
- Assumptions/open: provider 选择、fallback、跨 runtime 和测试基线受 `V-OPEN-007` 及对应 OD 约束；不得把当前默认 provider 行为升级为产品承诺。
- Deviations: 无已知产品语义偏离；具体 provider SDK、fallback 次数和 runtime compatibility 仍属于实现验证范围。
- Validation: request snapshot、partial stream、schema failure、fallback、compression recovery、Node/Bun 和三平台 writer 行为必须分别验证。

## 1. Provider 边界

Provider 只实现：

- LLM request / response；
- 流式文本、reasoning 和 tool-call 片段（provider 提供时）；
- 模型能力、上下文限制和错误归一化。

Provider 不实现 Agent loop、Effective Context 合成、Compression 版本、Plan、权限、Capability 执行、subagent 或事件历史。

Lens 支持多个 provider；不同 Agent 可以使用不同 provider/model。fallback 规则用户可配置，默认同一 LLM 请求在未产生持久化输出时失败 5 次后切换到下一个配置。

Agent 静态或 suspended 时修改 provider/model，从下一次 LLM request 起生效，可以发生在同一 Run 内；已发送或正在执行的 request 永不改写。每次 request snapshot 保存实际 provider/model，切换追加 model-boundary event。

只有在尚未持久化任何文本、reasoning 或 tool-call 片段时，Lens 才能自动重试或 fallback。一旦首个流片段进入事件库，该 request attempt 就已对用户可见；后续错误必须保留部分响应并停止自动重发，避免重复文本、费用或 Call 意图。部分响应以 `incomplete` 标记进入 Window，供后续 LLM 理解失败上下文；未完整闭合并通过 schema 校验的 tool-call 片段不得进入 pending 管线。

## 2. 可见性

Lens 将 provider 流规范化为事件。provider 支持时展示文本、reasoning、tool-call 片段和状态变化；不支持时退化为完成事件。Lens 不声称能够展示 provider 未返回的隐藏 reasoning。

## 3. Compression 与 review

compression LLM 使用 Owner 可配置的有序 fallback 列表，未配置时沿用当前 Agent provider/model。review LLM 使用独立 review 配置，默认只接收脱敏数据。

review 配置是有序 fallback 列表；只有获得通过 schema 校验的 `allowed/ask/denied` 才算成功。列表全部失败时权限层转为 Owner `ask`，不回退到执行 Agent。

compression 列表只有得到通过结构化摘要 schema 校验的结果才算成功；全部失败且 Effective Context 超限时转为 `compression-recovery` Wait，不自动截断或发送超限请求。

## 4. Runtime 与工具链

- 首等 runtime：Node、Bun；目标平台：Windows、Linux、macOS。
- 默认包管理器：pnpm。
- 构建方向：tsup，输出 ESM、CJS 与 `.d.ts`。
- 测试框架尚未确定；测试接口通过 adapter 隔离具体 runner。

实现阶段必须在 Node 与 Bun 上验证核心事件、状态机、存储和 control API 的兼容性。

同一数据库实例只允许运行一个 writer backend。Node/Bun 与三平台测试必须覆盖实例锁、第二进程发现/拒绝和崩溃后 stale-lock 恢复。
