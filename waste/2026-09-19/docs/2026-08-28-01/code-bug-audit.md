# lens-core 代码 Bug 审计报告

- 报告日期：2026-08-29
- 代码基线：`HEAD=42d5eb1`。修复状态以当前工作树为准。
- 审计范围：当前工作树中的 TypeScript、gRPC 定义、配置装配和 SQLite Store 调用链
- 判定依据：当前源码的实际控制流和数据流
- 排除依据：不以架构文档、历史文档或注释中的目标行为替代代码证据
- 修改范围：本轮已修复 B01-B24、B26-B38、B40，并保留 B25、B39 的既定边界
- 运行边界：已运行 `pnpm run lint`、`pnpm run typecheck`、`pnpm run build`、`pnpm run secret-scan` 和 `git diff --check`。本轮未连接真实 Provider、MCP、LSP 或远程 Executor，也未做故障注入。

## 证据等级

- `静态代码确认`：源码已经直接确定缺陷行为。运行时验证只用于确认受影响场景和影响范围。
- `条件项`：源码显示缺少保护，但需要特定平台、时序、部署方式、外部服务或输入才能触发。运行时验证是必要的。

下列 Bug 条目记录初始审计基线的缺陷证据。当前工作树的修复状态和验证边界见文末状态表。

## Bug 总览

| ID | 优先级 | 证据等级 | Bug |
|---|---|---|---|
| B01 | P1 | 静态代码确认 | Executor Workspace 根路径可通过符号链接越界 |
| B02 | P1 | 静态代码确认 | 创建 Project 前的路径浏览可通过符号链接越界 |
| B03 | P1 | 条件项 | 路径校验与实际读写之间存在 TOCTOU |
| B04 | P1 | 静态代码确认 | Git 参数缺少 Workspace 边界校验 |
| B05 | P1 | 条件项 | 超时或取消只终止直接子进程 |
| B06 | P1 | 静态代码确认 | Direct Call 的取消和超时没有传递到 Executor RPC |
| B07 | P1 | 静态代码确认 | 未认证请求可先触发 Project Runtime 构建 |
| B08 | P1 | 静态代码确认 | 非 default Project 的 Direct Call 完成后无法唤醒 Agent |
| B09 | P1 | 静态代码确认 | 非 default Project 构建后不会启动已有运行对象 |
| B10 | P1 | 静态代码确认 | Idle eviction 不检查活跃 Run、Call 和 Attempt |
| B11 | P1 | 条件项 | Eviction 删除缓存后异步关闭，可能重复构建同一 Project |
| B12 | P1 | 静态代码确认 | `closeAll()` 不等待进行中的 build |
| B13 | P1 | 静态代码确认 | Store 的 `changes` 没有覆盖事务实际修改的对象 |
| B14 | P1 | 静态代码确认 | 失败或取消后创建的 `READY` Run 没有触发 Agent Runtime |
| B15 | P1 | 静态代码确认 | `grep` 截断文件后可能静默漏报 |
| B16 | P1 | 条件项 | 任意正则表达式可造成 ReDoS |
| B17 | P1 | 条件项 | MCP 响应在解析前没有大小上限 |
| B18 | P1 | 条件项 | Shutdown 宽限期后仍可能关闭正在使用的 Store |
| B19 | P2 | 条件项 | `createIfMissing` 可能先在外部创建目录再失败 |
| B20 | P2 | 条件项 | `AbortSignal` 已取消时仍会启动子进程 |
| B21 | P2 | 条件项 | 单个 stdout 或 stderr chunk 超限时截断标志错误 |
| B22 | P2 | 静态代码确认 | `read_file` 和 `grep` 的返回限制不限制读取成本 |
| B23 | P2 | 静态代码确认 | `glob` 和 `grep` 在应用 `maxResults` 前遍历完整目录 |
| B24 | P2 | 静态代码确认 | Git 输出固定 1 MiB 且响应不告知截断 |
| B25 | P2 | 条件项 | Linux 或 macOS 文件管理器失败可能返回成功 |
| B26 | P2 | 静态代码确认 | Task 级创建 Root Agent 不会创建 `READY` Run |
| B27 | P2 | 静态代码确认 | `failStepPreparation()` 终结 Step 但保留 `stream_closed=false` |
| B28 | P2 | 条件项 | 非 default Project 的并发限制不会热更新 |
| B29 | P2 | 条件项 | Project Registry 先持久化，Runtime 构建失败后留下坏记录 |
| B30 | P2 | 条件项 | Project 构建失败会泄漏 semantic validator |
| B31 | P2 | 条件项 | Project-specific Runtime Contract Digest 写入全局 metadata |
| B32 | P2 | 条件项 | 多 Project 共用 Event Log 会破坏 hash chain |
| B33 | P2 | 静态代码确认 | `ProjectRegistry.startWatching()` 没有启动调用 |
| B34 | P2 | 条件项 | 未知 Browser fingerprint 可以填满 PairStore |
| B35 | P2 | 条件项 | LSP 初始化在全局 session mutex 内等待外部进程 |
| B36 | P2 | 条件项 | Direct Call 的 fire-and-forget Promise 可能产生未处理 rejection |
| B37 | P2 | 条件项 | Executor 子进程继承完整 `process.env` |
| B38 | P2 | 条件项 | Workspace Skill Registry 不随 Workspace 路径变化刷新 |
| B39 | P2 | 条件项 | Project 间没有共享 Claim Coordinator 和全局并发计数 |
| B40 | P2 | 条件项 | 远程 Executor 使用明文 gRPC，身份头可被重放 |

## P1

### B01 Executor Workspace 根路径可通过符号链接越界

- 优先级：`P1`
- 证据等级：`静态代码确认`
- 触发条件：已验证的 Executor 调用者提交位于 `ALLOWED_PARENT_DIR` 内、但实际指向外部目录的 Workspace 根路径。该情况可以来自运行时创建或替换的符号链接，也可以来自绕过 HTTP Project 创建流程的已验证 gRPC 调用。
- 代码证据：`apps/executor/src/server.ts:93` 到 `apps/executor/src/server.ts:104` 只用 `resolve()` 和 `relative()` 做词法边界检查。`apps/executor/src/project-fs.ts:34` 和 `apps/executor/src/project-fs.ts:174` 随后对 Workspace 根调用 `realpath()`。`apps/executor/src/project-fs.ts:35` 到 `apps/executor/src/project-fs.ts:61` 把真实外部目录作为新的合法根。
- 实际影响：外部目录一旦被当作 Workspace 根，`readFile`、`writeFile`、`editFile`、`glob`、`grep`、`browseProject`、`runCommand` 和 `gitRun` 都可以在该目录执行。Executor 的允许父目录边界因此失效。
- 运行时验证：不需要运行时验证即可确认边界缺失。应在隔离目录中验证符号链接指向外部目录时各 RPC 的实际读写范围。

### B02 创建 Project 前的路径浏览可通过符号链接越界

- 优先级：`P1`
- 证据等级：`静态代码确认`
- 触发条件：调用创建 Project 前使用的 `listAllowedParent`，或使用空 `workspace_paths` 调用 `openInFileManager`，并把路径解析到允许目录外的符号链接。
- 代码证据：`apps/executor/src/server.ts:352` 到 `apps/executor/src/server.ts:365` 只检查 `resolve(ALLOWED_PARENT_DIR, path)` 的词法关系，然后直接对该路径执行 `readdir()`。无 Workspace 模式的 `openInFileManager` 在 `apps/executor/src/server.ts:413` 到 `apps/executor/src/server.ts:423` 使用相同的词法路径。`apps/executor/src/commands.ts:135` 到 `apps/executor/src/commands.ts:145` 把目标交给原生文件管理器。
- 实际影响：路径浏览可以枚举允许目录外的目录内容。文件管理器可以打开允许目录外的位置。该路径绕过了普通 Workspace RPC 使用的 `realpath()` 检查。
- 运行时验证：不需要运行时验证即可确认校验逻辑不检查真实路径。应在 Windows、Linux 和 macOS 分别验证目录符号链接的系统行为。

### B03 路径校验与实际读写之间存在 TOCTOU

- 优先级：`P1`
- 证据等级：`条件项`
- 触发条件：另一个进程或同一主机上的调用者在 Executor 完成路径校验后、执行实际文件操作前替换目录项或文件项。
- 代码证据：`apps/executor/src/project-fs.ts:40` 到 `apps/executor/src/project-fs.ts:61` 对 `existing` 执行 `lstat()` 和 `realpath()`，但返回的是未锁定的 `target`。`apps/executor/src/project-fs.ts:69` 到 `apps/executor/src/project-fs.ts:71` 随后直接调用 `readFile()`。`apps/executor/src/project-fs.ts:79` 到 `apps/executor/src/project-fs.ts:82` 随后执行 `mkdir()` 和 `writeFile()`。`apps/executor/src/project-fs.ts:92` 到 `apps/executor/src/project-fs.ts:102` 还把编辑拆成独立的读取和写入。
- 实际影响：校验时位于 Workspace 内的路径，实际使用时可能已经解析到外部符号链接。读取可能泄露外部文件。写入或编辑可能修改外部文件。编辑操作还可能基于已变化的旧内容覆盖并发修改。
- 运行时验证：需要。应使用文件替换竞态测试分别验证读、写和编辑路径，以及目标缺失时的父目录替换。

### B04 Git 参数缺少 Workspace 边界校验

- 优先级：`P1`
- 证据等级：`静态代码确认`
- 触发条件：调用 `git_run` 时使用允许的第一个子命令，并在后续参数中传入外部目录参数。
- 代码证据：`apps/executor/src/commands.ts:106` 到 `apps/executor/src/commands.ts:110` 只维护允许的子命令集合。`apps/executor/src/commands.ts:119` 到 `apps/executor/src/commands.ts:124` 只校验 `input.args[0]`，然后把全部参数传给 `git`。`apps/server/src/modules/capability/executor-adapters.ts:316` 到 `apps/server/src/modules/capability/executor-adapters.ts:330` 没有再解析或限制 Git 参数。
- 实际影响：`git clone` 的目标目录、`git init` 的目录、`git -C`、`--git-dir`、`--work-tree` 和 `git config --file` 等参数可以改变 Git 实际访问的目录。调用者可以把 Git 的读写和网络副作用带出当前 Workspace。
- 运行时验证：不需要运行时验证即可确认参数未被解析。应在临时目录验证各类 Git 路径参数的可达范围。

### B05 超时或取消只终止直接子进程

- 优先级：`P1`
- 证据等级：`条件项`
- 触发条件：Executor 执行的命令在直接子进程中派生后台进程，随后请求超时或被取消。
- 代码证据：`apps/executor/src/commands.ts:42` 到 `apps/executor/src/commands.ts:45` 的超时处理只调用 `child.kill('SIGKILL')`。`apps/executor/src/commands.ts:47` 到 `apps/executor/src/commands.ts:51` 的取消处理也只终止这个 `child`。代码没有创建进程组，也没有枚举和终止派生进程。
- 实际影响：直接子进程退出后，派生进程仍可能继续运行、持有文件、监听端口或执行命令副作用。Executor 返回超时或取消结果时，实际执行可能尚未结束。
- 运行时验证：需要。应在 Windows 和 POSIX 系统分别用会派生子进程的命令验证进程树是否残留。

### B06 Direct Call 的取消和超时没有传递到 Executor RPC

- 优先级：`P1`
- 证据等级：`静态代码确认`
- 触发条件：Direct Call 执行一个 Executor-backed Capability，随后本地 Call 被取消、超时或 Runtime 开始关闭，而远程 RPC 尚未返回。
- 代码证据：`apps/server/src/modules/executor/client.ts:125` 到 `apps/server/src/modules/executor/client.ts:141` 的 `#call()` 只把请求、metadata 和 callback 传给 gRPC 客户端。该函数没有 deadline、`AbortSignal` 或返回 RPC handle。`apps/server/src/modules/capability/executor-adapters.ts:212` 到 `apps/server/src/modules/capability/executor-adapters.ts:331` 的适配器也没有把 Direct Call 的信号传给 ExecutorClient。`apps/server/src/modules/execution/direct-call-runtime.ts:224` 到 `apps/server/src/modules/execution/direct-call-runtime.ts:231` 虽然把本地信号传给适配器，但远程调用不消费它。
- 实际影响：本地 Call 可以已经进入终态，但 Executor 仍继续读写文件、执行命令或搜索。Shutdown 的等待时间也不能约束远程 RPC 的实际执行时间。
- 运行时验证：不需要运行时验证即可确认信号和 deadline 没有进入 RPC。需要运行时验证远程副作用在取消后是否继续存在。

### B07 未认证请求可先触发 Project Runtime 构建

- 优先级：`P1`
- 证据等级：`静态代码确认`
- 触发条件：服务已经进入 `full` 模式，未通过 PairStore 鉴权的请求访问非路径限定的 `/api/v1/*` 路由。请求可以携带任意 `x-lens-project-id`。
- 代码证据：`apps/server/src/http/server.ts:475` 到 `apps/server/src/http/server.ts:488` 在鉴权前调用 `projectRuntimeManager.get(requestedProjectId)`。鉴权只在 `apps/server/src/http/server.ts:491` 到 `apps/server/src/http/server.ts:506` 执行。Runtime 构建在 `apps/server/src/modules/project/runtime-manager.ts:108` 到 `apps/server/src/modules/project/runtime-manager.ts:115` 打开数据库，在 `apps/server/src/modules/project/runtime-manager.ts:185` 到 `apps/server/src/modules/project/runtime-manager.ts:195` 注册 MCP、校验 Adapter 并执行 recovery。
- 实际影响：匿名请求可以消耗 SQLite 打开、migration、recovery 和 MCP discovery 资源。不同 Project 的构建成功、失败和响应时间还可能暴露 Project 是否存在以及初始化状态。
- 运行时验证：不需要运行时验证即可确认调用顺序。应通过未配对请求验证是否能触发数据库或 MCP 连接尝试。

### B08 非 default Project 的 Direct Call 完成后无法唤醒 Agent

- 优先级：`P1`
- 证据等级：`静态代码确认`
- 触发条件：非 default Project 中的 Agent Step 产生 Direct Call，Direct Call 完成后 Step 进入可 yield 状态，Run 需要继续执行。
- 代码证据：`apps/lens/src/launch.ts:149` 到 `apps/lens/src/launch.ts:152` 只为启动时的 `defaultComponents.directCalls` 设置 `setAgentReadyHandler()`。每个 Project 的 `DirectCallRuntime` 在 `apps/server/src/modules/project/runtime-manager.ts:141` 到 `apps/server/src/modules/project/runtime-manager.ts:148` 创建，但没有设置 handler。`apps/server/src/modules/execution/direct-call-runtime.ts:341` 到 `apps/server/src/modules/execution/direct-call-runtime.ts:345` 只在可选 handler 存在时唤醒 Agent。
- 实际影响：非 default Project 的 Direct Call 可以完成，但后续 Agent 不会被重新调度。Run 或 Agent 可能停留在 `READY`，直到其他请求偶然触发调度。
- 运行时验证：不需要运行时验证即可确认非 default Runtime 没有 handler。需要运行时验证完整的 Agent Step、Call、yield 和下一 Step 链路。

### B09 非 default Project 构建后不会启动已有运行对象

- 优先级：`P1`
- 证据等级：`静态代码确认`
- 触发条件：服务启动后首次懒加载非 default Project，或运行期间再次构建该 Project。该 Project 的数据库中已有 `READY` Agent、`QUEUED` Call 或需要维护的对象。
- 代码证据：`apps/server/src/modules/project/runtime-manager.ts:193` 到 `apps/server/src/modules/project/runtime-manager.ts:195` 的构建流程只执行 `recoverRuntime()`。`apps/lens/src/launch.ts:181` 到 `apps/lens/src/launch.ts:187` 的 `readyAgentIds()`、Queued Call `kick()`、Maintenance `start()` 和 idle eviction wiring 都位于 default Runtime 分支。
- 实际影响：非 default Project 中恢复后的 Agent 和 Call 不会自动继续。历史任务可能永久停留在 `READY` 或 `QUEUED`。Maintenance 也不会处理该 Project 的清理和保留任务。
- 运行时验证：不需要运行时验证即可确认构建代码没有这些调用。需要运行时验证重启或懒加载后的已有对象是否保持不动。

### B10 Idle eviction 不检查活跃 Run、Call 和 Attempt

- 优先级：`P1`
- 证据等级：`静态代码确认`
- 触发条件：非 default Project 的 Runtime 已超过 `maxIdleMs` 没有新的 `get()` 访问，但其中存在正在运行的 ModelAttempt、Call 或 Agent Run。
- 代码证据：`apps/server/src/modules/project/runtime-manager.ts:331` 到 `apps/server/src/modules/project/runtime-manager.ts:339` 只比较 `entry.lastAccessedAt`，删除缓存并调用 `#close()`。代码没有查询 Store 中的活跃 Run、Call 或 Attempt，也没有根据 Runtime 内部活动更新 `lastAccessedAt`。
- 实际影响：后台运行任务可以被 idle eviction 主动取消。正在执行的模型流、Executor 调用和 LSP 会话会进入关闭流程，用户会看到任务中断或需要恢复的状态。
- 运行时验证：不需要运行时验证即可确认 eviction 没有活动状态检查。需要运行时验证活跃任务在无 HTTP 访问期间是否被终止。

### B11 Eviction 删除缓存后异步关闭，可能重复构建同一 Project

- 优先级：`P1`
- 证据等级：`条件项`
- 触发条件：idle eviction 删除 Project 缓存后，`#close()` 尚未完成时收到该 Project 的新请求。
- 代码证据：`apps/server/src/modules/project/runtime-manager.ts:333` 到 `apps/server/src/modules/project/runtime-manager.ts:338` 先从 `#cache` 删除 Entry，再异步等待 `#close()`。`apps/server/src/modules/project/runtime-manager.ts:260` 到 `apps/server/src/modules/project/runtime-manager.ts:267` 在缓存不存在且没有 `#building` 记录时重新进入 `#build()`。关闭和新构建都可能访问同一个 `db_path`。
- 实际影响：同一 Project 可能同时存在旧 Runtime 和新 Runtime。两个 Store、EventBus wrapper、DirectCallRuntime 和 AgentRuntime 可能交错操作同一 SQLite。结果可能包括重复派发、关闭中的连接被继续使用和数据库锁竞争。
- 运行时验证：需要。应在 eviction 和新请求之间注入延迟，观察同一 Project 是否出现两个活动 Runtime。

### B12 `closeAll()` 不等待进行中的 build

- 优先级：`P1`
- 证据等级：`静态代码确认`
- 触发条件：`#build()` 已开始但尚未完成时调用 `closeAll()`，例如关闭流程与首次 Project 请求并发。
- 代码证据：`apps/server/src/modules/project/runtime-manager.ts:342` 到 `apps/server/src/modules/project/runtime-manager.ts:349` 只读取 `#cache`，清空缓存并关闭已缓存 Entry。它没有等待 `#building`。构建完成后，`apps/server/src/modules/project/runtime-manager.ts:285` 到 `apps/server/src/modules/project/runtime-manager.ts:291` 仍会把组件写回 `#cache`。
- 实际影响：`closeAll()` 返回后可能残留一个刚构建完成的 Runtime。该 Runtime 的 Store、validator、MCP、Maintenance 或后台任务可能继续存活，关闭后的 Executor 和日志资源则可能已经被上层释放。
- 运行时验证：不需要运行时验证即可确认 `#building` 未被纳入关闭集合。应通过延迟构建验证关闭返回后缓存是否重新出现。

### B13 Store 的 `changes` 没有覆盖事务实际修改的对象

- 优先级：`P1`
- 证据等级：`静态代码确认`
- 触发条件：客户端依赖 `entity.changed`、SSE 或分页 collection revision 获取状态变化，而变化来自包含多个 SQL 更新的 Store Command。
- 代码证据：`apps/server/src/modules/store/store.ts:8600` 到 `apps/server/src/modules/store/store.ts:8647` 只根据 `WriteResult.changes` 发布事件和递增由这些 changes 推导的 collection。`closeModelStream` 在 `apps/server/src/modules/store/store.ts:3009` 到 `apps/server/src/modules/store/store.ts:3019` 更新 Partition，在 `apps/server/src/modules/store/store.ts:3084` 到 `apps/server/src/modules/store/store.ts:3094` 更新 Run，但 `apps/server/src/modules/store/store.ts:3096` 到 `apps/server/src/modules/store/store.ts:3103` 只发布 Message、Step 和 ModelAttempt。`failModelStream` 在 `apps/server/src/modules/store/store.ts:3187` 到 `apps/server/src/modules/store/store.ts:3203` 更新 Call、Partition 和部分 Message，但 `apps/server/src/modules/store/store.ts:3213` 到 `apps/server/src/modules/store/store.ts:3219` 没有发布这些对象。`yieldStepIfReady` 在 `apps/server/src/modules/store/store.ts:3247` 到 `apps/server/src/modules/store/store.ts:3270` 更新 TurnGroup、Call、Step 和 Run，但 `apps/server/src/modules/store/store.ts:3271` 到 `apps/server/src/modules/store/store.ts:3277` 没有发布 Run 或 TurnGroup。
- 实际影响：SSE 客户端可能收不到已经提交的 Run、Call、Partition 或 partial Message 变化。对应分页 collection revision 也可能不递增。客户端会继续显示旧状态，甚至无法发现 Run 已经变成 `READY` 或终态。
- 运行时验证：不需要运行时验证即可确认部分 SQL 更新没有对应 changes。需要运行时验证确认各类客户端和分页 Route 的具体陈旧范围。

### B14 失败或取消后创建的 `READY` Run 没有触发 Agent Runtime

- 优先级：`P1`
- 证据等级：`静态代码确认`
- 触发条件：Agent 的活动 Run 失败或被取消时，Session 中仍有 PendingMessage，Store 因此创建新的 `READY` Run。
- 代码证据：`apps/server/src/modules/store/store.ts:8118` 到 `apps/server/src/modules/store/store.ts:8125` 的 `#ensurePendingRun()` 只插入数据库 Run，不返回新 Run，也不调用调度器。模型准备失败后，`apps/server/src/modules/agent/runtime.ts:1443` 到 `apps/server/src/modules/agent/runtime.ts:1450` 调用 `failStepPreparation()` 后直接返回。取消路由在 `apps/server/src/http/server.ts:1115` 到 `apps/server/src/http/server.ts:1123` 只取消现有 Attempt 和 Call，没有再次 `kick()` Agent。
- 实际影响：失败或取消后生成的 `READY` Run 可能永久停留在数据库中。PendingMessage 不会被消费，用户必须依赖另一个外部调度事件才能继续。
- 运行时验证：不需要运行时验证即可确认 `#ensurePendingRun()` 没有调度动作。需要运行时验证失败、取消和已有 PendingMessage 的组合状态。

### B15 `grep` 截断文件后可能静默漏报

- 优先级：`P1`
- 证据等级：`静态代码确认`
- 触发条件：被搜索文件大于 `maxBytesPerFile`，且匹配内容只位于读取前缀之后，同时匹配总数没有达到 `maxResults`。
- 代码证据：`apps/executor/src/server.ts:269` 到 `apps/executor/src/server.ts:275` 先完整读取文件，再只把 `bytes.subarray(0, maxBytes)` 转换为文本。`apps/executor/src/server.ts:280` 到 `apps/executor/src/server.ts:286` 只有匹配数量超过 `maxResults` 时才设置 `truncated=true`。返回值在 `apps/executor/src/server.ts:288` 直接使用该标志。
- 实际影响：结果可能漏掉文件后半部分的匹配，但响应仍返回 `truncated=false`。调用者会把不完整结果当作完整搜索结果，影响代码修改和安全审查决策。
- 运行时验证：不需要运行时验证即可确认截断标志只覆盖结果数量。需要运行时验证不同编码和换行符下的实际漏报表现。

### B16 任意正则表达式可造成 ReDoS

- 优先级：`P1`
- 证据等级：`条件项`
- 触发条件：调用者提交具有灾难性回溯特征的正则表达式，并让 Executor 在包含长文本行的文件上搜索。
- 代码证据：`apps/executor/src/project-fs.ts:217` 到 `apps/executor/src/project-fs.ts:223` 把非 literal 模式直接传给 JavaScript `RegExp`。`apps/executor/src/server.ts:270` 到 `apps/executor/src/server.ts:287` 在 Executor 事件循环中逐文件、逐行调用 `pattern.test(line)`，没有正则执行时间限制、复杂度限制或 worker 隔离。
- 实际影响：恶意模式可以长时间占用 Executor 事件循环。其他 gRPC RPC 会延迟，已认证调用者可以造成服务级可用性下降。
- 运行时验证：需要。应使用受控的长字符串和高回溯模式测量事件循环阻塞时间，并确认 gRPC cancellation 是否能打断正则执行。

### B17 MCP 响应在解析前没有大小上限

- 优先级：`P1`
- 证据等级：`条件项`
- 触发条件：配置的 MCP Server 返回超大 JSON 或 SSE 响应，或者返回大量 `tools/list` 分页。
- 代码证据：`apps/server/src/modules/mcp/client.ts:54` 到 `apps/server/src/modules/mcp/client.ts:85` 最多累计 1000 页工具，但没有累计字节数或工具数量上限。`apps/server/src/modules/mcp/client.ts:163` 到 `apps/server/src/modules/mcp/client.ts:169` 对响应调用 `response.text()`，再把完整字符串交给 `parseSseMessages()` 或 `parseJsonRpcMessage()`。结果大小限制若存在，只能在更晚的 Direct Call 结果归一化阶段应用。
- 实际影响：恶意或失控 MCP Server 可以使 Server 分配大量内存并占用 CPU。SSE 响应在解析完成前没有可见的返回上限，单个响应即可超过 Capability 的正常输出预算。
- 运行时验证：需要。应使用可控 MCP Server 返回渐增大小的 JSON 和 SSE，测量内存、解析时间和取消响应。

### B18 Shutdown 宽限期后仍可能关闭正在使用的 Store

- 优先级：`P1`
- 证据等级：`条件项`
- 触发条件：AgentRuntime 或 DirectCallRuntime 在 shutdown 宽限期内没有结束，例如外部 Adapter 忽略取消，或 Executor RPC 仍在等待。
- 代码证据：`apps/server/src/modules/agent/runtime.ts:238` 到 `apps/server/src/modules/agent/runtime.ts:247` 和 `apps/server/src/modules/execution/direct-call-runtime.ts:84` 到 `apps/server/src/modules/execution/direct-call-runtime.ts:91` 最多等待 5 秒。`apps/server/src/modules/project/runtime-manager.ts:352` 到 `apps/server/src/modules/project/runtime-manager.ts:363` 随后无论是否仍有活动对象，都执行 `finalizeShutdown()` 并关闭 Store。Direct Call 的后续回调仍在 `apps/server/src/modules/execution/direct-call-runtime.ts:339` 到 `apps/server/src/modules/execution/direct-call-runtime.ts:349` 访问 Store。
- 实际影响：晚到的 Adapter、RPC 或模型流回调可能访问已关闭的 SQLite 连接。终态提交可能失败，Promise 可能产生未处理异常，恢复时还可能留下与实际外部副作用不一致的账本。
- 运行时验证：需要。应让 Adapter 忽略取消并跨过宽限期，观察 Store close、回调和 Recovery 状态。

## P2

### B19 `createIfMissing` 可能先在外部创建目录再失败

- 优先级：`P2`
- 证据等级：`条件项`
- 触发条件：`validateWorkspacePaths` 收到允许目录内的符号链接路径，路径的末级目录不存在，但符号链接目标位于允许目录外，并且 `create_if_missing=true`。
- 代码证据：`apps/executor/src/server.ts:375` 到 `apps/executor/src/server.ts:380` 只做词法边界检查。`apps/executor/src/server.ts:382` 到 `apps/executor/src/server.ts:389` 在真实路径检查前调用 `mkdir(target, { recursive: true })`。`apps/executor/src/server.ts:396` 到 `apps/executor/src/server.ts:400` 才调用 `realpath()` 并拒绝外部目标。
- 实际影响：RPC 最终返回路径越界错误，但 `mkdir()` 可能已经在外部目录创建了新目录。失败请求因此产生了超出允许边界的持久副作用。
- 运行时验证：需要。应使用外部目标符号链接和缺失子目录验证失败后的文件系统状态。

### B20 `AbortSignal` 已取消时仍会启动子进程

- 优先级：`P2`
- 证据等级：`条件项`
- 触发条件：调用 `runProcess()` 时传入已经处于 aborted 状态的 signal，或 signal 在 `spawn()` 与监听器注册之间变为 aborted。
- 代码证据：`apps/executor/src/commands.ts:30` 到 `apps/executor/src/commands.ts:35` 先执行 `spawn()`。`apps/executor/src/commands.ts:47` 到 `apps/executor/src/commands.ts:51` 之后才注册 abort listener。代码没有先检查 `signal.aborted`，也没有使用 `spawn` 前的取消分支。
- 实际影响：已取消的请求仍可能启动一次命令。若之后没有新的 abort 事件，子进程可能一直运行到自身退出或超时。
- 运行时验证：需要。应分别传入预取消 signal 和在 `spawn` 时序窗口内取消的 signal，确认命令是否执行。

### B21 单个 stdout 或 stderr chunk 超限时截断标志错误

- 优先级：`P2`
- 证据等级：`条件项`
- 触发条件：子进程一次性输出大于 `outputLimitBytes` 的单个 stdout 或 stderr chunk，随后立即退出且没有第二个 data 事件。
- 代码证据：`apps/executor/src/commands.ts:53` 到 `apps/executor/src/commands.ts:59` 先判断当前缓冲区是否已经达到上限，再把 chunk 截取到上限。只有下一次 data 事件才会在 `apps/executor/src/commands.ts:54` 到 `apps/executor/src/commands.ts:56` 设置 `stdoutTruncated`。stderr 使用 `apps/executor/src/commands.ts:60` 到 `apps/executor/src/commands.ts:66` 的相同逻辑。
- 实际影响：返回内容已经被截断，但 `stdoutTruncated` 或 `stderrTruncated` 可能仍为 `false`。调用者无法区分完整输出和不完整输出。
- 运行时验证：需要。应让子进程一次性输出超过上限并立即退出，分别验证 stdout 和 stderr。

### B22 `read_file` 和 `grep` 的返回限制不限制读取成本

- 优先级：`P2`
- 证据等级：`静态代码确认`
- 触发条件：读取或搜索大于返回限制的文件。
- 代码证据：`apps/executor/src/project-fs.ts:69` 到 `apps/executor/src/project-fs.ts:71` 使用 `readFile()` 一次性加载完整文件。`apps/executor/src/server.ts:269` 到 `apps/executor/src/server.ts:275` 的 grep 同样先完整读取文件，再截取 `maxBytes` 前缀。Direct Call 的输出归一化发生在更晚阶段，不能减少 Executor 已经付出的读取成本。
- 实际影响：调用者可以通过大文件造成内存峰值和额外磁盘 I/O。`maxBytesPerFile` 只限制匹配输入的后续处理，不限制实际读取。
- 运行时验证：不需要运行时验证即可确认 API 调用顺序。需要运行时验证实际内存峰值和大文件下的延迟。

### B23 `glob` 和 `grep` 在应用 `maxResults` 前遍历完整目录

- 优先级：`P2`
- 证据等级：`静态代码确认`
- 触发条件：在包含大量文件的 Workspace 上调用 `glob` 或 `grep`，并设置较小的 `maxResults`。
- 代码证据：`workspaceFiles()` 在 `apps/executor/src/project-fs.ts:110` 到 `apps/executor/src/project-fs.ts:150` 递归收集全部文件并排序。`glob` 在 `apps/executor/src/server.ts:240` 到 `apps/executor/src/server.ts:248` 收集完成后才过滤和 `slice()`。`grep` 在 `apps/executor/src/server.ts:262` 到 `apps/executor/src/server.ts:270` 也先完成整个文件列表。
- 实际影响：小结果上限不能限制目录遍历、`lstat`、`readdir`、排序和数组占用。大型 Workspace 会产生不必要的延迟和内存压力。
- 运行时验证：不需要运行时验证即可确认 `maxResults` 的应用位置。需要运行时验证不同文件数量下的耗时和内存曲线。

### B24 Git 输出固定 1 MiB 且响应不告知截断

- 优先级：`P2`
- 证据等级：`静态代码确认`
- 触发条件：`git diff`、`git log`、`git show` 或其他 Git 命令输出超过 1 MiB。
- 代码证据：`apps/executor/src/commands.ts:123` 到 `apps/executor/src/commands.ts:124` 固定把 `1048576` 作为输出上限。`CommandResult` 虽在 `apps/executor/src/commands.ts:10` 到 `apps/executor/src/commands.ts:18` 包含截断字段，但 `apps/executor/src/server.ts:337` 到 `apps/executor/src/server.ts:344` 的 `gitRun` 响应只返回 exit code、stdout、stderr 和 duration，没有返回截断标志。
- 实际影响：成功的 Git 命令可以返回不完整 diff 或日志，调用者仍看到成功状态。自动化流程可能基于缺失的变更内容作出错误判断。
- 运行时验证：不需要运行时验证即可确认响应字段缺失。需要运行时验证大输出在不同平台的 chunk 行为。

### B25 Linux 或 macOS 文件管理器失败可能返回成功

- 优先级：`P2`
- 证据等级：`条件项`
- 触发条件：Linux 的 `xdg-open` 或 macOS 的 `open` 已被系统启动，但之后因无图形会话、目标无效或系统错误以非零状态退出。
- 代码证据：`apps/executor/src/commands.ts:135` 到 `apps/executor/src/commands.ts:145` 在收到 `spawn` 事件后立即 resolve，并调用 `unref()`。代码不等待退出码，也不监听后续 `close` 事件。平台命令在 `apps/executor/src/commands.ts:148` 到 `apps/executor/src/commands.ts:151` 选择。
- 实际影响：文件管理器可能没有打开目标，但 API 已返回成功。远程或 headless Executor 尤其容易把不可见的失败报告成成功。
- 运行时验证：需要。应在 Linux headless、Linux 有图形会话和 macOS 中分别验证 spawn 成功但打开失败的场景。

### B26 Task 级创建 Root Agent 不会创建 `READY` Run

- 优先级：`P2`
- 证据等级：`静态代码确认`
- 触发条件：调用 `POST /api/v1/tasks/:task_id/agents`，并提交 `initial_prompt`，期望创建后自动执行。
- 代码证据：Task 级 Route 在 `apps/server/src/http/server.ts:1014` 到 `apps/server/src/http/server.ts:1035` 调用 `store.createAgent()`，但没有传 `createReadyRun: true`。`apps/server/src/modules/store/store.ts:1421` 到 `apps/server/src/modules/store/store.ts:1427` 只有在该字段显式为 `true` 时才插入 Run。初始提示仍在 `apps/server/src/modules/store/store.ts:1429` 到 `apps/server/src/modules/store/store.ts:1437` 写入 Context。
- 实际影响：Agent 和初始提示已经写入，但没有 `READY` Run 承载执行。该提示不会自动进入 Agent Runtime，用户看不到预期的首次执行。
- 运行时验证：不需要运行时验证即可确认该 Route 的参数缺失。需要运行时验证 Agent detail、Run 列表和调度结果。

### B27 `failStepPreparation()` 终结 Step 但保留 `stream_closed=false`

- 优先级：`P2`
- 证据等级：`静态代码确认`
- 触发条件：Context preparation、模型选择或 Compaction 准备阶段失败，Agent Runtime 调用 `failStepPreparation()`。
- 代码证据：`apps/server/src/modules/store/store.ts:2170` 到 `apps/server/src/modules/store/store.ts:2189` 的 SQL 只更新 Step 的 `state`、`outcome`、`ended_at` 和 `error_code`。Step detail 在 `apps/server/src/modules/store/store.ts:651` 到 `apps/server/src/modules/store/store.ts:675` 仍从 `stream_closed` 列读取状态。该失败方法没有设置 `stream_closed` 或 `stream_closed_at`。
- 实际影响：终态 Step 的 API 仍可能报告 `stream_closed=false`。客户端可能等待一个永远不会到达的流关闭事件，诊断和状态展示也会矛盾。
- 运行时验证：不需要运行时验证即可确认 SQL 没有更新该字段。需要运行时验证具体 SSE 和 Step detail 表现。

### B28 非 default Project 的并发限制不会热更新

- 优先级：`P2`
- 证据等级：`条件项`
- 触发条件：非 default Project Runtime 已构建后修改 `instanceMax`、`perAdapterMax` 或 `perStepMax`，或者先修改配置再懒加载该 Project。
- 代码证据：`apps/server/src/modules/project/runtime-manager.ts:141` 到 `apps/server/src/modules/project/runtime-manager.ts:148` 在构建时读取配置并传给 DirectCallRuntime。`apps/lens/src/launch.ts:152` 到 `apps/lens/src/launch.ts:158` 的配置订阅只调用 default Runtime 的 `updateLimits()`。非 default Runtime 没有对应配置订阅。
- 实际影响：非 default Project 继续使用旧并发值。降低限制不会立即生效，提升限制也不会立即生效，多个 Project 的行为因此取决于各自的构建时刻。
- 运行时验证：需要。应分别在 Runtime 构建前后修改配置，观察三类限制的实际 admission 行为。

### B29 Project Registry 先持久化，Runtime 构建失败后留下坏记录

- 优先级：`P2`
- 证据等级：`条件项`
- 触发条件：创建 Project 时 Workspace 校验成功，但之后 Runtime 构建失败，例如数据库打开、Adapter 兼容性、MCP 注册或 recovery 失败。
- 代码证据：`apps/server/src/modules/project/registry.ts:87` 到 `apps/server/src/modules/project/registry.ts:112` 先把 Project 记录写入 `projects.json`。创建 Route 在 `apps/server/src/http/server.ts:691` 到 `apps/server/src/http/server.ts:698` 随后调用 `projectRuntimeManager.get()`。该调用失败后没有删除或标记刚写入的 Registry 记录。
- 实际影响：创建请求返回错误，但不可用 Project 仍留在 Registry。后续 Project 列表会再次尝试构建它，可能让列表整体失败或重复消耗初始化资源。
- 运行时验证：需要。应注入 Runtime 构建失败，检查创建响应、Registry 文件和后续 Project 列表行为。

### B30 Project 构建失败会泄漏 semantic validator

- 优先级：`P2`
- 证据等级：`条件项`
- 触发条件：Project 构建执行到 semantic validator 注册后，在 Adapter manifest 校验或 `recoverRuntime()` 阶段失败。
- 代码证据：`apps/server/src/modules/project/runtime-manager.ts:186` 到 `apps/server/src/modules/project/runtime-manager.ts:188` 把当前 Project Registry 注册到共享 ConfigRuntime。异常处理在 `apps/server/src/modules/project/runtime-manager.ts:205` 到 `apps/server/src/modules/project/runtime-manager.ts:217` 只关闭 database 或 Store，没有调用已返回的 `unregisterValidator`。该注销函数只在成功构建后保存于 `apps/server/src/modules/project/runtime-manager.ts:197` 到 `apps/server/src/modules/project/runtime-manager.ts:203`。
- 实际影响：失败 Project 的 Registry 闭包会留在共享配置校验器集合中。每次重试都可能再添加一个 validator。后续配置校验可能执行已关闭 Runtime 的逻辑，并产生陈旧错误或内存增长。
- 运行时验证：需要。应在 validator 注册后注入构建失败，重复重载配置并观察 validator 调用和错误数量。

### B31 Project-specific Runtime Contract Digest 写入全局 metadata

- 优先级：`P2`
- 证据等级：`条件项`
- 触发条件：两个 Project 的 CapabilityRegistry 不同，例如 Workspace Skill 集合不同，且客户端订阅非 default Project 的 SSE。
- 代码证据：`runtimeContractDigestFor()` 在 `apps/server/src/modules/project/runtime-manager.ts:221` 到 `apps/server/src/modules/project/runtime-manager.ts:237` 把传入 Registry 的 digest 写入合同摘要。启动装配在 `apps/lens/src/launch.ts:159` 到 `apps/lens/src/launch.ts:165` 和 `apps/lens/src/launch.ts:167` 到 `apps/lens/src/launch.ts:172` 始终使用 default Runtime 的 `components.registry` 更新共享 EventBus metadata。EventBus 在 `apps/server/src/modules/events/event-bus.ts:117` 到 `apps/server/src/modules/events/event-bus.ts:128` 保存单一全局 digest，订阅在 `apps/server/src/modules/events/event-bus.ts:145` 到 `apps/server/src/modules/events/event-bus.ts:151` 直接返回它。
- 实际影响：非 default Project 的 SSE handshake 和心跳可能携带 default Project 的 Runtime Contract Digest。客户端无法用该摘要判断当前 Project 的 Capability 合同是否发生变化，可能错误接受缓存或触发错误重同步。
- 运行时验证：需要。应创建不同 Skill 集合的两个 Project，比较各自 HTTP metadata、`subscription.ready` 和 heartbeat。

### B32 多 Project 共用 Event Log 会破坏 hash chain

- 优先级：`P2`
- 证据等级：`条件项`
- 触发条件：启用 `persistence.eventLog`，并让多个 Project Runtime 交替写入各自 SQLite。
- 代码证据：每个 Project 在 `apps/server/src/modules/project/runtime-manager.ts:88` 到 `apps/server/src/modules/project/runtime-manager.ts:97` 用同一 `shared.installRoot` 和配置路径创建独立的 `SqliteEventLog`。每个实例各自缓存 `#lastDigest`，见 `apps/server/src/modules/store/event-log.ts:98` 到 `apps/server/src/modules/store/event-log.ts:105`。追加记录使用缓存的前一个摘要，见 `apps/server/src/modules/store/event-log.ts:120` 到 `apps/server/src/modules/store/event-log.ts:142`。读取时要求 `previous_digest` 连续，见 `apps/server/src/modules/store/event-log.ts:153` 到 `apps/server/src/modules/store/event-log.ts:187`。
- 实际影响：Project A 写入后，Project B 的 EventLog 实例仍可能使用旧缓存摘要。交替写入会产生错误的 `previous_digest`，后续读取、rebuild 或诊断会报告 hash chain 无效。
- 运行时验证：需要。应启用 Event Log，让两个 Project 交替提交事务，再读取和重建日志。

### B33 `ProjectRegistry.startWatching()` 没有启动调用

- 优先级：`P2`
- 证据等级：`静态代码确认`
- 触发条件：服务运行期间由外部进程替换 `config/projects.json`，而不是通过当前进程的 `create()` 或 `synchronizeMetadata()` 修改。
- 代码证据：监听实现存在于 `apps/server/src/modules/project/registry.ts:201` 到 `apps/server/src/modules/project/registry.ts:215`。启动流程在 `apps/lens/src/launch.ts:100` 到 `apps/lens/src/launch.ts:110` 只调用 `projectRegistry.loadInitial()`。同一启动流程只对 Config 和 Pair 调用 `startWatching()`，见 `apps/lens/src/launch.ts:167` 和 `apps/lens/src/launch.ts:177`。
- 实际影响：外部新增、删除或修改的 Project 不会进入内存 Registry。HTTP 列表和 Project Runtime Manager 继续使用旧记录，直到进程重启。
- 运行时验证：不需要运行时验证即可确认启动 wiring 缺失。需要运行时验证外部原子替换文件后的缓存是否保持旧值。

### B34 未知 Browser fingerprint 可以填满 PairStore

- 优先级：`P2`
- 证据等级：`条件项`
- 触发条件：攻击者可以持续发送带不同 `x-lens-browser-fingerprint` 的未配对请求。
- 代码证据：`apps/server/src/modules/access/pair-store.ts:76` 到 `apps/server/src/modules/access/pair-store.ts:85` 在拒绝未知客户端前调用 `#appendUnknown()`。该方法在 `apps/server/src/modules/access/pair-store.ts:141` 到 `apps/server/src/modules/access/pair-store.ts:154` 只检查容量，没有速率限制、来源限制或人工确认前的临时存储。Browser fingerprint 由 `apps/server/src/modules/access/client-identity.ts:74` 到 `apps/server/src/modules/access/client-identity.ts:81` 从调用者提供的字符串计算，字符串可达到 1024 字节。
- 实际影响：攻击者可以把大量未验证记录写入 `pair.json`，直到达到 4096 条或 1 MiB。之后正常配对和授权写入可能返回 capacity 错误，PairStore 读写成本也会增加。
- 运行时验证：需要。应在隔离 PairStore 上提交大量不同 fingerprint，验证容量耗尽、响应码和恢复行为。

### B35 LSP 初始化在全局 session mutex 内等待外部进程

- 优先级：`P2`
- 证据等级：`条件项`
- 触发条件：一个新的 LSP Session 需要执行 `initialize`，而对应语言服务器启动慢、卡住或不返回响应。
- 代码证据：`apps/server/src/modules/capability/lsp-client.ts:302` 到 `apps/server/src/modules/capability/lsp-client.ts:305` 为整个 Pool 使用一个 `#sessionMutex`。`apps/server/src/modules/capability/lsp-client.ts:318` 到 `apps/server/src/modules/capability/lsp-client.ts:360` 在该锁内创建 Session 并等待 `current.request('initialize', ...)`。外部进程创建和响应处理位于 `apps/server/src/modules/capability/lsp-client.ts:59` 到 `apps/server/src/modules/capability/lsp-client.ts:78` 及 `apps/server/src/modules/capability/lsp-client.ts:88` 之后的请求流程。
- 实际影响：一个失控 LSP 的初始化会阻塞其他 Server 的 Session 创建，包括本来可以使用已建立 Session 的其他 Project 或服务器。LSP 请求延迟会扩散为全局排队。
- 运行时验证：需要。应让一个 LSP 的 initialize 不返回，同时创建第二个 Session，测量第二个请求是否被全局锁阻塞。

### B36 Direct Call 的 fire-and-forget Promise 可能产生未处理 rejection

- 优先级：`P2`
- 证据等级：`条件项`
- 触发条件：Direct Call 执行过程中发生异常，且异常发生在 `#execute()` 的内部 catch 或 finally 处理代码中，例如 Store 已关闭、Call 已删除或终态提交失败。
- 代码证据：`apps/server/src/modules/execution/direct-call-runtime.ts:180` 到 `apps/server/src/modules/execution/direct-call-runtime.ts:182` 用 `void this.#execute(lease)` 启动异步执行，没有附加最终 rejection handler。`apps/server/src/modules/execution/direct-call-runtime.ts:324` 到 `apps/server/src/modules/execution/direct-call-runtime.ts:338` 的 catch 自身仍会调用 Store。`apps/server/src/modules/execution/direct-call-runtime.ts:339` 到 `apps/server/src/modules/execution/direct-call-runtime.ts:349` 的 finally 也会读取 Call detail、yield Step 和 kick 其他对象。
- 实际影响：二次异常可以逃出 `#execute()`，形成未处理 Promise rejection。异常发生在清理阶段时，Lease、Call 和 Step 可能处于不一致状态，进程级 rejection 处理还可能影响整个 Server。
- 运行时验证：需要。应在执行和关闭、取消、Call 删除的竞态窗口注入 Store 错误，捕获 `unhandledRejection`。

### B37 Executor 子进程继承完整 `process.env`

- 优先级：`P2`
- 证据等级：`条件项`
- 触发条件：Executor 进程环境中存在凭据、Token 或其他敏感变量，并执行 `terminal_command_run`。
- 代码证据：`apps/executor/src/commands.ts:20` 到 `apps/executor/src/commands.ts:35` 创建子进程时使用 `env: { ...process.env, ...env }`。调用者传入的环境变量只是在完整父环境上覆盖或追加。Terminal Capability 的 Executor 调用位于 `apps/server/src/modules/capability/executor-adapters.ts:280` 到 `apps/server/src/modules/capability/executor-adapters.ts:299`。
- 实际影响：命令可以读取 Executor 进程的全部环境变量。若命令具有网络能力，Provider key、Pair 路径相关信息、部署 Token 或其他 Secret 可能被读取和外传。
- 运行时验证：需要。应在含有测试 Secret 的 Executor 环境中执行命令，核对子进程可见的环境变量集合。

### B38 Workspace Skill Registry 不随 Workspace 路径变化刷新

- 优先级：`P2`
- 证据等级：`条件项`
- 触发条件：Project 的 Workspace 路径被更新，旧路径和新路径中的 Skill 集合不同，且同一个 Runtime 继续被使用。
- 代码证据：`registerCoreCapabilities()` 在 `apps/server/src/modules/capability/core.ts:108` 到 `apps/server/src/modules/capability/core.ts:110` 只在 Runtime 构建时调用一次 `discoverWorkspaceSkills()`。发现的 Skill 被放入 `skillsById` 并注册，见 `apps/server/src/modules/capability/core.ts:121` 到 `apps/server/src/modules/capability/core.ts:131` 和 `apps/server/src/modules/capability/core.ts:221` 到 `apps/server/src/modules/capability/core.ts:227`。Workspace 更新在 `apps/server/src/modules/store/store.ts:381` 到 `apps/server/src/modules/store/store.ts:404` 只更新数据库路径，没有刷新 CapabilityRegistry。
- 实际影响：新 Workspace 的 Skill 不会出现在 Capability catalog。旧 Skill 仍可能保留旧的 `workspacePath` 和 `sourcePath`，只要旧文件仍存在就可能继续被加载。Capability 合同和实际 Workspace 内容因此不一致。
- 运行时验证：需要。应在 Agent 空闲时更新 Workspace，比较更新前后的 Capability catalog、Skill load 和旧路径删除后的行为。

### B39 Project 间没有共享 Claim Coordinator 和全局并发计数

- 优先级：`P2`
- 证据等级：`条件项`
- 触发条件：多个 Project 配置或解析到相同物理 Workspace，或者部署要求 `instanceMax` 约束整个进程而不是单个 Project Runtime。
- 代码证据：每个 Project 在 `apps/server/src/modules/project/runtime-manager.ts:139` 到 `apps/server/src/modules/project/runtime-manager.ts:148` 创建独立 DirectCallRuntime。该 Runtime 在 `apps/server/src/modules/execution/direct-call-runtime.ts:48` 到 `apps/server/src/modules/execution/direct-call-runtime.ts:54` 保存自己的 Lease Map 和 limits，并在 `apps/server/src/modules/execution/direct-call-runtime.ts:144` 到 `apps/server/src/modules/execution/direct-call-runtime.ts:171` 只检查本实例的 Lease。
- 实际影响：不同 Project 对同一物理目录的读写可能同时获准，导致文件和进程副作用冲突。每个 Project 都可以达到自己的 `instanceMax`，进程总并发可能超过单实例预期上限。
- 运行时验证：需要。应配置两个 Project 指向同一目录，执行冲突的写操作和并发调用，观察 claim admission 和总活动数。

### B40 远程 Executor 使用明文 gRPC，身份头可被重放

- 优先级：`P2`
- 证据等级：`条件项`
- 触发条件：Executor 监听地址可被其他主机访问，或 Server 与 Executor 之间经过不可信网络。
- 代码证据：Server 在 `apps/executor/src/server.ts:443` 到 `apps/executor/src/server.ts:451` 使用 `0.0.0.0` 和 `grpc.ServerCredentials.createInsecure()`。Client 在 `apps/server/src/modules/executor/client.ts:100` 到 `apps/server/src/modules/executor/client.ts:115` 使用 `grpc.credentials.createInsecure()`。每次请求发送的身份字段是 metadata 中的 MAC 和 hardware ID，见 `apps/server/src/modules/executor/client.ts:117` 到 `apps/server/src/modules/executor/client.ts:123`。Server 只根据这些字段计算并检查 PairStore 身份，见 `apps/executor/src/server.ts:147` 到 `apps/executor/src/server.ts:175`。
- 实际影响：网络观察者可以读取身份 metadata，并在 PairStore 允许该身份时重放请求。攻击者可以调用文件读写、命令、Git 和其他 Executor RPC。该问题只在 loopback 或受保护的本地网络之外构成远程传输风险。
- 运行时验证：需要。应在远程或容器网络中抓取测试流量，验证明文可见性、重放请求和 TLS 配置缺失。

## 已排除项

以下项目在代码审计中没有足够证据定为 Bug，因此不纳入 B01-B40。

1. **Direct Call revision**：`apps/server/src/modules/execution/direct-call-runtime.ts:188` 到 `apps/server/src/modules/execution/direct-call-runtime.ts:190` 在执行阶段重新读取 `callExecutionDetail()`。当前没有足够证据证明 revision 变化会让 Call 永久停留在 `RUNNING`。
2. **Message timeline**：`LensStore.#write()` 会通过 `#changeWithOwnership()` 补充 Message ownership，`apps/server/src/modules/store/store.ts:8844` 到 `apps/server/src/modules/store/store.ts:8888` 会根据 Message、Agent 和 Session 变化刷新 `session:*:timeline` collection。当前没有足够证据证明新增 Message 一定不会刷新 timeline。
3. **`outputLimitBytes` 的总量语义**：当前代码分别限制 stdout 和 stderr。代码不足以证明产品要求是两者合计上限，因此未单独定级。
4. **跨 Project 的 `instanceMax` 语义**：当前代码按 Project Runtime 分别计数。代码不足以证明该配置必须是进程级全局上限，因此 B39 只列为条件项。

## 当前修复状态（2026-08-29）

| 范围 | 状态 | 说明 |
|---|---|---|
| B01-B24、B26-B38、B40 | 已实现 | 生产代码和必要的架构基线已更新。当前证据为源码检查和静态质量门禁。 |
| B25 | 延期 | 保留文件管理器 `spawn` 成功即成功的行为。Linux、macOS 和 headless Executor 的成功定义仍需单独决策。 |
| B39 | 接受风险 | 不建立跨 Project Claim Coordinator。`instanceMax` 仍按 Project Runtime 局部计数。重叠 Workspace 是已知风险。 |
| 质量门禁 | 已通过 | `pnpm run lint`、`pnpm run typecheck`、`pnpm run build`、`pnpm run secret-scan` 和 `git diff --check` 均返回成功。 |

本轮的静态质量门禁不能替代运行时验收。以下验证仍未执行：

- 未启动 `lens-core` 或 Executor 服务。
- 未创建临时符号链接、文件竞态、超大文件、恶意正则或派生进程。
- 未连接真实 MCP、LSP、Provider 或远程 Executor。
- 未执行 shutdown 超时、Runtime eviction、Project 构建失败或配置热加载故障注入。
