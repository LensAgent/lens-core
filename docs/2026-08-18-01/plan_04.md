# Lens Harness v1 · PLAN 04 — Capability Runtime、Skills、MCP、LSP、AG-UI 与统一扩展系统

日期：2026-08-18
阶段：04 / 08
目标版本：v1

## 0. 目标

v1 直接建立核心 Capability、Skill、MCP、LSP 和 UI Adapter 边界。Plugin、A2A、ACP 属于 v2，必须在 v1 Port、Operation、Effect 和 Policy 合同之上接入。

核心原则：

> 所有外部能力最终都必须进入 CapabilityDefinition / AdapterManifest / Operation / Effect / Policy 体系。

---

## 1. CapabilityDefinition V2

扩展字段：

- stable id
- semantic version
- kind
- model surfaces
- input/output schema
- prompt instruction
- effect analyzer
- concurrency analyzer
- result normalizer
- timeout
- output limits
- recovery contract
- suspension support
- detach support
- sandbox requirement
- trust level
- source package
- compatibility range

历史 Attempt 固定 Definition snapshot。

`sandbox requirement`、`trust level` 和 `source package` 在 v1 只作为兼容声明或诊断元数据；具体 Sandbox Grant、信任加载和外部 Package Runtime 属于 v2。

---

## 2. Assigned / Loaded / Manifest

继续保留三层：

```text
Assigned
   ↓
Loaded
   ↓
Attempt Schema Manifest
```

加强：

- Assignment 变化必须产生 revision。
- Loaded 有 source package/version。
- Attempt Manifest 保留完整 version/digest/model surface。
- provider retry 复用 Manifest。
- fallback 不允许扩大 Manifest。
- Subagent Assignment 不得超过 Parent grant。

---

## 3. Skill Runtime

Skill 不是可执行对象，而是 Capability instruction surface。

实现：

- Agent Skills 兼容加载器
- metadata progressive disclosure
- SKILL.md full-body lazy load
- resource references
- version/digest
- source trust
- unload/reload
- local cache

Skill 中引用工具只能通过 Capability Registry。

---

## 4. Core Context Extension

核心 Capability 可以提供 Context Source / Projector，但必须走版本化 Strategy/Port：

- deterministic
- source mapped
- digest stable
- no network/model call in pure projection
- external retrieval 必须先成为 Operation，再生成 committed receipt

禁止外部运行时代码或未注册的 `Context Build Hook` 修改 Prompt。Plugin Context Extension 属于 v2。

---

## 5. MCP

v1 保持当前 MCP `2026-07-28` Stateless Streamable HTTP Client 合同：

- Streamable HTTP
- `tools/list`
- `tools/call`
- pagination / ttl / cache scope
- elicitation / MRTR
- cancellation
- normalized Result / Artifact

MCP 的 Task、stdio、prompts、OAuth 和未来协议版本不属于本 v1 MCP 实现，后续通过 v2 Adapter 扩展。

MCP Resource 映射成只读 external source/capability，不直接写 Context。

---

## 6. LSP

完整 LSP Adapter：

- server lifecycle
- initialize/shutdown
- document sync
- workspace
- diagnostics
- hover
- definition
- references
- rename
- code action
- completion
- cancellation
- progress
- crash recovery

所有写动作需要 EffectContract。

LSP process 由 Operation/Execution Adapter 管理。Sandbox backend 属于 v2，v1 不得对 LSP 宣称强隔离。

---

## 7. AG-UI / UI Event Compatibility

如需支持 AG-UI 或类似 UI protocol，统一从 Snapshot / RuntimeEvent / Operation progress 派生。

不允许 UI protocol 成为 Canonical State 来源。

---

## 8. Protocol Capability Negotiation

v1 的 MCP、LSP 和 AG-UI Adapter 提供 versioned capability negotiation：

- protocol version
- supported methods
- suspension
- detached task
- streaming
- cancellation
- auth
- cache
- recovery

Kernel 根据 Manifest fail-closed。

---

## 9. Definition of Done

1. Skill/MCP/LSP/AG-UI 都进入统一 Capability/Adapter/Operation 边界。
2. MCP v1 范围与当前 Stateless Streamable HTTP 合同一致。
3. Context extension 有确定性和来源合同。
4. v2 的 Plugin/A2A/ACP 不需要改变 v1 Kernel 状态机。
5. v2 的外部协议不能绕过 Store、Policy、Effect、Operation。
