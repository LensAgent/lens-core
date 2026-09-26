import { once } from 'node:events'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

interface Pending {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
}

export class LspProcess {
  readonly #child: ChildProcessWithoutNullStreams
  readonly #pending = new Map<number, Pending>()
  readonly #notifications: unknown[] = []
  #notificationBytes = 0
  #buffer = Buffer.alloc(0)
  #nextId = 1
  #initialized = false
  #closed = false
  #closing: Promise<void> | undefined
  #writeTail: Promise<void> = Promise.resolve()
  #queuedBytes = 0
  readonly #lifetime = new AbortController()

  constructor(command: string, args: readonly string[], cwd: string, readonly maxFrameBytes: number, readonly maxBufferBytes: number, readonly requestTimeoutMs = 30000) {
    this.#child = spawn(command, args, { cwd, env: processEnvironment(), shell: false, windowsHide: true })
    this.#child.stderr.resume()
    this.#child.stdout.on('data', (chunk: Buffer) => this.#receive(chunk))
    this.#child.stdin.on('error', () => this.#fail(lspError('LSP_SERVER_UNAVAILABLE', 'The LSP input stream failed.')))
    this.#child.once('error', () => this.#fail(lspError('LSP_SERVER_UNAVAILABLE', 'The LSP server could not start.')))
    this.#child.once('close', () => this.#fail(lspError('LSP_SERVER_UNAVAILABLE', 'The LSP server exited.')))
  }

  get pid(): number | undefined {
    return this.#child.pid
  }

  get initialized(): boolean {
    return this.#initialized
  }

  get closed(): boolean {
    return this.#closed
  }

  markInitialized(): void {
    this.#initialized = true
  }

  request(method: string, params: unknown, signal?: AbortSignal, allowClosing = false): Promise<unknown> {
    if (this.#closed || (this.#closing !== undefined && !allowClosing)) return Promise.reject(lspError('LSP_SERVER_UNAVAILABLE', 'The LSP session is closed.'))
    if (signal?.aborted === true) return Promise.reject(abortError(signal.reason))
    if (this.#pending.size >= 128) return Promise.reject(lspError('LSP_PROTOCOL_ERROR', 'Too many pending LSP requests.'))
    const deadline = new AbortController()
    const timeout = setTimeout(() => deadline.abort(lspError('LSP_SERVER_UNAVAILABLE', 'The LSP request timed out.')), this.requestTimeoutMs)
    signal = signal === undefined ? deadline.signal : AbortSignal.any([signal, deadline.signal])
    const id = this.#nextId++
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        if (!this.#pending.delete(id)) return
        void this.notify('$/cancelRequest', { id }, allowClosing).catch(() => undefined)
        finish(() => reject(abortError(signal.reason)))
      }
      const finish = (operation: () => void): void => {
        clearTimeout(timeout)
        signal.removeEventListener('abort', onAbort)
        operation()
      }
      this.#pending.set(id, {
        resolve: (value) => finish(() => resolve(value)),
        reject: (error) => finish(() => reject(error))
      })
      signal.addEventListener('abort', onAbort, { once: true })
      void this.#send({ jsonrpc: '2.0', id, method, params }, signal).catch((error: unknown) => {
        this.#pending.delete(id)
        finish(() => reject(asError(error)))
      })
    })
  }

  async notify(method: string, params: unknown, allowClosing = false, signal?: AbortSignal): Promise<void> {
    if (this.#closed || (this.#closing !== undefined && !allowClosing)) throw lspError('LSP_SERVER_UNAVAILABLE', 'The LSP session is closed.')
    await this.#send({ jsonrpc: '2.0', method, params }, signal)
  }

  drainNotifications(): readonly unknown[] {
    const result = this.#notifications.splice(0)
    this.#notificationBytes = 0
    return result
  }

  close(): Promise<void> {
    this.#closing ??= this.#shutdown()
    return this.#closing
  }

  async #shutdown(): Promise<void> {
    if (this.#initialized && !this.#closed) {
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), 1000)
      try {
        await this.request('shutdown', null, controller.signal, true)
        await this.notify('exit', null, true, controller.signal)
      } catch { /* Process termination follows. */ }
      finally { clearTimeout(timeout) }
    }
    await terminate(this.#child)
    this.#fail(lspError('LSP_SERVER_UNAVAILABLE', 'The LSP session was closed.'))
  }

  #send(value: unknown, signal?: AbortSignal): Promise<void> {
    const content = Buffer.from(JSON.stringify(value))
    if (content.byteLength > this.maxFrameBytes) return Promise.reject(lspError('LSP_PROTOCOL_ERROR', 'The LSP frame exceeds the configured limit.'))
    const frame = Buffer.concat([Buffer.from(`Content-Length: ${content.byteLength}\r\n\r\n`), content])
    if (this.#queuedBytes + frame.byteLength > this.maxBufferBytes) return Promise.reject(lspError('LSP_PROTOCOL_ERROR', 'The LSP write queue is full.'))
    this.#queuedBytes += frame.byteLength
    const combined = signal === undefined ? this.#lifetime.signal : AbortSignal.any([signal, this.#lifetime.signal])
    const operation = this.#writeTail.then(async () => {
      combined.throwIfAborted()
      if (!this.#child.stdin.writable) throw lspError('LSP_SERVER_UNAVAILABLE', 'The LSP server is not writable.')
      if (!this.#child.stdin.write(frame)) await once(this.#child.stdin, 'drain', { signal: combined })
    }).finally(() => { this.#queuedBytes -= frame.byteLength })
    this.#writeTail = operation.catch(() => undefined)
    return operation
  }

  #receive(chunk: Buffer): void {
    if (this.#closed) return
    if (this.#buffer.byteLength + chunk.byteLength > this.maxBufferBytes) {
      this.#protocolFailure('The LSP response buffer exceeds the configured limit.')
      return
    }
    this.#buffer = Buffer.concat([this.#buffer, chunk])
    try {
      for (;;) {
        const boundary = this.#buffer.indexOf('\r\n\r\n')
        if (boundary < 0) {
          if (this.#buffer.byteLength > 8192) throw new Error('The LSP header exceeds the configured limit.')
          return
        }
        const headers = this.#buffer.subarray(0, boundary).toString('ascii').split('\r\n')
        const lengths = headers.flatMap((line) => {
          const match = /^Content-Length:\s*(\d+)\s*$/i.exec(line)
          return match?.[1] === undefined ? [] : [Number(match[1])]
        })
        if (lengths.length !== 1 || !Number.isSafeInteger(lengths[0]) || (lengths[0] ?? 0) > this.maxFrameBytes) throw new Error('The LSP Content-Length header is invalid.')
        const start = boundary + 4
        const length = lengths[0] ?? 0
        if (this.#buffer.byteLength < start + length) return
        const source = this.#buffer.subarray(start, start + length).toString()
        this.#buffer = this.#buffer.subarray(start + length)
        const message: unknown = JSON.parse(source)
        if (!record(message)) throw new Error('The LSP message is not an object.')
        this.#dispatch(message)
      }
    } catch (error) {
      this.#protocolFailure(asError(error).message)
    }
  }

  #dispatch(message: Readonly<Record<string, unknown>>): void {
    if (typeof message.method === 'string') {
      if (typeof message.id === 'number' || typeof message.id === 'string') {
        void this.#send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Server-initiated requests are not supported.' } }).catch((error: unknown) => this.#protocolFailure(asError(error).message))
      } else {
        const bytes = Buffer.byteLength(JSON.stringify(message))
        while (this.#notifications.length > 0 && (this.#notifications.length >= 128 || this.#notificationBytes + bytes > this.maxBufferBytes)) {
          const removed = this.#notifications.shift()
          this.#notificationBytes -= Buffer.byteLength(JSON.stringify(removed))
        }
        if (bytes <= this.maxBufferBytes) {
          this.#notifications.push(message)
          this.#notificationBytes += bytes
        }
      }
      return
    }
    if (typeof message.id !== 'number') return
    const pending = this.#pending.get(message.id)
    if (pending === undefined) return
    this.#pending.delete(message.id)
    if (message.error !== undefined) pending.reject(lspError('LSP_PROTOCOL_ERROR', 'The LSP server rejected the request.'))
    else pending.resolve(message.result ?? null)
  }

  #protocolFailure(message: string): void {
    this.#fail(lspError('LSP_PROTOCOL_ERROR', message))
    void terminate(this.#child)
  }

  #fail(error: Error): void {
    if (this.#closed && this.#pending.size === 0) return
    this.#closed = true
    this.#lifetime.abort(error)
    for (const pending of this.#pending.values()) pending.reject(error)
    this.#pending.clear()
  }
}

// Duplicated from executor/src/execution/process.ts (processEnvironment) on purpose: core and
// executor are independent, non-shared projects. If this allowlist changes, mirror the change
// in both files.
function processEnvironment(explicit: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  const bootstrap = new Set(['COMSPEC', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'PATH', 'PATHEXT', 'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR', 'TZ', 'WINDIR'])
  const allowed = new Set([...bootstrap, 'APPDATA', 'CI', 'HOME', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'NODE_ENV', 'NO_PROXY', 'USER', 'USERPROFILE', 'USERNAME', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME'])
  const normalize = (name: string): string => process.platform === 'win32' ? name.toUpperCase() : name
  const selected = new Map<string, readonly [string, string]>()
  for (const [name, value] of Object.entries(process.env)) {
    const key = normalize(name)
    if (value !== undefined && bootstrap.has(key)) selected.set(key, [name, value])
  }
  for (const [name, value] of Object.entries(explicit)) {
    const key = normalize(name)
    if (allowed.has(key)) selected.set(key, [name, value])
  }
  return Object.fromEntries(selected.values())
}

async function terminate(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
  child.kill('SIGTERM')
  let timer: ReturnType<typeof setTimeout> | undefined
  const graceful = await Promise.race([closed.then(() => true), new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), 1000) })])
  if (timer !== undefined) clearTimeout(timer)
  if (!graceful) {
    child.kill('SIGKILL')
    await closed
  }
}

function lspError(code: 'LSP_SERVER_UNAVAILABLE' | 'LSP_PROTOCOL_ERROR', message: string): Error {
  return Object.assign(new Error(message), { code })
}

function abortError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error('The LSP request was cancelled.')
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

function record(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
