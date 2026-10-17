import { createReadStream } from 'node:fs'
import { readdir, lstat } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { fail, type Json } from '../core/domain.js'
import { sha256 } from './model-audit.js'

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
      fail('AUDIT_UNAVAILABLE', 503, 'Model audit storage could not be read.')
    }
  }

  async #scan(projectId: string, taskId: string, limit: number, after: string) {
    let names: string[]
    try { names = (await readdir(this.directory)).filter(name => name.endsWith('.jsonl')).sort() }
    catch { fail('AUDIT_UNAVAILABLE', 503, 'Model audit storage is unavailable.') }
    if (names.length > 1000) fail('AUDIT_QUERY_LIMIT', 503, 'Audit query requires indexed storage; segment limit exceeded.')
    const items: Json[] = []
    let bytes = 0
    let lastKey = ''
    let hasMore = false
    let incompleteTail = false
    let cursorFound = after === ''
    for (const name of names) {
      const path = join(this.directory, name)
      const info = await lstat(path)
      if (!info.isFile() || info.isSymbolicLink()) fail('AUDIT_INTEGRITY_ERROR', 503, 'Audit segment is not a regular file.')
      bytes += info.size
      if (bytes > 32 * 1024 * 1024) fail('AUDIT_QUERY_LIMIT', 503, 'Audit query requires indexed storage; scan limit exceeded.')
      if (info.size === 0) continue
      const input = createReadStream(path, { start: 0, end: Math.max(0, info.size - 1), encoding: 'utf8' })
      const lines = createInterface({ input, crlfDelay: Infinity })
      let previous: string | null = null
      let sequence = 0
      let segment: string | undefined
      let consumed = 0
      try {
        for await (const line of lines) {
          consumed += Buffer.byteLength(line) + 1
          if (consumed > info.size) { incompleteTail = true; break }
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
          const key = `${name}:${String(sequence).padStart(16, '0')}`
          const context = record.context as Record<string, unknown> | null
          if (context?.projectId !== projectId || context.taskId !== taskId) continue
          if (key === after) cursorFound = true
          if (key <= after) continue
          if (items.length < limit) { items.push(event as Json); lastKey = key }
          else hasMore = true
        }
      } finally { lines.close(); input.destroy() }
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
