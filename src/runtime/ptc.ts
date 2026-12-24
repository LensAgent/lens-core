import { MessageChannel, Worker } from 'node:worker_threads'
import { fail, type Json } from '../core/domain.js'

export interface LocalProgram {
  readonly program: string
  readonly language: 'javascript' | 'typescript'
  readonly capabilityIds: readonly string[]
  readonly timeoutMs: number
  readonly maxToolCalls: number
  readonly signal: AbortSignal
  readonly state?: Map<string, string>
  readonly notify?: (text: string) => void
  execute(capabilityId: string, args: Json, ordinal: number, signal: AbortSignal, timeout: number): Promise<Json>
}

export type StateReply = { readonly ok: true; readonly value: string | undefined } | { readonly ok: false; readonly error: string }

const MAX_WORKERS = 128
const MAX_STATE_KEYS = 256
const MAX_STATE_KEY_BYTES = 256
const MAX_STATE_VALUE_BYTES = 256 * 1024
const MAX_STATE_TOTAL_BYTES = 2 * 1024 * 1024
const MAX_NOTIFICATIONS = 64
const MAX_NOTIFY_BYTES = 1024 * 1024

let activeWorkers = 0

/** A fresh isolated interpreter per call. Only JSON crosses its tool bridge. */
export async function runLocalProgram(input: LocalProgram): Promise<Json> {
  input.signal.throwIfAborted()
  if (Buffer.byteLength(input.program) > 262144) fail('PTC_INPUT_LIMIT', 400, 'Program exceeds 256 KiB.')
  if (activeWorkers >= MAX_WORKERS) fail('PTC_CAPACITY', 429, 'Local program workers are busy.')
  const controller = new AbortController()
  const abort = (): void => controller.abort(input.signal.reason)

  const state = input.state ?? new Map<string, string>()
  let stateBytes = 0
  for (const [k, v] of state) stateBytes += Buffer.byteLength(k) + Buffer.byteLength(v)

  // Only the worker blocks. The Core event loop serializes individual operations and enforces quotas.
  const { port1, port2 } = new MessageChannel()
  const ready = new Int32Array(new SharedArrayBuffer(4))
  port1.on('message', ({ op, key, value }: { op: string; key: string; value: string }) => {
    let reply: StateReply = { ok: true, value: undefined }
    switch (op) {
      case 'store': {
        const keyBytes = Buffer.byteLength(key)
        const valueBytes = Buffer.byteLength(value)
        const existing = state.get(key)
        const existingBytes = existing === undefined ? 0 : keyBytes + Buffer.byteLength(existing)
        const nextBytes = stateBytes - existingBytes + keyBytes + valueBytes
        if (keyBytes > MAX_STATE_KEY_BYTES) {
          reply = { ok: false, error: 'State key exceeds 256 bytes.' }
        } else if (valueBytes > MAX_STATE_VALUE_BYTES) {
          reply = { ok: false, error: 'State value exceeds 256 KiB.' }
        } else if (existing === undefined && state.size >= MAX_STATE_KEYS) {
          reply = { ok: false, error: 'State exceeds 256 keys.' }
        } else if (nextBytes > MAX_STATE_TOTAL_BYTES) {
          reply = { ok: false, error: 'State exceeds 2 MiB total limit.' }
        } else {
          state.set(key, value)
          stateBytes = nextBytes
        }
        break
      }
      case 'load':
        reply = { ok: true, value: state.get(key) }
        break
      case 'remove': {
        const existing = state.get(key)
        const deleted = state.delete(key)
        if (deleted && existing !== undefined) stateBytes -= Buffer.byteLength(key) + Buffer.byteLength(existing)
        reply = { ok: true, value: JSON.stringify(deleted) }
        break
      }
      case 'keys':
        reply = { ok: true, value: JSON.stringify([...state.keys()]) }
        break
      default:
        reply = { ok: false, error: 'Unknown state operation.' }
        break
    }
    port1.postMessage(reply)
    Atomics.store(ready, 0, 1)
    Atomics.notify(ready, 0)
  })
  const worker = new Worker(new URL(import.meta.url.endsWith('.ts') ? './ptc-worker.ts' : './ptc-worker.js', import.meta.url), {
    transferList: [port2],
    workerData: { statePort: port2, ready, program: input.program, language: input.language, capabilityIds: input.capabilityIds, timeoutMs: input.timeoutMs },
    execArgv: [], env: {}, resourceLimits: { maxOldGenerationSizeMb: 128, stackSizeMb: 4 }
  })
  activeWorkers++
  input.signal.addEventListener('abort', abort, { once: true })
  const pending = new Set<Promise<void>>()
  let count = 0
  let bridgeBytes = 0
  let notifyCount = 0
  let notifyBytes = 0
  let stopped = false
  const isStopped = (): boolean => stopped
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await new Promise<Json>((resolve, reject) => {
      const stop = (error: Error): void => {
        if (isStopped()) return
        stopped = true
        controller.abort(error)
        reject(error)
      }
      const failure = (code: string, message: string): void => stop(Object.assign(new Error(message), { code }))
      controller.signal.addEventListener('abort', () => stop(controller.signal.reason instanceof Error ? controller.signal.reason : new Error('Program cancelled.')), { once: true })
      let remaining = input.timeoutMs
      let started = performance.now()
      // Pause only once QuickJS has drained its jobs and is waiting on the bridge.
      // A program starting a tool and then spinning must still hit the watchdog.
      const resume = (): void => {
        if (timer !== undefined || isStopped()) return
        started = performance.now()
        timer = setTimeout(() => failure('PTC_TIMEOUT', 'Local program exceeded its deadline.'), Math.max(0, remaining))
      }
      resume()
      worker.on('error', (error) => stop(error))
      worker.on('exit', (code) => { if (!isStopped()) failure('PTC_WORKER_EXIT', `Local program worker exited without a result (${code}).`) })
      worker.on('message', (message: { type: string; count?: number; timeout?: number; id?: number; name?: string; arguments?: string; value?: string; error?: string }) => {
        if (isStopped()) return
        if (message.type === 'idle') {
          if (timer !== undefined && pending.size > 0 && message.count === pending.size) {
            remaining -= performance.now() - started
            clearTimeout(timer)
            timer = undefined
          }
          return
        }
        if (message.type === 'notify') {
          const text = typeof message.value === 'string' ? message.value : ''
          notifyCount++
          notifyBytes += Math.max(64, Buffer.byteLength(text))
          if (notifyCount > MAX_NOTIFICATIONS || notifyBytes > MAX_NOTIFY_BYTES) {
            failure('PTC_OUTPUT_LIMIT', 'PTC notifications exceeded limit.')
            return
          }
          input.notify?.(text)
          return
        }
        if (message.type === 'error') { failure('PTC_EXECUTION_FAILED', message.error ?? 'Local program failed.'); return }
        if (message.type === 'done') {
          if (pending.size > 0) { failure('PTC_UNAWAITED_TOOLS', 'Await all tool calls before returning.'); return }
          stopped = true
          try {
            resolve(JSON.parse(message.value ?? 'null') as Json)
          } catch {
            failure('PTC_EXECUTION_FAILED', 'Local program returned invalid JSON output.')
          }
          return
        }
        if (message.type !== 'call' || typeof message.name !== 'string' || typeof message.arguments !== 'string' || typeof message.id !== 'number') {
          failure('PTC_BRIDGE_INVALID', 'Invalid tool bridge request.'); return
        }
        if (!input.capabilityIds.includes(message.name) || message.name === 'programmatic_tool_run') {
          failure('CAPABILITY_NOT_LOADED', 'Tool is not in this program capability set.'); return
        }
        if (++count > input.maxToolCalls) { failure('PTC_CALL_LIMIT', 'Local program exceeded its tool call limit.'); return }
        const id = message.id
        const name = message.name
        const argumentsText = message.arguments
        const timeout = typeof message.timeout === 'number' && Number.isSafeInteger(message.timeout) ? message.timeout : -1
        bridgeBytes += Buffer.byteLength(argumentsText)
        if (bridgeBytes > 32 * 1024 * 1024) { failure('PTC_BRIDGE_LIMIT', 'Program tool traffic exceeds 32 MiB; narrow tool queries.'); return }
        let parsedArgs: Json
        try {
          parsedArgs = JSON.parse(argumentsText) as Json
        } catch (error) {
          resume()
          if (!isStopped()) worker.postMessage({ id, error: error instanceof Error ? error.message : String(error) })
          return
        }
        const ordinal = count - 1
        const execution = (async () => {
          try {
            const output = await input.execute(name, parsedArgs, ordinal, controller.signal, timeout)
            if (isStopped()) return
            const value = JSON.stringify(output)
            bridgeBytes += Buffer.byteLength(value)
            if (bridgeBytes > 32 * 1024 * 1024) { failure('PTC_BRIDGE_LIMIT', 'Program tool traffic exceeds 32 MiB; narrow tool queries.'); return }
            resume()
            worker.postMessage({ id, value })
          } catch (error) {
            resume()
            if (!isStopped()) worker.postMessage({ id, error: error instanceof Error ? error.message : String(error) })
          }
        })()
        pending.add(execution)
        void execution.finally(() => pending.delete(execution))
      })
    })
  } finally {
    stopped = true
    clearTimeout(timer)
    input.signal.removeEventListener('abort', abort)
    controller.abort(new Error('Local program finished.'))
    port1.close()
    try { await worker.terminate() } finally { activeWorkers-- }
    await Promise.allSettled(pending)
  }
}
