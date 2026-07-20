# 0010 · RSA Client 使用逐请求签名

**Status:** accepted（2026-07-19）

**VISION landing:** [VISION](../VISION.md) · `V-OPEN-003`、`V-SEC-003`

## Context

外部 Client 需要避免已签名控制请求被直接重放。逐请求签名可以无会话地把身份、目标和 payload 绑定到一次请求；私有 canonicalization 容易在 Client、server 和 proxy 之间产生不一致，因此应采用标准 HTTP Message Signatures。短期会话减少签名次数，但增加会话创建、刷新、撤销和恢复状态，且明文传输下会话 token 仍可被窃取。

## Decision

RSA Client 对每个请求使用 RFC 9421 HTTP Message Signatures 和标准 Content-Digest；首版只允许 `rsa-pss-sha512`，RSA key 至少 3072-bit。Covered components 绑定 method/target、请求体 digest 与可信 clientId 载体；受签名参数绑定 keyId、created/expires 和高熵 nonce。服务端在解析 command 前验证签名、时间窗和 nonce 唯一性，并在当前进程内将 nonce 保留到时间窗结束。nonce store 不跨 backend restart 持久化；为保持防重放保证，每次启动后在完整 RSA 接受窗（过去有效期与允许未来时钟偏差之和）内 fail closed，拒绝全部 RSA 认证请求并返回稳定 `rsa_restart_quarantine` 与 retryAfter。

## Consequences

请求认证和防重放可以独立于会话状态审计，并复用 RFC 9421 的规范化与 signature metadata；实现仍必须固定 covered components、算法 allowlist 和跨平台 golden vectors，并处理时钟偏差、nonce 存储和重启隔离。重启隔离使用单调时钟等待完整接受窗，会暂时中断 RSA Client；这是避免每个请求持久写的明确代价。请求签名不为明文响应提供机密性或完整性，也不消除 bearer token 在明文下可复制的风险。

## Revisit triggers

签名吞吐成为实际瓶颈，或出现需要长期双向会话身份的 WebSocket adapter 时，重新评估短期会话；不得降低既有防重放保证。
