import { isIP } from 'node:net'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { expectedRevision, integer, optionalText, record, text } from '../core/codec.js'
import { isRelayed, loopbackAddress } from '../core/access-policy.js'
import { fail, LensError, type Json } from '../core/domain.js'
import { componentIdentity } from '../core/identity.js'
import { ExecutorCallError } from '../adapters/executor.js'
import type { RuntimeRecord } from '../runtime/observability.js'
import type { Dependencies } from './types.js'

const UNSIGNED_INT = /^\d+$/u

export async function projectExecutorOperation<T>(operation: () => Promise<T>): Promise<T> {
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

export function runtimeMeta(dependencies: Dependencies, projectId: string): Readonly<Record<string, Json>> {
  const runtime = dependencies.runtime(projectId)
  return {
    metadata_revision: String(metadataRevision(dependencies)),
    config_digest: dependencies.config.current.digest,
    pair_digest: dependencies.pair.pairDigest,
    runtime_contract_digest: runtime.contractDigest(),
    project_capabilities_digest: runtime.capabilitiesDigest(),
    access_contract: accessContract(dependencies)
  }
}

export function accessContract(dependencies: Dependencies): Readonly<Record<string, Json>> {
  const host = dependencies.config.current.config.listen.host
  const loopback = host === '127.0.0.1' || host === '::1' || host === 'localhost'
  return {
    provider: 'core',
    mode: loopback ? 'loopback' : 'lan'
  }
}

export function componentSummary(): Readonly<Record<string, Json>> {
  const identity = componentIdentity()
  return {
    component: identity.component,
    software_version: identity.softwareVersion,
    protocols: { ...identity.protocols },
    protocol_digests: { ...identity.protocolDigests },
    pid: process.pid
  }
}

export function requireLoopback(request: FastifyRequest): void {
  if (!loopbackAddress(request.socket.remoteAddress) || isRelayed(request.headers)) {
    fail('SHUTDOWN_FORBIDDEN', 403, 'Shutdown may only be requested from the local machine.')
  }
}

export function rateLimitPeer(request: FastifyRequest): string {
  const remote = request.socket.remoteAddress ?? ''
  if (loopbackAddress(remote) && isRelayed(request.headers)) {
    const raw = request.headers['x-forwarded-for']
    const first = (Array.isArray(raw) ? raw[0] : raw)?.split(',')[0]?.trim() ?? ''
    if (first.length > 0 && isIP(first) !== 0) return `relay:${first}`
  }
  return remote
}

export function schemaDetails(error: object): Readonly<Record<string, Json>> {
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

export function executorId(value: unknown): string {
  if (value === undefined || value === 'remote') return 'remote'
  if (typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u.test(value)) return value
  fail('EXECUTOR_INVALID', 400, 'executor_id must be a configured Executor identifier.')
}

export async function validateWorkspacePaths(dependencies: Pick<Dependencies, 'executor'>, workspacePaths: readonly string[], createIfMissing: boolean): Promise<Json> {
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

export function wholePage(items: readonly unknown[], dependencies: Dependencies): Readonly<Record<string, Json>> {
  return {
    items: items as Json,
    next_cursor: null,
    collection_revision: String(dependencies.store.stateRevision())
  }
}

export function archiveMode(request: FastifyRequest): 'active' | 'archived' | 'all' {
  const value = query(request).archive
  return value === 'archived' || value === 'all' ? value : 'active'
}

export function pageDirection(request: FastifyRequest): 'forward' | 'backward' {
  return query(request).direction === 'backward' ? 'backward' : 'forward'
}

export function batchRead(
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

export function recordWindow(items: readonly RuntimeRecord[], limit: number): Readonly<Record<string, Json>> {
  return {
    items: items as unknown as Json,
    next_sequence: items.at(-1)?.sequence ?? null,
    has_more: items.length >= limit
  } as Readonly<Record<string, Json>>
}

export function configMeta(dependencies: Dependencies): Readonly<Record<string, Json>> {
  return {
    config_digest: dependencies.config.current.digest,
    file_digest: dependencies.config.current.fileDigest,
    metadata_revision: String(metadataRevision(dependencies)),
    pending_restart: dependencies.config.current.pendingRestart,
    error: dependencies.config.current.error
  }
}

export function metadataRevision(dependencies: Dependencies): number {
  return dependencies.config.current.metadataRevision + dependencies.pair.metadataRevision
}

export function fastifyRequestError(error: unknown): LensError | null {
  if (typeof error !== 'object' || error === null || !('statusCode' in error)) return null
  const status = error.statusCode
  if (typeof status !== 'number' || status < 400 || status >= 500) return null
  const code = 'code' in error && typeof error.code === 'string' ? error.code : 'INVALID_REQUEST'
  return new LensError(code, status, 'The request could not be parsed.')
}

export function clientSignal(request: FastifyRequest, reply: FastifyReply): AbortSignal {
  const controller = new AbortController()
  const dispose = (): void => {
    request.raw.off('aborted', abort)
    reply.raw.off('close', abort)
    reply.raw.off('finish', dispose)
  }
  const abort = (): void => {
    dispose()
    controller.abort()
  }
  request.raw.once('aborted', abort)
  reply.raw.once('close', abort)
  reply.raw.once('finish', dispose)
  if (request.socket.destroyed || reply.raw.destroyed) abort()
  return controller.signal
}

export function resolveProjectId(request: FastifyRequest, fallback: string): string {
  const params = request.params as Readonly<Record<string, unknown>>
  const queryValue = request.query as Readonly<Record<string, unknown>>
  const header = request.headers['x-lens-project-id']
  const value = params.project_id ?? queryValue.project_id ?? (Array.isArray(header) ? header[0] : header) ?? fallback
  return text(value, 'project_id')
}

const OPAQUE_KEYS: ReadonlySet<string> = new Set([
  'inputSchema', 'outputSchema', 'input_schema', 'output_schema',
  'input', 'content', 'details', 'payload', 'preparation', 'usage', 'metadata',
  'answer', 'prompt', 'arguments', 'structured', 'document', 'config', 'request', 'observation'
])

const PREFIXED_ID = /^([a-z][a-z0-9]*)_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

export function wireShape(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => wireShape(entry))
  if (typeof value !== 'object' || value === null) return value
  const source = value as Record<string, unknown>
  const result: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(source)) {
    const name = key === 'nextCursor' ? 'next_cursor' : key === 'collectionRevision' ? 'collection_revision' : key
    const projected = OPAQUE_KEYS.has(key) ? entry : wireShape(entry)
    Object.defineProperty(result, name, { value: projected, enumerable: true, configurable: true, writable: true })
  }
  if (typeof source.id === 'string') {
    const prefix = PREFIXED_ID.exec(source.id)?.[1]
    const alias = prefix === undefined ? undefined : `${prefix}_id`
    if (alias !== undefined && !Object.hasOwn(result, alias)) {
      Object.defineProperty(result, alias, { value: source.id, enumerable: true, configurable: true, writable: true })
    }
  }
  return result
}

export function retryableFailure(status: number): boolean {
  return status === 408 || status === 429 || status >= 500
}

export function routePath(request: FastifyRequest): string {
  return request.routeOptions.url ?? 'unmatched'
}

export function idempotencyKey(request: FastifyRequest, missingCode: string): string {
  const value = request.headers['idempotency-key']
  if (value === undefined) fail(missingCode, 428, 'Idempotency-Key is required.')
  if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(value)) {
    fail('IDEMPOTENCY_KEY_INVALID', 400, 'Idempotency-Key is invalid.')
  }
  return value
}

export function body(request: FastifyRequest): Readonly<Record<string, unknown>> {
  return record(request.body, 'body')
}

export function query(request: FastifyRequest): Readonly<Record<string, unknown>> {
  return request.query as Readonly<Record<string, unknown>>
}

function parseUnsignedQueryInt(value: unknown): unknown {
  if (typeof value !== 'string') return value
  return UNSIGNED_INT.test(value) ? Number(value) : NaN
}

export function queryRevision(request: FastifyRequest): number {
  return expectedRevision(parseUnsignedQueryInt(query(request).expected_revision))
}

export function param(request: FastifyRequest, name: string): string {
  return text((request.params as Readonly<Record<string, unknown>>)[name], name, 256)
}

export function pageOptions(request: FastifyRequest, limits: { readonly pageSizeDefault: number; readonly pageSizeMax: number }): { readonly cursor?: string; readonly limit: number } {
  const values = query(request)
  const cursor = optionalText(values.cursor, 'cursor', 4096)
  const rawLimit = values.limit === undefined ? limits.pageSizeDefault : parseUnsignedQueryInt(values.limit)
  const limit = Math.min(integer(rawLimit, 'limit', 1), limits.pageSizeMax)
  return { ...(cursor === undefined ? {} : { cursor }), limit }
}

export function paths(value: unknown): readonly string[] {
  return strings(value, 'paths')
}

export function validatedWorkspacePaths(value: Json): readonly string[] {
  if (!jsonObject(value)) fail('WORKSPACE_INVALID', 400, 'Executor rejected the Workspace paths.')
  return strings(value.resolved_paths, 'resolved_paths')
}

export function strings(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value) || value.length === 0 || value.some((entry) => typeof entry !== 'string' || entry.length === 0)) {
    fail('INVALID_INPUT', 400, `${field} must be a non-empty string array.`)
  }
  return value as readonly string[]
}

export function stringValue(value: Json | undefined): string {
  if (typeof value !== 'string') fail('DATABASE_CORRUPT', 503, 'A stored string field is invalid.')
  return value
}

export function rejectReservedFields(value: unknown): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return
  for (const key of ['source', 'role', 'authority', 'client_id']) {
    if (Object.hasOwn(value, key)) fail('RESERVED_FIELD', 400, `Request field ${key} is reserved.`)
  }
}

export function jsonObject(value: Json | undefined): value is Readonly<Record<string, Json>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
