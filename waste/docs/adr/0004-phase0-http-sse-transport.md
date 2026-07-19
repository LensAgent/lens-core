# 0004 · Phase 0 采用 HTTP + SSE 作为 C-S transport

**Status:** accepted for Phase 0(2026-07-19)

## 背景

Phase 0 需要让客户端提交任务、查询历史、取消 Run，并持续观察 server 产生的模型、工具和错误事件。客户端不会在事件流内发送高频双向控制消息；完整历史也更适合通过 HTTP 查询。

## 决策

Phase 0 采用 **HTTP 命令/查询 + SSE server-to-client 事件流**：HTTP 负责创建、状态、历史和取消，SSE 负责事件回放与实时推送。server 默认只绑定 loopback，Run 事件使用带 `runId` 和 `seq` 的 canonical envelope。

## 考虑过的替代方案

- **WebSocket**：提供双工能力，但 Phase 0 没有需要在同一连接内发送的客户端流式消息；连接状态和协议复杂度没有对应收益。
- **HTTP 轮询**：实现简单，但无法及时展示工具调用、错误恢复和模型轮次，削弱 Lens 的透明性目标。

## 后果

- HTTP history 与 SSE replay 可以共享同一份事件记录；
- SSE 断开只代表退订，HTTP cancel 独立控制 Run 生命周期；
- Phase 0 不提供双向流式输入；
- 后续若加入执行中的审批、Context 修改、暂停/恢复或其他高频 client-to-server 控制，需要重访该决策。

## 重访触发

出现以下任一信号时重新评估：

- 客户端需要在同一执行流中持续发送交互控制；
- HTTP 命令 + SSE 事件导致状态同步或延迟问题；
- 远程多客户端协作需要统一双向会话。
