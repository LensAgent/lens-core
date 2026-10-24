import { createReadStream } from 'node:fs'
import { Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, stat, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, relative, resolve, sep } from 'node:path'
import { constants, createZstdDecompress } from 'node:zlib'
import { compressBytes, ZstdFrameValidator } from '../store/compression.js'
import { fail, LensError, type ArtifactOutput, type Json } from '../core/domain.js'
import type { Document, Store } from '../store/store.js'

const maximumArtifactBytes = 64 * 1024 * 1024

export class ArtifactStore {
  readonly root: string
  #fileTail: Promise<unknown> = Promise.resolve()

  constructor(root: string, directory: string, readonly store: Store, readonly mode: 'filesystem' | 'content_addressed') {
    this.root = resolve(root, directory)
  }

  // Bytes are zstd frames on disk; `sha256`/`size_bytes` describe the original, uncompressed content
  // (so identical logical content still dedups by hash regardless of compression, and API
  // consumers see the size they'll actually get back from read()) rather than the stored form.
  save(projectId: string, artifacts: readonly ArtifactOutput[]): Promise<readonly string[]> {
    return this.#mutate(() => this.#save(projectId, artifacts))
  }

  async #save(projectId: string, artifacts: readonly ArtifactOutput[]): Promise<readonly string[]> {
    if (artifacts.some((artifact) => artifact.bytes.byteLength > maximumArtifactBytes)) fail('ARTIFACT_WRITE_LIMIT', 413, 'Artifact exceeds the 64 MiB verification limit.')
    const ids: string[] = []
    for (const artifact of artifacts) {
      const sha256 = createHash('sha256').update(artifact.bytes).digest('hex')
      const relativePath = this.mode === 'content_addressed'
        ? `${sha256.slice(0, 2)}/${sha256}.zst`
        : `${projectId}/${sha256}-${safeName(artifact.name)}.zst`
      const path = this.resolve(relativePath)
      await mkdir(dirname(path), { recursive: true })
      const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
      await writeFile(temporary, compressBytes(artifact.bytes))
      await rename(temporary, path)
      const document = this.store.createArtifact(projectId, {
        name: artifact.name,
        mediaType: artifact.mediaType,
        relativePath,
        sha256,
        sizeBytes: artifact.bytes.byteLength
      })
      ids.push(string(document.id))
    }
    return ids
  }

  /** Verify the entire object before releasing any requested bytes. Memory is bounded by the selected range. */
  async #scan(artifact: Document, consume: (chunk: Buffer, offset: number) => void, signal?: AbortSignal): Promise<void> {
    const maximum = maximumArtifactBytes
    const size = Number(artifact.size_bytes)
    if (!Number.isSafeInteger(size) || size < 0) fail('ARTIFACT_METADATA_INVALID', 503, 'Invalid Artifact size.')
    if (size > maximum) fail('ARTIFACT_READ_LIMIT', 413, 'Artifact exceeds the 64 MiB verification limit.')
    const path = this.resolve(string(artifact.relative_path))
    const hash = createHash('sha256')
    let bytes = 0
    const boundedSignal = AbortSignal.any([AbortSignal.timeout(15000), ...(signal === undefined ? [] : [signal])])
    try {
      if ((await stat(path)).size > maximum + 65536) fail('ARTIFACT_READ_LIMIT', 413, 'Compressed Artifact exceeds the read limit.')
      const frame = new ZstdFrameValidator()
      const validate = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          try { frame.push(chunk); done(null, chunk) }
          catch { done(new LensError('ARTIFACT_INTEGRITY_FAILED', 422, 'Artifact zstd frame is invalid.')) }
        },
        flush(done) {
          try { frame.finish(); done() }
          catch { done(new LensError('ARTIFACT_INTEGRITY_FAILED', 422, 'Artifact zstd frame is incomplete.')) }
        }
      })
      await pipeline(createReadStream(path), validate, createZstdDecompress({ params: { [constants.ZSTD_d_windowLogMax]: 26 } }), new Writable({
        write(chunk: Buffer, _encoding, done) {
          try {
            const offset = bytes
            bytes += chunk.length
            if (bytes > size || bytes > maximum) fail('ARTIFACT_INTEGRITY_FAILED', 422, 'Artifact decompressed size exceeds its declaration.')
            hash.update(chunk)
            consume(chunk, offset)
            done()
          } catch (error) { done(error as Error) }
        }
      }), { signal: boundedSignal })
    } catch (error) {
      if (boundedSignal.aborted) throw boundedSignal.reason
      const code = (error as { code?: string }).code
      if (code === 'ENOENT') fail('ARTIFACT_MISSING', 404, 'Artifact bytes are no longer available.')
      if (code?.startsWith('ZSTD_') || code?.startsWith('ERR_ZSTD')) fail('ARTIFACT_INTEGRITY_FAILED', 422, 'Artifact compression is corrupt.')
      throw error
    }
    if (bytes !== size || hash.digest('hex') !== artifact.sha256) fail('ARTIFACT_INTEGRITY_FAILED', 422, 'Artifact size or SHA-256 does not match.')
  }

  async read(artifact: Document): Promise<Buffer> {
    const chunks: Buffer[] = []
    await this.#scan(artifact, (chunk) => { chunks.push(chunk) })
    return Buffer.concat(chunks)
  }

  async readRange(artifact: Document, offset: number, limit: number, signal?: AbortSignal): Promise<Json> {
    checkRange(offset, limit, 3000, 4)
    const chunks: Buffer[] = []
    await this.#scan(artifact, (chunk, start) => {
      const from = Math.max(offset - start, 0)
      const to = Math.min(offset + limit + 4 - start, chunk.length)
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
      const data = Buffer.concat([tail, chunk])
      const base = start - tail.length
      let index = data.indexOf(needle, Math.max(0, offset - base))
      while (index >= 0) {
        if (matches.length <= limit) matches.push({ offset: base + index, text: query })
        else break
        index = data.indexOf(needle, index + 1)
      }
      tail = data.subarray(Math.max(0, data.length - needle.length + 1))
    }, signal)
    return { artifact_id: string(artifact.id), sha256: string(artifact.sha256), integrity: 'verified', capture: artifact.capture ?? 'unknown', stored: 'full', view: 'search', query, matches: matches.slice(0, limit),
      next_offset: matches.length > limit ? (matches[limit - 1]?.offset ?? offset) + 1 : null, has_more: matches.length > limit }
  }

  remove(relativePaths: readonly string[]): Promise<{ readonly deleted: number; readonly failed: number }> {
    return this.#mutate(async () => {
      // A formerly orphaned content-addressed object may have acquired a new owner since purge.
      const paths = relativePaths.filter(path => !this.store.artifactPathReferenced(path))
      const results = await Promise.allSettled(paths.map((entry) => unlink(this.resolve(entry))))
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
    if (relation === '..' || relation.startsWith(`..${sep}`)) fail('ARTIFACT_PATH_INVALID', 503, 'Artifact metadata escapes the Artifact root.')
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
  while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start++
  let end = Math.min(bytes.length, limit)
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
