<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# 05 调用、执行和 Result

本册定义 Capability、Policy、Tool block、资源冲突、有序分区、Adapter、Worker 和 Result。

## 1. Capability Registry

Registry 合并核心和插件贡献。

```ts
export type CapabilityKind =
  | 'command'
  | 'function'
  | 'tool'
  | 'mcp'
  | 'skill'
  | 'lsp'

export interface CapabilityDefinition {
  readonly id: string
  readonly name: string
  readonly kind: CapabilityKind
  readonly inputSchema: TSchema
  readonly outputSchema?: TSchema
  readonly adapterId: string
  readonly staticEffectScope?: EffectScope
  readonly effectAnalyzerId?: string
  readonly concurrencyAnalyzerId?: string
  readonly resultNormalizerId?: string
  readonly defaultAssignment?: 'all_new_agents' | 'configured' | 'none'
  readonly timeoutMs: number
  readonly outputLimitBytes: number
}
```

Command 必须通过 Tool Definition 暴露给模型。普通文本不能创建 Command Call。

插件可以注册任何 Capability kind。插件也可以替换 Registry 或 Adapter Port。

## 2. Agent 暴露集合

Model Gateway 只发送 `agent_capabilities` 中的 Definition。Call Coordinator 也只能解析该集合中的 Capability。

手动刷新前，既有 Agent 保持原 Definition JSON 和摘要。Registry 中出现同名新 Definition 时，系统不得静默替换。

Adapter 在执行前已经不存在时，Call 使用 `CAPABILITY_UNAVAILABLE` 失败。

## 3. Effect Scope

```ts
export type EffectScope =
  | 'read_only'
  | 'workspace_write'
  | 'external'
  | 'full'
```

Definition 可以声明静态范围。动态 Capability 使用 Effect Analyzer。

```ts
export interface EffectAnalysisInput {
  readonly capability: CapabilityDefinition
  readonly arguments: unknown
  readonly resolvedTargets: readonly ResolvedTarget[]
}

export interface EffectAnalysis {
  readonly scope: EffectScope
  readonly reason: string
}
```

以下情况必须返回 `full`：

- 没有静态范围和 Effect Analyzer。
- Analyzer 抛错或超时。
- 参数不能完整解析。
- 目标不能规范化。
- Capability 可以执行任意命令或代码。

Shell 和通用 Command 默认是 `full`。

## 4. Policy

Policy 预设保存在当前热加载配置中。Agent 保存预设名称。

Call Coordinator 在完整 Tool block 到达时：

1. 读取 Agent 的预设名称。
2. 读取当前配置中的 Capability policy。
3. 读取 Effect Scope。
4. 计算 `auto` 或 `ask`。
5. 把使用的 policy 和 scope 写入 Call。

| policy | 自动通过范围 |
|---|---|
| `read_only` | `read_only` |
| `workspace_write` | `read_only`、`workspace_write` |
| `external` | `read_only`、`workspace_write`、`external` |
| `ask` | 无 |
| `auto_approve` | 全部 |

范围超过自动通过范围时，Call 进入 `WAITING_USER`。缺失 preset 或 Capability policy 时，也进入 `WAITING_USER`。

Policy 热加载只影响之后创建的 Call。现有 `WAITING_USER`、`QUEUED`、`EXECUTING`、`COMPLETED` 和 `YIELDED` Call 不重新判定。

用户批准后，Call 进入 `QUEUED`。用户拒绝后，Call 形成取消 Result 并进入 `COMPLETED`。

## 5. Tool block

Provider Adapter 必须明确发送 `tool_end`。Call Coordinator 不使用括号计数或普通文本猜测 Call。

处理顺序：

1. 读取 Provider Call ID。
2. 解析 Capability selector。
3. 解析完整参数 JSON。
4. 读取 Agent 暴露 Definition。
5. 校验 input Schema。
6. 解析目标。
7. 计算 Effect Scope。
8. 计算 Policy。
9. 计算并发分析。
10. 提交 `CreateStreamCall`。

步骤 2-9 在事务外执行。同一 Step 的 Tool block 必须由一个顺序协调器处理，防止两个 block 取得相同 ordinal 或开放分区。

selector、参数或 Schema 无效时，协调器仍创建 validation error Call。`requested_capability` 保存原 selector 或固定值 `<missing>`。无法解析 Definition 时，`capability_id` 和 Definition 摘要为 `null`。该 Call 不经过 Policy，固定以 `QUEUED` 进入 serial Partition。轮到该屏障时，系统生成失败 Result，不调用 Adapter。

顺序协调器把 `stream_end` 和 `stream_error` 当作屏障。它必须先完成此前所有 Tool block 的 `CreateStreamCall`，再提交 `CloseModelStream` 或 `FailModelStream`。它不等待这些 Call 执行完成。

## 6. 并发分析

```ts
export type ResourceAccess = 'read' | 'write' | 'exclusive'

export interface ResourceClaim {
  readonly key: string
  readonly access: ResourceAccess
}

export interface ConcurrencyAnalysis {
  readonly safe: boolean
  readonly claims: readonly ResourceClaim[]
  readonly reason: string
}
```

Concurrency Analyzer 必须使用完整参数和已解析目标。它不能只使用 Capability 名称。

### 6.1 资源键

资源键必须使用稳定命名空间：

```text
file:<canonical path>
directory:<canonical path>
workspace:<workspace id>
url:<canonical URL or authority>
process:<logical process id>
plugin:<plugin id>:<resource>
global:<resource>
```

Windows 文件键使用规范化绝对路径和不区分大小写的比较。无法确认 symlink、junction、别名或父子目录重叠时，Analyzer 返回不安全。

插件可以定义自己的资源键，但必须包含插件 ID。

### 6.2 冲突

两个 Claim 在以下情况冲突：

- 相同或重叠资源上的 write/write。
- 相同或重叠资源上的 write/read。
- 相同或重叠资源上的 read/write。
- 任一 Claim 为 exclusive，且资源范围相交。

read/read 默认兼容。

写操作只有在 Analyzer 明确返回 safe，且资源集合与开放分区兼容时，才可以并发。

### 6.3 Fail-closed

以下情况返回 `safe=false`：

- 没有 Concurrency Analyzer。
- Analyzer 抛错或超时。
- Claim 不完整。
- 目标解析失败。
- 资源别名不明确。
- 实现不能证明调用可以并发。

Fail-closed 结果必须包含 `key=global:unclassified, access=exclusive` 的回退 Claim。该 Claim 让无法分类的 Call 在全实例中串行。

Policy 的 `auto_approve` 不改变该结果。

## 7. 在线分区

Store 按 Tool block 到达顺序分配 `call_ordinal`。

```ts
export interface PartitionDecision {
  readonly kind: 'parallel' | 'serial'
  readonly joinOpenPartition: boolean
  readonly reason: string
}
```

`isConcurrencySafe(input, openPartition)` 使用 Concurrency Analysis 和开放分区 Claim。

分区算法：

1. 如果没有开放分区，安全 Call 创建 parallel 分区。
2. 如果安全 Call 与开放 parallel 分区兼容，它加入该分区。
3. 如果 Call 不安全或冲突，Store 关闭开放分区。
4. Store 为该 Call 创建一个 closed serial 分区。
5. serial 分区之后的安全 Call 创建新 parallel 分区。
6. `stream_end` 关闭最后一个开放 parallel 分区。

Parallel 分区到达队首后可以立即执行。只要该分区仍开放，后续兼容 Call 可以加入并立即争取并发槽。

Serial 分区只包含一个 Call。

## 8. Partition Scheduler

Scheduler 只能启动没有未完成前置分区的 Partition。

Parallel 分区中的 Call 可以并行执行。Execution admission 检查：

- 每 Step 并发上限。
- 实例全局并发上限。
- Adapter 自己的并发上限。

Instance Claim Coordinator 使用一个共享临界区完成以下动作：

1. 比较当前进程中的全部 Resource Claim。
2. 检查实例全局并发上限。
3. 检查 Adapter 并发上限。
4. 对 LLM-owned Call 检查每 Step 并发上限。
5. 保留包含 Claim 和槽的 `ActiveExecutionLease`。
6. 执行 `StartCallExecution` CAS。

CAS 失败时，Coordinator 立即释放 Lease。存在 Claim 冲突或没有可用槽时，Call 保持 `QUEUED`。正常完成时，Result 事务提交后释放 Lease。取消、超时、Model stream 失败或 Run 取消先终结 Call，但必须等到底层 Adapter Promise settled 或 Worker 进程退出后再释放 Lease。

Lease 释放后，Coordinator 必须同时唤醒 Partition Scheduler 和 Direct Call Coordinator。Recovery 必须先终结旧 `EXECUTING` Call，再启动 Coordinator。

`WAITING_USER` Call 保留在所属分区。Parallel 分区中的其他 Call 可以执行，但整个 Partition 必须等待用户决定。Serial 分区中的 `WAITING_USER` Call 会阻止后续 Partition。

Partition 完成需要：

- Partition 已关闭。
- 所有 Call 已进入 `COMPLETED` 或 `YIELDED`。

一个 Call 失败不取消同分区其他 Call。失败也不阻止后续 Partition。

## 9. Call 生命周期

```text
WAITING_USER -> QUEUED -> EXECUTING -> COMPLETED -> YIELDED
                       \-> COMPLETED -> YIELDED
```

自动通过的 Call 从 `QUEUED` 开始。

Store 使用状态和 revision CAS。只有成功提交 `QUEUED -> EXECUTING` 的执行者可以调用 Adapter。

`outcome` 独立于 state：

- `success`
- `failed`
- `cancelled`
- `interrupted`

`COMPLETED` 必须有 Result 和 outcome。`YIELDED` 表示 Result 已进入 Context。

## 10. Direct Call

Direct Call 来自已验证客户端。它不属于 Step 或 Partition。

处理顺序：

1. 校验 `Idempotency-Key`。
2. 从当前 Registry 解析 Capability。
3. 解析参数和目标。
4. 校验 Schema。
5. 使用空的开放分区计算 Effect Scope 和 Concurrency Analysis。
6. 创建带 `concurrency_json` 的 `QUEUED` Call。
7. 提交后等待 Direct Call Coordinator 派发。
8. 保存规范化 Result。

Direct Call 不经过 Agent Policy。它仍需要可用 Definition 和 Adapter。

Direct Call 也必须经过 Instance Claim Coordinator。它不参加 Step Partition 排序。Direct Call Coordinator 把 admission 交给 Instance Claim Coordinator。该 Coordinator 在共享临界区中检查实例全局并发上限、Adapter 并发上限和 Claim。Direct Call 不占用每 Step 并发槽。

`client_id + Idempotency-Key` 唯一。重复请求内容一致时，Server 返回原 Call。内容冲突时返回 `DIRECT_REQUEST_KEY_CONFLICT`。

Direct Call 通常停在 `COMPLETED`。Include 创建 ContextItem，但不改变 Direct Call state，也不复制 Result。

## 11. Adapter

```ts
export interface CapabilityAdapter {
  execute(
    input: AdapterInput,
    signal: AbortSignal
  ): Promise<AdapterOutput>
}
```

核心和插件都可以提供 Adapter。

- Function 可以在 Server 进程内执行。
- MCP 和 LSP 使用对应 Adapter。
- Skill 可以组合 Prompt、Tool 和 Command。
- 进程类 Tool 和 Command 使用 Worker。

插件 Adapter 与 Server 具有相同权限。用户负责插件和 Capability 配置。

## 12. Worker

WorkerSupervisor 使用普通子进程。

它必须设置：

- `cwd`。
- 参数数组。
- 显式环境变量。
- 超时。
- stdout 上限。
- stderr 上限。
- 总输出上限。
- AbortSignal。

超时后，Supervisor 先请求终止，再尽力终止进程树。

Harness 不提供 OS Sandbox。Worker 可以使用当前用户能够访问的文件、网络和系统资源。

配置可以向 Adapter 或 Worker 提供凭据。Harness 不承诺隔离这些凭据。日志过滤器必须删除配置 Schema 标记为 secret 的字段。

## 13. Result normalizer

每个 Adapter 输出只经过一次 Result normalizer。

```ts
export interface NormalizedResult {
  readonly text?: string
  readonly structured?: Readonly<Record<string, unknown>>
  readonly artifacts: readonly ArtifactCandidate[]
  readonly truncated: boolean
}
```

Normalizer 必须：

1. 限制总输出。
2. 规范化文本编码。
3. 规范化错误。
4. 把大内容写入 Artifact。
5. 生成一个 Result。

系统不得同时保存 Raw Result 和 PreparedResult。

Normalizer 失败时，系统创建 `outcome=failed` 的错误 Result。错误 Result 必须能安全序列化和显示。

## 14. Artifact

Artifact 文件写入应用 Artifact 目录。写入过程：

1. 为稳定路径取得 Artifact Coordinator 锁。
2. 把稳定路径加入 `pending_artifact_paths`。
3. 释放锁，并在临时路径写文件。
4. 计算 SHA-256 和字节长度。
5. 原子移动到稳定路径。
6. 提交 Artifact 和 Result 关系。
7. 在 `finally` 中取得 Artifact Coordinator 锁，并移除 pending 路径。

步骤 3-6 任一步失败时也必须执行步骤 7。清理任务必须从 pending 检查到文件删除一直持有同一把锁，并跳过 `pending_artifact_paths` 中的文件。数据库提交失败时，临时或无引用文件由维护任务清理。

Result 和 Artifact 可以被多个 Agent ContextItem 引用。

## 15. Yield

LLM-owned Result 可以乱序完成。系统不得按完成顺序写入 Context。

只有以下条件都成立时，Store 执行 Yield：

- 模型流已关闭。
- 所有 Partition 已关闭。
- 所有 Call 为 `COMPLETED`。
- Step 仍为 `WAITING_CALLS`。

Store 按 `call_ordinal` 创建 Result ContextItem，并把 Call 改为 `YIELDED`。

## 16. 超时、取消和迟到输出

每个 Call 有独立超时。超时形成 `COMPLETED + outcome=failed` Result。

取消先提交状态，再发送 AbortSignal。Call 已开始且副作用无法确认时，Store 设置 `outcome_unknown=true`。`ActiveExecutionLease` 保留到底层执行 settled。冲突或达到并发上限的 Call 在此之前保持 `QUEUED`。Lease 释放后必须重新唤醒两个调度器。

Call 进入 `COMPLETED` 后到达的输出是迟到输出。Execution Runtime 丢弃正文并写结构化日志。迟到输出不得：

- 修改 Result。
- 改变 outcome。
- 进入 Context。
- 恢复 Run。
- 启动后续分区两次。
