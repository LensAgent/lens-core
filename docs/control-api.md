# Control API

## 1. 目标

Control API 是前端、脚本和用户控制动作进入 Lens 的唯一 headless 入口。它提供 Command、Query 和事件订阅；不把领域事实隐藏在 UI 状态里。

首版实现本机 HTTP 与 SSE，未来提供 WebSocket adapter。HTTP route 形态仍保持可替换，service 层先固定 typed Command/Query 语义。

## 2. 协议规范

- HTTP 与未来 WebSocket 共用同一套领域 command/query/event contract；
- OpenAPI 3.1 描述 HTTP 请求、响应和错误；
- JSON Schema 描述 event envelope 和各类 payload；
- 每个 command 有 id、actor、目标对象、payload、幂等关联和 correlation；
- 每个 query 只读 projection，不直接修改事件库。

## 3. 控制能力

| 能力 | 代表 command/query |
|---|---|
| Context | `context-get`、`context-revise`、`context-persist-confirm` |
| Compression | `compression-get`、`compression-revise`、`compression-restore` |
| Call / Result | `call-get`、`call-revise`、`call-replay` |
| Plan | `plan-get`、`plan-revise`、`plan-approve`、`plan-patch-apply` |
| Run | `run-start`、`run-interrupt`、`run-cancel`、`run-retry` |
| Agent | `agent-get`、`agent-model-set`、`agent-policy-set` |
| Subagent | `subagent-run`、`subagent-answer`、`subagent-answer-get`、`subagent-message`、`subagent-interrupt` |

所有修改遵守目标 Agent 静态规则。执行中的修改必须先中断；重放必须单独确认。

## 4. 事件订阅

SSE 以事件 ID 作为 cursor。客户端断线后携带最后 cursor，服务端补发遗漏事件再继续实时流。查询接口可按 Project、Task、Thread、Agent、Run、event type 和时间范围过滤。

未来 WebSocket 复用相同 cursor、事件和 command 语义，不另造一套领域模型。

## 5. 访问与认证

- 默认只监听 loopback；外部绑定必须显式开启。
- 外部绑定必须使用预定义 token 或 RSA 签名认证，不允许匿名控制。
- 明文 HTTP 可以配置；UI 与 backend logs 必须显示 warning。部署者可使用 Nginx 等反向代理，支持 Proxy Protocol 场景。
- RSA 防重放机制尚未最终确定，见 [OPEN-DECISIONS](./OPEN-DECISIONS.md)。
- 敏感 payload 默认脱敏；用户静态确认查看原文时产生审计事件。

## 6. 错误与审计

API 错误必须包含稳定 error code、当前状态、policy decision、需要的用户动作和相关 event/correlation ID。命令被拒绝、等待、取消、重试或修改都必须进入事件流。
