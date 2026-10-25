import { readdir, lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { fail, type Json } from '../core/domain.js'
import { sha256 } from './model-audit.js'
import { CompressedLogError, readCompressedLines } from '../store/compressed-log.js'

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
        if (error.code === 'COMPRESSED_LOG_LIMIT') fail('AUDIT_QUERY_LIMIT', 503, 'Audit query exceeds the decoded scan limit.')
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
    if (names.length > 1000) fail('AUDIT_QUERY_LIMIT', 503, 'Audit query requires indexed storage; segment limit exceeded.')
    const items: Json[] = []
    let bytes = 0
    let lastKey = ''
    let hasMore = false
    let incompleteTail = false
    let cursorFound = after === ''
    for (const name of names) {
      const decoded = await readSegment(join(this.directory, name), name.endsWith('.active.zlog'), 32 * 1024 * 1024 - bytes)
      bytes += decoded.rawBytes
      incompleteTail ||= decoded.incompleteTail
      let previous: string | null = null
      let sequence = 0
      let segment: string | undefined
        for (const line of decoded.lines) {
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
          if (context?.projectId !== projectId || context.taskId !== taskId) continue
          if (key === after) cursorFound = true
          if (key <= after) continue
          if (items.length < limit) { items.push(event as Json); lastKey = key }
          else hasMore = true
        }
    }
    if (!cursorFound) fail('AUDIT_CURSOR_STALE', 409, 'The audit cursor record is no longer available.')
    return {
      items, next_cursor: hasMore ? Buffer.from(JSON.stringify({ project_id: projectId, task_id: taskId, key: lastKey })).toString('base64url') : null,
      coverage: { model_transport: 'core_reported', executor_access: 'not_queried', exports: 'not_recorded',
        employee_identity: 'not_authenticated', completeness: 'partial', incomplete_tail: incompleteTail },
      integrity: 'local_hash_chains_checked_not_externally_anchored', ordering: 'segment_filename_then_sequence'
    }
  }
}

function segmentName(name: string): string { return name.replace(/\.active\.zlog$/u, '.zlog') }

async function readSegment(path: string, active: boolean, maximumBytes: number): ReturnType<typeof readCompressedLines> {
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink()) fail('AUDIT_INTEGRITY_ERROR', 503, 'Audit segment is not a regular file.')
    if (!active && info.size === 0) fail('AUDIT_INTEGRITY_ERROR', 503, 'A sealed audit segment is empty.')
    const decoded = await readCompressedLines(path, maximumBytes)
    if (!active && decoded.incompleteTail) fail('AUDIT_INTEGRITY_ERROR', 503, 'A sealed audit segment is incomplete.')
    return decoded
  } catch (error) {
    if (active && error instanceof Error && 'code' in error && error.code === 'ENOENT') return readSegment(segmentName(path), false, maximumBytes)
    throw error
  }
}
