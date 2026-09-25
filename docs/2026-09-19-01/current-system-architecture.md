# Lens Core — Current System Architecture

> **Status:** Current implementation snapshot  
> **Repository:** `LensAgent/lens-core`  
> **Branch:** `docs/docs-clean-refactor-rebuild`  
> **Baseline commit:** `5195e0a09948481ebcca10486f9d403545e9d23f`  
> **Snapshot date:** 2026-09-19

This document describes the system that is implemented in the baseline above. It is not a future design, migration plan, or compatibility promise.

The implementation facts in this document were reconstructed from the current source tree, machine-readable configuration and schema, and a fresh CodeGraph v1.6.0 index. Historical material under `waste/` was deliberately excluded from the analysis and is not used as evidence for current behavior.

## 1. Evidence and verification scope

The primary evidence is the current implementation:

- process and bootstrap: `src/launch.ts`, `src/entry/*`, `src/core/host.ts`;
- HTTP and access: `src/http/server.ts`, `src/core/access.ts`;
- project/runtime composition: `src/runtime/projects.ts`;
- agent/model/context/call execution: `src/runtime/agent.ts`, `src/runtime/model.ts`, `src/runtime/context.ts`, `src/runtime/calls.ts`;
- capability, policy, scheduling, results, and artifacts: `src/runtime/capabilities.ts`, `src/runtime/policy.ts`, `src/runtime/scheduler.ts`, `src/runtime/results.ts`, `src/runtime/artifacts.ts`;
- persistence and recovery: `src/store/store.ts`, `src/store/schema.ts`, `src/store/database.ts`, `src/store/event-log.ts`;
- external adapters: `src/adapters/*`, `proto/executor.proto`;
- configuration: `src/config/*`, `config/lens.example.jsonc`;
- diagnostics and notifications: `src/runtime/events.ts`, `src/runtime/observability.ts`.

A clean CodeGraph index was built with `waste/**` and `docs/**` excluded. It indexed 54 current implementation/configuration files and produced 1,156 symbols and 5,610 relationships. CodeGraph is used here to cross-check dependency and caller/callee paths; source code remains the authority when graph extraction is incomplete or ambiguous.

This reconstruction did **not** start a full live Lens deployment with an Executor, model provider, MCP server, or browser client. Statements about those integrations therefore describe implemented control flow and contracts, not an end-to-end runtime acceptance result.

## 2. System role and process boundary

`lens-core` is the stateful Lens Harness backend. It owns:

- the HTTP/SSE control API used by Facet and other clients;
- project, workspace, task, session, agent, run, step, attempt, call, result, artifact, and context state;
- model request orchestration and provider routing;
- context construction, deterministic projection, and model-backed compaction;
- capability assignment, loading, policy decisions, call scheduling, and normalized result persistence;
- SQLite canonical state and startup recovery;
- runtime notifications, observability, retention, and configuration reload behavior.

It does **not** directly implement the main filesystem/terminal/Git/search worker boundary. Those capabilities are delegated through gRPC to the independent `lens-remote-executor` process. Core also talks outward to model providers, configured MCP servers, and configured LSP processes.

The published package requires Node.js 24 or later. The normal executable is `lens-core` / `dist/entry/node.js`. A Bun entry exists and invokes the same `launchCore` implementation with a different adapter target; the business runtime is not duplicated for Bun.

```mermaid
flowchart LR
    C["Facet / native client"] -->|HTTP + SSE| H["Fastify HTTP server"]
    H --> A["Access + project scoping"]
    H --> PR["ProjectRuntimes"]

    PR --> AR["AgentRuntime"]
    AR --> CX["ContextEngine"]
    AR --> MG["AiModelGateway"]
    AR --> CR["CallRuntime"]
    CR --> SCH["Scheduler"]
    CR --> REG["CapabilityRegistry"]

    PR --> ST["Store / SQLite WAL"]
    ST --> EV["EventBus"]
    ST --> AS["ArtifactStore"]

    REG --> EX["lens-remote-executor\ngRPC"]
    REG --> MCP["MCP servers"]
    REG --> LSP["LSP child processes"]
    MG --> MP["Model providers"]

    H --> EV
    EV -->|SSE notifications| C
```

## 3. Bootstrap and lifetime

`launchCore()` in `src/core/host.ts` is the composition root. The current startup path is:

1. Resolve the install root and load `ConfigRuntime`.
2. Validate Core adapter manifests for the selected runtime target.
3. Create `Observability`, the process `EventBus`, and the file-backed `PairStore`.
4. Load the pair file. A pair-load failure becomes a readiness blocker rather than preventing the process from being constructed.
5. Optionally load the append-only state event log.
6. Open SQLite, construct the `Store`, and run startup recovery.
7. Create `<install-root>/workspace` and ensure a default Project exists. The default workspace is intentionally separated from the application root so Agent file capabilities do not automatically gain access to configuration secrets and the pair file.
8. Create the Executor gRPC client and probe its health. A failed probe becomes a readiness blocker.
9. Create shared runtime infrastructure: `Scheduler`, `ArtifactStore`, `AiModelGateway`, `AutoReviewer`, and `LspPool`.
10. Register Executor, LSP, revert, and discovered MCP capabilities. An unavailable optional MCP server degrades only that integration; it does not make the whole Core unready.
11. Create `ProjectRuntimes`, pin/build the default Project runtime, and start idle runtime eviction.
12. Create and listen with the Fastify server.
13. Start pair-file watching, configuration watching, and hourly retention maintenance.

The server may therefore be alive while readiness is restricted to health-only mode. Liveness and readiness are distinct concepts in the implementation.

Graceful shutdown is also owned by the composition root. The ordered close path stops ingress and watches/timers, closes project runtimes and scheduling, closes events/LSP/Executor, waits for server shutdown, then closes observability and the store. The whole sequence is bounded by `shutdown.graceMs` (30 seconds by default). Work that cannot be confirmed before process exit is left for startup recovery rather than making shutdown unbounded.

## 4. Module map

| Area | Main implementation | Responsibility |
|---|---|---|
| Public library/entry | `src/launch.ts`, `src/entry/*` | Export `launch()`, start Node/Bun processes, handle graceful stop request/signals. |
| Composition | `src/core/host.ts` | Construct and connect all process-wide services. |
| Access | `src/core/access.ts` | Browser/native client identity, pair-file whitelist, revocation. |
| HTTP | `src/http/server.ts` | Fastify routes, envelopes, readiness gate, project scope, SSE and control endpoints. |
| Configuration | `src/config/runtime.ts`, `src/config/schema.ts` | JSONC validation, hot reload, restart-only settings, public config projection. |
| Project runtime | `src/runtime/projects.ts` | Lazily build project-local capability/context/call/agent runtimes. |
| Agent loop | `src/runtime/agent.ts` | Runs, steps, model attempts, tool materialization, partitions, compaction and subagents. |
| Context | `src/runtime/context.ts` | Build model input from committed context, overrides, skills and projection stages. |
| Model | `src/runtime/model.ts` | AI SDK provider adapters, streaming model events, tools and provider-hosted tool calling. |
| Capability runtime | `src/runtime/capabilities.ts` | Registry, schema validation, catalog/search, effect and resource-claim resolution. |
| Policy | `src/runtime/policy.ts`, `src/runtime/review.ts` | Effect-policy admission and model-backed auto review. |
| Call execution | `src/runtime/calls.ts` | Dispatch persisted Calls, acquire scheduling lease, execute adapter, persist terminal Result. |
| Concurrency | `src/runtime/scheduler.ts` | Global/per-step/per-adapter limits and resource-conflict exclusion. |
| Persistence | `src/store/store.ts`, `src/store/schema.ts` | Canonical SQLite state, revisions, transactions, history, recovery. |
| Event publication | `src/runtime/events.ts` | Project-scoped in-process event fanout and bounded SSE subscriber queues. |
| Artifacts | `src/runtime/artifacts.ts` | Gzipped artifact bytes + SQLite metadata, filesystem/content-addressed layouts. |
| Executor adapter | `src/adapters/executor.ts` | gRPC bridge for files, terminal, Git, search and native file-manager operations. |
| MCP adapter | `src/adapters/mcp.ts` | Discover and invoke configured MCP tools. |
| LSP adapter | `src/adapters/lsp.ts`, `src/execution/lsp-process.ts` | Core-owned language-server subprocesses. |
| Revert adapter | `src/adapters/revert.ts` | Ask Executor to inspect/revert file-history associated with persisted Calls. |
| Observability | `src/runtime/observability.ts`, `src/runtime/diagnostics.ts` | Runtime logs, traces, counters and bounded diagnostics. |

## 5. Project-local runtime composition

`ProjectRuntimes` is the boundary between process-wide infrastructure and project-specific execution state.

Process-wide services include the `Store`, configuration runtime, scheduler, artifact storage, model gateway, auto reviewer, event bus, and shared adapter definitions. For each active Project, `ProjectRuntimes` builds:

- a Project-local `CapabilityRegistry`;
- a Project-local `ContextEngine`;
- a Project-local `CallRuntime`;
- a Project-local `AgentRuntime`;
- Kernel capabilities bound to that Agent runtime;
- Workspace Skills discovered from the Project's configured workspace paths.

The default Project runtime is pinned. Other project runtimes are created lazily and may be evicted after an idle period when no active runtime objects require them. Refreshing a Project rebuilds its local runtime so capability/skill material can be rediscovered.

This design means project-local Skills and assignments can differ without changing the process-global runtime contract digest. The capability registry explicitly excludes Skill manifests from its global contract-manifest set.

## 6. Canonical state and persistence

### 6.1 SQLite is canonical

The `Store` is the canonical state adapter. The active schema in `src/store/schema.ts` contains tables for:

- `instance`;
- `projects`, `workspaces`, `workspace_paths`;
- `tasks`, `sessions`, `agents`;
- `messages`, `pending_messages`;
- `runs`, `steps`, `model_attempts`;
- `attempt_capabilities`, `attempt_tool_ordinals`;
- `call_partitions`, `calls`, `results`;
- `artifacts`, `result_artifacts`;
- `context_turn_groups`, `context_items`, `context_overrides`, `projection_decisions`;
- `capability_assignments`, `capability_loads`;
- `agent_plans`, `ingress_requests`, `side_effect_ledgers`.

Each Store mutation is transaction-oriented. Committed business changes advance the single process `state_revision`; notification publication happens after the transaction. Runtime events therefore describe/invalidate committed state rather than replacing SQLite as the fact store.

### 6.2 Domain ownership model

At the current schema/API level:

- a Project owns Workspaces and Tasks;
- a Workspace owns one or more ordered filesystem paths;
- a Task owns Sessions;
- a Session owns Agents;
- an Agent owns pending messages, committed context and Runs;
- a Run contains ordered Steps;
- model requests are persisted as ModelAttempts associated with execution/compaction work;
- a Step can create ordered execution Partitions and Calls;
- a Call terminates with at most one normalized Result record;
- Results can reference Artifacts stored outside SQLite while their metadata remains in SQLite.

Root Agents and subagents share the same persisted Agent shape; parentage is represented by agent relationships rather than a separate subagent entity type.

### 6.3 Optional event log and artifact bytes

`persistence.eventLog` is optional. When enabled, Store commits can append full post-commit state to the event log, and `storage:rebuild` can construct a separate SQLite projection from it. The running Store still treats SQLite as canonical.

Artifact bytes are gzip-compressed on disk. Their persisted SHA-256 and byte length describe the original uncompressed content. The configured artifact mode can use Project-scoped filesystem names or a content-addressed path; SQLite keeps ownership and safe metadata.

## 7. HTTP, access, and project scope

### 7.1 Access model

Core does not implement a conventional account/login session in the inspected code. Requests are associated with a local client identity and admitted through `PairStore`:

- browser clients present a browser fingerprint;
- native clients present MAC + hardware ID material;
- Core derives a deterministic client ID;
- an unknown client can be written to the pair file as unverified;
- only verified entries are authorized for protected API access;
- revoking a client in the pair file closes that client's active SSE subscriptions.

This is a device/client whitelist boundary. Its security depends on the deployment network and transport configuration; it should not be described as strong remote user authentication.

### 7.2 API shape

Fastify is configured as the HTTP server. `/api/v1/*` requests pass through readiness/access/project scoping before route handlers. Project scope is carried by the request contract (normally `X-Lens-Project-Id` for scoped clients) and selects the relevant Project runtime.

Successful JSON replies are returned in a data envelope with a correlation ID; failures are normalized into the Core error envelope. The server also handles text/artifact/SSE responses where a JSON data envelope is not appropriate.

The current route surface spans:

- health/readiness and runtime snapshot/events;
- config and capability catalog;
- Projects and Workspaces;
- Tasks, Sessions and Agents;
- messages and pending messages;
- Runs, Steps, ModelAttempts and Partitions;
- context items, overrides, visibility, reorder, preview, compaction and fork;
- direct/model Calls and user decisions;
- Results and Artifacts;
- diagnostics, logs, metrics and maintenance.

`POST /health/shutdown` is a process-control route outside `/api/v1`. It is restricted to loopback callers and acknowledges the stop before the outer process performs graceful shutdown.

## 8. Agent execution lifecycle

`AgentRuntime` is the central execution coordinator. Its normal run loop can be summarized as:

```mermaid
flowchart TD
    PM["Pending user messages"] --> CLAIM["Claim READY Run"]
    CLAIM --> STEP["Create/continue Step"]
    STEP --> PREP["ContextEngine.prepare"]
    PREP -->|too large| AC["Automatic compaction"]
    AC --> PREP
    PREP --> ATT["Persist ModelAttempt"]
    ATT --> MODEL["Stream model response"]
    MODEL --> TEXT["Append assistant text"]
    MODEL --> TOOL["Structured tool calls"]
    TOOL --> MAT["Validate + persist Calls"]
    MAT --> POL["Policy / review"]
    POL --> PART["Execute ordered Partitions"]
    PART --> CALL["CallRuntime + Scheduler"]
    CALL --> RES["Persist Result / Artifacts"]
    RES --> YIELD["Yield tool Results to Context"]
    YIELD --> STEP
    TEXT -->|no tool work| DONE["Finish Step / Run"]
```

Important implementation properties:

- only one wake loop is maintained for a given Project/Agent combination;
- a Run is claimed from persisted state before work proceeds;
- a Step has a bounded model/tool execution loop;
- pending messages are consumed only after the prepared context fits the target model input budget;
- every provider request is represented by a persisted ModelAttempt before streaming begins;
- complete structured tool calls, not ordinary assistant prose, are materialized as Calls;
- tool-choice ordering is persisted and later used to keep Results in model order;
- a failed compaction path can restore messages that had been consumed for the failed attempt;
- interrupted work is not treated as successful merely because a process restarted.

## 9. Context construction and compaction

`ContextEngine.prepare()` reads persisted context state from the Store and derives the model request context. The source includes committed Context items, overrides, and the Agent's capability state.

The current preparation pipeline is:

1. Start from visible committed Context items.
2. Respect the most recent compaction boundary when selecting older material.
3. Reconstruct structured assistant tool calls and tool results where the persisted fields are complete.
4. Apply source-targeted Context overrides.
5. Apply an Agent-level system override, if present.
6. Inject prompt text from loaded Skill capabilities.
7. Prepend the selected model harness profile system prompt.
8. Estimate the request against the model context window minus output reserve and safety margin.
9. If still over budget, apply deterministic local projection stages in order:
   - tool-result budget truncation;
   - `snip`;
   - local `microcompact` summary;
   - context collapse.
10. Return prepared messages, token estimate, source revision, digest, and projection decisions.

These projection stages derive request input; they do not by themselves rewrite the persisted Context. Model-backed compaction is a separate `AgentRuntime` operation. It uses the configured `compactor` role/model, persists the compaction attempt, stores the resulting summary in Context, and preserves a bounded recent segment.

CodeGraph confirms that `ContextEngine::prepare` is a high-impact path: depth-3 impact traversal reached 170 nodes and 555 edges, including `AgentRuntime.#sample`, compaction/subagent paths, Store operations and HTTP entry paths. Changes here require broad review even when the local code diff is small.

## 10. Model gateway and ModelAttempts

`AiModelGateway` is the model-provider boundary. Models are addressed as `provider/model` and resolved from the active configuration.

The inspected implementation supports adapters for:

- OpenAI via `@ai-sdk/openai`;
- Anthropic via `@ai-sdk/anthropic`;
- OpenAI-compatible endpoints via `@ai-sdk/openai-compatible`.

The gateway uses AI SDK `streamText()` and deliberately sets provider-level `maxRetries: 0`. Retry and fallback policy is handled by `AgentRuntime`, which builds candidate attempts from the selected role's primary model, retry limit and fallback list.

A ModelAttempt stores the request preparation snapshot needed to explain that model call, including context/capability data and diagnostics. The model stream is converted into typed runtime events for text, reasoning/thinking, tool input/call/result, usage, and completion.

The implementation also supports provider-hosted programmatic tool calling when both the selected model/profile and provider adapter support it. Nested provider-executed calls still pass through Lens capability/policy bookkeeping where the integration supplies the execution bridge.

## 11. Capabilities, assignment, loading, and policy

`CapabilityRegistry` is the execution contract for tools/skills known to one Project runtime. Each registered capability carries:

- a definition and JSON input schema;
- an adapter;
- a manifest/definition digest;
- an effect scope;
- a resource-claim function;
- optional output validation and Skill prompt material.

The registry exposes a safe catalog/search view rather than publishing adapter internals directly.

Agent capability state is persisted separately from the registry. The current implementation distinguishes assigned capabilities, loaded capabilities, and the capability manifest captured for a concrete model attempt. Loading/unloading therefore changes which surfaces are available to future eligible requests without rewriting historical attempts.

Policy admission maps a capability's effect to the selected policy:

- `read_only`;
- `workspace_write`;
- `external`;
- `full`.

A policy may immediately queue the Call, reject it, wait for explicit user approval, or wait for model-backed auto review. Auto review does not bypass Call persistence: it resolves a waiting policy decision, after which normal execution admission applies.

Auto-review update (2026-09-21 working-tree implementation): `AutoReviewer` evaluates the exact arguments, effect and workspace paths against original user messages from the Agent and its ancestors. New ingress messages retain their source in message metadata. Delegated/copied messages and host-generated reminders cannot grant user permission; legacy messages with unknown provenance remain available as possible restrictions. Recent Context excerpts and the Capability description/schema are explicitly untrusted evidence. The reviewer has no tools. `autoReview.goalMaxBytes` bounds both the complete goal and the complete authorization history separately; an overflow or insufficient model context requires manual approval instead of silently cutting restrictions or arguments.

The persisted `Call.auto_review` / `CallSummary.auto_review` assessment contains either `status: reviewed` with `risk_level`, `user_authorization`, `outcome` and `rationale`, or `status: failed` with `error_code` and `rationale`. A local ceiling denies critical risk and high risk without medium/high authorization even if the model says allow. Denials and technical failures retain the existing `WAITING / user_input` fallback and show their reason in the approval question; `auto_review_passed` is respectively false or null. An allow queues the Call. Existing databases gain the nullable assessment column on open.

Direct and PTC nested Calls share the same review application path. It discards results for cancelled or changed Calls and requires manual approval if authorization, workspace paths, capability assignment or configuration changes during review. The configured timeout covers all retry/fallback attempts; cancellation propagates instead of being recorded as a policy denial. These controls are covered by `scripts/test-review.mjs` and the PTC/context regression suites. Tests use simulated reviewer output and do not establish real-model security-classification accuracy.

## 12. Call persistence, concurrency, and Results

A Call is persisted before adapter execution. `CallRuntime` only dispatches Calls in `QUEUED` state.

For execution it:

1. resolves the capability definition;
2. obtains the Project workspace paths, placing the Call's own Workspace first;
3. validates the original arguments and computes resource claims;
4. acquires a `Scheduler` lease;
5. transitions the Call to running inside the admission callback;
6. invokes the capability adapter with an abort signal;
7. normalizes output and persists Artifacts;
8. commits one terminal Result for the Call.

If MCP elicitation or `ask_user` requires user input, the Call is moved to a waiting state and `attention.required` is emitted rather than treating the request as a failure.

The `Scheduler` enforces three numeric limits (`instanceMax`, `perStepMax`, `perAdapterMax`) **and** resource conflicts. Resource claims conflict when overlapping filesystem resources include a write, or when non-path resources with the same identity conflict. Directory/file containment is considered for absolute filesystem resources. When a capability cannot safely determine claims, the registry falls back to a global write claim, preferring serialization over unsafe parallelism.

Model-generated Calls are grouped into ordered Partitions. Non-conflicting Calls can execute concurrently inside a partition, while partitions themselves preserve model-generation order for execution/yield semantics.

## 13. External adapter boundaries

### 13.1 Remote Executor

`src/adapters/executor.ts` bridges Core to `lens-remote-executor` through the local copy of `proto/executor.proto`.

Current Executor-backed capabilities include file reads/writes/edits, glob/grep, terminal commands, Git, internet search, and native file-manager operations. File reads/searches are loaded eagerly for new Agents; more consequential operations can remain deferred/configured.

The gRPC message limit is 16 MiB on the Core side, while individual `write_file`/`edit_file` content is proactively limited to 8 MiB.

File-change history for `write_file`/`edit_file` is owned by Executor. Core persists the Call identity and uses Executor RPCs to inspect or revert that history; Core does not persist the historical file bytes in its SQLite state.

**Maintenance risk:** Core and `lens-remote-executor` keep independent copies of `proto/executor.proto`. The current repository has no cross-repository mechanism visible here that can prove they are synchronized. A protocol change must therefore be coordinated deliberately.

### 13.2 MCP

Configured MCP servers are discovered at startup and converted into capabilities. Failure to reach one server removes/degrades that server's tools without blocking the rest of Core startup. MCP calls can also surface elicitation as a waiting user-input Call.

### 13.3 LSP

LSP support is different from Executor. Core owns an `LspPool` and starts configured language-server child processes itself through `src/execution/lsp-process.ts`; these are not Executor terminal jobs.

## 14. Revisions, Runtime Snapshot, and SSE

Core exposes a committed Runtime Snapshot and a non-replayable event stream.

Important coordination values are:

- `instance_epoch`: identity of the current process/runtime epoch;
- `state_revision`: monotonic revision of committed canonical state;
- `metadata_revision`: revision of runtime metadata such as config/pair changes;
- `config_digest`;
- `pair_digest`;
- `runtime_contract_digest`.

`EventBus` maintains Project-scoped subscribers and bounded per-subscriber queues. If a queue exceeds configured event-count or byte limits, the stream emits a snapshot-required signal and closes after the notification is drained. Pair revocation can also close a subscriber.

The event stream contains notifications such as entity changes, attention requirements, stream deltas and runtime notices. These events are not the canonical history of business state. Consumers are expected to re-read committed resources (or a fresh Runtime Snapshot) when invalidation/resynchronization is required.

This distinction is central to the Core/Facet contract: SQLite state is authoritative; SSE is a live synchronization mechanism.

## 15. Configuration model

`ConfigRuntime` loads and validates JSONC against the current schema and publishes both the file configuration and the effective configuration.

The implementation separates hot-applied settings from restart-only settings. The following top-level settings are held at their current effective values until restart when changed:

- `listen`;
- `tls`;
- `database`;
- `executor`;
- `artifacts`;
- `pairPath`;
- `persistence`;
- `observability`;
- `mcpServers`;
- `lspServers`.

Other changed top-level settings can be applied live. The config snapshot records `applied_hot` and `pending_restart`, increments `metadataRevision`, and exposes separate file/effective digests so a client can distinguish “written to disk” from “active now”.

The sample configuration also makes the major runtime tunables explicit: provider/model roles, policy presets, concurrency, context budgets/projection, compaction, auto review, prompt cache, retention, snapshot bounds and SSE queue limits.

## 16. Recovery and failure semantics

Startup calls `Store.recover()` before accepting normal runtime work. Recovery inspects persisted non-terminal execution objects left by an interrupted process and moves them to consistent interrupted/terminal states, including Results/side-effect ledgers where needed. It then advances the global state revision if recovery changed committed state.

The execution architecture intentionally relies on this recovery path for unconfirmed work at process death or bounded shutdown. A process restart is not interpreted as permission to silently re-run external side effects.

This is also why the runtime separates:

- committed canonical state;
- in-process scheduler/controllers;
- ephemeral model/SSE streams.

Only the first category survives process restart as facts.

## 17. Observability and maintenance

`Observability` provides bounded runtime diagnostic material and can write JSONL log files according to configuration. The HTTP surface exposes diagnostic/log/metric routes. The composition root records notable startup/degradation/recovery/maintenance events.

Retention maintenance runs hourly and can also be invoked through the maintenance API. Cleanup coordinates SQLite metadata, artifact bytes, and Executor-owned call history rather than treating any one storage layer as independent garbage.

## 18. Current implementation invariants

The following are directly reflected by the current code and are useful review invariants:

1. **SQLite commit is the business-state boundary.** Events and logs do not replace it.
2. **A model request is persisted as a ModelAttempt before its streamed result drives later work.**
3. **A capability Call is persisted before adapter execution.**
4. **Scheduler admission combines numeric concurrency limits with resource-conflict safety.**
5. **Project runtime composition is local; process infrastructure is shared.**
6. **Context preparation is a derived request transformation; deterministic projection does not by itself rewrite persisted Context.**
7. **SSE is notification/synchronization, not a replayable canonical event store.**
8. **The remote Executor is a separate process/repository boundary, not a source-code module inside Core.**
9. **Core's own LSP subprocesses are a separate adapter path from Executor.**
10. **The app root is not the default Agent Workspace.**
11. **Restart-only config can be present in the file without being active in the running process.**
12. **Graceful shutdown has a time bound; startup recovery handles what could not be confirmed.**

## 19. Known boundaries and review risks

These are not necessarily defects, but they are important boundaries when changing the system:

- **Executor protocol duplication:** `proto/executor.proto` must remain synchronized with the separate Executor repository.
- **Access model:** pair verification is a local client whitelist, so exposure to untrusted networks requires transport/network controls appropriate to that model.
- **Optional integrations:** an MCP integration can be degraded while the core runtime remains otherwise healthy; code must not equate “Core ready” with “all optional MCP servers reachable”.
- **Context blast radius:** CodeGraph shows context preparation sits on a broad path into Agent/model execution and persisted state. Small changes require model/run/call review, not just local unit reasoning.
- **Ephemeral vs canonical state:** adding a new SSE event is not sufficient to add a new durable fact; the fact must have a Store representation if it must survive restart.
- **Static snapshot limitations:** this document did not execute a live Provider/Executor/MCP/LSP deployment, so environment-dependent behavior still requires runtime verification.

## 20. CodeGraph cross-check

The clean CodeGraph v1.6.0 index used for this snapshot reported:

| Metric | Value |
|---|---:|
| Indexed files | 54 |
| Nodes | 1,156 |
| Edges | 5,610 |
| TypeScript files | 49 |
| JavaScript files | 2 |
| YAML files | 3 |

Representative graph checks:

- `ContextEngine::prepare`, depth 3: **170 nodes / 555 edges** affected;
- `launchCore`: connects the process entry to configuration, Store/recovery, Executor, runtime composition and HTTP server;
- `Scheduler::acquire` is reached from `CallRuntime.#execute`;
- `AgentRuntime.#sample` directly depends on Context preparation and the model gateway and fans out into capability/tool-attempt logic.

The graph is a useful navigation/impact aid, but it is intentionally not used as the sole source for cross-process or persistence semantics.

## 21. Reading map

For current implementation work, start here:

| Question | Read first |
|---|---|
| How does Core start/stop? | `src/core/host.ts`, `src/entry/run.ts` |
| What is the public process/library entry? | `src/launch.ts`, `package.json` |
| How are clients admitted? | `src/core/access.ts`, `src/http/server.ts` |
| What are the HTTP routes/wire behaviors? | `src/http/server.ts` |
| How is a Project runtime assembled? | `src/runtime/projects.ts` |
| How does an Agent Run execute? | `src/runtime/agent.ts` |
| How is model input prepared? | `src/runtime/context.ts` |
| How are models/providers called? | `src/runtime/model.ts` |
| How are tools/capabilities defined and checked? | `src/runtime/capabilities.ts`, `src/runtime/policy.ts` |
| How are Calls scheduled/executed? | `src/runtime/calls.ts`, `src/runtime/scheduler.ts` |
| What is durable? | `src/store/schema.ts`, `src/store/store.ts` |
| How do events/SSE work? | `src/runtime/events.ts`, `src/http/server.ts` |
| What belongs to Executor? | `src/adapters/executor.ts`, `proto/executor.proto` |
| What config is hot vs restart-only? | `src/config/runtime.ts`, `src/config/schema.ts` |
| What vocabulary should new docs/code reviews use? | [`../../CONTEXT.md`](../../CONTEXT.md) |
