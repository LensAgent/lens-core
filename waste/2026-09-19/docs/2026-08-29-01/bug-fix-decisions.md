# 2026-08-29 Bug 修复决策

> 本文是 F01-F24 的决策记录，不是实现完成证明。
>
> 审计依据：[code-bug-audit.md](./code-bug-audit.md)。审计时的源码基线为
> <code>HEAD=96c1bec206506db58f5588dce8fb2be0ba7be44c</code>。

## 1. 先看结论

### 1.1 当前状态

| 范围 | 状态 | 含义 |
|---|---|---|
| F01-F07 | 已确认 | 用户已经确认，可以作为后续实现和架构同步的输入。 |
| F08-F24 | 推荐待确认 | 本文给出兼顾简洁性、可靠性和性能的组合方案，但不把它当作已批准决策。 |

本文只处理 F01-F24。各项问题的严重度、确认方式、源码行号和复现结果统一见 [code-bug-audit.md](./code-bug-audit.md)。

### 1.2 已确认的七个方向

1. Call 的终态处理和必要 Yield 完成后，先释放 Lease，再唤醒调度。
2. Capability Registry 构建完成后 seal；Call 入队后不重新解释 Definition、权限或 Policy。
3. Direct Call 是 aggregate Session 中的正常 Call，与 LLM Call 共用生命周期和数据合同。
4. Executor 显式返回终止原因和终止是否确认；Worker timeout 使用 <code>WORKER_TIMEOUT</code>，已启动命令保留 <code>outcome_unknown</code>。
5. shutdown 分为停止接入/排空和销毁共享资源两个阶段。
6. Skill 可用列表属于 Session，在创建时保存；后续由用户显式管理，正文不做版本冻结。
7. 只为 <code>ConfigRuntime.replace()</code> 增加进程内串行区间，不扩大到 watcher、<code>reloadFromDisk()</code> 或外部编辑。

### 1.3 阅读顺序

- 想快速了解选择：看第 3 节。
- 想理解每个方案：看第 4 节。
- 想确认架构边界：看第 2 节和第 5 节。
- 想追溯用户确认：看第 6 节。
- 想看关键取舍：看第 7 节。

## 2. 记录边界和术语

### 2.1 记录范围

- 输入：[code-bug-audit.md](./code-bug-audit.md) 中的 F01-F24。
- 内容：修复方向、责任边界、取舍、影响范围和验收重点。
- 排除：安全问题和测试问题。
- 本次重写只整理文档，不修改生产代码。

审计文档是源码事实和复现证据的详细来源。本文只保留足以理解决策的摘要，不重复展开每一条源码调用链。质量脚本通过也不等于 F01-F24 的运行时行为已经全部正确。

### 2.2 Project、Session 和 Runtime 的边界

当前代码中的 <code>ProjectRuntimeManager</code> 是组合管理器，不是目标架构中的业务实体。它同时负责进程级共享资源和按 Project 懒加载的组件。

当前组合管理器涉及：

- 进程级共享资源：单一 SQLite Store、Artifact Coordinator、Content Store、LSP Pool、Maintenance Controller、日志和 Executor Client。
- Project 级组件：Project-scoped Store 视图、Capability Registry、<code>AgentRuntime</code>、<code>DirectCallRuntime</code>、<code>ProjectScopedEventBus</code>。

目标责任边界如下：

1. Project 只组织 Task、aggregate Session 和 Workspace，不拥有执行 Runtime 生命周期。
2. Project Scope 只保存 <code>projectId</code>，提供 Project-scoped Store 视图，并解析 Workspace 和 Capability Catalog。
3. Agent Runtime 管理 Agent/AgentSession 的执行和调度状态。
4. Direct Call 是 aggregate Session 中的正常 Call，不使用 Project 级特殊执行生命周期。
5. Config、PairStore、EventBus、Store、Artifact、Executor、日志、LSP Pool 和 Maintenance 是进程级共享服务。

本文中的 <code>ProjectRuntimeManager</code> 始终指当前代码中的类；描述目标边界时使用 Project Scope 和 Agent Runtime，不把 Project 写成执行 Runtime 的所有者。

### 2.3 必须保持的合同

- SQLite 已提交状态是业务事实来源。Runtime、EventBus、SSE、日志和缓存只能派生该状态。
- Store 是唯一 SQLite Adapter；Store 事务内不执行网络、Worker、正文解析、Compaction 或大文件 I/O。
- Project ownership 必须在共享 Store 边界得到保护，不能只依赖 Route 或当前 Runtime。
- Direct Call、LLM Call、Result、Artifact、归档、清理、历史查询和重放必须使用一致的 Session/Task/Project ownership。
- Registry、Capability Definition、Policy 和 Call 状态转换必须保留用户确认的时序；不得用后台补扫或无界重试掩盖失败。
- 需要一致性的状态转换必须使用同一事务或同一进程内临界区；外部副作用不能被伪造为已确认。

### 2.4 已识别的架构文档偏差

#### C01：Project 存储模型未同步

当前实现使用一个进程级 SQLite 和一个 Artifact 根，并忽略 Registry 记录中的 <code>db_path</code>、<code>artifacts_dir</code>。部分 Level 2、Level 3 和旧文档仍把 Registry 描述为每个 Project 的存储 locator。

当前决策方向是单一 SQLite 和单一 Artifact 根。实现或发布前必须同步相关架构、Registry 和发布说明，不能让旧 locator 合同继续作为当前规范。

#### C02：Direct Call ownership 和 HTTP Schema 未同步

当前 Route 要求 <code>session_id</code>，Store 也保存 aggregate Session；部分旧架构文字仍声明 Direct Call 不属于 Task、Session 或 Agent，且 <code>CreateDirectCallRequest</code> 不含 <code>session_id</code>。

当前决策方向是 aggregate Session ownership。实现或发布前必须同步 HTTP Schema、归档、清理、Artifact ownership、事件 ownership、Idempotency digest 和历史 Route。

## 3. 决策总览

### 3.1 已确认：F01-F07

| ID | 严重度 | 主题 | 已确认决策 |
|---|---|---|---|
| F01 | P1 | Lease 与调度 | 完成终态处理和 Yield 后释放 Lease，再同步唤醒调度。 |
| F02 | P1 | Capability Definition | Registry 和 Definition 在进程运行期间不可变；Call 入队后不重新检查权限或 Definition。 |
| F03 | P1 | Direct Call ownership | Direct Call 是 aggregate Session 中的正常 Call，与 LLM Call 共用生命周期和数据合同。 |
| F04 | P1 | Worker timeout | Executor 返回显式终止原因和确认状态；Worker timeout 使用 <code>WORKER_TIMEOUT</code> 和 <code>outcome_unknown</code>。 |
| F05 | P1 | shutdown | 先停止 ingress 和新派发，并行排空 HTTP/Runtime，最后关闭共享 Store 和其他资源。 |
| F06 | P1 | Session Skill | Session 创建时保存 Skill 列表和文件路径；只由用户显式管理，不保存版本摘要或不可变正文引用。 |
| F07 | P2 | Config CAS | 只串行化 <code>ConfigRuntime.replace()</code> 的 digest、验证、写临时文件、rename 和内存更新。 |

### 3.2 推荐待确认：F08-F24

| ID | 严重度 | 主题 | 推荐决策 |
|---|---|---|---|
| F08 | P2 | restart-only Secret | 用内存中的最新 <code>fileConfig</code> 恢复 <code>&lt;redacted&gt;</code>，不为此重读磁盘。 |
| F09 | P2 | Project 选择 | 先解析 Project，再构建 Runtime；未知 Project 保留 <code>404 PROJECT_NOT_FOUND</code>。 |
| F10 | P2 | grep 控制流 | 分开记录单文件输入截断和结果数上限；单文件截断不停止后续文件扫描。 |
| F11 | P2 | Call action | Store 按持久化 prompt kind 限制 <code>approve/reject/answer/cancel</code>。 |
| F12 | P1 | Store ownership | 用默认拒绝的 Command scope 描述表集中强制 Project ownership。 |
| F13 | P2 | 全局 Route | Route metadata 明确标记 <code>none</code> 或 <code>header</code>；全局 Route 跳过 Project Runtime 选择。 |
| F14 | P1 | Project revision | 持久化 Project-local revision，Project Snapshot、SSE 和 heartbeat 共用该值。 |
| F15 | P1 | SSE backpressure | <code>write()</code> 返回 <code>false</code> 后等待 <code>drain</code> 或连接中止，不建立第二个发送队列。 |
| F16 | P2 | Workspace 目录 | 创建前规范化和去重；失败时逆序删除本请求创建且仍为空的目录。 |
| F17 | P2 | Executor RPC 错误 | 通过 gRPC metadata 传递版本化 LensError envelope，Client 验证后恢复领域错误。 |
| F18 | P2 | Batch ownership | SQL 直接限制当前 Project；不存在或不可访问的 ID 按原顺序进入 <code>missing_ids</code>。 |
| F19 | P1 | Artifact GC | 候选扫描放在锁外；锁内读取当前引用和 pending 快照，只删除两者都没有的文件。 |
| F20 | P1 | CAS pending | 用 mutex 保护的路径引用计数替代 <code>Set&lt;string&gt;</code>。计数归零后才允许释放路径。 |
| F21 | P1 | Agent mutation | AgentRuntime mutation 复用 F12 的 Store ownership，不在 Route 和 Runtime 重复做不完整预检查。 |
| F22 | P2 | Manual Compaction | Provider 调用和 Store commit 分开捕获，保留 Store 的 <code>409 REVISION_CONFLICT</code>。 |
| F23 | P2 | LSP cancel | 在现有 Session/Mutex 边界补充 abort 检查，不重写通用 Mutex 或 Session 状态机。 |
| F24 | P1 | 队列终结 | Registry 解析失败时原子创建失败 Result、终结 <code>QUEUED</code> Call，并继续 Yield。 |

## 4. 详细决策

### 4.1 执行、Call 和 Capability

#### F01：先释放 Lease，再补调度

**问题。** 当前执行完成后先扫描队列，再删除当前 Lease。补调度看到的并发额度仍包含刚完成的 Call，可能使后续 Call 留在 <code>QUEUED</code>。

**决策。** <code>DirectCallRuntime.#execute()</code> 等待 Adapter、终态 Store 操作和必要 Yield 完成后，在现有 <code>#mutex</code> 内删除 Lease；退出临界区后，再 kick <code>QUEUED</code> Call 并唤醒 <code>READY</code> Agent。不得增加周期补扫或独立事件队列，重复 wake 必须幂等。

**影响和验收。** 检查 Lease、Call CAS、Agent wake 以及 Level 2/Level 3 中“先释放、后唤醒”的顺序。

#### F02：运行期 Registry 和 Definition 不可变

**问题。** ModelAttempt 记录了当次 Definition，但 Call 创建和执行阶段仍可能读取已刷新后的 Definition 或 Adapter。

**决策。**

- Registry 构建完成后 seal；运行期间不替换、不移除已有 <code>capability_id</code>。
- Call 入队前一次性完成参数校验、Effect 分析、并发分析和 Policy 判定。
- Call 进入 <code>QUEUED</code> 后，不重新判断权限、Assignment、Loaded 状态、Policy 或 Definition。
- Lens 不保存历史 Adapter、历史 Registry，也不做按 digest 的 Adapter 版本路由。
- <code>attempt_capability_schemas</code> 和 <code>capability_definition_digest</code> 只用于输入记录、审计和诊断，不承担运行期版本路由。
- 跨重启后的同 ID Capability 兼容性由 Capability 实现负责；Skill 正文不纳入 Lens 的版本冻结合同。

**影响和验收。** 同步 Capability Registry、Workspace refresh、Agent Assignment、ModelAttempt、Level 2 和 Level 3 03/05。F06、F24 必须使用同一套不可变 Registry 边界。

#### F04：显式保存 Worker 终止原因

**问题。** Worker timeout、普通非零退出、取消和 gRPC deadline 可能被压成同一个上层错误，无法判断命令是否启动或副作用是否可确认。

**决策。**

- Executor 区分正常退出、非零退出、Worker timeout 和取消。
- <code>CommandResult</code> 与 Executor RPC 响应返回终止原因和 <code>termination_confirmed</code>。
- RPC deadline 覆盖 Worker timeout、进程树终止宽限期和传输余量。
- Worker timeout 映射为 <code>WORKER_TIMEOUT</code>，已启动命令写 <code>outcome_unknown=true</code>。
- 启动前取消使用 <code>WORKER_CANCELLED</code>，不得启动进程；普通非零退出使用 <code>WORKER_EXIT_NONZERO</code>。
- LLM-owned Call 和 Direct Call 使用相同的 timeout Result 语义。

**影响和验收。** 同步 Executor command contract、gRPC Schema、ExecutorClient、Executor Adapter、Result normalization 和 <code>CompleteCall</code>。

#### F11：在 Store 内按 prompt kind 处理 action

**问题。** 当前 <code>/reject</code> 可以把 <code>ask_user</code> 或 MCP input-required Call 当作策略拒绝。

**决策。** Store 在同一事务内根据持久化 prompt kind 校验 action：<code>approve/reject</code> 只处理 Policy review；<code>answer</code> 处理 <code>ask_user</code> 和 MCP input-required；<code>cancel</code> 处理仍可取消的 Call。Route 不重复做状态预检查。

**影响和验收。** 检查 <code>decideCall()</code>、Policy review、用户输入、MCP input 和取消状态机。

#### F24：Capability 不可用时终结队列 Call

**问题。** <code>kick()</code> 在 Registry 解析失败时直接抛错，Call 没有 Result 和 revision 变化，长期停在 <code>QUEUED</code>。

**决策。** Coordinator 调用 Store 的 <code>failQueuedCall()</code>，在一个事务内确认 Call 仍为 <code>QUEUED</code>、创建带 <code>CAPABILITY_UNAVAILABLE</code> 原因的失败 Result、将 Call 置为终态并推进正常 Yield，随后唤醒后续调度。不增加启动时全量 reconcile、历史 Adapter 或无界重试。

### 4.2 Project、Session 和 HTTP ownership

#### F03：Direct Call 使用正常 Call 合同

**问题。** Direct Call 已写入 <code>calls.session_id</code>，但部分归档、清理和活动 Call 检查仍通过 Agent Step 推导。

**决策。**

- Direct Call 属于客户端指定并经服务端校验的 aggregate Session。
- <code>calls.session_id</code> 是真实 ownership，不伪造 ModelAttempt、Step 或 Provider Tool block。
- Session、Task 和 Project 归档检查直接检查该归属下的全部非终态 Call。
- Direct Call 与 LLM Call 共用状态、审计、详情、Batch、历史分页、Result、Artifact、重放、归档和受控清理。
- 不增加 Direct Call 专用历史账本、永久保留规则或 tombstone。

**影响和验收。** 同步 HTTP Schema、Level 2、Level 3 02A/03、Store 归档查询、清理事务、Artifact ownership 和历史 Route。

#### F06：Session Skill Snapshot，由用户显式管理

**问题。** Workspace refresh 会修改 Project 全局 Skill Registry，可能影响不相关 Workspace、Agent 或历史 ModelAttempt。

**决策。**

- Session 创建时生成并持久化 Skill 列表，每项保存 Skill ID、Skill 文件路径、简要描述和 <code>eager|defer</code>。
- <code>eager</code> 摘要在 Session 创建时注入 system prompt，并随 Session 保存。
- <code>list_skills</code> 返回当前列表；<code>load_skill</code> 按保存路径读取当前文件正文。
- <code>capability_search</code> 返回与 <code>list_skills</code> 相同的列表和字段，不通过 <code>load</code> 替换 Project Registry Definition。
- Workspace 文件变化、Capability discovery 和 Registry 状态不会自动刷新 Session 列表。
- 用户可以显式添加、删除、刷新 Skill 或修改 <code>eager|defer</code>，并通过 Session revision CAS 更新列表。
- Skill mutation 只影响后续 ModelAttempt；当前 Attempt 的 system prompt、Tool list 和输入不变。
- Lens 不保存版本摘要、内容 digest 或不可变正文引用。工作期间正文变化和兼容性由用户负责。

**影响和验收。** 同步 Session Schema、Model Context 构建、Skill discovery、Capability Route、Agent Runtime，以及 Level 2/Level 3 03/04/05。Session 列表不能由 Project Runtime 统一持有。

#### F09：Project 解析与 Runtime 构建分层

**问题。** 未知 Project 的 <code>PROJECT_NOT_FOUND</code> 在 Runtime 构建错误边界中被重新包装为 HTTP 503。

**决策。** 先从 Project Registry 解析并校验 Project；不存在时原样返回 <code>404 PROJECT_NOT_FOUND</code>；只有已解析 Project 的 Runtime/组件构建失败才转换为 503 blocker。不维护错误 allowlist，也不在 HTTP 层重复查询 Project。

#### F12：Project ownership 由 Project-scoped Store 集中强制

**问题。** 方法登记表漏掉部分 Session、Context、Run 和 ContextOverride Command，Route 可以通过共享 Store 访问其他 Project 的实体。

**决策。** 用 Command scope 描述表声明实体及解析方式；所有实体 Command 都执行 ownership 检查；未登记或无法确定 scope 的 Command 默认拒绝；Route 和 Runtime 不重复实现同一规则；Batch 使用 F18 的 Project-scoped SQL。

**影响和验收。** 覆盖 <code>sessionPage</code>、<code>runTimeline</code>、<code>turnGroups</code>、<code>editContext</code>、<code>contextOverrideTargets</code>、<code>createContextOverride</code> 及后续新增 Command。

#### F13：Route metadata 标记是否需要 Project Scope

**问题。** 全局 Hook 会让 health Route 先读取 Project header 并构建 Project Runtime，导致固定健康响应依赖 Project。

**决策。** Route metadata 使用 <code>projectScope=none|header</code>。Health、OpenAPI、metrics、Project registry 等全局 Route 使用 <code>none</code>；需要 Project 的 Route 使用 <code>header</code> 并按 <code>X-Lens-Project-Id</code> 选择 Scope/Runtime。用 metadata 替代 pathname 特判。

#### F18：Batch 直接按 Project 查询

**问题。** Proxy 逐个检查 ownership；其中一个 ID 属于其他 Project 时，整批提前返回 404，<code>missing_ids</code> 合同失效。

**决策。** Batch SQL 直接带当前 <code>project_id</code> 条件；不存在或属于其他 Project 的 ID 按请求原顺序进入 <code>missing_ids</code>；有效项继续返回。不增加 <code>inaccessible_ids</code>，也不逐 ID 调用详情 Route。

#### F21：Agent mutation 复用 Store ownership

**问题。** HTTP 先选择当前 Project Runtime，再把 URL 中的 <code>agent_id</code> 直接交给 Runtime；Subagent 和 Manual Compaction 的部分路径没有经过 Project ownership。

**决策。** 将 <code>createSubagent()</code>、Manual Compaction 的 source/prepare/commit 等 Store Command 纳入 F12 scope 描述表。Route 和 AgentRuntime 不再做只能保护部分路径的重复预检查；HTTP 和内部调用统一由 Project-scoped Store 保护。

### 4.3 配置、关闭、SSE 和并发

#### F05：HTTP 与 Runtime 两阶段关闭

**问题。** 当前 shutdown 先触发 Runtime/Store 关闭，Fastify 仍可能有在途 handler，导致 handler 访问已关闭的共享资源。

**决策。**

1. 设置 shutdown gate，停止新 ingress 和新执行派发。
2. 启动 Fastify close，排空已经进入的 HTTP handler。
3. 通知 Runtime 停止新操作，取消模型、Policy 和 Worker，并等待有界宽限期。
4. 排空期间保持 Store、EventBus 和 handler 需要的共享依赖可用。
5. HTTP 和 Runtime 都完成后，再关闭 Store、EventBus、ExecutorClient 和日志 sink。
6. 无法确认的对象留给 Recovery，不伪造终态。

<code>ProjectRuntimeManager.closeAll()</code> 应区分“停止/fencing”和“销毁共享资源”；<code>launch.ts</code> 负责最终顺序。

#### F07：只串行化 ConfigRuntime.replace

**问题。** 两个请求可以用同一个旧 digest 同时通过检查并竞争同一个临时文件。

**决策。** 用进程内 mutex 保护 <code>expected_file_digest</code> 比较、配置验证、临时文件写入、rename、<code>#fileDigest</code> 和 effective 状态更新。第二个相同 digest 的请求应返回 <code>409 CONFIG_CONFLICT</code>。该锁不覆盖 <code>reloadFromDisk()</code>、watcher 或外部编辑。

#### F08：从最新 file config 恢复 <code>&lt;redacted&gt;</code>

**问题。** Config PUT 从旧 <code>effectiveConfig</code> 恢复脱敏 Secret，可能把磁盘中的新 Secret 改回旧值。

**推荐决策。** Runtime 同时保留 <code>fileConfig</code> 和 <code>effectiveConfig</code>；脱敏值只从内存中的最新 <code>fileConfig</code> 恢复；<code>effectiveConfig</code> 表示当前进程实际使用的配置；PUT 不为恢复 Secret 重读磁盘。

#### F14：使用持久化 Project-local revision

**问题。** 共享 Store 的实例级 <code>state_revision</code> 会被其他 Project 的提交占用，Project 订阅看不到这些事件，却会看到 revision 跳号。

**推荐决策。** 增加 <code>project_state_revisions(project_id, revision)</code>；Project 业务写事务与该 Project revision 递增保持同一事务；Project Snapshot、SSE 事件和 heartbeat 使用 Project-local revision。实例级 revision 只作全局诊断。

#### F15：尊重 Node stream backpressure

**问题。** SSE 忽略 <code>reply.raw.write()</code> 的返回值，继续从 EventBus 取帧，内部上限无法覆盖 Node 尚未写入 socket 的数据。

**推荐决策。** <code>write()</code> 返回 <code>false</code> 时等待 <code>drain</code> 或连接 abort，等待期间不取下一帧。继续使用 EventBus 的有界队列，不建立第二个连接发送队列。

#### F17：通过 gRPC metadata 传递 LensError

**问题。** Executor Client 无法恢复稳定 Lens error code，输入错误被统一成 <code>502 EXECUTOR_UNAVAILABLE</code>。

**推荐决策。** gRPC error metadata 传递并验证 <code>lens-error-version</code>、<code>lens-error-code</code>、<code>lens-http-status</code> 和 <code>lens-retryable</code>。有效 envelope 恢复为 LensError；未知或无效 envelope 降级为 transport/unavailable 错误。

#### F19：在 Coordinator 锁内取得当前引用集

**问题。** Maintenance 先读取数据库引用，Coordinator 之后才加锁，两者之间提交的新 Artifact 可能被删除。

**推荐决策。** 锁外扫描文件系统候选；进入 Coordinator mutex 后读取一次当前数据库引用和 pending 引用计数快照；只删除同时不在两者中的候选。写入必须先 register，文件创建或复用完成后，在数据库 commit 或清理完成后才能 unregister。目录扫描不持有 mutex，不增加 quarantine、逐文件事务或全局暂停写入。

#### F20：pending 路径使用引用计数

**问题。** CAS 模式多个流程共享同一 digest 路径，但 <code>Set&lt;string&gt;</code> 无法表达多个持有者，任一次 unregister 都可能提前释放路径。

**推荐决策。** 用 <code>Map&lt;absolutePath, number&gt;</code> 替代 Set，在同一 mutex 下 register 加一、unregister 减一、计数为零才释放。缺失释放不得影响其他持有者，并记录 diagnostic。不增加 owner token、UUID 或 keyed mutex。

#### F22：保留 Manual Compaction 的 Store 冲突

**问题。** Provider/Compactor 调用和 <code>commitManualCompaction()</code> 共用一个 catch，Store 的 <code>409 REVISION_CONFLICT</code> 被改写为 <code>502 COMPACTION_FAILED</code>。

**推荐决策。** try/catch 只包围 Provider/Compactor 调用；commit 在该 catch 外执行；Provider 失败仍按 Compaction 失败处理，Store LensError 原样返回。不自动重建 Context 或重试 Provider。

#### F23：在现有 LSP 边界补充取消检查

**问题。** 已取消的调用仍可能创建 LSP Session、spawn 子进程、发送 initialize 或 document sync notification。

**推荐决策。** 在 execute 入口、取得 key mutex 后、创建 Session 前、initialize 完成后和发送 notification/request 前使用统一 <code>throwIfAborted()</code>。保留 in-flight <code>$/cancelRequest</code>；预取消不得 spawn；等待期间取消不得发送后续协议消息。不重写通用 Mutex 或 Session 状态机。

### 4.4 本地工具和文件系统

#### F10：区分输入截断和结果上限

**问题。** grep 使用同一个 <code>truncated</code> 标志表示单文件读取上限和结果数上限，前者会错误停止后续文件扫描。

**推荐决策。** 内部拆成 <code>inputTruncated</code> 和 <code>resultLimitReached</code>：单文件输入截断只影响该文件；达到结果上限才停止外层循环；对外 <code>truncated</code> 是两者的逻辑或。

#### F16：记录本请求创建的目录并在失败时回滚

**问题。** 缺失目录创建后才进行 realpath 去重；重复路径、后续 mkdir 失败或 realpath 失败时，没有清理本请求创建的空目录。

**推荐决策。** 创建前完成词法规范化和明显重复检查；按顺序创建缺失目录并记录实际创建路径；后续失败时按逆序删除仍为空的目录；外部写入使目录非空时停止删除并保留事实。不引入 staging 系统，路径数量保持有界。

## 5. 组合不变量和实现顺序

### 5.1 组合不变量

| 组合 | 必须共同成立的规则 |
|---|---|
| F02 + F06 + F24 | Registry 只保存稳定可执行 Capability；Session Skill 是数据面；缺失 Capability 通过失败 Result 终结 Call。 |
| F03 + F12 + F18 + F21 | 实体访问由 Project-scoped Store 保护；Direct Call 使用 Session ownership；Batch 使用 Project-scoped SQL。 |
| F05 + F01 | shutdown gate 停止新派发；正常 wake 在 Lease 释放后发生；关闭流程不依赖无界任务队列。 |
| F07 + F08 | replace mutex 保护 file digest 和文件写入顺序；脱敏 Secret 从最新 file config 恢复。 |
| F14 + F15 | Project-local revision 解决业务连续性；Node backpressure 解决传输流量；两者不共享第二个队列。 |
| F19 + F20 | Artifact 删除必须同时满足“当前数据库无引用”和“pending 引用计数为零”。 |

### 5.2 推荐实现顺序

F08-F24 在用户确认前仍是推荐方案。若进入实现，建议按以下顺序：

1. **先同步合同。** 更新 Level 1/2/3、CONTEXT、HTTP Schema 和 Direct Call、Skill、Project revision、Executor error、Artifact GC 相关文字。
2. **再处理 Store 和持久化。** 覆盖 F03、F06、F11、F12、F14、F18、F20、F21、F24。
3. **然后处理 Runtime 和 Adapter。** 覆盖 F01、F02、F04、F07、F08、F09、F10、F22、F23。
4. **最后处理 HTTP、SSE、shutdown、Workspace 和 Maintenance。** 覆盖 F05、F13、F15、F16、F17、F19。
5. **做组合边界检查。** 重点复查 F02/F06/F24、F03/F12/F18/F21、F07/F08、F14/F15 和 F19/F20。

### 5.3 性能约束

- Scheduler 不在每次 Call 完成后扫描全部队列；候选查询必须有界。
- Project ownership 不在 Route、Runtime 和 Store 重复查询。
- Batch ownership 使用集合 SQL，不逐 ID 查询。
- Config PUT 不因恢复脱敏 Secret 重读磁盘。
- Project revision 每个业务事务最多增加一次主键行更新。
- SSE 只保留 EventBus 有界队列和一个受 frame 上限约束的当前帧。
- Artifact pending 注册和释放保持 O(1)；GC 目录扫描不持有 Coordinator mutex。
- LSP 取消只增加边界检查，不为此重写通用 Mutex。

## 6. 决策对话记录

下表只保留会改变实现边界的结论；原始审计证据仍见 [code-bug-audit.md](./code-bug-audit.md)。

| 日期 | 主题 | 用户确认或要求 | 记录结论 |
|---|---|---|---|
| 2026-08-29 | F03 Direct Call | Direct Call 是 Session 中的正常 Call，查询、记录、重放和归属与 LLM Call 相同。 | 采用 aggregate Session ownership，不建立特殊生命周期。 |
| 2026-08-29 | F01 | 选择“释放后同步唤醒”。 | 终态和 Yield 完成后先删 Lease，再 kick 队列和唤醒 Agent。 |
| 2026-08-29 | F02 | 为保持简洁，不保留历史 Adapter/Registry；Definition 运行期间不变化；入队后不再考虑权限。 | Registry seal；不做历史版本路由，跨重启兼容由 Capability 负责。 |
| 2026-08-29 | F04 | 选择“显式终止原因”。 | Executor 区分 timeout/cancel/exit，并保留启动后的 <code>outcome_unknown</code>。 |
| 2026-08-29 | F05 | 选择“两阶段关闭”。 | 先停止 ingress/派发并排空 HTTP/Runtime，最后销毁共享资源。 |
| 2026-08-29 | F06 | 确认 Session Skill Snapshot 方向。 | Session 创建时保存列表，eager 摘要进 system prompt，提供 <code>list_skills</code>/<code>load_skill</code>，后续由用户显式管理。 |
| 2026-08-29 | F06 边界 | 不设计版本摘要或不可变内引用；工作期间 Skill 内容变化由用户负责。 | 不保存 Skill 正文版本、内容 digest 或兼容性判断。 |
| 2026-08-29 | F07 | 选择“仅串行 replace”。 | mutex 只覆盖 <code>ConfigRuntime.replace()</code>，不扩展到 watcher、reload 和外部编辑。 |
| 2026-08-29 | Project Runtime | 要求解释 Project Runtime 的职责，并要求后续直接列问题，不再调用 <code>request_user_input</code>。 | 区分当前 <code>ProjectRuntimeManager</code> 组合层、Project Scope 和 Agent Runtime；未确认项以列表记录。 |
| 2026-08-30 | F06 路径字段 | Skill 列表应保存 Skill 文件路径。 | 路径是 Session 列表的持久化元数据；<code>load_skill</code> 按该路径读取当前文件。 |
| 2026-08-30 | F08-F24 统一方案 | 要求兼顾实现简洁性、可靠性和性能。 | 使用组合方案；F01-F07 保持已确认，F08-F24 标为推荐待确认。 |

## 7. 关键取舍

为保持正文可读性，本节只记录会影响责任边界的被否决方向，不逐项重复原始 A-E 选项。

| 领域 | 不采用的方向 | 原因 |
|---|---|---|
| F02 Capability | 保存历史 Registry/Adapter，按 digest 版本化执行 | 会引入版本保留、引用计数、重启恢复和外部依赖版本化；与已确认的简洁性边界冲突。 |
| F03 Direct Call | 把 Direct Call 当作 Agent Step 之外的特殊对象 | 与 aggregate Session ownership 冲突，会继续破坏归档和清理。 |
| F05 shutdown | 立即销毁共享资源或无限等待所有请求 | 前者会让在途 handler 访问失效 Store，后者没有有界关闭和 Recovery 边界。 |
| F06 Skill | 继续动态替换 Project 全局 Skill Registry，或保存 Skill 正文版本 | 前者影响不相关 Session，后者超出已确认的职责范围。 |
| F08 Config | 用旧 effectiveConfig 恢复脱敏 Secret，或每次 PUT 重读磁盘 | 前者会覆盖新 Secret，后者扩大 I/O 和并发边界。 |
| F12/F21 ownership | 只在 Route 检查，或按 Agent ID 自动选择 Project | 无法保护内部调用，或会掩盖错误的 Project header。 |
| F14/F15 SSE | 继续使用全局 revision，或维护第二个发送队列 | 全局 revision 会制造 Project 不可见缺口，第二队列会绕过 EventBus 和 socket 的有界控制。 |
| F16 Workspace | staging rename 或把清理责任交给客户端 | 任意目标、跨卷和既有父目录不能统一原子化；客户端清理不能恢复服务端失败语义。 |
| F17 Executor | 只按 gRPC status 做固定映射，继续统一返回 502 | 同一 transport status 可能承载不同领域错误，客户端仍无法正确分类和停止重试。 |
| F18 Batch | 新增 inaccessible_ids 或整批返回 404 | 会改变现有 Schema、暴露对象存在性或丢失 Batch 部分成功语义。 |
| F19/F20 Artifact | 全局暂停写入、quarantine、owner token 或关闭 CAS 复用 | 增加维护状态、磁盘占用或接口复杂度；当前问题可以由锁内引用集和计数解决。 |
| F22/F23 | Compaction 自动重试，或为取消重写 Mutex/Session 状态机 | 会增加模型调用和状态复杂度；当前边界检查足以表达明确的冲突和取消。 |
| F24 Capability | 让缺失 Capability 的 Call 永久 QUEUED，或阻止整个 Runtime 启动 | 两者都会把单个兼容性问题变成永久阻塞；失败 Result 能保留审计并推进队列。 |

## 8. 验证边界

### 8.1 已有审计验证

审计文档记录了以下质量脚本结果：

- <code>pnpm run typecheck</code>：通过。
- <code>pnpm run lint</code>：通过。
- <code>pnpm run build</code>：通过。
- <code>pnpm run secret-scan</code>：通过。

审计还对 F01、F03、F04、F07、F08、F11、F12、F13、F14、F16、F17、F18、F19、F20、F21、F23 和 F24 执行了最小运行复现。该记录证明审计阶段观察到的问题或路径，不证明修复已经完成。

### 8.2 后续验收要求

进入实现后，至少应重新执行仓库已有脚本：

    pnpm run typecheck
    pnpm run lint
    pnpm run build
    pnpm run secret-scan

这些门禁不能替代 Provider、MCP、LSP、Executor、SSE、Recovery、shutdown、故障注入和真实跨 Project ownership 的运行验证。运行结果应与对应 F 项逐一对应，不能用一次 build 代替全部行为验收。

---

本次重写只改变信息组织和文字表达，不改变 F01-F24 的状态、用户已确认的边界或推荐方案。
