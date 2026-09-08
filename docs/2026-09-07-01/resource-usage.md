# 资源占用与生命周期

## 已测证据

| 观察 | 结果 | 能说明什么 |
|---|---|---|
| 3 个新 Node 进程导入完整 host | RSS 133.45–136.92MiB；heap used 34.9–36.1MiB | SDK/框架/tsx 导入后的基线，不含工作负载 |
| Core 就绪后的合并实验进程 | RSS 197.86MiB；heap used 66.17MiB | 同进程还含模拟 Provider/Executor 及先前 wire fixture，不能归因于纯 Core |
| 1,000 项 Collapse cohort | RSS 约250MiB，heap delta 约82.5MiB | 压力分配与 V8 保留，非永久泄漏证明 |
| EventLog 150 次快速写入 | on heap 增长约63.5MiB；off 约11.5MiB | 队列捕获整库对象增加保留；净差含 GC 噪声 |
| Scheduler 20 次 acquire/release | 父 signal 仍有20个 abort listeners | 已确认生命周期内 retained listener，不必等到 OOM 才能证明 |
| Profile 500 项 Collapse | CPU 热点在 tokenizer/正则/prepareSource；timer 阻塞2.8s | 单线程 CPU 饱和能拖慢所有请求 |

原始证据在 [benchmark JSON](benchmarks/results.json)、[profile JSON](benchmarks/profile-results.json)、[reproduction JSON](experiments/results.json)。

## 按资源分析

**RAM / objects**：ContextSource 保存全部可见历史，Gateway 映射再产生 SDK messages，JSON stringify/canonicalize/hash 产生额外临时字节。agent/call 的 running Map 在 finally 中清除，是已实现的有界生命周期；但 Agent 数量无实例级上限。ProjectRuntimes 有30分钟 idle eviction，不能因此推断共享 LspPool 同时淘汰，因为它由 host 持有。

**CPU / event loop**：SQLite 同步、AJV 注册、token 扫描、hash、gzipSync/gunzipSync 都在 Core 主线程。Artifact gzip 是明确的阻塞调用，未单独测其生产压缩数据分布；建议按测量阈值使用异步 zlib，而不是无条件引入 Worker 池。

**Threads / async work**：只有 Node 主业务事件循环，不代表整个进程只有一个 OS thread；V8、libuv、DNS 和 SDK 可用后台线程。本次没有把 OS thread 数当作已测指标。Call 调度上限不覆盖 Agent 模型流、摘要/审核请求、LSP session 数。waitAll 每个等待分区有重复 timer/SQL read。

**Subprocess**：Core 管理 LSP，Executor 管理工具进程。LspPool 的任意 session_id 可形成多个长驻进程；无 idle cap，初始化失败清理也不完整。LspProcess stderr 未消费可造成 pipe backpressure。这里只做源码判断，未进行真实语言服务器内存测试，不报告泄漏增长率。

**Network / sockets**：完整 host smoke 测了 local HTTP 与 gRPC。close 返回后立即读取 activeResources 仍看到 FSEvent/TCP handle，随后进程正常退出；这种瞬时状态不能证明 handle leak。SSE 应用队列 bounded，但 socket 写背压未处理；MCP body 限制在全量读取后生效；二者的生产 RSS 上限不能由配置字面值保证。

**Persistent state**：Message、Pending、Context 各保存正文，部分重复是复制语义所需；Attempt 存 schema/preparation digest，不存完整请求。Result 正文在 Context 又有模型可见序列化版本。保留历史是功能，不是泄漏；缺的是活跃工作集读取与磁盘 retention 的成本控制。EventLog 整库 append 是可选的额外平方磁盘开销，并无日志轮转。普通 observability 日志有 maxFileBytes/maxFiles/retention。

**Cache / temporary files**：Project registry 和 LSP pool 是实际 cache；Prompt Cache 主要是 metadata。Artifact 相同 hash 可复用路径但每次仍执行 gzip/write/rename；失败可留下 temporary 或文件未对应元数据，purge 后的外部清理没有持久补偿队列。研究数据与大日志保留在本目录 `**/data/`，由本地 `.gitignore` 排除；JSON 汇总与重现脚本是交付证据。

## 判断

**Inferred**：少量 Agent、短上下文的 RAM 基线对带多个 SDK 的 Node 后端尚属可接受；目前证据不能保证长任务和多客户端资源有界。最值得修的是已确认的同步平方热路径、EventLog 写放大和 listener 生命周期，而非凭一次 RSS 高值判断“Node 内存泄漏”。真实多 Agent/LSP 24小时 soak、socket 慢消费和 Executor process-tree 故障注入仍是上线前验证空白。
