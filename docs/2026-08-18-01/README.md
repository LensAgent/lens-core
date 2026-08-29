# Lens Harness Plans

基线：`c0f0d08beac887d0fa61c5328e6c07413a020576`

## 阶段

- `plan_01.md` — Kernel 合同、Prompt IR、Frozen Model Invocation、完整 Request Budget、Advanced Context Compiler
- `plan_02.md` — Durable Operation Runtime
- `plan_03.md` — Effect Contract V2、Agent Process、Execution IR、Agent Compiler
- `plan_04.md` — Capability / Skills / MCP / LSP / AG-UI
- `plan_05.md` — Artifact / Verification / Context Intelligence
- `plan_06.md` — Workspace / Staged Workspace / Remote Execution / Speculative Runtime
- `plan_07.md` — Observability / UI / v1 Contract Freeze
- `plan_08.md` — Memory / Knowledge / Plugin / A2A / ACP / Sandbox / Testing / post-v1 演进

## 版本原则

`plan_01`–`plan_07` 仍属于 v1，但只包含调整后的范围。Memory、Knowledge、Plugin、A2A、ACP、Sandbox 和正式 Testing/Quality Gate 不属于 v1 实现内容。

`plan_08` 是 post-v1/v2。v2 不重做 Kernel、Port、IR、Operation、Effect、Agent Process、Prompt IR 或 Prompt Compiler，而是在这些 v1 合同上增加 Memory、Knowledge、Plugin、外部协议、Sandbox 和完整质量体系。

`Agent Compiler` 和 `Advanced Context Compiler` 已提前到 v1，分别由 `plan_03` 和 `plan_01` 冻结其输入、输出、版本和 digest 合同。
