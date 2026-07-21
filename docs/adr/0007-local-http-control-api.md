# 0007 · 首版采用本机 HTTP＋SSE control API

**Status:** accepted（2026-07-19）

**VISION landing:** [VISION](../VISION.md) · `V-CTRL-004`–`V-CTRL-007`、`V-OPEN-003`–`V-OPEN-004`

## Context

前端另立，核心必须提供跨语言、可观测、可恢复的 headless 控制接口。未来可能需要 WebSocket，但首版应先验证 Command、Query 和事件语义。

## Decision

首版使用本机 HTTP Command/Query 与 SSE 事件流；事件以 cursor 支持断线恢复。未来 WebSocket 复用同一领域 contract。默认 loopback，外部绑定显式开启并需要 token 或 RSA 认证；credential 与 RSA public-key manifest 来自 Owner 指定并热重载的本地文件，control API 不接收秘密值。TLS 是推荐传输，但 Owner 可以显式启用明文 HTTP；token 与 RSA 在两种传输上保持相同 API 设计。明文模式持续警告其不具备机密性和完整性，凭据与请求可能被窃取、篡改或重放。Client 自报的 MAC/设备标签只作不可验证的 UI 提示，不参与安全判断。

Phase 0 采用该决策的最小子集：Server 只监听 loopback ephemeral port，HTTP 负责 Run 的 create/status/history/cancel，SSE 负责 Run event 的 replay/live；取消通过独立 HTTP command 完成，不在 SSE 连接内发送双向消息。Phase 0 不提供远程 host、认证、CORS 或正式部署能力。

## Consequences

HTTP 易于调试和接入，SSE 足以承载首版单向事件；WebSocket 保留为未来 adapter。RSA 已采用 RFC 9421 逐请求签名、created/expires 和 nonce 防重放；允许明文外部 bearer token 仍会接受可复制凭据风险，系统只能告警，不能提供与 TLS 等价的安全保证。Credential manifest 允许原地写入，因此观察到变更后先整体停用外部认证，待静默期与完整校验成功才恢复；这避免半写入 snapshot 或疑似已撤销的 last-known-good credential 继续有效，代价是错误配置会暂时中断外部 Client，但 loopback 保留为修复通道。

## Revisit triggers

第一个前端 consumer 证明 SSE 或当前路由形态无法满足双向交互时，新增 adapter，不改变领域事件模型。
