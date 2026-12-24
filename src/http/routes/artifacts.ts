import type { FastifyRequest, FastifyReply, HTTPMethods, RouteHandlerMethod } from 'fastify'
import { MIMEType } from 'node:util'
import { fail, type Json } from '../../core/domain.js'
import type { ArtifactStore } from '../../runtime/artifacts.js'
import type { Store } from '../../store/store.js'

interface ArtifactRouteDependencies {
  readonly route: (method: HTTPMethods, path: string, handler: RouteHandlerMethod) => void
  readonly store: Pick<Store, 'listArtifacts' | 'getArtifact'>
  readonly artifacts: Pick<ArtifactStore, 'read'>
  readonly clientSignal: (request: FastifyRequest, reply: FastifyReply) => AbortSignal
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
    const size = Number(artifact.size_bytes)
    const etag = `"${stringValue(artifact.sha256)}"`
    const ifNoneMatch = request.headers['if-none-match']
    if (request.headers.range === undefined && typeof ifNoneMatch === 'string' && matchesEtag(ifNoneMatch, etag)) {
      return reply.status(304)
        .header('cache-control', 'no-store')
        .header('etag', etag)
        .send()
    }
    let range: { readonly start: number; readonly end: number } | null
    try {
      range = byteRange(request.headers.range, size)
    } catch (error) {
      reply.header('content-range', `bytes */${size}`)
      throw error
    }
    const bytes = await artifacts.read(artifact, range, dependencies.clientSignal(request, reply))
    let media = 'application/octet-stream'
    try { media = new MIMEType(stringValue(artifact.media_type)).essence } catch { /* Unknown media is downloaded as binary. */ }
    reply.type(media)
      .header('cache-control', 'no-store')
      .header('x-content-type-options', 'nosniff')
      .header('content-disposition', 'attachment')
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('accept-ranges', 'bytes')
      .header('etag', etag)
    if (range === null) return reply.header('content-length', bytes.byteLength).send(bytes)
    return reply.status(206)
      .header('content-length', bytes.byteLength)
      .header('content-range', `bytes ${range.start}-${range.end}/${size}`)
      .send(bytes)
  })
}

function matchesEtag(header: string, etag: string): boolean {
  if (header.trim() === '*') return true
  return header.split(',').some(token => {
    const cleaned = token.trim().replace(/^W\//u, '')
    return cleaned === etag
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
