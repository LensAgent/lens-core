import { setTimeout as pause } from 'node:timers/promises'
import type { TerminalEvent, TerminalPage, TerminalRecord } from '../contracts/capability.js'
import type { RunAuthority } from '../contracts/authorization.js'
import { fail } from '../core/domain.js'
import { jsonRecord } from '../core/codec.js'
import type { ArtifactStore } from './artifacts.js'

type Segment = { offset: number; source: TerminalEvent['source']; columns: number; rows: number }
type Chunk = { offset: number; end: number; id: string }
type Manifest = {
  terminal_id: string; total_bytes: number; tty: boolean; columns: number; rows: number
  exit_code: number; signal: string; duration_ms: number; running: boolean; unread_offset: number
  segments: Segment[]; chunks: Chunk[]; next_event_index: number
}

// A transport failure can be retried by byte position. Never repeat a start or input.
async function next(record: TerminalRecord, offset: number, index: number, signal: AbortSignal, revision?: number): Promise<TerminalPage> {
  for (let attempt = 0; ; attempt++) {
    try { return await record.read(offset, index, signal, revision) }
    catch (error) {
      if (!(error instanceof Error && 'grpcCode' in error && [4, 14].includes(Number(error.grpcCode)))) throw error
      await pause(Math.min(15000, 500 * 2 ** attempt), undefined, { signal })
    }
  }
}

export async function archiveTerminalOutput(artifacts: ArtifactStore, projectId: string, agentId: string,
  record: TerminalRecord, signal: AbortSignal): Promise<void> {
  const { launchCallId, terminalId } = record
  const target = artifacts.store.terminalArchiveTarget(projectId, agentId, launchCallId)
  if (!target || target.terminal_id !== terminalId) return
  const previous = target.archive as Manifest | null
  if (previous?.running === false) {
    await record.release?.(previous.total_bytes, signal)
    return
  }
  const chunks = previous?.chunks ?? []
  const segments = previous?.segments ?? []
  let index = previous?.next_event_index ?? 0
  let offset = previous?.total_bytes ?? 0
  let start = offset
  const buffers: Uint8Array[] = []
  let revision: number | undefined
  for (;;) {
    signal.throwIfAborted()
    const page = await next(record, offset, index, signal, revision)
    if (page.terminal_id !== terminalId || page.offset !== offset || page.launch_call_id !== launchCallId) {
      fail('EXECUTOR_PROTOCOL_ERROR', 503, 'Terminal archive identity or byte offset changed.')
    }
    for (const event of page.events) {
      const { source, columns, rows } = event
      if (source === 'resize' || segments.at(-1)?.source !== source) segments.push({ offset: event.offset, source, columns, rows })
      if (event.data.length) buffers.push(event.data)
    }
    offset = page.next_offset
    index = page.next_event_index
    revision = page.has_more ? undefined : page.revision
    const done = !page.running && !page.has_more
    // The Executor journals every write. Publish bounded raw chunks, never a second rendered transcript.
    if (done || offset - start >= 1024 * 1024 || (!page.has_more && offset > start && page.state !== 'running')) {
      if (offset > start) {
        const bytes = Buffer.concat(buffers)
        if (bytes.byteLength !== offset - start) fail('EXECUTOR_PROTOCOL_ERROR', 503, 'Incomplete terminal transcript.')
        const [id] = await artifacts.save(projectId, [{ name: 'terminal-' + terminalId + '-' + String(start) + '.raw', mediaType: 'application/octet-stream', bytes }])
        if (!id) fail('ARTIFACT_MISSING', 503, 'Terminal archive was not saved.')
        chunks.push({ offset: start, end: offset, id })
        buffers.length = 0
        start = offset
      }
      const summary: Manifest = { terminal_id: terminalId, chunks, segments, total_bytes: offset, next_event_index: index,
        running: !done, duration_ms: page.duration_ms, exit_code: page.exit_code, signal: page.signal,
        tty: page.tty, columns: page.columns, rows: page.rows, unread_offset: page.unread_offset }
      if (!artifacts.store.archiveTerminal(projectId, agentId, launchCallId, summary, chunks.map(chunk => chunk.id))) return
    }
    if (done) {
      await record.release?.(offset, signal)
      return
    }
  }
}

export function archivedTerminal(artifacts: ArtifactStore, projectId: string, agentId: string, workspaceId: string,
  terminalId: string, authority?: RunAuthority): TerminalRecord | undefined {
  const target = artifacts.store.terminalById(projectId, agentId, workspaceId, terminalId)
  if (!target) return
  const launchCallId = target.id as string
  const owner = artifacts.store.callAuthority(projectId, launchCallId)
  if (owner?.clientId !== authority?.clientId || owner?.authEpoch !== authority?.authEpoch ||
      (target.policy === 'full_access' && !authority?.permissions.includes('host.full_access'))) {
    fail('PERMISSION_DENIED', 403, 'The terminal is outside this authority.')
  }
  const archive = jsonRecord(target.archive) as Manifest | undefined
  if (!archive || archive.running) return
  return {
    terminalId, launchCallId,
    acknowledge(start, end) {
      artifacts.store.markArchivedTerminalRead(projectId, agentId, launchCallId, start, end)
      return Promise.resolve()
    },
    async read(offset, index, signal) {
      if (offset > archive.total_bytes) fail('RANGE_NOT_SATISFIABLE', 416, 'Offset exceeds the terminal output.')
      const chunk = archive.chunks.find(part => part.offset <= offset && part.end > offset)
      const end = Math.min(offset + 256 * 1024, chunk?.end ?? offset)
      const bytes = chunk ? await artifacts.read(artifacts.store.getArtifact(projectId, chunk.id),
        { start: offset - chunk.offset, end: end - chunk.offset - 1 }, signal) : Buffer.alloc(0)
      const events: TerminalEvent[] = []
      const parts = archive.segments
      let n = index
      for (; n < parts.length; n++) {
        const part = parts[n]
        if (!part || part.offset > end) break
        const stop = parts[n + 1]?.offset ?? archive.total_bytes
        const from = Math.max(part.offset, offset)
        if (part.source === 'resize') {
          if (part.offset >= offset) events.push({ ...part, index: n, data: Buffer.alloc(0) })
        } else {
          if (from < Math.min(stop, end)) events.push({ ...part, index: n, offset: from, data: bytes.subarray(from - offset, Math.min(stop, end) - offset) })
          if (stop > end) break
        }
      }
      return {
        terminal_id: terminalId, launch_call_id: launchCallId, tty: archive.tty, columns: archive.columns, rows: archive.rows,
        state: 'exited', running: false, exit_code: archive.exit_code, signal: archive.signal, duration_ms: archive.duration_ms,
        stdin_open: false, total_bytes: archive.total_bytes, unread_offset: archive.unread_offset, over_limit: false,
        offset, next_offset: end, next_event_index: n, has_more: end < archive.total_bytes, revision: 0, events
      }
    }
  }
}
