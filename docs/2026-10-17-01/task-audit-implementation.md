# Task audit implementation

Status: incremental implementation; not a complete enterprise audit or authorization system.

## Slice 1: RPC audit foundation

Core's Call runtime derives the Task ID from the owning Agent. Executor adapter calls carry optional
`x-lens-task-id`, `x-lens-project-id`, `x-lens-workspace-id`, `x-lens-agent-id`, and `x-lens-call-id`
gRPC metadata. These are correlation claims, not authorization inputs. Direct management and file-history
adapter calls do not yet carry the complete context. No Protobuf message or protocol version changes.

Executor writes non-control, non-Health RPC attempts to `EXECUTOR_AUDIT_DIR` (default `audit/` relative
to its working directory). Each process creates an exclusive JSONL segment with a segment ID, sequence,
previous hash and SHA-256 hash of the JSON record excluding `hash`. Each event is synced before continuing.
The chain is local integrity evidence, not protection against an administrator rewriting/deleting segments.
There is no cross-segment continuity or retention automation yet.

Events: `rpc_started`, `rpc_rejected` (client pairing rejection), `rpc_admitted` (access check passed;
the event explicitly records whether verification was bypassed by `EXECUTOR_AUTO_VERIFY`),
`rpc_completed` (handler returned), and `rpc_failed` (handler threw). An admitted RPC is **not** evidence
of enterprise resource authorization. A completed RPC is **not** proof the client received its response.
An operation without a terminal event has an unknown outcome and must not be counted as an unperformed operation.

The log records the client-declared pairing ID, bounded client-reported correlation IDs, requested path
(at most 4096 characters), full-access flag and numeric gRPC failure code. It deliberately omits bodies,
command arguments, search patterns, environment variables and free-form error messages. Requested paths
can still contain sensitive information: protect the directory with host access controls. Creation mode
0600 is not a Windows ACL guarantee. Device pairing is not authenticated employee identity.

Audit failure blocks subsequent business handlers. If the terminal append fails after a handler executed,
Executor returns UNAVAILABLE with an outcome-may-be-unknown message; it does not claim the action rolled back.
There is no automatic retry in the audit layer. Identity, Shutdown and Health are outside this audit scope.

## Slice 2: returned evidence, resource denials and model transport (implemented)

`ReadFileResponse.evidence` and `ViewImageResponse.evidence` carry an `EvidenceReceipt` in both
repositories' matching Protobuf copies; `core-executor-rpc` is now **9**. Deploy a matching Core/Executor
pair; the installed demo has not been upgraded. The receipt includes a UUID, SHA-256, byte count,
scope, offsets, source size and completeness. Text hashes cover returned UTF-8 content; images cover
decoded image bytes. Directory offsets are entry positions, **not byte offsets**. `complete` means
the returned range starts at zero and reaches EOF, not that a concurrent source file was immutable.
Source size is observed at read time and may change concurrently.

Executor persists the returned payload and receipt under `EXECUTOR_EVIDENCE_DIR` (default `evidence/`),
using exclusive files and fsync before releasing the response. Snapshots contain sensitive document
data and need host ACLs, encryption/retention policy and backups. Directory metadata fsync and
power-loss durability guarantees are not provided. These are payload versions, **not whole-document
versions**, and there is no OCR/extraction pipeline or snapshot-retrieval RPC yet.

`ResourceBoundaryError` emits `resource_denied` with `RESOURCE_OUTSIDE_WORKSPACE` and PERMISSION_DENIED;
business-policy rejection uses `BUSINESS_MODE_RESTRICTION`. Other errors remain failures, not inferred
authorization denials. Core retains the text receipt in structured output and the image receipt beside
its image metadata. Search hits are still not per-file read evidence.

### Server-owned read-only business mode

Set `EXECUTOR_BUSINESS_MODE=true` explicitly (default remains off). In this mode:

- Only Health, ReadFile, ViewImage, Glob, Grep, BrowseProject, ListAllowedParent and
  ValidateWorkspacePaths pass the business RPC allowlist. Workspace creation, `full_access`, commands,
  edits, revert, history deletion and OS UI helpers are rejected.
- `EXECUTOR_AUTO_VERIFY=true` prevents startup. New local clients are **not** automatically approved;
  an administrator must preapprove the existing pairing record.
- Audit, evidence, file-history and pairing directories must not overlap the shared-file parent;
  startup checks real paths. Use a dedicated shared root and separate state root, and protect both
  with OS ACLs. Administrators must prevent users changing directory/junction topology afterward.
- Identity and loopback-only Shutdown remain management exceptions. Pairing still relies on declared
  device attributes: this is **not employee authentication, per-user ACLs or an OS sandbox**.

### Core model-send manifests

The host writes hash-linked, fsynced records in `<core-root>/audit/<segment>.jsonl`. Each actual Provider
fetch records a request ID, transport ID, destination origin, hashed URL path, SHA-256 and byte length
of the serialized HTTP request body. Headers, query strings, bodies and API keys are not persisted.
HTTP redirects are rejected rather than silently forwarding to an unrecorded destination.

Agent and Compactor requests carry Task/Agent/Attempt context; auto-review carries Project/Call context.
Each retry/fallback creates a separate model request. Input manifests identify local Context items,
roles, tool-call IDs, image Artifact references and text hashes. The HTTP body digest includes actual
materialized images and SDK transformations, unlike a logical-message-only digest. It cannot reconstruct
the full payload by itself. Core records response headers separately from validated stream completion;
failed/abandoned streams remain outcome unknown, not proof of nondelivery. These are `core_reported`,
not gateway-confirmed events. Standalone SDK users constructing `AiModelGateway` without an audit sink
do not get host audit guarantees.

Audit storage failure is sticky per process and blocks subsequent sends; no automatic recovery or
readiness UI is implemented. The metadata logs do not contain document bodies, but IDs, origins, sizes
and hashes can still be sensitive. Local administrators can rewrite logs; no external integrity anchor.

### Validation for slice 2

- Core typecheck/lint/build and 302 existing tests passed.
- Executor typecheck/lint/build and 9 existing tests passed.
- Isolated RPC smoke verifies returned text snapshot/hash, pairing rejection, typed path rejection,
  command/full-access rejection, hash chain and sticky audit failure.
- Isolated HTTP smoke verifies exact-body hashes and fail-before-send on audit failure for OpenAI,
  Anthropic and OpenAI-compatible adapters. No real credentials or headquarters API were used.

## Slice 3: task-scoped model audit query (implemented)

`GET /api/v1/tasks/:task_id/audit?limit=...&cursor=...` requires the existing strongly trusted
client credential, checks task ownership under the requested Project, and sets `Cache-Control: no-store`.
This is not a new employee-level permission system. The normal success envelope contains `items`,
`next_cursor`, `coverage`, `integrity` and `ordering`. Auto-review now receives Task/Agent/Call correlation
from AgentRuntime; older review records lacking Task IDs are not retroactively attributed.

The reader scans only Core model-audit JSONL segments, verifies their per-segment sequence/hash chain
including records outside the requested task, and filters by both Project and Task. Invalid committed
records fail closed. A final unterminated record is excluded and flagged as `incomplete_tail`; it may be
an in-progress append or crash evidence. Missing/unreadable storage is an error, not an empty history.
Cursors are scoped to Project/Task and become stale if their anchor record disappears. Hashes detect
local modification, not malicious rewriting or deletion of complete segments.

Ordering is segment filename then sequence, **not global chronological order**. Pagination is not a
cross-process snapshot: concurrent appends to an earlier segment can require refreshing from page one.
Scan limits are 1000 segments / 32 MiB per request; exceeding them returns `AUDIT_QUERY_LIMIT`, never
silently truncated coverage. An indexed store remains necessary at enterprise scale.

The response explicitly says Executor access is `not_queried`, exports are `not_recorded`, employee
identity is `not_authenticated` and completeness is `partial`. No new Executor RPC or Facet screen is
included in this slice. Existing protocol 9 is unchanged.

## Remaining slices (not implemented)

1. Per-file search coverage, canonical resource IDs and authenticated employee identity/per-user policy.
2. Whole-document versions and parser/OCR evidence bound to the actual source bytes.
3. Evidence-ID-to-model-input linkage, full-input reconstruction policy and gateway confirmation.
4. Export provenance and Facet timeline; indexed audit storage and cross-source snapshot pagination.
5. Retention, missing-event reporting, external integrity anchors and model-gateway receipts.

Do not advertise a complete task audit until all relevant data paths are covered. Outside business mode,
arbitrary commands can read files without per-file visibility and full-access semantics remain unchanged.
The installed npm demo is not updated by these source changes.

## Slice 4: remote Executor task audit query (implemented)

The synchronized Protobuf contract adds `QueryTaskAudit`; both components now declare
`core-executor-rpc: 10`. Deploy a matching pair. Core exposes this through the same protected task route:

`GET /api/v1/tasks/:task_id/audit?source=executor&limit=100&cursor=...`

`source=core` remains the default. Sources have independent cursors and are intentionally not merged
into a globally ordered timeline. Core validates task/project ownership before contacting Executor.
Unavailable storage/transport, unsupported RPC, permission refusal, stale/invalid cursor, integrity
failure and scan limits produce explicit errors, never a successful empty-history substitute.

Executor authorizes the RPC through its existing pairing check, rejects the auto-verification bypass,
and filters by the requesting declared client's ID **and** the requested Project/Task. The request
cannot select another client's identity; cursors are also scoped to all three values. Business mode
allows this metadata-only RPC. The query itself is audited; Core does not attach task metadata to its
query request, so normal query events do not recursively inflate task history.

Filtering is not strong identity assurance: client IDs still derive from caller-declared device
attributes and can be impersonated by someone knowing those attributes. Do not expose this service
to untrusted users as if it provided cryptographically authenticated tenant isolation. A secure
credential/mTLS employee identity contract remains required. Task/project IDs are likewise correlation
claims; Executor has no independent employee-to-task ownership database. Old clients sharing a Core
identity share that identity's audit scope. Rotating the Core identity excludes the old identity's
records from this endpoint rather than silently broadening access.

The remote reader validates all scanned local segment hash chains before returning a page, rejects
symlink/non-file segment entries, flags partial tails, and caps scans at 1000 segments / 32 MiB and
returned event JSON at 1 MiB. It returns only audit metadata, not evidence snapshot bytes. Ordering
and concurrent-write pagination limitations match the local reader. Complete segment deletion remains
undetectable without external anchors. Pairing-denied attempts lacking the requesting identity are
not included; requested-client filtering is **not a complete server security incident feed**.

Validation includes isolated business-mode RPC pagination, matching evidence IDs, invalid-scope cursor,
unauthenticated refusal, foreign-client exclusion and tamper rejection. Core HTTP tests cover remote
source forwarding and differentiated failure responses.
