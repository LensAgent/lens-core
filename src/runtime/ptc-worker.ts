import { parentPort, workerData, receiveMessageOnPort, type MessagePort } from 'node:worker_threads'
import { stripTypeScriptTypes } from 'node:module'
import { getQuickJS, type QuickJSDeferredPromise } from 'quickjs-emscripten'
import type { StateReply } from './ptc.js'

const MAX_OUTPUT_BYTES = 1024 * 1024
const MAX_LOG_ENTRIES = 1024
const MAX_NOTIFICATIONS = 64

const port = parentPort
if (port === null) throw new Error('PTC must run in a worker.')
const input = workerData as { statePort: MessagePort; ready: Int32Array; program: string; language: string; capabilityIds: string[]; timeoutMs: number }
const module = await getQuickJS()
const runtime = module.newRuntime()
runtime.setMemoryLimit(64 * 1024 * 1024)
runtime.setMaxStackSize(1024 * 1024)
let remainingMs = input.timeoutMs
let deadline = 0
runtime.setInterruptHandler(() => performance.now() >= deadline)

function runWithBudget<T>(action: () => T): T {
  const started = performance.now()
  deadline = started + remainingMs
  try { return action() } finally { remainingMs -= performance.now() - started }
}
const vm = runtime.newContext()
const pending = new Map<number, QuickJSDeferredPromise>()
let sequence = 0
let outputBytes = 0
let notificationCount = 0
const logs: string[] = []
let finished = false
const isFinished = (): boolean => finished

function complete(payload: string): void {
  const parsed = JSON.parse(payload) as Record<string, unknown>
  const serialized = JSON.stringify({ ...parsed, logs })
  if (Buffer.byteLength(serialized) > MAX_OUTPUT_BYTES) throw new Error('PTC output exceeds 1 MiB; return selected data.')
  finished = true
  port?.postMessage({ type: 'done', value: serialized })
}

function report(error: unknown): void {
  if (isFinished()) return
  finished = true
  port?.postMessage({ type: 'error', error: error instanceof Error ? [error.message, error.stack?.split('\n').find(line => line.includes('program.js'))].filter(Boolean).join(' ') : String(error) })
}

function pump(): void {
  const result = runWithBudget(() => runtime.executePendingJobs())
  if (result.error !== undefined) {
    const error: unknown = vm.dump(result.error)
    result.error.dispose()
    report(JSON.stringify(error))
  } else if (pending.size) {
    port?.postMessage({ type: 'idle', count: pending.size })
  }
}

try {
  const sleeper = new Int32Array(new SharedArrayBuffer(4))
  const sleep = vm.newFunction('sleep', value => {
    const ms: unknown = vm.dump(value)
    if (typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms < 0) throw new RangeError('sleep requires nonnegative integer milliseconds')
    Atomics.wait(sleeper, 0, 0, Math.min(ms, Math.max(0, Math.ceil(remainingMs))))
  })
  vm.setProp(vm.global, 'sleep', sleep)
  sleep.dispose()
  const call = vm.newFunction('__call', (name, args, timeout) => {
    const deferred = vm.newPromise()
    const id = sequence++
    pending.set(id, deferred)
    port.postMessage({ type: 'call', id, timeout: vm.getNumber(timeout), name: vm.getString(name), arguments: vm.getString(args) })
    return deferred.handle
  })
  vm.setProp(vm.global, '__call', call)
  call.dispose()
  const log = vm.newFunction('__log', (value) => {
    const text = vm.getString(value)
    outputBytes += Math.max(64, Buffer.byteLength(text))
    if (logs.length >= MAX_LOG_ENTRIES || outputBytes > MAX_OUTPUT_BYTES) throw new Error('PTC output exceeds 1 MiB; return selected data.')
    logs.push(text)
  })
  vm.setProp(vm.global, '__log', log)
  log.dispose()
  const bridge = vm.newFunction('__state', (operation, key, value) => {
    const op = vm.getString(operation)
    if (op === 'exit') {
      complete(vm.getString(value))
      process.exit(0)
    }
    if (op === 'notify') {
      const message = vm.getString(value)
      notificationCount++
      outputBytes += Math.max(64, Buffer.byteLength(message))
      if (notificationCount > MAX_NOTIFICATIONS || outputBytes > MAX_OUTPUT_BYTES) throw new Error('PTC output exceeds 1 MiB.')
      port.postMessage({ type: 'notify', value: message })
      return vm.undefined
    }
    Atomics.store(input.ready, 0, 0)
    input.statePort.postMessage({ op, key: vm.getString(key), value: vm.getString(value) })
    Atomics.wait(input.ready, 0, 0)
    const reply = receiveMessageOnPort(input.statePort)?.message as StateReply | undefined
    if (reply === undefined) return vm.undefined
    if (!reply.ok) throw new Error(reply.error)
    return reply.value === undefined ? vm.undefined : vm.newString(reply.value)
  })
  vm.setProp(vm.global, '__state', bridge)
  bridge.dispose()
  const bootstrap = runWithBudget(() => vm.evalCode(`
    const {tools, console, store, load, remove, keys, notify, text, image, exit} = ((call, bridge, log) => {
      const stringify = JSON.stringify;
      const parse = JSON.parse;
      const isSafeInteger = Number.isSafeInteger;
      const isFiniteNumber = Number.isFinite;
      const freeze = Object.freeze;
      const fromEntries = Object.fromEntries;
      const push = Function.prototype.call.bind(Array.prototype.push);
      const mapArray = Function.prototype.call.bind(Array.prototype.map);
      const joinArray = Function.prototype.call.bind(Array.prototype.join);
      const images = [];
      const seenImages = new Set();
      const addImage = Function.prototype.call.bind(Set.prototype.add);
      const hasImage = Function.prototype.call.bind(Set.prototype.has);
      const tools = freeze(fromEntries(mapArray(${JSON.stringify(input.capabilityIds)}, name => [name, async (args = {}, {timeout_ms = -1} = {}) => {
        if (!isSafeInteger(timeout_ms)) throw new TypeError(name + ': timeout_ms must be an integer');
        return parse(await call(name, stringify(args), timeout_ms));
      }])));
      const consoleObj = freeze({ log: (...args) => log(joinArray(mapArray(args, x => typeof x === 'string' ? x : stringify(x)), ' ')) });
      const request = (op, key, value = '') => {
        if (typeof key !== 'string') throw new TypeError('State keys must be strings');
        const result = bridge(op, key, value);
        return result === undefined ? undefined : parse(result);
      };
      const encode = value => stringify(value, (_, v) => {
        if (v === undefined || typeof v === 'symbol' || typeof v === 'function' || typeof v === 'bigint' || (typeof v === 'number' && !isFiniteNumber(v)))
          throw new TypeError('Expected a JSON value');
        return v;
      });
      const result = value => encode({ value: value === undefined ? null : value, ...(images.length ? { images } : {}) });
      globalThis.__finish = async fn => {
        delete globalThis.__finish;
        return result(await fn());
      };
      return {
        tools,
        console: consoleObj,
        store: (key, value) => request('store', key, encode(value)),
        load: key => request('load', key),
        remove: key => request('remove', key),
        keys: () => request('keys', ''),
        text: v => log(typeof v === 'string' ? v : encode(v)),
        notify: v => request('notify', '', typeof v === 'string' ? v : encode(v)),
        image: id => {
          if (typeof id !== 'string' || id.length === 0) throw new TypeError('image expects an artifact ID');
          if (!hasImage(seenImages, id)) {
            if (images.length >= 16) throw new RangeError('At most 16 images may be returned');
            addImage(seenImages, id);
            push(images, id);
          }
        },
        exit: value => bridge('exit', '', result(value))
      };
    })(globalThis.__call, globalThis.__state, globalThis.__log);
    delete globalThis.__state;
    delete globalThis.__call;
    delete globalThis.__log;
  `))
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
    pump()
  })
  // Strip an async function body so top-level await/return and erasable TS annotations work.
  const wrapped = `globalThis.__finish(async () => {\n${input.program}\n})`
  const code = input.language === 'typescript' ? stripTypeScriptTypes(wrapped, { mode: 'transform' }) : wrapped
  const result = vm.unwrapResult(runWithBudget(() => vm.evalCode(code, 'program.js')))
  const settled = vm.resolvePromise(result)
  pump()
  const value = vm.unwrapResult(await settled)
  if (!isFinished()) complete(vm.getString(value))
  value.dispose()
  result.dispose()
} catch (error) {
  report(error)
}
// Parent terminates the worker on every exit path, including pending promises and runaway jobs.
