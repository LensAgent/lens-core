import type { ServerOptions } from 'node:https'
import { createReadStream } from 'node:fs'
import { resolve } from 'node:path'
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest
} from 'fastify'
import { Type } from '@sinclair/typebox'
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import {
  isLensError,
  lensError,
  type AccessPort,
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
import type { DirectCallRuntime } from '../modules/execution/direct-call-runtime.js'
import type { EventBus } from '../modules/events/event-bus.js'
import type { LensStore } from '../modules/store/store.js'
import type { AccessContractSummary, PluginSnapshot } from '../modules/plugins/runtime.js'
import { contextBuildSettingsFromConfig } from '../modules/context/builder.js'

declare module 'fastify' {
  interface FastifyRequest {
    trustedIngress?: TrustedIngress
    correlationId: string
  }
}

const Id = Type.String({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9._:-]+$' })
const Text = Type.String({ minLength: 1, maxLength: 1048576 })
const Revision = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
const Empty = Type.Object({}, { additionalProperties: false })
const PageQueryProperties = {
  limit: Type.Optional(Type.String({ pattern: '^[0-9]+$', maxLength: 3 })),
  cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, pattern: '^[A-Za-z0-9_-]+={0,2}$' }))
}
const PageQuery = Type.Object(PageQueryProperties, { additionalProperties: false })
function IdParams<const Name extends string>(name: Name) {
  return Type.Object({ [name]: Id } as { [Key in Name]: typeof Id }, { additionalProperties: false })
}

const TaskBody = Type.Object({ title: Type.String({ minLength: 1, maxLength: 256 }) }, { additionalProperties: false })
const AgentBody = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 256 }),
  model: Type.Optional(Type.String({ minLength: 3, maxLength: 512 })),
  model_reasoning_effort: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  policy_preset: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  initial_prompt: Type.Optional(Text)
}, { additionalProperties: false })
const MessageBody = Type.Object({ text: Text }, { additionalProperties: false })
const ExpectedRevisionBody = Type.Object({ expected_revision: Revision }, { additionalProperties: false })
const ExpectedRevisionQuery = Type.Object({
  expected_revision: Type.String({ pattern: '^(0|[1-9][0-9]*)$', maxLength: 16 })
}, { additionalProperties: false })
const DirectCallBody = Type.Object({
  capability_id: Id,
  arguments: Type.Record(Type.String({ minLength: 1 }), Type.Unknown())
}, { additionalProperties: false })
const OverrideTargetKind = Type.Union([
  Type.Literal('turn_group'), Type.Literal('context_item'),
  Type.Literal('message_part'), Type.Literal('call')
])
const OverrideMode = Type.Union([Type.Literal('replace'), Type.Literal('append_note')])

export interface ServerDependencies {
  readonly workspaceRoot: string
  readonly config: ConfigRuntime
  readonly pair: PairStore
  readonly store: LensStore
  readonly registry: CapabilityRegistry
  readonly events: EventBus
  readonly directCalls: DirectCallRuntime
  readonly agentRuntime: AgentRuntime
  readonly readiness: ReadinessState
  readonly tls?: ServerOptions
  readonly plugins?: readonly PluginSnapshot[]
  readonly accessContract?: AccessContractSummary
  readonly accessPort?: AccessPort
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

export function createServer(dependencies: ServerDependencies): FastifyInstance {
  const app = Fastify({
    logger: false,
    bodyLimit: 4 * 1024 * 1024,
    ...(dependencies.tls === undefined ? {} : { https: dependencies.tls }),
    ajv: { customOptions: { allErrors: true, coerceTypes: false, removeAdditional: false } }
  }).withTypeProvider<TypeBoxTypeProvider>()

  app.decorateRequest('correlationId', '')
  app.addHook('onRequest', async (request) => {
    request.correlationId = request.id
    if (dependencies.readiness.mode === 'health_only') {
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
    }
    if (!request.url.startsWith('/api/v1/')) return
    const accessPort = dependencies.accessPort
    let identity: { readonly clientId: string; readonly clientKind: 'native' | 'browser' }
    if (accessPort === undefined) {
      const coreIdentity = identifyClient(request.headers)
      await dependencies.pair.authorize(coreIdentity)
      identity = coreIdentity
    } else {
      identity = await accessPort.identifyClient(request.headers)
      await accessPort.authorizeRequest(identity.clientId)
    }
    request.trustedIngress = {
      source: 'user',
      clientId: identity.clientId,
      clientKind: identity.clientKind,
      correlationId: request.id,
      transport: dependencies.config.current.tls.enabled ? 'https' : 'http',
      remoteAddress: request.ip
    }
  })

  app.addHook('preValidation', async (request) => {
    if (!request.url.startsWith('/api/v1/')) return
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
    return success({
      status: 'ready',
      state_revision: dependencies.store.stateRevision,
      metadata_revision: dependencies.events.metadataRevision,
      config_digest: dependencies.config.activeDigest,
      pair_digest: dependencies.pair.pairDigest,
      runtime_contract_digest: dependencies.registry.digest,
      pending_restart: dependencies.config.pendingRestart,
      incompatible_plugins: incompatiblePlugins(dependencies.plugins ?? []),
      access_contract: dependencies.accessContract ?? coreAccessContract
    }, request.id)
  })

  app.get('/api/v1/snapshot', { schema: { querystring: Empty } }, async (request) => {
    const snapshot = dependencies.store.snapshot(dependencies.config.current.snapshot.maxRuntimeEntities)
    return success({
      instance_epoch: dependencies.events.instanceEpoch,
      ...snapshot,
      metadata_revision: dependencies.events.metadataRevision,
      config_digest: dependencies.config.activeDigest,
      pair_digest: dependencies.pair.pairDigest,
      runtime_contract_digest: dependencies.registry.digest,
      generated_at: now(),
      access_contract: dependencies.accessContract ?? coreAccessContract
    }, request.id)
  })

  app.get('/api/v1/events', async (request, reply) => streamEvents(
    request,
    reply,
    dependencies.events,
    requireIngress(request).clientId
  ))

  app.get('/api/v1/config', { schema: { querystring: Empty } }, async (request) => success(dependencies.config.document, request.id))
  app.post('/api/v1/config/validate', {
    schema: { body: Type.Object({ content: Type.String({ maxLength: 2097152 }) }, { additionalProperties: false }) }
  }, async (request) => {
    const result = dependencies.config.validate(request.body.content)
    return success({ valid: result.valid, normalized_digest: result.normalizedDigest, errors: result.errors }, request.id)
  })
  app.put('/api/v1/config', {
    schema: { body: Type.Object({
      content: Type.String({ maxLength: 2097152 }),
      expected_file_digest: Type.String({ pattern: '^sha256:[0-9a-f]{64}$' })
    }, { additionalProperties: false }) }
  }, async (request) => {
    const document = await dependencies.config.replace(request.body.content, request.body.expected_file_digest)
    dependencies.events.updateMetadata(runtimeDigests(dependencies))
    return success(document, request.id)
  })
  app.get('/api/v1/plugins', { schema: { querystring: Empty } }, async (request) => success(dependencies.plugins ?? [], request.id))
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

  app.get('/api/v1/tasks', { schema: { querystring: Type.Object({
    ...PageQueryProperties,
    archive: Type.Optional(Type.Union([Type.Literal('active'), Type.Literal('archived'), Type.Literal('all')]))
  }, { additionalProperties: false }) } }, async (request) => success(
    paginatePage(
      dependencies.store.taskPage(request.query.archive ?? 'active'),
      '/api/v1/tasks', { archive: request.query.archive ?? 'active' }, request.query, dependencies,
      (item) => [String(item.created_at), String(item.task_id)]
    ), request.id
  ))
  app.post('/api/v1/tasks', { schema: { body: TaskBody } }, async (request, reply) => {
    const task = await dependencies.store.createTask(request.body.title)
    return reply.status(201).send(success(task, request.id))
  })
  app.get('/api/v1/tasks/:task_id', { schema: { params: IdParams('task_id'), querystring: Empty } }, async (request) => success(
    dependencies.store.taskDetail(request.params.task_id), request.id
  ))
  app.get('/api/v1/tasks/:task_id/agents', { schema: {
    params: IdParams('task_id'),
    querystring: Type.Object({ ...PageQueryProperties, parent_agent_id: Type.Optional(Id) }, { additionalProperties: false })
  } }, async (request) => success(
    paginatePage(
      dependencies.store.taskAgents(request.params.task_id, request.query.parent_agent_id),
      `/api/v1/tasks/${request.params.task_id}/agents`,
      { parent_agent_id: request.query.parent_agent_id ?? null }, request.query, dependencies,
      (item) => dependencies.store.taskAgentCursorKey(String(item.agent_id))
    ), request.id
  ))
  app.post('/api/v1/tasks/:task_id/agents', { schema: { params: IdParams('task_id'), body: AgentBody } }, async (request, reply) => {
    const current = dependencies.config.current
    const agent = await dependencies.store.createAgent({
      taskId: request.params.task_id,
      name: request.body.name,
      defaults: {
        model: request.body.model ?? current.modelRoles.default,
        modelReasoningEffort: request.body.model_reasoning_effort ?? current.defaults.modelReasoningEffort,
        policyPreset: request.body.policy_preset ?? current.defaults.policyPreset
      },
      ...(request.body.initial_prompt === undefined ? {} : { initialPrompt: request.body.initial_prompt }),
      definitions: dependencies.registry.snapshotsForNewAgent()
    })
    return reply.status(201).send(success(agent, request.id))
  })
  app.post('/api/v1/tasks/:task_id/archive', { schema: { params: IdParams('task_id'), body: Type.Object({
    expected_revision: Revision,
    purge_after: Type.Optional(Type.Union([Type.String({ format: 'date-time' }), Type.Null()]))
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
      resolve(dependencies.workspaceRoot, dependencies.config.current.artifacts.directory),
      purged.artifact_paths
    )
    return success({ ok: true }, request.id)
  })

  app.get('/api/v1/agents/:agent_id', { schema: { params: IdParams('agent_id'), querystring: Empty } }, async (request) => success(
    dependencies.store.agentDetail(request.params.agent_id), request.id
  ))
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
      text: request.body.text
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
    for (const callId of cancelled.executingCallIds) dependencies.directCalls.cancel(callId)
    return success(cancelled.run, request.id)
  })
  app.post('/api/v1/agents/:agent_id/retry', { schema: { params: IdParams('agent_id'), body: Type.Object({
    failed_run_id: Id, expected_failed_run_revision: Revision
  }, { additionalProperties: false }) } }, async (request, reply) => {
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

  app.get('/api/v1/agents/:agent_id/capabilities', { schema: {
    params: IdParams('agent_id'),
    querystring: Type.Object({ ...PageQueryProperties, view: Type.Optional(Type.Union([
      Type.Literal('assigned'), Type.Literal('loaded'), Type.Literal('catalog')
    ])) }, { additionalProperties: false })
  } }, async (request) => success(
    paginatePage(
      dependencies.store.agentCapabilities(request.params.agent_id, request.query.view ?? 'assigned'),
      `/api/v1/agents/${request.params.agent_id}/capabilities`,
      { view: request.query.view ?? 'assigned' }, request.query, dependencies,
      (item) => [String(item.capability_id), String(item.definition_digest ?? item.definition_version)]
    ), request.id
  ))
  app.post('/api/v1/agents/:agent_id/capabilities/refresh', { schema: {
    params: IdParams('agent_id'), body: Type.Object({ expected_agent_revision: Revision }, { additionalProperties: false })
  } }, async (request) => success(
    await dependencies.store.refreshCapabilities(
      request.params.agent_id, request.body.expected_agent_revision, dependencies.registry.snapshotsForNewAgent()
    ), request.id
  ))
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
      status: Type.Optional(Type.Union([
        Type.Literal('READY'), Type.Literal('RUNNING'), Type.Literal('WAITING'),
        Type.Literal('COMPLETED'), Type.Literal('FAILED'), Type.Literal('CANCELLED'), Type.Literal('INTERRUPTED')
      ]))
    }, { additionalProperties: false })
  } }, async (request) => success(
    paginatePage(
      filterPage(dependencies.store.runsPage(request.params.agent_id), (item) =>
        request.query.status === undefined || item.status === request.query.status),
      `/api/v1/agents/${request.params.agent_id}/runs`, { status: request.query.status ?? null },
      request.query, dependencies, (item) => [String(item.created_at), String(item.run_id)]
    ), request.id
  ))
  app.get('/api/v1/runs/:run_id/steps', { schema: { params: IdParams('run_id'), querystring: PageQuery } }, async (request) => success(
    paginatePage(
      dependencies.store.stepsPage(request.params.run_id), `/api/v1/runs/${request.params.run_id}/steps`, {},
      request.query, dependencies, (item) => [Number(item.step_ordinal), String(item.step_id)]
    ), request.id
  ))
  app.get('/api/v1/agents/:agent_id/model-attempts', { schema: {
    params: IdParams('agent_id'), querystring: Type.Object({
      ...PageQueryProperties,
      kind: Type.Optional(Type.Union([Type.Literal('agent'), Type.Literal('compaction'), Type.Literal('auto_review')]))
    }, { additionalProperties: false })
  } }, async (request) => success(
    paginatePage(
      filterPage(dependencies.store.modelAttemptsForAgent(request.params.agent_id), (item) =>
        request.query.kind === undefined || item.attempt_kind === request.query.kind),
      `/api/v1/agents/${request.params.agent_id}/model-attempts`, { kind: request.query.kind ?? null },
      request.query, dependencies, (item) => dependencies.store.modelAttemptCursorKey(String(item.attempt_id))
    ), request.id
  ))
  app.get('/api/v1/steps/:step_id/model-attempts', { schema: { params: IdParams('step_id'), querystring: PageQuery } }, async (request) => success(
    paginatePage(
      dependencies.store.stepAttempts(request.params.step_id),
      `/api/v1/steps/${request.params.step_id}/model-attempts`, {}, request.query, dependencies,
      (item) => [Number(item.attempt_ordinal), String(item.attempt_id)]
    ), request.id
  ))
  app.get('/api/v1/steps/:step_id/partitions', { schema: { params: IdParams('step_id'), querystring: PageQuery } }, async (request) => success(
    paginatePage(
      dependencies.store.stepPartitions(request.params.step_id),
      `/api/v1/steps/${request.params.step_id}/partitions`, {}, request.query, dependencies,
      (item) => [Number(item.partition_ordinal), String(item.partition_id)]
    ), request.id
  ))
  app.get('/api/v1/steps/:step_id/calls', { schema: { params: IdParams('step_id'), querystring: PageQuery } }, async (request) => success(
    paginatePage(
      dependencies.store.stepCalls(request.params.step_id),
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
    paginatePage(
      dependencies.store.contextPage(request.params.agent_id, request.query.direction ?? 'backward'),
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
    paginatePage(
      dependencies.store.contextOverrides(request.params.agent_id),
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
  } }, async (request) => success(dependencies.store.contextPreview(
    request.params.agent_id,
    request.body.expected_context_revision,
    dependencies.config.activeDigest,
    dependencies.registry.digest,
    contextBuildSettingsFromConfig(dependencies.config.current)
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
      name: Type.String({ minLength: 1, maxLength: 256 }),
      model: Type.Optional(Type.String({ minLength: 3, maxLength: 512 })),
      model_reasoning_effort: Type.Optional(Type.String({ minLength: 1, maxLength: 64 }))
    }, { additionalProperties: false })
  } }, async (request, reply) => reply.status(201).send(success(await dependencies.store.forkContext({
    agentId: request.params.agent_id,
    throughTurnGroupId: request.body.through_turn_group_id,
    expectedContextRevision: request.body.expected_context_revision,
    name: request.body.name,
    ...(request.body.model === undefined ? {} : { model: request.body.model }),
    ...(request.body.model_reasoning_effort === undefined
      ? {}
      : { modelReasoningEffort: request.body.model_reasoning_effort })
  }), request.id)))

  app.get('/api/v1/calls', { schema: { querystring: Type.Object({
    ...PageQueryProperties,
    source: Type.Optional(Type.Union([Type.Literal('user'), Type.Literal('llm')])),
    state: Type.Optional(Type.Union([
      Type.Literal('WAITING_REVIEW'), Type.Literal('WAITING_USER'), Type.Literal('QUEUED'),
      Type.Literal('EXECUTING'), Type.Literal('COMPLETED'), Type.Literal('YIELDED')
    ]))
  }, { additionalProperties: false }) } }, async (request) => success(
    paginatePage(
      dependencies.store.callsPage(request.query.source, request.query.state),
      '/api/v1/calls', { source: request.query.source ?? null, state: request.query.state ?? null },
      request.query, dependencies, (item) => dependencies.store.callCursorKey(String(item.call_id))
    ), request.id
  ))
  app.post('/api/v1/calls', { schema: { body: DirectCallBody } }, async (request, reply) => {
    const key = idempotencyKey(request, 'DIRECT_REQUEST_KEY_REQUIRED')
    const ingress = requireIngress(request)
    const call = await dependencies.directCalls.create({
      clientId: ingress.clientId,
      idempotencyKey: key,
      capabilityId: request.body.capability_id,
      arguments: request.body.arguments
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
      if (decision === 'approve') void dependencies.directCalls.kick(request.params.call_id)
      if (decision === 'cancel') dependencies.directCalls.cancel(request.params.call_id)
      const call = response.call as Readonly<Record<string, unknown>>
      if (decision !== 'approve' && typeof call.step_id === 'string') {
        const yielded = await dependencies.store.yieldStepIfReady(call.step_id)
        if (yielded.yielded && yielded.agentId !== null) dependencies.agentRuntime.kick(yielded.agentId)
      }
      return success(response, request.id)
    })
  }
  app.get('/api/v1/results/:result_id', { schema: { params: IdParams('result_id'), querystring: Empty } }, async (request) => success(
    dependencies.store.resultDocument(request.params.result_id), request.id
  ))
  app.post('/api/v1/results/:result_id/include', { schema: {
    params: IdParams('result_id'),
    body: Type.Object({ agent_id: Id, expected_context_revision: Revision }, { additionalProperties: false })
  } }, async (request, reply) => reply.status(201).send(success(await dependencies.store.includeResult(
    request.params.result_id, request.body.agent_id, request.body.expected_context_revision
  ), request.id)))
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

  return app
}

export function createHealthOnlyServer(dependencies: {
  readonly events: EventBus
  readonly readiness: ReadinessState
  readonly tls?: ServerOptions
}): FastifyInstance {
  const app = Fastify({
    logger: false,
    ...(dependencies.tls === undefined ? {} : { https: dependencies.tls }),
    ajv: { customOptions: { allErrors: true, coerceTypes: false, removeAdditional: false } }
  }).withTypeProvider<TypeBoxTypeProvider>()
  app.decorateRequest('correlationId', '')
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
  return app
}

function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error, request, reply) => {
    if (isLensError(error)) {
      void reply.status(error.httpStatus).send(errorEnvelope(error.code, error.safeMessage, error.retryable, error.details ?? {}, request.id))
      return
    }
    if (typeof error === 'object' && error !== null && 'validation' in error
      && Array.isArray((error as { readonly validation?: unknown }).validation)) {
      const validation = (error as { readonly validation: readonly unknown[] }).validation
      void reply.status(400).send(errorEnvelope('SCHEMA_INVALID', 'The request does not match the Route schema.', false, {
        issue_count: validation.length
      }, request.id))
      return
    }
    void reply.status(500).send(errorEnvelope('INTERNAL_ERROR', 'An internal error occurred.', false, {}, request.id))
  })
}

const coreAccessContract = Object.freeze({
  provider: 'core',
  plugin_id: null,
  mode: 'device_allowlist',
  compatibility_deviations: []
})

function incompatiblePlugins(plugins: readonly PluginSnapshot[]): readonly string[] {
  return plugins.filter((plugin) => plugin.status === 'incompatible').map((plugin) => plugin.plugin_id)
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

function filterPage<T>(page: Page<T>, predicate: (item: T) => boolean): Page<T> {
  return { ...page, items: page.items.filter(predicate) }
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
  missingCode: 'MESSAGE_REQUEST_KEY_REQUIRED' | 'DIRECT_REQUEST_KEY_REQUIRED'
): string {
  const raw = request.headers['idempotency-key']
  if (raw === undefined) throw lensError(missingCode, 'Idempotency-Key is required.', 428)
  if (Array.isArray(raw) || !/^[A-Za-z0-9._:-]{1,128}$/.test(raw)) {
    throw lensError('IDEMPOTENCY_KEY_INVALID', 'Idempotency-Key is invalid.', 400)
  }
  return raw
}

async function streamEvents(
  request: FastifyRequest,
  reply: FastifyReply,
  bus: EventBus,
  clientId: string
): Promise<void> {
  const subscription = await bus.subscribe(clientId)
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
    runtimeContractDigest: dependencies.registry.digest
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
