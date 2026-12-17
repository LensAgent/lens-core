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
  readonly waiting?: {
    read(): boolean
    subscribe(changed: () => void): () => void
  }
  execute(capabilityId: string, args: Json, ordinal: number, signal: AbortSignal, timeout: number): Promise<Json>
}

let activeWorkers = 0
const maxWorkers = 8

/** A fresh isolated interpreter per call. Only JSON crosses its tool bridge. */
export async function runLocalProgram(input: LocalProgram): Promise<Json> {
  input.signal.throwIfAborted()
  if (Buffer.byteLength(input.program) > 262144) fail('PTC_INPUT_LIMIT', 400, 'Program exceeds 256 KiB.')
  if (activeWorkers >= maxWorkers) fail('PTC_CAPACITY', 429, 'Local program workers are busy.')
  const controller = new AbortController()
  const abort = (): void => controller.abort(input.signal.reason)

  const state = input.state ?? new Map<string, string>()
  // Only the worker blocks. The Core event loop serializes individual operations.
  const { port1, port2 } = new MessageChannel()
  const ready = new Int32Array(new SharedArrayBuffer(4))
  port1.on('message', ({ op, key, value }: { op: string; key: string; value: string }) => {
    let reply: string | undefined
    switch (op) {
      case 'store': state.set(key, value); break
      case 'load': reply = state.get(key); break
      case 'remove': reply = JSON.stringify(state.delete(key)); break
      case 'keys': reply = JSON.stringify([...state.keys()]); break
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
  let stopped = false
  const isStopped = (): boolean => stopped
  let timer: ReturnType<typeof setTimeout> | undefined
  let unsubscribe: (() => void) | undefined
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
      let paused = false
      const refreshDeadline = (): void => {
        if (isStopped()) return
        const now = performance.now()
        if (!paused) remaining -= now - started
        started = now
        clearTimeout(timer)
        try {
          paused = input.waiting?.read() === true
        } catch (error) {
          stop(error instanceof Error ? error : new Error(String(error)))
          return
        }
        // Policy review and user input pause the remaining execution budget.
        if (!paused) timer = setTimeout(() => failure('PTC_TIMEOUT', 'Local program exceeded its deadline.'), Math.max(0, remaining))
      }
      unsubscribe = input.waiting?.subscribe(refreshDeadline)
      refreshDeadline()
      worker.on('error', (error) => stop(error))
      worker.on('exit', (code) => { if (!isStopped()) failure('PTC_WORKER_EXIT', `Local program worker exited without a result (${code}).`) })
      worker.on('message', (message: { type: string; timeout?: number; id?: number; name?: string; arguments?: string; value?: string; error?: string }) => {
        if (isStopped()) return
        if (message.type === 'notify') { input.notify?.(message.value ?? ''); return }
        if (message.type === 'error') { failure('PTC_EXECUTION_FAILED', message.error ?? 'Local program failed.'); return }
        if (message.type === 'done') {
          if (pending.size > 0) { failure('PTC_UNAWAITED_TOOLS', 'Await all tool calls before returning.'); return }
          stopped = true
          resolve(JSON.parse(message.value ?? 'null') as Json)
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
        bridgeBytes += Buffer.byteLength(argumentsText)
        if (bridgeBytes > 32 * 1024 * 1024) { failure('PTC_BRIDGE_LIMIT', 'Program tool traffic exceeds 32 MiB; narrow tool queries.'); return }
        const execution = (async () => {
          try {
            const output = await input.execute(name, JSON.parse(argumentsText) as Json, count - 1, controller.signal, message.timeout ?? 0)
            if (isStopped()) return
            const value = JSON.stringify(output)
            bridgeBytes += Buffer.byteLength(value)
            if (bridgeBytes > 32 * 1024 * 1024) { failure('PTC_BRIDGE_LIMIT', 'Program tool traffic exceeds 32 MiB; narrow tool queries.'); return }
            worker.postMessage({ id, value })
          } catch (error) {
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
    unsubscribe?.()
    input.signal.removeEventListener('abort', abort)
    controller.abort(new Error('Local program finished.'))
    port1.close()
    try { await worker.terminate() } finally { activeWorkers-- }
    await Promise.allSettled(pending)
  }
}
