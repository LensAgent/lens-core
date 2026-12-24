import { randomUUID } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import Fastify, { type FastifyInstance, type FastifyRequest, type HTTPMethods, type RouteHandlerMethod } from 'fastify'
import { ConfigFiles } from '../config/files.js'
import { digest } from '../core/codec.js'
import { assertRequestOrigin, localPairingRequest, relayProtocol } from '../core/access-policy.js'
import { fail, LensError, type Json } from '../core/domain.js'
import type { RunAuthority } from '../contracts/authorization.js'
import { ExecutorClient } from '../adapters/executor.js'
import type { Document, IngressCommand } from '../store/store.js'
import { globalAccessRoute, routePermissions } from './access.js'
import {
  clientSignal,
  executorId,
  fastifyRequestError,
  idempotencyKey,
  pageOptions,
  param,
  rateLimitPeer,
  rejectReservedFields,
  resolveProjectId,
  retryableFailure,
  routePath,
  schemaDetails,
  stringValue,
  wireShape
} from './helpers.js'
import { requestBody } from './schemas.js'
import { registerArtifactRoutes } from './routes/artifacts.js'
import { registerConfigRoutes } from './routes/config.js'
import { registerProjectRoutes } from './routes/projects.js'
import { registerAgentRoutes } from './routes/agents.js'
import { registerContextRoutes } from './routes/context.js'
import { registerExecutionRoutes } from './routes/execution.js'
import type { Dependencies, RequestContext, RouteKit, RouteSpec } from './types.js'

const CORRELATION_ID = /^[A-Za-z0-9._:-]{1,128}$/u

export function createServer(dependencies: Dependencies): FastifyInstance {
  const app = Fastify({
    logger: false,
    bodyLimit: 4 * 1024 * 1024,
    genReqId(request) {
      const header = request.headers['x-correlation-id']
      const value = Array.isArray(header) ? header[0] : header
      return typeof value === 'string' && CORRELATION_ID.test(value) ? value : randomUUID()
    },
    ajv: { customOptions: { removeAdditional: false } },
    ...(dependencies.https === undefined ? {} : { https: dependencies.https })
  })
  app.server.headersTimeout = 15_000

  let managedFiles: ConfigFiles | undefined
  const files = (): ConfigFiles => managedFiles ??= new ConfigFiles(dirname(dependencies.config.path), () => {
    const config = dependencies.config.current
    const reserved = new Set([
      dependencies.config.path,
      dependencies.pair.path,
      resolve(dependencies.config.root, process.env.LENS_AUDIT_CONFIG ?? 'config/audit.json')
    ])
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
  const specs: RouteSpec[] = []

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
    if (matchedPath === '/health/shutdown' && !assertRequestOrigin(request.headers, request.socket.remoteAddress, dependencies.config.current.config.tls.enabled, dependencies.config.current.config.listen.host)) {
      fail('REQUEST_ORIGIN_FORBIDDEN', 403, 'The request origin is not allowed.')
    }
    if (!matchedPath.startsWith('/api/v1/')) return
    if (!requestTls(request) && !localPairingRequest(request.socket.remoteAddress, request.headers)) {
      fail('HTTPS_REQUIRED', 403, 'Remote clients must use HTTPS.')
    }
    if (!assertRequestOrigin(request.headers, request.socket.remoteAddress, dependencies.config.current.config.tls.enabled, dependencies.config.current.config.listen.host)) {
      fail('REQUEST_ORIGIN_FORBIDDEN', 403, 'The request origin is not allowed.')
    }
    if (matchedPath.startsWith('/api/v1/pair/')) {
      reply.header('Cache-Control', 'no-store')
      if (matchedPath.endsWith('/start') || matchedPath.endsWith('/confirm')) {
        const now = performance.now()
        if (now >= windowEnd) { pairAttempts.clear(); windowEnd = now + 60_000 }
        const peer = rateLimitPeer(request)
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
    if (authority !== undefined) {
      const global = globalAccessRoute(matchedPath)
      for (const permission of routePermissions(request.method, matchedPath)) {
        dependencies.pair.validateAuthority(authority, permission, global ? undefined : targetProject)
      }
    }
    contexts.set(request, { ingress, projectId: targetProject })
  })

  app.addHook('preSerialization', async (request, _reply, payload) => {
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return payload
    const envelope = payload as Record<string, unknown>
    if (!('data' in envelope) && !('error' in envelope)) return payload
    const normalized = 'data' in envelope ? { ...envelope, data: wireShape(envelope.data) } : envelope
    if (typeof normalized.correlation_id === 'string') return normalized
    return { ...normalized, correlation_id: request.id }
  })

  app.addHook('onResponse', (request, reply, done) => {
    const path = routePath(request)
    if (path.startsWith('/api/v1/pair/') || reply.statusCode === 401 || reply.statusCode === 403) {
      dependencies.audit?.record('security', path, { status: reply.statusCode, client: contexts.get(request)?.ingress.authorization?.clientId })
    }
    const started = starts.get(request) ?? performance.now()
    const headerScope = request.headers['x-lens-project-id']
    const queryScope = (request.query as Readonly<Record<string, unknown>>).project_id
    const scope = typeof headerScope === 'string' ? headerScope : typeof queryScope === 'string' ? queryScope : undefined
    dependencies.observability.record('http', path, reply.statusCode < 400 ? 'success' : 'failed', performance.now() - started, {
      status: reply.statusCode,
      ...(reply.statusCode >= 400 && typeof scope === 'string' ? { requested_project_id: scope } : {})
    })
    done()
  })

  const route = (method: HTTPMethods, path: string, handler: RouteHandlerMethod): void => {
    const normalizedMethod = method.toLowerCase()
    specs.push({ method: normalizedMethod, path })
    const bodySchema = requestBody(normalizedMethod, path)
    const global = globalAccessRoute(path)
    app.route({
      method,
      url: path,
      preHandler: async (request, reply) => {
        if (!path.startsWith('/api/v1/') || path.startsWith('/api/v1/pair/')) return
        const context = contexts.get(request)
        if (context?.ingress.authorization === undefined) fail('TRUSTED_INGRESS_REQUIRED', 500, 'Trusted client authorization is missing.')
        const targetProject = path.includes(':project_id') ? param(request, 'project_id') : context.projectId
        let authority = context.ingress.authorization
        for (const permission of routePermissions(request.method, path)) {
          authority = dependencies.pair.validateAuthority(authority, permission, global ? undefined : targetProject)
        }
        if (!global) {
          dependencies.store.getProject(targetProject)
          dependencies.runtime(targetProject)
        }
        if (path.startsWith('/api/v1/config')) reply.header('Cache-Control', 'no-store')
        contexts.set(request, { ...context, projectId: targetProject, ingress: { ...context.ingress, authorization: authority } })
        rejectReservedFields(request.body)
      },
      handler: function (request, reply) {
        const context = contexts.get(request)
        const authority = context?.ingress.authorization
        return authority === undefined
          ? handler.call(this, request, reply)
          : ExecutorClient.withAuthority(authority, () => handler.call(this, request, reply), global ? undefined : context?.projectId)
      },
      ...(bodySchema === null ? {} : { schema: { body: bodySchema } })
    })
  }

  const project = (request: FastifyRequest): string => {
    const context = contexts.get(request)
    if (context === undefined) fail('TRUSTED_INGRESS_REQUIRED', 500, 'Trusted ingress is missing.')
    return context.projectId
  }

  const requestAuthority = (request: FastifyRequest): RunAuthority => {
    const authority = contexts.get(request)?.ingress.authorization
    if (authority === undefined) fail('TRUSTED_INGRESS_REQUIRED', 500, 'Trusted client authorization is missing.')
    return authority
  }

  const page = (request: FastifyRequest): ReturnType<typeof pageOptions> => pageOptions(request, dependencies.config.current.config.snapshot)

  const storageStats = (): Document => {
    const retention = dependencies.config.current.config.historyRetention
    return dependencies.store.storageStats(retention.idempotencyResponseDays ?? 30, retention.attemptRequestDays ?? 30, retention.attemptRequestMinPerAgent ?? 100)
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

  const endpoint = (value: unknown): ExecutorClient => {
    const selected = executorId(value)
    if (dependencies.executorRouter) return dependencies.executorRouter.endpoint(selected)
    if (selected === 'remote') return dependencies.executor
    if (selected !== 'local') fail('EXECUTOR_NOT_CONFIGURED', 409, 'Executor is not configured.')
    if (!dependencies.localExecutor) fail('LOCAL_EXECUTOR_NOT_CONFIGURED', 409, 'Local Executor is not configured.')
    return dependencies.localExecutor
  }

  const kit: RouteKit = {
    dependencies,
    route,
    specs,
    files,
    context: (request) => contexts.get(request),
    project,
    requestAuthority,
    requestTls,
    page,
    storageStats,
    ingressCommand,
    endpoint,
    replyClientSignal: clientSignal
  }

  registerConfigRoutes(kit)
  registerProjectRoutes(kit)
  registerAgentRoutes(kit)
  registerContextRoutes(kit)
  registerExecutionRoutes(kit)
  registerArtifactRoutes({ route, store: dependencies.store, artifacts: dependencies.artifacts, project, page, param, stringValue, clientSignal })

  app.setNotFoundHandler((_request, reply) => reply.status(404).send({
    error: { code: 'ROUTE_NOT_FOUND', message: 'The requested Route does not exist.', retryable: false, details: {} }
  }))
  return app
}
