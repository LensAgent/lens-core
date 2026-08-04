<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# 08 测试与交付

本册定义测试层次、关键属性、Node/Bun 兼容、恢复验证和发布条件。

当前仓库没有 `package.json` 或可运行实现。实现加入前，文档检查是唯一可执行验证。实现加入后，实际命令以 `package.json` 和锁文件为准。

## 1. 测试层次

| 类型 | 责任 |
|---|---|
| Unit | Parser、Policy、资源键、冲突判断、Context 扫描 |
| Contract | Port、Plugin SDK、HTTP、Worker、Model stream |
| Property | Agent 树、顺序号、分区、Result 顺序 |
| Integration | SQLite、Config、Plugin、Agent loop、SSE |
| Process | Worker、超时、取消、进程树终止 |
| Recovery | 各提交点崩溃和重启 |
| Runtime compatibility | Node.js 与 Bun |
| Performance | 建立基线并发现回退 |

一种测试不能替代另一种测试。

## 2. Access 测试

必须覆盖：

- loopback HTTP。
- loopback HTTPS。
- LAN HTTP。
- LAN HTTPS。
- 原生客户端 Header。
- 浏览器指纹 Header。
- 未知客户端写入 `isVerified=false`。
- 用户手动修改为 `true`。
- Server 写回前重读并合并已存在记录。
- 外部编辑与 Server rename 并发时采用最后写入者生效。
- pair 文件热加载。
- 无效 pair 文件保留最后有效值。
- 每次请求重新检查白名单。
- Server 不签发登录 Token 或 Cookie Session。
- 请求正文不能覆盖 `source` 或 `client_id`。

测试必须明确证明 MAC、硬件 ID 和浏览器指纹是客户端声明值。测试不得把它们当作不可伪造凭据。

## 3. Config 与 Plugin 测试

必须覆盖：

- 完整配置成功热加载。
- 部分无效配置不生效。
- 需要重启的字段返回 `pending_restart`。
- UI 摘要冲突。
- Agent 修改文件后的热加载。
- 插件发现、清单校验和启动顺序。
- 核心与插件 migration 顺序。
- 插件 Capability 自动分配给新 Agent。
- 既有 Agent 不自动更新暴露集合。
- Agent 有非终态 Run 时拒绝手动刷新。
- 用户手动刷新后，新 Step 使用新集合。
- 旧 Call 不因刷新而变化。
- Policy 配置界面每行只能选择一个值。
- 预设名称变化不改变其中的 Policy 映射。

插件可以修改 Harness。合同测试只验证插件声明的 Port 和运行时兼容范围。

## 4. Agent 树属性

Property test 必须生成多 Task、多 Root 和多层 Child。

每个生成状态都必须满足：

- Parent 与 Child 属于同一 Task。
- Parent 图无环。
- `is_subagent = (parent_agent_id != null)`。
- `subagent_list` 等于反向 Parent 查询结果。
- 一个 Agent 只有一个 AgentSession。
- 每个 Session 最多一个非终态 Run。

Fork、关系修改和并发创建后必须重新检查这些属性。

## 5. Message 与 PendingMessage 属性

必须覆盖：

- `pending_seq` 单调增加。
- 删除已消费行后，序号不复用。
- `BeginStep` 只消费事务开始时存在的消息。
- 新消息不改变已经发送的模型输入。
- `subagent_message` 创建目标自己的 Message。
- Broadcast 为每个目标创建不同 `message_id`。
- Broadcast 任一目标失败时全部回滚。
- 每个 PendingMessage 生产路径都创建或复用非终态 Run。
- Result 和 Artifact 可以跨 Agent 引用。
- Message 不能跨 Agent 引用。

## 6. Context 测试

必须覆盖：

- 没有 Compaction 时扫描到第一项。
- 有多个 Compaction 时只使用最近一项及之后内容。
- 不可见项不能隐藏或绕过最近 Compaction 边界。
- Compaction ContextItem 本身进入模型输入。
- 最近 Compaction 之前不能编辑或重排。
- 最近 Compaction 之后可以编辑和重排。
- Compaction ContextItem 不能设为不可见。
- 普通 Fork 复制到所选位置。
- Fork Message 使用新 ID。
- Fork Result 和 Artifact 保留引用。
- 从 Compaction 前 Fork 后，新 Agent 可以编辑复制内容。
- Fork 截断 Tool turn 时不发送缺少 Result 的 `tool_use` part。

测试不要求逐字重建编辑前的历史 Prompt。

## 7. Subagent Fork 测试

`fork_context=full` 必须：

- 复制 Parent 当前有效 Context。
- 不复制最近 Compaction 之前的无效历史。
- 不复制 Parent PendingMessage。
- 复制 Message 正文。
- 引用 Result 和 Artifact。

`fork_context=compact` 必须：

- 先构建有效 Context。
- 再调用 Compactor。
- 为每个 Child 创建独立 Message。
- 相同缓存 Key 只调用一次 Compactor。
- Parent Context revision 变化后不复用旧结果。
- Parent Context high-water 变化后不复用旧结果。
- Server 重启后允许重新压缩。
- 不修改 Parent Context。

`fork_context=none` 不得继承 Parent Context。

`fork_context=none` 必须拒绝同时缺少非空 `initial_prompt` 和 `initial_message` 的请求。`initial_message` 只能先进入 PendingMessage，并在首个 `BeginStep` 中进入 Context。

## 8. Policy 测试

五个 policy 与四个 Effect Scope 必须使用表驱动测试。

必须验证：

- `read_only` 只自动通过只读。
- `workspace_write` 自动通过工作区读写及以下范围。
- `external` 自动通过外部及以下范围。
- `ask` 始终等待用户。
- `auto_approve` 自动通过全部已验证 Call。
- Analyzer 缺失或失败时，Scope 为 `full`。
- preset 或 Capability policy 缺失时等待用户。
- Policy 热加载只影响新 Call。
- 现有 `WAITING_USER` 不重新判定。
- Direct Call 不经过 Agent Policy。

## 9. 有序分区属性

Property test 必须生成 Tool block 序列、资源 Claim、分类错误、完成顺序和并发上限。

### 9.1 顺序属性

对任意 Partition `P[n]`：

```text
start(P[n]) >= complete(P[n - 1])
```

后一个 Partition 不得提前启动。

### 9.2 冲突属性

在任意同时执行区间内，不得存在以下 Claim：

- write/write 冲突。
- write/read 冲突。
- read/write 冲突。
- exclusive 与重叠资源。

该属性必须覆盖不同 Agent、不同 Step 和 Direct Call。

分类失败、超时或不完整 Claim 必须生成 serial Partition，并取得 `global:unclassified` exclusive Claim。

### 9.3 并发属性

兼容 read/read Call 应在 Parallel Partition 到达队首后尽早启动。LLM-owned Call 执行数不得超过每 Step 和实例全局上限。Direct Call 不使用每 Step 上限，但必须遵守实例全局和 Adapter 上限。

后续兼容 Call 可以加入仍开放的队首 Parallel Partition。

### 9.4 Yield 属性

无论完成顺序如何：

```text
yielded_call_ordinals = sorted(original_call_ordinals)
```

所有 Call 必须先进入 `COMPLETED`。Store 才能执行 Yield。

### 9.5 失败隔离

一个 Call 失败、超时或取消后：

- 同 Partition 其他 Call 继续。
- 后续 Partition 继续。
- 失败 Result 保持原始 ordinal。
- Result 仍按原始顺序 Yield。

## 10. Model stream 测试

使用 Provider fake 逐字节发送：

- Text delta。
- Tool start。
- 分片 JSON。
- Tool end。
- 多个连续 Tool block。
- Tool 后继续输出文本。
- Stream end。
- Stream error。

Call 只能在 Tool end 后创建。普通文本和 Markdown JSON 不得创建 Call。

完整 Tool block 必须在 Stream end 前进入 Policy 和 Scheduler。

Stream end 或 Stream error 必须等待此前 Tool end 完成 Call 持久化，但不能等待 Call 执行完成。

Stream error 必须关闭开放 Partition。已完成 Result 保持不变。所有未完成 Call 必须形成取消或 interrupted Result。执行中 Call 的 `ActiveExecutionLease` 必须保留到底层执行 settled。失败 Step 不执行 Yield，也不自动启动下一次模型请求。

## 11. Worker 与 Result 测试

Worker 测试必须覆盖：

- 正常退出。
- 非零退出。
- 启动失败。
- 超时。
- AbortSignal。
- stdout 上限。
- stderr 上限。
- 总输出上限。
- 尽力终止进程树。

Result 测试必须覆盖：

- 每 Call 只有一个 Result。
- 文本规范化。
- 结构化 JSON。
- Provider-neutral Assistant `text` 和 `tool_use` part。
- Fork 后的 Tool Call ID 和 Result 映射。
- 截断。
- 大内容转 Artifact。
- Artifact SHA-256 和长度。
- Artifact 稳定路径在 Result 提交前保持 pending，清理任务不得删除。
- pending 路径的添加、移除和清理删除使用同一个 Artifact Coordinator 锁。
- 文件写入、hash、move 和数据库事务失败后，`finally` 移除 pending 路径。
- Normalizer 失败生成错误 Result。
- 迟到输出不修改 Result。

测试不得声称 Worker 具有 OS Sandbox。

## 12. Store 与事务测试

每个 Store Command 必须测试：

- 成功事务。
- revision 冲突。
- 关系冲突。
- 唯一约束冲突。
- 事务回滚。
- RuntimeEvent 发布失败。
- 提交后动作失败。

事件或日志失败不得回滚业务状态。

`CreateStreamCall`、`CompleteCall` 和 `YieldStepResults` 必须使用并发竞争测试。

Direct Call 测试必须验证请求摘要冲突、Concurrency Analysis、回退 exclusive Claim、实例全局上限和 Adapter 上限。测试还必须验证无 Step、无 Partition 的执行和完成分支。

取消、超时、Model stream 失败和 Run 取消测试必须验证：Call 可以先进入终态，但 `ActiveExecutionLease` 只能在 Adapter Promise settled 或 Worker 进程退出后释放。Lease 保留期间，Claim、每 Step 槽、实例槽和 Adapter 槽都保持占用。

并发 admission 竞争测试必须证明 Claim 检查、三个并发上限、Lease 保留和 `StartCallExecution` CAS 位于同一临界区。Lease 释放测试必须证明 Partition Scheduler 和 Direct Call Coordinator 都会重新检查 `QUEUED` Call。

Snapshot 测试必须覆盖 Task、Agent、AgentSession、Message、PendingMessage、Run、Step、Partition、Call、ContextItem、Result、Artifact 和 attention。Message 正文必须能通过对象 Route 读取。

## 13. Recovery 测试

故障注入至少覆盖：

- `BeginStep` 提交后、模型派发前。
- 模型流中。
- Call 创建后、派发前。
- `EXECUTING` 提交后、Worker 启动前。
- Worker 已启动、Result 提交前。
- Result 提交后、Partition 推进前。
- 所有 Result 完成后、Yield 前。
- Yield 提交后、下一 Step 前。

验收结果：

- `EXECUTING` Call 不自动重试。
- 可能有副作用时设置 `outcome_unknown=true`。
- 从未执行的 `QUEUED` Call 最多首次派发一次。
- `MODEL_STREAMING` Step 转为 `INTERRUPTED`。
- 可安全完成的 `WAITING_CALLS` Step 可以执行 Yield。
- 已提交 Result 不重复创建。
- Recovery 完成前不启动 Instance Claim Coordinator。

## 14. Node.js 与 Bun

相同测试套件必须在 Node.js 和 Bun 上运行：

- Contracts。
- HTTP。
- SQLite。
- Plugin SDK。
- Model fake。
- Partition Scheduler。
- Worker 协议。
- Recovery。

运行时专用测试只验证入口和 Adapter 差异。它不能替代共享合同测试。

默认发布先验证 Node.js。Bun 兼容失败时，发布状态必须明确，不得把未通过版本声明为兼容。

## 15. 性能基线

首个可运行实现必须测量：

- 空闲内存。
- Snapshot 延迟。
- Store queue wait。
- Context Build。
- Tool block 到 Call 创建的延迟。
- Parallel Partition 启动延迟。
- Worker 启动。
- Result normalizer。

架构阶段不编造数值预算。实现取得基线后，维护者把预算写入测试配置和本册。

性能优化不得改变分区顺序、冲突规则或 Result 顺序。

## 16. 发布条件

发布前必须满足：

- migration 从空库和上一版本升级成功。
- Access 白名单合同通过。
- Config 和 Plugin 合同通过。
- Agent 树与 Message 复制属性通过。
- Context、Fork 和 Compaction 测试通过。
- Policy 表驱动测试通过。
- 有序分区属性通过。
- Worker 和 Result 测试通过。
- Recovery 故障注入通过。
- Node.js 测试通过。
- 声明支持 Bun 时，Bun 测试通过。
- 文档链接、术语、DDL 和状态值一致。

RuntimeEvent 和日志的待定项不阻止实现原型，但发布说明必须列出尚未固定的合同。
