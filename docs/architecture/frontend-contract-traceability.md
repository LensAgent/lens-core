# Frontend Contract Traceability

Status: current normative index

Date: 2026-08-30

Baseline: `u/tuna@0270724a1541579db7dd774fa167f31a1b7d68c7`

## Current Requirements

| ID | Requirement | Implementation | Verification |
|---|---|---|---|
| FE-SES-01 | `SES-02` requires one valid `Idempotency-Key`. The same client, key, Task and body replay the original response. A changed target or body returns `SESSION_REQUEST_KEY_CONFLICT`. | `apps/server/src/http/server.ts`, `apps/server/src/modules/store/store.ts`, migration `002-frontend-api.sql` | `apps/server/test/session-create.test.ts`, `apps/server/test/session-idempotency.test.ts` |
| FE-SES-02 | Session, Root Agent, AgentSession, Assignment, optional initial Message/PendingMessage, READY Run and replay row commit in one Store transaction. Replay never kicks the Agent twice. | `apps/server/src/modules/store/store.ts`, `apps/server/src/http/server.ts` | Session create and idempotency tests |
| FE-MAINT-01 | `POST /api/v1/runtime/maintenance/run` accepts only `{confirm:true}`, shares the background-cycle mutex and returns counts without filesystem paths. A concurrent cycle returns `skipped_running:true`. | `apps/server/src/http/server.ts`, `apps/server/src/modules/maintenance/controller.ts` | `apps/server/test/maintenance-controller.test.ts`, HTTP contract tests |
| FE-CFG-01 | MCP server IDs, LSP server IDs and MCP header names are validated as actual record keys, not only as values inside each record. | Config Schema and semantic validation modules | `apps/server/test/config-record-keys.test.ts` |
| FE-CONTRACT-01 | The frontend-visible catalog contains 118 explicit Route keys and 109 stable error codes. Derived Fastify HEAD routes are not frontend capabilities. | `apps/server/src/http/server.ts`, `packages/contracts/src/errors.ts` | `pnpm typecheck`, HTTP contract tests, lens-facet `pnpm contracts:check` |

## Client Obligations

1. A client keeps the SES-02 key and exact request body until it receives a successful response. An uncertain retry must reuse both values.
2. A client does not automatically retry MAINT-01. Each invocation requires a new explicit user confirmation.
3. A client treats maintenance counts and `skipped_running` as the complete safe result. It must not infer or request local Artifact paths.
4. A client uses Config digest CAS and must not send CFG-03 when the semantic document is unchanged.
5. A client treats Route and error-code drift as a build-time contract failure, not as a runtime compatibility guess.

## Candidate Ideas

Pair lifecycle APIs, general background Operations, Recovery/process controls, Plugin and Adapter lifecycle, Policy runtime controls, Provider routing, collaboration, export/deletion, API version negotiation, platform integration and large-Session scaling are not current Core contracts. They remain candidate requirements in the lens-facet `FUT-01` through `FUT-16` registry.

A candidate can become a current requirement only after its owner defines Route or platform Schema, errors, access scope, migration and rollback behavior, observability, Core tests and frontend acceptance evidence. Existing internal methods do not imply a public HTTP contract.
