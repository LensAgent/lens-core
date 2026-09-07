# 代码地图与研究覆盖

基线 `3b974c47f84ca154e748b9ee02b62ee2384ddbbe`，初始工作树干净。当前48个src TypeScript文件，共8,981行（含空行/注释，按文本换行计算）。[source-inventory.json](source-inventory.json)由TypeScript AST生成每文件import、class/method/function位置和SHA-256，覆盖全部src，不等于宣称每行都完成形式化验证。

| 模块 | 研究深度 | 关键责任 |
|---|---|---|
| entry/launch/core host | 调用链+完整启动smoke | composition、health-only、shutdown |
| contracts/config/profile | 合同+消费点搜索+实装依赖 | Schema与真实model请求能力 |
| agent/context/model | 深读主函数、局部复现、实际SDK两轮 | 模型输入、loop、PTC、compaction |
| calls/scheduler/capabilities | 深读+并发/异常实验 | Policy、Claim、分区、等待、Result |
| store/schema/database | 主要事务、Context/Call/Run/Recovery/fork路径深读 | 事实所有权、异常一致性 |
| http/access/events | ingress/route/SSE/授权/观测路径 | 控制面和派生事件，不做全量HTTP攻防 |
| MCP/LSP/Executor/revert | Adapter、协议边界、资源管理静态追踪 | 无真实第三方服务互操作验收 |
| artifacts/results/event-log | 深读+大输出/日志实验 | 存储与模型可见性 |
| skills/diagnostics/cache/observability | 完整主要实现+配置consumer搜索 | 区分真功能与诊断空壳 |
| 外部Executor | 限定读取process实现/关键RPC与revision | 确认独立部署、非OS sandbox；不是第二仓库全面审计 |

直接运行依赖：AI SDK 7.0.52；OpenAI/Anthropic Adapter 4.0.30；compatible 3.0.23；better-sqlite3 13.0.3；Fastify 5.11.2；AJV 8.20.0；grpc-js 1.14.4；TypeScript 5.9.3；tsx 4.21.0。来源：根package.json与pnpm-lock.yaml importer。

依赖方向：HTTP→Store/ProjectRuntime；Agent→Context/Gateway/Registry/Calls/Reviewer；Calls→Scheduler/Registry/Artifacts/Store；Gateway→AI SDK Providers；Store→SQLite/EventBus/EventLog；ProjectRuntime→Kernel/Skill注册；Host组合所有实例级资源。Contract文件只有类型/常量，没有I/O。

复现地图命令：`node --import tsx docs/2026-09-07-01/research-notes/inventory.mjs`。外部资料抓取脚本为`fetch-sources.mjs`，只下载公开文档；快照与索引在sources/。
