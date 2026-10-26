import { readdir, lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { fail, type Json } from '../core/domain.js'
import { sha256 } from './model-audit.js'
import { CompressedLogError, scanCompressedLines } from '../store/compressed-log.js'

const maximumRecordBytes = 32 * 1024 * 1024
const maximumPageBytes = 32 * 1024 * 1024

/** Metadata only. Never reads Executor snapshots or claims remote coverage. */
export class TaskAuditReader {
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
    let incompleteTail = false
    let cursorFound = after === ''
    for (const name of names) {
      let previous: string | null = null
      let sequence = 0
      let segment: string | undefined
      const decoded = await readSegment(join(this.directory, name), name.endsWith('.active.zlog'), (line, bytes) => {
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
        } else page.hasMore = true
      })
      incompleteTail ||= decoded.incompleteTail
    }
    if (!cursorFound) fail('AUDIT_CURSOR_STALE', 409, 'The audit cursor record is no longer available.')
    return {
      items, next_cursor: page.hasMore ? Buffer.from(JSON.stringify({ project_id: projectId, task_id: taskId, key: page.lastKey })).toString('base64url') : null,
      coverage: { model_transport: 'core_reported', executor_access: 'not_queried', exports: 'not_recorded',
        employee_identity: 'not_authenticated', completeness: 'partial', incomplete_tail: incompleteTail },
      integrity: 'local_hash_chains_checked_not_externally_anchored', ordering: 'segment_filename_then_sequence'
    }
  }
}

function segmentName(name: string): string { return name.replace(/\.active\.zlog$/u, '.zlog') }

async function readSegment(path: string, active: boolean, consume: (line: string, bytes: number) => void): ReturnType<typeof scanCompressedLines> {
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink()) fail('AUDIT_INTEGRITY_ERROR', 503, 'Audit segment is not a regular file.')
    if (!active && info.size === 0) fail('AUDIT_INTEGRITY_ERROR', 503, 'A sealed audit segment is empty.')
    const decoded = await scanCompressedLines(path, consume, maximumRecordBytes)
    if (!active && decoded.incompleteTail) fail('AUDIT_INTEGRITY_ERROR', 503, 'A sealed audit segment is incomplete.')
    return decoded
  } catch (error) {
    if (active && error instanceof Error && 'code' in error && error.code === 'ENOENT') return readSegment(segmentName(path), false, consume)
    throw error
  }
}
