import { readdir, lstat, open, type FileHandle } from 'node:fs/promises'
import type { BigIntStats } from 'node:fs'
import { join } from 'node:path'
import { fail, type Json } from '../core/domain.js'
import { sha256 } from './model-audit.js'
import { CompressedLogError, scanCompressedLines, type LogPosition } from '../store/compressed-log.js'

const maximumRecordBytes = 32 * 1024 * 1024
const maximumPageBytes = 32 * 1024 * 1024

interface ResumePoint {
  name: string
  position: LogPosition
  previous: string | null
  sequence: number
  segment: string | undefined
}

interface Continuation {
  scope: string
  cursor: string
  segments: Map<string, { stamp: string; incomplete: boolean }>
  resume: ResumePoint
}

const pageComplete = new Error('Verified audit page complete.')

/** Metadata only. Never reads Executor snapshots or claims remote coverage. */
export class TaskAuditReader {
  readonly #continuations = new Map<string, Continuation>()
  constructor(readonly directory: string) {}

  async query(projectId: string, taskId: string, limit: number, cursor?: string) {
    let after = ''
    if (cursor !== undefined) {
      try {
        const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<string, unknown>
        if (parsed.project_id !== projectId || parsed.task_id !== taskId || typeof parsed.key !== 'string') throw new Error('Invalid cursor')
        after = parsed.key
      } catch { fail('AUDIT_CURSOR_INVALID', 400, 'The audit cursor does not match this task.') }
    }
    try { return await this.#scan(projectId, taskId, limit, after) }
    catch (error) {
      if (error instanceof Error && 'code' in error && typeof error.code === 'string' && error.code.startsWith('AUDIT_')) throw error
      if (error instanceof CompressedLogError) {
        if (error.code === 'COMPRESSED_LOG_LIMIT') fail('AUDIT_QUERY_LIMIT', 503, 'An audit record exceeds the decoded record limit.')
        fail('AUDIT_INTEGRITY_ERROR', 503, 'Model audit compression is damaged or uses an unsupported format.')
      }
      fail('AUDIT_UNAVAILABLE', 503, 'Model audit storage could not be read.')
    }
  }

  async #scan(projectId: string, taskId: string, limit: number, after: string) {
    let names: string[]
    try { names = await readdir(this.directory) }
    catch { fail('AUDIT_UNAVAILABLE', 503, 'Model audit storage is unavailable.') }
    if (names.some(name => name.endsWith('.jsonl'))) fail('AUDIT_FORMAT_UNSUPPORTED', 503, 'Legacy audit files require a new zstd data directory.')
    const available = new Set(names)
    names = names.filter(name => name.endsWith('.zlog') && (!name.endsWith('.active.zlog') || !available.has(segmentName(name))))
      .sort((left, right) => segmentName(left) < segmentName(right) ? -1 : segmentName(left) > segmentName(right) ? 1 : 0)
    const items: Json[] = []
    const page = { returnedBytes: 0, lastKey: '', hasMore: false }
    const scope = JSON.stringify([projectId, taskId])
    const cached = this.#continuations.get(scope)
    const prior = cached?.cursor === after ? cached : undefined
    const segments: Continuation['segments'] = new Map()
    let resume: ResumePoint | undefined
    let incompleteTail = false
    let cursorFound = after === ''
    for (const name of names) {
      const normalized = segmentName(name)
      const { path, file, active, info } = await openSegment(join(this.directory, name), name.endsWith('.active.zlog'))
      try {
      const stamp = segmentStamp(info)
      const old = prior?.segments.get(name)
      const verified = old !== undefined && old.stamp === stamp
      if (verified && after.startsWith(normalized + ':')) cursorFound = true
      if (verified && prior && (normalized < prior.resume.name || page.hasMore)) {
        segments.set(name, old)
        incompleteTail ||= old.incomplete
        continue
      }
      const start = verified && prior?.resume.name === normalized ? prior.resume : undefined
      let previous: string | null = start?.previous ?? null
      let sequence = start?.sequence ?? 0
      let segment = start?.segment
      const decoded = await scanCompressedLines(path, (line, bytes, position) => {
        let event: Record<string, unknown>
        try {
          const parsed: unknown = JSON.parse(line)
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('Invalid record')
          event = parsed as Record<string, unknown>
        }
        catch { fail('AUDIT_INTEGRITY_ERROR', 503, 'Audit segment contains invalid JSON.') }
        const { hash, ...record } = event
        if (sequence === 0 && typeof record.segment_id === 'string') segment = record.segment_id
        if (record.segment_id !== segment || segment === undefined || record.sequence !== sequence + 1 || record.previous_hash !== previous || hash !== sha256(JSON.stringify(record))) {
          fail('AUDIT_INTEGRITY_ERROR', 503, 'Audit segment hash chain is invalid.')
        }
        const parent = previous
        previous = hash
        sequence += 1
        const key = `${segmentName(name)}:${String(sequence).padStart(16, '0')}`
        const context = record.context as Record<string, unknown> | null
        if (context?.projectId !== projectId || context.taskId !== taskId) return
        if (key === after) cursorFound = true
        if (key <= after) return
        if (!page.hasMore && items.length < limit && page.returnedBytes + bytes <= maximumPageBytes) {
          items.push(event as Json)
          page.returnedBytes += bytes
          page.lastKey = key
        } else {
          resume ??= { name: normalized, position, previous: parent, sequence: sequence - 1, segment }
          page.hasMore = true
          if (verified) throw pageComplete
        }
      }, maximumRecordBytes, start?.position, file).catch((error: unknown) => {
        if (error !== pageComplete || !old) throw error
        return { incompleteTail: old.incomplete }
      })
      if (!active && decoded.incompleteTail) fail('AUDIT_INTEGRITY_ERROR', 503, 'A sealed audit segment is incomplete.')
      const endStamp = segmentStamp(await file.stat({ bigint: true }))
      if (verified && stamp !== endStamp) fail('AUDIT_UNAVAILABLE', 503, 'Audit segment changed during pagination. Retry this page.')
      if (stamp === endStamp) segments.set(name, { stamp, incomplete: decoded.incompleteTail })
      incompleteTail ||= decoded.incompleteTail
      } finally { await file.close() }
    }
    if (!cursorFound) fail('AUDIT_CURSOR_STALE', 409, 'The audit cursor record is no longer available.')
    this.#continuations.delete(scope)
    if (resume) {
      const oldest = this.#continuations.keys().next()
      if (this.#continuations.size >= 16 && !oldest.done) this.#continuations.delete(oldest.value)
      this.#continuations.set(scope, { scope, cursor: page.lastKey, segments, resume })
    }
    return {
      items, next_cursor: page.hasMore ? Buffer.from(JSON.stringify({ project_id: projectId, task_id: taskId, key: page.lastKey })).toString('base64url') : null,
      coverage: { model_transport: 'core_reported', executor_access: 'not_queried', exports: 'not_recorded',
        employee_identity: 'not_authenticated', completeness: 'partial', incomplete_tail: incompleteTail },
      integrity: 'local_hash_chains_checked_not_externally_anchored', ordering: 'segment_filename_then_sequence'
    }
  }
}

function segmentName(name: string): string { return name.replace(/\.active\.zlog$/u, '.zlog') }

function segmentStamp(s: BigIntStats): string {
  return `${s.dev}/${s.ino}/${s.size}/${s.mtimeNs}/${s.ctimeNs}`
}

async function openSegment(path: string, active: boolean): Promise<{ file: FileHandle; path: string; active: boolean; info: BigIntStats }> {
  let file: FileHandle | undefined
  try {
    const named = await lstat(path, { bigint: true })
    if (!named.isFile()) fail('AUDIT_INTEGRITY_ERROR', 503, 'Audit segment is not a regular file.')
    file = await open(path, 'r')
    const info = await file.stat({ bigint: true })
    if (!info.isFile() || named.ino !== info.ino || named.dev !== info.dev) fail('AUDIT_UNAVAILABLE', 503, 'Audit segment changed while opening. Retry this page.')
    if (!active && info.size === 0n) fail('AUDIT_INTEGRITY_ERROR', 503, 'A sealed audit segment is empty.')
    return { path, file, info, active }
  } catch (error) {
    await file?.close()
    if (active && (error as NodeJS.ErrnoException).code === 'ENOENT') return openSegment(segmentName(path), false)
    throw error
  }
}
