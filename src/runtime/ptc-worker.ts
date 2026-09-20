import { parentPort, workerData } from 'node:worker_threads'
import { stripTypeScriptTypes } from 'node:module'
import { getQuickJS, type QuickJSDeferredPromise } from 'quickjs-emscripten'

const port = parentPort
if (port === null) throw new Error('PTC must run in a worker.')
const input = workerData as { program: string; language: string; capabilityIds: string[]; timeoutMs: number }
const module = await getQuickJS()
const runtime = module.newRuntime()
runtime.setMemoryLimit(64 * 1024 * 1024)
runtime.setMaxStackSize(1024 * 1024)
let deadline = Date.now() + input.timeoutMs
runtime.setInterruptHandler(() => Date.now() >= deadline)
const vm = runtime.newContext()
const pending = new Map<number, QuickJSDeferredPromise>()
let sequence = 0
let outputBytes = 0
const logs: string[] = []
let finished = false
const isFinished = (): boolean => finished

function report(error: unknown): void {
  if (isFinished()) return
  finished = true
  port?.postMessage({ type: 'error', error: error instanceof Error ? error.message : String(error) })
}

function pump(): void {
  const result = runtime.executePendingJobs()
  if (result.error !== undefined) {
    const error: unknown = vm.dump(result.error)
    result.error.dispose()
    report(JSON.stringify(error))
  }
}

try {
  const call = vm.newFunction('__call', (name, args) => {
    const deferred = vm.newPromise()
    const id = sequence++
    pending.set(id, deferred)
    port.postMessage({ type: 'call', id, name: vm.getString(name), arguments: vm.getString(args) })
    return deferred.handle
  })
  vm.setProp(vm.global, '__call', call)
  call.dispose()
  const log = vm.newFunction('__log', (value) => {
    const text = vm.getString(value)
    outputBytes += Buffer.byteLength(text)
    if (outputBytes > 1024 * 1024) throw new Error('PTC output exceeds 1 MiB; return selected data.')
    logs.push(text)
  })
  vm.setProp(vm.global, '__log', log)
  log.dispose()
  const bootstrap = vm.evalCode(`
    const tools = Object.freeze(Object.fromEntries(${JSON.stringify(input.capabilityIds)}.map(name => [name, async (args = {}) => JSON.parse(await __call(name, JSON.stringify(args)))])));
    const console = Object.freeze({ log: (...args) => __log(args.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ')) });
  `)
  vm.unwrapResult(bootstrap).dispose()
  port.on('message', (message: { id: number; value?: string; error?: string }) => {
    if (isFinished()) return
    const deferred = pending.get(message.id)
    if (deferred === undefined) return
    pending.delete(message.id)
    const value = message.error === undefined ? vm.newString(message.value ?? 'null') : vm.newError(message.error)
    if (message.error === undefined) deferred.resolve(value)
    else deferred.reject(value)
    value.dispose()
    deferred.dispose()
    deadline = Date.now() + input.timeoutMs
    pump()
  })
  // Strip an async function body so top-level await/return and erasable TS annotations work.
  const wrapped = `(async () => {\n${input.program}\n})()`
  const code = input.language === 'typescript' ? stripTypeScriptTypes(wrapped, { mode: 'transform' }) : wrapped
  const result = vm.unwrapResult(vm.evalCode(code, 'program.js'))
  const settled = vm.resolvePromise(result)
  pump()
  const value = vm.unwrapResult(await settled)
  if (!isFinished()) {
    const content: unknown = vm.dump(value)
    const serialized = JSON.stringify({ value: content ?? null, logs })
    if (Buffer.byteLength(serialized) > 1024 * 1024) throw new Error('PTC output exceeds 1 MiB; return selected data.')
    finished = true
    port.postMessage({ type: 'done', value: serialized })
  }
  value.dispose()
  result.dispose()
} catch (error) {
  report(error)
}
// Parent terminates the worker on every exit path, including pending promises and runaway jobs.
