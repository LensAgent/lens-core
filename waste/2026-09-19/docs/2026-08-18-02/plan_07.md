# Lens Harness · PLAN 07 — UI、基础 Observability 与当前阶段收敛

日期：2026-08-18

## 0. 目标

产品仍在早期开发，本阶段不做正式 Testing/Quality/Release Gate，也不做过早 Contract Freeze。

目标只是让当前架构可观察、可操作、文档一致，便于继续快速迭代。

---

## 1. Observability 保持基础

继续使用：

- Structured Log
- AgentOps diagnostics
- RuntimeEvent
- Snapshot
- state_revision / entity revision

日志覆盖：

- model attempt start/end/error
- call start/end/error
- context compaction
- config reload
- recovery
- user wait/review
- capability load

当前不需要：

- 完整 OTel exporter
- 大规模 metrics taxonomy
- tracing backend
- eval telemetry warehouse

这些下一阶段有需求再做。

---

## 2. lens-facet 当前控制面

优先覆盖实际可用功能：

- Task
- Agent / Subagent
- Run / Step
- ModelAttempt
- Context preview/edit/override/compact/fork
- Token expected/safe
- Capability Assigned/Loaded
- Skill
- Policy approval
- WAITING user interaction
- Call / Result / Artifact
- Programmatic Tool Run 与 nested Call tree
- Cancel / retry / basic recovery
- Config
- Pair
- logs / diagnostics

不要求当前 UI 支持未来系统：

- Operation
- Verification
- Memory
- Plugin
- Sandbox
- Speculation
- AG-UI

---

## 3. Snapshot / SSE

保持当前简单模型：

```text
connect
→ subscription.ready
→ Snapshot / detail read
→ SSE 通知变化
→ state_revision 发现缺口
→ 重新读取 Snapshot
```

SSE 不做 Event Log。

不增加 replay protocol。

---

## 4. API

当前 API 继续围绕现有 Canonical entities。

不为了未来功能提前增加：

- `/operations`
- `/memory`
- `/plugins`
- `/verification`
- `/sandbox`
- `/speculation`

等真实功能进入下一阶段再加。

---

## 5. 文档同步

每次实现修改同步：

- Level 2：行为和不变量
- Level 3：Schema / Store / Runtime 细节
- Level 1：主流程
- CONTEXT.md：术语
- README：使用入口

日期 PLAN 只是快照，不作为规范。

---

## 6. 不做 Contract Freeze

项目还在快速迭代，不进行 release-style freeze。

允许：

- 修改内部 Port
- 修改 Schema/migration
- 修改 Prompt IR
- 修改状态 enum
- 修改 HTTP API

前提是：

- 当前 Architecture 同步修改
- migration 明确
- 不静默破坏已有数据

真正 release 前再做兼容承诺。

---

## 7. Testing

按当前开发阶段，正式测试体系全部放到 `plan_08.md`。

当前可以使用：

- typecheck
- lint
- build
- secret scan
- 手工 smoke

但不在本阶段建立：

- Unit suite
- Property suite
- Recovery suite
- Eval Harness
- Release evidence

---

## 8. AG-UI

全部移至 `plan_08.md`。

v1 当前只维护自己的 HTTP/Snapshot/SSE/lens-facet 控制面。

---

## 9. Definition of Done

1. 当前核心功能在 lens-facet 可观察和操作，包括 PTC 外层调用及其 nested Call。
2. Snapshot/SSE 不成为第二事实来源。
3. 日志足以定位常见 Runtime 问题。
4. Architecture 与实现保持同步。
5. 不提前冻结 release contract。
6. 不为了未来功能增加空 API、状态或管理页面。
