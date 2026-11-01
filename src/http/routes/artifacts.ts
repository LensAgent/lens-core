import type { FastifyRequest, HTTPMethods, RouteHandlerMethod } from 'fastify'
import { fail, type Json } from '../../core/domain.js'
import type { ArtifactStore } from '../../runtime/artifacts.js'
import type { Store } from '../../store/store.js'

interface ArtifactRouteDependencies {
  readonly route: (method: HTTPMethods, path: string, handler: RouteHandlerMethod) => void
  readonly store: Pick<Store, 'listArtifacts' | 'getArtifact'>
  readonly artifacts: Pick<ArtifactStore, 'read'>
  readonly project: (request: FastifyRequest) => string
  readonly page: (request: FastifyRequest) => Parameters<Store['listArtifacts']>[1]
  readonly param: (request: FastifyRequest, name: string) => string
  readonly stringValue: (value: Json | undefined) => string
}

export function registerArtifactRoutes(dependencies: ArtifactRouteDependencies): void {
  const { route, store, artifacts, project, page, param, stringValue } = dependencies
  route('GET', '/api/v1/artifacts', (request) => ({ data: store.listArtifacts(project(request), page(request)) }))
  route('GET', '/api/v1/artifacts/:artifact_id/metadata', (request) => ({ data: store.getArtifact(project(request), param(request, 'artifact_id')) }))
  route('GET', '/api/v1/artifacts/:artifact_id', async (request, reply) => {
    const artifact = store.getArtifact(project(request), param(request, 'artifact_id'))
    const bytes = await artifacts.read(artifact)
    const range = byteRange(request.headers.range, bytes.byteLength)
    reply.type(stringValue(artifact.media_type))
      .header('accept-ranges', 'bytes')
      .header('etag', `"${stringValue(artifact.sha256)}"`)
    if (range === null) return reply.header('content-length', bytes.byteLength).send(bytes)
    const content = bytes.subarray(range.start, range.end + 1)
    return reply.status(206)
      .header('content-length', content.byteLength)
      .header('content-range', `bytes ${range.start}-${range.end}/${bytes.byteLength}`)
      .send(content)
  })
}

function byteRange(value: string | string[] | undefined, size: number): { readonly start: number; readonly end: number } | null {
  if (value === undefined) return null
  if (Array.isArray(value)) fail('RANGE_NOT_SATISFIABLE', 416, 'Only one byte range is supported.', { size })
  const match = /^bytes=(\d*)-(\d*)$/.exec(value)
  if (match === null || (match[1] === '' && match[2] === '')) fail('RANGE_NOT_SATISFIABLE', 416, 'The byte range is invalid.', { size })
  const first = match[1] === '' ? null : Number(match[1])
  const last = match[2] === '' ? null : Number(match[2])
  if ((first !== null && !Number.isSafeInteger(first)) || (last !== null && !Number.isSafeInteger(last)) || (first === null && last === 0) || size === 0) {
    fail('RANGE_NOT_SATISFIABLE', 416, 'The byte range is invalid.', { size })
  }
  if (first === null) return { start: Math.max(0, size - (last ?? 0)), end: size - 1 }
  if (first >= size || (last !== null && last < first)) fail('RANGE_NOT_SATISFIABLE', 416, 'The byte range is outside the Artifact.', { size })
  return { start: first, end: last === null ? size - 1 : Math.min(last, size - 1) }
}
