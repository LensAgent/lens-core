# 0007 · 首版采用本机 HTTP＋SSE control API

**Status:** accepted（2026-07-19）

## Context

前端另立，核心必须提供跨语言、可观测、可恢复的 headless 控制接口。未来可能需要 WebSocket，但首版应先验证 Command、Query 和事件语义。

## Decision

首版使用本机 HTTP Command/Query 与 SSE 事件流；事件以 cursor 支持断线恢复。未来 WebSocket 复用同一领域 contract。默认 loopback，外部绑定显式开启并需要 token 或 RSA 认证；明文 HTTP 若配置必须警告。

Phase 0 采用该决策的最小子集：Server 只监听 loopback ephemeral port，HTTP 负责 Run 的 create/status/history/cancel，SSE 负责 Run event 的 replay/live；取消通过独立 HTTP command 完成，不在 SSE 连接内发送双向消息。Phase 0 不提供远程 host、认证、CORS 或正式部署能力。

## Consequences

HTTP 易于调试和接入，SSE 足以承载首版单向事件；WebSocket 和外部 RSA 防重放细节保留为可替换 adapter 和 OPEN-DECISIONS。

## Revisit triggers

第一个前端 consumer 证明 SSE 或当前路由形态无法满足双向交互时，新增 adapter，不改变领域事件模型。
