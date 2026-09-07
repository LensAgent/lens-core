# Lens Core Pre-Rewrite System Diagrams

This package is a source-grounded reconstruction aid for the pre-rewrite `lens-core` implementation at revision `7081d016f6573be98d9c4a3ed3af9d4fe5c7a95c`. It records that captured revision and is no longer a map of the source after the 2026-09-01 full rewrite. Use [the current rewrite implementation record](../2026-09-01-01/current-rewrite-implementation.md) for present code paths.

Open the HTML files directly in a browser. Each HTML is a self-contained Archify viewer with theme selection, zoom, search, focused views, and export. The adjacent JSON is its editable Archify specification. Do not edit a delivered JSON and retain the JSON/HTML/visual-check artifacts as one set.

| Diagram | Scope | Source anchors |
| --- | --- | --- |
| `lens-core-v2-architecture.html` | Composition root, HTTP boundary, state, execution and SSE components | `host.ts`, `server.ts`, `store.ts`, `events.ts`, `execution.ts` |
| `lens-core-v2-http-sse-sequence.html` | Request authorization, resource writes, revision, SSE and snapshot reread sequence | `server.ts:25-168`, `access.ts`, `store.ts:276-284`, `events.ts` |
| `lens-core-v2-call-execution-sequence.html` | `POST /calls`, queued persistence, runner, five capabilities and terminal writes | `server.ts:121-140`, `execution.ts`, `store.ts:229-262` |
| `lens-core-v2-call-state-graph.html` | Stored Call state values and actual transition entry points | `domain.ts:3`, `database.ts`, `execution.ts:18-35`, `server.ts:135-140` |
| `lens-core-v2-persistence-event-graph.html` | SQLite tables, ownership, revision and post-commit event flow | `database.ts`, `store.ts`, `domain.ts`, `events.ts` |

Each final specification passed Archify showcase validation (9 of 9 checks; 0 errors; 0 warnings), was delivered to the adjacent HTML, and passed bounded visual checks at 1440x900, 1600x1000, 1920x1080, and 2048x1320 in light and dark themes. The `*.visual-check.json` receipts remain machine evidence; the captured light-theme desktop screenshots were also manually reviewed.

## Current source map

| Module | Responsibility |
| --- | --- |
| `apps/lens/src/entry/node.ts`, `entry/bun.ts`, `entry/run.ts` | Node/Bun entry selection, startup message and SIGINT/SIGTERM shutdown hook. |
| `apps/lens/src/launch.ts` | Public `launch()` wrapper. |
| `apps/lens/src/core/host.ts` | Resolves install root, loads config/pair data, opens SQLite, creates default Project on an empty database, assembles HTTP server and closes resources. |
| `apps/lens/src/core/config.ts` | Reads `lens.jsonc`; validates host, port, database path and optional pair path. |
| `apps/lens/src/core/access.ts` | Reads pair JSON once and authorizes `x-lens-client-id` for `/api/` ingress. |
| `apps/lens/src/core/server.ts` | Fastify configuration, error envelope, HTTP routes, Call dispatch and SSE transport. |
| `apps/lens/src/core/store.ts` | Resource queries/mutations, SQLite transaction wrapper, ownership/revision checks, snapshots and post-commit event publication. |
| `apps/lens/src/core/database.ts` | `better-sqlite3` opening, WAL pragmas and inline initial schema. |
| `apps/lens/src/core/events.ts` | Process-local, Project-filtered subscriber queues. |
| `apps/lens/src/core/execution.ts` | In-process `CallRunner`, five built-in capabilities and filesystem containment. |
| `apps/lens/src/core/domain.ts`, `codec.ts` | Domain contracts, structured errors, ID/time/JSON helpers and HTTP input validation helpers. |

## HTTP surface

All `/api/` endpoints require an allowlisted `X-Lens-Client-Id`; `/health/live` and `/health/ready` do not. Errors use `{ error: { code, message, details }, requestId }` for `LensError` values. Every normal resource response wraps its value in `{ data }`.

| Resource | Routes |
| --- | --- |
| Health and process metadata | `GET /health/live`; `GET /health/ready`; `GET /api/v2/config`; `GET /api/v2/capabilities` |
| Project | `GET, POST /api/v2/projects`; `GET, PATCH /api/v2/projects/:projectId`; `POST /api/v2/projects/:projectId/archive`; `POST /api/v2/projects/:projectId/restore`; `GET /api/v2/projects/:projectId/snapshot` |
| Workspace | `GET, POST /api/v2/projects/:projectId/workspaces`; `PATCH /api/v2/projects/:projectId/workspaces/:workspaceId` |
| Task | `GET, POST /api/v2/projects/:projectId/tasks`; `GET, PATCH /api/v2/projects/:projectId/tasks/:taskId`; `POST /api/v2/projects/:projectId/tasks/:taskId/archive`; `POST /api/v2/projects/:projectId/tasks/:taskId/restore` |
| Agent and message | `GET, POST /api/v2/projects/:projectId/tasks/:taskId/agents`; `GET /api/v2/projects/:projectId/agents/:agentId`; `GET, POST /api/v2/projects/:projectId/agents/:agentId/messages` |
| Call | `GET, POST /api/v2/projects/:projectId/calls`; `GET /api/v2/projects/:projectId/calls/:callId`; `POST /api/v2/projects/:projectId/calls/:callId/cancel` |
| Event stream | `GET /api/v2/projects/:projectId/events` with `text/event-stream` (`ready`, `changed`, `notice`) |

## Persistent model and invariants

SQLite creates the `instance`, `projects`, `workspaces`, `tasks`, `agents`, `messages`, and `calls` tables directly at open time. There are no migration files in this revision.

```text
Project 1 -- N Workspace
Project 1 -- N Task
Project 1 -- N Call
Task 1 -- N Agent
Workspace 1 -- N Agent
Workspace 1 -- N Call
Agent 0..1 parent -- N Agent
Agent 1 -- N Message
Agent 0..1 -- N Call
```

`Store.#write` is the mutation boundary: it executes the supplied work inside one SQLite transaction, increments `instance.revision` once, commits, then publishes a Project-scoped `ChangeSet` through `EventBus`. SQLite rows are durable state. `EventBus` and SSE notifications are process-local, non-replayable signals; readers use the included revision to decide when to request a fresh snapshot.

`Project` and `Task` mutations require `expectedRevision`. Workspace, Task, Agent, Message and Call reads enforce their parent Project relation. Creating a Project atomically creates one default Workspace. The database enforces a single default Workspace per Project through a partial unique index.

## Call execution facts

The only declared capabilities are `echo`, `read_file`, `write_file`, `list_files`, and `run_command`. The server persists a `queued` Call, starts `CallRunner` without awaiting it, and returns HTTP `202`. The runner prevents duplicate execution only within its own process, transitions `queued -> running`, resolves the configured Workspace, executes the capability outside a Store transaction, and attempts `running -> completed` or `running -> failed`.

`read_file`, `write_file`, and `list_files` resolve the requested path under the first Workspace root and reject an escaping path. `run_command` calls `spawn(command, args, { cwd, shell: false, windowsHide: true })`; it records the child exit code, stdout and stderr as normal output even for a nonzero exit. The current code has no retry, timeout, output limit, worker process supervision, provider/model runtime or automatic agent loop.

## Reconstruction boundary

The diagrams deliberately omit concepts that do not exist in this revision: migrations, packages/contracts, Provider adapters, model attempts, Policy, capabilities loaded from configuration, durable event logs, task scheduling, external workers, retries and recovery. Historical documentation may describe those concepts, but it is not evidence that this small current implementation supplies them.

Source inspection was static. The package does not claim a live HTTP, filesystem or child-process integration run.
