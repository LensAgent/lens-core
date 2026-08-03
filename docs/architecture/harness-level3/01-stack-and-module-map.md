# 01 技术栈与模块

本册说明技术选型、模块接口和进程启动方式。先读第 1 节，区分必须保持的行为和默认实现。再读第 4-6 节，确认模块责任和依赖方向。最后读第 7-10 节，确认 Store、插件、Sandbox 和关闭流程。具体库可以替换，但替代实现必须使用相同的 Port，保持相同的事务行为和安全限制，并通过相同的资源验收条件。

## 1. 选择依据

Lens 的“高性能”是指一个用户在峰值负载下操作时，本地请求仍保持较低的尾延迟。本文不讨论多个用户共用实例时的总吞吐量。技术选型必须先保证事务和进程隔离，再减少写盘、常驻进程和运行时依赖。

具体库可以替换。替代实现必须使用相同的 Port，保持相同的事务行为和安全限制，并通过相同的资源验收条件。当前选型是 v1 默认值，不表示理论最优解。

| 选择 | 直接作用 | 改用其他方案的主要代价 | 是否必须保持 |
|---|---|---|---|
| Node/Bun 共享 TypeScript 核心 | 两个运行时共用 Server、Schema、Plugin SDK 和业务模块 | 双入口增加少量启动代码，但不得复制业务实现 | 必须 |
| Fastify + TypeBox + Ajv | 启动时编译同一份入口 Schema，统一校验、序列化和错误处理 | Express、Hono 或原生 HTTP 也可用，但替代实现必须提供相同功能 | 默认，可替换 |
| SQLite WAL + 单写 Store Actor | 适合单设备上的一个写入者，并在一个事务中更新全部相关业务状态 | 服务端数据库和连接池会增加进程、连接和恢复工作，不能消除本地事务复杂度 | 必须保持行为 |
| `better-sqlite3` | Node 和 Bun 共用一个同步 SQLite API | 原生 addon 必须在两个运行时上通过相同测试 | 默认，可替换 |
| 原生 SQL | 明确表达 CAS、索引和 22 个事务 | ORM 或重型 query builder 会隐藏具体写入和事务范围 | 默认，可替换 |
| SHA-256 Content Store | 去重正文，并把大对象移出 SQLite 和 WAL | 全部存 BLOB 会放大 WAL。纯文件方案会失去关系约束和去重索引 | 必须保持行为，阈值可调 |
| 只在内存中发送事件 | Streaming、心跳和通知不写盘 | 持久保存待执行任务或内部事件会增加写入、后台任务和恢复工作 | 必须 |
| 每个 Call 一个 Worker + 原生 Sandbox Host | 隔离不可信代码，空闲时不保留 Worker | Worker Thread 隔离较弱。进程池降低冷启动，但增加常驻 RSS 和状态清理风险 | 必须隔离，实现可替换 |
| Pino 到 stdout | 输出结构化脱敏日志。Lens 默认不创建普通日志文件 | 其他日志库可以替换，但必须保持字段、速率、背压和宿主策略 | 可替换默认 |
| Vitest + fast-check | 覆盖契约、状态机和故障性质，不进入生产依赖 | 可以替换测试工具，但不得删除属性测试、恢复测试或资源验收条件 | 开发默认 |

Rust `lens-sandbox-host` 是窄接口例外。TypeScript 统一 Server、Schema 和 Plugin SDK，但不要求整个产品只使用一种语言。

依赖数量不能直接表示发布包大小。测试依赖不进入生产包。生产包还包含嵌入的 JavaScript 运行时和 `better_sqlite3.node`。CI 必须记录压缩大小、解压大小和十个最大文件。只有在实测包体积缩小且全部验收条件仍通过时，才可以为减小包体积而替换依赖。

## 2. 固定版本规则

- Node.js 固定为 `24.x LTS`。Node patch 和 Bun 版本都固定在发布清单中。
- TypeScript 开启 `strict`、`noUncheckedIndexedAccess` 和 `exactOptionalPropertyTypes`。
- 所有 npm 依赖固定精确版本。Node 和 Bun 共用 `pnpm-lock.yaml` 和同一份已安装依赖树。
- Server、Worker 和插件使用 ESM。生产环境只运行编译后的 JavaScript 或编译后的 Bun 可执行文件。
- 原生依赖必须同时通过目标 Node、Bun 和 Windows 架构测试。

架构文档不固定 Fastify、Ajv、TypeBox 和测试库的补丁版本。实现仓库通过 lockfile 固定这些版本。

### 2.1 共享核心与双入口

Lens 采用 [Pi](https://github.com/earendil-works/pi) 的双入口方式。Node 和 Bun 各有一个薄入口。两个入口都调用共享 `launch.ts`。Server、Worker 和全部业务模块共用同一份实现。

```text
apps/lens/src/
  entry/node.ts
  entry/bun.ts
  launch.ts

apps/server/src/main.ts
apps/worker-runner/src/main.ts
```

入口只执行以下动作：

1. 校验运行时种类和版本。
2. 生成不可变启动配置。
3. 设置运行时名称、版本和可执行文件路径。
4. 注册打包产物需要的启动钩子。
5. 调用共享 `launch()`。

两个入口不得选择不同的 Route、Store、事务、Policy、Worker 协议或安全规则。共享模块不得导入 `bun:*`，也不得读取 `process.versions.bun`。只有 Bun 入口和 Bun 打包脚本可以引用 Bun API。

`launch.ts` 只识别正常启动和 `--internal-worker`。正常启动调用 `apps/server/src/main.ts`。Worker 启动必须先校验控制 pipe 和 `worker_session_id`，再调用 `apps/worker-runner/src/main.ts`。Worker 分支不得改变业务规则或协议。

Node 是 API 参考运行时。Bun 通过 Node 兼容层运行同一份共享代码。测试必须证明兼容性。Bun 的兼容声明不得替代测试。

共享代码只能使用经过兼容测试的 Node API 子集。CI 维护该允许列表。新增 `node:*` API、原生 addon 或 Fastify 插件前，变更必须通过 Node/Bun 兼容测试。

## 3. 不采用的方案

| 方案 | 原因 |
|---|---|
| NestJS | 本项目不需要反射、依赖注入容器和装饰器提供的结构。采用后还要验证启动时间和 RSS |
| Express | 缺少统一 Schema 编译和序列化约束，需要补写更多请求检查代码 |
| ORM | 隐藏 SQL、CAS 和每个事务实际修改的数据，不利于验证 22 个事务 |
| 持久保存待执行的 Run | 单设备和单个长期运行的 Server 不需要。重启后由用户决定是否重试 |
| Server 内动态 `import()` 插件 | 用户插件不得取得 Server 进程权限或数据库引用 |
| Runtime Adapter | Node 和 Bun 使用相同代码。双入口不得扩展为两套业务实现 |
| 运行时专用 Store | 会产生两套 SQL、事务行为和恢复行为。两个运行时必须共用 `better-sqlite3` 实现 |

## 4. 模块接口（Port）

```ts
export interface StorePort {
  command<C extends StoreCommand>(command: C): Promise<CommandResult<C>>
  query<Q extends StoreQuery>(query: Q): Promise<QueryResult<Q>>
}

export interface ContentPort {
  put(input: ContentInput): Promise<ContentRef>
  putMany(inputs: readonly ContentInput[]): Promise<readonly ContentRef[]>
  open(contentId: ContentId, range?: ByteRange): AsyncIterable<Uint8Array>
}

export interface EventPort {
  publish(changes: readonly StateChange[]): void
  subscribe(filter: EventFilter, signal: AbortSignal): AsyncIterable<RuntimeEvent>
}

export interface ModelPort {
  request(input: ModelRequest, signal: AbortSignal): Promise<NormalizedModelOutput>
}

export interface ExecutionPort {
  start(call: FrozenCall, signal: AbortSignal): Promise<RawExecutionResult>
}
```

端口必须使用 `packages/contracts` 中的只读类型。实现不得跨模块传递数据库行、Fastify Request 或 Provider SDK 对象。

## 5. 模块责任

| 模块 | 输入 | 输出 | 禁止事项 |
|---|---|---|---|
| access | HTTP 请求 | 已认证 Command | 不设置 LLM Policy 结果 |
| registry | Resource 草稿与解析请求 | 版本和快照 | 不执行 Capability |
| agent | 消息、调度和控制命令 | Run/Step 变更 | 不直接调用 Adapter |
| context | Context 关系和配置 | Prompt manifest | 不提升 trust |
| model | Prompt 和路由快照 | 统一格式的输出 | 不执行 Capability |
| invocation | 结构化 Call | 执行前检查结果和执行请求 | 不加载用户插件 |
| execution | 冻结 Call | Raw Result | 不修改 Agent 状态 |
| result | Raw Result 和 Include | PreparedResult | 不绕过 Capture Guard |
| store | Store Command 和 Query | 已提交结果 | 不接受任意 SQL |
| content | bytes | 不可变 ContentRef | 不解释 trust 或 role |
| events | StateChange | 临时通知 | 不持久保存或补发历史事件 |

## 6. 依赖规则

1. `contracts` 不依赖任何应用模块。
2. 业务模块只依赖端口和 `contracts`。
3. `store` 是唯一数据库 Adapter。
4. `execution` 是唯一进程和凭据 Adapter。
5. `access` 是唯一可信网络来源认定点。
6. 模块不得通过全局单例绕过端口。
7. 共享模块不得导入 `bun:*`、SEA API 或打包脚本。
8. CI 必须检查跨模块导入和运行时 API 允许列表。

## 7. Store Actor

Store Actor 在主进程中持有一个 `better-sqlite3` 连接。它按 FIFO 执行 `StoreCommand`。每个 Command 最多可以启动一个 SQLite 写事务。

Command handler 必须先完成 Schema 校验。事务内只允许执行索引查询、CAS、关系写入和 SecurityAuditEvent 写入。正文解析、压缩、Provider 调用、文件 I/O 和 Worker 通信必须在事务外完成。

主线程 Store 是 v1 的共同实现。发布测试必须在 Node 和 Bun 上覆盖混合读写、长 Snapshot、checkpoint 和队列饱和。如果任一运行时未达到 08 分册 §3.2 的性能条件，发布必须失败。系统不得为单个运行时增加专用 Store 实现，也不得仅提高预算。

## 8. 插件模型

插件由 TypeScript 编写，并编译为受控 Worker bundle。Registry 保存插件 manifest、Schema、入口摘要和 Capability 版本。

```ts
export interface PluginManifest {
  readonly manifestVersion: 1
  readonly runtimeCompatibility: 'node-bun-v1'
  readonly pluginId: string
  readonly version: string
  readonly sdkVersion: string
  readonly entry: string
  readonly capabilities: readonly PluginCapabilityManifest[]
  readonly requestedRuntimeProfile: string
}
```

manifest 不声明信任级别。Server 根据内置 Adapter 允许列表决定执行位置。用户插件始终由 Worker 执行。

插件源文件变化只能生成草稿。构建器输出符合 `node-bun-v1` 的 ESM bundle。构建器不得保留 `bun:*` 或不在允许列表中的 `node:*` 导入。构建器必须在独立工具进程中完成编译、Schema 校验和 bundle 摘要计算。只有 `ActivateResource` 可以激活新的 Capability 版本。

已经创建且尚未结束的 Call 必须继续使用原版本和原 bundle 摘要。Content Store 必须保留仍被 Step、Call 或审计引用的旧 bundle。Server 不得在 Call 执行期间替换 bundle。

Server 不得执行插件模块。Execution Runtime 使用与 Server 相同的 JavaScript 运行时启动 `worker-runner`。Runner 加载冻结摘要对应的 bundle。Runner 只能接收当前 Call 的参数和 Runtime 配置。

插件协议只使用专用控制 pipe。stdout 和 stderr 都视为不可信日志，并执行大小和速率限制。协议帧超过上限、Schema 不符或序号错误时，Runner 必须终止 Call。

## 9. Windows Sandbox Host

`lens-sandbox-host` 是唯一自研原生组件。`better_sqlite3.node` 是第三方原生依赖。Sandbox Host 可以使用 Rust 实现，并直接调用 Windows 安全 API。它不解释 Capability 的业务规则。

系统为每次受限执行启动一个 sandbox host。Host 创建 Restricted Token、Job Object、资源限制和 AppContainer。Host 根据不可变启动配置启动 Node 或 Bun Worker。一个 Server 生命周期内不得切换 Worker 运行时。

Host 退出时必须终止所属 Job。Server 空闲时不得保留 sandbox host 或 Worker 进程。

Worker 默认没有网络能力。如果 Call 需要网络，Credential Broker 或受控网络 Adapter 必须在 Server 进程中代发请求。如果 Call 需要工作区文件，Host 只能向当前 Call 的已解析路径授予访问权。

## 10. 启动与关闭

启动顺序：

1. 识别并校验 Node 或 Bun 版本。
2. 读取不可变启动配置。
3. 打开 OS keystore 和 Content Store。
4. 打开 SQLite，并执行兼容 migration。
5. 设置 PRAGMA，并校验 Schema version。
6. 在规定时间内扫描并清理无引用的 Content。
7. 完成 `RecoverInterruptedWork`。
8. 完成 `RecoverStandaloneCalls`。
9. 处理到期 Approval。
10. 构建模块和 Scheduler。
11. 开始监听 HTTP。

关闭顺序：

1. 停止接受新 HTTP 请求。
2. 停止 Scheduler 新派发。
3. 等待有界时间内的 Store Command 完成。
4. 正常取消仍在执行的工作。
5. 关闭 Worker 和 Provider 连接。
6. 执行有界 `TRUNCATE` WAL checkpoint。失败时记录指标并继续关闭。
7. 关闭 SQLite 和 Content Store。

进程被强制终止时，系统不得伪造正常关闭。下次启动必须执行 Recovery。
