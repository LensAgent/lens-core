# 实验与最小复现

在仓库根目录、PowerShell 7、已安装锁定依赖的 Node 24 环境运行：

```powershell
node --import tsx docs/2026-09-07-01/experiments/reproduce.mjs
node --import tsx docs/2026-09-07-01/experiments/boundaries.mjs
node --import tsx docs/2026-09-07-01/experiments/wire-and-startup.mjs
```

全部只操作本目录的隔离数据或内存数据库。脚本导入生产类；Model Gateway替身用于确定性事件，wire脚本则使用真实AI SDK/loopback HTTP，full startup使用模拟gRPC Executor health。没有访问生产config/database/pair，不读取API key，不执行收费模型请求，不启动真实Executor。服务均由finally关闭，命令已退出。

## 结果

| 记录 | 用例 | 结论 |
|---|---|---|
| [results.json](results.json) | microcompact / collapse | 合法tool回合投影后有孤立tool result |
| 同上 | error-loss | DB的ENOENT未进入下一请求Context |
| 同上 | compaction-splits-group | 按result ordinal压缩可拆组 |
| 同上 | finish-length / content-filter / tool-calls | 无完整工具时错误地Run success |
| 同上 | reasoning retained | thinking marker未进下一Context；不等于要求明文思维必须持久化 |
| 同上 | Scheduler listener | 20个完成Call仍保留20个父signal listener |
| 同上 | large output | 70KB JSON内容被置null，只留下Artifact |
| [boundary-results.json](boundary-results.json) | Policy拒绝 | 后一工具拒绝可留下前一QUEUED Call |
| 同上 | slash envelope | nested arguments先被unwrap导致command丢失；未验证出原怀疑的权限绕过 |
| 同上 | cancel ledger | 主动cancel后及随后recover均无side-effect ledger |
| 同上 | full fork | 当前OPEN TurnGroup里的目标不在Child输入 |
| [wire-startup-results.json](wire-startup-results.json) | 真实SDK wire | tool call → system_echo → tool result → 第二次请求 → 成功 |
| 同上 | full host smoke | 假Executor health下Core实际ready=200 |

共13个命名缺陷/限制用例，其中finish三个变体不是三个独立设计缺陷；另有wire与启动正向验证。普通回路benchmark也是真Store/Context/Call/Scheduler，但模型是替身。

## 解释限制

Fixture直接构造对象，绕过HTTP以隔离Runtime；因此不能代替完整HTTP权限、真实Provider协议和跨平台E2E。Projection压力配置只启用待测阶段，trigger/projected均100、窗口1000；初版trigger=1后修为语义有效值100，两者均在所有待测负载下触发，原benchmark工作路径不变，新增profile用有效配置独立确认热点。不能把该场景的9秒当默认性能。

首个fixture失败是研究代码把`:memory:`传进会resolve文件路径的生产openDatabase，已修为直接better-sqlite3内存库+同一Schema；不记为Lens缺陷。第二次实验排除了slash权限绕过假设，更新为参数透传故障。完整保留失败解释，避免只报告“猜对”的问题。

真实模型A/B未执行：本任务没有提供指定评测Provider/model/version及调用预算，研究没有借用本机凭据。评测设计见[模型能力分析](../model-capability-analysis.md)。不把mock的文字选择当作模型任务表现。
