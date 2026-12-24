import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, rename, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { objectHeader, scanStoredObject } from '../store/stored-object.js'
import { beginStorageAccess, requestStorageWarm } from '../store/file-activity.js'
import { fail, LensError, type ArtifactOutput, type Json } from '../core/domain.js'
import type { Document, Store } from '../store/store.js'

const maximumArtifactBytes = 64 * 1024 * 1024

function artifactSize(artifact: Document): number {
  const size = Number(artifact.size_bytes)
  if (!Number.isSafeInteger(size) || size < 0) fail('ARTIFACT_METADATA_INVALID', 503, 'Invalid Artifact size.')
  if (size > maximumArtifactBytes) fail('ARTIFACT_READ_LIMIT', 413, 'Artifact exceeds the 64 MiB verification limit.')
  return size
}

export class ArtifactStore {
  readonly root: string
  #fileTail: Promise<unknown> = Promise.resolve()

  constructor(root: string, directory: string, readonly store: Store, readonly mode: 'filesystem' | 'content_addressed') {
    this.root = resolve(root, directory)
  }

  // Objects keep a stable path across hot/raw and cold/zstd storage; `sha256`/`size_bytes` describe the original, uncompressed content
  // (so identical logical content still dedups by hash regardless of compression, and API
  // consumers see the size they'll actually get back from read()) rather than the stored form.
  save(projectId: string, artifacts: readonly ArtifactOutput[]): Promise<readonly string[]> {
    return this.#mutate(() => this.#save(projectId, artifacts))
  }

  async #save(projectId: string, artifacts: readonly ArtifactOutput[]): Promise<readonly string[]> {
    if (artifacts.some((artifact) => artifact.bytes.byteLength > maximumArtifactBytes)) fail('ARTIFACT_WRITE_LIMIT', 413, 'Artifact exceeds the 64 MiB verification limit.')
    if (!artifacts.length) return []
    const records: Parameters<Store['createArtifact']>[1][] = []
    const published = new Set<string>()
    try {
      for (const artifact of artifacts) {
        const sha256 = createHash('sha256').update(artifact.bytes).digest('hex')
        const existing = this.store.findArtifact(projectId, sha256, artifact.name, artifact.mediaType)
        const relativePath = existing ? string(existing.relative_path) : this.mode === 'content_addressed'
          ? `${sha256.slice(0, 2)}/${sha256}.blob` : `${projectId}/${sha256}-${safeName(artifact.name)}.blob`
        const record = { name: artifact.name, mediaType: artifact.mediaType, relativePath, sha256, sizeBytes: artifact.bytes.byteLength }
        records.push(record)
        if (published.has(relativePath)) continue
        if (existing || this.store.artifactPathReferenced(relativePath)) {
          try {
            await this.#scan({ relative_path: relativePath, sha256, size_bytes: record.sizeBytes }, () => {}, undefined, false)
            continue
          } catch (error) {
            if (!(error instanceof LensError && ['ARTIFACT_MISSING', 'ARTIFACT_INTEGRITY_FAILED'].includes(error.code))) throw error
          }
        }
        const path = this.resolve(relativePath)
        await mkdir(dirname(path), { recursive: true })
        const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
        const finish = beginStorageAccess(path)
        try {
          const handle = await open(temporary, 'wx', 0o600)
          try {
            await handle.writev([objectHeader(0, record.sizeBytes), artifact.bytes])
          } finally {
            await handle.close()
          }
          await rename(temporary, path)
          published.add(relativePath)
        } catch (error) {
          await unlink(temporary).catch((cleanup: unknown) => { if ((cleanup as NodeJS.ErrnoException).code !== 'ENOENT') throw cleanup })
          throw error
        } finally { finish() }
      }
      const save = () => records.map(record => string(this.store.createArtifact(projectId, record).id))
      if (records.length === 1 || records.every(r => this.store.findArtifact(projectId, r.sha256, r.name, r.mediaType))) return save()
      return this.store.commitBatch(projectId, save)
    } catch (error) {
      for (const path of published) if (!this.store.artifactPathReferenced(path)) await unlink(this.resolve(path))
      throw error
    }
  }

  /** Verify the entire object before releasing any requested bytes. Memory is bounded by the selected range. */
  async #scan(artifact: Document, consume: (chunk: Buffer, offset: number) => void, signal?: AbortSignal, warmOnRead = true): Promise<void> {
    const maximum = maximumArtifactBytes
    const size = artifactSize(artifact)
    const path = this.resolve(string(artifact.relative_path))
    const hash = createHash('sha256')
    let bytes = 0
    let cold = false
    const boundedSignal = AbortSignal.any([AbortSignal.timeout(15000), ...(signal === undefined ? [] : [signal])])
    try {
      const result = await scanStoredObject(path, maximum, (chunk, offset) => {
        bytes += chunk.length
        if (bytes > size) fail('ARTIFACT_INTEGRITY_FAILED', 422, 'Artifact size exceeds its declaration.')
        hash.update(chunk)
        consume(chunk, offset)
      }, boundedSignal)
      cold = result.cold
    } catch (error) {
      if (boundedSignal.aborted) throw boundedSignal.reason
      const code = (error as { code?: string }).code
      if (code === 'ENOENT') fail('ARTIFACT_MISSING', 404, 'Artifact bytes are no longer available.')
      if (code?.startsWith('ZSTD_') || code?.startsWith('ERR_ZSTD')) fail('ARTIFACT_INTEGRITY_FAILED', 422, 'Artifact compression is corrupt.')
      fail('ARTIFACT_INTEGRITY_FAILED', 422, 'Artifact storage failed integrity verification.')
    }
    if (bytes !== size || hash.digest('hex') !== artifact.sha256) fail('ARTIFACT_INTEGRITY_FAILED', 422, 'Artifact size or SHA-256 does not match.')
    if (cold && warmOnRead) requestStorageWarm(path)
  }

  async read(artifact: Document, range?: { start: number; end: number } | null, signal?: AbortSignal): Promise<Buffer> {
    const size = artifactSize(artifact)
    signal?.throwIfAborted()
    const start = range?.start ?? 0
    const end = range === null || range === undefined ? size : range.end + 1
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > size) fail('RANGE_NOT_SATISFIABLE', 416, 'Invalid Artifact range.')
    const bytes = Buffer.allocUnsafe(end - start)
    await this.#scan(artifact, (chunk, offset) => {
      const from = Math.max(start, offset)
      const to = Math.min(end, offset + chunk.length)
      if (from < to) chunk.copy(bytes, from - start, from - offset, to - offset)
    }, signal)
    return bytes
  }

  async readRange(artifact: Document, offset: number, limit: number, signal?: AbortSignal): Promise<Json> {
    checkRange(offset, limit, 3000, 4)
    const chunks: Buffer[] = []
    await this.#scan(artifact, (chunk, start) => {
      const from = Math.max(offset - start, 0)
      const to = Math.min(offset + limit + 6 - start, chunk.length)
      if (to > from) chunks.push(chunk.subarray(from, to))
    }, signal)
    return { artifact_id: string(artifact.id), sha256: string(artifact.sha256), integrity: 'verified', capture: artifact.capture ?? 'unknown', stored: 'full', view: 'range',
      ...utf8Page(Buffer.concat(chunks), offset, limit, Number(artifact.size_bytes)) }
  }

  async search(artifact: Document, query: string, offset: number, limit: number, signal?: AbortSignal): Promise<Json> {
    checkRange(offset, limit, 10, 1)
    const needle = Buffer.from(query)
    if (needle.length === 0 || needle.length > 256) fail('INVALID_INPUT', 400, 'Search query must be 1-256 UTF-8 bytes.')
    let tail = Buffer.alloc(0)
    const matches: { offset: number; text: string }[] = []
    await this.#scan(artifact, (chunk, start) => {
      if (matches.length > limit) return
      const data = tail.length === 0 ? chunk : Buffer.concat([tail, chunk])
      const base = start - tail.length
      let index = data.indexOf(needle, Math.max(0, offset - base))
      while (index >= 0) {
        matches.push({ offset: base + index, text: query })
        if (matches.length > limit) break
        index = data.indexOf(needle, index + 1)
      }
      tail = matches.length > limit ? Buffer.alloc(0) : Buffer.from(data.subarray(Math.max(0, data.length - needle.length + 1)))
    }, signal)
    return { artifact_id: string(artifact.id), sha256: string(artifact.sha256), integrity: 'verified', capture: artifact.capture ?? 'unknown', stored: 'full', view: 'search', query, matches: matches.slice(0, limit),
      next_offset: matches.length > limit ? (matches[limit - 1]?.offset ?? offset) + 1 : null, has_more: matches.length > limit }
  }

  remove(relativePaths: readonly string[]): Promise<{ readonly deleted: number; readonly failed: number }> {
    return this.#mutate(async () => {
      // A formerly orphaned content-addressed object may have acquired a new owner since purge.
      const paths = relativePaths.filter(path => !this.store.artifactPathReferenced(path))
      const results = await Promise.allSettled(paths.map(async (entry) => {
        const path = this.resolve(entry)
        const finish = beginStorageAccess(path)
        try { await unlink(path) } finally { finish() }
      }))
      return {
        deleted: results.filter((entry) => entry.status === 'fulfilled' || fileMissing(entry)).length,
        failed: results.filter((entry) => entry.status === 'rejected' && !fileMissing(entry)).length
      }
    })
  }

  #mutate<T>(action: () => Promise<T>): Promise<T> {
    const result = this.#fileTail.then(action)
    this.#fileTail = result.catch(() => undefined)
    return result
  }

  resolve(relativePath: string): string {
    const path = resolve(this.root, relativePath)
    const relation = relative(this.root, path)
    if (isAbsolute(relation) || relation === '..' || relation.startsWith(`..${sep}`)) fail('ARTIFACT_PATH_INVALID', 503, 'Artifact metadata escapes the Artifact root.')
    return path
  }
}

function fileMissing(result: PromiseSettledResult<void>): boolean {
  if (result.status !== 'rejected') return false
  const reason: unknown = result.reason
  return typeof reason === 'object' && reason !== null && 'code' in reason && reason.code === 'ENOENT'
}

function safeName(value: string): string {
  return basename(value).replace(/[^a-zA-Z0-9._-]/g, '_') || 'artifact'
}

function string(value: Json | undefined): string {
  if (typeof value !== 'string') fail('DATABASE_CORRUPT', 503, 'Artifact metadata is invalid.')
  return value
}

/** UTF-8 byte offsets; advance a non-boundary start, never split a code point. */
export function utf8Page(bytes: Buffer, offset: number, limit: number, total: number) {
  if (offset > total) fail('INVALID_INPUT', 400, 'Offset is past the end of the object.')
  let start = 0
  while (start < bytes.length && start < 3 && ((bytes[start] ?? 0) & 0xc0) === 0x80) start++
  if (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) {
    fail('ARTIFACT_NOT_TEXT', 422, 'Requested range is not valid UTF-8 text; use the binary download API.')
  }
  let end = Math.min(bytes.length, start + limit)
  while (end > start && end < bytes.length && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--
  const next = offset + end
  let content: string
  try { content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(start, end)) }
  catch { fail('ARTIFACT_NOT_TEXT', 422, 'Requested range is not valid UTF-8 text; use the binary download API.') }
  return { content,
    offset: offset + start, end_offset: next, total_bytes: total, has_more: next < total, next_offset: next < total ? next : null }
}

function checkRange(offset: number, limit: number, maximum: number, minimum: number): void {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < minimum || limit > maximum) {
    fail('INVALID_INPUT', 400, 'Invalid read/search range.')
  }
}
