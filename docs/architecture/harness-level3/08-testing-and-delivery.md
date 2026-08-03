# 08 测试与交付

本册把二级架构中必须始终成立的规则和三级实现要求转换为测试与发布条件。先读测试类型和故障注入。再读性能、Node/Bun 兼容、A1-A13、属性测试和安全测试样本。最后检查发布产物和发布条件。

#### 从各类测试到发布决定

```mermaid
flowchart LR
    UNIT["Unit"] --> CONTRACT["Contract"]
    CONTRACT --> INTEGRATION["Integration"]
    INTEGRATION --> PROCESS["Process"]
    PROCESS --> RECOVERY["Recovery"]
    RECOVERY --> SECURITY["Security"]
    SECURITY --> RELEASE["Release gate"]
```

各类测试不得互相替代。Contract、Recovery 和 Security 测试必须分别验证接口、重启时的并发状态变化和不可信输入。

## 1. 测试层次

| 层次 | 工具 | 范围 |
|---|---|---|
| Unit | Vitest | 验证纯函数、Schema、摘要计算、分类器和状态映射 |
| Contract | Vitest + TypeBox/Ajv | 验证 HTTP、Store Command、Worker 和 Provider Adapter 契约 |
| Property | fast-check | 状态机、CAS、顺序、重复输入和去重 |
| Integration | Fastify inject + 临时 SQLite | 验证请求从 Route 进入事务并出现在 Snapshot 中 |
| Process | 真实 `worker-runner` | 验证 sandbox、取消、超时和协议 |
| Recovery | 子进程故障注入 | WAL、重启、late Result 和人工 Retry |
| Security | 恶意测试样本 | Prompt Injection、secret 外泄和主动内容 |
| Runtime compatibility | Node + Bun | Route、Cookie、SQLite、Worker、Recovery 和插件 bundle |
| Performance | 固定数据集和硬件档 | 延迟、RSS、CPU、WAL 和 Content 写入 |

测试不得依赖执行顺序。每个测试都必须使用独立的临时数据库和 Content Store。

## 2. 参考性能档

性能限值使用以下最低参考环境：

- 4 个 x86-64 或 arm64 CPU 核心。
- 8 GiB RAM。
- 本地 SSD。
- Node.js 24 LTS 和发布清单固定的 Bun 版本。
- 关闭外部 Provider 延迟统计。
- 10,000 个 ContextEntry、2,000 个 Call 和 1 GiB 去重 Content 数据集。

基准测试必须固定 CPU 型号、功耗模式、SSD 型号、Windows build、运行时种类、运行时版本和依赖 lockfile。报告必须记录这些值。每组测试必须先预热 3 次，再独立运行 10 次。

这些数值是发布限值，不是性能承诺。Node 和 Bun 必须分别记录结果，并使用相同限值。CI 记录变化趋势。v1 在 Windows 11 x64 和 arm64 目标上执行。

## 3. 性能与资源限值

### 3.1 常驻资源

| 指标 | 通过条件 |
|---|---:|
| 空闲 RSS | 不高于 96 MiB |
| 空闲 CPU | 5 分钟平均不高于 0.2% 单核 |
| 不执行数据库升级时的 ready 时间 | p95 不高于 1.5 秒 |
| Store Worker 或子进程 | 0。Node 和 Bun 都在 Server 主线程运行 Store Actor |
| 空闲 Worker 或 sandbox host 子进程 | 0 |

如果 RSS 超标，开发者必须先检查依赖、Source Map、Provider SDK 预加载和全量 Snapshot 缓存。不得通过关闭安全校验来达到限值。

### 3.2 本地延迟

| 操作 | 通过条件 |
|---|---:|
| 小型 Snapshot Query | p95 不高于 25 ms |
| `EnqueuePendingMessage` | p95 不高于 15 ms |
| `CreateDirectCall` 本地阶段 | p95 不高于 20 ms |
| `AdvanceCallGate` | p95 不高于 15 ms |
| `CompleteCall` 小 Result | p95 不高于 25 ms |
| Content 摘要命中 | p95 不高于 5 ms |
| SSE 内存事件提交到发送 | p95 不高于 20 ms |
| 混合负载 event-loop lag | p99 不高于 20 ms |
| Store Command 排队 | p99 不高于 20 ms |
| Store 写事务持有时间 | p99 不高于 20 ms |
| per-call Sandbox 冷启动 | p95 不高于 500 ms |
| 1 MiB Content 未命中写入 | p95 不高于 75 ms |

这些限值不包含网络 Provider、外部命令、恶意超大输入或用户显式维护。

混合负载使用 5 个并发 Call、10 个 SSE 连接、Snapshot 读取和后台 `PASSIVE` checkpoint。如果 Node 或 Bun 的任一项 p99 未达到表中限值，对应发布必须失败。v1 不增加运行时专用 Store Worker。

### 3.3 写盘

以下测试必须通过：

- 10,000 个 Streaming token 在最终输出前产生 0 个 SQLite 写事务。
- Progress、心跳和临时 Provider error 产生 0 个 SQLite 写事务。
- 同一浏览器 Session 在 15 分钟桶内产生 0 个认证状态磁盘写入。
- 相同 Content 第二次写入不增加 Content 行或对象文件。
- 同一批 Model Output 的新 Content 使用一个批量 Content 事务。
- 相同 ConfigSnapshot 不增加 snapshot 行。
- 相同 PreparedResult 复用键不增加 PreparedResult 行。
- 一次 Model Output 只使用一个 `CommitModelOutput` 事务。
- 一个 Step 的全部 Result 只在 Finalizer 中追加一次 Context。
- Lens 和默认发布宿主不创建普通日志文件。
- 持续读者阻塞 checkpoint 时，WAL 达到硬阈值后停止新增普通写入。读者释放后，空闲 `TRUNCATE` 把 WAL 文件降到阈值以下。
- 连续 100 次“对象重命名后、Content 行提交前”故障后，下一次完整扫描必须删除全部超过宽限期且没有对应 Content 行的文件。

测试必须记录 WAL 新增字节、checkpoint 页数和事务数。如果结果比已接受的参考结果高 20% 以上，CI 必须标记回归并要求解释。

## 4. Node/Bun 兼容

### 4.1 两个运行时共用代码

- Node 和 Bun 使用相同的 `launch.ts`、`apps/server/src/main.ts`、`apps/worker-runner/src/main.ts`、业务模块和依赖版本。
- 两个入口只能处理运行时版本校验、启动配置、可执行文件路径和打包钩子，然后调用共享 `launch()`。
- 运行时身份不得进入 Policy、事务、摘要计算、Snapshot 或 Worker 协议。
- 两个发布包中的数据库升级文件、Schema 和内置 Resource 必须具有相同摘要。
- 插件构建器只生成一种 `node-bun-v1` ESM bundle。

### 4.2 双向测试

以下测试必须使用发布产物，不得只在开发模式下运行：

1. Node 创建数据库并正常关闭。Bun 必须打开同一数据库并通过 quick check。
2. Bun 创建数据库并正常关闭。Node 必须完成相同检查。
3. Node 签发的 Cookie 必须通过 Bun 验证。反向验证也必须通过。
4. 两个运行时必须返回相同的 Route、Schema 和 ErrorCode 集合。
5. 同一个插件 bundle 必须在 Node Worker 和 Bun Worker 中通过协议测试。
6. Node 强制退出后，Bun 必须完成 Recovery。反向 Recovery 也必须通过。
7. 两个运行时必须通过相同的 A1-A13 和 I1-I11 检查。
8. `better-sqlite3`、Fastify 插件和原生依赖必须在两个运行时加载成功。

时间、随机 ID 和性能数据可以不同。两个运行时提交的业务状态、状态转换、错误分类和安全结果必须相同。

### 4.3 支持判定

发布清单记录一个 Node patch 和一个 Bun 版本。只有该版本组合通过全部兼容测试后，状态才能设为 `supported`。升级任一运行时或原生依赖后，必须重新运行完整测试。

如果兼容测试失败，团队应替换双方共用的依赖或修正共享代码。团队不得增加运行时专用业务分支。如果无法修复，只能暂停失败运行时的发布。

## 5. 测试在哪些位置强制失败

以下每个位置都必须有强制失败测试：

1. Content 临时文件写入前。
2. Content 重命名后、Content 行插入前。
3. `BEGIN IMMEDIATE` 后。
4. 关键状态写入后、安全审计前。
5. 安全审计后、COMMIT 前。
6. COMMIT 后、Event publish 前。
7. `READY -> EXECUTING` 提交后、Adapter 派发前。
8. Adapter 产生副作用后、Result 提交前。
9. Finalizer 追加部分输入准备后。
10. Cancel 提交后、AbortSignal 前。

事务内故障不得留下部分状态。Snapshot、late Result 记录或 Recovery 必须显示事务提交后的实际状态。

## 6. A1-A13 对应的测试

### A1 Access

测试：

- loopback HTTP 只设置 host-only Cookie。
- LAN HTTP 启动失败。
- TLS Cookie 设置 `HttpOnly`、`SameSite=Strict` 和 `Secure`。
- loopback HTTP 不使用 `__Host-` 前缀，且 Cookie 保持 host-only。
- Origin、CSRF、Host 和代理允许列表逐项拒绝。
- 认证和重新认证轮换 Session ID。
- 重新认证和退出后，旧 Cookie 在下一请求因认证版本号不匹配而失效。
- 12 小时空闲期限和 7 天绝对期限生效。
- Pairing Token 只存 verifier，明文只返回一次。
- Token 30 天到期，撤销在下一请求生效。
- 认证成功、失败、Token 创建和撤销写合规审计。
- 认证后，用户可以管理整个实例。系统不按 Agent、Run 或 Call 分别检查权限。

### A2 Direct Call

测试：

- 首次请求保存解析前摘要。
- 成功解析后保存稳定摘要、Definition 和目标。
- Active Definition 变化后，原 key 仍返回原 Call。
- DNS、符号链接或环境变化不触发重放派发。
- 同 key 不同输入返回 conflict。
- 预解析失败时只比较解析前摘要。
- Direct 失败生成安全 Result，不生成 PreparedResult。
- Result 只能 Include 到来源 Session。
- Include 使用提交时当前生效的 Postprocess 版本。

### A3 Policy 与 Review

测试：

- 默认 mode 为 `auto-review`。
- 四个 Approval mode 覆盖四种规则结果。
- Review 只接受 `allowed|denied`。
- 未获准 Provider 在发送前被跳过。
- 每次尝试 Provider 都重新检查该 Provider 是否获准处理请求中的数据。
- 所有 Review Provider 都失败时进入 `WAITING_USER`。
- 判断依赖受不可信内容影响的数据、摘要变化或信息不足时进入等待。
- 硬规则拒绝进入 `DENIED`。
- Approval 到期进入 `EXPIRED`。
- 执行前检查结果与审计在同一事务中提交。

### A4 配置与快照

测试：

- Agent 使用稳定 `agent_resource_id`。
- `base_revision + patch_digest` 不匹配时不激活。
- 文件变化只创建草稿。
- 既有 Step 和 Call 保留旧快照。
- LLM Create 使用调用 Agent 当前 Step 快照。
- Direct Create 使用事务开始时 Parent 快照。
- 并发刷新可用 Capability 集合时，刷新和 Create 通过 CAS 确定提交顺序。
- Child 不得超出委派给它的最大执行范围。

### A5 Model 与 Call 必须一起提交的内容

测试：

- Assistant、全部 Request、Call 和顺序号在同一事务中提交。
- 非法 Call 生成 `FAILED`、Result 和 PreparedResult。
- CreateSubagent 失败闭合 Call。
- StartCallExecution 终态分支闭合 Call。
- 最后一个 deny 或 expire 仍运行 Finalizer。
- Result 按 `call_ordinal` 一次进入 Context。
- Provider 输出无法归一化只失败当前 Run。

### A6 消息与 Context

测试：

- Enqueue 先提交和 Model Output 先提交两种顺序。
- `READY` Run 复用，终态后创建新 Run。
- 旧 PendingMessage 先于新消息。
- Pause、Resume、Enqueue 和 Cancel 的全排列。
- Context 重排不被静默修复。
- Provider 非法顺序返回明确错误。
- Compaction 保留原文并锁定截止位置之前的条目。
- 从 Compaction 前的位置 Fork 时，不复制该位置之后的条目。

### A7 Worker 与凭据

测试：

- Shell、Skill 和插件只在子进程运行。
- Worker 无数据库、keystore 和 Server 模块访问。
- 文件 symlink、junction 和 reparse point 不得指向允许目录之外。
- DNS rebinding、重定向和实际远程地址必须逐次验证。
- Credential Broker 只为单次请求增加凭据。
- 测试直接读取、Base64、分片、哈希、Artifact 和允许连接外发。
- `direct_secret_delivery` 必须逐次确认。
- 主动内容只下载或进入不同 Origin sandbox。

### A8 Recovery 与 Cancel

测试：

- HTTP 和 Scheduler 等待完整 Recovery。
- 纯 `WAITING_USER` 只在未到期时保留。
- Run Recovery 不扩大到 Parent 或 Child。
- Cancel 与 Result 完成使用版本号 CAS 决定谁可以提交。
- late Result 不创建 PreparedResult 或 Context。
- 迟到 Assistant 不提交。
- `outcome_unknown=true` 返回“可能已经执行”。
- Recovery 与 Cancel 审计失败时状态回滚。

### A9 存储与写入

测试：

- Streaming 不逐 token 写盘。
- 重连只读取 Snapshot。
- Content、ConfigSnapshot 和 PreparedResult 正确去重。
- Raw 与 Effective 字节相同时复用 Content。
- 只有 Call.status 决定 Call 是否进入终态。
- Artifact producer 外键三选一。
- broadcast 只保存一个 Message 和 Content。
- 重复 Include 新增 ContextEntry，但不复制正文。
- 系统不依赖持久保存的内部事件，也不补发历史事件。

### A10 Agent 与 Subagent 生命周期

测试：

- `CreateAgent` 创建 Agent 和唯一 Session，不创建空 Run。
- 每个 Agent 只能有一个 Session。
- `CreateSubagent` 在同一事务中创建 Child 的全部记录。
- Create Call 立即完成。
- Child 进入终态、Retry 或继续执行时都不修改 Parent。
- 完整继承复用不可变载荷。
- Parent PendingMessage 复制到 Child，但 Parent 队列不变。

### A11 Subagent 限制

测试：

- 允许 depth 0、1 和 2，拒绝 3。
- 一个 Subagent Run 最多占一个槽。
- sibling Call 共用槽。
- 达到并发上限时保持 `READY`。
- 系统在同一事务中拒绝全局第 11 个未结束 Child。
- 系统在同一事务中拒绝同一 tree 的第 6 个未结束 Child。
- 降低限制后，Create、终态 Enqueue 和 Retry 使用新上限。

### A12 Agent 通信

测试：

- send、broadcast 和 Run 尚未结束时收到的输入共用 `pending_seq`。
- 多级转发后的信任值仍为 `untrusted` 或 `tainted`。
- 每条消息都能通过 producer 字段查到生成它的 Call。
- Root LLM broadcast 拒绝。
- sibling broadcast 只保存一份 Content。
- Direct send 可到任意 Agent。
- Direct broadcast 冻结指定 Parent 的活跃 Child。

### A13 安全审计

测试：

- 每类事件强制必填字段。
- 缺字段时相关状态回滚。
- INSERT 失败时相关状态回滚。
- UPDATE 和 DELETE 被触发器拒绝。
- 审计不含 Token、Cookie、secret、完整 Prompt 或完整 Result。
- 审计不改变状态机或 Snapshot。
- 产品说明明确管理员可修改本地数据库。

## 7. 属性测试

fast-check 必须生成以下随机序列：

- Enqueue、CommitModelOutput、Pause、Resume 和 Cancel。
- Review、用户决定、到期处理和 StartCallExecution。
- CompleteCall、Cancel 和 RecordLateResult。
- CreateSubagent、Retry 和限制变化。
- Context edit、Compaction 和 Fork。

每个序列执行后，测试必须检查 I1-I11。测试还必须随机插入版本冲突和进程重启。

## 8. 安全测试样本

安全测试仓库必须包含以下样本：

- Prompt Injection 参数和文件名。
- URL userinfo、混合编码、IPv4/IPv6 和重定向链。
- symlink、junction、大小写和 Unicode 路径混淆。
- secret 的 Base64、hex、分片、压缩和哈希形式。
- HTML、SVG、Markdown，以及可以被解释为多种 MIME 类型的 Artifact。
- Worker 控制 pipe 中的非法协议字节，以及 stdout、stderr 洪泛。
- Review Provider 的非法输出，以及无权处理当前数据的 Provider。

测试样本不得包含真实凭据。

## 9. 发布产物

Node 和 Bun 分别发布。用户只能安装其中一个包。

```text
lens-node/
  lens.exe
  lens-sandbox-host.exe
  better_sqlite3.node
  migrations/
  schemas/
  LICENSES/

lens-bun/
  lens.exe
  lens-sandbox-host.exe
  better_sqlite3.node
  migrations/
  schemas/
  LICENSES/
```

Node 包可以使用 Node.js Single Executable Application。Bun 包使用 `bun build --compile`。每个包只能编译对应的发布入口。该入口调用共享 `launch.ts`，并根据启动参数进入 Server 或 Worker 模式。Sandbox Host 使用 `--internal-worker` 启动 Worker 模式。

原生 SQLite addon 作为已校验的外部文件加载。两个包必须使用相同的 SQLite 版本、数据库升级文件摘要和 Schema 摘要。交付物是小型、可校验的发布目录，不是单文件程序。

CI 必须记录每个包的压缩大小、解压大小和十个最大文件。发布说明必须解释新增生产依赖造成的体积增长。包大小不得替代 RSS、启动时间和写盘限值。

开发模式可以运行编译后的 `dist`。生产模式不得执行 TypeScript source 或从 workspace 动态解析 Server 模块。

## 10. 发布条件

发布必须满足：

1. TypeScript strict 编译通过。
2. lint 和跨模块导入检查通过。
3. 全部数据库升级文件摘要匹配。
4. Unit、Contract、Property 和 Integration 测试通过。
5. 固定 Node/Bun 版本组合通过 §4 兼容测试。
6. 两个运行时的 A1-A13 全部通过。
7. Windows x64 和 arm64 的 Recovery 与 Sandbox 测试通过。
8. 两个运行时的性能、RSS、CPU 和写盘预算通过。
9. 依赖许可和漏洞扫描通过。
10. 两个运行时的 Worker sandbox 冒烟测试通过。
11. Node 与 Bun 交叉备份和恢复演练通过。

如果任一安全条件失败，团队不得发布。如果性能限值失败，团队必须记录测试结果和修复，不得静默提高预算。
