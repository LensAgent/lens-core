# 持久化验收纵切 v1

> 状态：已在 grill 中同意的阶段性设计；不是全局产品契约。
>
> 本文承载当前实现顺序和 DoD。全局产品需要什么以 [VISION](../VISION.md) 为准；Phase 0 是独立的探索性兼容产物，不是本纵切的架构基线。

## 1. 目标

用一个单 Agent、多文件 bugfix 任务验证 Lens 的持久化控制闭环：模型流式输出、Capability 执行、Owner 控制、事件回放、恢复和工程追溯同时成立。

## 2. 范围与 DoD

- 多文件 bugfix、测试和最小结构化 Verification 事实；
- 流式 `ModelPort`、多个 provider tool-call intent 和顺序 Capability Call；
- 权限 Wait、follow-up queue、独立 interrupt/cancel/resume；
- 精确 Effective Context snapshot，以及逐 block 的 provenance/trust；
- 可观测、可取消的预算守卫；LLM output loop 与 Capability selection loop 独立检测、及时中断、保留 partial output/evidence，并进入对应 `suspended` reason，不自动 retry 或 fallback；
- 每个 provider tool-call intent 先形成可追踪 Call，再形成配对 `call.result`；确定失败为 `ok=false`，外部副作用无法确认时为 `unknown outcome`；
- SQLite 持久事件日志、重启后的事件 replay、projection rebuild、SSE 断线续接；
- `commandId` 去重、canonical request hash、`expectedVersion` 冲突、处理中崩溃后的 `recovery_required`；recovery/retry 使用新的领域 commandId，以 causation ref 关联原 command，不直接重放旧 payload；
- `project-list`、`task-list`、`agent-list`、`run-list` 和 `command-get` 查询；
- 从用户请求追溯到 Effective Context、审批、Call、Result、Verification 和声明的外部影响；
- 用 deterministic fake 验证特化 Capability 的 operation ID、contract、优先级、工具面限制、registry revision 固定、特化失败不自动 fallback 和 Owner override。

## 3. 明确不在本纵切

- Phase 0 的兼容事件 envelope、内存 EventStore 和 Run-scoped API 不反向约束本纵切；
- 真实跨平台 `DeleteFileTool`、回收站/恢复和永久删除语义，另立 Capability slice；
- 数据库加密、完整全局领域模型、远程访问和完整 OS sandbox；本纵切只验证受控 adapter 的执行边界。
- 并行副作用 Capability 编排、稳定跨分页快照和 Turn/RequestAttempt 公开 aggregate。

## 4. 验收原则

必须同时验证正常执行、确定失败、unknown outcome、取消、重试、恢复、断线、revision 和安全边界；成功路径单独通过不足以完成本纵切。所有阶段性取舍必须保留可逆边界，不得把本文的实现顺序回写成 VISION 的产品非目标。
