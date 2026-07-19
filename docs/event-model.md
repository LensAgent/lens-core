# 事件模型

## 1. Event envelope

所有事件使用版本化 typed envelope：

```text
eventId
eventType
schemaVersion
occurredAt
actor
projectId
taskId
threadId
agentId
runId?
causationId?
correlationId?
payload
```

`payload` 由 `eventType` 的 JSON Schema 定义。事件 ID 全局唯一；`causationId` 表示直接因果来源，`correlationId` 连接一次用户意图或调用链。

## 2. 不可变与 revision

- 原始 LLM 请求、响应、reasoning（provider 返回时）、Context、压缩、调用和返回都保留。
- 用户修改产生 `revision-created` 等新事件，原始内容不覆盖。
- 后续 LLM 只使用有效 revision；修订内容标记 `modified by user`。
- 修改不自动重放；重放是独立 command，必须再次确认。
- 删除是显式事件，并记录操作者、范围和影响；默认不自动清理。

## 3. 投影与恢复

SQLite 保存追加事件和投影表。投影可以从事件库重建。SSE 使用事件 ID 作为 cursor，客户端断线后携带最后 cursor，服务端先补发遗漏事件，再进入实时流。

## 4. 事件分类

- `run.*`：Run 创建、状态、完成、失败、取消。
- `llm.*`：请求、流片段、完成、provider 失败和 fallback。
- `context.*`：层合成、revision、写入确认。
- `compression.*`：触发、原始结果、用户 revision、恢复。
- `call.*`：pending、审批、执行、返回、修改、重放。
- `plan.*`：创建、批准、revision、patch 应用。
- `subagent.*`：启动、配置、消息、结果、模型边界、中断。
- `policy.*`：规则命中、覆盖原因、review 结果。

## 5. 数据保护

默认 SQLite 明文，用户可以配置系统密钥支持的加密。UI 和 backend logs 不默认输出完整敏感 payload；敏感内容默认脱敏，用户静态确认查看时产生查看事件。
