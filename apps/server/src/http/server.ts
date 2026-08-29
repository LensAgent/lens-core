import type { ServerOptions } from 'node:https'
import { createReadStream } from 'node:fs'
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest
} from 'fastify'
import type AjvCompiler from '@fastify/ajv-compiler'
import { Type } from '@sinclair/typebox'
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import { OpenApiRouteRegistry } from './openapi.js'
import {
  isLensError,
  isModelReference,
  lensError,
  CORE_ACCESS_CONTRACT,
  type ErrorCode,
  type Page,
  type TrustedIngress
} from '../../../../packages/contracts/src/index.js'
import { decodeCursor, digestJson, encodeCursor, now } from '../shared/codec.js'
import { identifyClient } from '../modules/access/client-identity.js'
import type { PairStore } from '../modules/access/pair-store.js'
import type { AgentRuntime } from '../modules/agent/runtime.js'
import type { CapabilityRegistry } from '../modules/capability/registry.js'
import type { ConfigRuntime } from '../modules/config/runtime.js'
import {
  modelReferenceForProviderModel,
  type HarnessConfig
} from '../modules/config/schema.js'
import type { DirectCallRuntime } from '../modules/execution/direct-call-runtime.js'
import type { EventBus } from '../modules/events/event-bus.js'
import type { AgentOpsRecorder } from '../modules/observability/agent-ops.js'
import type { HttpTraceRecorder, HttpTraceStart } from '../modules/observability/http-trace.js'
import type { MetricsRegistry } from '../modules/observability/metrics.js'
import { tryWriteLog, type StructuredLogRecorder } from '../modules/observability/structured-log.js'
import { resolveConfiguredModelHarnessProfile } from '../modules/model/model-profile.js'
import {
  assertModelCredentialAvailable,
  modelCredentialStatus
} from '../modules/model/model-gateway.js'
import type { ProjectRegistry } from '../modules/project/registry.js'
import type { ProjectRuntimeManager } from '../modules/project/runtime-manager.js'
import { currentProjectComponents, projectComponentsContext } from '../modules/project/context.js'
import type { BuiltComponents } from '../modules/project/types.js'
import type { ExecutorClient } from '../modules/executor/client.js'
import type {
  CallPageFilter,
  FrontendIngress,
  LensStore,
  RunPageFilter,
  StorePageWindow,
  StoreWindowedPage
} from '../modules/store/store.js'

declare module 'fastify' {
  interface FastifyRequest {
    trustedIngress?: TrustedIngress
    correlationId: string
    stableErrorCode: ErrorCode | null
  }
}

const Id = Type.String({ minLength: 1, maxLength: 128, maxUtf8Bytes: 128, pattern: '^[A-Za-z0-9._:-]+$' })
const Text = Type.String({ minLength: 1, maxLength: 1048576, maxUtf8Bytes: 1048576 })
const ModelRef = Type.String({ minLength: 3, maxLength: 512, maxUtf8Bytes: 512, format: 'lens-model-ref' })
const Identifier = Type.String({ minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9._:-]+$' })
const ShortText = Type.String({ minLength: 1, maxLength: 256, maxUtf8Bytes: 1024 })
const Rfc3339Utc = Type.String({ format: 'rfc3339-utc' })
const Revision = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
const Empty = Type.Object({}, { additionalProperties: false })
const EventHeaders = Type.Object({
  'last-event-id': Type.Optional(Type.String({ minLength: 1, maxLength: 512, pattern: '^[\\x21-\\x7E]+$' }))
}, { additionalProperties: true })
const PageQueryProperties = {
  limit: Type.Optional(Type.String({ pattern: '^[0-9]+$', maxLength: 3 })),
  cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, pattern: '^[A-Za-z0-9_-]+={0,2}$' }))
}
const PageQuery = Type.Object(PageQueryProperties, { additionalProperties: false })
const RuntimeRecordQuery = Type.Object({
  limit: Type.Optional(Type.String({ pattern: '^(?:[1-9]|[1-9][0-9]|1[0-9]{2}|200)$' })),
  after_sequence: Type.Optional(Type.String({ pattern: '^(0|[1-9][0-9]*)$', maxLength: 16 }))
}, { additionalProperties: false })
function IdParams<const Name extends string>(name: Name) {
  return Type.Object({ [name]: Id } as { [Key in Name]: typeof Id }, { additionalProperties: false })
}

function registerWireAjv(ajv: AjvCompiler.Ajv): AjvCompiler.Ajv {
  ajv.addKeyword({
    keyword: 'maxUtf8Bytes',
    type: 'string',
    schemaType: 'number',
    errors: false,
    validate: (maximum: number, value: string): boolean => Buffer.byteLength(value, 'utf8') <= maximum
  })
  ajv.addFormat('lens-model-ref', {
    type: 'string',
    validate: (value: string): boolean => isModelReference(value)
  })
  ajv.addFormat('sqlite-int64-decimal', {
    type: 'string',
    validate: (value: string): boolean => decimalInRange(value, 9223372036854775807n)
  })
  ajv.addFormat('uint64-decimal', {
    type: 'string',
    validate: (value: string): boolean => decimalInRange(value, 18446744073709551615n)
  })
  ajv.addFormat('rfc3339-utc', {
    type: 'string',
    validate: (value: string): boolean => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u.test(value)
      && Number.isFinite(Date.parse(value))
  })
  return ajv
}

function decimalInRange(value: string, maximum: bigint): boolean {
  if (!/^(0|[1-9][0-9]*)$/u.test(value)) return false
  try {
    return BigInt(value) <= maximum
  } catch {
    return false
  }
}

const TaskBody = Type.Object({
  title: Type.String({ minLength: 1, maxLength: 256, maxUtf8Bytes: 1024 })
}, { additionalProperties: false })
const TaskPatchBody = Type.Object({
  title: Type.String({ minLength: 1, maxLength: 256, maxUtf8Bytes: 1024 }),
  expected_revision: Revision
}, { additionalProperties: false })
const WorkspacePath = Type.String({ minLength: 1, maxLength: 32768, maxUtf8Bytes: 131072 })
const WorkspacePaths = Type.Array(WorkspacePath, { minItems: 1, maxItems: 128, uniqueItems: true })
const ProjectCreateBody = Type.Object({
  name: ShortText,
  workspace_paths: WorkspacePaths,
  create_if_missing: Type.Optional(Type.Boolean())
}, { additionalProperties: false })
const ProjectRenameBody = Type.Object({
  name: ShortText,
  expected_revision: Revision
}, { additionalProperties: false })
const WorkspaceCreateBody = Type.Object({
  name: ShortText,
  paths: WorkspacePaths,
  is_default: Type.Optional(Type.Boolean()),
  create_if_missing: Type.Optional(Type.Boolean())
}, { additionalProperties: false })
const WorkspacePatchBody = Type.Object({
  name: ShortText,
  paths: WorkspacePaths,
  expected_revision: Revision,
  create_if_missing: Type.Optional(Type.Boolean())
}, { additionalProperties: false })
const WorkspaceRevisionQuery = Type.Object({
  expected_revision: Type.String({ pattern: '^(0|[1-9][0-9]*)$', maxLength: 16 })
}, { additionalProperties: false })
const ArchiveQuery = Type.Union([Type.Literal('active'), Type.Literal('archived'), Type.Literal('all')])
const ProjectListQuery = Type.Object({
  ...PageQueryProperties,
  archive: Type.Optional(ArchiveQuery)
}, { additionalProperties: false })
const ProjectPageQuery = Type.Object({
  ...PageQueryProperties,
  archive: Type.Optional(ArchiveQuery)
}, { additionalProperties: false })
const SessionPatchBody = Type.Object({ title: ShortText, expected_revision: Revision }, { additionalProperties: false })
const SessionBody = Type.Object({
  title: ShortText,
  model_reference: Type.Optional(ModelRef),
  model_reasoning_effort: Type.Optional(Identifier),
  policy_preset: Type.Optional(ShortText),
  workspace_id: Type.Optional(Id),
  initial_prompt: Type.Optional(Text),
  initial_message: Type.Optional(Text)
}, { additionalProperties: false })
const SessionAgentBody = Type.Object({
  parent_agent_id: Id,
  name: ShortText,
  model_reference: Type.Optional(ModelRef),
  model_reasoning_effort: Type.Optional(Identifier),
  policy_preset: Type.Optional(ShortText),
  initial_prompt: Type.Optional(Text)
}, { additionalProperties: false })
const AgentBody = Type.Object({
  name: ShortText,
  model_reference: Type.Optional(ModelRef),
  model_reasoning_effort: Type.Optional(Identifier),
  policy_preset: Type.Optional(ShortText),
  workspace_id: Type.Optional(Id),
  initial_prompt: Type.Optional(Text)
}, { additionalProperties: false })
const AgentPatchBody = Type.Object({
  expected_revision: Revision,
  name: Type.Optional(ShortText),
  model_reference: Type.Optional(ModelRef),
  model_reasoning_effort: Type.Optional(Identifier),
  policy_preset: Type.Optional(ShortText),
  workspace_id: Type.Optional(Type.Union([Id, Type.Null()]))
}, { additionalProperties: false, minProperties: 2 })
const MessageBody = Type.Object({ text: Text }, { additionalProperties: false })
const PendingMessagePatchBody = Type.Object({
  text: Text,
  expected_revision: Revision
}, { additionalProperties: false })
const PendingMessageReorderBody = Type.Object({
  expected_pending_revision: Revision,
  ordered_pending_message_ids: Type.Array(Id, { maxItems: 10000, uniqueItems: true })
}, { additionalProperties: false })
const ExpectedRevisionBody = Type.Object({ expected_revision: Revision }, { additionalProperties: false })
export const MaintenanceRunBody = Type.Object({ confirm: Type.Literal(true) }, { additionalProperties: false })
const ExpectedRevisionQuery = Type.Object({
  expected_revision: Type.String({ pattern: '^(0|[1-9][0-9]*)$', maxLength: 16 })
}, { additionalProperties: false })
const DirectCallBody = Type.Object({
  capability_id: Id,
  arguments: Type.Record(Type.String({ minLength: 1 }), Type.Unknown()),
  session_id: Type.Optional(Id),
  workspace_id: Type.Optional(Id)
}, { additionalProperties: false })
const UserAnswerBody = Type.Object({
  expected_revision: Revision,
  answer: Type.Unknown()
}, { additionalProperties: false })
const OverrideTargetKind = Type.Union([
  Type.Literal('turn_group'), Type.Literal('context_item'),
  Type.Literal('message_part'), Type.Literal('call')
])
const OverrideMode = Type.Union([Type.Literal('replace'), Type.Literal('append_note')])
const ForkContext = Type.Union([Type.Literal('full'), Type.Literal('compact'), Type.Literal('none')])
const BatchIds = Type.Array(Id, { minItems: 1, maxItems: 1000, uniqueItems: true })
const SubagentBody = Type.Object({
  name: ShortText,
  fork_context: ForkContext,
  model_reference: Type.Optional(ModelRef),
  model_reasoning_effort: Type.Optional(Identifier),
  initial_prompt: Type.Optional(Text),
  initial_message: Type.Optional(Text)
}, { additionalProperties: false })
const SubagentMessageBody = Type.Object({
  target_agent_id: Id,
  message: Text
}, { additionalProperties: false })
const SubagentBroadcastBody = Type.Object({ message: Text }, { additionalProperties: false })
const TimelineQuery = Type.Object({
  step_limit: Type.Optional(Type.String({ pattern: '^[0-9]+$', maxLength: 3 })),
  step_cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, pattern: '^[A-Za-z0-9_-]+={0,2}$' })),
  call_limit: Type.Optional(Type.String({ pattern: '^[0-9]+$', maxLength: 3 })),
  call_cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, pattern: '^[A-Za-z0-9_-]+={0,2}$' })),
  include_calls: Type.Optional(Type.Union([Type.Literal('true'), Type.Literal('false')]))
}, { additionalProperties: false })
const TurnGroupQuery = Type.Object({
  ...PageQueryProperties,
  direction: Type.Optional(Type.Union([Type.Literal('forward'), Type.Literal('backward')]))
}, { additionalProperties: false })
const SessionTimelineQuery = Type.Object({
  ...PageQueryProperties,
  agent_id: Type.Optional(Id),
  role: Type.Optional(Type.Union([
    Type.Literal('system'), Type.Literal('user'), Type.Literal('assistant'), Type.Literal('tool')
  ])),
  query: Type.Optional(Type.String({ minLength: 1, maxLength: 256, maxUtf8Bytes: 1024 }))
}, { additionalProperties: false })
const ArtifactPageQuery = Type.Object({
  ...PageQueryProperties,
  project_id: Type.Optional(Id),
  task_id: Type.Optional(Id),
  session_id: Type.Optional(Id),
  agent_id: Type.Optional(Id),
  producer_call_id: Type.Optional(Id),
  media_type: Type.Optional(Type.String({ minLength: 1, maxLength: 256, maxUtf8Bytes: 1024 })),
  ownership: Type.Optional(Type.Union([
    Type.Literal('owned'), Type.Literal('direct'), Type.Literal('all')
  ]))
}, { additionalProperties: false })
const RunLifecycleStateQuery = Type.Union([
  Type.Literal('READY'), Type.Literal('RUNNING'), Type.Literal('WAITING'), Type.Literal('TERMINAL')
])
const TerminalOutcomeQuery = Type.Union([
  Type.Literal('success'), Type.Literal('failed'), Type.Literal('cancelled'), Type.Literal('interrupted')
])
const LegacyRunStatusQuery = Type.Union([
  Type.Literal('READY'), Type.Literal('RUNNING'), Type.Literal('WAITING'),
  Type.Literal('COMPLETED'), Type.Literal('FAILED'), Type.Literal('CANCELLED'), Type.Literal('INTERRUPTED')
])
const CallLifecycleStateQuery = Type.Union([
  Type.Literal('WAITING'), Type.Literal('QUEUED'), Type.Literal('RUNNING'), Type.Literal('TERMINAL'),
  Type.Literal('WAITING_REVIEW'), Type.Literal('WAITING_USER'), Type.Literal('EXECUTING'),
  Type.Literal('COMPLETED'), Type.Literal('YIELDED')
])
const CallWaitReasonQuery = Type.Union([Type.Literal('user_input'), Type.Literal('policy_review')])
const QueryBoolean = Type.Union([Type.Literal('true'), Type.Literal('false')])

interface RunPageQueryInput {
  readonly state?: string
  readonly outcome?: string
  readonly status?: string
}

interface CallPageQueryInput {
  readonly source?: string
  readonly state?: string
  readonly wait_reason?: string
  readonly outcome?: string
  readonly yielded?: string
}

function incompatibleLegacyFilter(field: string, value: string, expected: string): never {
  throw lensError(
    'SCHEMA_INVALID',
    `The canonical ${field} filter conflicts with the legacy lifecycle value.`,
    400,
    { details: { value, expected } }
  )
}

function normalizeRunPageFilter(query: RunPageQueryInput): RunPageFilter {
  let state = query.state
  let outcome = query.outcome
  if (query.status !== undefined) {
    const legacy = {
      READY: { state: 'READY' },
      RUNNING: { state: 'RUNNING' },
      WAITING: { state: 'WAITING' },
      COMPLETED: { state: 'TERMINAL', outcome: 'success' },
      FAILED: { state: 'TERMINAL', outcome: 'failed' },
      CANCELLED: { state: 'TERMINAL', outcome: 'cancelled' },
      INTERRUPTED: { state: 'TERMINAL', outcome: 'interrupted' }
    }[query.status]
    if (legacy === undefined) throw lensError('SCHEMA_INVALID', 'The Run status filter is invalid.', 400)
    if (state !== undefined && state !== legacy.state) incompatibleLegacyFilter('state', state, legacy.state)
    if (legacy.outcome !== undefined && outcome !== undefined && outcome !== legacy.outcome) {
      incompatibleLegacyFilter('outcome', outcome, legacy.outcome)
    }
    state ??= legacy.state
    outcome ??= legacy.outcome
  }
  return {
    ...(state === undefined ? {} : { state: state as NonNullable<RunPageFilter['state']> }),
    ...(outcome === undefined ? {} : { outcome: outcome as NonNullable<RunPageFilter['outcome']> })
  }
}

function normalizeCallPageFilter(query: CallPageQueryInput): CallPageFilter {
  let state = query.state
  let waitReason = query.wait_reason
  let yielded = query.yielded === undefined ? undefined : query.yielded === 'true'
  const filter: CallPageFilter = {
    ...(query.source === undefined ? {} : { source: query.source as 'user' | 'llm' }),
    ...(query.outcome === undefined ? {} : {
      outcome: query.outcome as NonNullable<CallPageFilter['outcome']>
    })
  }
  if (query.state !== undefined) {
    const legacy = {
      WAITING_REVIEW: { state: 'WAITING', waitReason: 'policy_review' },
      WAITING_USER: { state: 'WAITING', waitReason: 'user_input' },
      QUEUED: { state: 'QUEUED' },
      EXECUTING: { state: 'RUNNING' },
      COMPLETED: { state: 'TERMINAL', yielded: false },
      YIELDED: { state: 'TERMINAL', yielded: true }
    }[query.state]
    if (legacy !== undefined) {
      state = legacy.state
      if (legacy.waitReason !== undefined) {
        if (waitReason !== undefined && waitReason !== legacy.waitReason) {
          incompatibleLegacyFilter('wait_reason', waitReason, legacy.waitReason)
        }
        waitReason = legacy.waitReason
      }
      if (legacy.yielded !== undefined) {
        if (yielded !== undefined && yielded !== legacy.yielded) {
          incompatibleLegacyFilter('yielded', String(yielded), String(legacy.yielded))
        }
        yielded = legacy.yielded
      }
    }
  }
  return {
    ...filter,
    ...(state === undefined ? {} : { state: state as NonNullable<CallPageFilter['state']> }),
    ...(waitReason === undefined ? {} : {
      waitReason: waitReason as NonNullable<CallPageFilter['waitReason']>
    }),
    ...(yielded === undefined ? {} : { yielded })
  }
}

export interface ServerConstructorDependencies {
  readonly installRoot: string
  readonly projectStorageRoot: string
  readonly config: ConfigRuntime
  readonly pair: PairStore
  readonly events: EventBus
  readonly projectRegistry: ProjectRegistry
  readonly projectRuntimeManager: ProjectRuntimeManager
  readonly readiness: ReadinessState
  readonly agentOps: AgentOpsRecorder
  readonly logs?: StructuredLogRecorder
  readonly metrics: MetricsRegistry
  readonly traces: HttpTraceRecorder
  readonly executor: ExecutorClient
  readonly tls?: ServerOptions
}

export interface ServerDependencies extends ServerConstructorDependencies {
  // Resolved per-request from the active Project (see project/context.ts)
  // rather than being fixed values — every existing route handler below
  // reads these fresh off `dependencies` each time rather than destructuring
  // once, so this is the only change needed to make ~100 call sites
  // Project-aware without touching each one individually.
  readonly store: LensStore
  readonly registry: CapabilityRegistry
  readonly directCalls: DirectCallRuntime
  readonly agentRuntime: AgentRuntime
  readonly artifactsDir: string
}

export interface ReadinessBlocker {
  readonly code: ErrorCode
  readonly message: string
}

export interface ReadinessState {
  mode: 'health_only' | 'full'
  blocker: ReadinessBlocker | null
}

export function createReadinessState(): ReadinessState {
  return { mode: 'health_only', blocker: null }
}

export function createServer(input: ServerConstructorDependencies): FastifyInstance {
  const dependencies: ServerDependencies = {
    ...input,
    get store() { return currentProjectComponents().store },
    get registry() { return currentProjectComponents().registry },
    get directCalls() { return currentProjectComponents().directCalls },
    get agentRuntime() { return currentProjectComponents().agentRuntime },
    get artifactsDir() { return currentProjectComponents().artifactsDir }
  }
  const app = Fastify({
    logger: false,
    bodyLimit: 4 * 1024 * 1024,
    ...(dependencies.tls === undefined ? {} : { https: dependencies.tls }),
    ajv: {
      customOptions: { allErrors: true, coerceTypes: false, removeAdditional: false },
      plugins: [registerWireAjv]
    }
  }).withTypeProvider<TypeBoxTypeProvider>()

  const openApi = new OpenApiRouteRegistry()
  app.addHook('onRoute', (route) => openApi.record(route))
  app.decorateRequest('correlationId', '')
  app.decorateRequest('stableErrorCode', null)
  registerHttpLogging(app, dependencies.logs, dependencies.metrics, dependencies.traces)
  app.addHook('onRequest', (request, _reply, done) => {
    // Node's AsyncLocalStorage#enterWith does NOT reliably survive across
    // Fastify's onRequest -> preValidation -> handler boundary (Fastify's
    // hook runner does not causally chain those phases from this hook's own
    // promise the way a plain `await` chain would) — confirmed empirically:
    // route handlers saw "no Project context active" despite enterWith()
    // being called here. The standard fix is to do all async prep first,
    // then call `done()` *synchronously inside* AsyncLocalStorage#run(),
    // so the rest of the request pipeline is causally nested inside that
    // call frame instead of merely following it.
    void (async () => {
      request.correlationId = request.id
      const pathname = request.url.split('?')[0] ?? ''
      if (dependencies.readiness.mode === 'health_only') {
        if (pathname !== '/health/live' && pathname !== '/health/ready') {
          const blocker = dependencies.readiness.blocker
          done(lensError(
            blocker?.code ?? 'STARTUP_PENDING',
            blocker?.message ?? 'The server has not finished starting.',
            503,
            { details: { readiness: 'health_only' } }
          ))
          return
        }
      }
      if (request.url.startsWith('/api/v1/')) {
        try {
          const identity = identifyClient(request.headers)
          await dependencies.pair.authorize(identity)
          request.trustedIngress = {
            source: 'user',
            clientId: identity.clientId,
            clientKind: identity.clientKind,
            correlationId: request.id,
            transport: dependencies.config.current.tls.enabled ? 'https' : 'http',
            remoteAddress: request.ip
          }
        } catch (error) {
          done(error instanceof Error ? error : new Error(String(error)))
          return
        }
      }
      let components: BuiltComponents | undefined
      if (dependencies.readiness.mode === 'full' && !isPathScopedProjectRoute(pathname)) {
        // The header is preferred (every fetch-based request can set it);
        // the query param exists only because native browser EventSource
        // (used for /api/v1/events) cannot send custom headers at all.
        const queryProjectId = new URL(request.url, 'http://internal').searchParams.get('project_id')
        const requestedProjectId = oneHeaderValue(request.headers['x-lens-project-id'])
          ?? (queryProjectId ?? undefined)
          ?? 'project:default'
        try {
          components = await dependencies.projectRuntimeManager.get(requestedProjectId)
        } catch (error) {
          done(error instanceof Error ? error : new Error(String(error)))
          return
        }
      }
      if (components === undefined) {
        done()
        return
      }
      projectComponentsContext.run(components, () => done())
    })()
  })

  app.addHook('preValidation', async (request) => {
    if (!request.url.startsWith('/api/v1/')) return
    const route = request.routeOptions.url ?? ''
    if (request.method === 'POST' && route === '/api/v1/tasks/:task_id/sessions') {
      idempotencyKey(request, 'SESSION_REQUEST_KEY_REQUIRED')
    } else if (request.method === 'POST' && route === '/api/v1/agents/:agent_id/messages') {
      idempotencyKey(request, 'MESSAGE_REQUEST_KEY_REQUIRED')
    } else if (request.method === 'POST' && route === '/api/v1/calls') {
      idempotencyKey(request, 'DIRECT_REQUEST_KEY_REQUIRED')
    } else if (request.method === 'POST' && [
      '/api/v1/agents/:agent_id/subagents',
      '/api/v1/agents/:agent_id/subagent-messages',
      '/api/v1/agents/:agent_id/subagent-broadcasts'
    ].includes(route)) {
      idempotencyKey(request, 'IDEMPOTENCY_KEY_INVALID')
    }
    if (route === '/api/v1/events' && duplicateHeader(request, 'last-event-id')) {
      throw lensError('SCHEMA_INVALID', 'Last-Event-ID must appear at most once.', 400)
    }
    if (typeof request.body !== 'object' || request.body === null || Array.isArray(request.body)) return
    const keys = Object.keys(request.body)
    const reserved = keys.find((key) => ['source', 'role', 'authority', 'client_id'].includes(key))
    if (reserved !== undefined) {
      throw lensError('RESERVED_FIELD_FORBIDDEN', `Reserved field: ${reserved}`, 400)
    }
  })

  registerErrorHandler(app)

  app.get('/health/live', { schema: { querystring: Empty } }, async (request) => success({
    status: 'live',
    instance_epoch: dependencies.events.instanceEpoch
  }, request.id))

  app.get('/health/ready', { schema: { querystring: Empty } }, async (request) => {
    const { mode, blocker } = dependencies.readiness
    if (mode === 'health_only') {
      throw lensError(
        blocker?.code ?? 'STARTUP_PENDING',
        blocker?.message ?? 'The server has not finished starting.',
        503,
        { details: { readiness: 'health_only' } }
      )
    }
    return dependencies.events.withMetadataSnapshot((metadata) => success({
      status: 'ready',
      state_revision: dependencies.store.stateRevision,
      metadata_revision: metadata.metadataRevision,
      config_digest: metadata.digests.configDigest,
      pair_digest: metadata.digests.pairDigest,
      runtime_contract_digest: metadata.digests.runtimeContractDigest,
      pending_restart: dependencies.config.pendingRestart,
      access_contract: CORE_ACCESS_CONTRACT
    }, request.id), currentProjectComponents().projectId)
  })

  app.get('/api/v1/snapshot', { schema: { querystring: Empty } }, async (request) =>
    dependencies.events.withMetadataSnapshot((metadata) => {
      const snapshot = dependencies.store.snapshot(dependencies.config.current.snapshot.maxRuntimeEntities)
      return success({
        instance_epoch: dependencies.events.instanceEpoch,
        ...snapshot,
        metadata_revision: metadata.metadataRevision,
        config_digest: metadata.digests.configDigest,
        pair_digest: metadata.digests.pairDigest,
        runtime_contract_digest: metadata.digests.runtimeContractDigest,
        generated_at: now(),
        access_contract: CORE_ACCESS_CONTRACT
      }, request.id)
    }, currentProjectComponents().projectId)
  )

  app.get('/api/v1/events', { schema: {
    querystring: Type.Object({ project_id: Type.Optional(Id) }, { additionalProperties: false }),
    headers: EventHeaders
  } }, async (request, reply) => streamEvents(
    request,
    reply,
    dependencies.events,
    requireIngress(request).clientId,
    currentProjectComponents().projectId
  ))

  app.get('/api/v1/openapi.json', { schema: { querystring: Empty } }, async (_request, reply) =>
    reply.type('application/json').send(openApi.document())
  )

  app.get('/api/v1/config', { schema: { querystring: Empty } }, async (request) => success(dependencies.config.document, request.id))
  app.post('/api/v1/config/validate', {
    schema: { body: Type.Object({
      content: Type.String({ maxLength: 2097152, maxUtf8Bytes: 2097152 })
    }, { additionalProperties: false }) }
  }, async (request) => {
    const result = dependencies.config.validate(request.body.content)
    return success({ valid: result.valid, normalized_digest: result.normalizedDigest, errors: result.errors }, request.id)
  })
  app.put('/api/v1/config', {
    schema: { body: Type.Object({
      content: Type.String({ maxLength: 2097152, maxUtf8Bytes: 2097152 }),
      expected_file_digest: Type.String({ pattern: '^sha256:[0-9a-f]{64}$' })
    }, { additionalProperties: false }) }
  }, async (request) => {
    const document = await dependencies.config.replace(request.body.content, request.body.expected_file_digest)
    await dependencies.events.updateMetadata(runtimeDigests(dependencies), currentProjectComponents().projectId)
    return success(document, request.id)
  })
  app.get('/api/v1/capabilities', { schema: { querystring: Type.Object({
    ...PageQueryProperties,
    kind: Type.Optional(Type.Union([
      Type.Literal('skill'), Type.Literal('lsp'), Type.Literal('tool'),
      Type.Literal('function'), Type.Literal('mcp'), Type.Literal('command')
    ])),
    query: Type.Optional(Type.String({ minLength: 1, maxLength: 256 }))
  }, { additionalProperties: false }) } }, async (request) => success(paginatePage({
    items: dependencies.registry.catalog(request.query.kind, request.query.query),
    next_cursor: null,
    collection_revision: dependencies.registry.digest
  }, '/api/v1/capabilities', { kind: request.query.kind ?? null, query: request.query.query ?? null }, request.query,
  dependencies, (item) => [item.kind, item.capability_id, item.definition_version]), request.id))

  app.get('/api/v1/projects', { schema: { querystring: ProjectListQuery } }, async (request) => {
    const allProjects: Readonly<Record<string, unknown>>[] = []
    for (const record of dependencies.projectRegistry.list(true)) {
      const scoped = await dependencies.projectRuntimeManager.get(record.project_id)
      const detail = scoped.store.projectDetail(record.project_id) as Readonly<Record<string, unknown>>
      const project = detail.project as Readonly<Record<string, unknown>>
      allProjects.push(project)
      await synchronizeProjectRegistryCache(dependencies, project)
    }
    allProjects.sort((left, right) => String(left.created_at).localeCompare(String(right.created_at))
      || String(left.project_id).localeCompare(String(right.project_id)))
    const archive = request.query.archive ?? 'active'
    const items = allProjects.filter((project) => archive === 'all'
      || (archive === 'active' ? project.archived_at === null : project.archived_at !== null))
    const collectionRevision = allProjects.reduce(
      (revision, project) => revision + BigInt(Number(project.revision)),
      BigInt(allProjects.length)
    ).toString()
    return success(paginatePage(
      { items, next_cursor: null, collection_revision: collectionRevision },
      '/api/v1/projects', { archive }, request.query, dependencies,
      (item) => [String(item.created_at), String(item.project_id)]
    ), request.id)
  })
  // Browses the Executor's allowed-parent directory (independent of any
  // already-registered Project) so the frontend's "Create Project"
  // folder picker can navigate before a Project exists — see
  // ListAllowedParent in proto/executor.proto.
  app.get('/api/v1/projects/browse', { schema: {
    querystring: Type.Object({ path: Type.Optional(Type.String({ maxLength: 4096 })) }, { additionalProperties: false })
  } }, async (request) => {
    const result = await dependencies.executor.listAllowedParent(request.query.path ?? '')
    return success({
      allowed_parent_dir: result.allowedParentDir,
      relative_path: result.relativePath,
      entries: result.entries.map((entry) => ({ name: entry.name, is_directory: entry.isDirectory }))
    }, request.id)
  })
  // Same pre-Project scope as the browse route above (no Project/Workspace
  // exists yet during "Create Project") — opens the target directory in the
  // Executor host's own native file manager. See OpenInFileManager in
  // proto/executor.proto. Best-effort: a headless/remote Executor returns a
  // real error here rather than a fake success.
  app.post('/api/v1/projects/browse/open', { schema: {
    body: Type.Object({ path: Type.Optional(Type.String({ maxLength: 4096 })) }, { additionalProperties: false })
  } }, async (request) => {
    const result = await dependencies.executor.openInFileManager([], request.body.path ?? '')
    return success({ opened_path: result.openedPath, platform: result.platform }, request.id)
  })
  // Shows the Executor host's native "choose a folder" dialog and blocks
  // until the user picks or cancels (~10 minutes safety-net timeout,
  // reported the same as an explicit cancel). Same pre-Project scope as the
  // two routes above. See ChooseWorkspaceFolder in proto/executor.proto.
  app.post('/api/v1/projects/choose-folder', { schema: { body: Empty } }, async (request) => {
    const result = await dependencies.executor.chooseWorkspaceFolder()
    return success({ cancelled: result.cancelled, chosen_path: result.chosenPath, platform: result.platform }, request.id)
  })
  app.post('/api/v1/projects', { schema: { body: ProjectCreateBody } }, async (request, reply) => {
    const validated = await dependencies.executor.validateWorkspacePaths(
      request.body.workspace_paths, request.body.create_if_missing === true
    )
    const record = await dependencies.projectRegistry.create(
      request.body.name, validated.resolvedPaths, dependencies.projectStorageRoot
    )
    try {
      const scoped = await dependencies.projectRuntimeManager.get(record.project_id)
      const seededWorkspace = scoped.store.workspacePage(record.project_id, { limit: 10 }).items
        .find((item) => (item as Readonly<Record<string, unknown>>).is_default === true) as Readonly<Record<string, unknown>> | undefined
      if (seededWorkspace !== undefined) {
        await scoped.store.updateWorkspace({
          projectId: record.project_id,
          workspaceId: String(seededWorkspace.workspace_id),
          name: record.name,
          paths: seededWorkspace.paths as readonly string[],
          expectedRevision: Number(seededWorkspace.revision)
        })
      }
      const detail = scoped.store.projectDetail(record.project_id) as Readonly<Record<string, unknown>>
      return await reply.status(201).send(success(detail.project, request.id))
    } catch (error) {
      try {
        await dependencies.projectRegistry.remove(record.project_id)
      } catch (cleanupError) {
        tryWriteLog(dependencies.logs, {
          level: 'error',
          class: 'diagnostic',
          event: 'project.create.rollback_failed',
          component: 'http',
          projectId: record.project_id,
          ...(isLensError(cleanupError) ? { errorCode: cleanupError.code } : {})
        })
      }
      throw error
    }
  })
  app.get('/api/v1/projects/:project_id/workspaces', { schema: {
    params: IdParams('project_id'), querystring: PageQuery
  } }, async (request) => {
    const scoped = await dependencies.projectRuntimeManager.get(request.params.project_id)
    return success(
      paginateStorePage(
        (window) => scoped.store.workspacePage(request.params.project_id, window),
        `/api/v1/projects/${request.params.project_id}/workspaces`,
        { project_id: request.params.project_id },
        request.query,
        dependencies,
        (item) => [String(item.created_at), String(item.workspace_id)]
      ), request.id
    )
  })
  app.post('/api/v1/projects/:project_id/workspaces', { schema: {
    params: IdParams('project_id'), body: WorkspaceCreateBody
  } }, async (request, reply) => {
    const scoped = await dependencies.projectRuntimeManager.get(request.params.project_id)
    const validated = await dependencies.executor.validateWorkspacePaths(
      request.body.paths, request.body.create_if_missing === true
    )
    const workspace = await scoped.store.createWorkspace({
      projectId: request.params.project_id,
      name: request.body.name,
      paths: validated.resolvedPaths,
      ...(request.body.is_default === undefined ? {} : { isDefault: request.body.is_default })
    })
    if (request.body.is_default === true) {
      await dependencies.projectRuntimeManager.refreshWorkspace(
        request.params.project_id,
        String((workspace as Readonly<Record<string, unknown>>).workspace_id)
      )
    }
    return reply.status(201).send(success(workspace, request.id))
  })
  app.get('/api/v1/projects/:project_id/workspaces/:workspace_id', { schema: {
    params: Type.Object({ project_id: Id, workspace_id: Id }, { additionalProperties: false }),
    querystring: Empty
  } }, async (request) => {
    const scoped = await dependencies.projectRuntimeManager.get(request.params.project_id)
    return success(scoped.store.workspaceDetail(request.params.project_id, request.params.workspace_id), request.id)
  })
  app.patch('/api/v1/projects/:project_id/workspaces/:workspace_id', { schema: {
    params: Type.Object({ project_id: Id, workspace_id: Id }, { additionalProperties: false }),
    body: WorkspacePatchBody
  } }, async (request) => {
    const scoped = await dependencies.projectRuntimeManager.get(request.params.project_id)
    const validated = await dependencies.executor.validateWorkspacePaths(
      request.body.paths, request.body.create_if_missing === true
    )
    const workspace = await scoped.store.updateWorkspace({
      projectId: request.params.project_id,
      workspaceId: request.params.workspace_id,
      expectedRevision: request.body.expected_revision,
      name: request.body.name,
      paths: validated.resolvedPaths
    })
    await dependencies.projectRuntimeManager.refreshWorkspace(request.params.project_id, request.params.workspace_id)
    return success(workspace, request.id)
  })
  app.delete('/api/v1/projects/:project_id/workspaces/:workspace_id', { schema: {
    params: Type.Object({ project_id: Id, workspace_id: Id }, { additionalProperties: false }),
    querystring: WorkspaceRevisionQuery
  } }, async (request) => {
    const scoped = await dependencies.projectRuntimeManager.get(request.params.project_id)
    return success(await scoped.store.deleteWorkspace({
      projectId: request.params.project_id,
      workspaceId: request.params.workspace_id,
      expectedRevision: parseRevision(request.query.expected_revision)
    }), request.id)
  })
  app.get('/api/v1/projects/:project_id', { schema: {
    params: IdParams('project_id'), querystring: Empty
  } }, async (request) => {
    const scoped = await dependencies.projectRuntimeManager.get(request.params.project_id)
    const detail = scoped.store.projectDetail(request.params.project_id) as Readonly<Record<string, unknown>>
    await synchronizeProjectRegistryCache(dependencies, detail.project as Readonly<Record<string, unknown>>)
    return success(detail, request.id)
  })
  app.patch('/api/v1/projects/:project_id', { schema: {
    params: IdParams('project_id'), body: ProjectRenameBody
  } }, async (request) => {
    const scoped = await dependencies.projectRuntimeManager.get(request.params.project_id)
    const project = await scoped.store.updateProject(
      request.params.project_id, request.body.expected_revision, request.body.name
    )
    await synchronizeProjectRegistryCache(dependencies, project)
    return success(project, request.id)
  })
  app.post('/api/v1/projects/:project_id/archive', { schema: {
    params: IdParams('project_id'), body: ExpectedRevisionBody
  } }, async (request) => {
    const scoped = await dependencies.projectRuntimeManager.get(request.params.project_id)
    const project = await scoped.store.archiveProject(request.params.project_id, request.body.expected_revision)
    await synchronizeProjectRegistryCache(dependencies, project)
    return success(project, request.id)
  })
  app.post('/api/v1/projects/:project_id/restore', { schema: {
    params: IdParams('project_id'), body: ExpectedRevisionBody
  } }, async (request) => {
    const scoped = await dependencies.projectRuntimeManager.get(request.params.project_id)
    const project = await scoped.store.restoreProject(request.params.project_id, request.body.expected_revision)
    await synchronizeProjectRegistryCache(dependencies, project)
    return success(project, request.id)
  })
  app.get('/api/v1/projects/:project_id/tasks', { schema: {
    params: IdParams('project_id'), querystring: ProjectPageQuery
  } }, async (request) => {
    const scoped = await dependencies.projectRuntimeManager.get(request.params.project_id)
    return success(
      paginateStorePage(
        (window) => scoped.store.projectTasksPage(
          request.params.project_id, request.query.archive ?? 'active', window
        ),
        `/api/v1/projects/${request.params.project_id}/tasks`,
        { archive: request.query.archive ?? 'active', project_id: request.params.project_id },
        request.query, dependencies,
        (item) => [String(item.created_at), String(item.task_id)]
      ), request.id
    )
  })
  app.post('/api/v1/projects/:project_id/tasks', { schema: {
    params: IdParams('project_id'), body: TaskBody
  } }, async (request, reply) => {
    const scoped = await dependencies.projectRuntimeManager.get(request.params.project_id)
    return reply.status(201).send(success(
      await scoped.store.createTask(request.body.title, request.params.project_id), request.id
    ))
  })


  app.get('/api/v1/tasks', { schema: { querystring: Type.Object({
    ...PageQueryProperties,
    archive: Type.Optional(Type.Union([Type.Literal('active'), Type.Literal('archived'), Type.Literal('all')]))
  }, { additionalProperties: false }) } }, async (request) => success(
    paginateStorePage(
      (window) => dependencies.store.taskPage(request.query.archive ?? 'active', window),
      '/api/v1/tasks', { archive: request.query.archive ?? 'active' }, request.query, dependencies,
      (item) => [String(item.created_at), String(item.task_id)]
    ), request.id
  ))
  app.post('/api/v1/tasks', { schema: { body: TaskBody } }, async (request, reply) => {
    const task = await dependencies.store.createTask(request.body.title, currentProjectComponents().projectId)
    return reply.status(201).send(success(task, request.id))
  })
  app.get('/api/v1/tasks/:task_id/sessions', { schema: {
    params: IdParams('task_id'), querystring: ProjectPageQuery
  } }, async (request) => success(
    paginateStorePage(
      (window) => dependencies.store.sessionPage(
        request.params.task_id, request.query.archive ?? 'active', window
      ),
      `/api/v1/tasks/${request.params.task_id}/sessions`,
      { archive: request.query.archive ?? 'active', task_id: request.params.task_id },
      request.query, dependencies,
      (item) => [String(item.created_at), String(item.session_id)]
    ), request.id
  ))
  app.post('/api/v1/tasks/:task_id/sessions', { schema: {
    params: IdParams('task_id'), body: SessionBody
  } }, async (request, reply) => {
    const current = dependencies.config.current
    const role = current.roles.agent
    const model = request.body.model_reference ?? role.model
    const modelReasoningEffort = request.body.model_reasoning_effort ?? role.modelReasoningEffort
    const policyPreset = request.body.policy_preset ?? role.policyPreset
    if (policyPreset === null || current.policyPresets[policyPreset] === undefined) {
      throw lensError('POLICY_PRESET_MISSING', 'The selected Policy preset does not exist.', 409)
    }
    assertModelSelection(current, model, modelReasoningEffort, role.providerRouting.fallback)
    const key = idempotencyKey(request, 'SESSION_REQUEST_KEY_REQUIRED')
    const created = await dependencies.store.createSessionFromFrontend({
      taskId: request.params.task_id,
      name: request.body.title,
      defaults: { model, modelReasoningEffort, policyPreset },
      ...(request.body.workspace_id === undefined ? {} : { workspaceId: request.body.workspace_id }),
      ...(request.body.initial_prompt === undefined ? {} : { initialPrompt: request.body.initial_prompt }),
      ...(request.body.initial_message === undefined ? {} : { initialMessage: request.body.initial_message }),
      definitions: dependencies.registry.snapshotsForNewAgent(role.capabilities, 'agent'),
      frontendReplay: frontendIngress(request, key, {
        task_id: request.params.task_id,
        ...request.body
      }),
      beforeCreate: () => assertModelCredentialAvailable(current, model)
    })
    const session = created.response
    const rootAgent = session.agent as Readonly<Record<string, unknown>>
    if (!created.replayed) dependencies.agentRuntime.kick(String(rootAgent.agent_id))
    return reply.status(201).send(success(session, request.id))
  })
  app.get('/api/v1/sessions/:session_id', { schema: {
    params: IdParams('session_id'), querystring: Empty
  } }, async (request) => success(
    dependencies.store.sessionDetail(request.params.session_id), request.id
  ))
  app.get('/api/v1/sessions/:session_id/timeline', { schema: {
    params: IdParams('session_id'), querystring: SessionTimelineQuery
  } }, async (request) => success(
    paginateStorePage(
      (window) => dependencies.store.sessionTimelinePage(request.params.session_id, {
        ...(request.query.agent_id === undefined ? {} : { agentId: request.query.agent_id }),
        ...(request.query.role === undefined ? {} : { role: request.query.role }),
        ...(request.query.query === undefined ? {} : { query: request.query.query })
      }, window),
      `/api/v1/sessions/${request.params.session_id}/timeline`,
      {
        session_id: request.params.session_id,
        agent_id: request.query.agent_id ?? null,
        role: request.query.role ?? null,
        query: request.query.query ?? null
      },
      request.query,
      dependencies,
      (item) => [String(item.created_at), String(item.message_id)]
    ), request.id
  ))
  app.patch('/api/v1/sessions/:session_id', { schema: {
    params: IdParams('session_id'), body: SessionPatchBody
  } }, async (request) => success(
    await dependencies.store.updateSession(
      request.params.session_id, request.body.expected_revision, request.body.title
    ), request.id
  ))
  app.post('/api/v1/sessions/:session_id/archive', { schema: {
    params: IdParams('session_id'), body: ExpectedRevisionBody
  } }, async (request) => success(
    await dependencies.store.archiveSession(request.params.session_id, request.body.expected_revision), request.id
  ))
  app.post('/api/v1/sessions/:session_id/restore', { schema: {
    params: IdParams('session_id'), body: ExpectedRevisionBody
  } }, async (request) => success(
    await dependencies.store.restoreSession(request.params.session_id, request.body.expected_revision), request.id
  ))
  app.get('/api/v1/sessions/:session_id/snapshot', { schema: {
    params: IdParams('session_id'), querystring: Empty
  } }, async (request) => success(
    dependencies.store.sessionSnapshot(
      request.params.session_id, dependencies.config.current.snapshot.maxRuntimeEntities
    ), request.id
  ))
  app.get('/api/v1/sessions/:session_id/agents', { schema: {
    params: IdParams('session_id'), querystring: PageQuery
  } }, async (request) => success(
    paginateStorePage(
      (window) => dependencies.store.sessionAgents(request.params.session_id, window),
      `/api/v1/sessions/${request.params.session_id}/agents`,
      { session_id: request.params.session_id }, request.query, dependencies,
      (item) => dependencies.store.taskAgentCursorKey(String(item.agent_id))
    ), request.id
  ))
  app.post('/api/v1/sessions/:session_id/agents', { schema: {
    params: IdParams('session_id'), body: SessionAgentBody
  } }, async (request, reply) => {
    const sessionDetail = dependencies.store.sessionDetail(request.params.session_id)
    const session = sessionDetail.session as Readonly<Record<string, unknown>>
    const parent = dependencies.store.agentDetail(request.body.parent_agent_id).agent as Readonly<Record<string, unknown>>
    if (parent.session_id !== request.params.session_id) {
      throw lensError('AGENT_PARENT_INVALID', 'The Parent Agent does not belong to the Session.', 422)
    }
    const current = dependencies.config.current
    const role = current.roles.subagent
    const model = request.body.model_reference ?? role.model
    const modelReasoningEffort = request.body.model_reasoning_effort ?? role.modelReasoningEffort
    const policyPreset = request.body.policy_preset ?? role.policyPreset
    if (policyPreset === null || current.policyPresets[policyPreset] === undefined) {
      throw lensError('POLICY_PRESET_MISSING', 'The selected Policy preset does not exist.', 409)
    }
    assertModelSelection(current, model, modelReasoningEffort, role.providerRouting.fallback)
    assertModelCredentialAvailable(current, model)
    const agent = await dependencies.store.createAgent({
      taskId: String(session.task_id),
      parentAgentId: request.body.parent_agent_id,
      name: request.body.name,
      createReadyRun: true,
      defaults: { model, modelReasoningEffort, policyPreset },
      ...(request.body.initial_prompt === undefined ? {} : { initialPrompt: request.body.initial_prompt }),
      definitions: dependencies.registry.snapshotsForNewAgent(role.capabilities, 'subagent')
    })
    const agentId = String(agent.agent_id)
    dependencies.agentRuntime.kick(agentId)
    const agentDetail = dependencies.store.agentDetail(agentId)
    return reply.status(201).send(success({
      agent: agentDetail.agent,
      session: dependencies.store.sessionDetail(request.params.session_id),
      assignment: dependencies.store.agentCapabilityState(agentId),
      run: agentDetail.active_run
    }, request.id))
  })
  app.get('/api/v1/tasks/:task_id', { schema: { params: IdParams('task_id'), querystring: Empty } }, async (request) => success(
    dependencies.store.taskDetail(request.params.task_id), request.id
  ))
  app.patch('/api/v1/tasks/:task_id', { schema: {
    params: IdParams('task_id'), body: TaskPatchBody
  } }, async (request) => success(
    await dependencies.store.updateTask(
      request.params.task_id, request.body.expected_revision, request.body.title
    ), request.id
  ))
  app.get('/api/v1/tasks/:task_id/agents', { schema: {
    params: IdParams('task_id'),
    querystring: Type.Object({ ...PageQueryProperties, parent_agent_id: Type.Optional(Id) }, { additionalProperties: false })
  } }, async (request) => success(
    paginateStorePage(
      (window) => dependencies.store.taskAgents(request.params.task_id, request.query.parent_agent_id, window),
      `/api/v1/tasks/${request.params.task_id}/agents`,
      { parent_agent_id: request.query.parent_agent_id ?? null }, request.query, dependencies,
      (item) => dependencies.store.taskAgentCursorKey(String(item.agent_id))
    ), request.id
  ))
  app.post('/api/v1/tasks/:task_id/agents', { schema: { params: IdParams('task_id'), body: AgentBody } }, async (request, reply) => {
    const current = dependencies.config.current
    const role = current.roles.agent
    const model = request.body.model_reference ?? role.model
    const modelReasoningEffort = request.body.model_reasoning_effort ?? role.modelReasoningEffort
    const policyPreset = request.body.policy_preset ?? role.policyPreset
    if (policyPreset === null || current.policyPresets[policyPreset] === undefined) {
      throw lensError('POLICY_PRESET_MISSING', 'The selected Policy preset does not exist.', 409)
    }
    assertModelSelection(current, model, modelReasoningEffort, role.providerRouting.fallback)
    assertModelCredentialAvailable(current, model)
    const agent = await dependencies.store.createAgent({
      taskId: request.params.task_id,
      name: request.body.name,
      createReadyRun: true,
      ...(request.body.workspace_id === undefined ? {} : { workspaceId: request.body.workspace_id }),
      defaults: {
        model,
        modelReasoningEffort,
        policyPreset
      },
      ...(request.body.initial_prompt === undefined ? {} : { initialPrompt: request.body.initial_prompt }),
      definitions: dependencies.registry.snapshotsForNewAgent(role.capabilities, 'agent')
    })
    dependencies.agentRuntime.kick(String(agent.agent_id))
    return reply.status(201).send(success(agent, request.id))
  })
  app.post('/api/v1/tasks/:task_id/archive', { schema: { params: IdParams('task_id'), body: Type.Object({
    expected_revision: Revision,
    purge_after: Type.Optional(Type.Union([Rfc3339Utc, Type.Null()]))
  }, { additionalProperties: false }) } }, async (request) => success(
    await dependencies.store.archiveTask(request.params.task_id, request.body.expected_revision, request.body.purge_after), request.id
  ))
  app.post('/api/v1/tasks/:task_id/restore', { schema: { params: IdParams('task_id'), body: ExpectedRevisionBody } }, async (request) => success(
    await dependencies.store.restoreTask(request.params.task_id, request.body.expected_revision), request.id
  ))
  app.delete('/api/v1/tasks/:task_id', { schema: {
    params: IdParams('task_id'), querystring: ExpectedRevisionQuery
  } }, async (request) => {
    const purged = await dependencies.store.purgeTask(
      request.params.task_id,
      parseRevision(request.query.expected_revision)
    )
    await dependencies.directCalls.artifactCoordinator.purgeFiles(
      dependencies.artifactsDir,
      purged.artifact_paths
    )
    return success({ ok: true }, request.id)
  })

  app.get('/api/v1/agents/:agent_id', { schema: { params: IdParams('agent_id'), querystring: Empty } }, async (request) => success(
    dependencies.store.agentDetail(request.params.agent_id), request.id
  ))
  app.patch('/api/v1/agents/:agent_id', { schema: {
    params: IdParams('agent_id'), body: AgentPatchBody
  } }, async (request) => {
    const detail = dependencies.store.agentDetail(request.params.agent_id)
    const agent = detail.agent as Readonly<Record<string, unknown>>
    const roleName = agent.is_subagent === true ? 'subagent' : 'agent'
    const role = dependencies.config.current.roles[roleName]
    const model = request.body.model_reference ?? String(agent.model_reference)
    const modelReasoningEffort = request.body.model_reasoning_effort
      ?? String(agent.model_reasoning_effort)
    const policyPreset = request.body.policy_preset ?? String(agent.policy_preset)
    if (dependencies.config.current.policyPresets[policyPreset] === undefined) {
      throw lensError('POLICY_PRESET_MISSING', 'The selected Policy preset does not exist.', 409)
    }
    assertModelSelection(
      dependencies.config.current,
      model,
      modelReasoningEffort,
      role.providerRouting.fallback
    )
    return success(await dependencies.store.updateAgent({
      agentId: request.params.agent_id,
      expectedRevision: request.body.expected_revision,
      name: request.body.name ?? String(agent.name),
      model,
      modelReasoningEffort,
      policyPreset,
      ...(request.body.workspace_id === undefined ? {} : { workspaceId: request.body.workspace_id })
    }), request.id)
  })
  app.post('/api/v1/agents/:agent_id/messages', { schema: { params: IdParams('agent_id'), body: MessageBody } }, async (request, reply) => {
    const key = idempotencyKey(request, 'MESSAGE_REQUEST_KEY_REQUIRED')
    const ingress = requireIngress(request)
    const response = await dependencies.store.enqueueMessage({
      agentId: request.params.agent_id,
      clientId: ingress.clientId,
      idempotencyKey: key,
      requestDigest: digestJson({
        version: 'wire-request-v1',
        client_id: ingress.clientId,
        agent_id: request.params.agent_id,
        text: request.body.text
      }),
      text: request.body.text,
      beforeCreate: () => assertAgentModelCredentialAvailable(dependencies, request.params.agent_id)
    })
    dependencies.agentRuntime.kick(request.params.agent_id)
    return reply.status(202).send(success(response, request.id))
  })
  app.post('/api/v1/agents/:agent_id/cancel', { schema: { params: IdParams('agent_id'), body: Type.Object({
    run_id: Id, expected_revision: Revision
  }, { additionalProperties: false }) } }, async (request) => {
    const cancelled = await dependencies.store.cancelRun(
      request.params.agent_id,
      request.body.run_id,
      request.body.expected_revision
    )
    dependencies.agentRuntime.abortAttempts(cancelled.activeAttemptIds)
    dependencies.agentRuntime.abortAutoReviews(cancelled.autoReviewCallIds)
    for (const callId of cancelled.executingCallIds) dependencies.directCalls.cancel(callId)
    dependencies.agentRuntime.kick(request.params.agent_id)
    return success(cancelled.run, request.id)
  })
  app.post('/api/v1/agents/:agent_id/retry', { schema: { params: IdParams('agent_id'), body: Type.Object({
    failed_run_id: Id, expected_failed_run_revision: Revision
  }, { additionalProperties: false }) } }, async (request, reply) => {
    assertAgentModelCredentialAvailable(dependencies, request.params.agent_id)
    const run = await dependencies.store.retryRun(
      request.params.agent_id,
      request.body.failed_run_id,
      request.body.expected_failed_run_revision
    )
    dependencies.agentRuntime.kick(request.params.agent_id)
    return reply.status(202).send(success(run, request.id))
  })
  app.get('/api/v1/messages/:message_id', { schema: { params: IdParams('message_id'), querystring: Empty } }, async (request) => success(
    dependencies.store.messageDocument(request.params.message_id), request.id
  ))
  app.get('/api/v1/pending-messages/:pending_message_id', { schema: { params: IdParams('pending_message_id'), querystring: Empty } }, async (request) => success(
    dependencies.store.pendingMessage(request.params.pending_message_id), request.id
  ))
  app.get('/api/v1/agents/:agent_id/pending-messages', { schema: {
    params: IdParams('agent_id'), querystring: PageQuery
  } }, async (request) => success(
    paginateStorePage(
      (window) => dependencies.store.pendingMessagesPage(request.params.agent_id, window),
      `/api/v1/agents/${request.params.agent_id}/pending-messages`,
      { agent_id: request.params.agent_id },
      request.query,
      dependencies,
      (item) => [Number(item.pending_seq), String(item.pending_message_id)]
    ), request.id
  ))
  app.patch('/api/v1/pending-messages/:pending_message_id', { schema: {
    params: IdParams('pending_message_id'), body: PendingMessagePatchBody
  } }, async (request) => success(
    await dependencies.store.updatePendingMessage(
      request.params.pending_message_id,
      request.body.expected_revision,
      request.body.text
    ), request.id
  ))
  app.delete('/api/v1/pending-messages/:pending_message_id', { schema: {
    params: IdParams('pending_message_id'), querystring: ExpectedRevisionQuery
  } }, async (request) => success(
    await dependencies.store.cancelPendingMessage(
      request.params.pending_message_id,
      parseRevision(request.query.expected_revision)
    ), request.id
  ))
  app.post('/api/v1/agents/:agent_id/pending-messages/reorder', { schema: {
    params: IdParams('agent_id'), body: PendingMessageReorderBody
  } }, async (request) => success(
    await dependencies.store.reorderPendingMessages(
      request.params.agent_id,
      request.body.expected_pending_revision,
      request.body.ordered_pending_message_ids
    ), request.id
  ))

  app.get('/api/v1/agents/:agent_id/capabilities', { schema: {
    params: IdParams('agent_id'),
    querystring: Type.Object({ ...PageQueryProperties, view: Type.Optional(Type.Union([
      Type.Literal('assigned'), Type.Literal('loaded'), Type.Literal('catalog')
    ])) }, { additionalProperties: false })
  } }, async (request) => success(
    paginateStorePage(
      (window) => dependencies.store.agentCapabilities(
        request.params.agent_id, request.query.view ?? 'assigned', window
      ),
      `/api/v1/agents/${request.params.agent_id}/capabilities`,
      { view: request.query.view ?? 'assigned' }, request.query, dependencies,
      (item) => [String(item.capability_id), String(item.definition_digest ?? item.definition_version)]
    ), request.id
  ))
  app.post('/api/v1/agents/:agent_id/capabilities/refresh', { schema: {
    params: IdParams('agent_id'), body: Type.Object({ expected_agent_revision: Revision }, { additionalProperties: false })
  } }, async (request) => {
    const detail = dependencies.store.agentDetail(request.params.agent_id)
    const agent = detail.agent as Readonly<Record<string, unknown>>
    const roleName = agent.is_subagent === true ? 'subagent' : 'agent'
    const role = dependencies.config.current.roles[roleName]
    return success(await dependencies.store.refreshCapabilities(
      request.params.agent_id,
      request.body.expected_agent_revision,
      dependencies.registry.snapshotsForNewAgent(role.capabilities, roleName)
    ), request.id)
  })
  const capabilitySelection = Type.Object({
    capability_ids: Type.Array(Id, { minItems: 1, maxItems: 1000, uniqueItems: true }),
    expected_agent_revision: Revision
  }, { additionalProperties: false })
  app.post('/api/v1/agents/:agent_id/capabilities/load', { schema: {
    params: IdParams('agent_id'), body: capabilitySelection
  } }, async (request) => success(await dependencies.store.setLoadedCapabilities(
    request.params.agent_id, request.body.expected_agent_revision, request.body.capability_ids, true
  ), request.id))
  app.post('/api/v1/agents/:agent_id/capabilities/unload', { schema: {
    params: IdParams('agent_id'), body: capabilitySelection
  } }, async (request) => success(await dependencies.store.setLoadedCapabilities(
    request.params.agent_id, request.body.expected_agent_revision, request.body.capability_ids, false
  ), request.id))

  app.get('/api/v1/agents/:agent_id/runs', { schema: {
    params: IdParams('agent_id'), querystring: Type.Object({
      ...PageQueryProperties,
      state: Type.Optional(RunLifecycleStateQuery),
      outcome: Type.Optional(TerminalOutcomeQuery),
      status: Type.Optional(LegacyRunStatusQuery)
    }, { additionalProperties: false })
  } }, async (request) => {
    const filter = normalizeRunPageFilter(request.query)
    return success(paginateStorePage(
      (window) => dependencies.store.runsPage(request.params.agent_id, filter, window),
      `/api/v1/agents/${request.params.agent_id}/runs`, filter,
      request.query, dependencies, (item) => [String(item.created_at), String(item.run_id)]
    ), request.id)
  })
  app.get('/api/v1/runs/:run_id/steps', { schema: { params: IdParams('run_id'), querystring: PageQuery } }, async (request) => success(
    paginateStorePage(
      (window) => dependencies.store.stepsPage(request.params.run_id, window),
      `/api/v1/runs/${request.params.run_id}/steps`, {},
      request.query, dependencies, (item) => [Number(item.step_ordinal), String(item.step_id)]
    ), request.id
  ))
  app.get('/api/v1/agents/:agent_id/model-attempts', { schema: {
    params: IdParams('agent_id'), querystring: Type.Object({
      ...PageQueryProperties,
      kind: Type.Optional(Type.Union([Type.Literal('agent'), Type.Literal('compaction')]))
    }, { additionalProperties: false })
  } }, async (request) => success(
    paginateStorePage(
      (window) => dependencies.store.modelAttemptsForAgent(
        request.params.agent_id, request.query.kind, window
      ),
      `/api/v1/agents/${request.params.agent_id}/model-attempts`, { kind: request.query.kind ?? null },
      request.query, dependencies, (item) => dependencies.store.modelAttemptCursorKey(String(item.attempt_id))
    ), request.id
  ))
  app.get('/api/v1/steps/:step_id/model-attempts', { schema: { params: IdParams('step_id'), querystring: PageQuery } }, async (request) => success(
    paginateStorePage(
      (window) => dependencies.store.stepAttempts(request.params.step_id, window),
      `/api/v1/steps/${request.params.step_id}/model-attempts`, {}, request.query, dependencies,
      (item) => [Number(item.attempt_ordinal), String(item.attempt_id)]
    ), request.id
  ))
  app.get('/api/v1/steps/:step_id/partitions', { schema: { params: IdParams('step_id'), querystring: PageQuery } }, async (request) => success(
    paginateStorePage(
      (window) => dependencies.store.stepPartitions(request.params.step_id, window),
      `/api/v1/steps/${request.params.step_id}/partitions`, {}, request.query, dependencies,
      (item) => [Number(item.partition_ordinal), String(item.partition_id)]
    ), request.id
  ))
  app.get('/api/v1/steps/:step_id/calls', { schema: { params: IdParams('step_id'), querystring: PageQuery } }, async (request) => success(
    paginateStorePage(
      (window) => dependencies.store.stepCalls(request.params.step_id, window),
      `/api/v1/steps/${request.params.step_id}/calls`, {}, request.query, dependencies,
      (item) => [Number(item.call_ordinal), String(item.call_id)]
    ), request.id
  ))
  app.get('/api/v1/model-attempts/:attempt_id', { schema: {
    params: IdParams('attempt_id'),
    querystring: Type.Object({ diagnostics: Type.Optional(Type.Union([Type.Literal('true'), Type.Literal('false')])) }, { additionalProperties: false })
  } }, async (request) => success(
    dependencies.store.modelAttemptDetail(request.params.attempt_id, request.query.diagnostics === 'true'), request.id
  ))

  app.get('/api/v1/agents/:agent_id/context', { schema: {
    params: IdParams('agent_id'),
    querystring: Type.Object({
      ...PageQueryProperties,
      direction: Type.Optional(Type.Union([Type.Literal('forward'), Type.Literal('backward')]))
    }, { additionalProperties: false })
  } }, async (request) => success(
    paginateStorePage(
      (window) => dependencies.store.contextPage(
        request.params.agent_id, request.query.direction ?? 'backward', window
      ),
      `/api/v1/agents/${request.params.agent_id}/context`, { direction: request.query.direction ?? 'backward' },
      request.query, dependencies, (item) => [Number(item.ordinal), String(item.context_item_id)]
    ), request.id
  ))
  app.patch('/api/v1/context/:context_item_id', { schema: {
    params: IdParams('context_item_id'),
    body: Type.Object({ expected_revision: Revision, body_text: Text }, { additionalProperties: false })
  } }, async (request) => success(await dependencies.store.editContext(
    request.params.context_item_id, request.body.expected_revision, request.body.body_text
  ), request.id))
  app.get('/api/v1/agents/:agent_id/context/override-targets', { schema: {
    params: IdParams('agent_id'),
    querystring: Type.Object({
      ...PageQueryProperties,
      turn_group_id: Id,
      target_kind: Type.Optional(OverrideTargetKind)
    }, { additionalProperties: false })
  } }, async (request) => success(paginatePage(
    dependencies.store.contextOverrideTargets(
      request.params.agent_id,
      request.query.turn_group_id,
      request.query.target_kind
    ),
    `/api/v1/agents/${request.params.agent_id}/context/override-targets`,
    { turn_group_id: request.query.turn_group_id, target_kind: request.query.target_kind ?? null },
    request.query, dependencies,
    (item) => [String(item.target_kind), String(item.target_key), String(item.source_digest)]
  ), request.id))
  app.get('/api/v1/agents/:agent_id/context-overrides', { schema: {
    params: IdParams('agent_id'), querystring: PageQuery
  } }, async (request) => success(
    paginateStorePage(
      (window) => dependencies.store.contextOverrides(request.params.agent_id, window),
      `/api/v1/agents/${request.params.agent_id}/context-overrides`, {}, request.query, dependencies,
      (item) => [String(item.created_at), String(item.context_override_id)]
    ), request.id
  ))
  app.post('/api/v1/context-overrides', { schema: { body: Type.Object({
    agent_id: Id,
    turn_group_id: Id,
    target_kind: OverrideTargetKind,
    target_key: Id,
    mode: OverrideMode,
    body_text: Text,
    source_digest: Type.String({ pattern: '^sha256:[0-9a-f]{64}$' }),
    expected_context_revision: Revision
  }, { additionalProperties: false }) } }, async (request, reply) => reply.status(201).send(success(
    await dependencies.store.createContextOverride({
      agentId: request.body.agent_id,
      turnGroupId: request.body.turn_group_id,
      targetKind: request.body.target_kind,
      targetKey: request.body.target_key,
      mode: request.body.mode,
      bodyText: request.body.body_text,
      sourceDigest: request.body.source_digest,
      expectedContextRevision: request.body.expected_context_revision
    }),
    request.id
  )))
  app.get('/api/v1/context-overrides/:context_override_id', { schema: {
    params: IdParams('context_override_id'), querystring: Empty
  } }, async (request) => success(
    dependencies.store.contextOverride(request.params.context_override_id), request.id
  ))
  app.put('/api/v1/context-overrides/:context_override_id', { schema: {
    params: IdParams('context_override_id'),
    body: Type.Object({ mode: OverrideMode, body_text: Text, expected_revision: Revision }, { additionalProperties: false })
  } }, async (request) => success(await dependencies.store.updateContextOverride(
    request.params.context_override_id,
    request.body.expected_revision,
    request.body.mode,
    request.body.body_text
  ), request.id))
  app.delete('/api/v1/context-overrides/:context_override_id', { schema: {
    params: IdParams('context_override_id'), querystring: ExpectedRevisionQuery
  } }, async (request) => success(await dependencies.store.deleteContextOverride(
    request.params.context_override_id,
    parseRevision(request.query.expected_revision)
  ), request.id))
  app.post('/api/v1/agents/:agent_id/context/visibility', { schema: {
    params: IdParams('agent_id'),
    body: Type.Object({ turn_group_ids: Type.Array(Id, { minItems: 1, uniqueItems: true }), visible: Type.Boolean(), expected_context_revision: Revision }, { additionalProperties: false })
  } }, async (request) => success(await dependencies.store.setContextVisibility(
    request.params.agent_id, request.body.turn_group_ids, request.body.visible, request.body.expected_context_revision
  ), request.id))
  app.post('/api/v1/agents/:agent_id/context/reorder', { schema: {
    params: IdParams('agent_id'),
    body: Type.Object({ ordered_turn_group_ids: Type.Array(Id, { minItems: 1, uniqueItems: true }), expected_context_revision: Revision }, { additionalProperties: false })
  } }, async (request) => success(await dependencies.store.reorderContext(
    request.params.agent_id, request.body.ordered_turn_group_ids, request.body.expected_context_revision
  ), request.id))
  app.post('/api/v1/agents/:agent_id/context/projection/reset', { schema: {
    params: IdParams('agent_id'),
    body: Type.Object({ expected_context_revision: Revision, stages: Type.Optional(Type.Array(Type.Union([
      Type.Literal('tool_result_budget'), Type.Literal('snip'), Type.Literal('microcompact'), Type.Literal('context_collapse')
    ]), { minItems: 1, maxItems: 4, uniqueItems: true })) }, { additionalProperties: false })
  } }, async (request) => success(await dependencies.store.resetProjection(
    request.params.agent_id, request.body.expected_context_revision, request.body.stages
  ), request.id))
  app.post('/api/v1/agents/:agent_id/context/preview', { schema: {
    params: IdParams('agent_id'), body: Type.Object({ expected_context_revision: Revision }, { additionalProperties: false })
  } }, async (request) => success(dependencies.agentRuntime.previewContextBuild(
    request.params.agent_id,
    request.body.expected_context_revision
  ), request.id))
  app.post('/api/v1/agents/:agent_id/context/compact', { schema: {
    params: IdParams('agent_id'), body: Type.Object({
      expected_context_revision: Revision,
      pivot_turn_group_id: Type.Optional(Id)
    }, { additionalProperties: false })
  } }, async (request) => success(await dependencies.agentRuntime.compact(
    request.params.agent_id,
    request.body.expected_context_revision,
    request.body.pivot_turn_group_id
  ), request.id))
  app.post('/api/v1/agents/:agent_id/context/fork', { schema: {
    params: IdParams('agent_id'), body: Type.Object({
      through_turn_group_id: Id,
      expected_context_revision: Revision,
      name: ShortText,
      model_reference: Type.Optional(ModelRef),
      model_reasoning_effort: Type.Optional(Identifier)
    }, { additionalProperties: false })
  } }, async (request, reply) => {
    const source = dependencies.store.agentDetail(request.params.agent_id).agent as Readonly<Record<string, unknown>>
    const roleName = source.is_subagent === true ? 'subagent' : 'agent'
    const role = dependencies.config.current.roles[roleName]
    const model = request.body.model_reference ?? String(source.model_reference)
    const modelReasoningEffort = request.body.model_reasoning_effort ?? String(source.model_reasoning_effort)
    assertModelSelection(
      dependencies.config.current,
      model,
      modelReasoningEffort,
      role.providerRouting.fallback
    )
    return reply.status(201).send(success(await dependencies.store.forkContext({
      agentId: request.params.agent_id,
      throughTurnGroupId: request.body.through_turn_group_id,
      expectedContextRevision: request.body.expected_context_revision,
      name: request.body.name,
      model,
      modelReasoningEffort
    }), request.id))
  })

  app.get('/api/v1/calls', { schema: { querystring: Type.Object({
    ...PageQueryProperties,
    source: Type.Optional(Type.Union([Type.Literal('user'), Type.Literal('llm')])),
    state: Type.Optional(CallLifecycleStateQuery),
    wait_reason: Type.Optional(CallWaitReasonQuery),
    outcome: Type.Optional(TerminalOutcomeQuery),
    yielded: Type.Optional(QueryBoolean)
  }, { additionalProperties: false }) } }, async (request) => {
    const filter = normalizeCallPageFilter(request.query)
    return success(paginateStorePage(
      (window) => dependencies.store.callsPage(filter, window),
      '/api/v1/calls', filter,
      request.query, dependencies, (item) => dependencies.store.callCursorKey(String(item.call_id))
    ), request.id)
  })
  app.post('/api/v1/calls', { schema: { body: DirectCallBody } }, async (request, reply) => {
    const key = idempotencyKey(request, 'DIRECT_REQUEST_KEY_REQUIRED')
    const ingress = requireIngress(request)
    const call = await dependencies.directCalls.create({
      clientId: ingress.clientId,
      idempotencyKey: key,
      ...(request.body.session_id === undefined ? {} : { sessionId: request.body.session_id }),
      capabilityId: request.body.capability_id,
      arguments: request.body.arguments,
      ...(request.body.workspace_id === undefined ? {} : { workspaceId: request.body.workspace_id })
    })
    return reply.status(202).send(success(call, request.id))
  })
  app.get('/api/v1/calls/:call_id', { schema: { params: IdParams('call_id'), querystring: Empty } }, async (request) => success(
    dependencies.store.callDetail(request.params.call_id), request.id
  ))
  for (const decision of ['approve', 'reject', 'cancel'] as const) {
    app.post(`/api/v1/calls/:call_id/${decision}`, { schema: {
      params: IdParams('call_id'), body: ExpectedRevisionBody
    } }, async (request) => {
      const response = await dependencies.store.decideCall(
        request.params.call_id, request.body.expected_revision, decision
      )
      if (decision !== 'approve') dependencies.agentRuntime.abortAutoReviews([request.params.call_id])
       if (decision === 'approve') {
         void dependencies.directCalls.kick(request.params.call_id).catch((error: unknown) => {
           tryWriteLog(dependencies.logs, {
             level: 'error',
             class: 'diagnostic',
             event: 'execution.kick.failed',
             component: 'http',
             callId: request.params.call_id,
             ...(isLensError(error) ? { errorCode: error.code } : {})
           })
         })
       }
      if (decision === 'cancel') dependencies.directCalls.cancel(request.params.call_id)
      const call = response.call as Readonly<Record<string, unknown>>
      if (decision !== 'approve' && typeof call.step_id === 'string') {
        const yielded = await dependencies.store.yieldStepIfReady(call.step_id)
        if (yielded.yielded && yielded.agentId !== null) dependencies.agentRuntime.kick(yielded.agentId)
      }
      return success(response, request.id)
    })
  }
  app.post('/api/v1/calls/:call_id/answer', { schema: {
    params: IdParams('call_id'), body: UserAnswerBody
  } }, async (request) => {
    const response = await dependencies.store.answerCall(
      request.params.call_id,
      request.body.expected_revision,
      request.body.answer
    )
    const call = response.call as Readonly<Record<string, unknown>>
    if (response.result === null) {
       void dependencies.directCalls.kick(request.params.call_id).catch((error: unknown) => {
         tryWriteLog(dependencies.logs, {
           level: 'error',
           class: 'diagnostic',
           event: 'execution.kick.failed',
           component: 'http',
           callId: request.params.call_id,
           ...(isLensError(error) ? { errorCode: error.code } : {})
         })
       })
    } else if (typeof call.step_id === 'string') {
      const yielded = await dependencies.store.yieldStepIfReady(call.step_id)
      if (yielded.yielded && yielded.agentId !== null) dependencies.agentRuntime.kick(yielded.agentId)
    }
    return success(response, request.id)
  })
  app.get('/api/v1/results/:result_id', { schema: { params: IdParams('result_id'), querystring: Empty } }, async (request) => success(
    dependencies.store.resultDocument(request.params.result_id), request.id
  ))
  app.post('/api/v1/results/:result_id/include', { schema: {
    params: IdParams('result_id'),
    body: Type.Object({ agent_id: Id, expected_context_revision: Revision }, { additionalProperties: false })
  } }, async (request, reply) => reply.status(201).send(success(await dependencies.store.includeResult(
    request.params.result_id, request.body.agent_id, request.body.expected_context_revision
  ), request.id)))
  app.get('/api/v1/artifacts', { schema: { querystring: ArtifactPageQuery } }, async (request) => success(
    paginateStorePage(
      (window) => dependencies.store.artifactsPage({
        ...(request.query.project_id === undefined ? {} : { projectId: request.query.project_id }),
        ...(request.query.task_id === undefined ? {} : { taskId: request.query.task_id }),
        ...(request.query.session_id === undefined ? {} : { sessionId: request.query.session_id }),
        ...(request.query.agent_id === undefined ? {} : { agentId: request.query.agent_id }),
        ...(request.query.producer_call_id === undefined
          ? {} : { producerCallId: request.query.producer_call_id }),
        ...(request.query.media_type === undefined ? {} : { mediaType: request.query.media_type }),
        ownership: request.query.ownership ?? 'all'
      }, window),
      '/api/v1/artifacts',
      {
        project_id: request.query.project_id ?? null,
        task_id: request.query.task_id ?? null,
        session_id: request.query.session_id ?? null,
        agent_id: request.query.agent_id ?? null,
        producer_call_id: request.query.producer_call_id ?? null,
        media_type: request.query.media_type ?? null,
        ownership: request.query.ownership ?? 'all'
      },
      request.query,
      dependencies,
      (item) => [String(item.created_at), String(item.artifact_id)]
    ), request.id
  ))
  app.get('/api/v1/artifacts/:artifact_id/metadata', { schema: {
    params: IdParams('artifact_id'), querystring: Empty
  } }, async (request) => success(
    dependencies.store.artifactMetadata(request.params.artifact_id), request.id
  ))
  app.get('/api/v1/artifacts/:artifact_id', { schema: {
    params: IdParams('artifact_id'), querystring: Empty
  } }, async (request, reply) => {
    const artifact = dependencies.store.artifactFile(request.params.artifact_id)
    const rangeHeader = request.headers.range
    if (Array.isArray(rangeHeader)) {
      reply.header('Content-Range', `bytes */${artifact.byteLength}`)
      throw lensError('RANGE_NOT_SATISFIABLE', 'Only one byte range is supported.', 416)
    }
    const range = rangeHeader === undefined ? null : parseByteRange(rangeHeader, artifact.byteLength)
    if (rangeHeader !== undefined && range === null) {
      reply.header('Content-Range', `bytes */${artifact.byteLength}`)
      throw lensError('RANGE_NOT_SATISFIABLE', 'The byte range is not satisfiable.', 416)
    }
    reply.header('Accept-Ranges', 'bytes')
    reply.header('ETag', `"${artifact.sha256}"`)
    reply.type(artifact.mediaType)
    if (range === null) {
      reply.header('Content-Length', artifact.byteLength)
      return reply.send(createReadStream(artifact.path))
    }
    const length = range.end - range.start + 1
    reply.status(206)
    reply.header('Content-Length', length)
    reply.header('Content-Range', `bytes ${range.start}-${range.end}/${artifact.byteLength}`)
    return reply.send(createReadStream(artifact.path, { start: range.start, end: range.end }))
  })

  app.get('/api/v1/context/:context_item_id', { schema: {
    params: IdParams('context_item_id'), querystring: Empty
  } }, async (request) => success(
    dependencies.store.contextItemDetail(request.params.context_item_id), request.id
  ))
  app.get('/api/v1/runs/:run_id', { schema: {
    params: IdParams('run_id'), querystring: Empty
  } }, async (request) => success(
    dependencies.store.runDetail(request.params.run_id), request.id
  ))
  app.get('/api/v1/steps/:step_id', { schema: {
    params: IdParams('step_id'), querystring: Empty
  } }, async (request) => success(
    dependencies.store.stepDetail(request.params.step_id), request.id
  ))
  app.get('/api/v1/steps/:step_id/output', { schema: {
    params: IdParams('step_id'), querystring: Empty
  } }, async (request) => success(
    dependencies.store.stepOutput(request.params.step_id), request.id
  ))

  app.post('/api/v1/context-items/batch', { schema: {
    body: Type.Object({ context_item_ids: BatchIds }, { additionalProperties: false })
  } }, async (request) => success(
    dependencies.store.contextItemsBatch(request.body.context_item_ids), request.id
  ))
  app.post('/api/v1/messages/batch', { schema: {
    body: Type.Object({ message_ids: BatchIds }, { additionalProperties: false })
  } }, async (request) => success(
    dependencies.store.messagesBatch(request.body.message_ids), request.id
  ))
  app.post('/api/v1/results/batch', { schema: {
    body: Type.Object({ result_ids: BatchIds }, { additionalProperties: false })
  } }, async (request) => success(
    dependencies.store.resultsBatch(request.body.result_ids), request.id
  ))
  app.post('/api/v1/calls/batch', { schema: {
    body: Type.Object({ call_ids: BatchIds }, { additionalProperties: false })
  } }, async (request) => success(
    dependencies.store.callsBatch(request.body.call_ids), request.id
  ))

  app.get('/api/v1/runs/:run_id/timeline', { schema: {
    params: IdParams('run_id'), querystring: TimelineQuery
  } }, async (request) => {
    const route = `/api/v1/runs/${request.params.run_id}/timeline`
    const stepRoute = `${route}:steps`
    const callRoute = `${route}:calls`
    const includeCalls = request.query.include_calls !== 'false'
    const stepFilters = { run_id: request.params.run_id }
    const stepWindow = timelineStoreWindow(
      request.query.step_limit,
      request.query.step_cursor,
      stepRoute,
      stepFilters,
      dependencies
    )
    const callFilters = { run_id: request.params.run_id }
    const callWindow = includeCalls
      ? timelineStoreWindow(
          request.query.call_limit,
          request.query.call_cursor,
          callRoute,
          callFilters,
          dependencies
        )
      : undefined
    const timeline = dependencies.store.runTimeline(
      request.params.run_id,
      stepWindow,
      callWindow,
      includeCalls
    ) as unknown as Readonly<Record<string, unknown>>
    const steps = timeline.steps as StoreWindowedPage<Readonly<Record<string, unknown>>>
    const calls = timeline.calls === null || timeline.calls === undefined
      ? null
      : timeline.calls as StoreWindowedPage<Readonly<Record<string, unknown>>>
    return success({
      ...timeline,
      steps: timelinePage(steps, stepRoute, stepFilters, (item) => {
        const step = item.step as Readonly<Record<string, unknown>>
        return [Number(step.step_ordinal), String(step.step_id)]
      }),
      calls: calls === null
        ? null
        : timelinePage(calls, callRoute, callFilters, (item) => [
            Number(item.step_ordinal),
            Number(item.call_ordinal),
            String(item.call_id)
          ])
    }, request.id)
  })

  app.post('/api/v1/agents/:agent_id/subagents', { schema: {
    params: IdParams('agent_id'), body: SubagentBody
  } }, async (request, reply) => {
    const key = idempotencyKey(request, 'IDEMPOTENCY_KEY_INVALID')
    const ingress = frontendIngress(request, key, {
      agent_id: request.params.agent_id,
      ...request.body
    })
    const result = await dependencies.store.withFrontendIngressLock(
      `${ingress.clientId}:${ingress.route}:${ingress.requestId}`,
      async () => {
        const replay = dependencies.store.frontendReplay(ingress)
        if (replay !== null) return replay as Readonly<Record<string, unknown>>
        return dependencies.agentRuntime.createSubagent({
          parentAgentId: request.params.agent_id,
          name: request.body.name,
          forkContext: request.body.fork_context,
          ...(request.body.model_reference === undefined ? {} : { model: request.body.model_reference }),
          ...(request.body.model_reasoning_effort === undefined
            ? {} : { modelReasoningEffort: request.body.model_reasoning_effort }),
          ...(request.body.initial_prompt === undefined ? {} : { initialPrompt: request.body.initial_prompt }),
          ...(request.body.initial_message === undefined ? {} : { initialMessage: request.body.initial_message }),
          frontendReplay: ingress
        })
      }
    )
    const agent = result.agent as Readonly<Record<string, unknown>>
    dependencies.agentRuntime.kick(String(agent.agent_id))
    return reply.status(201).send(success(result, request.id))
  })
  app.post('/api/v1/agents/:agent_id/subagent-messages', { schema: {
    params: IdParams('agent_id'), body: SubagentMessageBody
  } }, async (request, reply) => {
    const key = idempotencyKey(request, 'IDEMPOTENCY_KEY_INVALID')
    const ingress = frontendIngress(request, key, {
      agent_id: request.params.agent_id,
      ...request.body
    })
    const result = await dependencies.store.withFrontendIngressLock(
      `${ingress.clientId}:${ingress.route}:${ingress.requestId}`,
      async () => {
        const replay = dependencies.store.frontendReplay(ingress)
        if (replay !== null) return replay as Readonly<Record<string, unknown>>
        return dependencies.store.sendSubagentMessage(
          request.params.agent_id,
          request.body.target_agent_id,
          request.body.message,
          ingress
        )
      }
    )
    dependencies.agentRuntime.kick(request.body.target_agent_id)
    return reply.status(202).send(success(result, request.id))
  })
  app.post('/api/v1/agents/:agent_id/subagent-broadcasts', { schema: {
    params: IdParams('agent_id'), body: SubagentBroadcastBody
  } }, async (request, reply) => {
    const key = idempotencyKey(request, 'IDEMPOTENCY_KEY_INVALID')
    const ingress = frontendIngress(request, key, {
      agent_id: request.params.agent_id,
      ...request.body
    })
    const result = await dependencies.store.withFrontendIngressLock(
      `${ingress.clientId}:${ingress.route}:${ingress.requestId}`,
      async () => {
        const replay = dependencies.store.frontendReplay(ingress)
        if (replay !== null) return replay as Readonly<Record<string, unknown>>
        return dependencies.store.broadcastSubagentMessage(
          request.params.agent_id,
          request.body.message,
          ingress
        )
      }
    )
    for (const target of arrayRecords(result.targets)) {
      const targetAgentId = target.agent_id
      if (typeof targetAgentId === 'string') dependencies.agentRuntime.kick(targetAgentId)
    }
    return reply.status(202).send(success(result, request.id))
  })

  app.get('/api/v1/capabilities/:capability_id', { schema: {
    params: IdParams('capability_id'), querystring: Empty
  } }, async (request) => success(
    dependencies.registry.detail(request.params.capability_id), request.id
  ))
  app.get('/api/v1/agents/:agent_id/capabilities/:capability_id', { schema: {
    params: Type.Object({ agent_id: Id, capability_id: Id }, { additionalProperties: false }),
    querystring: Empty
  } }, async (request) => {
    dependencies.store.agentDetail(request.params.agent_id)
    const detail = dependencies.registry.detail(request.params.capability_id)
    const assignment = dependencies.store.agentCapabilityDetail(
      request.params.agent_id,
      request.params.capability_id
    )
    if (assignment.assignment === null) {
      throw lensError('CAPABILITY_NOT_ASSIGNED', 'The Capability is not assigned to this Agent.', 422)
    }
    return success({
      ...detail,
      assignment: assignment.assignment,
      loaded: assignment.loaded
    }, request.id)
  })
  app.get('/api/v1/config/options', { schema: { querystring: Empty } }, async (request) => success(
    buildConfigOptions(dependencies), request.id
  ))

  app.get('/api/v1/agents/:agent_id/context/turn-groups', { schema: {
    params: IdParams('agent_id'), querystring: TurnGroupQuery
  } }, async (request) => success(
    paginateStorePage(
      (window) => dependencies.store.turnGroups(
        request.params.agent_id,
        request.query.direction ?? 'backward',
        window
      ),
      `/api/v1/agents/${request.params.agent_id}/context/turn-groups`,
      { direction: request.query.direction ?? 'backward' },
      request.query,
      dependencies,
      (item) => [Number(item.ordinal), String(item.turn_group_id)]
    ), request.id
  ))
  app.get('/api/v1/agents/:agent_id/context/projection/decisions', { schema: {
    params: IdParams('agent_id'), querystring: PageQuery
  } }, async (request) => success(
    paginateStorePage(
      (window) => dependencies.store.projectionDecisionsPage(request.params.agent_id, window),
      `/api/v1/agents/${request.params.agent_id}/context/projection/decisions`,
      {},
      request.query,
      dependencies,
      (item) => [
        String(item.created_at),
        String(item.anchor_context_item_id),
        String(item.stage),
        String(item.decision_key)
      ]
    ), request.id
  ))
  app.get('/api/v1/steps/:step_id/goal', { schema: {
    params: IdParams('step_id'), querystring: Empty
  } }, async (request) => {
    const goal = dependencies.store.currentGoalView(
      request.params.step_id,
      dependencies.config.current.autoReview.goalMaxBytes
    )
    return success({
      step_id: goal.step_id,
      source_digest: goal.source_digest,
      source_byte_length: goal.source_byte_length,
      truncated: goal.truncated,
      messages: goal.messages
    }, request.id)
  })

  app.get('/api/v1/runtime/diagnostics', { schema: { querystring: Empty } }, async (request) =>
    dependencies.events.withMetadataSnapshot((metadata) => success({
      instance_epoch: dependencies.events.instanceEpoch,
      state_revision: dependencies.store.stateRevision,
      metadata_revision: metadata.metadataRevision,
      config_digest: metadata.digests.configDigest,
      pair_digest: metadata.digests.pairDigest,
      runtime_contract_digest: metadata.digests.runtimeContractDigest,
      readiness: {
        status: dependencies.readiness.mode === 'full' && dependencies.readiness.blocker === null ? 'ready' : 'blocked',
        blocker_code: dependencies.readiness.blocker?.code ?? null
      },
      pending_restart: [...dependencies.config.pendingRestart],
      access_contract: CORE_ACCESS_CONTRACT
    }, request.id))
  )
  app.get('/api/v1/runtime/logs', { schema: { querystring: RuntimeRecordQuery } }, async (request) => {
    const records = dependencies.logs?.records() ?? []
    return success(runtimeRecordPage(records, request.query), request.id)
  })
  app.get('/api/v1/runtime/agent-ops', { schema: { querystring: RuntimeRecordQuery } }, async (request) =>
    success(runtimeRecordPage(dependencies.agentOps.records(), request.query), request.id)
  )
  app.get('/api/v1/runtime/metrics', { schema: { querystring: Empty } }, async (_request, reply) => {
    const summary = dependencies.store.runtimeOperationSummary()
    return reply.type('text/plain; version=0.0.4; charset=utf-8').send(dependencies.metrics.render({
      activeModelAttempts: arrayLength(summary.active_attempt_ids),
      activeCalls: arrayLength(summary.active_call_ids),
      logSinkDroppedWrites: dependencies.logs?.droppedSinkWrites ?? 0,
      traceDroppedRecords: dependencies.traces.droppedRecords
    }))
  })
  app.get('/api/v1/runtime/traces', { schema: { querystring: RuntimeRecordQuery } }, async (request) =>
    success(runtimeRecordPage(dependencies.traces.records(), request.query), request.id)
  )
  app.get('/api/v1/runtime/operations', { schema: { querystring: Empty } }, async (request) => {
    const summary = dependencies.store.runtimeOperationSummary()
    return success({
      scheduler: { status: 'running' },
      recovery: { status: 'managed_by_runtime' },
      active_attempt_ids: summary.active_attempt_ids,
      active_call_ids: summary.active_call_ids,
      unconfirmed_attempt_ids: dependencies.agentRuntime.unconfirmedAttemptIds(),
      unconfirmed_call_ids: dependencies.directCalls.unconfirmedCallIds(),
      maintenance: { status: 'background' }
    }, request.id)
  })
  app.post('/api/v1/runtime/maintenance/run', { schema: {
    body: MaintenanceRunBody
  } }, async (request) => {
    const scoped = currentProjectComponents()
    const startedAt = Date.now()
    const result = await scoped.maintenance.runCycle()
    tryWriteLog(dependencies.logs, {
      level: 'info',
      class: 'operation',
      event: result.skipped ? 'maintenance.run.skipped' : 'maintenance.run.completed',
      component: 'maintenance',
      correlationId: request.correlationId || request.id,
      clientId: requireIngress(request).clientId,
      projectId: scoped.projectId,
      outcome: result.skipped ? 'skipped' : 'success',
      durationMs: Date.now() - startedAt,
      purgedTaskCount: result.purgedTaskIds.length,
      deletedArtifactFileCount: result.deletedArtifactFiles.length
    })
    return success({
      purged_task_count: result.purgedTaskIds.length,
      purged_task_ids: result.purgedTaskIds,
      deleted_artifact_file_count: result.deletedArtifactFiles.length,
      skipped_running: result.skipped
    }, request.id)
  })
  app.get('/api/v1/runtime/storage', { schema: { querystring: Empty } }, async (request) => {
    const raw = await dependencies.store.storageStats(
      dependencies.artifactsDir
    )
    return success({
      database: {
        size_bytes: raw.database_size_bytes,
        entity_counts: raw.database_entity_counts
      },
      artifacts: {
        file_count: raw.artifact_file_count,
        referenced_count: raw.artifact_referenced_count,
        pending_count: raw.artifact_pending_count,
        bytes: raw.artifact_bytes
      },
      retention: {
        purge_mode: dependencies.config.current.historyRetention.purgeMode,
        purge_archived_after_days: dependencies.config.current.historyRetention.purgeArchivedAfterDays
      }
    }, request.id)
  })

  registerNotFoundHandler(app)
  return app
}

export function createHealthOnlyServer(dependencies: {
  readonly events: EventBus
  readonly readiness: ReadinessState
  readonly logs?: StructuredLogRecorder
  readonly tls?: ServerOptions
}): FastifyInstance {
  const app = Fastify({
    logger: false,
    ...(dependencies.tls === undefined ? {} : { https: dependencies.tls }),
    ajv: {
      customOptions: { allErrors: true, coerceTypes: false, removeAdditional: false },
      plugins: [registerWireAjv]
    }
  }).withTypeProvider<TypeBoxTypeProvider>()
  app.decorateRequest('correlationId', '')
  app.decorateRequest('stableErrorCode', null)
  registerHttpLogging(app, dependencies.logs)
  app.addHook('onRequest', async (request) => {
    request.correlationId = request.id
    const pathname = request.url.split('?')[0] ?? ''
    if (pathname !== '/health/live' && pathname !== '/health/ready') {
      const blocker = dependencies.readiness.blocker
      throw lensError(
        blocker?.code ?? 'STARTUP_PENDING',
        blocker?.message ?? 'The server has not finished starting.',
        503,
        { details: { readiness: 'health_only' } }
      )
    }
  })
  registerErrorHandler(app)
  app.get('/health/live', { schema: { querystring: Empty } }, async (request) => success({
    status: 'live',
    instance_epoch: dependencies.events.instanceEpoch
  }, request.id))
  app.get('/health/ready', { schema: { querystring: Empty } }, async () => {
    const blocker = dependencies.readiness.blocker
    throw lensError(
      blocker?.code ?? 'STARTUP_PENDING',
      blocker?.message ?? 'The server has not finished starting.',
      503,
      { details: { readiness: 'health_only' } }
    )
  })
  registerNotFoundHandler(app)
  return app
}

function assertModelSelection(
  config: Readonly<HarnessConfig>,
  model: string,
  reasoningEffort: string,
  fallback: readonly string[]
): void {
  for (const reference of [model, ...fallback]) {
    let profile
    try {
      profile = resolveConfiguredModelHarnessProfile(config, reference)
    } catch (error) {
      throw lensError('SCHEMA_INVALID', 'The selected model is not configured.', 400, { cause: error })
    }
    if (!profile.effort.allowed.includes(reasoningEffort)) {
      throw lensError(
        'SCHEMA_INVALID',
        'The selected reasoning effort is not allowed for the model routing plan.',
        400
      )
    }
  }
}

function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error, request, reply) => {
    if (process.env.LENS_DEBUG_ERRORS === 'true') {
      console.error('[debug-error]', request.method, request.url, error)
    }
    if (isLensError(error)) {
      request.stableErrorCode = error.code
      void reply.status(error.httpStatus).send(errorEnvelope(error.code, error.safeMessage, error.retryable, error.details ?? {}, request.id))
      return
    }
    if (typeof error === 'object' && error !== null && 'validation' in error
      && Array.isArray((error as { readonly validation?: unknown }).validation)) {
      const validation = (error as { readonly validation: readonly unknown[] }).validation
      request.stableErrorCode = 'SCHEMA_INVALID'
      void reply.status(400).send(errorEnvelope('SCHEMA_INVALID', 'The request does not match the Route schema.', false, {
        issue_count: validation.length
      }, request.id))
      return
    }
    if (typeof error === 'object' && error !== null
      && 'code' in error && error.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      request.stableErrorCode = 'REQUEST_TOO_LARGE'
      void reply.status(413).send(errorEnvelope(
        'REQUEST_TOO_LARGE', 'The request body exceeds the configured limit.', false, {}, request.id
      ))
      return
    }
    request.stableErrorCode = 'INTERNAL_ERROR'
    void reply.status(500).send(errorEnvelope('INTERNAL_ERROR', 'An internal error occurred.', false, {}, request.id))
  })
}

function registerNotFoundHandler(app: FastifyInstance): void {
  app.setNotFoundHandler((request, reply) => {
    const pathname = request.url.split('?')[0] ?? request.url
    const allowed = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']
      .filter((method) => app.hasRoute({ method, url: pathname }))
    if (allowed.length > 0) {
      request.stableErrorCode = 'METHOD_NOT_ALLOWED'
      reply.header('Allow', allowed.join(', '))
      void reply.status(405).send(errorEnvelope(
        'METHOD_NOT_ALLOWED', 'The HTTP method is not allowed for this Route.', false,
        { allowed_methods: allowed.join(',') }, request.id
      ))
      return
    }
    request.stableErrorCode = 'ROUTE_NOT_FOUND'
    void reply.status(404).send(errorEnvelope(
      'ROUTE_NOT_FOUND', 'The requested Route does not exist.', false, {}, request.id
    ))
  })
}

function registerHttpLogging(
  app: FastifyInstance,
  logs: StructuredLogRecorder | undefined,
  metrics?: MetricsRegistry,
  traces?: HttpTraceRecorder
): void {
  const startedAt = new WeakMap<object, number>()
  const traceStarts = new WeakMap<object, HttpTraceStart>()
  app.addHook('onRequest', async (request) => {
    startedAt.set(request, Date.now())
    try {
      if (traces !== undefined) traceStarts.set(request, traces.start(request.method))
    } catch {
      // Trace capture is best-effort and cannot reject the request.
    }
  })
  app.addHook('onResponse', async (request, reply) => {
    const durationMs = Date.now() - (startedAt.get(request) ?? Date.now())
    const failed = reply.statusCode >= 400
    const clientId = request.trustedIngress?.clientId
    const route: string = request.routeOptions.url ?? '<unmatched>'
    try {
      metrics?.recordHttp(request.method, route, reply.statusCode, durationMs)
      const traceStart = traceStarts.get(request)
      if (traceStart !== undefined) {
        traces?.finish(traceStart, route, reply.statusCode, request.stableErrorCode)
      }
    } catch {
      // Observability cannot change the completed HTTP result.
    }
    tryWriteLog(logs, {
      level: failed ? 'warn' : 'info',
      class: 'operation',
      event: failed ? 'http.request.failed' : 'http.request.completed',
      component: 'http',
      method: request.method,
      route,
      httpStatus: reply.statusCode,
      correlationId: request.correlationId || request.id,
      ...(clientId === undefined ? {} : { clientId }),
      durationMs
    })
    if (!failed && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) {
      tryWriteLog(logs, {
        level: 'info',
        class: 'audit',
        event: 'http.mutation.committed',
        component: 'http',
        method: request.method,
        route,
        httpStatus: reply.statusCode,
        correlationId: request.correlationId || request.id,
        ...(clientId === undefined ? {} : { clientId }),
        durationMs
      })
    }
  })
}

function success<T>(data: T, correlationId: string): { readonly data: T; readonly correlation_id: string } {
  return { data, correlation_id: correlationId }
}

type CursorKey = readonly (string | number | null)[]

interface CursorPayload {
  readonly version: 1
  readonly route: string
  readonly filter_digest: string
  readonly collection_revision: string
  readonly last_key: CursorKey
}

function paginatePage<T>(
  page: Page<T>,
  route: string,
  filters: Readonly<Record<string, unknown>>,
  query: { readonly limit?: string; readonly cursor?: string },
  dependencies: ServerDependencies,
  keyOf: (item: T, index: number) => CursorKey
): Page<T> {
  const configuredMaximum = Math.min(500, dependencies.config.current.snapshot.pageSizeMax)
  const maximum = Math.max(1, configuredMaximum)
  const configuredDefault = dependencies.config.current.snapshot.pageSizeDefault
  const defaultLimit = Math.max(1, Math.min(configuredDefault, maximum))
  const limit = query.limit === undefined ? defaultLimit : Number(query.limit)
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maximum) {
    throw lensError('SCHEMA_INVALID', `limit must be an integer between 1 and ${maximum}.`, 400)
  }

  const filterDigest = digestJson(filters)
  let start = 0
  if (query.cursor !== undefined) {
    const cursor = parseCursor(query.cursor)
    if (cursor.route !== route || cursor.filter_digest !== filterDigest) {
      throw lensError('PAGE_CURSOR_INVALID', 'The page cursor does not match this request.', 400)
    }
    if (cursor.collection_revision !== page.collection_revision) {
      throw lensError('PAGE_REVISION_CONFLICT', 'The paged collection changed.', 409)
    }
    const index = page.items.findIndex((item, itemIndex) => keysEqual(keyOf(item, itemIndex), cursor.last_key))
    if (index < 0) throw lensError('PAGE_CURSOR_INVALID', 'The page cursor key is invalid.', 400)
    start = index + 1
  }

  const items = page.items.slice(start, start + limit)
  const hasNext = start + items.length < page.items.length
  const last = items.at(-1)
  return {
    items,
    next_cursor: hasNext && last !== undefined
      ? createCursor({
          version: 1,
          route,
          filter_digest: filterDigest,
          collection_revision: page.collection_revision,
          last_key: keyOf(last, start + items.length - 1)
        })
      : null,
    collection_revision: page.collection_revision
  }
}

function paginateStorePage<T>(
  fetch: (window: StorePageWindow) => StoreWindowedPage<T>,
  route: string,
  filters: unknown,
  query: { readonly limit?: string; readonly cursor?: string },
  dependencies: ServerDependencies,
  keyOf: (item: T) => CursorKey
): Page<T> {
  const configuredMaximum = Math.min(500, dependencies.config.current.snapshot.pageSizeMax)
  const maximum = Math.max(1, configuredMaximum)
  const configuredDefault = dependencies.config.current.snapshot.pageSizeDefault
  const defaultLimit = Math.max(1, Math.min(configuredDefault, maximum))
  const limit = query.limit === undefined ? defaultLimit : Number(query.limit)
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maximum) {
    throw lensError('SCHEMA_INVALID', `limit must be an integer between 1 and ${maximum}.`, 400)
  }
  const filterDigest = digestJson(filters)
  const cursor = query.cursor === undefined ? null : parseCursor(query.cursor)
  if (cursor !== null && (cursor.route !== route || cursor.filter_digest !== filterDigest)) {
    throw lensError('PAGE_CURSOR_INVALID', 'The page cursor does not match this request.', 400)
  }
  const page = fetch({
    limit,
    ...(cursor === null ? {} : {
      after: cursor.last_key,
      expectedCollectionRevision: cursor.collection_revision
    })
  })
  const last = page.items.at(-1)
  return {
    items: page.items,
    next_cursor: page.has_more && last !== undefined
      ? createCursor({
          version: 1,
          route,
          filter_digest: filterDigest,
          collection_revision: page.collection_revision,
          last_key: keyOf(last)
        })
      : null,
    collection_revision: page.collection_revision
  }
}

function timelineStoreWindow(
  limitValue: string | undefined,
  cursorValue: string | undefined,
  route: string,
  filters: Readonly<Record<string, unknown>>,
  dependencies: ServerDependencies
): StorePageWindow {
  const configuredMaximum = Math.min(500, dependencies.config.current.snapshot.pageSizeMax)
  const maximum = Math.max(1, configuredMaximum)
  const configuredDefault = dependencies.config.current.snapshot.pageSizeDefault
  const defaultLimit = Math.max(1, Math.min(configuredDefault, maximum))
  const limit = limitValue === undefined ? defaultLimit : Number(limitValue)
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maximum) {
    throw lensError('SCHEMA_INVALID', `limit must be an integer between 1 and ${maximum}.`, 400)
  }
  if (cursorValue === undefined) return { limit }
  const cursor = parseCursor(cursorValue)
  if (cursor.route !== route || cursor.filter_digest !== digestJson(filters)) {
    throw lensError('PAGE_CURSOR_INVALID', 'The page cursor does not match this request.', 400)
  }
  return {
    limit,
    after: cursor.last_key,
    expectedCollectionRevision: cursor.collection_revision
  }
}

function timelinePage<T>(
  page: StoreWindowedPage<T>,
  route: string,
  filters: Readonly<Record<string, unknown>>,
  keyOf: (item: T) => CursorKey
): Page<T> {
  const last = page.items.at(-1)
  return {
    items: page.items,
    next_cursor: page.has_more && last !== undefined
      ? createCursor({
          version: 1,
          route,
          filter_digest: digestJson(filters),
          collection_revision: page.collection_revision,
          last_key: keyOf(last)
        })
      : null,
    collection_revision: page.collection_revision
  }
}

function createCursor(payload: CursorPayload): string {
  return encodeCursor({ ...payload, checksum: digestJson(payload) })
}

function parseCursor(cursor: string): CursorPayload {
  try {
    const decoded = decodeCursor(cursor)
    if (!isRecord(decoded)) throw new TypeError('Cursor is not an object.')
    const payload: CursorPayload = {
      version: 1,
      route: requireCursorString(decoded.route),
      filter_digest: requireCursorString(decoded.filter_digest),
      collection_revision: requireCursorString(decoded.collection_revision),
      last_key: requireCursorKey(decoded.last_key)
    }
    if (decoded.version !== 1 || decoded.checksum !== digestJson(payload)) {
      throw new TypeError('Cursor integrity check failed.')
    }
    return payload
  } catch (error) {
    if (isLensError(error)) throw error
    throw lensError('PAGE_CURSOR_INVALID', 'The page cursor is invalid.', 400, { cause: error })
  }
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireCursorString(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError('Cursor string is invalid.')
  return value
}

function requireCursorKey(value: unknown): CursorKey {
  if (!Array.isArray(value) || value.length === 0 || !value.every((part) =>
    typeof part === 'string' || part === null || (typeof part === 'number' && Number.isSafeInteger(part)))) {
    throw new TypeError('Cursor key is invalid.')
  }
  return value as CursorKey
}

function keysEqual(left: CursorKey, right: CursorKey): boolean {
  return left.length === right.length && left.every((part, index) => part === right[index])
}

function errorEnvelope(
  code: string,
  message: string,
  retryable: boolean,
  details: Readonly<Record<string, unknown>>,
  correlationId: string
): Readonly<Record<string, unknown>> {
  return { error: { code, message, retryable, details }, correlation_id: correlationId }
}

function requireIngress(request: FastifyRequest): TrustedIngress {
  if (request.trustedIngress === undefined) throw lensError('CLIENT_ID_REQUIRED', 'Trusted ingress is required.', 401)
  return request.trustedIngress
}

function idempotencyKey(
  request: FastifyRequest,
  missingCode: IdempotencyMissingCode
): string {
  return validateIdempotencyKey(request.headers['idempotency-key'], missingCode)
}

type IdempotencyMissingCode = 'SESSION_REQUEST_KEY_REQUIRED' | 'MESSAGE_REQUEST_KEY_REQUIRED'
  | 'DIRECT_REQUEST_KEY_REQUIRED' | 'IDEMPOTENCY_KEY_INVALID'

export function validateIdempotencyKey(
  raw: string | readonly string[] | undefined,
  missingCode: IdempotencyMissingCode
): string {
  if (raw === undefined) {
    if (missingCode === 'IDEMPOTENCY_KEY_INVALID') {
      throw lensError('IDEMPOTENCY_KEY_INVALID', 'Idempotency-Key is required.', 400)
    }
    throw lensError(missingCode, 'Idempotency-Key is required.', 428)
  }
  if (typeof raw !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(raw)) {
    throw lensError('IDEMPOTENCY_KEY_INVALID', 'Idempotency-Key is invalid.', 400)
  }
  return raw
}

function frontendIngress(
  request: FastifyRequest,
  idempotencyKeyValue: string,
  body: Readonly<Record<string, unknown>>
): FrontendIngress {
  const ingress = requireIngress(request)
  const route = request.routeOptions.url ?? request.url.split('?')[0] ?? request.url
  return {
    clientId: ingress.clientId,
    route,
    requestId: idempotencyKeyValue,
    requestDigest: digestJson({
      version: 'wire-request-v1',
      client_id: ingress.clientId,
      route,
      body
    })
  }
}

function arrayRecords(value: unknown): readonly Readonly<Record<string, unknown>>[] {
  if (!Array.isArray(value)) return []
  return value.filter(isRecord)
}

function arrayLength(value: unknown): number {
  return Array.isArray(value) ? value.length : 0
}

function buildConfigOptions(dependencies: ServerDependencies): Readonly<Record<string, unknown>> {
  const config = dependencies.config.current
  const models = Object.entries(config.providers).flatMap(([providerId, provider]) =>
    Object.entries(provider.models).map(([modelId, model]) => {
      const modelReference = modelReferenceForProviderModel(providerId, modelId)
      const profile = resolveConfiguredModelHarnessProfile(config, modelReference)
      return {
        provider_id: providerId,
        model_reference: modelReference,
        credential_status: modelCredentialStatus(config, modelReference),
        allowed_reasoning_efforts: [...profile.effort.allowed],
        default_reasoning_effort: profile.effort.default,
        harness_profile_id: model.harnessProfile ?? profile.id,
        harness_profile_version: profile.version,
        context_window_tokens: model.contextWindowTokens ?? null,
        usage_reliable: model.usageReliable ?? null,
        cache_supported: model.cacheSupported ?? null
      }
    })
  )
  const profiles = new Map<string, Readonly<Record<string, unknown>>>()
  for (const model of models) {
    const profile = resolveConfiguredModelHarnessProfile(config, model.model_reference)
    profiles.set(`${profile.id}:${profile.version}`, modelProfileOption(profile))
  }
  for (const [profileId, profile] of Object.entries(config.modelHarnessProfiles ?? {})) {
    profiles.set(`${profileId}:${profile.version}`, modelProfileOption({
      id: profileId,
      version: profile.version,
      systemPrompt: profile.systemPrompt,
      context: profile.context,
      semantics: profile.semantics,
      effort: profile.effort,
      cache: profile.cache
    }))
  }
  const roles = (['agent', 'subagent', 'compactor', 'auto-review'] as const).map((roleName) => {
    const role = config.roles[roleName]
    return {
      role: roleName,
      default_model_reference: role.model,
      default_reasoning_effort: role.modelReasoningEffort,
      fallback_model_references: [...role.providerRouting.fallback],
      policy_preset: role.policyPreset
    }
  })
  const valueDescriptions = {
    read_only: 'Allow only capabilities whose effect scope is read_only.',
    workspace_write: 'Allow read_only and workspace_write capabilities.',
    external: 'Allow read_only, workspace_write and external capabilities.',
    ask: 'Require explicit user approval before execution.',
    auto_approve: 'Run policy auto-review before execution; approval is still persisted.',
    full_access: 'Allow the assigned Capability to access any filesystem path without Workspace containment.'
  }
  const effectScopeDescriptions = {
    read_only: 'Read-only access with no project or external side effects.',
    workspace_write: 'May create or modify files and other local project state.',
    external: 'May communicate with or mutate external services or systems.',
    full: 'Effect scope is not safely classified and is handled as a serial full-scope operation.'
  }
  return {
    config_digest: dependencies.config.activeDigest,
    catalog_revision: dependencies.registry.digest,
    models,
    model_profiles: [...profiles.values()],
    roles,
    policy_presets: Object.entries(config.policyPresets).map(([name, preset]) => ({
      name,
      values: { ...preset.capabilities },
      value_descriptions: valueDescriptions
    })),
    effect_scope_descriptions: effectScopeDescriptions
  }
}

function assertAgentModelCredentialAvailable(dependencies: ServerDependencies, agentId: string): void {
  const detail = dependencies.store.agentDetail(agentId)
  const agent = detail.agent as Readonly<Record<string, unknown>>
  assertModelCredentialAvailable(dependencies.config.current, String(agent.model_reference))
}

function modelProfileOption(profile: {
  readonly id: string
  readonly version: number
  readonly systemPrompt?: unknown
  readonly context?: unknown
  readonly effort: { readonly allowed: readonly string[]; readonly default: string }
  readonly semantics: {
    readonly reasoningStateRoundTrip: string
    readonly thinkingContinuation: string
    readonly structuredOutput: string
  }
  readonly cache: { readonly enabledByDefault: boolean }
}): Readonly<Record<string, unknown>> {
  return {
    id: profile.id,
    version: profile.version,
    allowed_reasoning_efforts: [...profile.effort.allowed],
    default_reasoning_effort: profile.effort.default,
    reasoning_state_round_trip: profile.semantics.reasoningStateRoundTrip,
    thinking_continuation: profile.semantics.thinkingContinuation,
    structured_output: profile.semantics.structuredOutput,
    cache_enabled_by_default: profile.cache.enabledByDefault
  }
}

function duplicateHeader(request: FastifyRequest, name: string): boolean {
  let count = 0
  for (let index = 0; index < request.raw.rawHeaders.length; index += 2) {
    if (request.raw.rawHeaders[index]?.toLowerCase() === name) count += 1
  }
  return count > 1
}

function oneHeaderValue(value: string | string[] | undefined): string | undefined {
  if (value === undefined) return undefined
  if (Array.isArray(value)) {
    throw lensError('SCHEMA_INVALID', 'X-Lens-Project-Id must appear once.', 400)
  }
  return value
}

function isPathScopedProjectRoute(pathname: string): boolean {
  return pathname === '/api/v1/projects' || pathname.startsWith('/api/v1/projects/')
}

async function synchronizeProjectRegistryCache(
  dependencies: ServerDependencies,
  project: Readonly<Record<string, unknown>>
): Promise<void> {
  try {
    await dependencies.projectRegistry.synchronizeMetadata({
      projectId: projectMetadataString(project, 'project_id'),
      name: projectMetadataString(project, 'name'),
      archivedAt: projectMetadataNullableString(project, 'archived_at'),
      updatedAt: projectMetadataString(project, 'updated_at')
    })
  } catch (error) {
    tryWriteLog(dependencies.logs, {
      level: 'warn',
      class: 'diagnostic',
      event: 'project.registry_metadata_sync.failed',
      component: 'http',
      ...(isLensError(error) ? { errorCode: error.code } : {})
    })
  }
}

function projectMetadataString(project: Readonly<Record<string, unknown>>, key: string): string {
  const value = project[key]
  if (typeof value !== 'string') {
    throw lensError('STORE_CONSTRAINT_FAILED', `Project metadata field ${key} is invalid.`, 503)
  }
  return value
}

function projectMetadataNullableString(project: Readonly<Record<string, unknown>>, key: string): string | null {
  const value = project[key]
  if (value === null) return null
  if (typeof value !== 'string') {
    throw lensError('STORE_CONSTRAINT_FAILED', `Project metadata field ${key} is invalid.`, 503)
  }
  return value
}


async function streamEvents(
  request: FastifyRequest,
  reply: FastifyReply,
  bus: EventBus,
  clientId: string,
  projectId: string
): Promise<void> {
  const subscription = await bus.subscribe(clientId, projectId)
  reply.hijack()
  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    'X-Accel-Buffering': 'no',
    Connection: 'keep-alive'
  })
  const controller = new AbortController()
  request.raw.once('close', () => controller.abort())
  try {
    while (!controller.signal.aborted) {
      const event = await subscription.next(controller.signal)
      if (event === null) break
      const id = `${event.instance_epoch}:${event.subscription_id}:${event.sequence}`
      reply.raw.write(`id: ${id}\nevent: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`)
    }
  } finally {
    subscription.close()
    reply.raw.end()
  }
}

function runtimeDigests(dependencies: ServerDependencies): {
  readonly configDigest: string
  readonly pairDigest: string
  readonly runtimeContractDigest: string
} {
  return {
    configDigest: dependencies.config.activeDigest,
    pairDigest: dependencies.pair.pairDigest,
    runtimeContractDigest: dependencies.events.digestsFor(currentProjectComponents().projectId).runtimeContractDigest
  }
}

function runtimeRecordPage<T extends { readonly sequence: number }>(
  records: readonly T[],
  query: { readonly limit?: string; readonly after_sequence?: string }
): {
  readonly items: readonly T[]
  readonly next_sequence: number | null
  readonly has_more: boolean
} {
  const limit = query.limit === undefined ? 100 : Number(query.limit)
  const afterSequence = query.after_sequence === undefined ? 0 : Number(query.after_sequence)
  if (!Number.isSafeInteger(limit) || limit <= 0 || !Number.isSafeInteger(afterSequence) || afterSequence < 0) {
    throw lensError('SCHEMA_INVALID', 'The Runtime record window is invalid.', 400)
  }
  const available = records.filter((record) => record.sequence > afterSequence)
  const items = available.slice(0, Math.min(limit, 200))
  return {
    items,
    next_sequence: items.at(-1)?.sequence ?? null,
    has_more: available.length > items.length
  }
}

function parseRevision(value: string): number {
  const revision = Number(value)
  if (!Number.isSafeInteger(revision) || revision < 0) {
    throw lensError('SCHEMA_INVALID', 'The revision is invalid.', 400)
  }
  return revision
}

function parseByteRange(value: string, length: number): { readonly start: number; readonly end: number } | null {
  if (!value.startsWith('bytes=') || value.includes(',')) return null
  const match = /^bytes=([0-9]*)-([0-9]*)$/.exec(value)
  if (match === null || (match[1] === '' && match[2] === '') || length === 0) return null
  if (match[1] === '') {
    const suffix = Number(match[2])
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null
    return { start: Math.max(0, length - suffix), end: length - 1 }
  }
  const start = Number(match[1])
  const requestedEnd = match[2] === '' ? length - 1 : Number(match[2])
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(requestedEnd)
    || start < 0 || requestedEnd < start || start >= length) return null
  return { start, end: Math.min(requestedEnd, length - 1) }
}
