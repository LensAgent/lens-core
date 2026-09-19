# Benchmark 与 Profiling

```powershell
node --expose-gc --import tsx docs/2026-09-07-01/benchmarks/measure.mjs
node --import tsx docs/2026-09-07-01/benchmarks/profile.mjs
```

`measure.mjs`包含正常Context、单独Collapse、disabled cache planning、AJV注册、工具schema数量、30轮对话、单工具闭环、EventLog on/off和三个新进程source import。`profile.mjs`用V8 Inspector收集500项Collapse的CPU sample、timer阻塞，另验证Scheduler的实际并发。

- [结果](results.json)保留样本数、p50/p95、CPU累计、heap净差、RSS、运行环境。
- [Profile结果](profile-results.json)保留最热函数、self sample时间、timer delay和并发实测；原始DevTools profile位于`data/context.cpuprofile`。
- [性能解读](../performance.md)区分model耗时与Harness overhead。
- [资源解读](../resource-usage.md)说明RSS/heap差分与长期泄漏的区别。

主benchmark生成约80MiB的可再生EventLog及独立SQLite，位于本研究目录`**/data/`，由本目录.gitignore排除，未删除。重跑会使用时间命名的隔离目录/数据库，不覆盖正式数据。JSON结果会被重跑覆盖，应先保留原结果再做跨版本对比。

测量限制：Windows timer/GC/磁盘cache和同进程前序cohort会影响结果；小样本不支持稳定生产p95，heap delta不是逐调用分配。source import通过tsx，非compiled release冷启动；full launch另测一次已加载模块场景。没有真实模型、Provider cache、长时间soak或其他Harness同机数据。
