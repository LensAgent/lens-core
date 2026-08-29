# Lens Harness 开发计划

基线：`c0f0d08beac887d0fa61c5328e6c07413a020576`

这里的 `v1 / v2` 只是**开发阶段编号**，不是最终产品 release version。`plan_08` 可以理解为紧接当前阶段的下一轮开发（类似内部 `v1.0.1`），而不是产品意义上的 2.0。

因此本计划不以“为了避免 v2 重构，必须在 v1 预埋所有未来系统”为目标。原则改为：

1. 当前阶段只设计**已经有明确消费者、明确问题和明显收益**的抽象。
2. 能由现有对象、字段或简单规则表达的，不新增状态机、管理系统或中间层。
3. 延后的功能在下一开发阶段直接增加；只要不推翻当前 Canonical State 和核心边界，就不视为“大规模重构”。
4. 在正式 release 之前允许继续进行 breaking change，不提前做无意义的 Contract Freeze。
5. 当前产品仍是单用户、单设备、本地执行 Harness；不设计 Remote Execution / 分布式 Worker。

## 阶段

- `plan_01.md` — Model / Context 编译链：Prompt IR、Frozen Model Invocation、完整 Request Budget
- `plan_02.md` — 最小运行时状态系统与执行生命周期
- `plan_03.md` — Effect / Resource / Agent-Subagent 最小执行语义
- `plan_04.md` — Capability / Skills / Programmatic Tool Calling / LSP；MCP 后续工作全部延期
- `plan_05.md` — Artifact、Context Compression 与 Context Intelligence
- `plan_06.md` — 本地 Worker、Workspace 与 Recovery 收尾
- `plan_07.md` — UI、基础 Observability、文档与当前阶段收敛
- `plan_08.md` — 下一开发阶段：Testing、MCP、Speculation、Agent Compiler、Verification、AG-UI、Memory、Plugin、Sandbox 等

## 明确移除的提前设计

当前阶段不再设计：

- Generic Durable Operation Runtime
- Operation 状态表
- Suspension / Detached Operation
- RemoteExecutionPort / remote worker
- Kernel Transition Journal
- Transactional Outbox
- Agent Process 独立状态机
- Durable Mailbox 新系统
- Execution IR
- Agent Compiler
- Speculation
- Verification system
- AG-UI Adapter
- 新 MCP 能力
- Sandbox / WASI
- 完整 Testing / Eval / Release Gate

这些内容不是永久否定，而是在出现真实需求后再设计。

## Programmatic Tool Calling v1

PTC 属于当前阶段的模型/工具执行能力，不依赖 Agent Compiler。

模型侧调用路径固定为：

```text
capability_search
→ 下一 eligible ModelAttempt 获得已加载 Capability schema
→ programmatic_tool_run
→ program-issued tool call
→ Lens Policy / Effect / ResourceClaim / Call / Scheduler / Adapter
→ tool result 返回 PTC program
→ program_output 返回模型
```

`capability_search`、`programmatic_tool_run` 以及 PTC 内部发出的每一次 Capability 调用都必须经过 Policy。外层 `programmatic_tool_run` 的允许不代表对子 Tool 的授权。
