# Lens Harness Plans

基线：`c0f0d08beac887d0fa61c5328e6c07413a020576`

## 阶段

- `plan_01.md` — Kernel 合同、Prompt IR、Frozen Model Invocation、完整 Request Budget
- `plan_02.md` — Durable Operation Runtime
- `plan_03.md` — Effect Contract V2、Agent Process、Execution IR
- `plan_04.md` — Capability / Skills / Plugin / MCP / LSP / A2A / ACP
- `plan_05.md` — Memory / Knowledge / Artifact / Verification / Context Intelligence
- `plan_06.md` — Sandbox / WASI / Remote Execution / Speculative Runtime
- `plan_07.md` — Observability / UI / Testing / Contract Freeze / v1 Release
- `plan_08.md` — Post-v1 / v2 增量演进

## 版本原则

`plan_01`–`plan_07` 全部属于扩大的 v1。v1 尽可能把下一代 Harness 的核心语义和边界定型。

`plan_08` 才是 post-v1/v2。v2 不进行大规模 Kernel 重构，而是在 v1 冻结的 Port、IR、Operation、Effect、Agent Process、Memory、Plugin、Sandbox 和 Prompt Compiler 上增量扩展。
