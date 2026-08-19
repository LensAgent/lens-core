# Lens Harness v1 · PLAN 04 — Capability Runtime、Skills、Plugin、MCP、LSP、A2A、ACP 与统一扩展系统

日期：2026-08-18
阶段：04 / 08
目标版本：v1

## 0. 目标

v1 直接建立最终扩展边界，避免 v2 再把 Capability / Plugin / Protocol 重新组织一次。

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

## 4. Plugin Runtime v1

v1 不再延期 Plugin Runtime。

建立：

```text
Plugin Package
  ├─ manifest
  ├─ skills
  ├─ mcp config
  ├─ capability adapters
  ├─ optional LSP
  ├─ assets
  └─ Lens extension metadata
```

Plugin 不得：

- 直接注册 HTTP Route 绕过 Access/Policy
- 直接 migration 任意表
- 直接写 Store
- 绕过 Operation Runtime
- 注入任意 Context Hook 而无版本合同

---

## 5. Plugin Trust / Lifecycle

支持：

- install
- inspect
- enable
- disable
- upgrade
- downgrade
- uninstall
- compatibility check
- signature/provenance metadata
- permission preview
- migration preview

插件升级不得改写历史 Attempt Definition snapshot。

---

## 6. Context Extension

允许插件提供 Context Source / Projector，但必须走版本化 Strategy/Port：

- deterministic
- source mapped
- digest stable
- no network/model call in pure projection
- external retrieval 必须先成为 Operation，再生成 committed receipt

禁止任意 `Context Build Hook` 修改 Prompt。

---

## 7. MCP

v1 扩展到完整现代 MCP 核心能力，至少设计兼容：

- initialize/session
- Streamable HTTP
- stdio
- tools
- resources
- prompts
- elicitation / MRTR
- tasks
- OAuth / auth extension
- pagination / ttl / cache scope
- cancellation
- progress
- logging

MCP Task 映射为 Detached Operation，不映射成 Lens Task。

MCP Resource 映射成只读 external source/capability，不直接写 Context。

---

## 8. LSP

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

LSP process 由 Operation/Sandbox 管理。

---

## 9. A2A

v1 建立 A2A Adapter：

- AgentCard discovery
- auth metadata
- Message
- Task
- Artifact
- streaming
- polling
- push notification
- cancel
- extensions

远程 A2A Agent 不成为内部 Subagent 实现。

映射：

```text
A2A Agent → Remote Agent Descriptor
A2A Task  → Detached Operation
A2A Artifact → Artifact reference
```

---

## 10. ACP

建立 Agent Client Protocol Adapter，用于 IDE / editor client：

- session
- user prompt
- permission request
- filesystem/editor context
- terminal capability
- cancellation
- progress
- tool call visualization

ACP 是 Client/Transport Adapter，不成为 Kernel primitive。

---

## 11. AG-UI / UI Event Compatibility

如需支持 AG-UI 或类似 UI protocol，统一从 Snapshot / RuntimeEvent / Operation progress 派生。

不允许 UI protocol 成为 Canonical State 来源。

---

## 12. Protocol Capability Negotiation

所有 Adapter 提供 versioned capability negotiation：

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

## 13. Definition of Done

1. Skill/Plugin/MCP/LSP/A2A/ACP 都进入统一 Capability/Adapter/Operation 边界。
2. Plugin Runtime 在 v1 定型。
3. v2 增加协议时不需要重新设计 Plugin/Capability 内核。
4. MCP Task 与 Lens Task 不混淆。
5. 远程 Agent 与内部 Subagent 不混淆。
6. Context extension 有确定性和来源合同。
7. Plugin 不能绕过 Store、Policy、Effect、Operation。
