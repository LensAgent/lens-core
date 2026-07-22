# 架构总览

## VISION coverage

- Source: [VISION](./VISION.md) §2、§4、§5、§6。
- Covers: `V-PROD-001`–`V-PROD-003`、`V-TRANS-001`–`V-TRANS-003`、`V-DOM-009`、`V-CTRL-001`–`V-CTRL-005`、`V-CTRL-008`–`V-CTRL-009`、`V-EVENT-001`–`V-EVENT-004`、`V-SEC-005`、`V-DERIVE-001`–`V-DERIVE-005`。
- Assumptions/open: `V-OPEN-003`、`V-OPEN-006`、`V-OPEN-007` 仍由安全设计、存储设计和工具链验证决定；`V-PROD-007`、`V-TRANS-008`、`V-DOM-010` 当前只保留 VISION/OPEN-DECISIONS 映射，不由本文件提前固化；HTTP route 继续受 `V-CTRL-007` 约束。
- Deviations: 无已知产品语义偏离；SQLite 明文、单 writer 和 runtime/toolchain 状态是当前实现边界，不是产品能力承诺。
- Validation: 与 [domain-model](./domain-model.md)、[event-model](./event-model.md)、[permissions](./permissions.md) 和 [control-api](./control-api.md) 的职责、事务和事件契约交叉核对；设计变更必须回链稳定 VISION ID。

## 1. 边界

`lens-core` 是独立的 headless Agent harness。provider 只提供 LLM 能力；Lens 自己实现所有控制、执行和追溯。Agent loop 由 Lens 自有 runtime 驱动，pi 等外部 harness 只作为消息分层、流式事件和 Context transform 的架构参考，不作为运行时依赖或事实来源。前端另立，通过 control API 和事件流消费核心状态。

```text
Frontend(s)
    │ HTTP Command/Query · SSE · future WebSocket
    ▼
Control API
    ▼
Lens Runtime
    ├─ Agent loop / Run state machine
    ├─ History / Window / Effective Context / Compression / revision
    ├─ Plan / approval / retry
    ├─ Permission / risk / review
    ├─ MCP / tool / function pending pipeline
    ├─ Owner-direct execution segments
    ├─ skill activation / context sources
    ├─ subagent orchestration
    ├─ Provider adapter
    └─ Event store / projections
          ├─ SQLite event log
          ├─ query projections
          └─ read-only Hook / Extension observers
```

## 2. 分层职责

| 层 | 职责 | 不负责 |
|---|---|---|
| Provider adapter | LLM 请求、流式响应、能力声明、错误归一化 | Agent loop、工具执行、权限、历史 |
| Agent runtime | Run、信息视图、Compression、Plan、状态迁移、LLM 循环 | UI 渲染、基础模型实现 |
| Control plane | Command、Query、事件订阅、认证和错误 | 自行改变领域事实 |
| Capability pipeline | Agent MCP/tool/function Call 的特化选择、pending、风险、审批、执行、Result | Owner-direct segment 的执行授权 |
| Event store | 追加不可变事件、版本、cursor、投影重建 | 覆盖原始事件 |
| Projection | 面向 API 的当前视图、Thread/Agent 查询 | 作为唯一事实来源 |
| Hook / Extension boundary | 观察 typed event/query、产生可审计派生输出 | 直接修改领域事实、Context、Policy、权限或绕过 typed command |

## 3. 事实与投影

每个领域变化产生 typed event，并在同一 SQLite 事务中更新 aggregate version、command outcome 和核心查询 projection；任一部分失败则整笔回滚。用户修改、重试、审批、Archive 和 Hide 都通过新事件表达。Delete 是显式确认的物理清除流程，不能被描述成普通追加事件。投影损坏时可以从剩余有效事件和删除审计信息重建。

本地存储当前只实现 SQLite 明文。架构预留 `StorageEncryptionProvider` capability boundary，但不提供可用加密实现；请求启用加密必须明确返回 `not_implemented`，不得用字段混淆、弱加密或未审查方案冒充整库加密。用户自持密钥、口令/key-file 输入、进程启动解锁、整库覆盖和运行时内存保护是 provisional 目标约束，具体设计见 [OPEN-DECISIONS](./OPEN-DECISIONS.md)。原始事件默认永久保留，除非 Owner 明确确认 Delete。

同一 SQLite 实例只允许一个 lens-core writer backend。进程启动时取得跨平台实例锁并记录 instanceId；第二进程只能发现并连接现有 control API，或明确失败，不得并发写库。stale lock 只有在验证原进程不存在后才能恢复。

## 4. 运行时边界

- Node 与 Bun 为首等 runtime；其他 JavaScript runtime 以标准兼容为目标。
- 默认包管理器为 pnpm。
- 构建方向为 tsup，输出 ESM、CJS 和 `.d.ts`。
- 测试框架尚未确定，核心接口不得依赖具体测试 runner。

## 5. 控制边界

所有外部控制都必须经过领域 command schema、状态、版本与幂等校验。Agent/LLM 产生的 MCP/tool/function Call 必须经过 pending、Access、Risk、Policy 和 approval 管线；Owner 直接发起的 Capability command 进入 post-terminal execution segment、完全绕过 Agent 安全管线，但仍遵守 Delete、replay 等 command 自身的显式确认契约。Hook/Extension 只能观察 typed event/query；任何状态改变都必须回到 typed command，不能从扩展回调中直接写领域状态或注入隐式控制。

control API 默认只监听明确的 loopback 地址并免认证，但必须校验 Host、Origin、CORS 和 command Content-Type，拒绝浏览器 simple request 与未允许来源；所有能访问端口的本地进程都被视为完整 Owner，因此该模式不能防御恶意本地进程。外部绑定必须显式开启并认证；TLS 是推荐部署，但用户可以显式启用带持续高风险警告的明文 HTTP。外部认证与传输规则由 Control API 规范约束。

RSA Client 使用 RFC 9421 逐请求 HTTP Message Signature 与 created/expires/nonce 防重放；bearer token 不具备请求级防重放。明文传输不会因请求签名获得响应机密性或完整性。

<a id="request-path"></a>
## 6. 一次 Agent request 的 canonical path

下列路径是全局设计的主线索引。它描述事实边界和控制顺序，不替代各专题文档的 schema；Phase 0 的 Run-scoped 简化协议不要求完整实现这条路径。

```text
Owner/Client command
  → commandId / expectedVersion / actor 校验
  → Agent、Thread、Plan、Profile/Preset 解析
  → Effective Context + Capability mapping + tool surface snapshot
  → ModelPort.stream(requestSnapshot)
  → LLM stream normalization + output/预算守卫
  → Call intent 持久化
  → 特化 Capability 选择
  → Access / Risk / Policy / review / Wait
  → controlled adapter execution
  → Result（ok / failed / unknown outcome）
  → Window / Progress / Traceability projection
  → 下一次 request、suspended、failed 或 completed
```

每一个箭头都必须保留可回放的因果边界：

1. **进入**：Control API 只负责把请求解析为 typed command/query；commandId 去重、expectedVersion 冲突和 actor 归因在领域边界完成，不能由 UI 自己推断。
2. **组装**：Runtime 解析当前 Agent 的 Profile/Preset 和 request role，生成不可变 request snapshot。Effective Context、规则来源、信任级别、Capability registry/mapping revision、operation ID/contract version 和模型可见工具面都固定在 snapshot 中。
3. **请求**：Provider adapter 只实现 Lens-owned `ModelPort`。流式文本、reasoning、tool-call、usage、finish reason 和错误先规范化；LLM output loop、预算耗尽或取消会在生成 Call 前后形成明确的中断事实。
4. **选择**：任何 provider tool-call intent 先持久化，再按 registry 的结构化 operation ID、contract 和 mapping revision 选择 Capability。特化 Capability 不可用、被拒绝或执行失败时，不得静默退回通用实现。
5. **放行**：Call 进入 Access、Risk、Policy、review 和 Wait 管线。Hook、Skill、MCP、Provider 或模型的自然语言/自报元数据不能改变授权；Owner-direct override 是新的因果 Call，不是旧 Call 的改写。
6. **执行**：Capability adapter 记录输入、目标、cwd/env、timeout、取消边界和进程归属。结果必须明确是成功、确定失败还是 `unknown outcome`，不能把未确认的外部副作用伪装成失败回滚。
7. **收束**：Result、Window、Progress、Requirement→Change→Verification 追溯和事件 projection 在同一事实链上更新。安全中断进入 `suspended`，基础设施或确定性失败进入 `failed`，只有满足完成条件才进入 `completed`。
8. **恢复**：Resume 继续已记录检查点但不重放半截外部调用；Retry 派生新 Run；Replay/Owner override 创建新的因果 Call；后续 revision 只影响未来 request，不重绑已经发送的 snapshot 或 pending Call。

状态、事件和控制命令的详细定义分别见 [Agent Loop](./agent-loop.md)、[事件模型](./event-model.md)、[权限](./permissions.md) 和 [Control API](./control-api.md)。
