import { setTimeout as pause } from 'node:timers/promises'
import { fail, type CapabilityInvocation, type CapabilityOutput, type Json } from '../core/domain.js'
import type { TerminalEvent, TerminalPage, TerminalRecord } from '../contracts/capability.js'
import type { HarnessConfig } from '../config/schema.js'
import { jsonRecord } from '../core/codec.js'
import { estimateTokens } from '../runtime/tokenizer.js'
import { structuredOutput, type ToolInvocation } from '../runtime/tool-schema.js'
import type { executorInputs } from '../runtime/tool-inputs.js'
import { TerminalScreen, terminalStream } from '../runtime/terminal-views.js'

type Worker = HarnessConfig['worker']
type Rpc = (method: string, request: Record<string, unknown>, signal: AbortSignal) => Promise<Json>
type TerminalInvocation = ToolInvocation<Pick<typeof executorInputs, 'terminal_command_run' | 'terminal_interact' | 'terminal_read' | 'list_terminals'>>

function invalid(): never {
  fail('EXECUTOR_PROTOCOL_ERROR', 503, 'Invalid terminal page or byte sequence.')
}

function decode(value: Json, id: string): TerminalPage {
  const raw = jsonRecord(value)
  if (!raw || raw.terminal_id !== id || !Array.isArray(raw.events)) invalid()
  const page = raw as unknown as TerminalPage
  if (![page.offset, page.next_offset, page.total_bytes, page.unread_offset, page.next_event_index, page.revision]
    .every(n => Number.isSafeInteger(n) && n >= 0) || page.next_offset > page.total_bytes ||
    page.unread_offset > page.total_bytes || typeof page.running !== 'boolean') invalid()
  let cursor = page.offset
  const events = raw.events.map((item: Json): TerminalEvent => {
    const event = jsonRecord(item)
    if (!event || event.offset !== cursor || typeof event.data !== 'string') invalid()
    const data = Buffer.from(event.data, 'base64')
    const row = event as unknown as TerminalEvent
    if (row.source === 'resize') {
      if (data.length || row.columns < 2 || row.columns > 512 || row.rows < 2 || row.rows > 256) invalid()
    } else if (!['stdout', 'stderr', 'pty'].includes(row.source)) invalid()
    cursor += data.length
    return { ...row, data }
  })
  if (cursor !== page.next_offset && events.length) invalid()
  return { ...page, events }
}

function disconnected(error: unknown): boolean {
  return error instanceof Error && 'grpcCode' in error && [4, 14].includes(Number(error.grpcCode))
}

// Only observations may be replayed. The terminal ID is allocated before dispatch.
async function observe<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let delay = 500; ; delay = Math.min(15000, delay * 2)) {
    try { return await operation() }
    catch (error) {
      if (!disconnected(error)) throw error
      await pause(delay, undefined, { signal })
    }
  }
}

function handle(terminalId: string, launchCallId: string, rpc: Rpc): TerminalRecord {
  const request = (action: string, fields: Record<string, unknown>, signal: AbortSignal) =>
    rpc('runCommand', { terminal_id: terminalId, action, ...fields }, signal)
  return {
    terminalId, launchCallId,
    async read(offset, index, signal, revision) {
      const page = decode(await observe(() => request('read', { offset, event_index: index, revision, wait_ms: revision === undefined ? 0 : 15000 }, signal), signal), terminalId)
      if (page.offset !== offset || (page.has_more && page.next_offset === offset && page.next_event_index <= index) ||
        (launchCallId && page.launch_call_id !== launchCallId)) invalid()
      return page
    },
    async acknowledge(offset, end) {
      await request('ack', { offset, end_offset: end }, AbortSignal.timeout(10000))
    },
    async release(end, signal) {
      await observe(() => request('release', { end_offset: end }, signal), signal)
    }
  }
}

function operation(invocation: TerminalInvocation, worker: Worker): Record<string, unknown> {
  if (invocation.capabilityId === 'terminal_command_run') {
    const input = invocation.arguments
    return {
      action: 'start', launch_call_id: invocation.callId, command: input.command,
      shell_executable_path: input.shell_executable_path, cwd: input.cwd ?? '.', env: input.env ?? {},
      timeout_ms: input.execution_limit_ms ?? worker.timeoutMs, output_limit_bytes: input.output_limit_bytes ?? worker.outputLimitBytes,
      tty: input.tty ?? false, stdin_open: input.stdin_open ?? false,
      columns: input.columns ?? worker.terminal?.columns ?? 128, rows: input.rows ?? worker.terminal?.rows ?? 48
    }
  }
  if (invocation.capabilityId !== 'terminal_interact') invalid()
  const args = invocation.arguments
  const action = args.action ?? (args.input !== undefined ? 'input' : args.paste !== undefined ? 'paste' : args.keys ? 'keys' : 'mouse')
  const input = args.input ?? args.paste ?? ''
  if (estimateTokens(input || args.keys?.join('') || '').expected > 1500) fail('INVALID_INPUT', 400, 'Terminal input exceeds 1500 estimated tokens.')
  return { action, input, keys: args.keys, mouse: args.mouse, columns: args.columns, rows: args.rows }
}

export async function executeTerminal(call: CapabilityInvocation, worker: Worker, rpc: Rpc): Promise<CapabilityOutput> {
  const invocation = call as TerminalInvocation
  const { signal } = call
  if (!call.agentId) fail('AGENT_REQUIRED', 400, 'Terminals require an Agent.')
  if (invocation.capabilityId === 'list_terminals') {
    const listing = await rpc('listTerminals', {}, signal)
    const terminals = jsonRecord(listing)?.terminals
    if (!Array.isArray(terminals)) invalid()
    return structuredOutput(listing, { capture: 'complete', terminalRecords: terminals.map((entry: Json) => {
      const item = jsonRecord(entry)
      if (typeof item?.launch_call_id !== 'string' || typeof item.terminal_id !== 'string') invalid()
      return handle(item.terminal_id, item.launch_call_id, rpc)
    }) })
  }
  const launch = invocation.capabilityId === 'terminal_command_run'
  const id = launch ? call.terminalId : invocation.arguments.terminal_id
  if (!id) fail('TERMINAL_REQUIRED', 400, 'Missing terminal ID.')
  const args = invocation.arguments
  const view = args.view ?? 'stream'
  const frame = view === 'screen' || view === 'screenshot'
  const requested = invocation.capabilityId === 'terminal_read' ? invocation.arguments.offset : undefined
  let record = call.archivedTerminal ?? handle(id, launch ? call.callId : '', rpc)
  let page: TerminalPage
  if (invocation.capabilityId === 'terminal_read') {
    page = await record.read(requested ?? 0, 0, signal)
  } else {
    try {
      page = decode(await rpc('runCommand', { terminal_id: id, ...operation(invocation, worker) }, signal), id)
    } catch (error) {
      // An ambiguous write must not report success or be resent. A start can be
      // reconciled by the distinct terminal ID and its originating Call.
      if (!launch || !disconnected(error)) throw error
      page = await record.read(0, 0, signal)
    }
    // A human typing in Facet should not have to wait for the next prompt.
    if (launch || call.agentInitiated) {
      while (page.running && !['input', 'ready', 'idle'].includes(page.state)) {
        page = await record.read(page.total_bytes, 0, signal, page.revision)
      }
    }
  }
  if (!call.archivedTerminal) record = handle(id, page.launch_call_id, rpc)
  const offset = frame ? 0 : requested ?? page.unread_offset
  const snapshot = page.offset === offset && (page.events.length || !page.total_bytes && !frame) ? page : await record.read(offset, 0, signal)
  const data = !frame && requested === undefined && snapshot.next_offset > page.total_bytes
    ? { ...snapshot, next_offset: page.total_bytes, events: snapshot.events.filter(e => e.offset <= page.total_bytes)
      .map(e => ({ ...e, data: e.data.subarray(0, page.total_bytes - e.offset) })) } : snapshot
  const result = await project(record, data, view, args, worker, call)
  const { next_offset, ...projection } = result.fields
  const failed = launch && !data.running && (data.exit_code !== 0 || !!data.signal)
  const acknowledge = record.acknowledge
  return structuredOutput({
    terminal_id: id, state: data.state, running: data.running, stdin_open: data.stdin_open, tty: data.tty,
    exit_code: data.exit_code, signal: data.signal, duration_ms: data.duration_ms, columns: data.columns, rows: data.rows,
    total_bytes: data.total_bytes, over_limit: data.over_limit, offset, next_offset, has_more: next_offset < data.total_bytes,
    view, ...projection
  }, {
    capture: next_offset < data.total_bytes ? 'partial' : 'complete',
    ...(result.image ? { artifacts: [{ name: 'terminal.png', mediaType: 'image/png', bytes: result.image }] } : {}),
    ...(call.agentInitiated && acknowledge && next_offset > offset ? { acknowledgeTerminal: () => acknowledge(offset, next_offset) } : {}),
    terminalRecords: !call.archivedTerminal && record.launchCallId ? [record] : [],
    ...(failed ? { outcome: 'failed', errorCode: data.signal === 'TIMEOUT' ? 'WORKER_TIMEOUT' : data.signal === 'CANCELLED' ? 'WORKER_CANCELLED' : 'WORKER_EXIT_NONZERO' } : {})
  })
}

interface Projection {
  fields: { output: string; next_offset: number; [key: string]: Json }
  image?: Buffer
}

const MAX_CONCURRENT_SCREEN_RENDERS = 4
const MAX_SCREEN_REPLAY_BYTES = 32 * 1024 * 1024
let activeScreenRenders = 0
const screenRenderWaiters: (() => void)[] = []

export async function withScreenRenderSlot<T>(signal: AbortSignal, action: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  if (activeScreenRenders >= MAX_CONCURRENT_SCREEN_RENDERS) {
    await new Promise<void>((resolve, reject) => {
      const wake = (): void => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }
      const onAbort = (): void => {
        const idx = screenRenderWaiters.indexOf(wake)
        if (idx >= 0) screenRenderWaiters.splice(idx, 1)
        reject(signal.reason instanceof Error ? signal.reason : new Error('Render cancelled.'))
      }
      screenRenderWaiters.push(wake)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  } else {
    activeScreenRenders++
  }
  try {
    signal.throwIfAborted()
    return await action()
  } finally {
    const next = screenRenderWaiters.shift()
    if (next !== undefined) next()
    else activeScreenRenders--
  }
}

async function project(record: TerminalRecord, page: TerminalPage, view: string,
  options: { compact?: boolean; scale?: number; max_tokens?: number }, worker: Worker, call: CapabilityInvocation): Promise<Projection> {
  if (view === 'screen' || view === 'screenshot') {
    return withScreenRenderSlot(call.signal, async () => {
      const screen = new TerminalScreen({ columns: page.columns, rows: page.rows, tty: page.tty })
      try {
        const boundary = page.total_bytes
        if (boundary > MAX_SCREEN_REPLAY_BYTES) {
          fail('TERMINAL_REPLAY_LIMIT', 413, 'Terminal output exceeds the 32 MiB screen replay limit; use stream or raw view with offset.')
        }
        let part = page
        for (;;) {
          call.signal.throwIfAborted()
          for (const event of part.events) {
            if (event.offset > boundary) break
            if (event.source === 'resize') screen.resize(event.columns, event.rows)
            else await screen.write(event.data.subarray(0, boundary - event.offset))
          }
          if (!part.has_more || part.next_offset > boundary) break
          const next = await record.read(part.next_offset, part.next_event_index, call.signal)
          if (next.next_offset === part.next_offset && next.next_event_index <= part.next_event_index) break
          part = next
        }
        const fields = { output: view === 'screen' ? screen.screen() : '', next_offset: boundary }
        if (view === 'screen') return { fields }
        return { fields, image: await screen.screenshot({
          font: worker.terminal?.font ?? 'GNU Unifont', font_size_pt: worker.terminal?.fontSize ?? 12,
          scale: options.scale ?? worker.terminal?.scale ?? 1
        }) }
      } finally { screen.dispose() }
    })
  }

  const bytes = Buffer.concat(page.events.map(event => event.data))
  if (call.terminalObserver) {
    const resizes = page.events.filter(event => event.source === 'resize').map(({ offset, columns, rows }) => ({ offset, columns, rows }))
    return { fields: { output: bytes.toString(), raw_base64: bytes.toString('base64'), next_offset: page.next_offset,
      resizes, font: worker.terminal?.font ?? 'GNU Unifont', font_size: worker.terminal?.fontSize ?? 12 } }
  }
  const limit = options.max_tokens ?? 12000
  const render = (chunk: Buffer) => view === 'raw' ? chunk.toString() : terminalStream(chunk, options.compact ?? true)
  let size = bytes.length
  let output = render(bytes)
  if (estimateTokens(output).expected > limit) {
    // A compacted line can represent many raw bytes. Never advance past the selected source range.
    let lo = 0, hi = size
    while (lo + 1 < hi) {
      const mid = Math.floor((lo + hi) / 2)
      if (estimateTokens(render(bytes.subarray(0, mid))).expected <= limit) lo = mid
      else hi = mid
    }
    size = lo
  }
  // Avoid splitting a valid UTF-8 character at an ordinary page boundary.
  const min = Math.max(1, size - 3)
  while (size > min && size < bytes.length && ((bytes[size] ?? 0) & 0xc0) === 0x80) size--
  const selected = bytes.subarray(0, size)
  if (size !== bytes.length) output = render(selected)
  return { fields: { output, next_offset: page.offset + size,
    ...(view === 'raw' && !selected.equals(Buffer.from(output)) ? { raw_base64: selected.toString('base64') } : {}) } }
}
