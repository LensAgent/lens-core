# Lens Core Context

> **Status:** Current terminology and implementation context  
> **Baseline:** `LensAgent/lens-core` · `docs/docs-clean-refactor-rebuild` · `5195e0a09948481ebcca10486f9d403545e9d23f`  
> **Date:** 2026-09-19

This file is the compact shared vocabulary for working on the current `lens-core` repository. It is not an independent product specification. When this file conflicts with current source, Schema, configuration, tests, or reproducible runtime behavior, the implementation evidence wins and this file should be corrected.

For the detailed implementation snapshot, see [`docs/2026-09-19-01/current-system-architecture.md`](./docs/2026-09-19-01/current-system-architecture.md).

## 1. Evidence rules

- Current implementation facts come from source code, machine-readable Schema/configuration, tests, and runtime evidence.
- `waste/` is historical material only. Never use it to infer current behavior.
- A proposal, plan, or historical architecture is not an implemented fact.
- If behavior depends on a live Provider, Executor, MCP server, LSP process, filesystem, or network and has not been exercised, describe the code path and mark the runtime conclusion as needing verification.
- Use current identifiers, paths, state names and wire field names rather than replacing them with historical terminology.

## 2. Process vocabulary

**Core**  
The `lens-core` process/library in this repository. It owns canonical Lens Harness state, the HTTP/SSE API, model orchestration, Context preparation, capability/call orchestration and recovery.

**Facet**  
A client/UI of Core. Facet is a separate repository/process boundary and communicates through Core's HTTP/SSE contract.

**Executor**  
The independent `lens-remote-executor` gRPC process. It executes the principal filesystem, terminal, Git, search and native file-manager capabilities. It is not a submodule of Core. Core and Executor maintain separate copies of `proto/executor.proto`.

**Provider**  
A configured model backend exposed through `AiModelGateway`. Model references use `provider/model`.

**MCP server**  
An optional external integration whose discovered tools are registered as capabilities. One unavailable MCP server can degrade independently of overall Core readiness.

**LSP process**  
A language-server subprocess owned by Core's LSP adapter/pool. It is distinct from Executor command execution.

## 3. Durable entity vocabulary

**Project**  
Top-level Core working set. It owns Workspaces and Tasks and has one lazily built Project runtime.

**Workspace**  
A named set of one or more ordered filesystem paths belonging to a Project. A Call is associated with a Workspace, while Project execution can expose all Project workspace paths to a capability according to the current runtime logic.

**Task**  
Project-owned user/work unit. A Task owns Sessions and can be archived/cleaned under Store rules.

**Session**  
Task-owned conversational/runtime grouping. A Session owns Agents.

**Agent**  
The persisted execution actor. Root agents and subagents use the same entity shape; parentage distinguishes a subagent.

**Pending Message**  
A queued user message not yet consumed into an active Run.

**Message**  
A committed conversation/message fact.

**Run**  
One persisted execution attempt for an Agent. A Run contains ordered Steps and reaches a terminal state rather than being silently resumed as the same process-local operation after interruption.

**Step**  
One bounded model/tool iteration inside a Run.

**ModelAttempt**  
One persisted provider request attempt, including the preparation/capability snapshot needed to describe that request. Retry/fallback requests are separate attempts.

**Partition**  
An ordered grouping of Calls created from model tool choices. Calls inside a safe partition may execute concurrently; partitions preserve model order.

**Call**  
A persisted capability invocation. A Call is created before adapter execution and moves through policy/wait/queue/run/terminal states.

**Result**  
The normalized terminal output associated with a Call.

**Artifact**  
Binary/large output stored outside SQLite with canonical ownership/metadata persisted in SQLite.

## 4. Context vocabulary

**Persisted Context**  
The committed Context facts stored for an Agent: turn groups/items, visibility/order, overrides, compaction records and included tool/results as represented by the Store.

**TurnGroup**  
The Store-level grouping used for Context visibility/reorder/edit boundaries.

**Context item**  
A committed model-visible source item. Its current visibility/editability/lock behavior is defined by Store and HTTP code, not by historical docs.

**ContextOverride**  
A persisted source-bound replacement/instruction applied by `ContextEngine` while deriving a model request.

**Prepared Context**  
The transient request messages returned by `ContextEngine.prepare()`. It is derived from persisted Context + overrides + loaded Skill prompts + model profile prompt + deterministic projection. It is not itself a second canonical datastore.

**Projection decision**  
A recorded decision from deterministic request shaping such as tool-result budgeting, `snip`, `microcompact`, or context collapse.

**Compaction**  
A model-backed operation that summarizes older Context and persists a new compaction boundary/summary while preserving a bounded recent segment. Do not use “compaction” as a synonym for every local projection stage.

**Token estimate**  
The local request-size estimate used for context budgeting. Current configuration names the estimator mode `universal_tel`; it should not be described as exact provider billing/tokenization unless verified separately.

## 5. Capability and execution vocabulary

**Capability**  
A callable or prompt-bearing unit registered in a Project-local `CapabilityRegistry`. A capability has a definition, manifest, effect scope, adapter and resource-claim behavior.

**Skill**  
A capability kind that can contribute prompt text and is discovered from Project workspaces. Skill manifests are intentionally excluded from the process-global runtime contract digest.

**Assigned capability**  
A capability currently assigned to an Agent according to persisted assignment state.

**Loaded capability**  
An assigned capability selected for exposure to eligible future model requests.

**Attempt capability manifest**  
The concrete capability surface captured for one ModelAttempt. Historical attempts are interpreted from their recorded surface rather than today's registry alone.

**Effect scope**  
One of `read_only`, `workspace_write`, `external`, or `full`. It describes the capability's consequence class for policy admission.

**Policy**  
The permission decision applied to a capability/effect. It can queue, deny, request user approval, or send a Call through auto review.

**Resource claim**  
The concurrency resource/mode calculated for a Call. The Scheduler uses claims plus numeric limits to decide safe parallel execution.

**Scheduler lease**  
Process-local permission for one persisted queued Call to enter running execution. It is not durable state.

**Auto review**  
A model-backed policy decision for a waiting Call. It resolves policy admission; it does not replace normal Call persistence/execution.

## 6. State and synchronization vocabulary

**Canonical state**  
Committed SQLite state owned by `Store`.

**`state_revision`**  
The global revision advanced with committed state changes. It is the main synchronization ordering for durable business state.

**`metadata_revision`**  
Runtime metadata revision used for configuration/pair/contract synchronization independent of ordinary entity state.

**`instance_epoch`**  
Identity of one running Core instance epoch. A changed epoch means clients must not treat an old stream/snapshot as continuous with the new process.

**Runtime Snapshot**  
A bounded committed view used by clients to establish/resynchronize runtime state.

**Runtime event / SSE event**  
A live notification or stream delta. It is not canonical history. `entity.changed` tells a client what committed resource should be re-read.

**`runtime_contract_digest`**  
Digest of the stable runtime adapter/capability contract used by synchronization checks. Project-local Skills are intentionally not part of this global digest.

**`config_digest` / `file_digest`**  
The active effective configuration digest versus the config file's own digest. Restart-only changes can make them represent different effective/file states until restart.

**`pair_digest`**  
Digest/revision material for the current client whitelist state.

## 7. Access vocabulary

**PairStore / pair file**  
The file-backed local client whitelist. Unknown clients can appear as unverified; verified entries are admitted to protected API routes.

**Browser identity**  
A deterministic Core client identity derived from the browser fingerprint contract.

**Native identity**  
A deterministic Core client identity derived from native MAC + hardware-ID material.

**Project scope**  
The Project selected for an API request/SSE subscription. Project scope determines which Project runtime and state view the request uses.

## 8. Configuration vocabulary

**File config**  
The validated document on disk.

**Effective config**  
The configuration actually active in the process. Restart-only fields remain at their old effective values after a file edit until process restart.

**Hot-applied settings**  
Top-level changes not in the restart-only set. Examples include policy/model/context/concurrency/SSE settings; their exact validity still comes from the current schema.

**Restart-only settings**  
`listen`, `tls`, `database`, `executor`, `artifacts`, `pairPath`, `persistence`, `observability`, `mcpServers`, and `lspServers` in the current implementation.

## 9. Fact boundaries to preserve in reviews

- Do not describe SSE, logs, traces or process-local scheduler state as canonical business state.
- Do not describe Executor-owned file history as Core-owned file-byte history.
- Do not treat an optional MCP outage as equivalent to total Core failure.
- Do not treat a written restart-only config value as active before restart.
- Do not treat deterministic request projection as persisted Context mutation.
- Do not infer current behavior from `waste/`.
- Do not assume a successful static analysis proves a live Provider/Executor/network path works in the deployment environment.

## 10. Current reading map

- System architecture: [`docs/2026-09-19-01/current-system-architecture.md`](./docs/2026-09-19-01/current-system-architecture.md)
- Engineering rules: [`AGENTS.md`](./AGENTS.md)
- Claude Code entry: [`CLAUDE.md`](./CLAUDE.md)
- Document governance: [`docs/document-lifecycle.md`](./docs/document-lifecycle.md)
- Runtime composition: `src/core/host.ts`
- HTTP/API: `src/http/server.ts`
- Agent loop: `src/runtime/agent.ts`
- Context: `src/runtime/context.ts`
- Model gateway: `src/runtime/model.ts`
- Calls/scheduling: `src/runtime/calls.ts`, `src/runtime/scheduler.ts`
- Canonical Store/schema: `src/store/store.ts`, `src/store/schema.ts`
