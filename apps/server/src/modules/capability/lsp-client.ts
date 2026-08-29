import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { lensError, type ProviderRequestValue } from '../../../../../packages/contracts/src/index.js'
import { Mutex } from '../../shared/mutex.js'
import { restrictedProcessEnvironment } from '../execution/process-environment.js'
import { isAllowedLspMethod, isLspWriteMethod } from './effects.js'

export interface LspCallInput {
  readonly serverId: string
  readonly command: string
  readonly args: readonly string[]
  readonly workspacePaths: readonly string[]
  readonly cwd: string
  readonly sessionId: string
  readonly method: string
  readonly params: unknown
  readonly initializationOptions?: unknown
  readonly maxFrameBytes?: number
  readonly maxBufferBytes?: number
}

export interface LspCallOutput {
  readonly method: string
  readonly response: ProviderRequestValue | null
  readonly notifications: readonly ProviderRequestValue[]
  readonly restarted: boolean
}

interface PendingRequest {
  readonly resolve: (value: ProviderRequestValue | null) => void
  readonly reject: (error: unknown) => void
}

const LSP_SHUTDOWN_GRACE_MS = 1000
const LSP_TERMINATION_GRACE_MS = 1000
const LSP_SESSION_LIMIT = 32
const LSP_INITIALIZE_TIMEOUT_MS = 10000

class LspSession {
  readonly #child: ChildProcessWithoutNullStreams
  readonly #pending = new Map<number, PendingRequest>()
  readonly #notifications: ProviderRequestValue[] = []
  #notificationBytes = 0
  #buffer = Buffer.alloc(0)
  #nextRequestId = 1
  #closed = false
  #initialized = false
  #closing: Promise<void> | undefined

  constructor(
    private readonly command: string,
    private readonly args: readonly string[],
    private readonly cwd: string,
    private readonly initializationOptions: unknown,
    private readonly maxFrameBytes: number,
    private readonly maxBufferBytes: number
  ) {
    this.#child = spawn(command, [...args], {
      cwd,
      env: restrictedProcessEnvironment(),
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    })
    this.#child.stdout.on('data', (chunk: Buffer) => this.#consume(chunk))
    this.#child.stderr.on('data', () => undefined)
    this.#child.stdin.on('error', (cause) => {
      this.#failAll(lensError('LSP_SERVER_UNAVAILABLE', 'The LSP server input stream failed.', 503, { cause }))
      void terminateChild(this.#child).catch(() => undefined)
    })
    this.#child.once('error', (cause) => this.#failAll(
      lensError('LSP_SERVER_UNAVAILABLE', 'The LSP server could not start.', 503, { cause })
    ))
    this.#child.once('close', () => this.#failAll(
      lensError('LSP_SERVER_UNAVAILABLE', 'The LSP server stopped unexpectedly.', 503)
    ))
  }

  get initialized(): boolean {
    return this.#initialized
  }

  get closed(): boolean {
    return this.#closed
  }

  async request(
    method: string,
    params: unknown,
    signal: AbortSignal | undefined,
    allowClosing = false
  ): Promise<ProviderRequestValue | null> {
    if (this.#closed || this.#closing !== undefined && !allowClosing) {
      throw lensError('LSP_SERVER_UNAVAILABLE', 'The LSP session is closed.', 503)
    }
    if (signal?.aborted) throw new DOMException('The LSP request was cancelled.', 'AbortError')
    const id = this.#nextRequestId
    this.#nextRequestId += 1
    const result = new Promise<ProviderRequestValue | null>((resolveResult, rejectResult) => {
      this.#pending.set(id, { resolve: resolveResult, reject: rejectResult })
    })
    const onAbort = (): void => {
      const pending = this.#pending.get(id)
      if (pending === undefined) return
      this.#pending.delete(id)
      try {
        this.notify('$/cancelRequest', { id }, allowClosing)
      } catch {
        // Cancellation remains authoritative even if the server input stream
        // has already failed. The pending request must still reject locally.
      } finally {
        pending.reject(new DOMException('The LSP request was cancelled.', 'AbortError'))
      }
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      this.#send({ jsonrpc: '2.0', id, method, params })
      return await result
    } catch (error) {
      this.#pending.delete(id)
      throw error
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  notify(method: string, params?: unknown, allowClosing = false): void {
    if (this.#closed || this.#closing !== undefined && !allowClosing) return
    this.#send({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })
  }

  drainNotifications(): readonly ProviderRequestValue[] {
    const notifications = [...this.#notifications]
    this.#notifications.length = 0
    this.#notificationBytes = 0
    return notifications
  }

  markInitialized(): void {
    this.#initialized = true
  }

  async close(): Promise<void> {
    this.#closing ??= this.#close()
    await this.#closing
  }

  async #close(): Promise<void> {
    const closedError = lensError('LSP_SERVER_UNAVAILABLE', 'The LSP session was closed.', 503)
    if (!this.#closed) {
      this.#reject(closedError)
      if (this.#initialized && this.#child.exitCode === null && this.#child.stdin.writable) {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), LSP_SHUTDOWN_GRACE_MS)
        try {
          await this.request('shutdown', null, controller.signal, true)
        } catch {
          // A failed or timed-out protocol shutdown falls through to process termination.
        } finally {
          clearTimeout(timer)
        }
        try {
          this.notify('exit', undefined, true)
        } catch {
          // The process may close between the shutdown response and exit notification.
        }
      }
      this.#closed = true
      this.#reject(closedError)
    }
    await terminateChild(this.#child)
  }

  #send(message: Readonly<Record<string, unknown>>): void {
    if (this.#closed || !this.#child.stdin.writable) {
      throw lensError('LSP_SERVER_UNAVAILABLE', 'The LSP server is not writable.', 503)
    }
    const body = Buffer.from(JSON.stringify(message), 'utf8')
    if (body.byteLength > this.maxFrameBytes) {
      throw lensError('CALL_ARGUMENTS_INVALID', 'The LSP request exceeded the configured frame limit.', 422)
    }
    this.#child.stdin.write(`Content-Length: ${body.byteLength}\r\n\r\n`)
    this.#child.stdin.write(body)
  }

  #consume(chunk: Buffer): void {
    if (this.#buffer.byteLength + chunk.byteLength > this.maxBufferBytes) {
      this.#protocolFailure('The LSP server exceeded the configured response buffer limit.')
      return
    }
    this.#buffer = Buffer.concat([this.#buffer, chunk])
    for (;;) {
      const separator = this.#buffer.indexOf(Buffer.from('\r\n\r\n'))
      if (separator < 0) {
        if (this.#buffer.byteLength > 8192) this.#protocolFailure('The LSP server returned an oversized header.')
        return
      }
      const header = this.#buffer.subarray(0, separator).toString('ascii')
      const contentLengthHeaders = header.split('\r\n').filter((line) => /^Content-Length:/iu.test(line))
      const match = contentLengthHeaders.length === 1
        ? /^Content-Length:\s*(\d+)\s*$/iu.exec(contentLengthHeaders[0] ?? '')
        : null
      if (match?.[1] === undefined) {
        this.#protocolFailure('The LSP server returned an invalid header.')
        return
      }
      const length = Number(match[1])
      if (!Number.isSafeInteger(length) || length < 0 || length > this.maxFrameBytes) {
        this.#protocolFailure('The LSP server exceeded the configured frame limit.')
        return
      }
      const bodyStart = separator + 4
      if (this.#buffer.byteLength < bodyStart + length) return
      const body = this.#buffer.subarray(bodyStart, bodyStart + length)
      this.#buffer = this.#buffer.subarray(bodyStart + length)
      let message: Readonly<Record<string, unknown>>
      try {
        const parsed: unknown = JSON.parse(body.toString('utf8'))
        if (!isRecord(parsed)) throw new TypeError('LSP message is not an object.')
        message = parsed
      } catch (cause) {
        this.#failAll(lensError('LSP_PROTOCOL_ERROR', 'The LSP server returned invalid JSON.', 502, { cause }))
        void terminateChild(this.#child).catch(() => undefined)
        return
      }
      try {
        this.#handle(message)
      } catch (cause) {
        this.#failAll(lensError('LSP_PROTOCOL_ERROR', 'The LSP message could not be handled.', 502, { cause }))
        void terminateChild(this.#child).catch(() => undefined)
        return
      }
    }
  }

  #handle(message: Readonly<Record<string, unknown>>): void {
    const method = typeof message.method === 'string' ? message.method : null
    if (method !== null) {
      const requestId = typeof message.id === 'number' || typeof message.id === 'string'
        ? message.id
        : null
      if (requestId !== null) {
        this.#send({
          jsonrpc: '2.0',
          id: requestId,
          error: { code: -32601, message: 'Lens does not support server-initiated LSP requests.' }
        })
      } else if (isProviderValue(message)) this.#enqueueNotification(message)
      return
    }
    const id = typeof message.id === 'number' ? message.id : null
    if (id !== null) {
      const pending = this.#pending.get(id)
      if (pending === undefined) return
      this.#pending.delete(id)
      if (isRecord(message.error)) {
        pending.reject(lensError('LSP_PROTOCOL_ERROR', 'The LSP server rejected the request.', 502, {
          details: { code: typeof message.error.code === 'number' ? message.error.code : null }
        }))
        return
      }
      pending.resolve(isProviderValue(message.result) ? message.result : null)
      return
    }
    if (isProviderValue(message)) this.#enqueueNotification(message)
  }

  #enqueueNotification(message: ProviderRequestValue): void {
    const byteLength = Buffer.byteLength(JSON.stringify(message), 'utf8')
    if (byteLength > this.maxBufferBytes) {
      throw lensError('LSP_PROTOCOL_ERROR', 'The LSP notification exceeded the configured buffer limit.', 502)
    }
    while (this.#notifications.length > 0
      && (this.#notifications.length >= 128 || this.#notificationBytes + byteLength > this.maxBufferBytes)) {
      const removed = this.#notifications.shift()
      if (removed !== undefined) {
        this.#notificationBytes -= Buffer.byteLength(JSON.stringify(removed), 'utf8')
      }
    }
    this.#notifications.push(message)
    this.#notificationBytes += byteLength
  }

  #reject(error: unknown): void {
    for (const pending of this.#pending.values()) pending.reject(error)
    this.#pending.clear()
  }

  #failAll(error: unknown): void {
    if (this.#closed && this.#pending.size === 0) return
    this.#closed = true
    this.#reject(error)
  }

  #protocolFailure(message: string): void {
    this.#failAll(lensError('LSP_PROTOCOL_ERROR', message, 502))
    void terminateChild(this.#child).catch(() => undefined)
  }
}

export class LspClientPool {
  readonly #sessions = new Map<string, LspSession>()
  readonly #sessionMutex = new Mutex()
  readonly #keyMutexes = new Map<string, Mutex>()
  #closing = false

  async execute(input: LspCallInput, signal: AbortSignal): Promise<LspCallOutput> {
    if (this.#closing) throw lensError('LSP_SERVER_UNAVAILABLE', 'The LSP client pool is closing.', 503)
    validateMethod(input.method)
    assertLspParamsWithinProject(input.workspacePaths, input.params)
    const maxFrameBytes = boundedLimit(input.maxFrameBytes, 8 * 1024 * 1024)
    const maxBufferBytes = boundedLimit(input.maxBufferBytes, 16 * 1024 * 1024)
    if (maxBufferBytes < maxFrameBytes + 8192) {
      throw lensError('CONFIG_INVALID', 'The LSP buffer limit must exceed the frame limit.', 422)
    }
    const key = `${input.serverId}\u0000${input.cwd}\u0000${input.sessionId}`
    let restarted = false
    const keyMutex = this.#keyMutexes.get(key) ?? new Mutex()
    this.#keyMutexes.set(key, keyMutex)
    const session = await keyMutex.runExclusive(async () => {
      if (this.#closing) throw lensError('LSP_SERVER_UNAVAILABLE', 'The LSP client pool is closing.', 503)
      const selected = await this.#selectSession(key, input, maxFrameBytes, maxBufferBytes)
      restarted = selected.restarted
      if (!selected.session.initialized) {
        try {
          await this.#initializeSession(selected.session, input, signal)
        } catch (error) {
          await this.#sessionMutex.runExclusive(() => {
            if (this.#sessions.get(key) === selected.session) this.#sessions.delete(key)
          })
          await selected.session.close()
          throw error
        }
      }
      return selected.session
    })
    try {
      if (isNotificationMethod(input.method)) {
        session.notify(input.method, input.params)
        return this.#output(input.method, null, session, restarted)
      }
      const response = await session.request(input.method, input.params, signal)
      return this.#output(input.method, response, session, restarted)
    } catch (error) {
      if (this.#sessions.get(key) === session && session.closed) this.#sessions.delete(key)
      throw error
    }
  }

  async close(): Promise<void> {
    this.#closing = true
    const sessions = await this.#sessionMutex.runExclusive(() => {
      const current = [...this.#sessions.values()]
      this.#sessions.clear()
      return current
    })
    await Promise.all(sessions.map((session) => session.close()))
    this.#keyMutexes.clear()
  }

  async #selectSession(
    key: string,
    input: LspCallInput,
    maxFrameBytes: number,
    maxBufferBytes: number
  ): Promise<{ readonly session: LspSession; readonly restarted: boolean }> {
    let evicted: LspSession | undefined
    const selected = await this.#sessionMutex.runExclusive(() => {
      let current = this.#sessions.get(key)
      if (current?.closed === true) {
        this.#sessions.delete(key)
        current = undefined
      }
      if (current === undefined) {
        if (this.#sessions.size >= LSP_SESSION_LIMIT) {
          const oldest = this.#sessions.entries().next().value
          if (oldest !== undefined) {
            this.#sessions.delete(oldest[0])
            evicted = oldest[1]
          }
        }
        current = new LspSession(
          input.command,
          input.args,
          input.cwd,
          input.initializationOptions,
          maxFrameBytes,
          maxBufferBytes
        )
        this.#sessions.set(key, current)
        return { session: current, restarted: true }
      }
      this.#sessions.delete(key)
      this.#sessions.set(key, current)
      return { session: current, restarted: false }
    })
    await evicted?.close()
    return selected
  }

  async #initializeSession(session: LspSession, input: LspCallInput, signal: AbortSignal): Promise<void> {
    const controller = new AbortController()
    const timeoutState = { timedOut: false }
    const onAbort = (): void => controller.abort()
    signal.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      timeoutState.timedOut = true
      controller.abort()
    }, LSP_INITIALIZE_TIMEOUT_MS)
    try {
      const response = await session.request('initialize', {
        processId: process.pid,
        rootUri: pathToFileURL(input.cwd).href,
        capabilities: {},
        ...(input.initializationOptions === undefined
          ? {} : { initializationOptions: input.initializationOptions })
      }, controller.signal)
      if (timeoutState.timedOut) throw lensError('LSP_SERVER_UNAVAILABLE', 'The LSP initialize request timed out.', 503)
      if (response === null) throw lensError('LSP_PROTOCOL_ERROR', 'The LSP initialize response was empty.', 502)
      session.markInitialized()
      session.notify('initialized', {})
    } catch (error) {
      if (timeoutState.timedOut) throw lensError('LSP_SERVER_UNAVAILABLE', 'The LSP initialize request timed out.', 503, { cause: error })
      throw error
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }
  }

  #output(
    method: string,
    response: ProviderRequestValue | null,
    session: LspSession,
    restarted: boolean
  ): LspCallOutput {
    return {
      method,
      response,
      notifications: session.drainNotifications(),
      restarted
    }
  }
}

export function lspProjectPath(workspacePaths: string | readonly string[], value: string): string {
  const roots = (typeof workspacePaths === 'string' ? [workspacePaths] : workspacePaths)
    .map((path) => realpathSync(resolve(path)))
  const root = roots.find((candidate) => !isAbsolute(value) || isWithin(candidate, value))
  if (root === undefined) {
    throw lensError('CALL_ARGUMENTS_INVALID', 'The LSP project path is outside the configured Workspace.', 422)
  }
  const target = resolve(root, value)
  if (!isWithin(root, target)) {
    throw lensError('CALL_ARGUMENTS_INVALID', 'The LSP project path is outside the configured Workspace.', 422)
  }
  let existing = target
  while (!existsSync(existing)) {
    const parent = dirname(existing)
    if (parent === existing) break
    existing = parent
  }
  const resolvedExisting = realpathSync(existing)
  const resolvedRelation = relative(root, resolvedExisting)
  if (resolvedRelation === '..' || resolvedRelation.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)) {
    throw lensError('CALL_ARGUMENTS_INVALID', 'The LSP project path resolves outside the configured Workspace.', 422)
  }
  return target
}

function isWithin(root: string, target: string): boolean {
  const relation = relative(root, target)
  return relation === '' || (relation !== '..' && !relation.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`))
}

function validateMethod(method: string): void {
  if (!isAllowedLspMethod(method)) {
    throw lensError('CALL_ARGUMENTS_INVALID', 'The LSP method is not allowed.', 422)
  }
}

function isNotificationMethod(method: string): boolean {
  return method.startsWith('textDocument/did')
}

function assertLspParamsWithinProject(workspacePaths: readonly string[], value: unknown, seen = new Set<object>()): void {
  if (typeof value === 'string') {
    if (/^file:/iu.test(value)) {
      let path: string
      try {
        path = fileURLToPath(value)
      } catch (cause) {
        throw lensError('CALL_ARGUMENTS_INVALID', 'The LSP request contains an invalid file URI.', 422, { cause })
      }
      lspProjectPath(workspacePaths, path)
    }
    return
  }
  if (typeof value !== 'object' || value === null || seen.has(value)) return
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) assertLspParamsWithinProject(workspacePaths, item, seen)
    return
  }
  for (const item of Object.values(value)) assertLspParamsWithinProject(workspacePaths, item, seen)
}

function boundedLimit(value: number | undefined, fallback: number): number {
  return Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : fallback
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isProviderValue(value: unknown): value is ProviderRequestValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every(isProviderValue)
  return isRecord(value) && Object.values(value).every(isProviderValue)
}

async function terminateChild(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  child.kill()
  if (await waitForChildClose(child, LSP_TERMINATION_GRACE_MS)) return
  child.kill('SIGKILL')
  await waitForChildClose(child, LSP_TERMINATION_GRACE_MS)
}

async function waitForChildClose(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true
  return await new Promise<boolean>((resolveWait) => {
    const onClose = (): void => {
      clearTimeout(timer)
      resolveWait(true)
    }
    const timer = setTimeout(() => {
      child.removeListener('close', onClose)
      resolveWait(false)
    }, timeoutMs)
    child.once('close', onClose)
  })
}

export function lspEffectScope(method: string): 'read_only' | 'workspace_write' {
  return isLspWriteMethod(method) ? 'workspace_write' : 'read_only'
}
