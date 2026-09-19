# 性能：本地 Harness 开销

环境：Windows x64，Node v24.16.0，Intel i9-13900HX，24 logical CPUs。依赖版本来自 package/lockfile；所有数据均为本机受控实验，未调用收费模型、未连接生产 Executor。详细 JSON：[benchmarks/results.json](benchmarks/results.json)、[CPU profile](benchmarks/profile-results.json)、[wire/startup](experiments/wire-startup-results.json)。

## 实测

| 场景 | 样本 | 中位数/量级 | 解释 |
|---|---:|---:|---|
| 新进程导入 source host + tsx | 3 | wall 1.05–1.35s；import 0.87–1.18s | 冷进程模块加载，OS 文件缓存未清；不是完整启动 |
| 已加载模块后 launchCore → HTTP ready | 1 | 283.85ms | 包括 config/schema/SQLite/模拟 gRPC health/HTTP listen；不能与上项机械相加当独立完整冷启动实测 |
| warm `/health/ready` | 30 | p50 0.516ms，p95 0.919ms | loopback，无配对授权，不代表业务 Route |
| 磁盘 SQLite + 零模型延迟 + 文本轮 | 30 | p50 14.24ms，p95 28.63ms | 从 wake 到终态，含测试轮询/Windows timer；不含 enqueue |
| 同上 + 一个即时 system_echo + 下一模型请求 | 30 | p50 61.12ms，p95 75.90ms | 真实 Call/分区/Result；零网络模型替身 |
| Context 10 / 100 / 1,000 × 1KiB | 各9 | 0.433 / 2.083 / 22.024ms | 正常不裁剪 prepareSource，独立于 SQLite source read |
| disabled Cache Plan，10 / 100 / 1,000 消息 | 各9 | 0.566 / 2.915 / 27.477ms | disabled 仍做 token/hash |
| Collapse，100 / 1,000 × 1KiB | 9 / 3 | 93.78ms / 9.33s | 专门仅启用 Collapse，小窗口压力配置；不是默认每轮 |
| AJV 注册 10 / 100 / 500 工具 | 各5 | 5.28 / 15.77 / 39.25ms | 新 Registry，包含输入 schema compile |
| tool schema frame，10 / 100 / 500 工具 | 各9 | 0.249 / 0.580 / 1.819ms | 10 条消息；包含 schema 估算，不含网络或注册 |
| 12 个独立 20ms 工作，limit 1 / 4 | 各1 | 295.73 / 73.70ms | 实际最大并发 1 / 4；Windows timer 有额外成本 |
| EventLog off / on，150×2KiB 入队 | 各1 | 含 drain 138.10 / 962.21ms | on 生成 79.94MiB JSONL，fsync=false |

同步 microbenchmark 每组 warmup 1 次，再采样；显式 GC 在组前，不在每次样本中。小 n 的 p95 是高分位 order statistic，不是稳定生产尾延迟。上述 context/registry 行的 heap delta 是多次工作期间的净差，不是单次 allocation 或泄漏证明。结果不可移植成 Linux/macOS/Bun 指标。

## 热路径解释

**Observed**：正常每 Step 至少一次 `context.prepare`，`#sample` 又带完整 tool requestFrame 做 `prepareSource`，然后 planCache、preparation diagnostics、request digest、SQL 写入。contextSource 读取全部可见历史，包括 locked 历史，然后才筛工作范围。`cache.ts` 禁用也扫描每个 segment；`diagnostics.ts` 还按源项生成多层 digest。重试 candidate 也重做准备，未复用完整 Prepared Attempt 对象。

**Inferred**：每轮 O(history bytes + schema bytes) 的多次处理，在不压缩的 T 轮增长会累积接近 O(T²)，即使单轮本身线性。旧历史没有因 Compaction 退出 source capture/diagnostic 工作量。不能把 canonical 持久历史增长直接等同于泄漏，但每轮读取全历史不是必须付出的成本。

Collapse 的 while-loop 在每次删除后重新 estimateRequest(JSON.stringify(all remaining messages))，属于更直接的单轮平方工作。Inspector 在 500 项场景实测同步 2,800ms，0ms timer 延迟 2,801ms；热点是 tokenizer、ASCII/whitespace 正则与 prepareSource，说明它会阻塞同一进程内 HTTP、SSE、取消及其他 Agent，而不仅增加该模型请求的等待。

## 延迟来源分拆

`T_task = Σ(provider TTFT + generation + network) + Σ(tool execution) + Σ(harness preparation + persistence + scheduling) + human waiting`。

本次 mock loop 把 Provider 部分降至零；wire 实验包含真实 SDK 与 loopback HTTP，但仍无真实推理时间。大模型常见秒级响应可能掩盖几十毫秒 overhead，不能因此忽略 Context 的秒级同步停顿和长期数据库扫描。`waitAll` 的 25ms timer 会给快速工具闭环增加额外等待；多分区累积可见。

## 先优化什么

1. 同步 Collapse 的重复估算；建立完整单元前缀累计与最终一次验证，目标先消除秒级事件循环停顿。
2. enabled EventLog 的整库快照写放大，保留 SQLite 为事实源；关闭该可选功能时不应承担其风险。
3. 每轮只查询有效历史范围，按 context revision/工具 schema revision 复用纯派生数据；精确失效，不先引入新全局 cache 层。
4. Call wait 事件化，模型请求与工具 admission 分开计时。
5. CPU profiling 后再决定 tokenizer 是否需要查表/分段缓存；不先换 runtime 来掩盖 O(n²)。

尚未测：真实模型 TTFT/cache savings、跨网 Executor、真实 LSP、大项目多 Agent 并发、长期 soak、操作系统冷文件缓存、compiled release 完整冷启动。不要把这些空白填成估算实测值。
