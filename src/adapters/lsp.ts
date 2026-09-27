import { existsSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { fail, type CapabilityAdapter, type CapabilityDefinition, type CapabilityInvocation, type CapabilityOutput, type Json } from '../core/domain.js'
import type { HarnessConfig } from '../config/schema.js'
import { LspProcess } from '../execution/lsp-process.js'
import type { RegisteredCapability } from '../runtime/capabilities.js'
import { capabilityManifest } from '../runtime/manifests.js'

interface Client {
  readonly serverId: string
  readonly process: LspProcess
  readonly controller: AbortController
  promise: Promise<LspProcess>
  active: number
  ready: boolean
  timer: ReturnType<typeof setTimeout> | undefined
}

export class LspPool {
  readonly #clients = new Map<string, Client>()
  #closed = false

  constructor(readonly servers: NonNullable<HarnessConfig['lspServers']>, readonly verifyWorkspace: (paths: readonly string[]) => Promise<void> = async () => {}) {}

  async request(serverId: string, workspacePaths: readonly string[], sessionId: string, method: string, params: Json, signal: AbortSignal): Promise<Json> {
    signal.throwIfAborted()
    if (this.#closed) fail('LSP_SERVER_UNAVAILABLE', 503, 'The LSP pool is closed.')
    await this.verifyWorkspace(workspacePaths)
    signal.throwIfAborted()
    const projectPath = this.projectPath(serverId, workspacePaths)
    assertFileUris(workspacePaths, params)
    const config = this.servers[serverId]
    if (config === undefined) fail('LSP_SERVER_UNAVAILABLE', 404, 'The LSP server is not configured.')
    const sessionKey = key(serverId, projectPath, sessionId)
    const restarted = this.#clients.get(sessionKey)?.process.closed ?? true
    const client = this.#client(serverId, projectPath, sessionKey)
    client.active++
    if (client.timer !== undefined) clearTimeout(client.timer)
    const deadline = new AbortController()
    const timeout = setTimeout(() => deadline.abort(Object.assign(new Error('The LSP request timed out.'), { code: 'LSP_TIMEOUT' })), config.requestTimeoutMs ?? 30000)
    const combined = AbortSignal.any([signal, deadline.signal, client.controller.signal])
    try {
      const process = await abortable(client.promise, combined)
      let response: Json = null
      if (isNotification(method)) await process.notify(method, params, false, combined)
      else response = jsonValue(await process.request(method, params, combined))
      return { method, response, notifications: process.drainNotifications().map(jsonValue), restarted }
    } finally {
      clearTimeout(timeout)
      client.active--
      if (!client.ready && client.active === 0) {
        client.controller.abort(new Error('No callers remain for LSP initialization.'))
        await client.process.close()
        if (this.#clients.get(sessionKey) === client) this.#clients.delete(sessionKey)
      } else if (client.active === 0 && this.#clients.get(sessionKey) === client) {
        client.timer = setTimeout(() => {
          if (client.active === 0 && this.#clients.get(sessionKey) === client) {
            this.#clients.delete(sessionKey)
            void client.process.close()
          }
        }, config.idleTimeoutMs ?? 300000)
        client.timer.unref()
      }
    }
  }

  projectPath(serverId: string, workspacePaths: readonly string[]): string {
    const configured = this.servers[serverId]?.project ?? '.'
    const roots = workspacePaths.map((path) => realpathSync(resolve(path)))
    const root = isAbsolute(configured) ? roots.find((candidate) => within(candidate, configured)) : roots[0]
    if (root === undefined) fail('WORKSPACE_INVALID', 400, 'The LSP project is outside the Workspace.')
    const project = resolve(root, configured)
    assertRealPath(root, project)
    return project
  }

  async close(): Promise<void> {
    this.#closed = true
    const clients = [...this.#clients.values()]
    this.#clients.clear()
    for (const client of clients) {
      if (client.timer !== undefined) clearTimeout(client.timer)
      client.controller.abort(new Error('The LSP pool closed.'))
    }
    await Promise.allSettled(clients.map(client => client.process.close()))
  }

  #client(serverId: string, workspacePath: string, sessionKey: string): Client {
    for (const [key, client] of this.#clients) {
      if (!client.process.closed) continue
      if (client.timer !== undefined) clearTimeout(client.timer)
      this.#clients.delete(key)
      void client.process.close()
    }
    const existing = this.#clients.get(sessionKey)
    if (existing !== undefined) return existing
    const config = this.servers[serverId]
    if (config === undefined) fail('LSP_SERVER_UNAVAILABLE', 404, 'The LSP server is not configured.')
    if ([...this.#clients.values()].filter(client => client.serverId === serverId).length >= (config.maxSessions ?? 16)) fail('LSP_SESSION_LIMIT', 429, 'The LSP session limit has been reached.')
    const process = new LspProcess(config.command, config.args ?? [], workspacePath, config.maxFrameBytes ?? 4194304, config.maxBufferBytes ?? 8388608, config.requestTimeoutMs ?? 30000)
    const client: Client = { serverId, process, controller: new AbortController(), promise: Promise.resolve(process), active: 0, ready: false, timer: undefined }
    this.#clients.set(sessionKey, client)
    client.promise = (async () => {
      try {
        await process.request('initialize', { processId: null, rootUri: pathToFileURL(workspacePath).href, capabilities: {}, initializationOptions: config.initializationOptions ?? null }, client.controller.signal)
        client.controller.signal.throwIfAborted()
        process.markInitialized()
        await process.notify('initialized', {})
        client.ready = true
        return process
      } catch (error) {
        await process.close()
        if (this.#clients.get(sessionKey) === client) this.#clients.delete(sessionKey)
        throw error
      }
    })()
    void client.promise.catch(() => undefined)
    return client
  }
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('LSP request cancelled.'))
  return new Promise((resolve, reject) => {
    const abort = (): void => { signal.removeEventListener('abort', abort); reject(signal.reason instanceof Error ? signal.reason : new Error('LSP request cancelled.')) }
    signal.addEventListener('abort', abort, { once: true })
    void promise.then(value => { signal.removeEventListener('abort', abort); resolve(value) }, (error: unknown) => { signal.removeEventListener('abort', abort); reject(error instanceof Error ? error : new Error(String(error))) })
  })
}

export class LspAdapter implements CapabilityAdapter {
  readonly id = 'lsp'

  constructor(readonly pool: LspPool) {}

  async execute(invocation: CapabilityInvocation): Promise<CapabilityOutput> {
    const input = object(invocation.arguments)
    const serverId = string(input.server_id)
    const method = string(input.method)
    if (!allowedMethods.has(method)) fail('CALL_ARGUMENTS_INVALID', 422, `LSP method ${method} is not allowed.`)
    if (invocation.workspacePaths.length === 0) fail('WORKSPACE_INVALID', 503, 'LSP requires a Workspace root.')
    return { content: await this.pool.request(serverId, invocation.workspacePaths, optionalString(input.session_id) ?? 'default', method, jsonValue(input.params ?? {}), invocation.signal) }
  }
}

export function lspCapabilities(config: NonNullable<HarnessConfig['lspServers']>, pool: LspPool): readonly RegisteredCapability[] {
  const serverIds = Object.keys(config).sort()
  if (serverIds.length === 0) return []
  const adapter = new LspAdapter(pool)
  const definition: CapabilityDefinition = {
    id: 'lsp_request',
    title: 'LSP request',
    description: 'Send an allowed request or notification to a configured Language Server.',
    adapterId: adapter.id,
    effect: 'read_only',
    loadMode: 'deferred',
    outputLimitBytes: 1048576,
    defaultAssignment: 'configured',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        server_id: { type: 'string', enum: serverIds },
        session_id: { type: 'string', minLength: 1 },
        method: { type: 'string', enum: [...allowedMethods] },
        params: { type: 'object', additionalProperties: true }
      },
      required: ['server_id', 'method']
    }
  }
  return [{
    definition,
    adapter,
    manifest: capabilityManifest(definition, ['read_only', 'workspace_write']),
    effect: (input) => writeMethods.has(string(object(input).method)) ? 'workspace_write' : 'read_only',
    claims: (context) => [{ resource: '*', mode: writeMethods.has(string(object(context.arguments).method)) ? 'write' : 'read' }]
  }]
}

const allowedMethods = new Set([
  'textDocument/didOpen',
  'textDocument/didChange',
  'textDocument/didClose',
  'textDocument/didSave',
  'textDocument/diagnostic',
  'textDocument/hover',
  'textDocument/definition',
  'textDocument/references',
  'textDocument/rename',
  'textDocument/codeAction',
  'textDocument/completion',
  'project/diagnostic',
  'project/symbol',
  'workspace/symbol'
])

const writeMethods = new Set(['textDocument/rename', 'textDocument/codeAction'])

function isNotification(method: string): boolean {
  return method.startsWith('textDocument/did')
}

function assertFileUris(workspacePaths: readonly string[], value: unknown): void {
  if (typeof value === 'string' && value.toLowerCase().startsWith('file:')) {
    let path: string
    try { path = fileURLToPath(value) } catch { fail('CALL_ARGUMENTS_INVALID', 422, 'The LSP request contains an invalid file URI.') }
    const roots = workspacePaths.map((root) => realpathSync(resolve(root)))
    const root = roots.find((candidate) => within(candidate, path))
    if (root === undefined) fail('CALL_ARGUMENTS_INVALID', 422, 'The LSP request references a file outside the Workspace.')
    assertRealPath(root, path)
    return
  }
  if (Array.isArray(value)) {
    for (const entry of value) assertFileUris(workspacePaths, entry)
  } else if (objectLike(value)) {
    for (const entry of Object.values(value)) assertFileUris(workspacePaths, entry)
  }
}

function assertRealPath(root: string, target: string): void {
  if (!within(root, target)) fail('CALL_ARGUMENTS_INVALID', 422, 'The LSP path is outside the Workspace.')
  let existing = target
  while (!existsSync(existing)) {
    const parent = dirname(existing)
    if (parent === existing) break
    existing = parent
  }
  if (!within(root, realpathSync(existing))) fail('CALL_ARGUMENTS_INVALID', 422, 'The LSP path resolves outside the Workspace.')
}

function within(root: string, target: string): boolean {
  const relation = relative(root, resolve(target))
  return relation === '' || (relation !== '..' && !relation.startsWith(`..${sep}`) && !isAbsolute(relation))
}

function key(serverId: string, workspacePath: string, sessionId: string): string {
  return `${serverId}\u0000${workspacePath}\u0000${sessionId}`
}

function object(value: Json): Readonly<Record<string, unknown>> {
  if (!objectLike(value)) fail('INVALID_INPUT', 400, 'LSP input must be an object.')
  return value
}

function objectLike(value: unknown): value is Readonly<Record<string, Json>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function string(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) fail('INVALID_INPUT', 400, 'A required LSP string is missing.')
  return value
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function jsonValue(value: unknown): Json {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') return value
  if (Array.isArray(value)) return value.map(jsonValue)
  if (typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, jsonValue(entry)]))
  fail('LSP_PROTOCOL_ERROR', 502, 'LSP returned a non-JSON value.')
}
