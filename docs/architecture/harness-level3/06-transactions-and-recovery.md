# 06 事务与恢复

本册说明每个 Store Command 必须在同一事务中提交哪些变更，以及系统如何在进程重启后恢复状态。先读通用执行器和 Finalizer。再按 22 个 `DomainStoreCommand`、SecurityStoreCommand、启动恢复和提交后动作的顺序阅读。正文解析、网络、Worker 和大文件 I/O 都必须在 SQLite 事务外执行。

#### 事务提交前后的执行顺序

```mermaid
flowchart LR
    COMMAND["Store Command"] --> PREPARE["事务外准备<br>Content · 解析 · I/O"]
    PREPARE --> TX["SQLite 事务<br>CAS · 关系 · 审计"]
    TX --> EVENTS["提交后发布事件"]
    TX --> EFFECTS["提交后效果"]
```

事务内只能执行有索引的读取、CAS、关系写入和必要的安全审计。事务提交前不得发布内存事件。如果提交后动作失败，系统必须根据当前状态记录 late Result、执行 Recovery 或返回安全错误。如果重复执行事务可能再次产生副作用，系统不得重新执行它。

## 1. Command 分类

Store Actor 接受两类写命令：

- `DomainStoreCommand` 固定为二级架构的 22 个事务。
- `SecurityStoreCommand` 只管理 Pairing Token verifier 和认证审计。

SecurityStoreCommand 不得修改二级架构定义的 17 类业务记录。该类命令包括 `RotateBrowserSessionRevision`、`RevokeBrowserSession`、`CreatePairingToken`、`RevokePairingToken` 和 `RecordAuthenticationOutcome`。

## 2. 通用执行器

```ts
async function executeDomainCommand<C extends DomainStoreCommand>(
  command: C,
): Promise<CommandResult<C>> {
  validateCommandSchema(command)
  const prepared = await prepareContentOutsideTransaction(command)

  return storeQueue.enqueue(() => {
    const result = database.transaction(() => {
      const result = dispatchDomainHandler(command, prepared)
      validateAuditSchema(result.audit)
      insertSecurityAuditEvent(result.audit)
      return result
    })()

    eventBus.publish(result.stateChanges)
    runPostCommitEffects(result.effects)
    return result.response
  })
}
```

系统必须在事务外执行正文解析、压缩、网络、Worker、keystore 和大文件 I/O。事务内只能执行有索引的读取、CAS、关系写入和安全审计。

并非所有 Domain Command 都需要安全审计。二级架构列出的关键状态必须提供审计。如果需要审计的 handler 没有返回符合 Schema 的事件，事务必须失败。

## 3. 逻辑读取顺序

所有 handler 必须按以下顺序读取并验证：

1. Resource 和 ConfigSnapshot。
2. Agent 和 Session。
3. Run 和 Step。
4. Call 和 Result。
5. Context 关系。
6. SecurityAuditEvent 输入。

SQLite 只有一个写者，因此该顺序不是为了防止数据库死锁。该顺序用于统一前置条件并减少遗漏。

## 4. FinalizeStepIfLastCall

系统只能在外层事务内调用 Finalizer。

```text
FinalizeStepIfLastCall(step_id)
  read Step and Run
  if Step.status != WAITING_CALLS
    return no_change

  read all Step Calls ordered by call_ordinal
  if any Call is non-terminal
    return no_change

  read each normal Result and PreparedResult
  if any PreparedResult is missing
    return no_change

  allocate consecutive Context ordinals
  append every call_result in call_ordinal order
  set Step = COMPLETED
  set Run = READY
  increment Step, Run, Session and context revisions
  preserve SchedulingState
  return finalized
```

Finalizer 不得读取或消费 PendingMessage，也不得把 Run 置为 `COMPLETED`。下一次 `BeginStep` 处理结果和 PendingMessage。

同一外层事务最多只能让 Finalizer 修改一次状态。Step 版本号和 `status=WAITING_CALLS` 用于防止重复追加 Result。

Cancel、`FailStepAndRun` 和 Recovery 不得调用 Finalizer。

## 5. DomainStoreCommand

### 5.1 `ActivateResource`

输入：`resource_id`、`base_revision`、`patch_digest`、已校验的 ResourceRevision。

前置条件：Resource 版本号等于 `base_revision`。草稿的 patch 摘要和 Resource kind 匹配。

在同一事务中写入：

1. 插入不可变 ResourceRevision。
2. 通过 CAS 更新 `active_revision_id` 和 Resource 版本号。
3. 把草稿标记为已消费或保留为历史输入。
4. 写配置激活审计。

如果发生冲突，系统不得修改当前生效的版本。草稿保留为 `conflict`。

### 5.2 `CreateAgent`

输入：稳定 `agent_resource_id`、可选 Context 初始内容、可选 Fork 位置。

前置条件：只接受认证用户。Agent Resource 当前生效的版本有效。Fork 来源 Session 的版本号匹配。

在同一事务中写入：

1. 创建 `parent_agent_id=null` 的 Agent。
2. 使用当前生效的 Capability 集合创建或复用 ConfigSnapshot。
3. 创建唯一 Agent Session。
4. 没有 Fork 时追加可选的初始内容。
5. 有 Fork 时复制所选 ContextEntry 和有效 Session Compaction 关系。
6. 复用 Message、Call、PreparedResult、Compaction 和 Content。

该事务不得创建空 Run。`EnqueuePendingMessage` 在收到第一条消息时创建 Run。

### 5.3 `EnqueuePendingMessage`

输入：目标 Agent、Message Content、origin、trust、producer 和可选 broadcast 目标规则。

前置条件：目标存在。LLM send 符合 Agent tree 的 Policy。终态 Child 重新激活时未超过未结束数量上限。

在同一事务中写入：

1. broadcast 时冻结接收 Agent 集合。
2. 创建一个不可变 Message。
3. 为每个目标 Session 分配 `pending_seq`。
4. 创建 PendingMessage。
5. 按当前 Run 状态创建、复用或恢复 `READY` Run。
6. Enqueue 到 `PAUSED` Run 时设置 `ACTIVE`。

如果任一目标校验失败，系统不得写入 broadcast 的任何部分。

### 5.4 `EditContextEntry`

输入：Session、预期 Context 版本号和编辑命令列表。

前置条件：全部目标 ordinal 未被最后一个有效 Compaction 锁定。命令来源为用户。

在同一事务中写入：

1. 更新 visibility、顺序或允许修改的属性。
2. 重新分配受影响 ordinal。
3. 递增 `context_revision` 和 Session 版本号。

系统不得自动修复用户生成的 Provider 非法顺序。

### 5.5 `CreateSubagent`

输入：Create Call、role、`inherit_full_context` 和可选 input。

前置条件：

- Create Call 为 `EXECUTING`。
- depth、role、全局未结束数量和每个 tree 的未结束数量都在限制内。
- LLM Create 没有 `parent_agent_id`。
- Direct Create 提供目标 Parent 和预期版本号。

快照：

- LLM Create 使用调用 Agent 当前 Step 快照。
- Direct Create 使用事务开始时目标 Parent Agent 快照。

成功写入：

1. 计算 Parent 快照、Create Policy 和 Child 配置共同允许的范围。
2. 创建或复用记录 Child 最大执行范围的 ConfigSnapshot。
3. 创建 Child Agent、唯一 Session 和 `READY` Run。
4. 按配置复制 ContextEntry 和 Session Compaction 关系。
5. 按 `pending_seq` 复制已提交 Parent PendingMessage 为 Child ContextEntry。
6. 保留来源（origin）、信任等级（trust）、生成者（producer）和内容来源记录（provenance）。
7. 不消费 Parent PendingMessage。
8. 写可选 input Message 和 ContextEntry。
9. 把 Create Call 置为 `SUCCEEDED`。
10. 写结构化 Result。

失败写入：

1. 不创建部分 Child 对象。
2. 把 Create Call 置为 `FAILED`。
3. 写不含危险正文的 Result。

无论成功或失败，LLM-owned Call 都必须创建 PreparedResult，并调用 Finalizer。

### 5.6 `BeginStep`

输入：Run ID、预期版本号，以及冻结 PendingMessage 最大序号的请求。

前置条件：Run 为 `READY`，SchedulingState 为 `ACTIVE`。Subagent 已预留并发槽。

在同一事务中写入：

1. 在事务内读取当前最大的 PendingMessage 序号。
2. 按 `pending_seq` 追加 ContextEntry。
3. 删除已消费 PendingMessage。
4. 解析 Agent 当前生效的版本。
5. 在 Child 最大执行范围内解析全部配置。
6. 创建 Step、Prompt 范围和快照。
7. 设置 `Step=MODEL_RUNNING`。
8. 设置 `Run=RUNNING` 和 current Step。

如果事务失败，调用方必须在事务外释放预留槽。

### 5.7 `CommitModelOutput`

输入：Run/Step 预期版本号、Assistant、全部 Call 请求和初始执行前检查结果。

前置条件：Run 为 `RUNNING`，current Step 匹配，Step 为 `MODEL_RUNNING`。

在同一事务中写入：

1. 追加 Assistant ContextEntry。
2. 按 ordinal 追加全部 `call_request` ContextEntry。
3. 创建全部 Call，并冻结 Definition、Policy、Review、Runtime 和 Postprocess 版本。
4. 事务提交后再发送释放 Model 槽的信号。

零 Call 时：

1. 完成 Step。
2. 有 PendingMessage 时把 Run 置为 `READY`。
3. 无 PendingMessage 时把 Run 置为 `COMPLETED`。

存在 Call 时：

1. 先设置 `Step=WAITING_CALLS + Run=WAITING`。
2. 非法或直接拒绝 Call 进入终态。
3. 每个终态 Call 写安全 Result 和 PreparedResult。
4. 全部初始判定完成后调用一次 Finalizer。

### 5.8 `CreateDirectCall`

输入：已认证客户端的请求键、可选来源 Session、原始 selector、参数、目标和 Runtime 选择。

首次请求：

1. 先创建解析前摘要。
2. 创建最小 Call，并冻结请求来源快照。
3. 解析成功后写入稳定摘要、Definition 和已解析目标摘要。
4. 校验成功时设置 `READY`。
5. 校验失败时设置 `FAILED` 并写安全 Result。

重放请求：

1. 只读取原 Call。
2. 根据原 Call 已完成的解析阶段比较对应摘要。
3. 匹配时返回原记录。
4. 不匹配时返回 key conflict，并写拒绝审计。

Direct 失败不得创建 PreparedResult。

### 5.9 `AdvanceCallGate`

输入：Review 结果、用户决定或到期检查，以及预期 Call 状态、版本号和摘要值。

前置条件：Call 为 LLM-owned，且输入分支与当前状态匹配。

状态映射：

- `allowed/approved` 进入 `READY`。
- 待复核请求发生变化、判断依赖受不可信内容影响的数据、信息不足或所有 Review Provider 都失败时，Call 进入 `WAITING_USER`。
- 硬拒绝、`denied/rejected` 或 deny mode 进入 `DENIED`。
- 到达 `approval_expires_at` 进入 `EXPIRED`。

`DENIED` 和 `EXPIRED` 分支必须在同一事务中写入安全 Result、PreparedResult 和执行前检查审计，并调用 Finalizer。

### 5.10 `StartCallExecution`

输入：Call ID、预期版本号和事务外生成的最终目标检查摘要。

前置条件：Call 为 `READY`。LLM-owned Call 的 Run 和 Step 仍处于等待状态。

同一事务中的处理：

- 暂停或缺少 Subagent 槽时，不改变 Call。
- 待复核请求发生变化或新增内容受不可信输入影响时，进入 `WAITING_USER`。
- 硬规则拒绝时，进入 `DENIED`。
- Definition、目标、凭据或资源不可用时，进入 `FAILED`。
- 全部通过时，CAS 设置 `EXECUTING`。

`DENIED` 和 `FAILED` 分支必须写入安全 Result。LLM-owned Call 还必须写入 PreparedResult，并调用 Finalizer。

只有 `EXECUTING` 分支可以在事务提交后派发 Adapter。

### 5.11 `CompleteCall`

输入：Call 预期版本号、Capture Guard 处理后的 Raw Result 和终态分类。

前置条件：Call 仍为 `EXECUTING`。

在同一事务中写入：

1. 把 Call 设置为对应终态。
2. 创建 normal Result。
3. LLM-owned Call 创建或复用 PreparedResult。
4. LLM-owned Call 调用 Finalizer。
5. 写 Capability 终态审计。

Direct Call 不得创建 PreparedResult。如果 Subagent Run 没有其他执行中请求，系统在事务提交后释放槽。

### 5.12 `RecordLateResult`

输入：终态 Call、late Result 摘要、长度和可选 Raw Content。

前置条件：Call 已终结。`(call_id, late=true)` 尚不存在。

在同一事务中写入：保存第一个 late Result。只有冻结的 Runtime 配置允许时才引用 Raw Content。

该事务不得修改 Call、创建 PreparedResult、运行 Finalizer 或写入 Context。事务提交后可以释放残留执行资源。

### 5.13 `FailStepAndRun`

输入：Run/Step 预期版本号和安全错误 Content。

前置条件：Step 仍为可失败的当前 Step。

在同一事务中写入：设置 `Step=FAILED + Run=FAILED`，保存安全错误引用。事务提交后释放 Model 槽。

该事务不调用 Finalizer。

### 5.14 `IncludeResult`

输入：Result ID、目标 Session、预期 Context 版本号和当前生效的 Postprocess 版本。

前置条件：Result 为 Direct、normal、非 late，且来源 Session 等于目标 Session。

在同一事务中写入：创建或复用 PreparedResult，并追加 `call_result` ContextEntry。递增 Session Context 版本号。

每次合法 Include 都必须新增 ContextEntry。该事务不得创建或恢复 Run。

### 5.15 `CommitCompaction`

输入：摘要 Content、截止位置、来源摘要、配置版本和预期 Session/Agent 版本号。

前置条件：来源范围和 Context 版本号未变。Child 的可用 Capability 集合不超过其最大执行范围。

在同一事务中写入：

1. 创建 Compaction。
2. 创建 `compaction` ContextEntry 和 Session 本地关系。
3. 更新 `last_compaction_id` 和 Context 版本号。
4. 刷新可用 Capability 集合。

如果发生任何失败，系统都不得留下摘要条目或只更新一部分可用 Capability 集合。

### 5.16 `RefreshAgentExposure`

输入：Agent ID、预期版本号和目标快照。

前置条件：来源为用户。Root 目标来自当前生效的集合。Child 目标不超过新的最大执行范围。

在同一事务中写入：更新 `capability_snapshot_id`。Child 同时替换 `delegated_execution_ceiling_id`。写入可用 Capability 集合刷新审计。

既有 Step 和 Call 必须保留旧快照。

### 5.17 `RetryRun`

输入：终态 Run、Session 预期版本号。

前置条件：Run 已进入终态。Child 未超过未结束数量上限。

在同一事务中写入：创建新 `READY` Run，并更新 Session current Run。旧 Run、Step 和 Call 不变。

### 5.18 `SetSchedulingState`

输入：Run 预期版本号和 `ACTIVE|PAUSED`。

前置条件：Run 非终态。

在同一事务中写入：更新 SchedulingState 和 Run 版本号。业务主状态不变。

Resume 根据原主状态继续。Pause 不得撤销已经派发的工作。

### 5.19 `CancelRun`

输入：Run 预期版本号。

前置条件：Run 非终态。

在同一事务中写入：

1. 设置目标 Run 为 `CANCELLED`。
2. 设置当前非终态 Step 为 `CANCELLED`。
3. 设置所属非终态 Call 为 `CANCELLED`。
4. 对已派发且可能有副作用的 Call 设置 `outcome_unknown=true`。
5. 写取消审计。

Parent 和 Child 之间不得级联取消。事务提交后触发 AbortSignal。系统必须拒绝迟到的 Assistant。

### 5.20 `CancelDirectCall`

输入：Direct Call 预期版本号。

前置条件：`step_id IS NULL`，且 Call 非终态。

在同一事务中写入：设置 `CANCELLED`。已派发且可能有副作用时设置 `outcome_unknown=true`。写取消审计。

事务提交后触发 AbortSignal。迟到结果只能进入 `RecordLateResult`。

### 5.21 `RecoverInterruptedWork`

输入：一个受影响 Run 的预期状态和版本号。

前置条件：启动阶段，HTTP 和 Scheduler 尚未派发工作。

在同一事务中写入：

1. `MODEL_RUNNING` Step 使 Run、Step 和非终态 sibling Call 一起进入 `INTERRUPTED`。
2. Run-owned `READY`、`PENDING_REVIEW` 或 `EXECUTING` Call 使所属 Run、Step 和非终态 sibling Call 一起中断。
3. 原状态为 `EXECUTING` 且可能有副作用时，设置 `outcome_unknown=true`。
4. 写 Recovery 审计。

系统按 Run 独立提交事务，处理范围不得扩大到 Parent。

### 5.22 `RecoverStandaloneCalls`

输入：一个不属于 Run 的 Direct Call 的预期状态和版本号。

前置条件：`step_id IS NULL`，状态为 `READY` 或 `EXECUTING`。

在同一事务中写入：设置 `INTERRUPTED`。原状态为 `EXECUTING` 且可能有副作用时，设置 `outcome_unknown=true`。写 Recovery 审计。

原客户端请求键只能返回该 Call 已中断。重试必须使用新的请求键。

## 6. SecurityStoreCommand

SecurityStoreCommand 必须使用相同的 FIFO 队列、SQLite 事务和审计校验器。

### `RotateBrowserSessionRevision`

认证或重新认证成功后，系统创建 `authenticated_clients` 记录或递增 `auth_revision`。同一事务必须插入认证成功审计。Server 只能在事务提交后签发带新版本号的 Cookie。

### `RevokeBrowserSession`

退出登录时，系统递增 `auth_revision`，并插入 Session 撤销审计。Server 只能在事务提交后清除 Cookie。旧 Cookie 在下一次请求中因版本号不匹配而失效。

### `CreatePairingToken`

系统创建独立的 `authenticated_clients` 记录，并插入 verifier、30 天到期时间和 Token 元数据。系统还必须插入 `pairing_token_created` 审计。如果任一写入失败，事务必须回滚。明文 secret 在事务外生成，只能返回一次。

### `RevokePairingToken`

系统按版本号设置 `revoked_at`，并递增绑定客户端的 `auth_revision`。同一事务必须插入 `pairing_token_revoked` 审计。Server 不缓存成功验证，因此 Token 和已派生 Browser Session 在下一次请求中失效。

### `RecordAuthenticationOutcome`

该命令只插入未与 Session 或 Token 状态写入绑定的认证结果，通常用于记录凭据校验失败。如果审计失败，系统必须拒绝认证请求。该命令不得保存 Pairing Token、Cookie 或 Session ID。

## 7. 启动恢复

HTTP Listener 和 Scheduler 必须等待以下步骤全部完成：

```text
open SQLite
apply migrations
recover every affected Run
recover every standalone Direct Call
expire overdue WAITING_USER Calls
reconcile dispatchable READY Runs
open HTTP Listener
start Scheduler
```

尚未到期且只等待用户的 `WAITING_USER` Run 必须保持等待。普通 `READY` Run、PendingMessage 和因并发限制保持 `READY` 的 Subagent Run 不变。

如果 Recovery 事务失败，启动过程必须停止或重试。系统不得跳过失败对象并开放新派发。

## 8. 事务提交后才能执行的动作

以下动作只能在事务提交后执行：

- 发布内存事件。
- 派发 Model、Adapter 或 Worker。
- 触发 AbortSignal。
- 释放进程内执行槽。
- 返回成功 HTTP 响应。

如果提交后动作失败，系统不得回滚已提交状态。Coordinator 必须根据当前状态记录 late Result、执行 Recovery 或返回安全错误。如果重复执行事务可能再次产生副作用，系统不得重新执行它。
