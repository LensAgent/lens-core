# 验证记录与限制

## 完成的验证

| 命令/证据 | 结果 | 范围 |
|---|---|---|
| `pnpm run typecheck` | exit 0 | 生产TypeScript；根tsconfig只include src |
| `pnpm exec eslint src` | exit 0 | 生产源码lint |
| `pnpm run lint` | exit 0（最终） | 包括研究目录；研究.mjs明确标注untyped probe lint例外，未放宽生产规则 |
| `pnpm run secret-scan` | exit 0 | 仓库脚本只扫描Git tracked文件，不能宣称覆盖未跟踪研究材料；研究仅保存隔离输入和公开文档，未读取凭据 |
| `experiments/reproduce.mjs` | exit 0，9个用例 | Context协议、Result、end reason、listener、Artifact |
| `experiments/boundaries.mjs` | exit 0，4个用例 | Policy半批、slash参数、cancel ledger、full fork |
| `experiments/wire-and-startup.mjs` | exit 0 | 真实SDK两次HTTP请求、Core完整启动/ready/close，模拟外部服务 |
| `benchmarks/measure.mjs` | exit 0 | context/tools/history/SQLite/EventLog/import |
| `benchmarks/profile.mjs` | exit 0 | Inspector CPU、event-loop timer延迟、Scheduler并发 |
| `research-notes/inventory.mjs` | exit 0 | 48源码文件、AST符号与imports、hash |
| Archify validate / deliver | exit 0，9/9，0 errors/warnings | 9个源码引用、精确spec/HTML hash |
| Archify visual-check | exit 0（指定已安装Edge） | 1440×900、1600×1000、1920×1080、2048×1320；浅/深色 |
| 人工查看截图 | 已查看 | 2048×1320浅色、1440×900深色，无明显遮挡/空白 |
| `git diff --check` | exit 0 | tracked diff；未跟踪文档另由validate.mjs检查 |

最终文档链接/围栏/空白、脚本语法、生产source hash和diagram hash见 [validation-results.json](validation-results.json)，对应 `node docs/2026-09-07-01/research-notes/validate.mjs`。

## 调试中出现的失败

1. fixture最初错误地把`:memory:`经文件路径resolve，Windows无法打开；改为直接内存SQLite+生产Schema，磁盘benchmark仍调用openDatabase。
2. slash策略绕过是假设，复现失败说明先发生参数unwrap问题，已改正报告，没有保留夸大安全结论。
3. Archify要求repo metadata与repo-root；随后修复一个label位置与20px画布宽度问题，最终验证通过。首次Chrome自动发现失败，使用本机Edge成功；未更改最终HTML。
4. Codex早期URL失败，后由OpenAI Docs MCP获取有效官方页面。LangGraph旧durable-execution URL返回Persistence相同页，明确标注非独立证据。
5. 新增research脚本最初被根lint当生产类型代码检查；研究目录补独立tsconfig，并在probe顶部说明结构替身和直接fixture访问的lint例外。首次例外被误放到文件尾，已移到顶部，最终root lint通过。生产eslint/tsconfig未修改。
6. Projection probe初版trigger=1/projected=100不满足配置语义校验，后改为100/100；两者在所有该cohort中触发同一分支，benchmark测量的操作不变。正式复现重跑通过，另用有效配置独立CPU profile确认平方热点。
7. 文档validator首次检查时自身输出JSON尚未创建，因此自引用链接失败；写出结果后再检查，属于首运行产物顺序问题，不是研究报告内容丢失。

## 未做与不能宣称

不调用真实收费模型，不读取本机key；因此没有任务成功率/同成本A/B、真实reasoning roundtrip、hosted PTC、Provider缓存命中率。未运行真实MCP/LSP/远程Executor服务全链路、OS sandbox攻击、跨平台/Bun或长期soak；没有CPU/fd/socket的长期泄漏率数据。

本次是研究而非修复交付，未改生产代码、未提交/推送Git。未运行会向默认dist输出的build，避免把研究变为生产构建产物变更；运行时用当前源码+tsx。研究脚本不加入生产测试套件，mock通过不等同真实模型或故障恢复验收。

EventLog的约80MiB原始实验数据、SQLite及CPU profile位于研究目录data/，可重生且本地忽略；报告JSON、源码索引、公共来源快照及图保留为证据。所有生成的运行状态都在指定研究目录中。
