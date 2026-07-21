# 架构总览

## VISION coverage

- Source: [VISION](./VISION.md) §2、§4、§5、§6。
- Covers: `V-PROD-001`–`V-PROD-003`、`V-TRANS-001`–`V-TRANS-003`、`V-CTRL-001`–`V-CTRL-005`、`V-EVENT-001`–`V-EVENT-004`、`V-SEC-005`、`V-DERIVE-001`–`V-DERIVE-005`。
- Assumptions/open: `V-OPEN-003`、`V-OPEN-006`、`V-OPEN-007` 仍由安全设计、存储设计和工具链验证决定；HTTP route 继续受 `V-CTRL-007` 约束。
- Deviations: 无已知产品语义偏离；SQLite 明文、单 writer 和 runtime/toolchain 状态是当前实现边界，不是产品能力承诺。
- Validation: 与 [domain-model](./domain-model.md)、[event-model](./event-model.md)、[permissions](./permissions.md) 和 [control-api](./control-api.md) 的职责、事务和事件契约交叉核对；设计变更必须回链稳定 VISION ID。

## 1. 边界

`lens-core` 是独立的 headless Agent harness。provider 只提供 LLM 能力；Lens 自己实现所有控制、执行和追溯。前端另立，通过 control API 和事件流消费核心状态。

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
          └─ query projections
```

## 2. 分层职责

| 层 | 职责 | 不负责 |
|---|---|---|
| Provider adapter | LLM 请求、流式响应、能力声明、错误归一化 | Agent loop、工具执行、权限、历史 |
| Agent runtime | Run、信息视图、Compression、Plan、状态迁移、LLM 循环 | UI 渲染、基础模型实现 |
| Control plane | Command、Query、事件订阅、认证和错误 | 自行改变领域事实 |
| Capability pipeline | Agent MCP/tool/function Call pending、风险、审批、执行、Result | Owner-direct segment 的执行授权 |
| Event store | 追加不可变事件、版本、cursor、投影重建 | 覆盖原始事件 |
| Projection | 面向 API 的当前视图、Thread/Agent 查询 | 作为唯一事实来源 |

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

所有外部控制都必须经过领域 command schema、状态、版本与幂等校验。Agent/LLM 产生的 MCP/tool/function Call 必须经过 pending、Access、Risk、Policy 和 approval 管线；Owner 直接发起的 Capability command 进入 post-terminal execution segment、完全绕过 Agent 安全管线，但仍遵守 Delete、replay 等 command 自身的显式确认契约。

control API 默认只监听明确的 loopback 地址并免认证，但必须校验 Host、Origin、CORS 和 command Content-Type，拒绝浏览器 simple request 与未允许来源；所有能访问端口的本地进程都被视为完整 Owner，因此该模式不能防御恶意本地进程。外部绑定必须显式开启并认证；TLS 是推荐部署，但用户可以显式启用带持续高风险警告的明文 HTTP。外部认证与传输规则由 Control API 规范约束。

RSA Client 使用 RFC 9421 逐请求 HTTP Message Signature 与 created/expires/nonce 防重放；bearer token 不具备请求级防重放。明文传输不会因请求签名获得响应机密性或完整性。
