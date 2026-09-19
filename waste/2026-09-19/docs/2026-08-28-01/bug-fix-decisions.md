# Bug 修复决策与分类

- 日期：2026-08-28
- 对应审计：[code-bug-audit.md](./code-bug-audit.md)
- 代码基线：`HEAD=42d5eb1`。修复状态以当前工作树为准。
- 覆盖范围：B01-B40
- 当前状态：B01-B24、B26-B38、B40 已实现。B25 延期。B39 接受风险。

## 1. 决策结论

### 1.1 总体范围

本轮对 B01-B40 做全量设计，并按阶段实施。B25 暂不处理，B39 明确接受当前风险，不纳入本轮修复。除这两个项目外，其余 Bug 都需要在后续实现中关闭，或在实现前重新记录为明确的产品例外。

### 1.2 Project、Workspace 与 Runtime

- Project 是带属性的逻辑文件夹，用于组织 Task、Session 和 Workspace 信息。
- 一个 Project 可以拥有多个 Workspace。
- Project 不再负责 Runtime 生命周期，不保留 Project 级控制器作为业务执行边界。
- Runtime 按 Agent 创建轻量实例。Agent Runtime 持有 Agent/Session 的执行状态和 Agent 级调度状态，并引用共享基础服务。
- Config、PairStore、EventBus、SQLite Store、Artifact、日志、Executor、Maintenance 等基础服务在进程内共享。
- 使用单一 SQLite 和单一 Artifact 根。项目仍处于内部开发阶段，本轮不新增 migration，允许直接修改基线 DDL。
- 共享 Store 必须保持单一 SQLite writer/Store Actor 边界。不能为了实现 Agent Runtime 再为每个 Agent 或 Project 创建独立 Store 实例。

这意味着 B08-B12、B28-B33、B38 和部分 B39 不能继续按“给每个 ProjectRuntime 补一个回调”的方式修复，必须先改成 Agent Runtime 和共享服务的生命周期模型。

### 1.3 Capability、Policy 与路径

- `full_access` 是字面意义的全权限：已分配的 Capability 可以访问任意文件系统目录，不受 Workspace 路径规则限制。
- 未分配的 Tool、MCP、LSP 仍不可用；`full_access` 不扩大 Capability Assignment。
- `full_access` 直接进入 `QUEUED`，不再触发 Policy 二次询问。
- `project_write` 全部更名为 `workspace_write`，包括 PolicyValue、EffectScope、HTTP、SQLite、Adapter Manifest 和架构文档。
- `EffectScope` 中的 `full` 继续表示 Capability 的效果分类；`full_access` 是用户可选择的 Policy 语义，二者不能在代码中混写。
- `full_access` 不新增短期令牌、专用 RPC 或另一条执行链。它沿用普通调用的 Adapter/Executor 调用路径，在同一个已有的路径解析点决定是否应用 Workspace 边界。普通 Workspace-bound Capability 仍执行 Workspace 约束；`full_access` 只改变该共同路径的边界结果。

这里的“走普通调用路径”不等于把 `full_access` 错误地限制到 Workspace，也不等于给未分配 Capability 放行。实现时应避免新增独立授权系统，但必须让共同路径能够得到已确定的访问语义，否则当前 `project-fs.ts` 的 Workspace 校验会继续否定 `full_access` 的产品决策。

### 1.4 Direct Call 与 Session

- Direct Call 必须属于 Session，不再允许当前的无 Session 形式。
- 归属采用聚合 Session。Direct Call 的前端创建请求携带 Session 标识，Server 自动解析并校验其 Project、Task、聚合 Session 和可用状态关系；不自动创建新的临时 Session。
- Agent 执行需要 AgentSession 时，由 Server 从聚合 Session 上下文解析，不把一个无归属的 Direct Call 当作全局调用。
- Direct Call 的 `session_id`、持久化字段、详情响应、Artifact 归属和事件 ownership 必须保持同一语义。

当前 Level 2 在 Direct Call 条目中仍写着“它不属于 Task、aggregate Session 或 Agent”。这是已确认决策与现行规范的直接冲突，必须在实现前更新 Level 2、相关 Level 3、`CONTEXT.md`、HTTP Schema 和 SQLite DDL。

### 1.5 Artifact 命名

Artifact 名称严格使用：

```text
原文件名 + Session ID + UNIX 毫秒
```

不增加清洗、hash、UUID、递增后缀或其他可见格式。`persistArtifacts()` 需要接收 Session ID，并由统一 Artifact Store 生成该名称。相同原文件名、Session ID 和毫秒值产生冲突时，本轮不引入额外命名策略；冲突应按统一 Artifact Store 的原子写入结果返回错误，不得静默覆盖已有 Artifact。

### 1.6 明确延期与接受风险

- **B25 延期**：暂不改变 Linux/macOS 文件管理器的 spawn-success 语义，只记录为后续跨平台行为变更项。
- **B39 接受风险**：不建立跨 Project 的 Claim Coordinator，也不把 `instanceMax` 改为进程全局计数。Project 的 Workspace 重叠并同时修改被视为用户配置责任，本轮不为该场景增加协调逻辑。

B39 与当前 Level 2 关于 Instance Claim Coordinator 的强约束存在冲突。如果项目仍要求宣称完整符合该架构，必须在发布前修改规范或重新接受 B39；本决策文档不把该风险伪装成已修复。

## 2. 根因分类

| 类别 | Bug | 共同根因 | 处理方式 |
|---|---|---|---|
| 文件系统边界与授权 | B01-B04、B19 | 路径只做词法判断、参数未解析，或校验与实际操作分离；同时需要接入 `full_access` 的共同路径语义 | 先统一路径解析/授权入口，再修复各 Executor 操作 |
| 访问面与进程安全 | B07、B34、B37、B40 | 鉴权顺序、未验证身份写入、环境继承和明文远程传输边界不足 | 作为 Access/Executor 边界问题单独关闭 |
| 取消、超时与关闭 | B05、B06、B18、B20、B21、B25、B36 | 取消只覆盖局部对象，生命周期结束后仍有回调，输出/错误状态没有完整传播 | 以统一 cancellation、shutdown 和副作用账本合同修复 |
| IO、搜索与外部响应预算 | B15-B17、B22-B24 | 返回上限晚于读取/解析/遍历，截断状态不准确 | 把预算前移到读取、遍历和解析边界 |
| Store、事务与事件一致性 | B13、B27、B29、B30、B31、B32、B33 | 事务变更集合遗漏、失败清理不完整、共享状态使用错误的所有权 | 以单一 Store writer 和提交后事件为事实源修复 |
| Agent Runtime 与调度生命周期 | B08-B12、B14、B26、B28、B38 | 运行时初始化、调度、热更新和能力刷新绑在 default/Project Runtime | 改为 Agent Runtime + 进程级共享服务，再迁移调度入口 |
| LSP 外部会话并发 | B35 | 全局锁包住外部初始化等待 | 把锁粒度缩小到同一 Session key，并设置有界初始化 |
| 产品接受项 | B25、B39 | 已确认不在当前修复范围 | 保留风险记录，不宣称已解决 |

## 3. 逐项修复建议

下表中的代码位置和触发条件以 `code-bug-audit.md` 对应 B 项为准；这里记录的是修复方向和验收重点，不重复审计原文。

### 3.1 文件系统边界与授权

| Bug | 建议 | 验收重点 |
|---|---|---|
| B01 | 把 Workspace 根和普通 Workspace-relative target 的真实路径校验集中到一个 resolver。对已存在路径和所有已存在祖先执行真实路径检查；普通调用拒绝逃出 Workspace，`full_access` 在同一 resolver 中跳过 Workspace containment，但仍只允许已分配 Capability 的普通调用链进入。 | 符号链接、junction、重解析点和根目录本身不能让普通 Capability 访问外部目录；`full_access` 按决策允许任意绝对目录。 |
| B02 | `listAllowedParent` 和无 Workspace 的文件管理器入口也必须经过真实路径解析，不能复用仅有 `resolve()`/`relative()` 的词法检查。创建前浏览和普通 Workspace RPC 使用同一边界函数。 | 外部符号链接不能被列出或打开；合法父目录下的普通目录仍可浏览。 |
| B03 | 在最终文件操作前重新确认目标及其祖先的真实身份，减少校验到读写之间的时间窗口；对能使用 no-follow/句柄相对操作的平台采用平台 Adapter，无法提供同等语义的平台不能声称完全防 TOCTOU。 | 读、写、编辑和目标缺失时的父目录替换都不能静默越界；编辑不能覆盖已发生的并发变化。 |
| B04 | 对 Git 参数做结构化解析，识别 `-C`、`--git-dir`、`--work-tree`、`--git-dir=`、`--work-tree=`、`--file`、clone/init 目标等路径参数，并把它们送入同一 Effect/Workspace resolver。普通 Workspace policy 拒绝越界，只有已授予 `full_access` 的调用走无 Workspace containment 结果。 | 所有路径型 Git 参数都被检查；不能只检查 `args[0]` 或只检查当前 cwd。 |
| B19 | `create_if_missing` 只能在真实路径和祖先边界确认后执行。先确认父目录没有越界符号链接，再创建，失败时不得留下外部目录。 | 越界请求失败后外部目标没有新目录；合法缺失目录仍可创建。 |

### 3.2 访问面与进程安全

| Bug | 建议 | 验收重点 |
|---|---|---|
| B07 | 把 Pair/TrustedIngress 鉴权放到 `projectRuntimeManager.get()` 或任何 Project/Agent Runtime 构建之前。未认证请求不得根据任意 Project ID 打开 SQLite、执行 recovery、发现 MCP 或暴露初始化差异。 | 未配对请求在 Runtime lookup 前终止，不能触发 Project 构建或外部连接。 |
| B34 | 未知 Browser fingerprint 默认只进入有界、可丢弃的待验证记录；限制单客户端速率和总容量，容量满时不得阻塞已配对身份的正常写入。 | 大量不同 fingerprint 不能耗尽 pair.json 的有效容量；合法配对操作仍可完成。 |
| B37 | 使用现有 `restrictedProcessEnvironment()` 或等价 allowlist 生成子进程环境，默认不继承完整 `process.env`。调用者显式传入的变量只在 allowlist 范围内生效。 | 测试 Secret、Provider key、Pair 路径相关变量不出现在 `terminal_command_run` 子进程环境中。 |
| B40 | 远程 Executor 必须使用配置声明的 TLS；TLS 开启时不得回退到明文。若部署只允许本机通信，应默认绑定 loopback，并把可监听 LAN/远程的模式作为明确配置。 | 抓包不能读取可重放的明文身份头；Server 与 Executor 的 TLS/监听配置在失败时明确报错。 |

### 3.3 取消、超时与关闭

| Bug | 建议 | 验收重点 |
|---|---|---|
| B05 | 为命令建立平台正确的进程组/Job Object 终止语义；超时或取消要处理派生进程，并把是否确认终止写入结果/副作用账本。 | Windows Job Object 和 POSIX 进程组下都不会留下未受控派生进程；无法确认时返回可识别的 unknown 状态。 |
| B06 | `ExecutorClient` 的普通调用接口接收 `AbortSignal` 和 deadline，并在取消时取消 gRPC RPC；Executor-backed Adapter 原样传递 Direct Call 的信号。 | 本地 Call 取消后远程 RPC 收到取消，不能继续执行未受控文件/命令副作用。 |
| B18 | 按 Level 2 的 shutdown 顺序执行：停止 ingress 和新派发，取消执行中的对象，等待有界宽限期；超时对象先被 fencing/Recovery 记录，不能让晚到回调访问已经关闭的 Store。 | 宽限期后的迟到模型流、Executor 回调和 Direct Call 清理不会对已关闭 SQLite 直接写入，也不会丢失副作用账本。 |
| B20 | `spawn()` 前先检查 `signal.aborted`，并用注册监听与启动之间的竞态安全结构处理已经发生的取消；启动失败和取消都只完成一次。 | 预取消 signal 不启动子进程；启动窗口取消不会留下孤儿命令。 |
| B21 | 在接收 chunk 时立即根据 `chunk.length` 更新截断标志，不能等下一个 data 事件；stdout 和 stderr 使用同一逻辑。 | 单个超限 chunk 后立即退出时，返回结果仍明确标记对应流已截断。 |
| B25 | 本轮不改。保留当前“spawn 成功即成功”的行为作为已知跨平台限制，后续单独决定 GUI launcher 的成功定义和 headless 行为。 | 不把 B25 标为本轮已修复。 |
| B36 | 所有 fire-and-forget 的 `#execute()` 都附加最终 rejection handler；内部 catch/finally 的 Store 失败要进入结构化日志和可诊断状态，不能形成 `unhandledRejection`。Lease 清理必须幂等。 | 关闭、取消、删除 Call 和 Store 错误竞态下没有未处理 rejection，Call/Step 最终状态可恢复。 |

### 3.4 IO、搜索与外部响应预算

| Bug | 建议 | 验收重点 |
|---|---|---|
| B15 | `grep` 只读取 `maxBytesPerFile` 时，文件被截断本身就必须设置 `truncated=true`；结果截断和输入截断使用统一字段或明确的两个字段。 | 匹配位于文件前缀之外时，调用方不会把结果误认为完整。 |
| B16 | 对正则模式设定长度/复杂度上限，并将匹配放在可终止的隔离执行单元中；literal 模式继续使用直接匹配。不能依赖 gRPC 取消打断同步 `RegExp.test()`。 | 恶意回溯模式不会阻塞 Executor 事件循环；取消能够终结搜索。 |
| B17 | MCP HTTP body 在进入 `text()` 或 SSE/JSON 解析前使用字节上限，解析器也要限制累计页数、工具数量和累计字节数；超限应返回明确错误。 | 超大 JSON、SSE 和 tools/list 分页不能无界进入内存。 |
| B22 | `read_file` 使用有界流读取；`grep` 按块读取并在达到文件预算后停止，不再先用 `readFile()` 载入完整文件。 | 大文件的读取内存和磁盘成本随上限受控，返回结果仍准确标识截断。 |
| B23 | `glob`/`grep` 使用可提前停止的目录遍历。若必须保持全局排序，使用有界排序结构或明确修改排序合同，不得先构造全部文件列表再 `slice()`。 | 小 `maxResults` 能实际减少遍历和内存开销；排序语义在合同中明确。 |
| B24 | Git 输出上限由调用设置或 Capability 配置统一提供，响应必须返回 stdout/stderr 截断信息；退出码成功不能掩盖输出不完整。 | 大 diff/log 的响应能区分完整和截断；调用方可据此停止后续自动决策。 |

### 3.5 Store、事务与事件一致性

| Bug | 建议 | 验收重点 |
|---|---|---|
| B13 | 每个 Store Command 在同一事务内声明或计算全部实际修改对象，`changes`、collection revision 和 `state_revision` 只能从已提交的完整变更集合生成。重点补齐 `closeModelStream`、`failModelStream`、`yieldStepIfReady` 的 Run/Call/Partition/TurnGroup/Message 变化。 | SQLite 已提交对象、`entity.changed`、Snapshot 和分页 collection revision 不再分叉。 |
| B27 | `failStepPreparation()` 在同一事务中设置终态字段、`stream_closed=true` 和 `stream_closed_at`；重复调用保持幂等。 | Step detail、SSE 和终态状态对流关闭的判断一致。 |
| B29 | Project Registry 写入和初始化采用可回滚/补偿的状态流程：初始化失败时移除或标记不可用记录，不能把“创建失败”暴露为可重复构建的健康 Project。 | 创建失败后 Registry、Project 列表和下一次加载不会保留坏记录或重复消耗初始化资源。 |
| B30 | Semantic validator 注册必须绑定 disposable owner，并在构建任一阶段失败时 `finally` 注销；重建不能累加同一 Project 的旧 validator。 | 构建失败重试后 validator 数量和调用集合稳定，已关闭 Store 不会被旧闭包访问。 |
| B31 | 共享服务模型下，全局 EventBus metadata 只保存真正进程级的静态合同。有效 Capability 合同摘要应按 Agent/Workspace 作用域生成；Workspace Skill 变化要刷新对应 Agent 的 digest，不能用 default Project 的 digest 填充其他订阅。若所有 Capability 确实完全全局，才可把摘要降为单一全局值。 | 不同 Agent/Workspace 的 SSE handshake、heartbeat 和 HTTP metadata 使用正确的有效合同摘要。 |
| B32 | 只保留一个共享 Event Log writer/实例，或者把追加操作放入同一 Store writer 的串行边界；禁止每个 Project/Runtime 维护独立 `#lastDigest` 缓存写同一链。 | 交替提交多个 Project/Agent 的记录后，`previous_digest` 连续，rebuild 和诊断不报 hash chain 错误。 |
| B33 | 启动时调用 `ProjectRegistry.startWatching()`，并让外部替换文件经过原子 reload、校验和失败保留最后有效内容。Agent Runtime 只读取 Registry 的当前快照。 | 外部原子替换 projects 配置后无需重启即可得到合法变化；无效替换不破坏当前状态。 |

### 3.6 Agent Runtime 与调度生命周期

| Bug | 建议 | 验收重点 |
|---|---|---|
| B08 | 把 Direct Call 完成后的 `yieldStepIfReady()`/Agent kick 接到对应 Agent Runtime，而不是只给 default Runtime 安装 handler。共享 Direct Call 服务通过 Agent ID 路由到 Agent Runtime。 | 任意 Project、任意 Agent 的 Direct Call 完成后都能继续 Run。 |
| B09 | Agent Runtime 创建或恢复后统一执行 ready Agent、queued Call、Maintenance 和 recovery 的启动动作；这些动作不能藏在 default Project 分支。共享 Maintenance 只启动一份，再按数据库事实处理对象。 | 懒加载或重启后的所有 Project/Agent 都能继续已有 READY/QUEUED 对象，且不会重复启动共享服务。 |
| B10 | eviction 的单位改为 Agent Runtime 或明确的无活动运行对象；关闭前查询 Store 中的非终态 Run、Call、Attempt，并结合 Runtime 引用计数。活动对象存在时不得因 HTTP 空闲而 eviction。 | 没有 HTTP 请求但仍有执行活动时，Runtime 不会被关闭。 |
| B11 | Runtime 生命周期使用 `OPEN -> CLOSING -> CLOSED`，从缓存移除前登记 closing promise；新请求等待关闭完成或复用正在关闭的 single-flight 状态，不能同时构建同一业务对象。 | eviction 与新请求竞态下不会同时存在两个可操作的 Store/Runtime。 |
| B12 | `closeAll()` 先停止新 build，再等待所有 in-flight build/close promise，最后关闭已构建组件；关闭返回后缓存不能重新出现。 | close 返回后没有刚完成的 build、后台任务、validator 或 Store 继续存活。 |
| B14 | 采用 `EnsurePendingRunAfterTerminal`：失败/取消终结 Run 的同一 Store 事务检查 PendingMessage 并创建新的 READY Run；提交后由对应 Agent Runtime kick，shutdown 期间不启动新 Run。 | 失败、取消、准备失败和 Recovery 都不会留下无人调度的 READY Run。 |
| B26 | Task 级创建 Root Agent 时，带有 `initial_prompt` 的请求必须显式传入 `createReadyRun: true`，提交后 kick 对应 Agent Runtime。 | Task Route 和 Session Route 对初始 Prompt 的 Run 行为一致。 |
| B28 | 并发限制由共享 ConfigRuntime 发布到所有已创建 Agent Runtime；新建 Agent 使用当前配置，已存在 Agent 在配置提交后更新。不能只更新 default Runtime。 | `instanceMax`、`perAdapterMax`、`perStepMax` 对所有 Agent 的热更新时序一致。 |
| B38 | Workspace 更新只能在 Agent 空闲条件满足时提交；提交后刷新对应 Agent Runtime 的有效 Workspace Skill Registry、Loaded Capability 视图和合同 digest。旧路径能力必须失效，不能继续由旧 registry 加载。 | 更新 Workspace 后新 Skill 可见，旧 Skill 不再从旧路径生效，运行中的 Agent 不被半途改绑。 |
| B39 | 本轮不修复跨 Project Workspace 冲突和全局 `instanceMax`。在管理界面/诊断中明确当前 `instanceMax` 的实际局部语义，并记录重叠 Workspace 的已知风险。若未来恢复 Level 2 的全局 Claim 要求，再单独设计进程级 Coordinator。 | 不把当前局部计数描述为全局限制，也不把 B39 标为已关闭。 |

### 3.7 LSP 外部会话并发

| Bug | 建议 | 验收重点 |
|---|---|---|
| B35 | `#sessionMutex` 只保护同一 `server_id + project + session_id` 的创建；在锁内不能无限等待外部 initialize。initialize 使用有界 timeout，失败只熔断当前 key，其他 LSP key 可以继续建立 Session。 | 一个卡住的 LSP initialize 不阻塞其他 Server/Project；失败 Session 可关闭并在下一次请求重建。 |

## 4. 规范与代码同步清单

实现前必须同步以下内容；否则代码修复会和当前架构文档继续互相否定。

| 主题 | 必须同步 |
|---|---|
| Policy 命名 | `PolicyValue` 增加/确认 `full_access`；所有 `project_write` 改为 `workspace_write`；保留 `EffectScope='full'` 的独立含义 |
| Full access | 在 Level 2、Level 3、Capability/Policy Schema、Adapter 合同和 HTTP metadata 中写明：已分配 Capability 可越过 Workspace，未分配 Capability 不可用；调用沿用普通 Adapter/Executor 链 |
| Project 模型 | Project 多 Workspace；Project 不持有执行 Runtime；Agent Runtime、共享 Store/Artifact/EventLog/Maintenance 的 ownership 需要替换旧 ProjectRuntime 描述 |
| Direct Call | Level 2 的 Direct Call 条目、Level 3 Direct Command、HTTP `DirectCallBody`、Call/Artifact 查询和 SQLite DDL 改为聚合 Session 归属；前端提供 Session 标识，Server 自动解析/校验 |
| Artifact | `persistArtifacts()`、Result normalizer、Artifact DDL/索引和 API 统一使用“原文件名 + Session ID + UNIX 毫秒”；冲突返回原子写入错误，不静默覆盖 |
| Event/Store | 共享 Store writer、完整 `changes`、`state_revision`/collection revision 和单一 Event Log writer 的边界写入 Level 2/Level 3 |
| Runtime lifecycle | B08-B12、B14、B28、B38 的 Agent Runtime 创建、恢复、kick、eviction、配置更新和关闭顺序写入 Level 2/Level 3 |
| 已知例外 | B25、B39 写入风险/例外清单；B39 若继续接受，必须说明它与 Instance Claim Coordinator 架构要求不一致 |

## 5. 分阶段实施顺序

### 阶段 0：先改合同和基线

1. 更新 Level 2、Level 3、`CONTEXT.md` 和相关 Schema，固定 Project/Workspace/Agent Runtime、`full_access`、`workspace_write`、Direct Call Session 和 Artifact 命名语义。
2. 直接更新基线 DDL，保持单一 SQLite 和单一 Store writer；不创建 migration。
3. 先定义共享服务 ownership、Agent Runtime 接口、统一路径 resolver、Cancellation/Shutdown 状态和 Event Log writer 边界。

### 阶段 1：关闭 P1 安全与可用性

优先处理 B01-B07、B08-B18，以及 B15-B17。顺序建议为：

1. Access 鉴权顺序、统一路径/授权 resolver、Executor 取消和进程终止。
2. Agent Runtime/共享 Store 的构建、恢复、kick、shutdown 和 eviction 生命周期。
3. Store 完整变更集合、Pending Run 和输出/响应预算。

阶段 1 完成前不能把服务宣称为多 Project 可安全运行，也不能把 `full_access` 宣称为已支持。

### 阶段 2：关闭 P2 合同与资源问题

处理 B19-B24、B26-B38（B25 除外），重点是文件读取成本、Git 输出、PairStore 容量、环境 allowlist、LSP mutex、validator 清理、Event Log 和 Workspace Skill 刷新。

### 阶段 3：重新评估接受项

- B25：按 Windows、Linux、macOS 和 headless Executor 重新定义“打开成功”，再决定是否修改。
- B39：如果产品需要跨 Project 的物理资源协调或进程级硬并发上限，恢复全局 Claim Coordinator 设计；如果继续不处理，必须更新架构合规声明。

## 6. 验证边界

本文件只记录分类、决策和修复建议，没有启动服务、修改代码或新增测试。实现阶段应根据改动范围使用仓库已有脚本：

```powershell
pnpm run typecheck
pnpm run lint
pnpm run build
pnpm run secret-scan
```

涉及 HTTP、SQLite、Store、Policy、Runtime、Executor、LSP、Artifact、Recovery 或 Shutdown 的实现，不能只用静态检查代替对应的 Contract、Integration、Process 或 Recovery 验证。测试是否恢复或新增，仍须遵守仓库 `AGENTS.md` 的当前阶段规则。

## 7. 决策对话记录

本节记录本次提问、用户回答、采用的结论和影响范围。后续每次针对本审计提出问题并收到回答后，必须在本文件追加同样格式的记录。

### 2026-08-28：剩余方案边界

| 提问主题 | 用户回答 | 记录结论 | 影响范围 |
|---|---|---|---|
| `full_access` 如何传递到 Executor | “`full_access` 不是特立独行，走跟普通调用相同的路径。” | 不增加短期授权令牌、专用 RPC 或独立防御链；复用普通 Adapter/Executor 调用路径，在共同路径中使用已确定的访问语义。 | B01-B04、B19、B40；AdapterInput、Executor RPC、路径 resolver 和相关规范 |
| Direct Call 绑定哪类 Session | 选择聚合 Session | Direct Call 绑定 aggregate Session；执行所需 AgentSession 由 Server 从聚合 Session 上下文解析。 | B06、B08、B14、B26、B36；Direct Call HTTP、Store、Artifact、事件 ownership |
| Direct Call 的 Session 来源 | “前端创建 direct call 的时候自带，自动推导。” | 前端携带 Session 标识；Server 自动解析并校验归属和状态，不创建隐式临时 Session。 | DirectCallBody、创建事务、详情和重放合同 |
| Agent Runtime 持有哪些对象 | 选择 Agent 状态 + 共享服务 | Agent Runtime 只持有 Agent/Session 执行和调度状态，Config、PairStore、EventBus、Store、Artifact、Executor、日志和 Maintenance 共享。 | B08-B12、B28-B33、B38；禁止恢复 Project 级 Store/Runtime ownership |
| Artifact 名称如何处理 | “原文件名 + Session ID + UNIX 毫秒，全都不要额外的。” | 严格使用原格式，不清洗、不加 UUID/hash/递增后缀；冲突由原子写入失败显式返回，不静默覆盖。 | B 结果 Artifact、`persistArtifacts()`、Result normalizer、Artifact DDL/API |
| B39 是否建立跨 Project 协调 | “不管 B39；Workspace 重叠并同时修改是用户自己的毛病。” | B39 本轮不修复；不建立全局 Claim Coordinator，不改变 `instanceMax` 为进程全局计数，并保留已知风险和规范冲突说明。 | B39、Instance Claim 文档、发布合规声明 |

### 2026-08-28：此前已确认的总体决策

- 覆盖 B01-B40，采用全量设计、分阶段实施。
- Project 是逻辑组织对象，可以拥有多个 Workspace；Project 不负责 Runtime 生命周期。
- `full_access` 是已分配 Capability 的任意文件系统访问权限；未分配的 Tool/MCP/LSP 仍不可用；该权限直接进入 `QUEUED`，跳过 Policy 二次询问。
- `project_write` 统一更名为 `workspace_write`，覆盖 PolicyValue、EffectScope、HTTP、SQLite、Adapter Manifest 和文档。
- 使用单一 SQLite、单一 Artifact 根；项目仍处于内部开发阶段，不新增 migration，允许直接修改基线 DDL。
- Artifact 名称使用“原文件名 + Session ID + UNIX 毫秒”。
- Direct Call 必须属于 Session，不再保留无 Session 形式。
- B25 暂不处理。

### 2026-08-28：新增文档规则

用户要求：每次提问对话后，都进行文档记录。该要求自本节起生效；后续记录至少包含提问主题、用户回答、采用结论和影响范围，不以未落盘的会话内容替代文档记录。

## 8. 覆盖状态复核

### 2026-08-29：是否已覆盖全部 Bug

| 判断口径 | 结果 | 说明 |
|---|---|---|
| 是否每个 Bug 都有分类、处理方式和验收重点 | 是，40/40 | B01-B40 均有逐项表格条目；B25 和 B39 也有明确的延期/接受风险结论。 |
| 是否每个 Bug 都已经确定为本轮修复 | 否，38/40 | B01-B24、B26-B38、B40 已实现；B25 延期，B39 按用户决定接受风险。 |
| 是否已经完成代码修复 | 是，38/40 | B01-B24、B26-B38、B40 的生产代码和必要架构基线已修改。B25 和 B39 按既定决策不在本轮关闭。 |
| 静态质量门禁是否通过 | 是 | `pnpm run lint`、`pnpm run typecheck`、`pnpm run build`、`pnpm run secret-scan` 和 `git diff --check` 均返回成功。 |
| 是否完成真实运行时验证 | 否 | 未连接真实 Provider、MCP、LSP 或远程 Executor，未执行 shutdown、eviction、构建失败或故障注入验证。 |
| 是否存在必须保留的规范例外 | 是 | B25 的跨平台文件管理器成功定义尚未关闭。B39 的 Claim Coordinator 和全局 `instanceMax` 风险按用户决定保留。 |

因此，本轮已完成 38 个 Bug 的源码修复和静态质量门禁。B25、B39 仍未关闭。后续如果新增问题或改变 B25/B39 的处理范围，必须在本文件追加新的对话记录和覆盖状态。
