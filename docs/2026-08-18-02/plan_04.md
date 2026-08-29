# Lens Harness · PLAN 04 — Capability、Skills、Programmatic Tool Calling 与 LSP

日期：2026-08-18

## 0. 目标

收敛 Capability 模型，只实现当前产品真正需要的能力发现、按需加载、Programmatic Tool Calling 和本地开发工具接入。

MCP 当前不继续扩展；所有 MCP 后续工作移至 `plan_08.md`。

AG-UI、A2A、ACP、Plugin Runtime 同样移至下一开发阶段。

---

## 1. CapabilityDefinition

保留当前必要字段：

- id
- version
- name
- kind
- description/search hints
- load mode
- model surfaces
- input/output schema
- prompt text
- adapter id
- effect analyzer id / static effect
- concurrency analyzer id
- result normalizer id
- assignment mode
- timeout
- output limit

不在当前阶段加入：

- sandbox requirement
- package trust
- plugin provenance
- remote execution metadata
- detached task metadata

这些由未来对应系统自己定义。

---

## 2. Assigned / Loaded / Attempt Manifest

继续保留：

```text
Assigned
   ↓
Loaded
   ↓
Attempt Schema Manifest
```

必要规则：

- Assignment 只能由明确操作改变。
- Loaded 只是 Assigned 的子集。
- Attempt Manifest 在 ModelAttempt 创建时冻结。
- provider retry 复用 Manifest。
- fallback 不扩大 Manifest。
- Subagent 不得获得超过 Parent Assignment 的能力。

---

## 3. Capability Catalog / Search

保留 lightweight Catalog。

目标：

- 不把所有完整 Tool Schema / Skill 正文永久塞进 Context。
- 模型可通过 `capability_search` 发现 Assigned capability。
- deferred capability 在 load 后从下一 eligible ModelAttempt 开始生效。

Catalog budget 与 PLAN 01 完整 request budget 打通。

---

## 4. Skills

Skill 继续定义为 instruction surface，而不是独立执行引擎。

支持：

- metadata discovery
- SKILL.md lazy load
- version/digest
- resource references
- unload/reload
- local cache

Skill 引用的 Tool/Command 仍必须走 Capability Registry。

不增加：

- Skill 自己的权限系统
- Skill 自己的状态机
- Skill 自己的 Worker

---

---

## 5. Programmatic Tool Calling

### 5.1 定位

PTC 用于一个 ModelAttempt 内的 bounded、tool-heavy 数据处理阶段。

它不替代：

- 普通 direct Tool Call
- Capability Registry
- Policy
- Effect
- Scheduler
- Agent loop

PTC 只改变“多个 Tool Call 如何由程序组织以及中间结果在哪里处理”。

### 5.2 两个模型入口

v1 固定使用：

```text
capability_search
programmatic_tool_run
```

#### `capability_search`

沿用现有 Capability Search：

- 只搜索 Assigned capability；
- 结果受 catalog/search budget；
- 调用本身经过 Policy；
- 可以触发 deferred capability load；
- 新 load 只影响下一 eligible ModelAttempt，不修改当前 Frozen Attempt Manifest。

#### `programmatic_tool_run`

作为核心模型能力存在。

模型输入至少包含：

```ts
interface ProgrammaticToolRunInput {
  readonly program: string
  readonly capabilityIds: readonly string[]
}
```

可访问 capability 必须满足：

- 在当前 Frozen Attempt Schema Manifest 中；
- 出现在 `capabilityIds`；
- 不是 `programmatic_tool_run` 本身；
- 有正常 CapabilityDefinition / Adapter；
- 调用时通过目标 Capability Policy。

PTC 不能通过名称字符串访问 Registry 中未冻结到当前 Attempt 的能力。

### 5.3 Tool bridge

PTC program 不得到真实 Adapter。

它只能调用一个受控 bridge，例如概念上的：

```ts
await callTool(capabilityId, input)
```

bridge 每次请求都执行：

```text
resolve frozen capability
→ validate input schema
→ Policy
→ Effect
→ ResourceClaim
→ create nested Call
→ Scheduler
→ Adapter
→ Result
→ return Result to program
```

任何捷径都禁止。

### 5.4 Policy

所有请求必须过 Policy：

```text
capability_search                → Policy
programmatic_tool_run            → Policy
nested tool call #1              → target Capability Policy
nested tool call #2              → target Capability Policy
...
```

外层 PTC 权限从不继承到子 Tool。

如果 nested Capability 需要交互式审批，v1 返回：

```text
POLICY_REQUIRES_DIRECT_CALL
```

而不是让 hosted program 进入长期 WAITING。

### 5.5 结果与 Context

PTC 的主要收益之一是让大量中间 Tool Result 留在 program 侧处理。

因此：

```text
nested Call Result
→ Store
→ PTC runtime
× 不独立进入模型 Context

program_output
→ programmatic_tool_run Result
→ Full Context / next model input
```

这不会牺牲执行审计：nested Call/Result 仍然存在，只是不作为独立模型输入。

### 5.6 Artifact

如果 nested Call 产生 Artifact：

- Artifact 正常持久化；
- program 只获得安全的 Artifact reference/metadata；
- 外层 `programmatic_tool_run` Result 可以返回 Artifact IDs；
- 不把任意本地路径或 credential 直接暴露给 program。

### 5.7 限制

v1 只需要少量必要限制：

- 禁止 recursive `programmatic_tool_run`；
- 禁止在 program 内动态 `capability_search`；
- `maxToolCalls` 防止无限调用；
- 总输出继续受现有 output limit；
- 并发继续由现有 Scheduler 限制，不新增 PTC concurrency manager。

### 5.8 Provider Adapter

PTC 只在目标 Provider/Model 明确支持时暴露。

v1 优先使用 Provider-hosted PTC runtime，而不是本地执行模型生成的 JavaScript。

Provider Adapter 负责把 Lens `programmatic_tool_run` 语义 lower 到 Provider PTC，并把 program-issued tool calls 重新送回 Lens Tool bridge。

不支持 PTC 的 Adapter：

- 不暴露 `programmatic_tool_run`；
- 继续支持 direct Tool Call；
- 不做本地 fallback runtime。


## 6. LSP

LSP 是当前值得实现的外围 Adapter。

支持核心开发能力：

- initialize/shutdown
- document sync
- diagnostics
- hover
- definition
- references
- rename
- code action
- completion
- cancellation
- crash restart

### LSP 写操作

rename / code action 等产生 workspace write 时：

- 通过 Capability Call
- 经过 Effect/ResourceClaim
- 生成规范 Result

LSP Server 不直接修改 Lens Store。

---

## 7. MCP

当前代码已有的 MCP 能力可以保留，但**当前阶段不再新增 MCP 设计或功能**。

不在本阶段继续做：

- MCP Tasks
- stdio
- prompts
- resources expansion
- OAuth
- initialize/session 扩展
- 新 transport
- 新协议版本
- 更复杂 cache/session 管理

这些全部放入 `plan_08.md`。

当前计划只要求已有 MCP 代码不破坏统一 Capability / Adapter 边界。

---

## 8. Context Extension

当前阶段不设计通用外部 Context Hook。

只允许核心 Context Builder / Strategy 产生 Prompt projection。

未来 Plugin、MCP Resource、Memory 等需要注入 Context 时，通过明确的 source object → projection 接口增加。

---

## 9. Definition of Done

1. CapabilityDefinition 不包含没有当前消费者的未来字段。
2. Assigned/Loaded/Manifest 三层行为清晰。
3. Skill 是 instruction surface，不是独立 Runtime。
4. LSP 通过 Capability/Effect/Result 边界接入。
5. MCP 当前阶段不再扩展。
6. 不实现 AG-UI/A2A/ACP/Plugin Runtime。
7. `capability_search`、`programmatic_tool_run` 和每个 nested Tool Call 全部经过 Policy。
8. PTC 不拥有独立执行状态机或权限系统。
9. PTC nested Result 不独立进入模型 Context。
