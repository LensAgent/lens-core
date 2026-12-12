import type { HarnessConfig } from '../config/schema.js'
import { initialCapabilities, roleCapabilityIds, roleSettings } from '../runtime/agent-defaults.js'
import { dirname, resolve } from 'node:path'
import { once } from 'node:events'
import { status as GrpcStatus } from '@grpc/grpc-js'
import { ownEntry } from '../config/lookup.js'
import { ConfigFiles } from '../config/files.js'
import { applyPurge, commitPurge } from '../runtime/cleanup.js'
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest, type HTTPMethods, type RouteHandlerMethod } from 'fastify'
import { digest, expectedRevision, integer, jsonValue, optionalText, record, text } from '../core/codec.js'
import { LensError, fail, type Json, type RuntimeEvent, type TrustedIngress } from '../core/domain.js'
import type { PairStore } from '../core/access.js'
import { assertRequestOrigin, isRelayed, localPairingRequest, loopbackAddress, relayProtocol } from '../core/access-policy.js'
import { authorityAllows, type RunAuthority } from '../contracts/authorization.js'
import { globalAccessRoute, routePermissions } from './access.js'
import { registerArtifactRoutes } from './routes/artifacts.js'
import type { ConfigRuntime } from '../config/runtime.js'
import type { Document, IngressCommand, Store } from '../store/store.js'
import { ExecutorCallError, ExecutorClient, executorShellKinds } from '../adapters/executor.js'
import type { EventBus } from '../runtime/events.js'
import type { RuntimeRecord } from '../runtime/observability.js'
import type { AiModelGateway } from '../runtime/model.js'
import { effectivePromptCache, modelCredentialStatus } from '../runtime/model.js'
import type { ProjectRuntime } from '../runtime/projects.js'
import type { ArtifactStore } from '../runtime/artifacts.js'
import type { Observability } from '../runtime/observability.js'
import type { ExecutorRouter } from '../adapters/executor-router.js'
import { modelReasoningEfforts, resolveReasoningEffort, resolveProfile } from '../runtime/profile.js'
import { compactionThreshold } from '../runtime/compaction.js'
import { tokenEstimateVersion } from '../runtime/tokenizer.js'
import { componentIdentity } from '../core/identity.js'
import type { TaskAuditReader } from '../runtime/task-audit.js'
import { resolveWebSearch } from '../runtime/web-settings.js'
import { listProviderModels } from '../runtime/provider-catalog.js'
import { readCommunityModelCatalog } from '../runtime/community-catalog.js'

interface Dependencies {
  readonly taskAudit?: TaskAuditReader
  readonly https?: { readonly key: Buffer; readonly cert: Buffer }
  readonly config: ConfigRuntime
  readonly pair: PairStore
  readonly store: Store
  readonly events: EventBus
  readonly models: AiModelGateway
  readonly artifacts: ArtifactStore
  readonly observability: Observability
  readonly executor: ExecutorClient
  readonly executorRouter?: ExecutorRouter
  readonly localExecutor?: ExecutorClient
  readonly defaultProjectId: string
  readonly runtime: (projectId: string) => ProjectRuntime
  readonly refreshProject: (projectId: string) => void
  readonly ready: () => { readonly mode: 'health_only' | 'full'; readonly blockers: readonly string[] }
  readonly requestShutdown: () => void
  readonly authorizationStatus?: () => Json
  readonly mcpDiscovery?: Readonly<Record<string, { readonly state: 'succeeded' | 'failed'; readonly tool_count: number | null; readonly error_code?: string }>>
  readonly refreshMcp?: (serverId: string) => Promise<number>
}

interface RequestContext {
  readonly ingress: TrustedIngress
  readonly projectId: string
}

export function createServer(dependencies: Dependencies): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 4 * 1024 * 1024, requestIdHeader: 'x-correlation-id', ajv: { customOptions: { removeAdditional: false } }, ...(dependencies.https === undefined ? {} : { https: dependencies.https }) })
  let managedFiles: ConfigFiles | undefined
  const files = (): ConfigFiles => managedFiles ??= new ConfigFiles(dirname(dependencies.config.path), () => {
    const config = dependencies.config.current
    const reserved = new Set([dependencies.config.path, dependencies.pair.path])
    for (const snapshot of [config.config, config.fileConfig]) {
      if (snapshot.pairPath) reserved.add(resolve(dependencies.config.root, snapshot.pairPath))
      for (const endpoint of [snapshot.executor, snapshot.localExecutor, ...Object.values(snapshot.executors ?? {})]) {
        for (const path of [endpoint?.identityPath, endpoint?.credentialPath]) if (path) reserved.add(resolve(dependencies.config.root, path))
      }
    }
    return [...reserved]
  })
  const contexts = new WeakMap<FastifyRequest, RequestContext>()
  const starts = new WeakMap<FastifyRequest, number>()
  const pairAttempts = new Map<string, number>()
  let windowEnd = 0
  const requestTls = (request: FastifyRequest): boolean => {
    const protocol = relayProtocol(request.headers, request.socket.remoteAddress)
    return protocol === undefined ? dependencies.config.current.config.tls.enabled : protocol === 'https'
  }
  const specs: { readonly method: string; readonly path: string }[] = []

  app.setErrorHandler((error, request, reply) => {
    const failure = error instanceof LensError ? error
      : typeof error === 'object' && error !== null && 'validation' in error ? new LensError('SCHEMA_INVALID', 400, 'The request does not match the Route Schema.', schemaDetails(error))
        : fastifyRequestError(error) ?? new LensError('INTERNAL_ERROR', 500, 'An internal error occurred.')
    if (failure.code === 'INTERNAL_ERROR') {
      dependencies.observability.record('http', 'unhandled', 'failed', 0, {
        error_name: error instanceof Error ? error.name : typeof error,
        error_code: typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : null
      })
    }
    dependencies.observability.record('http', 'request_error', 'failed', 0, { status: failure.status, error_code: failure.code })
    void reply.status(failure.status).send({
      error: { code: failure.code, message: failure.message, retryable: retryableFailure(failure.status), details: failure.details },
      correlation_id: request.id
    })
  })

  app.addHook('onRequest', async (request, reply) => {
    starts.set(request, performance.now())
    const matchedPath = request.routeOptions.url ?? request.url.split('?')[0] ?? ''
    if (matchedPath === '/health/shutdown' && !assertRequestOrigin(request.headers, request.socket.remoteAddress, dependencies.config.current.config.tls.enabled, dependencies.config.current.config.listen.host)) fail('REQUEST_ORIGIN_FORBIDDEN', 403, 'The request origin is not allowed.')
    if (!matchedPath.startsWith('/api/v1/')) return
    if (!requestTls(request) && !localPairingRequest(request.socket.remoteAddress, request.headers)) {
      fail('HTTPS_REQUIRED', 403, 'Remote clients must use HTTPS.')
    }
    if (!assertRequestOrigin(request.headers, request.socket.remoteAddress, dependencies.config.current.config.tls.enabled, dependencies.config.current.config.listen.host)) fail('REQUEST_ORIGIN_FORBIDDEN', 403, 'The request origin is not allowed.')
    if (matchedPath.startsWith('/api/v1/pair/')) {
      reply.header('Cache-Control', 'no-store')
      if (matchedPath.endsWith('/start') || matchedPath.endsWith('/confirm')) {
        const now = performance.now()
        if (now >= windowEnd) { pairAttempts.clear(); windowEnd = now + 60_000 }
        const peer = request.socket.remoteAddress ?? ''
        const count = pairAttempts.get(peer) ?? 0
        if (count >= 32 || (count === 0 && pairAttempts.size >= 1024)) fail('PAIR_RATE_LIMITED', 429, 'Too many pairing requests. Retry later.')
        pairAttempts.set(peer, count + 1)
      }
      return
    }
    const readiness = dependencies.ready()
    if (readiness.mode !== 'full') fail('RUNTIME_NOT_READY', 503, 'Lens Core is not ready.', { blockers: readiness.blockers })
    const ingress = await dependencies.pair.authorize(
      request.headers,
      requestTls(request) ? 'https' : 'http',
      request.id
    )
    const authority = ingress.authorization
    const defaultProject = authority !== undefined && !authority.projectIds.includes('*') && !authority.projectIds.includes(dependencies.defaultProjectId)
      ? authority.projectIds[0] ?? dependencies.defaultProjectId : dependencies.defaultProjectId
    const projectId = resolveProjectId(request, defaultProject)
    const targetProject = matchedPath.includes(':project_id') ? param(request, 'project_id') : projectId
    if (authority !== undefined) for (const permission of routePermissions(request.method, matchedPath)) dependencies.pair.validateAuthority(authority, permission, globalAccessRoute(matchedPath) ? undefined : targetProject)
    contexts.set(request, { ingress, projectId })
  })

  // Every JSON envelope carries the correlation id. 02a-http-route-schemas.md defines
  // SuccessEnvelope/ErrorEnvelope as `{ data | error, correlation_id }`, and clients use it
  // to tie a response back to a request. Injected here rather than in each handler so a new
  // Route cannot forget it: handlers keep returning plain `{ data }`.
  app.addHook('preSerialization', async (request, _reply, payload) => {
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return payload
    const envelope = payload as Record<string, unknown>
    if (!('data' in envelope) && !('error' in envelope)) return payload
    const normalized = 'data' in envelope ? { ...envelope, data: wireShape(envelope.data) } : envelope
    if (typeof normalized.correlation_id === 'string') return normalized
    return { ...normalized, correlation_id: request.id }
  })

  app.addHook('onResponse', (request, reply, done) => {
    const started = starts.get(request) ?? performance.now()
    // The caller's requested scope is logged on failures. Without it a 404 on a Project-scoped
    // Route is indistinguishable from a missing Route, and the scope arrives in a header the
    // Server cannot otherwise account for after the fact.
    // The scope can arrive as a header or, for the SSE Route, as a query parameter.
    const headerScope = request.headers['x-lens-project-id']
    const queryScope = (request.query as Readonly<Record<string, unknown>>).project_id
    const scope = typeof headerScope === 'string' ? headerScope : typeof queryScope === 'string' ? queryScope : undefined
    dependencies.observability.record('http', routePath(request), reply.statusCode < 400 ? 'success' : 'failed', performance.now() - started, {
      status: reply.statusCode,
      ...(reply.statusCode >= 400 && typeof scope === 'string' ? { requested_project_id: scope } : {})
    })
    done()
  })

  const route = (method: HTTPMethods, path: string, handler: RouteHandlerMethod): void => {
    const normalizedMethod = method.toLowerCase()
    specs.push({ method: normalizedMethod, path })
    const bodySchema = requestBody(normalizedMethod, path)
    app.route({ method, url: path,
      preHandler: async (request, reply) => {
        if (!path.startsWith('/api/v1/') || path.startsWith('/api/v1/pair/')) return
        const context = contexts.get(request)
        if (context?.ingress.authorization === undefined) fail('TRUSTED_INGRESS_REQUIRED', 500, 'Trusted client authorization is missing.')
        const targetProject = path.includes(':project_id') ? param(request, 'project_id') : context.projectId
        const global = globalAccessRoute(path)
        for (const permission of routePermissions(request.method, path)) dependencies.pair.validateAuthority(context.ingress.authorization, permission, global ? undefined : targetProject)
        if (!global) { dependencies.store.getProject(targetProject); dependencies.runtime(targetProject) }
        if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) && !path.endsWith('/cancel')) {
          let agentId: string | undefined
          if (path.includes(':agent_id')) agentId = param(request, 'agent_id')
          else if (path.includes(':pending_message_id')) agentId = stringValue(dependencies.store.getPending(targetProject, param(request, 'pending_message_id')).agent_id)
          else if (path.includes(':context_item_id')) agentId = stringValue(dependencies.store.getContextItem(targetProject, param(request, 'context_item_id')).agent_id)
          else if (path.includes(':context_override_id')) agentId = stringValue(dependencies.store.getOverride(targetProject, param(request, 'context_override_id')).agent_id)
          else if (path === '/api/v1/calls') agentId = optionalText(body(request).agent_id, 'agent_id')
          else if (path === '/api/v1/context-overrides' || path.endsWith('/include')) agentId = text(body(request).agent_id, 'agent_id')
          if (agentId !== undefined) {
            const active = dependencies.store.activeRunAuthority(targetProject, agentId)
            if (active !== undefined && !sameRunAuthority(active, context.ingress.authorization)) fail('RUN_AUTHORITY_CONFLICT', 409, 'The active run has a different authorization source or scope.')
          }
          if (path.includes(':call_id') && (path.endsWith('/approve') || path.endsWith('/answer') || path.endsWith('/reject'))) {
            const callAuthority = dependencies.store.callAuthority(targetProject, param(request, 'call_id'))
            if (callAuthority !== undefined && !sameRunAuthority(callAuthority, context.ingress.authorization)) fail('RUN_AUTHORITY_CONFLICT', 409, 'This call has a different authorization source or scope.')
          }
        }
        if (path.startsWith('/api/v1/config') || path.endsWith('/audit')) reply.header('Cache-Control', 'no-store')
        contexts.set(request, { ...context, projectId: targetProject })
        rejectReservedFields(request.body)
      },
      handler: function(request, reply) {
        const authority = contexts.get(request)?.ingress.authorization
        if (authority !== undefined) for (const permission of routePermissions(request.method, path)) dependencies.pair.validateAuthority(authority, permission, globalAccessRoute(path) ? undefined : contexts.get(request)?.projectId)
        return authority === undefined ? handler.call(this, request, reply) : ExecutorClient.withAuthority(authority, () => handler.call(this, request, reply), contexts.get(request)?.projectId)
      },
      ...(bodySchema === null ? {} : { schema: { body: bodySchema } }) })
  }
  const page = (request: FastifyRequest): ReturnType<typeof pageOptions> => pageOptions(request, dependencies.config.current.config.snapshot)
  const storageStats = (): Document => {
    const retention = dependencies.config.current.config.historyRetention
    return dependencies.store.storageStats(retention.idempotencyResponseDays ?? 30, retention.attemptRequestDays ?? 30, retention.attemptRequestMinPerAgent ?? 100)
  }
  const project = (request: FastifyRequest): string => {
    const context = contexts.get(request)
    if (context === undefined) fail('TRUSTED_INGRESS_REQUIRED', 500, 'Trusted ingress is missing.')
    return context.projectId
  }
  const ingressCommand = (request: FastifyRequest, operation: string, payload: Json, missingCode: string): IngressCommand => {
    const context = contexts.get(request)
    if (context === undefined) fail('TRUSTED_INGRESS_REQUIRED', 500, 'Trusted ingress is missing.')
    const key = idempotencyKey(request, missingCode)
    return {
      clientId: context.ingress.clientId,
      key,
      operation,
      ...(context.ingress.authorization === undefined ? {} : { authorization: context.ingress.authorization }),
      digest: digest({ version: 'wire-request-v1', client_id: context.ingress.clientId, project_id: context.projectId, operation, payload })
    }
  }

  const requestAuthority = (request: FastifyRequest): RunAuthority => {
    const authority = contexts.get(request)?.ingress.authorization
    if (authority === undefined) fail('TRUSTED_INGRESS_REQUIRED', 500, 'Trusted client authorization is missing.')
    return authority
  }
  route('POST', '/api/v1/pair/start', (request, reply) => {
    const started = dependencies.pair.startPair(request.headers, localPairingRequest(request.socket.remoteAddress, request.headers))
    if (started.credential !== null) reply.header('Set-Cookie', dependencies.pair.cookie(started.credential, requestTls(request)))
    return { data: started.status }
  })
  route('POST', '/api/v1/pair/confirm', async request => ({ data: await dependencies.pair.confirmPair(request.headers, text(body(request).request_id, 'request_id', 128), dependencies.defaultProjectId) }))
  route('GET', '/api/v1/pair/status', (request, reply) => {
    const status = dependencies.pair.status(request.headers)
    if (status.status === 'active' && typeof request.headers.authorization === 'string') reply.header('Set-Cookie', dependencies.pair.cookie(dependencies.pair.credential(request.headers), requestTls(request)))
    return { data: status }
  })
  route('POST', '/api/v1/pair/logout', (request, reply) => { reply.header('Set-Cookie', dependencies.pair.cookie('', requestTls(request))); return { data: { forgotten: true } } })

  route('GET', '/health/live', () => ({ data: { status: 'live', instance_epoch: dependencies.events.instanceEpoch, ...componentSummary() } }))
  route('GET', '/health/ready', (_request, reply) => {
    const ready = dependencies.ready()
    // The identity fields repeat in the failure envelope on purpose. A manager distinguishing an
    // unhealthy Core from a foreign program on the configured port has only this response to work
    // from, and readiness failure is exactly when it needs the distinction: without the identity
    // in the 503 the two look alike, and offering a hard kill on that basis can terminate an
    // unrelated process. `pid` is what the endpoint-owner lookup verifies against.
    if (ready.mode !== 'full') return reply.status(503).send({ error: { code: 'RUNTIME_NOT_READY', message: 'Lens Core is not ready.', retryable: true, details: { blockers: ready.blockers, ...componentSummary() } } })
    return {
      data: {
        status: 'ready',
        ...componentSummary(),
        state_revision: String(dependencies.store.stateRevision()),
        metadata_revision: String(metadataRevision(dependencies)),
        config_digest: dependencies.config.current.digest,
        pair_digest: dependencies.pair.pairDigest,
        runtime_contract_digest: dependencies.runtime(dependencies.defaultProjectId).contractDigest(),
        pending_restart: dependencies.config.current.pendingRestart,
        access_contract: accessContract(dependencies)
      }
    }
  })
  /**
   * Graceful stop as a component control path rather than an OS signal, which is what an external
   * manager is expected to use on both Windows and macOS.
   *
   * Deliberately outside `/api/v1/`, so the `onRequest` hook applies neither the readiness gate
   * nor the pair whitelist: stopping a Core that is unready is the main case, and the caller is a
   * process manager, not a paired Lens client.
   *
   * That combination is also why the remote address is checked. `listen.host` may be a LAN
   * address, and an unauthenticated route that ends the process would then be a remote kill
   * switch reachable by anyone on the network.
   */
  route('POST', '/health/shutdown', (request, reply) => {
    requireLoopback(request)
    // Acknowledge first, tear down after the response has actually left the socket. The manager
    // observes Stopped by polling, so a dropped acknowledgement is indistinguishable from a Route
    // that does not exist, and the reported failure would send it to Force Kill instead.
    reply.raw.once('finish', () => { dependencies.requestShutdown() })
    return reply.status(202).send({ data: { status: 'stopping', ...componentSummary() } })
  })

  route('GET', '/api/v1/openapi.json', () => openapi(specs, dependencies.pair.cookieName))
  route('GET', '/api/v1/config', () => ({ data: { ...dependencies.config.document(), ...(dependencies.mcpDiscovery === undefined ? {} : { mcp_discovery: dependencies.mcpDiscovery }) }, meta: configMeta(dependencies) }))
  route('POST', '/api/v1/config/validate', (request) => {
    const source = text(body(request).content, 'content', 4 * 1024 * 1024)
    return { data: dependencies.config.validate(source) as unknown as Json }
  })
  route('PUT', '/api/v1/config', async (request) => {
    const input = body(request)
    await dependencies.config.replace(text(input.content, 'content', 4 * 1024 * 1024), text(input.expected_file_digest, 'expected_file_digest'), () => dependencies.pair.requireStrong(request.headers))
    return { data: { ...dependencies.config.document(), ...(dependencies.mcpDiscovery === undefined ? {} : { mcp_discovery: dependencies.mcpDiscovery }) }, meta: configMeta(dependencies) }
  })
  route('POST', '/api/v1/config/mcp-servers/:server_id/refresh', async (request) => {
    await dependencies.pair.requireStrong(request.headers)
    if (dependencies.refreshMcp === undefined) fail('MCP_SERVER_UNAVAILABLE', 503, 'MCP discovery refresh is unavailable.')
    const toolCount = await dependencies.refreshMcp(param(request, 'server_id'))
    return { data: { state: 'succeeded', tool_count: toolCount } }
  })
  route('GET', '/api/v1/config/model-catalogs/:provider_id', (request) => ({ data: providerModelCatalog(dependencies, param(request, 'provider_id')) }))
  route('POST', '/api/v1/config/model-catalogs/:provider_id/refresh', async (request, reply) => {
    const providerId = param(request, 'provider_id')
    const snapshot = dependencies.config.current
    if (!Object.hasOwn(snapshot.config.providers, providerId)) fail('PROVIDER_NOT_FOUND', 404, 'The Provider is not configured.')
    const provider = ownEntry(snapshot.config.providers, providerId)
    if (provider === undefined) fail('PROVIDER_NOT_FOUND', 404, 'The Provider is not configured.')
    const previous = dependencies.store.getProviderModelCatalog(providerId)
    const expectedRevision = previous === null ? null : Number(previous.revision)
    const modelIds = await listProviderModels(provider, clientSignal(request, reply))
    for (const permission of routePermissions(request.method, '/api/v1/config/model-catalogs/:provider_id/refresh')) {
      dependencies.pair.validateAuthority(requestAuthority(request), permission)
    }
    if (dependencies.config.current.digest !== snapshot.digest) fail('CONFIG_CONFLICT', 409, 'The configuration changed during Provider discovery.')
    dependencies.store.saveProviderModelCatalog(project(request), providerId, provider.adapter, snapshot.digest, modelIds, expectedRevision)
    return { data: providerModelCatalog(dependencies, providerId) }
  })
  route('GET', '/api/v1/config/model-catalogs/:provider_id/community', (request) => ({ data: communityModelCatalog(dependencies, param(request, 'provider_id')) }))
  route('POST', '/api/v1/config/model-catalogs/:provider_id/community/refresh', async (request, reply) => {
    const providerId = param(request, 'provider_id'), sourceProviderId = text(body(request).source_provider_id, 'source_provider_id', 128)
    const snapshot = dependencies.config.current
    if (!Object.hasOwn(snapshot.config.providers, providerId)) fail('PROVIDER_NOT_FOUND', 404, 'The Provider is not configured.')
    const previous = dependencies.store.getCommunityModelCatalog(providerId)
    const expectedRevision = previous === null ? null : Number(previous.revision)
    const models = await readCommunityModelCatalog(sourceProviderId, clientSignal(request, reply))
    for (const permission of routePermissions(request.method, '/api/v1/config/model-catalogs/:provider_id/community/refresh')) {
      dependencies.pair.validateAuthority(requestAuthority(request), permission)
    }
    if (dependencies.config.current.digest !== snapshot.digest) fail('CONFIG_CONFLICT', 409, 'The configuration changed during catalog discovery.')
    dependencies.store.saveCommunityModelCatalog(project(request), providerId, sourceProviderId, snapshot.digest, models, expectedRevision)
    return { data: communityModelCatalog(dependencies, providerId) }
  })
  route('GET', '/api/v1/access', (request) => {
    const authority = requestAuthority(request)
    return { data: { client_id: authority.clientId, strong_trust: contexts.get(request)?.ingress.strongTrust === true, permissions: authority.permissions, project_ids: authority.projectIds, auth_epoch: authority.authEpoch, policy_revision: authority.policyRevision } }
  })
  route('GET', '/api/v1/config/files', async () => ({ data: [{ id: 'lens', format: 'jsonc' }, { id: 'pair', format: 'json' }, ...(await files().list()).map(id => ({ id, format: id.endsWith('jsonc') ? 'jsonc' : 'json' }))] }))
  route('GET', '/api/v1/config/files/:file_id', async (request) => {
    const fileId = param(request, 'file_id')
    if (fileId === 'lens') return { data: dependencies.config.document() }
    if (fileId === 'pair') return { data: await dependencies.pair.document() }
    return { data: await files().document(fileId) }
  })
  route('PUT', '/api/v1/config/files/:file_id', async (request) => {
    const input = body(request)
    const source = text(input.content, 'content', 4 * 1024 * 1024)
    const expected = text(input.expected_file_digest, 'expected_file_digest')
    const fileId = param(request, 'file_id')
    if (fileId === 'lens') {
      await dependencies.config.replace(source, expected, () => dependencies.pair.requireStrong(request.headers))
      return { data: dependencies.config.document() }
    }
    if (fileId === 'pair') {
      await dependencies.pair.replace(source, expected, request.headers)
      return { data: { saved: true } }
    }
    await files().replace(fileId, source, expected, async () => {
      await dependencies.pair.requireStrong(request.headers)
      await dependencies.pair.requireStrong(request.headers, 'pair.manage')
    })
    return { data: await files().document(fileId) }
  })
  route('GET', '/api/v1/config/options', (request) => ({ data: configOptions(dependencies, project(request), requestAuthority(request)) }))
  route('GET', '/api/v1/capabilities', (request) => {
    // 02A: Page<CapabilityCatalogEntry>. A bare array shares no shape with that, so a client
    // reading `items` got undefined and `items.length` threw during render. The catalog is not
    // paginated in practice, so the envelope reports the whole set in one page.
    return { data: wholePage(dependencies.runtime(project(request)).registry.catalog(), dependencies) }
  })
  route('GET', '/api/v1/capabilities/:capability_id', (request) => ({ data: dependencies.runtime(project(request)).registry.get(param(request, 'capability_id')) }))

  async function projectExecutorOperation<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation() }
    catch (error) {
      if (error instanceof ExecutorCallError) {
        if ([7, 16].includes(error.grpcCode)) fail('EXECUTOR_ACCESS_DENIED', 403, 'Executor denied access. Check Core approval, directory authorization and whether this operation is allowed before retrying.')
        if ([3, 5].includes(error.grpcCode)) fail('EXECUTOR_PATH_INVALID', 400, 'Executor could not browse the requested server directory.')
        fail('EXECUTOR_UNAVAILABLE', 503, 'Executor is unavailable.')
      }
      throw error
    }
  }
  route('GET', '/api/v1/projects', (request) => {
    const listed = dependencies.store.listProjects(page(request), archiveMode(request))
    const authority = requestAuthority(request)
    return { data: { ...listed, items: listed.items.filter(item => authorityAllows(authority, 'project.read', stringValue(item.id))) } }
  })
  const endpoint = (value: unknown): ExecutorClient => {
    const selected = executorId(value)
    if (dependencies.executorRouter) return dependencies.executorRouter.endpoint(selected)
    if (selected === 'remote') return dependencies.executor
    if (selected !== 'local') fail('EXECUTOR_NOT_CONFIGURED', 409, 'Executor is not configured.')
    if (!dependencies.localExecutor) fail('LOCAL_EXECUTOR_NOT_CONFIGURED', 409, 'Local Executor is not configured.')
    return dependencies.localExecutor
  }
  route('GET', '/api/v1/executors', () => {
    const config = dependencies.config.current.config
    const entries = [
      { executor_id: 'remote', name: config.executor.sharedFilesystem === true && !dependencies.localExecutor ? 'This computer' : 'Primary Executor', is_local: config.executor.sharedFilesystem === true && !dependencies.localExecutor, default_workspace_path: config.executor.sharedFilesystem === true ? resolve(dirname(dependencies.config.path), '../workspace') : null },
      ...(dependencies.localExecutor ? [{ executor_id: 'local', name: 'This computer', is_local: true, default_workspace_path: resolve(dirname(dependencies.config.path), '../workspace') }] : []),
      ...Object.entries(config.executors ?? {}).map(([id, value]) => ({ executor_id: id, name: value.name, is_local: false, default_workspace_path: null }))
    ]
    return { data: { items: entries } }
  })
  route('GET', '/api/v1/projects/browse', async (request, reply) => ({ data: await projectExecutorOperation(() => endpoint(query(request).executor_id).browse(optionalText(query(request).path, 'path') ?? '.', clientSignal(request, reply))) }))
  route('POST', '/api/v1/projects/browse/open', async (request, reply) => ({ data: await endpoint(body(request).executor_id).open(paths(body(request).workspace_paths), text(body(request).path, 'path'), clientSignal(request, reply)) }))
  route('POST', '/api/v1/projects/choose-folder', async (request, reply) => {
    const selected = executorId(body(request).executor_id)
    const isLocal = selected === 'local' ? dependencies.localExecutor !== undefined : selected === 'remote' && dependencies.config.current.config.executor.sharedFilesystem === true && !dependencies.localExecutor
    if (!isLocal) fail('NATIVE_FOLDER_PICKER_LOCAL_ONLY', 400, 'Native folder selection is only available on this computer. Enter a remote folder path manually.')
    return { data: await projectExecutorOperation(() => endpoint(selected).chooseFolder(optionalText(body(request).initial_path, 'initial_path'), clientSignal(request, reply))) }
  })
  route('POST', '/api/v1/projects', async (request, reply) => {
    const input = body(request)
    const workspacePaths = paths(input.workspace_paths ?? input.paths)
    const selected = executorId(input.executor_id)
    const worktreeCallId = optionalText(input.worktree_call_id, 'worktree_call_id')
    const sourceProjectId = project(request)
    if (worktreeCallId !== undefined) {
      dependencies.pair.validateAuthority(requestAuthority(request), 'project.write', sourceProjectId)
      const origin = dependencies.store.getGitWorktree(sourceProjectId, worktreeCallId)
      if (input.create_if_missing === true || workspacePaths.length !== 1 || origin.path !== workspacePaths[0] || origin.executor_id !== selected) {
        fail('WORKTREE_PROJECT_CONFLICT', 409, 'The Project must use the registered Worktree and Executor.')
      }
    }
    const validation = await validateWorkspacePaths({ executor: endpoint(selected) }, workspacePaths, input.create_if_missing === true)
    dependencies.pair.validateAuthority(requestAuthority(request), 'project.create')
    if (worktreeCallId !== undefined) dependencies.pair.validateAuthority(requestAuthority(request), 'project.write', sourceProjectId)
    return reply.status(201).send({ data: dependencies.store.createProject(text(input.name, 'name', 256), validatedWorkspacePaths(validation), selected,
      worktreeCallId === undefined ? undefined : { projectId: sourceProjectId, callId: worktreeCallId }) })
  })
  route('GET', '/api/v1/projects/:project_id', (request) => ({ data: dependencies.store.projectDetail(param(request, 'project_id')) }))
  route('GET', '/api/v1/projects/:project_id/worktrees', (request) => ({ data: dependencies.store.listGitWorktrees(param(request, 'project_id'), page(request)) }))
  route('GET', '/api/v1/projects/:project_id/worktrees/:call_id', (request) => ({ data: dependencies.store.getGitWorktree(param(request, 'project_id'), param(request, 'call_id')) }))
  route('GET', '/api/v1/projects/:project_id/worktrees/:call_id/status', async (request, reply) => {
    const projectId = param(request, 'project_id'), callId = param(request, 'call_id')
    const binding = (): { readonly workspaceId: string; readonly roots: readonly string[]; readonly executorId: string; readonly path: string } => {
      const worktree = dependencies.store.getGitWorktree(projectId, callId)
      const workspaceId = stringValue(worktree.source_workspace_id)
      const source = dependencies.store.getWorkspace(projectId, workspaceId)
      const destination = dependencies.store.getWorkspace(projectId, stringValue(worktree.target_workspace_id))
      const sourceRoot = stringValue(worktree.source_root), targetRoot = stringValue(worktree.target_root), executorId = stringValue(worktree.executor_id)
      if (worktree.state !== 'created' || source.executor_id !== executorId || destination.executor_id !== executorId
        || !Array.isArray(source.paths) || !source.paths.includes(sourceRoot)
        || !Array.isArray(destination.paths) || !destination.paths.includes(targetRoot)) {
        fail('WORKTREE_BINDING_CHANGED', 409, 'The registered Workspace roots or Executor have changed.')
      }
      return { workspaceId, roots: [sourceRoot, targetRoot], executorId, path: stringValue(worktree.path) }
    }
    const selected = binding()
    const status = await projectExecutorOperation(() => endpoint(selected.executorId).getWorktreeStatus(projectId, selected.workspaceId, selected.roots, selected.path, clientSignal(request, reply)))
    binding()
    return { data: status }
  })
  route('PATCH', '/api/v1/projects/:project_id', (request) => ({ data: dependencies.store.updateProject(param(request, 'project_id'), expectedRevision(body(request).expected_revision), text(body(request).name, 'name', 256), body(request).max_subagent_depth === undefined ? undefined : integer(body(request).max_subagent_depth, 'max_subagent_depth')) }))
  route('GET', '/api/v1/projects/:project_id/skills', async (request) => {
    const projectId = param(request, 'project_id')
    const runtime = dependencies.runtime(projectId)
    await runtime.ensureSkills(true)
    return { data: projectSkills(dependencies, projectId) }
  })
  route('PUT', '/api/v1/projects/:project_id/skills', async (request) => {
    const projectId = param(request, 'project_id')
    const value = body(request).disabled_skill_ids
    if (!Array.isArray(value)) fail('INVALID_INPUT', 400, 'disabled_skill_ids must be an array.')
    const ids = value.map(entry => text(entry, 'disabled_skill_ids'))
    const runtime = dependencies.runtime(projectId)
    const previous = runtime.capabilitiesDigest()
    dependencies.store.replaceDisabledSkills(projectId, expectedRevision(body(request).expected_project_revision), ids)
    await runtime.ensureSkills(true)
    const current = runtime.capabilitiesDigest()
    if (current !== previous) dependencies.events.emit(projectId, dependencies.store.stateRevision(), 'runtime.notice',
      { code: 'snapshot_required', component: 'capabilities', project_capabilities_digest: current })
    return { data: projectSkills(dependencies, projectId) }
  })
  route('POST', '/api/v1/projects/:project_id/archive', (request) => ({ data: dependencies.store.archiveProject(param(request, 'project_id'), expectedRevision(body(request).expected_revision), true) }))
  route('POST', '/api/v1/projects/:project_id/restore', (request) => ({ data: dependencies.store.archiveProject(param(request, 'project_id'), expectedRevision(body(request).expected_revision), false) }))
  route('GET', '/api/v1/projects/:project_id/workspaces', (request) => ({ data: wholePage(dependencies.store.listWorkspaces(param(request, 'project_id')), dependencies) }))
  route('POST', '/api/v1/projects/:project_id/workspaces', async (request, reply) => {
    const projectId = param(request, 'project_id')
    const input = body(request)
    const workspacePaths = paths(input.paths)
    const selected = executorId(input.executor_id)
    const validation = await validateWorkspacePaths({ executor: endpoint(selected) }, workspacePaths, input.create_if_missing === true)
    dependencies.pair.validateAuthority(requestAuthority(request), 'project.write', projectId)
    const workspace = dependencies.store.createWorkspace(projectId, text(input.name, 'name', 256), validatedWorkspacePaths(validation), input.is_default === true, selected)
    dependencies.refreshProject(projectId)
    return reply.status(201).send({ data: workspace })
  })
  route('GET', '/api/v1/projects/:project_id/workspaces/:workspace_id', (request) => ({ data: dependencies.store.getWorkspace(param(request, 'project_id'), param(request, 'workspace_id')) }))
  route('GET', '/api/v1/projects/:project_id/workspaces/:workspace_id/shells', async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const projectId = param(request, 'project_id')
    const workspaceId = param(request, 'workspace_id')
    const workspace = dependencies.store.getWorkspace(projectId, workspaceId)
    const workspacePaths = Array.isArray(workspace.paths) ? workspace.paths.filter((entry): entry is string => typeof entry === 'string') : []
    const executor = dependencies.executorRouter?.workspace(projectId, workspaceId) ?? dependencies.executor
    return { data: await projectExecutorOperation(() => executor.listShells(projectId, workspaceId, workspacePaths, clientSignal(request, reply))) }
  })
  route('PATCH', '/api/v1/projects/:project_id/workspaces/:workspace_id', async (request) => {
    const projectId = param(request, 'project_id')
    const input = body(request)
    const workspacePaths = paths(input.paths)
    const existing = dependencies.store.getWorkspace(projectId, param(request, 'workspace_id'))
    if (input.executor_id !== undefined && input.executor_id !== existing.executor_id) fail('WORKSPACE_EXECUTOR_IMMUTABLE', 409, 'Create another Workspace to change execution endpoint.')
    const validation = await validateWorkspacePaths({ executor: endpoint(existing.executor_id) }, workspacePaths, input.create_if_missing === true)
    dependencies.pair.validateAuthority(requestAuthority(request), 'project.write', projectId)
    const workspace = dependencies.store.updateWorkspace(projectId, param(request, 'workspace_id'), expectedRevision(input.expected_revision), text(input.name, 'name', 256), validatedWorkspacePaths(validation), input.is_default === true)
    dependencies.refreshProject(projectId)
    return { data: workspace }
  })
  route('DELETE', '/api/v1/projects/:project_id/workspaces/:workspace_id', (request) => {
    const projectId = param(request, 'project_id')
    dependencies.store.deleteWorkspace(projectId, param(request, 'workspace_id'), queryRevision(request))
    dependencies.refreshProject(projectId)
    return { data: { ok: true } }
  })
  route('GET', '/api/v1/projects/:project_id/tasks', (request) => ({ data: dependencies.store.listTasks(param(request, 'project_id'), page(request), query(request).archived === 'all') }))
  route('POST', '/api/v1/projects/:project_id/tasks', (request, reply) => reply.status(201).send({ data: dependencies.store.createTask(param(request, 'project_id'), text(body(request).title, 'title', 256)) }))

  route('GET', '/api/v1/tasks', (request) => ({ data: dependencies.store.listAllTasks(project(request), page(request), query(request).archived === 'all') }))
  route('POST', '/api/v1/tasks', (request, reply) => reply.status(201).send({ data: dependencies.store.createTask(project(request), text(body(request).title, 'title', 256)) }))
  route('GET', '/api/v1/tasks/:task_id', (request) => ({ data: dependencies.store.taskDetail(project(request), param(request, 'task_id')) }))
  route('GET', '/api/v1/tasks/:task_id/audit', async (request) => {
    const projectId = project(request)
    const taskId = param(request, 'task_id')
    dependencies.store.getTask(projectId, taskId)
    const options = page(request)
    const source = optionalText(query(request).source, 'source') ?? 'core'
    if (source !== 'core' && source !== 'executor') fail('AUDIT_SOURCE_INVALID', 400, 'Audit source must be core or executor.')
    if (source === 'executor') {
      try { return { data: await endpoint(query(request).executor_id).taskAudit(projectId, taskId, options.limit, options.cursor) } }
      catch (error) {
        if (error instanceof ExecutorCallError) {
          if (error.grpcCode === GrpcStatus.INVALID_ARGUMENT) fail('AUDIT_CURSOR_INVALID', 400, 'Executor rejected the audit query or cursor.')
          if (error.grpcCode === GrpcStatus.FAILED_PRECONDITION) fail('AUDIT_CURSOR_STALE', 409, 'Executor audit cursor is stale.')
          if ([7, 16].includes(error.grpcCode)) fail('EXECUTOR_AUDIT_FORBIDDEN', 403, 'Executor refused the audit query.')
          if (error.grpcCode === GrpcStatus.DATA_LOSS) fail('AUDIT_INTEGRITY_ERROR', 503, 'Executor audit integrity check failed.')
          if (error.grpcCode === GrpcStatus.RESOURCE_EXHAUSTED) fail('AUDIT_QUERY_LIMIT', 503, 'Executor audit query exceeded its scan or response limits.')
          if (error.grpcCode === GrpcStatus.UNIMPLEMENTED) fail('EXECUTOR_AUDIT_UNSUPPORTED', 503, 'Executor does not support audit queries; deploy a matching protocol version.')
        }
        if (error instanceof LensError) throw error
        fail('EXECUTOR_AUDIT_UNAVAILABLE', 503, 'Executor audit storage or transport is unavailable.')
      }
    }
    if (dependencies.taskAudit === undefined) fail('AUDIT_UNAVAILABLE', 503, 'Task audit storage is not configured.')
    return { data: await dependencies.taskAudit.query(projectId, taskId, options.limit, options.cursor) }
  })
  route('PATCH', '/api/v1/tasks/:task_id', (request) => ({ data: dependencies.store.updateTask(project(request), param(request, 'task_id'), expectedRevision(body(request).expected_revision), text(body(request).title, 'title', 256)) }))
  route('POST', '/api/v1/tasks/:task_id/archive', (request) => ({ data: dependencies.store.archiveTask(project(request), param(request, 'task_id'), expectedRevision(body(request).expected_revision), true) }))
  route('POST', '/api/v1/tasks/:task_id/restore', (request) => ({ data: dependencies.store.archiveTask(project(request), param(request, 'task_id'), expectedRevision(body(request).expected_revision), false) }))
  route('DELETE', '/api/v1/tasks/:task_id', async (request) => {
    const purged = await commitPurge(dependencies.executorRouter ?? dependencies.executor, stateId => {
      dependencies.pair.validateAuthority(requestAuthority(request), 'project.write', project(request))
      return dependencies.store.deleteTask(project(request), param(request, 'task_id'), queryRevision(request), stateId)
    })
    if (typeof purged.cleanup_id === 'string') {
      await applyPurge(project(request), dependencies.store, dependencies.artifacts, dependencies.executorRouter ?? dependencies.executor, purged.cleanup_id)
    }
    return { data: { ok: true } }
  })
  route('GET', '/api/v1/tasks/:task_id/sessions', (request) => ({ data: dependencies.store.listSessions(project(request), param(request, 'task_id'), page(request), query(request).archived === 'all') }))
  route('POST', '/api/v1/tasks/:task_id/sessions', async (request, reply) => {
    const projectId = project(request)
    const taskId = param(request, 'task_id')
    const input = body(request)
    const title = text(input.title, 'title', 256)
    const defaults = await agentDefaults(dependencies, projectId, 'agent', input)
    const requestedPrompt = input.initial_prompt === '' ? '' : optionalText(input.initial_prompt, 'initial_prompt')
    const configuredPrompt = dependencies.config.current.config.userPrompts?.initial
    const selectedPrompt = requestedPrompt ?? configuredPrompt?.content
    const initialPrompt = selectedPrompt === '' ? undefined : selectedPrompt
    const initialMessage = optionalText(input.initial_message, 'initial_message')
    const payload = {
      task_id: taskId,
      title,
      model: defaults.model,
      model_reasoning_effort: defaults.modelReasoningEffort,
      policy_preset: defaults.policyPreset,
      initial_prompt: requestedPrompt ?? null,
      initial_message: initialMessage ?? null,
      agent_name: optionalText(input.agent_name, 'agent_name', 256) ?? title
    }
    const command = ingressCommand(request, 'session.create', payload, 'SESSION_REQUEST_KEY_REQUIRED')
    const created = dependencies.store.createSessionWithAgent(projectId, {
      taskId,
      title,
      agentName: optionalText(input.agent_name, 'agent_name', 256) ?? title,
      ...defaults,
      ...(initialPrompt === undefined ? {} : { initialPrompt }),
      ...(initialPrompt === undefined ? {} : requestedPrompt === undefined && configuredPrompt !== undefined
        ? { initialPromptSource: 'config' as const, initialPromptVersion: configuredPrompt.version }
        : { initialPromptSource: 'request' as const }),
      ...(initialMessage === undefined ? {} : { initialMessage }),
      ingress: command
    })
    const agent = jsonObject(created.agent) ? created.agent : null
    if (agent !== null && typeof agent.id === 'string' && created.run !== null) dependencies.runtime(projectId).agents.wake(projectId, agent.id)
    return reply.status(201).send({ data: created })
  })
  route('GET', '/api/v1/tasks/:task_id/agents', (request) => ({ data: wholePage(dependencies.store.listAgents(project(request), 'task_id', param(request, 'task_id')), dependencies) }))
  route('POST', '/api/v1/tasks/:task_id/agents', async (request, reply) => reply.status(201).send({ data: await createAgent(dependencies, project(request), param(request, 'task_id'), body(request)) }))

  route('GET', '/api/v1/sessions/:session_id', (request) => ({ data: dependencies.store.sessionDetail(project(request), param(request, 'session_id')) }))
  route('PATCH', '/api/v1/sessions/:session_id', (request) => ({ data: dependencies.store.updateSession(project(request), param(request, 'session_id'), expectedRevision(body(request).expected_revision), text(body(request).title, 'title', 256)) }))
  route('POST', '/api/v1/sessions/:session_id/archive', (request) => ({ data: dependencies.store.archiveSession(project(request), param(request, 'session_id'), expectedRevision(body(request).expected_revision), true) }))
  route('POST', '/api/v1/sessions/:session_id/restore', (request) => ({ data: dependencies.store.archiveSession(project(request), param(request, 'session_id'), expectedRevision(body(request).expected_revision), false) }))
  route('GET', '/api/v1/sessions/:session_id/snapshot', (request) => ({ data: dependencies.store.sessionSnapshot(project(request), param(request, 'session_id')) }))
  route('GET', '/api/v1/sessions/:session_id/timeline', (request) => ({ data: dependencies.store.sessionTimeline(project(request), param(request, 'session_id'), page(request)) }))
  route('GET', '/api/v1/sessions/:session_id/agents', (request) => ({ data: wholePage(dependencies.store.listAgents(project(request), 'session_id', param(request, 'session_id')), dependencies) }))
  route('POST', '/api/v1/sessions/:session_id/agents', async (request, reply) => {
    const session = dependencies.store.getSession(project(request), param(request, 'session_id'))
    return reply.status(201).send({ data: await createAgent(dependencies, project(request), stringValue(session.task_id), { ...body(request), session_id: session.id }) })
  })

  route('GET', '/api/v1/agents/:agent_id', (request) => ({ data: dependencies.store.agentDetail(project(request), param(request, 'agent_id')) }))
  route('PATCH', '/api/v1/agents/:agent_id', (request) => {
    const input = body(request)
    const current = dependencies.store.getAgent(project(request), param(request, 'agent_id'))
    const model = optionalText(input.model_reference, 'model_reference') ?? stringValue(current.model)
    const effort = optionalText(input.model_reasoning_effort, 'model_reasoning_effort') ?? stringValue(current.model_reasoning_effort)
    dependencies.models.resolve(model)
    resolveReasoningEffort(dependencies.config.current.config, model, effort)
    const preset = optionalText(input.policy_preset, 'policy_preset') ?? stringValue(current.policy_preset)
    if (!Object.hasOwn(dependencies.config.current.config.policyPresets, preset)) fail('POLICY_PRESET_MISSING', 409, 'The selected Policy preset does not exist.')
    return { data: dependencies.store.updateAgent(project(request), param(request, 'agent_id'), expectedRevision(input.expected_revision), {
      name: optionalText(input.name, 'name', 256) ?? stringValue(current.name),
      model,
      modelReasoningEffort: effort,
      policyPreset: preset
    }) }
  })
  route('POST', '/api/v1/agents/:agent_id/messages', (request, reply) => {
    const agentId = param(request, 'agent_id')
    const content = text(body(request).text, 'text')
    const command = ingressCommand(request, 'message.create', { agent_id: agentId, content }, 'MESSAGE_REQUEST_KEY_REQUIRED')
    const created = dependencies.store.enqueueMessage(project(request), agentId, content, undefined, command)
    dependencies.runtime(project(request)).agents.wake(project(request), agentId)
    return reply.status(202).send({ data: created })
  })
  route('GET', '/api/v1/agents/:agent_id/side-questions', (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return { data: dependencies.store.listSideQuestions(project(request), param(request, 'agent_id')) }
  })
  route('POST', '/api/v1/agents/:agent_id/side-questions', (request, reply) => {
    const projectId = project(request)
    const agentId = param(request, 'agent_id')
    const question = text(body(request).text, 'text')
    const command = ingressCommand(request, 'side_question.create', { agent_id: agentId, question }, 'SIDE_QUESTION_REQUEST_KEY_REQUIRED')
    const replay = dependencies.store.ingressReplay(command)
    if (replay === null) {
      const source = dependencies.store.getAgent(projectId, agentId)
      const model = stringValue(source.model)
      dependencies.models.resolve(model)
      resolveReasoningEffort(dependencies.config.current.config, model, stringValue(source.model_reasoning_effort))
    }
    const created = replay ?? dependencies.store.createSideQuestion(projectId, agentId, question, command)
    dependencies.runtime(projectId).agents.wake(projectId, stringValue(created.agent_id))
    return reply.status(201).send({ data: created })
  })
  route('POST', '/api/v1/agents/:agent_id/side-questions/:side_agent_id/include', (request, reply) => {
    const projectId = project(request)
    const agentId = param(request, 'agent_id')
    const sideAgentId = param(request, 'side_agent_id')
    const command = ingressCommand(request, 'side_question.include', { agent_id: agentId, side_agent_id: sideAgentId }, 'SIDE_QUESTION_INCLUDE_KEY_REQUIRED')
    const created = dependencies.store.includeSideQuestion(projectId, agentId, sideAgentId, command)
    dependencies.runtime(projectId).agents.wake(projectId, agentId)
    return reply.status(202).send({ data: created })
  })
  route('POST', '/api/v1/agents/:agent_id/cancel', (request) => {
    dependencies.runtime(project(request)).agents.cancel(project(request), param(request, 'agent_id'))
    return { data: { ok: true } }
  })
  route('POST', '/api/v1/agents/:agent_id/retry', (request, reply) => {
    const agentId = param(request, 'agent_id')
    const input = request.body === undefined ? {} : body(request)
    const expected = input.failed_run_id === undefined && input.expected_failed_run_revision === undefined ? undefined
      : { id: text(input.failed_run_id, 'failed_run_id'), revision: expectedRevision(input.expected_failed_run_revision) }
    const run = dependencies.store.retryAgent(project(request), agentId, requestAuthority(request), expected)
    dependencies.runtime(project(request)).agents.wake(project(request), agentId)
    return reply.status(202).send({ data: run })
  })
  route('GET', '/api/v1/messages/:message_id', (request) => ({ data: dependencies.store.getMessage(project(request), param(request, 'message_id')) }))
  route('GET', '/api/v1/pending-messages/:pending_message_id', (request) => ({ data: dependencies.store.getPending(project(request), param(request, 'pending_message_id')) }))
  route('GET', '/api/v1/agents/:agent_id/pending-messages', (request) => ({ data: dependencies.store.listPending(project(request), param(request, 'agent_id'), page(request)) }))
  route('PATCH', '/api/v1/pending-messages/:pending_message_id', (request) => ({ data: dependencies.store.updatePending(project(request), param(request, 'pending_message_id'), expectedRevision(body(request).expected_revision), text(body(request).text, 'text')) }))
  route('DELETE', '/api/v1/pending-messages/:pending_message_id', (request) => {
    dependencies.store.deletePending(project(request), param(request, 'pending_message_id'), queryRevision(request))
    return { data: { ok: true } }
  })
  route('POST', '/api/v1/agents/:agent_id/pending-messages/reorder', (request) => ({ data: dependencies.store.reorderPending(project(request), param(request, 'agent_id'), strings(body(request).ids, 'ids')) }))

  route('GET', '/api/v1/agents/:agent_id/plan', (request) => {
    const agentId = param(request, 'agent_id')
    const todo = dependencies.store.getTodo(project(request), agentId)
    if (todo === null) return { data: { agent_id: agentId, items: [], revision: 0, updated_at: null } }
    return { data: { ...todo, items: (todo.items as readonly Document[]).map(({ content, status }) => ({ step: content, status })) } }
  })
  route('GET', '/api/v1/agents/:agent_id/capabilities', (request) => {
    const projectId = project(request), agentId = param(request, 'agent_id')
    const registry = dependencies.runtime(projectId).registry
    const attempt = dependencies.store.activeAttemptCapabilities(projectId, agentId)
    return { data: dependencies.store.listCapabilities(projectId, agentId).map(assignment => {
      const capabilityId = stringValue(assignment.capability_id)
      const definition = registry.find(capabilityId)
      return { ...assignment, discovered: definition !== undefined, available: definition !== undefined && registry.available(capabilityId),
        load_mode: definition?.loadMode ?? null, in_current_attempt: attempt === null ? null : attempt.capabilityIds.includes(capabilityId),
        current_attempt_id: attempt?.attemptId ?? null }
    }) }
  })
  route('POST', '/api/v1/agents/:agent_id/capabilities/refresh', async (request) => {
    const projectId = project(request)
    await dependencies.runtime(projectId).ensureSkills()
    return { data: refreshCapabilities(dependencies, projectId, param(request, 'agent_id')) }
  })
  route('POST', '/api/v1/agents/:agent_id/capabilities/load', (request) => ({ data: dependencies.store.setCapabilityLoaded(project(request), param(request, 'agent_id'), text(body(request).capability_id, 'capability_id'), true) }))
  route('POST', '/api/v1/agents/:agent_id/capabilities/unload', (request) => ({ data: dependencies.store.setCapabilityLoaded(project(request), param(request, 'agent_id'), text(body(request).capability_id, 'capability_id'), false) }))
  route('GET', '/api/v1/agents/:agent_id/capabilities/:capability_id', (request) => ({ data: { assignment: dependencies.store.getCapabilityAssignment(project(request), param(request, 'agent_id'), param(request, 'capability_id')), definition: dependencies.runtime(project(request)).registry.get(param(request, 'capability_id')) } }))

  route('GET', '/api/v1/agents/:agent_id/runs', (request) => ({ data: dependencies.store.listRuns(project(request), param(request, 'agent_id'), page(request)) }))
  route('GET', '/api/v1/runs/:run_id', (request) => ({ data: dependencies.store.runDetail(project(request), param(request, 'run_id')) }))
  route('GET', '/api/v1/runs/:run_id/steps', (request) => ({ data: dependencies.store.listSteps(project(request), param(request, 'run_id'), page(request)) }))
  route('GET', '/api/v1/runs/:run_id/timeline', (request) => ({ data: dependencies.store.runTimeline(project(request), param(request, 'run_id'), page(request)) }))
  route('GET', '/api/v1/steps/:step_id', (request) => ({ data: dependencies.store.getStep(project(request), param(request, 'step_id')) }))
  route('GET', '/api/v1/steps/:step_id/output', (request) => ({ data: dependencies.store.stepOutput(project(request), param(request, 'step_id')) }))
  route('GET', '/api/v1/steps/:step_id/goal', (request) => {
    const runId = stringValue(dependencies.store.getStep(project(request), param(request, 'step_id')).run_id)
    return { data: dependencies.store.getRunGoal(project(request), runId) }
  })
  route('GET', '/api/v1/agents/:agent_id/cache-usage', (request) => ({ data: dependencies.store.cacheUsage(project(request), param(request, 'agent_id')) }))
  route('GET', '/api/v1/agents/:agent_id/model-attempts', (request) => ({ data: dependencies.store.listAttempts(project(request), 'agent_id', param(request, 'agent_id'), page(request)) }))
  route('GET', '/api/v1/steps/:step_id/model-attempts', (request) => ({ data: dependencies.store.listAttempts(project(request), 'step_id', param(request, 'step_id'), page(request)) }))
  route('GET', '/api/v1/model-attempts/:attempt_id', (request) => ({ data: dependencies.store.getAttempt(project(request), param(request, 'attempt_id')) }))
  route('GET', '/api/v1/steps/:step_id/partitions', (request) => ({ data: dependencies.store.listPartitions(project(request), param(request, 'step_id'), page(request)) }))
  route('GET', '/api/v1/steps/:step_id/calls', (request) => ({ data: dependencies.store.listCalls(project(request), page(request), { stepId: param(request, 'step_id') }) }))

  route('GET', '/api/v1/agents/:agent_id/context', (request) => ({ data: dependencies.store.listContext(project(request), param(request, 'agent_id'), page(request), pageDirection(request)) }))
  route('GET', '/api/v1/context/:context_item_id', (request) => ({ data: dependencies.store.getContextItem(project(request), param(request, 'context_item_id')) }))
  route('PATCH', '/api/v1/context/:context_item_id', (request) => ({ data: dependencies.store.updateContextItem(project(request), param(request, 'context_item_id'), expectedRevision(body(request).expected_revision), text(body(request).body_text, 'body_text')) }))
  route('GET', '/api/v1/agents/:agent_id/context/override-targets', (request) => ({ data: dependencies.store.contextSource(project(request), param(request, 'agent_id')).items }))
  route('GET', '/api/v1/agents/:agent_id/context-overrides', (request) => ({ data: dependencies.store.listOverrides(project(request), param(request, 'agent_id'), page(request)) }))
  route('POST', '/api/v1/context-overrides', (request, reply) => reply.status(201).send({ data: dependencies.store.createOverride(project(request), text(body(request).agent_id, 'agent_id'), text(body(request).target_kind, 'target_kind'), text(body(request).target_id, 'target_id'), text(body(request).instructions, 'instructions'), body(request).expected_context_revision === undefined ? undefined : expectedRevision(body(request).expected_context_revision)) }))
  route('GET', '/api/v1/context-overrides/:context_override_id', (request) => ({ data: dependencies.store.getOverride(project(request), param(request, 'context_override_id')) }))
  route('PUT', '/api/v1/context-overrides/:context_override_id', (request) => ({ data: dependencies.store.updateOverride(project(request), param(request, 'context_override_id'), expectedRevision(body(request).expected_revision), text(body(request).instructions, 'instructions')) }))
  route('DELETE', '/api/v1/context-overrides/:context_override_id', (request) => {
    dependencies.store.deleteOverride(project(request), param(request, 'context_override_id'), queryRevision(request))
    return { data: { ok: true } }
  })
  route('POST', '/api/v1/agents/:agent_id/context/visibility', (request) => ({ data: dependencies.store.setContextVisibility(project(request), param(request, 'agent_id'), strings(body(request).turn_group_ids, 'turn_group_ids'), body(request).visible === true, expectedRevision(body(request).expected_context_revision)) }))
  route('POST', '/api/v1/agents/:agent_id/context/reorder', (request) => ({ data: dependencies.store.reorderContext(project(request), param(request, 'agent_id'), strings(body(request).ordered_turn_group_ids, 'ordered_turn_group_ids'), expectedRevision(body(request).expected_context_revision)) }))
  route('POST', '/api/v1/agents/:agent_id/context/projection/reset', (request) => ({ data: dependencies.store.resetProjection(
    project(request),
    param(request, 'agent_id'),
    expectedRevision(body(request).expected_context_revision),
    body(request).stages === undefined ? undefined : strings(body(request).stages, 'stages')
  ) }))
  route('POST', '/api/v1/agents/:agent_id/context/preview', (request) => {
    const agent = dependencies.store.getAgent(project(request), param(request, 'agent_id'))
    const model = dependencies.models.resolve(stringValue(agent.model))
    if (agent.context_revision !== expectedRevision(body(request).expected_context_revision)) fail('REVISION_CONFLICT', 409, 'The Context changed before preview.')
    const source = dependencies.store.contextSource(project(request), param(request, 'agent_id'))
    const prepared = dependencies.runtime(project(request)).context.prepareSource(source, dependencies.config.current.config, model.contextWindowTokens, model.profile)
    return { data: prepared }
  })
  route('GET', '/api/v1/agents/:agent_id/context/idle-compaction', (request) => ({ data: idleCompactionStatus(dependencies, project(request), param(request, 'agent_id')) }))
  route('PUT', '/api/v1/agents/:agent_id/context/idle-compaction', (request) => {
    const projectId = project(request)
    const agentId = param(request, 'agent_id')
    const input = body(request)
    if (typeof input.enabled !== 'boolean') fail('INVALID_INPUT', 400, 'enabled must be a boolean.')
    const authority = requestAuthority(request)
    if (input.enabled) dependencies.pair.validateAuthority(authority, 'run.start', projectId)
    dependencies.store.setIdleCompaction(projectId, agentId, input.enabled, expectedRevision(input.expected_revision), authority)
    if (!input.enabled) dependencies.runtime(projectId).agents.cancelIdleCompaction(projectId, agentId)
    return { data: idleCompactionStatus(dependencies, projectId, agentId) }
  })
  route('POST', '/api/v1/agents/:agent_id/context/compact', async (request, reply) => ({ data: await dependencies.runtime(project(request)).agents.compact(
    project(request),
    param(request, 'agent_id'),
    expectedRevision(body(request).expected_context_revision),
    optionalText(body(request).focus, 'focus'),
    clientSignal(request, reply),
    requestAuthority(request)
  ) }))
  route('POST', '/api/v1/agents/:agent_id/context/fork', (request, reply) => {
    const projectId = project(request)
    const source = dependencies.store.getAgent(projectId, param(request, 'agent_id'))
    const input = body(request)
    const model = optionalText(input.model_reference, 'model_reference') ?? stringValue(source.model)
    const effort = optionalText(input.model_reasoning_effort, 'model_reasoning_effort') ?? stringValue(source.model_reasoning_effort)
    dependencies.models.resolve(model)
    resolveReasoningEffort(dependencies.config.current.config, model, effort)
    return reply.status(201).send({ data: dependencies.store.createContextFork(projectId, param(request, 'agent_id'), {
      throughTurnGroupId: text(input.through_turn_group_id, 'through_turn_group_id'),
      expectedContextRevision: expectedRevision(input.expected_context_revision),
      name: text(input.name, 'name', 256),
      model,
      modelReasoningEffort: effort
    }) })
  })
  route('GET', '/api/v1/agents/:agent_id/context/turn-groups', (request) => ({ data: dependencies.store.listTurnGroups(project(request), param(request, 'agent_id'), page(request)) }))
  route('GET', '/api/v1/agents/:agent_id/context/turn-groups/:turn_group_id/effects', (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return { data: dependencies.store.turnSideEffects(project(request), param(request, 'agent_id'), param(request, 'turn_group_id'), page(request)) }
  })
  route('GET', '/api/v1/agents/:agent_id/context/projection/decisions', (request) => ({ data: dependencies.store.listProjectionDecisions(project(request), param(request, 'agent_id'), page(request)) }))
  route('GET', '/api/v1/agents/:agent_id/context/working', (request) => ({ data: dependencies.store.workingContext(project(request), param(request, 'agent_id')) }))
  route('GET', '/api/v1/context/:context_item_id/sources', (request) => ({ data: dependencies.store.compactionSources(project(request), param(request, 'context_item_id')) }))

  route('GET', '/api/v1/calls', (request) => ({ data: dependencies.store.listCalls(project(request), page(request), { ...(typeof query(request).state === 'string' ? { state: query(request).state as string } : {}) }) }))
  route('POST', '/api/v1/calls', (request, reply) => {
    const input = body(request)
    const capabilityId = text(input.capability_id, 'capability_id')
    const workspaceId = text(input.workspace_id, 'workspace_id')
    const argumentsValue = jsonValue(input.arguments ?? {})
    const command = ingressCommand(request, 'call.create', {
      capability_id: capabilityId,
      workspace_id: workspaceId,
      agent_id: typeof input.agent_id === 'string' ? input.agent_id : null,
      arguments: argumentsValue
    }, 'DIRECT_REQUEST_KEY_REQUIRED')
    const replay = dependencies.store.ingressReplay(command)
    if (replay !== null) return reply.status(202).send({ data: dependencies.store.callSummary(project(request), stringValue(replay.id)) })
    const effect = dependencies.runtime(project(request)).registry.effect(capabilityId, argumentsValue)
    const call = dependencies.store.createCall(project(request), {
      workspaceId,
      ...(typeof input.agent_id === 'string' ? { agentId: input.agent_id } : {}),
      source: 'user',
      capabilityId,
      arguments: argumentsValue,
      effect,
      state: 'QUEUED',
      authorization: requestAuthority(request),
      ingress: command
    })
    dependencies.runtime(project(request)).calls.dispatch(project(request), stringValue(call.id))
    // `createCall` answers the Runtime's flat row; CALL-02 is documented to answer a `CallSummary`.
    return reply.status(202).send({ data: dependencies.store.callSummary(project(request), stringValue(call.id)) })
  })
  route('GET', '/api/v1/calls/:call_id', (request) => ({ data: dependencies.store.callDetail(project(request), param(request, 'call_id')) }))
  // 02A `CallDecisionResponse` carries a `CallSummary`; the Store and the Runtime both answer the
  // flat Runtime row, so the projection happens here, at the wire boundary.
  const decisionResponse = (request: FastifyRequest, decision: { readonly call: Document; readonly result: Document | null }) => ({
    call: dependencies.store.callSummary(project(request), stringValue(decision.call.id)),
    result: decision.result
  })
  for (const decision of ['approve', 'reject', 'cancel'] as const) {
    route('POST', `/api/v1/calls/:call_id/${decision}`, (request) => {
      const callId = param(request, 'call_id')
      const revision = expectedRevision(body(request).expected_revision)
      if (decision === 'cancel') {
        return { data: decisionResponse(request, dependencies.runtime(project(request)).calls.cancel(project(request), callId, revision)) }
      }
      const result = dependencies.store.decideCall(project(request), callId, decision, revision)
      if (result.call.state === 'QUEUED') dependencies.runtime(project(request)).calls.dispatch(project(request), callId)
      return { data: decisionResponse(request, result) }
    })
  }
  route('POST', '/api/v1/calls/:call_id/answer', (request) => {
    const callId = param(request, 'call_id')
    const result = dependencies.store.answerCall(project(request), callId, expectedRevision(body(request).expected_revision), jsonValue(body(request).answer))
    if (result.call.state === 'QUEUED') dependencies.runtime(project(request)).calls.dispatch(project(request), callId)
    return { data: decisionResponse(request, result) }
  })
  route('GET', '/api/v1/results/:result_id', (request) => ({ data: dependencies.store.resultDocument(project(request), param(request, 'result_id')) }))
  route('POST', '/api/v1/results/:result_id/include', (request, reply) => reply.status(201).send({ data: dependencies.store.includeResult(
    project(request),
    param(request, 'result_id'),
    text(body(request).agent_id, 'agent_id'),
    expectedRevision(body(request).expected_context_revision)
  ) }))
  registerArtifactRoutes({ route, store: dependencies.store, artifacts: dependencies.artifacts, project, page, param, stringValue, clientSignal })

  route('POST', '/api/v1/context-items/batch', (request) => ({ data: batchRead(request, 'context_item_ids', (id) => dependencies.store.getContextItem(project(request), id), dependencies) }))
  route('POST', '/api/v1/messages/batch', (request) => ({ data: batchRead(request, 'message_ids', (id) => dependencies.store.getMessage(project(request), id), dependencies) }))
  route('POST', '/api/v1/results/batch', (request) => ({ data: batchRead(request, 'result_ids', (id) => dependencies.store.resultDocument(project(request), id), dependencies) }))
  route('POST', '/api/v1/calls/batch', (request) => ({ data: batchRead(request, 'call_ids', (id) => dependencies.store.callDetail(project(request), id), dependencies) }))

  // What revert_call would do to these Calls, without doing it. POST because the input is a set of
  // Call ids; it writes nothing. The answer is a preview: any later write can invalidate it, and the
  // revert re-checks for itself, so it must not be treated as a promise that the revert will succeed.
  route('POST', '/api/v1/calls/revert-preview', async (request) => {
    const projectId = project(request)
    const callIds = [...new Set(strings(body(request).call_ids, 'call_ids'))]
    if (callIds.length === 0) fail('INVALID_INPUT', 400, 'call_ids must not be empty.')
    const workspaceIds = new Set(callIds.map((callId) => {
      const value = dependencies.store.getCall(projectId, callId).workspace_id
      if (typeof value !== 'string') fail('DATABASE_CORRUPT', 503, 'A Call is missing its Workspace.')
      return value
    }))
    // The Executor keys history by (workspace_id, call_id), so one request covers one Workspace.
    // Rejecting here turns what would otherwise look like missing history into a clear error.
    if (workspaceIds.size > 1) fail('INVALID_INPUT', 400, 'call_ids must all belong to one Workspace.')
    const workspaceId = [...workspaceIds][0] ?? ''
    const paths = dependencies.store.projectWorkspacePaths(projectId, workspaceId)
    const previewPath = optionalText(body(request).preview_path, 'preview_path', 4096)
    return { data: await (dependencies.executorRouter?.workspace(project(request), workspaceId) ?? dependencies.executor).describeCallHistory(workspaceId, callIds, paths, false, previewPath) }
  })

  route('POST', '/api/v1/agents/:agent_id/subagents', async (request, reply) => {
    const projectId = project(request)
    const parentId = param(request, 'agent_id')
    const input = body(request)
    const defaults = requestRole(dependencies.config.current.config, 'subagent', input)
    const message = optionalText(input.message ?? input.initial_message, 'message')
    const command = ingressCommand(request, 'subagent.create', {
      parent_agent_id: parentId,
      name: text(input.name, 'name', 256),
      model: defaults.model,
      model_reasoning_effort: defaults.modelReasoningEffort,
      policy_preset: defaults.policyPreset,
      focus: typeof input.focus === 'string' ? input.focus : null,
      fork_context: jsonValue(input.fork_context),
      initial_prompt: optionalText(input.initial_prompt, 'initial_prompt') ?? null,
      message: message ?? null
    }, 'IDEMPOTENCY_KEY_INVALID')
    const forkContext = input.fork_context
    if (forkContext !== 'full' && forkContext !== 'compact' && forkContext !== 'none') fail('INVALID_INPUT', 400, 'fork_context is required.')
    const created = await dependencies.runtime(projectId).agents.createSubagent(projectId, {
      parentAgentId: parentId,
      name: text(input.name, 'name', 256),
      forkContext,
      model: defaults.model,
      modelReasoningEffort: defaults.modelReasoningEffort,
      ...(typeof input.initial_prompt === 'string' ? { initialPrompt: input.initial_prompt } : {}),
      ...(typeof input.focus === 'string' ? { compactFocus: input.focus } : {}),
      ...(message === undefined ? {} : { initialMessage: message }),
      ingress: command
    }, clientSignal(request, reply))
    return reply.status(201).send({ data: created })
  })
  route('POST', '/api/v1/agents/:agent_id/subagent-messages', (request, reply) => {
    const projectId = project(request)
    const parentId = param(request, 'agent_id')
    const input = body(request)
    const target = text(input.target_agent_id, 'target_agent_id')
    const content = text(input.message, 'message')
    const command = ingressCommand(request, 'subagent.message', { parent_agent_id: parentId, target_agent_id: target, content }, 'IDEMPOTENCY_KEY_INVALID')
    const result = dependencies.store.enqueueSubagentMessage(projectId, parentId, target, content, command)
    dependencies.runtime(projectId).agents.wake(projectId, target)
    return reply.status(202).send({ data: result })
  })

  route('GET', '/api/v1/snapshot', (request) => {
    const projectId = project(request)
    const snapshot = dependencies.store.snapshot(projectId, dependencies.config.current.config.snapshot.maxRuntimeEntities)
    return {
      data: {
        instance_epoch: dependencies.events.instanceEpoch,
        state_revision: String(dependencies.store.stateRevision()),
        generated_at: new Date().toISOString(),
        ...runtimeMeta(dependencies, projectId),
        ...snapshot
      },
      meta: runtimeMeta(dependencies, projectId)
    }
  })
  route('GET', '/api/v1/events', async (request, reply) => streamEvents(dependencies, contexts.get(request), reply))
  route('GET', '/api/v1/runtime/diagnostics', () => ({ data: { readiness: dependencies.ready(), config: configMeta(dependencies), state_revision: dependencies.store.stateRevision(), storage: storageStats(), observability: dependencies.observability.status(), authorization: dependencies.authorizationStatus?.() ?? null } }))
  // The three diagnostic windows are documented as RuntimeRecordWindow<T>, not bare arrays.
  // They are bounded in-process buffers with no replay, so `next_sequence` is the highest
  // sequence returned and `has_more` reports whether the window filled the requested limit.
  route('GET', '/api/v1/runtime/logs', (request) => ({ data: recordWindow(dependencies.observability.logs(page(request).limit), page(request).limit) }))
  route('GET', '/api/v1/runtime/agent-ops', (request) => ({ data: recordWindow(dependencies.observability.agentOps(page(request).limit), page(request).limit) }))
  route('GET', '/api/v1/runtime/traces', (request) => ({ data: recordWindow(dependencies.observability.traces(page(request).limit), page(request).limit) }))
  route('GET', '/api/v1/runtime/metrics', (_request, reply) => reply.type('text/plain; version=0.0.4').send(dependencies.observability.metrics()))
  route('GET', '/api/v1/runtime/operations', (request) => ({ data: { calls: dependencies.store.listCalls(project(request), { limit: dependencies.config.current.config.snapshot.pageSizeMax }, { state: 'RUNNING' }) } }))
  route('POST', '/api/v1/runtime/maintenance/run', async (request) => {
    const before = optionalText(body(request).before, 'before') ?? new Date().toISOString()
    const purged = await commitPurge(dependencies.executorRouter ?? dependencies.executor, stateId => {
      dependencies.pair.validateAuthority(requestAuthority(request), 'runtime.manage', project(request))
      return dependencies.store.purgeArchived(project(request), before, stateId)
    })
    const files = await applyPurge(project(request), dependencies.store, dependencies.artifacts, dependencies.executorRouter ?? dependencies.executor)
    // purged_calls is an instruction for applyPurge, not part of the Route response.
    return { data: { purged_tasks: purged.purged_tasks, orphaned_artifact_paths: purged.orphaned_artifact_paths, files } }
  })
  route('GET', '/api/v1/runtime/storage', () => ({ data: storageStats() }))

  app.setNotFoundHandler((_request, reply) => reply.status(404).send({ error: { code: 'ROUTE_NOT_FOUND', message: 'The requested Route does not exist.', retryable: false, details: {} } }))
  return app
}

async function createAgent(dependencies: Dependencies, projectId: string, taskId: string, input: Readonly<Record<string, unknown>>): Promise<Readonly<Record<string, Json>>> {
  const roleName = input.parent_agent_id === undefined ? 'agent' : 'subagent'
  const defaults = await agentDefaults(dependencies, projectId, roleName, input)
  const sessionId = typeof input.session_id === 'string'
    ? input.session_id
    : stringValue(dependencies.store.listSessions(projectId, taskId, { limit: 1 }).items[0]?.id ?? dependencies.store.createSession(projectId, taskId, 'Session').id)
  return dependencies.store.createAgent(projectId, {
    taskId,
    sessionId,
    ...(typeof input.parent_agent_id === 'string' ? { parentAgentId: input.parent_agent_id } : {}),
    name: text(input.name, 'name', 256),
    ...defaults
  })
}

function projectSkills(dependencies: Dependencies, projectId: string): Readonly<Record<string, Json>> {
  const project = dependencies.store.getProject(projectId)
  if (typeof project.revision !== 'number') fail('DATABASE_CORRUPT', 503, 'The Project revision is invalid.')
  const runtime = dependencies.runtime(projectId)
  const discovery = runtime.skillDiscovery()
  const snapshots = dependencies.store.skillSnapshotDigests(projectId)
  const skills = runtime.registry.discoveredSkills().map(definition => {
    const source = discovery.sources[definition.id]
    const currentDigest = definition.promptText === undefined ? null : digest(definition.promptText)
    const outdated = new Set(snapshots.flatMap(snapshot => snapshot.capability_id === definition.id && typeof snapshot.content_digest === 'string'
      && currentDigest !== null && snapshot.content_digest !== currentDigest && typeof snapshot.agent_id === 'string' ? [snapshot.agent_id] : []))
    return { capability_id: definition.id, name: definition.title, description: definition.description,
      outdated_agents: outdated.size,
      ...(source === undefined ? {} : { source: { workspace_index: source.workspace_index, path: source.path } }) }
  })
  const issues = discovery.issues.map(issue => ({ code: issue.code,
    source: { workspace_index: issue.source.workspace_index, path: issue.source.path },
    ...(issue.retained === undefined ? {} : { retained: issue.retained }),
    ...(issue.reason === undefined ? {} : { reason: issue.reason }),
    ...(issue.capability_id === undefined ? {} : { capability_id: issue.capability_id }),
    ...(issue.selected_source === undefined ? {} : { selected_source: { workspace_index: issue.selected_source.workspace_index, path: issue.selected_source.path } }) }))
  return { project_revision: project.revision, disabled_skill_ids: dependencies.store.disabledSkills(projectId), skills,
    discovery_available: discovery.available, unshared_executors: discovery.unsharedExecutors, issues }
}

function requestRole(config: HarnessConfig, roleName: 'agent' | 'subagent', input: Readonly<Record<string, unknown>>) {
  const defaults = roleSettings(config, roleName)
  return {
    model: typeof input.model_reference === 'string' ? input.model_reference : typeof input.model === 'string' ? input.model : defaults.model,
    modelReasoningEffort: typeof input.model_reasoning_effort === 'string' ? input.model_reasoning_effort : defaults.modelReasoningEffort,
    policyPreset: typeof input.policy_preset === 'string' ? input.policy_preset : defaults.policyPreset
  }
}

async function agentDefaults(dependencies: Dependencies, projectId: string, roleName: 'agent' | 'subagent', input: Readonly<Record<string, unknown>>) {
  const runtime = dependencies.runtime(projectId)
  await runtime.ensureSkills()
  const config = dependencies.config.current.config
  const settings = requestRole(config, roleName, input)
  dependencies.models.resolve(settings.model)
  resolveReasoningEffort(config, settings.model, settings.modelReasoningEffort)
  return { ...settings, ...initialCapabilities(config, roleName, settings.policyPreset, runtime.registry, dependencies.store, projectId) }
}

function refreshCapabilities(dependencies: Dependencies, projectId: string, agentId: string): readonly Readonly<Record<string, Json>>[] {
  const agent = dependencies.store.getAgent(projectId, agentId)
  const role = agent.parent_agent_id === null ? dependencies.config.current.config.roles.agent : dependencies.config.current.config.roles.subagent
  const presetName = stringValue(agent.policy_preset)
  const policies = ownEntry(dependencies.config.current.config.policyPresets, presetName)?.capabilities ?? {}
  const current = dependencies.store.listCapabilities(projectId, agentId)
  const registry = dependencies.runtime(projectId).registry
  const capabilityIds = roleCapabilityIds(role, registry, dependencies.store, projectId)
  const capabilities = Object.fromEntries(capabilityIds.map((capabilityId) => {
    const definition = registry.get(capabilityId)
    const existing = current.find((entry) => entry.capability_id === capabilityId)
    const existingPolicy = typeof existing?.policy === 'string' ? existing.policy : undefined
    return [capabilityId, policies[capabilityId] ?? existingPolicy ?? (definition.effect === 'read_only' ? 'read_only' : 'ask')]
  }))
  const loaded = Object.keys(capabilities).filter((capabilityId) => {
    const existing = current.find((entry) => entry.capability_id === capabilityId)
    return existing?.loaded === true || registry.get(capabilityId).loadMode === 'eager'
  })
  return dependencies.store.replaceCapabilities(projectId, agentId, capabilities, loaded)
}

async function streamEvents(dependencies: Dependencies, context: RequestContext | undefined, reply: FastifyReply): Promise<void> {
  if (context === undefined) fail('TRUSTED_INGRESS_REQUIRED', 500, 'Trusted ingress is missing.')
  if (reply.raw.destroyed || reply.request.socket.destroyed) return
  const configReader = context.ingress.authorization?.permissions.includes('config.read') === true
  const subscription = dependencies.events.subscribe(context.ingress.clientId, context.projectId, configReader)
  const controller = new AbortController()
  const abort = (): void => controller.abort()
  reply.raw.once('close', abort)
  reply.raw.once('error', abort)
  const drain = async (): Promise<void> => {
    if (reply.raw.writableNeedDrain) await once(reply.raw, 'drain', {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(dependencies.config.current.config.sse.heartbeatIntervalMs)])
    })
    controller.signal.throwIfAborted()
  }
  let sequence = 0
  /**
   * Writes one SSE frame. `kind` and `occurred_at` go in the JSON body, not only in the
   * `event:` line: RuntimeEventBase (07 分册) defines them as part of the wire envelope, and
   * a consumer reading the body cannot dispatch on an event name it never sees. Transport
   * framing and payload have to agree.
   */
  const send = (kind: RuntimeEvent['type'], data: Json): void => {
    sequence += 1
    const envelope = {
      kind,
      sequence,
      subscription_id: subscription.id,
      instance_epoch: dependencies.events.instanceEpoch,
      occurred_at: new Date().toISOString()
    }
    const value = jsonObject(data) ? { ...envelope, ...data, kind, sequence } : { data, ...envelope }
    reply.raw.write(`id: ${sequence}\nevent: ${kind}\ndata: ${JSON.stringify(value)}\n\n`)
  }
  let heartbeat: NodeJS.Timeout | undefined
  try {
    reply.hijack()
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive' })
    send('runtime.notice', {
      code: 'subscription.ready',
      subscription_id: subscription.id,
      instance_epoch: dependencies.events.instanceEpoch,
      state_revision: String(dependencies.store.stateRevision()),
      ...runtimeMeta(dependencies, context.projectId)
    })
    heartbeat = setInterval(() => {
      if (reply.raw.writableNeedDrain || controller.signal.aborted) return
      try { send('runtime.notice', { code: 'heartbeat', state_revision: String(dependencies.store.stateRevision()), ...runtimeMeta(dependencies, context.projectId) }) }
      catch { dependencies.observability.record('http', 'sse', 'failed', 0, { error_code: 'SSE_HEARTBEAT_FAILED' }); abort() }
    }, dependencies.config.current.config.sse.heartbeatIntervalMs)
    heartbeat.unref()
    for (;;) {
      await drain()
      const event = await subscription.next(controller.signal)
      if (event === null) break
      await drain()
      send(event.type, {
        event_id: event.id,
        project_id: event.projectId,
        state_revision: String(event.stateRevision),
        metadata_revision: String(event.metadataRevision),
        occurred_at: event.occurredAt,
        ...(jsonObject(event.payload) ? event.payload : { payload: event.payload })
      })
    }
  } catch (error) {
    if (!controller.signal.aborted) dependencies.observability.record('http', 'sse', 'failed', 0, { error_code: error instanceof Error && error.name === 'TimeoutError' ? 'SSE_BACKPRESSURE_TIMEOUT' : 'SSE_STREAM_FAILED' })
  } finally {
    clearInterval(heartbeat)
    subscription.close()
    reply.raw.off('close', abort)
    reply.raw.off('error', abort)
    if (reply.raw.writableNeedDrain) reply.raw.destroy()
    else reply.raw.end()
  }
}

function runtimeMeta(dependencies: Dependencies, projectId: string): Readonly<Record<string, Json>> {
  return {
    metadata_revision: String(metadataRevision(dependencies)),
    config_digest: dependencies.config.current.digest,
    pair_digest: dependencies.pair.pairDigest,
    runtime_contract_digest: dependencies.runtime(projectId).contractDigest(),
    project_capabilities_digest: dependencies.runtime(projectId).capabilitiesDigest(),
    access_contract: accessContract(dependencies)
  }
}

/**
 * 02A `AccessContractSummary`. `mode` reports the listener reach, which is what a client needs in
 * order to explain why a request was refused: the pair file gates every non-health Route, so a
 * loopback-only listener and a LAN listener refuse different callers.
 */
function accessContract(dependencies: Dependencies): Readonly<Record<string, Json>> {
  const host = dependencies.config.current.config.listen.host
  const loopback = host === '127.0.0.1' || host === '::1' || host === 'localhost'
  return {
    provider: 'core',
    mode: loopback ? 'loopback' : 'lan',
    compatibility_deviations: []
  }
}

/**
 * Component identity for the Health Routes: which program answered, which independent software
 * version it is, which integer protocol versions it speaks and which OS process serves the port.
 *
 * All four come from process-wide facts, so they are read here rather than threaded through
 * `Dependencies`. `protocols` is compared by strict equality against the adjacent component and is
 * unrelated to `runtime_contract_digest`, which stays a runtime synchronization value.
 */
function componentSummary(): Readonly<Record<string, Json>> {
  const identity = componentIdentity()
  return {
    component: identity.component,
    software_version: identity.softwareVersion,
    protocols: { ...identity.protocols },
    protocol_digests: { ...identity.protocolDigests },
    pid: process.pid
  }
}

function requireLoopback(request: FastifyRequest): void {
  // The raw socket address, not `request.ip`: the latter honours forwarded headers under
  // `trustProxy`, and a caller-supplied header must never be able to satisfy the one check
  // standing between a LAN listener and process termination.
  if (!loopbackAddress(request.socket.remoteAddress) || isRelayed(request.headers)) {
    fail('SHUTDOWN_FORBIDDEN', 403, 'Shutdown may only be requested from the local machine.')
  }
}


/**
 * CORE-15. 02A defines this as the catalog a client needs to offer model, reasoning-effort,
 * Runtime Role and Policy choices: `models`, `model_profiles`, `roles`, `policy_presets` and
 * `effect_scope_descriptions`, plus the digest and catalog revision it was derived from.
 *
 * The previous implementation returned three flat string arrays (`providers`, `policy_presets`,
 * `capabilities`) instead, which shares only a field *name* with the contract and none of its
 * shape. A client reading `roles` or `models` got `undefined`, and calling `.find` on it threw
 * during render.
 *
 * Every value is derived from the validated config document, so this adds no new source of
 * truth. Reasoning efforts follow the same rule the config validator applies: a Model Harness
 * Profile constrains them when one is attached, otherwise the full ladder is allowed.
 */

const EFFECT_SCOPE_DESCRIPTIONS: Readonly<Record<string, string>> = {
  read_only: 'Reads Workspace state without changing it.',
  workspace_write: 'Creates or modifies files inside the Workspace.',
  external: 'Reaches a network or another external system.',
  full: 'Runs an arbitrary command with the account\'s own permissions. Not sandboxed.'
}

const POLICY_VALUE_DESCRIPTIONS: Readonly<Record<string, string>> = {
  read_only: 'Allowed when the Capability only reads.',
  workspace_write: 'Allowed to write inside the Workspace.',
  external: 'Allowed to reach external systems.',
  ask: 'Requires explicit approval for each Call.',
  auto_approve: 'Approved automatically after Policy review.',
  full_access: 'Allowed without Workspace containment.'
}

function providerModelCatalog(dependencies: Dependencies, providerId: string): Document {
  const snapshot = dependencies.config.current
  if (!Object.hasOwn(snapshot.config.providers, providerId)) fail('PROVIDER_NOT_FOUND', 404, 'The Provider is not configured.')
  const provider = ownEntry(snapshot.config.providers, providerId)
  if (provider === undefined) fail('PROVIDER_NOT_FOUND', 404, 'The Provider is not configured.')
  const catalog = dependencies.store.getProviderModelCatalog(providerId)
  if (catalog !== null && (!Array.isArray(catalog.model_ids) || catalog.model_ids.some(id => typeof id !== 'string'))) {
    fail('DATABASE_CORRUPT', 503, 'The stored Provider model catalog is invalid.')
  }
  return { provider_id: providerId, configured_adapter: provider.adapter, source: 'provider_api',
    model_ids: catalog?.model_ids ?? [], fetched_at: catalog?.fetched_at ?? null, content_digest: catalog?.content_digest ?? null,
    revision: catalog?.revision ?? null, configuration_changed: catalog !== null && catalog.config_digest !== snapshot.digest }
}

function communityModelCatalog(dependencies: Dependencies, providerId: string): Document {
  const snapshot = dependencies.config.current
  if (!Object.hasOwn(snapshot.config.providers, providerId)) fail('PROVIDER_NOT_FOUND', 404, 'The Provider is not configured.')
  const catalog = dependencies.store.getCommunityModelCatalog(providerId)
  if (catalog !== null && (!Array.isArray(catalog.models) || (catalog.models as readonly Json[]).some(model => {
    if (!jsonObject(model)) return true
    return typeof model.model_id !== 'string' || typeof model.context_window_tokens !== 'number'
      || !Number.isSafeInteger(model.context_window_tokens) || model.context_window_tokens < 1
      || (model.source_updated_at !== null && typeof model.source_updated_at !== 'string')
  }))) fail('DATABASE_CORRUPT', 503, 'The stored community model catalog is invalid.')
  return { provider_id: providerId, source: 'models.dev', source_provider_id: catalog?.source_provider_id ?? null,
    models: catalog?.models ?? [], fetched_at: catalog?.fetched_at ?? null, content_digest: catalog?.content_digest ?? null,
    revision: catalog?.revision ?? null, configuration_changed: catalog !== null && catalog.config_digest !== snapshot.digest }
}

function configOptions(dependencies: Dependencies, projectId: string, authority: RunAuthority): Readonly<Record<string, Json>> {
  const config = dependencies.config.current.config
  const terminalAccess = (policy = 'ask') => {
    if (!config.roles.agent.capabilities.includes('terminal_command_run')) return 'unassigned'
    if (!['ask', 'auto_approve', 'full_access'].includes(policy)) return 'policy_denied'
    if (!authorityAllows(authority, 'process.execute', projectId)
      || (policy === 'full_access' && !authorityAllows(authority, 'host.full_access', projectId))) return 'permission_denied'
    return policy
  }
  const profiles = config.modelHarnessProfiles ?? {}
  const models = Object.entries(config.providers).flatMap(([providerId, provider]) =>
    Object.entries(provider.models).map(([modelId, model]) => {
      const allowed = modelReasoningEfforts(config, `${providerId}/${modelId}`)
      const cache = effectivePromptCache(config, provider, model, resolveProfile(config, model.harnessProfile))
      return {
        model_reference: `${providerId}/${modelId}`,
        credential_status: modelCredentialStatus(provider),
        web_search: resolveWebSearch(config, `${providerId}/${modelId}`),
        allowed_reasoning_efforts: allowed,
        default_reasoning_effort: allowed[0] ?? '',
        harness_profile_id: model.harnessProfile ?? '',
        harness_profile_version: model.harnessProfile === undefined ? 0 : profiles[model.harnessProfile]?.version ?? 0,
        context_window_tokens: model.contextWindowTokens,
        automatic_compaction_threshold_tokens: compactionThreshold(config, `${providerId}/${modelId}`, model.contextWindowTokens),
        input_limit_tokens: model.contextWindowTokens - (config.contextBudget?.outputReserveTokens ?? 4096) - (config.contextBudget?.safetyMarginTokens ?? 1024),
        compaction_threshold_source: model.compactionThresholdTokens !== undefined ? 'model' : provider.compactionThresholdTokens !== undefined ? 'provider' : 'default',
        token_estimate_version: tokenEstimateVersion,
        input_limit_estimate: 'safe',
        effective_cache_mode: cache.mode,
        cache_disabled_reason: cache.disabledReason,
        usage_reliable: model.usageReliable ?? null,
        cache_supported: (model.promptCache ?? provider.promptCache)?.mode !== undefined ? (model.promptCache ?? provider.promptCache)?.mode !== 'off' : model.cacheSupported ?? null,
        prompt_cache: model.promptCache ?? provider.promptCache ?? null
      }
    }))
  return {
    config_digest: dependencies.config.current.digest,
    catalog_revision: String(metadataRevision(dependencies)),
    user_prompts_supported: true,
    provider_model_catalog_supported: true,
    community_model_catalog_supported: true,
    google_model_adapter_supported: true,
    openai_service_tier_supported: true,
    turn_effects_supported: true,
    directory_snapshot_paging_supported: true,
    context_override_cas_supported: true,
    initial_prompt_defaults_supported: true,
    initial_prompt_default_version: dependencies.config.current.config.userPrompts?.initial?.content
      ? dependencies.config.current.config.userPrompts.initial.version : null,
    idle_compaction_supported: true,
    shell_discovery_supported: true,
    side_questions_supported: true,
    models,
    model_profiles: Object.entries(profiles).map(([id, profile]) => ({
      id,
      version: profile.version,
      reasoning_state_round_trip: profile.semantics.reasoningStateRoundTrip,
      thinking_continuation: profile.semantics.thinkingContinuation,
      structured_output: profile.semantics.structuredOutput,
      cache_enabled_by_default: profile.cache.enabledByDefault
    })),
    roles: Object.entries(config.roles).map(([role, value]) => ({
      role,
      default_model_reference: value.model ?? '',
      default_reasoning_effort: value.modelReasoningEffort ?? '',
      fallback_model_references: value.providerRouting.fallback,
      policy_preset: value.policyPreset
    })),
    policy_presets: Object.entries(config.policyPresets).map(([name, preset]) => ({
      name,
      terminal_access: terminalAccess(preset.capabilities.terminal_command_run),
      values: preset.capabilities,
      value_descriptions: POLICY_VALUE_DESCRIPTIONS
    })),
    effect_scope_descriptions: EFFECT_SCOPE_DESCRIPTIONS,
    // Retained alongside the contract fields: existing callers read these, and dropping them
    // would trade one breakage for another.
    providers: Object.keys(config.providers),
    capabilities: dependencies.runtime(projectId).registry.list().map((entry) => entry.id)
  } as Readonly<Record<string, Json>>
}

function idleCompactionStatus(dependencies: Dependencies, projectId: string, agentId: string): Document {
  const idle = dependencies.config.current.config.compaction?.idle
  return { ...dependencies.store.idleCompactionStatus(projectId, agentId), global_enabled: idle?.enabled === true,
    idle_ms: idle?.idleMs ?? 600_000, threshold_percent: idle?.thresholdPercent ?? 70 }
}

/**
 * Fastify's validation output, reduced to the fields a client can act on. Without this a schema
 * rejection reported only that the request did not match, which gave no way to tell which field
 * was at fault -- the reason a documented-but-unlisted property looked like a client bug.
 */
function schemaDetails(error: object): Readonly<Record<string, Json>> {
  const validation = 'validation' in error ? error.validation : undefined
  if (!Array.isArray(validation)) return {}
  return {
    issues: validation.slice(0, 10).map((issue: unknown) => {
      const entry = typeof issue === 'object' && issue !== null ? issue as Readonly<Record<string, unknown>> : {}
      return {
        path: typeof entry.instancePath === 'string' && entry.instancePath.length > 0 ? entry.instancePath : '/',
        rule: typeof entry.keyword === 'string' ? entry.keyword : 'unknown',
        message: typeof entry.message === 'string' ? entry.message : 'The value is not valid.',
        ...(typeof entry.params === 'object' && entry.params !== null
          ? { property: (entry.params as Readonly<Record<string, unknown>>).additionalProperty ?? null }
          : {})
      }
    })
  } as Readonly<Record<string, Json>>
}

/**
 * Workspace path validation lives in the Executor, which is the only component that may resolve a
 * path. A refusal is the client's problem (`WORKSPACE_PATH_INVALID`, 422, permanent); only a
 * failure to answer is the Executor's (`EXECUTOR_UNAVAILABLE`, 503, retryable). Collapsing both
 * into the latter told the user to retry a path that would always be rejected, and hid the reason.
 */
function executorId(value: unknown): string {
  if (value === undefined || value === 'remote') return 'remote'
  if (typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u.test(value)) return value
  fail('EXECUTOR_INVALID', 400, 'executor_id must be a configured Executor identifier.')
}

async function validateWorkspacePaths(dependencies: Pick<Dependencies, 'executor'>, workspacePaths: readonly string[], createIfMissing: boolean): Promise<Json> {
  try {
    return await dependencies.executor.validatePaths(workspacePaths, undefined, createIfMissing)
  } catch (error) {
    if (error instanceof LensError && error.code === 'SHARED_WORKSPACE_REQUIRED') throw error
    if (error instanceof ExecutorCallError && error.refused) {
      fail('WORKSPACE_PATH_INVALID', 422, error.message, { workspace_paths: [...workspacePaths] })
    }
    fail('EXECUTOR_UNAVAILABLE', 503, 'Executor could not validate the Workspace paths.')
  }
}

/**
 * Wraps a collection the Store returns whole in the documented `Page<T>` envelope. These
 * collections are bounded by their parent (a Project's Workspaces, a Task's Agents), so there is
 * no cursor to hand out; the shape still has to match, because clients read `items`.
 */
function wholePage(items: readonly unknown[], dependencies: Dependencies): Readonly<Record<string, Json>> {
  return {
    items: items as Json,
    next_cursor: null,
    collection_revision: String(dependencies.store.stateRevision())
  }
}

/** 02A `ProjectPageQuery.archive`. An unrecognised value falls back to the documented default. */
function archiveMode(request: FastifyRequest): 'active' | 'archived' | 'all' {
  const value = query(request).archive
  return value === 'archived' || value === 'all' ? value : 'active'
}

/** 02A `ContextPageQuery.direction`; anything unrecognised falls back to ordinal order. */
function pageDirection(request: FastifyRequest): 'forward' | 'backward' {
  return query(request).direction === 'backward' ? 'backward' : 'forward'
}

/** The documented id field for a batch read Route, which names the entity rather than using `ids`. */
function batchIdField(path: string): string {
  if (path === '/api/v1/context-items/batch') return 'context_item_ids'
  if (path === '/api/v1/messages/batch') return 'message_ids'
  if (path === '/api/v1/results/batch') return 'result_ids'
  return 'call_ids'
}

/**
 * 02A `BatchReadResponse<T>`. An id that does not resolve belongs in `missing_ids` rather than
 * failing the whole batch: the caller asked about a set, and one deleted member should not cost it
 * the rest.
 */
function batchRead(
  request: FastifyRequest,
  field: string,
  read: (id: string) => Json,
  dependencies: Dependencies
): Readonly<Record<string, Json>> {
  const items: Json[] = []
  const missing: string[] = []
  let bytes = 0
  for (const id of new Set(strings(body(request)[field], field))) {
    try {
      const item = read(id)
      bytes += Buffer.byteLength(JSON.stringify(item))
      if (bytes > 8 * 1024 * 1024) fail('BATCH_RESPONSE_LIMIT', 413, 'Batch data exceeds 8 MiB. Request fewer items or use the individual read route.')
      items.push(item)
    } catch (error) {
      if (error instanceof LensError && error.status === 404) missing.push(id)
      else throw error
    }
  }
  return {
    items,
    missing_ids: missing,
    state_revision: String(dependencies.store.stateRevision()),
    generated_at: new Date().toISOString()
  }
}

function recordWindow(items: readonly RuntimeRecord[], limit: number): Readonly<Record<string, Json>> {
  return {
    items: items as unknown as Json,
    next_sequence: items.at(-1)?.sequence ?? null,
    has_more: items.length >= limit
  } as Readonly<Record<string, Json>>
}

function configMeta(dependencies: Dependencies): Readonly<Record<string, Json>> {
  return {
    config_digest: dependencies.config.current.digest,
    file_digest: dependencies.config.current.fileDigest,
    metadata_revision: String(metadataRevision(dependencies)),
    pending_restart: dependencies.config.current.pendingRestart,
    error: dependencies.config.current.error
  }
}

function metadataRevision(dependencies: Dependencies): number {
  return dependencies.config.current.metadataRevision + dependencies.pair.metadataRevision
}

function sameRunAuthority(left: RunAuthority, right: RunAuthority): boolean {
  return left.clientId === right.clientId && left.authEpoch === right.authEpoch
    && JSON.stringify([...left.permissions].sort()) === JSON.stringify([...right.permissions].sort())
    && JSON.stringify([...left.projectIds].sort()) === JSON.stringify([...right.projectIds].sort())
}

function openapi(specs: readonly { readonly method: string; readonly path: string }[], cookieName: string): Json {
  const paths: Record<string, Json> = {}
  for (const spec of specs) {
    const path = spec.path.replace(/:([a-zA-Z0-9_]+)/g, '{$1}')
    const current = paths[path]
    const operations: Record<string, Json> = {}
    if (current !== undefined && jsonObject(current)) Object.assign(operations, current)
    const body = requestBody(spec.method, spec.path)
    paths[path] = {
      ...operations,
      [spec.method]: {
        operationId: operationId(spec.method, spec.path),
        parameters: parameters(spec.method, spec.path),
        ...(spec.path.startsWith('/api/v1/') && !spec.path.startsWith('/api/v1/pair/') ? { security: [{ PairCookie: [] }, { PairBearer: [] }] } : {}),
        ...(body === null ? {} : { requestBody: { required: true, content: { 'application/json': { schema: body } } } }),
        responses: responses(spec.method, spec.path)
      }
    }
  }
  return {
    openapi: '3.1.0',
    info: { title: 'Lens Core API', version: '1.0.0' },
    paths,
    components: {
      securitySchemes: {
        PairCookie: { type: 'apiKey', in: 'cookie', name: cookieName, description: 'HttpOnly paired browser credential. Identity headers remain required.' },
        PairBearer: {
          type: 'http',
          scheme: 'bearer',
          description: 'Pair credential issued by the local administrator. Send the client identity headers alongside Authorization: Bearer <credential>.'
        }
      },
      schemas: {
        Success: {
          type: 'object',
          required: ['data', 'correlation_id'],
          properties: { data: {}, correlation_id: { type: 'string' }, meta: { type: 'object', additionalProperties: true } },
          additionalProperties: false
        },
        Error: {
          type: 'object',
          required: ['error', 'correlation_id'],
          properties: {
            error: {
              type: 'object',
              required: ['code', 'message', 'details', 'retryable'],
              properties: { code: { type: 'string' }, message: { type: 'string' }, retryable: { type: 'boolean' }, details: {} },
              additionalProperties: false
            },
            correlation_id: { type: 'string' }
          },
          additionalProperties: false
        }
      }
    }
  }
}

const stringSchema = { type: 'string', minLength: 1 } as const
const revisionSchema = { type: 'integer', minimum: 0 } as const
const stringArraySchema = { type: 'array', minItems: 1, items: stringSchema } as const
const booleanSchema = { type: 'boolean' } as const

function requestBody(method: string, path: string): Json | null {
  if (method === 'post' && path === '/api/v1/pair/confirm') return objectSchema({ request_id: stringSchema }, ['request_id'])
  if (method === 'get' || method === 'delete') return null
  // Takes no body, and gets no body schema either, so a bodyless `POST` from a process manager is
  // not rejected before it reaches the handler.
  if (path === '/health/shutdown') return null
  if (path === '/api/v1/config/validate') return objectSchema({ content: { type: 'string', minLength: 1 } }, ['content'])
  if (path === '/api/v1/config/model-catalogs/:provider_id/community/refresh') return objectSchema({ source_provider_id: stringSchema }, ['source_provider_id'])
  if (path === '/api/v1/config' || path === '/api/v1/config/files/:file_id') return objectSchema({ content: { type: 'string', minLength: 1 }, expected_file_digest: stringSchema }, ['content', 'expected_file_digest'])
  if (path === '/api/v1/projects') return objectSchema({ name: stringSchema, workspace_paths: stringArraySchema, executor_id: stringSchema,
    create_if_missing: booleanSchema, worktree_call_id: stringSchema }, ['name', 'workspace_paths'])
  if (path === '/api/v1/projects/:project_id') return objectSchema({ name: stringSchema, expected_revision: revisionSchema, max_subagent_depth: revisionSchema }, ['name', 'expected_revision'])
  if (path === '/api/v1/projects/:project_id/skills') return objectSchema({ disabled_skill_ids: { type: 'array', uniqueItems: true, items: stringSchema }, expected_project_revision: revisionSchema }, ['disabled_skill_ids', 'expected_project_revision'])
  if (path === '/api/v1/projects/browse/open') return objectSchema({ workspace_paths: stringArraySchema, path: stringSchema, executor_id: stringSchema }, ['workspace_paths', 'path'])
  if (path === '/api/v1/projects/choose-folder') return objectSchema({ initial_path: stringSchema, executor_id: stringSchema })
  if (path === '/api/v1/calls/revert-preview') return objectSchema({ call_ids: stringArraySchema, preview_path: { type: 'string', minLength: 1, maxLength: 4096 } }, ['call_ids'])
  if (/\/projects\/:project_id\/workspaces(?:\/:workspace_id)?$/.test(path)) return objectSchema({ name: stringSchema, paths: stringArraySchema, executor_id: stringSchema, is_default: booleanSchema, create_if_missing: booleanSchema, expected_revision: revisionSchema }, method === 'patch' ? ['name', 'paths', 'expected_revision'] : ['name', 'paths'])
  if (path.endsWith('/archive') || path.endsWith('/restore')) return objectSchema({ expected_revision: revisionSchema }, ['expected_revision'])
  if (path === '/api/v1/tasks' || path === '/api/v1/projects/:project_id/tasks') return objectSchema({ title: stringSchema }, ['title'])
  if (path === '/api/v1/tasks/:task_id') return objectSchema({ title: stringSchema, expected_revision: revisionSchema }, ['title', 'expected_revision'])
  if (path === '/api/v1/tasks/:task_id/sessions') return objectSchema({
    title: stringSchema,
    agent_name: stringSchema,
    model_reference: stringSchema,
    model_reasoning_effort: stringSchema,
    policy_preset: stringSchema,
    initial_prompt: { type: 'string' },
    initial_message: { type: 'string' }
  }, ['title'])
  if (path === '/api/v1/sessions/:session_id') return objectSchema({ title: stringSchema, expected_revision: revisionSchema }, ['title', 'expected_revision'])
  if (path === '/api/v1/tasks/:task_id/agents' || path === '/api/v1/sessions/:session_id/agents') return agentBody()
  if (path === '/api/v1/agents/:agent_id') return objectSchema({ name: stringSchema, model_reference: stringSchema, model_reasoning_effort: stringSchema, policy_preset: stringSchema, expected_revision: revisionSchema }, ['expected_revision'])
  if (path === '/api/v1/agents/:agent_id/messages') return objectSchema({ text: stringSchema }, ['text'])
  if (path === '/api/v1/agents/:agent_id/side-questions') return objectSchema({ text: stringSchema }, ['text'])
  if (path === '/api/v1/agents/:agent_id/cancel' || path.endsWith('/retry') || path.endsWith('/capabilities/refresh')) return null
  if (path === '/api/v1/pending-messages/:pending_message_id') return objectSchema({ text: stringSchema, expected_revision: revisionSchema }, ['text', 'expected_revision'])
  if (path.endsWith('/pending-messages/reorder')) return objectSchema({ ids: stringArraySchema }, ['ids'])
  if (path.endsWith('/capabilities/load') || path.endsWith('/capabilities/unload')) return objectSchema({ capability_id: stringSchema }, ['capability_id'])
  if (path === '/api/v1/context/:context_item_id') return objectSchema({ body_text: stringSchema, expected_revision: revisionSchema }, ['body_text', 'expected_revision'])
  if (path === '/api/v1/context-overrides') return objectSchema({ agent_id: stringSchema, target_kind: { enum: ['agent', 'message', 'result', 'artifact'] }, target_id: stringSchema, instructions: stringSchema, expected_context_revision: revisionSchema }, ['agent_id', 'target_kind', 'target_id', 'instructions'])
  if (path === '/api/v1/context-overrides/:context_override_id') return objectSchema({ instructions: stringSchema, expected_revision: revisionSchema }, ['instructions', 'expected_revision'])
  if (path.endsWith('/context/visibility')) return objectSchema({ turn_group_ids: stringArraySchema, visible: { type: 'boolean' }, expected_context_revision: revisionSchema }, ['turn_group_ids', 'visible', 'expected_context_revision'])
  if (path.endsWith('/context/reorder')) return objectSchema({ ordered_turn_group_ids: stringArraySchema, expected_context_revision: revisionSchema }, ['ordered_turn_group_ids', 'expected_context_revision'])
  if (path.endsWith('/context/projection/reset')) return objectSchema({
    expected_context_revision: revisionSchema,
    stages: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string', enum: ['snip'] } }
  }, ['expected_context_revision'])
  if (path.endsWith('/context/preview')) return objectSchema({ expected_context_revision: revisionSchema }, ['expected_context_revision'])
  if (path.endsWith('/context/idle-compaction')) return objectSchema({ enabled: booleanSchema, expected_revision: revisionSchema }, ['enabled', 'expected_revision'])
  if (path.endsWith('/context/compact')) return objectSchema({ expected_context_revision: revisionSchema, focus: stringSchema }, ['expected_context_revision'])
  if (path.endsWith('/context/fork')) return objectSchema({
    through_turn_group_id: stringSchema,
    expected_context_revision: revisionSchema,
    name: stringSchema,
    model_reference: stringSchema,
    model_reasoning_effort: stringSchema
  }, ['through_turn_group_id', 'expected_context_revision', 'name'])
  if (path === '/api/v1/calls') return objectSchema({ workspace_id: stringSchema, agent_id: stringSchema, capability_id: stringSchema, arguments: {} }, ['workspace_id', 'capability_id'])
  if (/\/calls\/:call_id\/(?:approve|reject|cancel)$/.test(path)) return objectSchema({ expected_revision: revisionSchema }, ['expected_revision'])
  if (path.endsWith('/calls/:call_id/answer')) return objectSchema({ expected_revision: revisionSchema, answer: {} }, ['expected_revision', 'answer'])
  if (path.endsWith('/results/:result_id/include')) return objectSchema({ agent_id: stringSchema, expected_context_revision: revisionSchema }, ['agent_id', 'expected_context_revision'])
  if (path.endsWith('/batch')) {
    const field = batchIdField(path)
    return objectSchema({ [field]: { ...stringArraySchema, maxItems: 128, items: { ...stringSchema, maxLength: 256 } } }, [field])
  }
  if (path.endsWith('/subagents')) return objectSchema({
    name: stringSchema,
    fork_context: { type: 'string', enum: ['full', 'compact', 'none'] },
    focus: stringSchema,
    model_reference: stringSchema,
    model_reasoning_effort: stringSchema,
    initial_prompt: { type: 'string' },
    initial_message: { type: 'string' },
    message: { type: 'string' }
  }, ['name', 'fork_context'])
  if (path.endsWith('/subagent-messages')) return objectSchema({ target_agent_id: stringSchema, message: stringSchema }, ['target_agent_id', 'message'])
  if (path.endsWith('/runtime/maintenance/run')) return objectSchema({ before: stringSchema })
  return objectSchema({})
}

function agentBody(): Json {
  return objectSchema({
    name: stringSchema,
    model_reference: stringSchema,
    model_reasoning_effort: stringSchema,
    policy_preset: stringSchema,
    message: { type: 'string' }
  }, ['name'])
}

function objectSchema(properties: Readonly<Record<string, Json>>, required: readonly string[] = []): Json {
  return { type: 'object', properties, required, additionalProperties: false }
}

function parameters(method: string, path: string): Json {
  const result: Json[] = []
  if (method === 'get' && path === '/api/v1/tasks/:task_id/audit') {
    result.push({ name: 'source', in: 'query', required: false, schema: { type: 'string', enum: ['core', 'executor'], default: 'core' } })
  }
  if (method === 'get' && (path === '/api/v1/projects/browse' || path === '/api/v1/tasks/:task_id/audit')) {
    result.push({ name: 'executor_id', in: 'query', required: false, schema: stringSchema })
  }
  for (const match of path.matchAll(/:([a-zA-Z0-9_]+)/g)) {
    result.push({ name: match[1] ?? '', in: 'path', required: true, schema: stringSchema })
  }
  if (path.startsWith('/api/v1/')) {
    result.push(
      { name: 'X-Lens-Client-Kind', in: 'header', required: true, schema: { type: 'string', enum: ['native', 'browser'] } },
      { name: 'X-Lens-Client-Mac', in: 'header', required: false, schema: stringSchema },
      { name: 'X-Lens-Hardware-Id', in: 'header', required: false, schema: stringSchema },
      { name: 'X-Lens-Browser-Fingerprint', in: 'header', required: false, schema: stringSchema },
      { name: 'X-Lens-Project-Id', in: 'header', required: false, schema: stringSchema }
    )
  }
  if (method === 'get' && (/\/audit$|\/tasks$|\/sessions$|\/runs$|\/steps$|\/calls$|\/artifacts$|\/context$|\/timeline$|\/model-attempts$|\/partitions$|\/turn-groups$|\/effects$|\/decisions$|\/logs$|\/traces$|\/agent-ops$/.test(path))) {
    result.push(
      { name: 'cursor', in: 'query', required: false, schema: stringSchema },
      { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 500 } }
    )
  }
  if (method === 'delete') result.push({ name: 'expected_revision', in: 'query', required: true, schema: revisionSchema })
  if (idempotentRoute(method, path)) result.push({ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', pattern: '^[A-Za-z0-9._:-]{1,128}$' } })
  return result
}

function idempotentRoute(method: string, path: string): boolean {
  return method === 'post' && (path === '/api/v1/tasks/:task_id/sessions'
    || path === '/api/v1/agents/:agent_id/messages'
    || path === '/api/v1/agents/:agent_id/side-questions'
    || path === '/api/v1/agents/:agent_id/side-questions/:side_agent_id/include'
    || path === '/api/v1/calls'
    || path.endsWith('/subagents')
    || path.endsWith('/subagent-messages'))
}

function responses(method: string, path: string): Json {
  const errors = errorResponses(path.startsWith('/api/v1/'))
  if (path === '/api/v1/agents/:agent_id/context/turn-groups/:turn_group_id/effects') {
    const nullableText = { anyOf: [stringSchema, { type: 'null' }] }
    const item = objectSchema({ call_id: stringSchema, workspace_id: stringSchema, capability_id: stringSchema,
      effect: stringSchema, state: stringSchema, outcome: nullableText, outcome_unknown: booleanSchema,
      parent_call_id: nullableText, revision: revisionSchema, step_ordinal: revisionSchema,
      classification: { type: 'string', enum: ['pending', 'unknown', 'coordinator', 'file_candidate', 'other_effect'] } },
    ['call_id', 'workspace_id', 'capability_id', 'effect', 'state', 'outcome', 'outcome_unknown', 'parent_call_id', 'revision', 'step_ordinal', 'classification'])
    const data = objectSchema({ turn_group_id: stringSchema, group_state: stringSchema, group_kind: stringSchema,
      context_revision: revisionSchema, active_run: booleanSchema, inventory: { type: 'string', enum: ['recorded_calls', 'unlinked_context'] },
      items: { type: 'array', items: item }, next_cursor: nullableText, collection_revision: revisionSchema },
    ['turn_group_id', 'group_state', 'group_kind', 'context_revision', 'active_run', 'inventory', 'items', 'next_cursor', 'collection_revision'])
    const schema = objectSchema({ data, correlation_id: stringSchema }, ['data', 'correlation_id'])
    return { '200': { description: 'Recorded turn effects; file candidates require a separate history preview', content: { 'application/json': { schema } } }, ...errors }
  }
  if (path === '/api/v1/agents/:agent_id/side-questions') {
    const nullableText = { anyOf: [{ type: 'string' }, { type: 'null' }] }
    const sideQuestion = objectSchema({ agent_id: stringSchema, session_id: stringSchema, run_id: stringSchema,
      source_context_revision: revisionSchema, source_turn_group_id: nullableText, question: stringSchema,
      answer: nullableText, state: stringSchema, outcome: nullableText, error_code: nullableText, created_at: stringSchema },
    ['agent_id', 'session_id', 'run_id', 'source_context_revision', 'source_turn_group_id', 'question', 'answer', 'state', 'outcome', 'error_code', 'created_at'])
    const data = method === 'get' ? objectSchema({ items: { type: 'array', items: sideQuestion, maxItems: 50 }, truncated: booleanSchema }, ['items', 'truncated']) : sideQuestion
    const schema = objectSchema({ data, correlation_id: stringSchema }, ['data', 'correlation_id'])
    return { [method === 'get' ? '200' : '201']: { description: 'Isolated side questions', content: { 'application/json': { schema } } }, ...errors }
  }
  if (path === '/api/v1/events') return { '200': { description: 'Server-sent RuntimeEvent stream', content: { 'text/event-stream': { schema: { type: 'string' } } } }, ...errors }
  if (path.endsWith('/runtime/metrics')) return { '200': { description: 'Prometheus metrics', content: { 'text/plain': { schema: { type: 'string' } } } }, ...errors }
  if (path === '/api/v1/projects/:project_id/workspaces/:workspace_id/shells') {
    const shell = objectSchema({ kind: { type: 'string', enum: executorShellKinds }, executable: stringSchema }, ['kind', 'executable'])
    const data = objectSchema({ shells: { type: 'array', items: shell, maxItems: 32 }, truncated: booleanSchema }, ['shells', 'truncated'])
    const schema = objectSchema({ data, correlation_id: stringSchema }, ['data', 'correlation_id'])
    return { '200': { description: 'Shell presets available on the selected Workspace Executor', content: { 'application/json': { schema } } }, ...errors }
  }
  if (path === '/api/v1/agents/:agent_id/context/idle-compaction') {
    const nullableString = { anyOf: [stringSchema, { type: 'null' }] }
    const data = objectSchema({ agent_id: stringSchema, enabled: booleanSchema, global_enabled: booleanSchema,
      state: { type: 'string', enum: ['disabled', 'waiting', 'running', 'succeeded', 'failed', 'superseded', 'interrupted'] },
      revision: revisionSchema, last_context_revision: { anyOf: [revisionSchema, { type: 'null' }] },
      last_started_at: nullableString, last_finished_at: nullableString, last_error_code: nullableString,
      last_attempt_id: nullableString, last_attempt_usage: { anyOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] },
      idle_ms: { type: 'integer', minimum: 60000 }, threshold_percent: { type: 'integer', minimum: 1, maximum: 100 } },
    ['agent_id', 'enabled', 'global_enabled', 'state', 'revision', 'last_context_revision', 'last_started_at', 'last_finished_at', 'last_error_code', 'last_attempt_id', 'last_attempt_usage', 'idle_ms', 'threshold_percent'])
    const schema = objectSchema({ data, correlation_id: stringSchema }, ['data', 'correlation_id'])
    return { '200': { description: 'Idle Compaction settings and latest status', content: { 'application/json': { schema } } }, ...errors }
  }
  if (path === '/api/v1/projects/:project_id/skills') {
    const source = objectSchema({ workspace_index: { type: 'integer', minimum: 1 }, path: stringSchema }, ['workspace_index', 'path'])
    const item = objectSchema({ capability_id: stringSchema, name: stringSchema, description: { type: 'string' }, source, outdated_agents: revisionSchema }, ['capability_id', 'name', 'description'])
    const issue = objectSchema({ code: stringSchema, source, retained: booleanSchema, reason: stringSchema, capability_id: stringSchema, selected_source: source }, ['code', 'source'])
    const data = objectSchema({ project_revision: revisionSchema, disabled_skill_ids: { type: 'array', items: stringSchema },
      skills: { type: 'array', items: item }, discovery_available: booleanSchema, unshared_executors: stringArraySchema,
      issues: { type: 'array', items: issue } }, ['project_revision', 'disabled_skill_ids', 'skills'])
    const schema = objectSchema({ data, correlation_id: stringSchema, meta: { type: 'object', additionalProperties: true } }, ['data', 'correlation_id'])
    return { '200': { description: 'Project Skill availability and disabled identifiers', content: { 'application/json': { schema } } }, ...errors }
  }
  if (path === '/api/v1/calls/revert-preview') {
    const text = { type: 'string' } as const
    const preview = objectSchema({ path: stringSchema, current_hash: text, target_hash: text, current_text: text, target_text: text,
      current_exists: booleanSchema, target_exists: booleanSchema, binary: booleanSchema, truncated: booleanSchema },
    ['path', 'current_hash', 'target_hash', 'current_text', 'target_text', 'current_exists', 'target_exists', 'binary', 'truncated'])
    const data = objectSchema({
      revertable: booleanSchema,
      calls: { type: 'array', items: objectSchema({ call_id: stringSchema, found: booleanSchema, status: text,
        sequence: { type: 'integer', minimum: 0 }, paths: { type: 'array', items: text } }, ['call_id', 'found', 'status', 'sequence', 'paths']) },
      conflicts: { type: 'array', items: objectSchema({ call_id: stringSchema, path: text, reason: stringSchema }, ['call_id', 'path', 'reason']) },
      files: { type: 'array', items: objectSchema({ path: stringSchema, action: { type: 'string', enum: ['restored', 'deleted'] } }, ['path', 'action']) },
      preview: { anyOf: [preview, { type: 'null' }] }
    }, ['revertable', 'calls', 'conflicts', 'files'])
    const schema = objectSchema({ data, correlation_id: stringSchema, meta: { type: 'object', additionalProperties: true } }, ['data', 'correlation_id'])
    return { '200': { description: 'File history simulation and optional bounded file preview', content: { 'application/json': { schema } } }, ...errors }
  }
  if (path === '/api/v1/artifacts/:artifact_id') {
    const content = { 'application/octet-stream': { schema: { type: 'string', contentEncoding: 'binary' } } }
    return {
      '200': { description: 'Artifact bytes', content },
      '206': { description: 'Artifact byte range', content },
      ...errors
    }
  }
  const status = method === 'post' && (/\/projects$|\/workspaces$|\/tasks$|\/sessions$|\/agents$|\/subagents$|\/context-overrides$|\/context\/fork$|\/results\/:result_id\/include$/.test(path)) ? '201'
    : method === 'post' && (path === '/health/shutdown' || path.endsWith('/messages') || path === '/api/v1/calls' || path.endsWith('/subagent-messages') || path.endsWith('/side-questions/:side_agent_id/include')) ? '202'
      : '200'
  return { [status]: { description: 'Success', content: { 'application/json': { schema: { '$ref': '#/components/schemas/Success' } } } }, ...errors }
}

function errorResponses(protectedRoute: boolean): Readonly<Record<string, Json>> {
  const response = { description: 'Error', content: { 'application/json': { schema: { '$ref': '#/components/schemas/Error' } } } }
  return Object.fromEntries(['400', ...(protectedRoute ? ['401'] : []), '403', '404', '409', '413', '416', '422', '428', '500', '502', '503'].map((status) => [status, response]))
}

function operationId(method: string, path: string): string {
  return `${method}_${path.replace(/^\/api\/v1\//, '').replace(/^\//, '').replace(/[:/.-]+/g, '_') || 'root'}`
}

function fastifyRequestError(error: unknown): LensError | null {
  if (typeof error !== 'object' || error === null || !('statusCode' in error)) return null
  const status = error.statusCode
  if (typeof status !== 'number' || status < 400 || status >= 500) return null
  const code = 'code' in error && typeof error.code === 'string' ? error.code : 'INVALID_REQUEST'
  return new LensError(code, status, 'The request could not be parsed.')
}

function clientSignal(request: FastifyRequest, reply: FastifyReply): AbortSignal {
  const controller = new AbortController()
  const abort = (): void => controller.abort()
  const dispose = (): void => {
    request.raw.off('aborted', abort)
    reply.raw.off('close', abort)
  }
  request.raw.once('aborted', abort)
  reply.raw.once('close', abort)
  reply.raw.once('finish', dispose)
  if (request.socket.destroyed || reply.raw.destroyed) abort()
  return controller.signal
}

function resolveProjectId(request: FastifyRequest, fallback: string): string {
  const params = request.params as Readonly<Record<string, unknown>>
  const queryValue = request.query as Readonly<Record<string, unknown>>
  const header = request.headers['x-lens-project-id']
  const value = params.project_id ?? queryValue.project_id ?? (Array.isArray(header) ? header[0] : header) ?? fallback
  return text(value, 'project_id')
}

/**
 * Compatibility layer between the Store's row shape and the documented wire contract.
 *
 * 02A defines pagination as `next_cursor`/`collection_revision` and every entity summary as
 * `<entity>_id` (`ProjectSummary.project_id` and so on). The Store hands back raw SQLite rows,
 * whose primary key column is `id`, and the page helper emits camelCase, so responses have
 * never matched those schemas. A client written against the documents reads `project_id`,
 * gets `undefined`, and sends `X-Lens-Project-Id: undefined` — which 404s every subsequent
 * request.
 *
 * This normalises at the response boundary so all Routes are covered at once. It is a shim:
 * the durable fix is for each Route to return its documented field names, or for the Store to
 * map rows to wire records. Both `id` and `<entity>_id` are emitted so existing readers of
 * `id` keep working.
 *
 * Free-form subtrees are left byte-identical. Capability `inputSchema`/`outputSchema` are JSON
 * Schema, and Call input, Result content, error details and model payloads are caller or model
 * data; renaming keys inside them would corrupt meaning rather than translate it.
 */
const OPAQUE_KEYS: ReadonlySet<string> = new Set([
  'inputSchema', 'outputSchema', 'input_schema', 'output_schema',
  'input', 'content', 'details', 'payload', 'preparation', 'usage', 'metadata',
  'answer', 'prompt', 'arguments', 'structured', 'document', 'config', 'request', 'observation'
])

// Core mints identifiers as `<entity>_<uuid>`, so the documented field name is derivable from
// the value itself rather than from a per-Route table.
const PREFIXED_ID = /^([a-z][a-z0-9]*)_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

function wireShape(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => wireShape(entry))
  if (typeof value !== 'object' || value === null) return value
  const source = value as Record<string, unknown>
  const result: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(source)) {
    const name = key === 'nextCursor' ? 'next_cursor' : key === 'collectionRevision' ? 'collection_revision' : key
    result[name] = OPAQUE_KEYS.has(key) ? entry : wireShape(entry)
  }
  if (typeof source.id === 'string') {
    const prefix = PREFIXED_ID.exec(source.id)?.[1]
    if (prefix !== undefined && !(`${prefix}_id` in result)) result[`${prefix}_id`] = source.id
  }
  return result
}

// Transient conditions the caller may retry unchanged: not-ready, timeouts, upstream
// failures and rate limits. A 4xx is the caller's own request and is not retryable.
function retryableFailure(status: number): boolean {
  return status === 408 || status === 429 || status >= 500
}

function routePath(request: FastifyRequest): string {
  return request.routeOptions.url ?? 'unmatched'
}

function idempotencyKey(request: FastifyRequest, missingCode: string): string {
  const value = request.headers['idempotency-key']
  if (value === undefined) fail(missingCode, 428, 'Idempotency-Key is required.')
  if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(value)) {
    fail('IDEMPOTENCY_KEY_INVALID', 400, 'Idempotency-Key is invalid.')
  }
  return value
}

function body(request: FastifyRequest): Readonly<Record<string, unknown>> {
  return record(request.body, 'body')
}

function query(request: FastifyRequest): Readonly<Record<string, unknown>> {
  return request.query as Readonly<Record<string, unknown>>
}

function queryRevision(request: FastifyRequest): number {
  const value = query(request).expected_revision
  return expectedRevision(typeof value === 'string' ? Number(value) : value)
}

function param(request: FastifyRequest, name: string): string {
  return text((request.params as Readonly<Record<string, unknown>>)[name], name, 256)
}

function pageOptions(request: FastifyRequest, limits: { readonly pageSizeDefault: number; readonly pageSizeMax: number }): { readonly cursor?: string; readonly limit: number } {
  const values = query(request)
  const cursor = optionalText(values.cursor, 'cursor', 4096)
  const rawLimit = values.limit === undefined ? limits.pageSizeDefault : typeof values.limit === 'string' ? Number(values.limit) : values.limit
  const limit = Math.min(integer(rawLimit, 'limit', 1), limits.pageSizeMax)
  return { ...(cursor === undefined ? {} : { cursor }), limit }
}

function paths(value: unknown): readonly string[] {
  return strings(value, 'paths')
}

function validatedWorkspacePaths(value: Json): readonly string[] {
  if (!jsonObject(value)) fail('WORKSPACE_INVALID', 400, 'Executor rejected the Workspace paths.')
  return strings(value.resolved_paths, 'resolved_paths')
}

function strings(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value) || value.length === 0 || value.some((entry) => typeof entry !== 'string' || entry.length === 0)) fail('INVALID_INPUT', 400, `${field} must be a non-empty string array.`)
  return value as readonly string[]
}

function stringValue(value: Json | undefined): string {
  if (typeof value !== 'string') fail('DATABASE_CORRUPT', 503, 'A stored string field is invalid.')
  return value
}

function rejectReservedFields(value: unknown): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return
  for (const key of ['source', 'role', 'authority', 'client_id']) {
    if (key in value) fail('RESERVED_FIELD', 400, `Request field ${key} is reserved.`)
  }
}

function jsonObject(value: Json | undefined): value is Readonly<Record<string, Json>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
