import { existsSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { fail, type CapabilityAdapter, type CapabilityDefinition, type CapabilityInvocation, type CapabilityOutput, type Json } from '../core/domain.js'
import type { HarnessConfig } from '../config/schema.js'
import { LspProcess } from '../../../execution/src/lsp-process.js'
import type { RegisteredCapability } from '../runtime/capabilities.js'
import { capabilityManifest } from '../runtime/manifests.js'

interface Session {
  readonly process: LspProcess
  readonly restarted: boolean
}

export class LspPool {
  readonly #clients = new Map<string, Promise<LspProcess>>()

  constructor(readonly servers: NonNullable<HarnessConfig['lspServers']>) {}

  async request(serverId: string, workspacePaths: readonly string[], sessionId: string, method: string, params: Json, signal: AbortSignal): Promise<Json> {
    const projectPath = this.projectPath(serverId, workspacePaths)
    assertFileUris(workspacePaths, params)
    const selected = await this.#client(serverId, projectPath, sessionId)
    try {
      if (isNotification(method)) selected.process.notify(method, params)
      const response = isNotification(method) ? null : jsonValue(await selected.process.request(method, params, signal))
      return { method, response, notifications: selected.process.drainNotifications().map(jsonValue), restarted: selected.restarted }
    } catch (error) {
      if (selected.process.closed) this.#clients.delete(key(serverId, projectPath, sessionId))
      throw error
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
    await Promise.allSettled([...this.#clients.values()].map(async (client) => (await client).close()))
    this.#clients.clear()
  }

  async #client(serverId: string, workspacePath: string, sessionId: string): Promise<Session> {
    const sessionKey = key(serverId, workspacePath, sessionId)
    const existing = this.#clients.get(sessionKey)
    if (existing !== undefined) {
      const process = await existing
      if (!process.closed) return { process, restarted: false }
      this.#clients.delete(sessionKey)
    }
    const config = this.servers[serverId]
    if (config === undefined) fail('LSP_SERVER_UNAVAILABLE', 404, `LSP server ${serverId} is not configured.`)
    const created = Promise.resolve().then(async () => {
      const process = new LspProcess(config.command, config.args ?? [], workspacePath, config.maxFrameBytes ?? 4194304, config.maxBufferBytes ?? 8388608)
      await process.request('initialize', {
        processId: process.pid ?? null,
        rootUri: pathToFileURL(workspacePath).href,
        capabilities: {},
        initializationOptions: config.initializationOptions ?? null
      }, AbortSignal.timeout(10000))
      process.markInitialized()
      process.notify('initialized', {})
      return process
    })
    this.#clients.set(sessionKey, created)
    try {
      return { process: await created, restarted: true }
    } catch (error) {
      this.#clients.delete(sessionKey)
      void created.then((process) => process.close(), () => undefined)
      throw error
    }
  }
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
    claims: (input: Json, paths: readonly string[]) => [{ resource: paths[0] ?? '*', mode: writeMethods.has(string(object(input).method)) ? 'write' : 'read' }]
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
