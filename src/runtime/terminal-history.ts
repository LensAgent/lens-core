import type { TerminalRecord } from '../contracts/capability.js'
import { fail, type Json } from '../core/domain.js'
import { jsonRecord } from '../core/codec.js'
import type { ArtifactStore } from './artifacts.js'

// Keep streams separate and bound the working set independently of process lifetime.
export async function archiveTerminalOutput(artifacts: ArtifactStore, projectId: string, agentId: string,
  record: TerminalRecord, signal: AbortSignal): Promise<void> {
  const { launchCallId, sessionId } = record
  if (!artifacts.store.terminalArchiveTarget(projectId, agentId, launchCallId)) return
  const streams = { stdout: [] as string[], stderr: [] as string[] }
  const chunks = { stdout: [] as string[], stderr: [] as string[] }
  let size = 0
  let cursor = '0:0'
  let page: Json
  if (record.exit) {
    const stop = Promise.withResolvers<null>()
    const abort = () => stop.resolve(null)
    signal.throwIfAborted()
    signal.addEventListener('abort', abort, { once: true })
    try { page = await Promise.race([record.exit, stop.promise]) }
    finally { signal.removeEventListener('abort', abort) }
  } else {
    page = await record.read(cursor, signal)
  }
  for (;;) {
    signal.throwIfAborted()
    const data = jsonRecord(page)
    if (!data || data.session_id !== sessionId || data.running !== false || data.cursor_expired ||
        typeof data.cursor !== 'string' || typeof data.stdout !== 'string' || typeof data.stderr !== 'string') {
      fail('EXECUTOR_PROTOCOL_ERROR', 503, 'Invalid terminal transcript page.')
    }
    chunks.stdout.push(data.stdout)
    chunks.stderr.push(data.stderr)
    size += Buffer.byteLength(data.stdout) + Buffer.byteLength(data.stderr)
    if (size >= 8 * 1024 * 1024 || !data.has_more) {
      for (const stream of ['stdout', 'stderr'] as const) {
        const body = chunks[stream].join('')
        chunks[stream].length = 0
        if (!body) continue
        const name = `${stream}-${streams[stream].length + 1}.txt`
        streams[stream].push(...await artifacts.save(projectId, [{ name, mediaType: 'text/plain; charset=utf-8', bytes: Buffer.from(body) }]))
      }
      size = 0
    }
    if (!data.has_more) {
      artifacts.store.archiveTerminal(projectId, agentId, launchCallId, {
        session_id: sessionId, exit_code: data.exit_code ?? null, signal: data.signal ?? null, duration_ms: data.duration_ms ?? null,
        truncated: Boolean(data.stdout_truncated || data.stderr_truncated), streams
      }, [...streams.stdout, ...streams.stderr])
      return
    }
    if (cursor === data.cursor) fail('EXECUTOR_PROTOCOL_ERROR', 503, 'Terminal transcript cursor did not advance.')
    cursor = data.cursor
    page = await record.read(cursor, signal)
  }
}
