import { randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import type { HarnessConfig } from '../config/schema.js'
import { fail, LensError, type ArtifactOutput, type CapabilityAdapter, type CapabilityDefinition, type CapabilityInvocation, type CapabilityOutput, type Json } from '../core/domain.js'
import { componentIdentity } from '../core/identity.js'
import type { RegisteredCapability } from '../runtime/capabilities.js'
import { capabilityManifest } from '../runtime/manifests.js'

const protocolVersion = '2026-07-28'
const MAX_MCP_TOOLS = 4096
const MAX_MCP_CATALOG_BYTES = 16 * 1024 * 1024
const MAX_MCP_SCHEMA_BYTES = 256 * 1024

interface McpTool {
  readonly name: string
  readonly title?: string
  readonly description?: string
  readonly inputSchema: Readonly<Record<string, Json>>
  readonly outputSchema?: Readonly<Record<string, Json>>
}

type McpConfig = NonNullable<HarnessConfig['mcpServers']>[string]
type HttpMcpConfig = Extract<McpConfig, { readonly endpoint: string }>
type StdioMcpConfig = Extract<McpConfig, { readonly transport: 'stdio' }>
interface McpConnection {
  discover(signal?: AbortSignal): Promise<readonly McpTool[]>
  call(name: string, argumentsValue: Json, answer: Json | undefined, requestState: string | undefined, signal: AbortSignal): Promise<Json>
}

export class McpElicitationError extends Error {
  constructor(readonly prompt: Json) {
    super('MCP server requires user input.')
    this.name = 'McpElicitationError'
  }
}

export class McpClient {
  readonly headers: Readonly<Record<string, string>>

  constructor(readonly id: string, readonly config: HttpMcpConfig) {
    this.headers = resolveHeaders(id, config.headers ?? {})
  }

  async discover(signal?: AbortSignal): Promise<readonly McpTool[]> {
    const tools: McpTool[] = []
    const cursors = new Set<string>()
    let catalogBytes = 0
    let cursor: string | undefined
    do {
      const result = object(await this.request('tools/list', cursor === undefined ? {} : { cursor }, signal))
      if (!Array.isArray(result.tools)) fail('MCP_PROTOCOL_ERROR', 502, `MCP server ${this.id} returned an invalid tools/list result.`)
      catalogBytes += Buffer.byteLength(JSON.stringify(result.tools))
      if (cursors.size >= 128 || tools.length + result.tools.length > MAX_MCP_TOOLS || catalogBytes > MAX_MCP_CATALOG_BYTES) {
        fail('MCP_PROTOCOL_ERROR', 502, `MCP server ${this.id} exceeded the tool catalog limit.`)
      }
      tools.push(...result.tools.map(tool))
      if (result.nextCursor === undefined) cursor = undefined
      else {
        cursor = string(result.nextCursor)
        if (cursors.has(cursor)) fail('MCP_PROTOCOL_ERROR', 502, `MCP server ${this.id} repeated a tools/list cursor.`)
        cursors.add(cursor)
      }
    } while (cursor !== undefined)
    return tools.sort((left, right) => left.name.localeCompare(right.name))
  }

  async call(name: string, argumentsValue: Json, answer: Json | undefined, requestState: string | undefined, signal: AbortSignal): Promise<Json> {
    return callResult(await this.request('tools/call', {
      name,
      arguments: argumentsValue,
      ...(answer === undefined ? {} : { inputResponses: answer }),
      ...(requestState === undefined ? {} : { requestState })
    }, signal))
  }

  async request(method: string, params: Json, signal?: AbortSignal): Promise<Json> {
    const id = randomUUID()
    const controller = new AbortController()
    const onAbort = (): void => controller.abort(signal?.reason)
    if (signal?.aborted === true) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
    const timeout = setTimeout(() => controller.abort(new Error('MCP request timed out.')), this.config.timeoutMs ?? 30000)
    try {
      let response: Response
      try {
        response = await fetch(this.config.endpoint, {
          method: 'POST',
          redirect: 'error',
          signal: controller.signal,
          headers: {
            ...this.headers,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'mcp-protocol-version': protocolVersion
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id,
            method,
            params: {
              ...object(params),
              _meta: {
                'io.modelcontextprotocol/protocolVersion': protocolVersion,
                'io.modelcontextprotocol/clientInfo': { name: 'Lens', version: componentIdentity().softwareVersion },
                'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {}, url: {} } }
              }
            }
          })
        })
      } catch (error) {
        if (signal?.aborted === true) throw signal.reason
        fail('MCP_SERVER_UNAVAILABLE', 502, `MCP server ${this.id} could not be reached.`, { cause: error instanceof Error ? error.message : String(error) })
      }
      const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
      if (!response.ok && !contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
        await response.body?.cancel().catch(() => undefined)
        fail('MCP_SERVER_UNAVAILABLE', 502, `MCP server ${this.id} returned HTTP ${response.status}.`)
      }
      let document: Record<string, unknown> | undefined
      try {
        document = await boundedEnvelope(response, this.config.outputLimitBytes ?? 1048576, id)
      } catch (error) {
        if (error instanceof LensError) throw error
        if (signal?.aborted === true) throw signal.reason
        fail('MCP_SERVER_UNAVAILABLE', 502, `MCP server ${this.id} response failed or timed out.`, { cause: error instanceof Error ? error.message : String(error) })
      }
      if (document === undefined || document.jsonrpc !== '2.0' || document.id !== id) {
        if (!response.ok) fail('MCP_SERVER_UNAVAILABLE', 502, `MCP server ${this.id} returned HTTP ${response.status}.`)
        fail('MCP_PROTOCOL_ERROR', 502, `MCP server ${this.id} returned an invalid JSON-RPC response.`)
      }
      if (document.error !== undefined) fail('MCP_PROTOCOL_ERROR', 502, `MCP server ${this.id} returned a JSON-RPC error.`, { error: jsonValue(document.error) })
      if (!response.ok) fail('MCP_SERVER_UNAVAILABLE', 502, `MCP server ${this.id} returned HTTP ${response.status}.`)
      if (!Object.hasOwn(document, 'result')) fail('MCP_PROTOCOL_ERROR', 502, `MCP server ${this.id} returned no result.`)
      return jsonValue(document.result)
    } finally {
      clearTimeout(timeout)
      signal?.removeEventListener('abort', onAbort)
    }
  }
}

class StdioMcpClient implements McpConnection {
  readonly #client: Client
  readonly #transport: StdioClientTransport
  #closed = false

  constructor(readonly id: string, readonly config: StdioMcpConfig, root: string, onChanged: () => void) {
    const timeout = config.timeoutMs ?? 30000
    const mode = config.protocol === '2026-07-28' ? { pin: '2026-07-28' as const } : config.protocol ?? 'auto'
    this.#client = new Client({ name: 'Lens', version: componentIdentity().softwareVersion }, {
      versionNegotiation: { mode, probe: { timeoutMs: Math.min(timeout, 2000) } },
      inputRequired: { autoFulfill: false }, listMaxPages: 64,
      listChanged: { tools: { autoRefresh: false, onChanged: () => onChanged() } }
    })
    this.#client.onclose = () => { this.#closed = true }
    this.#transport = new StdioClientTransport({ command: config.command, args: [...(config.args ?? [])], cwd: root,
      env: resolveEnvironment(id, config.env ?? {}), stderr: 'ignore', maxBufferSize: config.outputLimitBytes ?? 1048576 })
  }

  get closed(): boolean { return this.#closed }

  async connect(signal?: AbortSignal): Promise<void> {
    const timeout = this.config.timeoutMs ?? 30000
    const deadline = AbortSignal.timeout(timeout)
    try { await this.#client.connect(this.#transport, { timeout, signal: signal === undefined ? deadline : AbortSignal.any([signal, deadline]) }) }
    catch (error) {
      fail('MCP_SERVER_UNAVAILABLE', 502, `MCP server ${this.id} could not start or initialize.`, { cause: error instanceof Error ? error.message.slice(0, 256) : String(error).slice(0, 256) })
    }
  }

  async discover(signal?: AbortSignal): Promise<readonly McpTool[]> {
    const timeout = this.config.timeoutMs ?? 30000
    const deadline = AbortSignal.timeout(timeout)
    try {
      const result = await this.#client.listTools(undefined, { timeout, signal: signal === undefined ? deadline : AbortSignal.any([signal, deadline]) })
      if (result.tools.length > MAX_MCP_TOOLS || Buffer.byteLength(JSON.stringify(result.tools)) > MAX_MCP_CATALOG_BYTES) {
        fail('MCP_PROTOCOL_ERROR', 502, `MCP server ${this.id} exceeded the tool catalog limit.`)
      }
      return result.tools.map(tool).sort((left, right) => left.name.localeCompare(right.name))
    } catch (error) {
      if (error instanceof LensError) throw error
      if (signal?.aborted === true) throw signal.reason
      if (deadline.aborted) fail('MCP_SERVER_UNAVAILABLE', 502, `MCP server ${this.id} discovery timed out.`)
      fail('MCP_PROTOCOL_ERROR', 502, `MCP server ${this.id} discovery failed.`, { cause: error instanceof Error ? error.message.slice(0, 256) : String(error).slice(0, 256) })
    }
  }

  async call(name: string, argumentsValue: Json, answer: Json | undefined, requestState: string | undefined, signal: AbortSignal): Promise<Json> {
    try {
      const result: unknown = await this.#client.callTool({ name, arguments: object(argumentsValue),
        ...(answer === undefined ? {} : { inputResponses: answer }), ...(requestState === undefined ? {} : { requestState }) },
      { signal, timeout: this.config.timeoutMs ?? 30000, allowInputRequired: true })
      return callResult(result)
    } catch (error) {
      if (error instanceof McpElicitationError || error instanceof LensError) throw error
      if (signal.aborted) throw signal.reason
      fail('MCP_SERVER_UNAVAILABLE', 502, `MCP server ${this.id} request failed.`)
    }
  }

  async close(): Promise<void> { await this.#client.close() }
}

export class McpPool {
  readonly #clients = new Map<string, StdioMcpClient>()
  readonly #configs = new Map<string, McpConfig>()
  readonly #connecting = new Map<string, Promise<readonly RegisteredCapability[]>>()
  readonly #refreshes = new Map<string, Promise<number>>()
  readonly #dirty = new Set<string>()
  readonly #lifetime = new AbortController()
  #update: ((serverId: string, capabilities: readonly RegisteredCapability[]) => void) | undefined
  #failure: ((serverId: string, error: unknown) => void) | undefined
  #closed = false
  constructor(readonly root: string) {}

  capabilities(serverId: string, config: McpConfig): Promise<readonly RegisteredCapability[]> {
    const previous = this.#connecting.get(serverId) ?? Promise.resolve(undefined)
    const operation = previous.then(() => this.#connectServer(serverId, config), () => this.#connectServer(serverId, config))
    this.#connecting.set(serverId, operation)
    return operation.finally(() => {
      if (this.#connecting.get(serverId) === operation) this.#connecting.delete(serverId)
    })
  }

  async #connectServer(serverId: string, config: McpConfig): Promise<readonly RegisteredCapability[]> {
    if (config.transport !== 'stdio') {
      const result = await mcpCapabilities(serverId, config, new McpClient(serverId, config), this.#lifetime.signal)
      this.#configs.set(serverId, config)
      const previous = this.#clients.get(serverId)
      this.#clients.delete(serverId)
      await previous?.close()
      return result
    }
    const client = new StdioMcpClient(serverId, config, this.root, () => this.#changed(serverId))
    try {
      await client.connect(this.#lifetime.signal)
      const result = await mcpCapabilities(serverId, config, client, this.#lifetime.signal)
      this.#lifetime.signal.throwIfAborted()
      this.#configs.set(serverId, config)
      const previous = this.#clients.get(serverId)
      this.#clients.set(serverId, client)
      await previous?.close()
      return result
    } catch (error) {
      await client.close()
      throw error
    }
  }

  onUpdate(update: (serverId: string, capabilities: readonly RegisteredCapability[]) => void,
    failure: (serverId: string, error: unknown) => void): void {
    this.#update = update
    this.#failure = failure
    for (const serverId of this.#dirty) this.#changed(serverId)
  }

  refresh(serverId: string): Promise<number> {
    if (this.#closed) return Promise.reject(new Error('MCP pool is closed.'))
    const existing = this.#refreshes.get(serverId)
    if (existing !== undefined) return existing
    const config = this.#configs.get(serverId)
    if (config === undefined) fail('MCP_SERVER_UNAVAILABLE', 404, 'The MCP server is not configured in the running Core.')
    const operation = (async () => {
      try {
        let capabilities: readonly RegisteredCapability[]
        const client = this.#clients.get(serverId)
        if (config.transport === 'stdio' && client !== undefined && !client.closed) {
          capabilities = await mcpCapabilities(serverId, config, client, this.#lifetime.signal)
        } else {
          if (client !== undefined) { this.#clients.delete(serverId); await client.close() }
          capabilities = await this.capabilities(serverId, config)
        }
        this.#lifetime.signal.throwIfAborted()
        this.#update?.(serverId, capabilities)
        return capabilities.length
      } catch (error) {
        if (!this.#closed) this.#failure?.(serverId, error)
        throw error
      }
    })().finally(() => {
      this.#refreshes.delete(serverId)
      if (!this.#closed && this.#dirty.delete(serverId)) queueMicrotask(() => this.#changed(serverId))
    })
    this.#refreshes.set(serverId, operation)
    return operation
  }

  #changed(serverId: string): void {
    if (this.#closed) return
    if (this.#update === undefined || this.#refreshes.has(serverId)) { this.#dirty.add(serverId); return }
    this.#dirty.delete(serverId)
    void this.refresh(serverId).catch(() => undefined)
  }

  async close(): Promise<void> {
    this.#closed = true
    this.#lifetime.abort(new Error('MCP pool closed.'))
    await Promise.allSettled([...this.#refreshes.values(), ...this.#connecting.values()])
    const clients = [...this.#clients.values()]
    this.#clients.clear()
    await Promise.all(clients.map(client => client.close()))
  }
}

export class McpAdapter implements CapabilityAdapter {
  readonly id: string

  constructor(readonly serverId: string, readonly client: McpConnection) {
    this.id = `mcp:${serverId}`
  }

  async execute(invocation: CapabilityInvocation): Promise<CapabilityOutput> {
    const separator = invocation.capabilityId.indexOf('/', 4)
    if (separator < 0) fail('CAPABILITY_NOT_FOUND', 404, 'The MCP Capability ID is invalid.')
    const answer = invocation.continuation?.answer
    const prompt = invocation.continuation?.prompt === undefined ? undefined : object(invocation.continuation.prompt)
    const requestState = prompt?.request_state === undefined ? undefined : string(prompt.request_state)
    return output(await this.client.call(invocation.capabilityId.slice(separator + 1), invocation.arguments, answer, requestState, invocation.signal))
  }
}

async function mcpCapabilities(serverId: string, config: McpConfig, client: McpConnection, signal?: AbortSignal): Promise<readonly RegisteredCapability[]> {
  const adapter = new McpAdapter(serverId, client)
  const definitions = new Map<string, CapabilityDefinition>()
  for (const entry of await client.discover(signal)) {
    const id = `mcp:${serverId}/${entry.name}`
    if (definitions.has(id)) continue
    definitions.set(id, {
      id,
      title: entry.title ?? entry.name,
      description: entry.description ?? `MCP tool ${entry.name} from ${serverId}.`,
      inputSchema: entry.inputSchema,
      ...(entry.outputSchema === undefined ? {} : { outputSchema: entry.outputSchema }),
      effect: 'full',
      adapterId: adapter.id,
      loadMode: 'deferred',
      outputLimitBytes: config.outputLimitBytes ?? 1048576,
      defaultAssignment: 'configured'
    })
  }
  return [...definitions.values()].map((definition) => ({
    definition,
    adapter,
    manifest: capabilityManifest(definition),
    claims: () => [{ resource: `mcp:${serverId}`, mode: 'write' }]
  }))
}

function callResult(value: unknown): Json {
  const result = object(value)
  if (result.resultType === 'input_required') {
    const inputRequests = result.inputRequests === undefined ? {} : object(result.inputRequests)
    const state = result.requestState === undefined ? undefined : string(result.requestState)
    throw new McpElicitationError({ kind: 'mcp_input_required', input_requests: jsonValue(inputRequests),
      ...(state === undefined ? {} : { request_state: state }) })
  }
  return jsonValue(result)
}

function tool(value: unknown): McpTool {
  const source = object(value)
  const name = string(source.name)
  if (name.length > 128 || /[\0\r\n/\\]/u.test(name)) {
    fail('MCP_PROTOCOL_ERROR', 502, 'MCP tool name is invalid.')
  }
  return {
    name,
    ...(typeof source.title === 'string' ? { title: source.title.slice(0, 256) } : {}),
    ...(typeof source.description === 'string' ? { description: source.description.slice(0, 4096) } : {}),
    inputSchema: schema(source.inputSchema),
    ...(source.outputSchema === undefined ? {} : { outputSchema: schema(source.outputSchema) })
  }
}

function output(value: Json): CapabilityOutput {
  const result = object(value)
  if (!Array.isArray(result.content)) fail('MCP_PROTOCOL_ERROR', 502, 'MCP tools/call returned invalid content.')
  const text: string[] = []
  const links: Json[] = []
  const artifacts: ArtifactOutput[] = []
  for (const [index, candidate] of result.content.entries()) {
    const block = object(candidate)
    if (block.type === 'text') {
      if (typeof block.text !== 'string') fail('MCP_PROTOCOL_ERROR', 502, 'MCP text block must be a string.')
      text.push(block.text)
    } else if (block.type === 'image' || block.type === 'audio') artifacts.push(binaryArtifact(block, `mcp-${block.type}-${index}`))
    else if (block.type === 'resource_link') links.push(jsonValue(block))
    else if (block.type === 'resource') {
      const resource = object(block.resource)
      if (typeof resource.text === 'string') text.push(resource.text)
      else if (typeof resource.blob === 'string') artifacts.push(binaryArtifact(resource, `mcp-resource-${index}`))
      else links.push(jsonValue(resource))
    } else fail('MCP_PROTOCOL_ERROR', 502, 'MCP tools/call returned an unsupported content block.')
  }
  const content = {
    text: text.join('\n'),
    ...(result.structuredContent === undefined ? {} : { structured_content: jsonValue(result.structuredContent) }),
    ...(links.length === 0 ? {} : { resource_links: links })
  }
  return {
    content,
    ...(artifacts.length === 0 ? {} : { artifacts }),
    ...(result.isError === true ? { outcome: 'failed', errorCode: 'MCP_TOOL_EXECUTION_FAILED' } : {})
  }
}

function binaryArtifact(value: Readonly<Record<string, unknown>>, name: string): ArtifactOutput {
  return {
    name,
    mediaType: typeof value.mimeType === 'string' ? value.mimeType : 'application/octet-stream',
    bytes: Buffer.from(string(value.data ?? value.blob), 'base64')
  }
}

function resolveHeaders(serverId: string, headers: NonNullable<HttpMcpConfig['headers']>): Readonly<Record<string, string>> {
  const result: Record<string, string> = {}
  for (const [name, reference] of Object.entries(headers)) {
    if (typeof reference === 'string') result[name] = reference
    else {
      const value = process.env[reference.env]
      if (value !== undefined && value.length > 0) result[name] = value
      else if (reference.optional !== true) fail('MCP_SERVER_UNAVAILABLE', 503, `MCP server ${serverId} requires environment variable ${reference.env}.`)
    }
  }
  return result
}

function resolveEnvironment(serverId: string, environment: NonNullable<StdioMcpConfig['env']>): Record<string, string> {
  return { ...resolveHeaders(serverId, environment) }
}

async function boundedEnvelope(response: Response, limit: number, id: string): Promise<Record<string, unknown> | undefined> {
  const reader: ReadableStreamDefaultReader<Uint8Array> | undefined = response.body?.getReader()
  if (reader === undefined) return undefined
  const decoder = new TextDecoder()
  const sse = response.headers.get('content-type')?.toLowerCase().includes('text/event-stream') === true
  let received = 0
  let source = ''
  let trailingCr = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      received += value?.byteLength ?? 0
      if (received > limit) fail('MCP_PROTOCOL_ERROR', 502, 'MCP response exceeded its configured limit.')
      let text = trailingCr + decoder.decode(value, { stream: !done })
      trailingCr = !done && text.endsWith('\r') ? '\r' : ''
      if (trailingCr) text = text.slice(0, -1)
      source += sse ? text.replaceAll('\r\n', '\n').replaceAll('\r', '\n') : text
      if (sse) {
        let end: number
        while ((end = source.indexOf('\n\n')) >= 0) {
          const block = source.slice(0, end)
          source = source.slice(end + 2)
          const data = sseBlockData(block)
          if (data !== undefined) {
            const document = parseEnvelope(data)
            if (document.id === id) return document
          }
        }
      }
      if (done) {
        if (!sse) return parseEnvelope(source)
        const trailing = sseBlockData(source)
        if (trailing !== undefined) {
          const document = parseEnvelope(trailing)
          if (document.id === id) return document
        }
        return undefined
      }
    }
  } finally {
    try { await reader.cancel() } catch { /* A failed/aborted stream is already closed. */ }
    reader.releaseLock()
  }
}

function sseBlockData(block: string): string | undefined {
  const data = block.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart())
  return data.length === 0 ? undefined : data.join('\n')
}

function parseEnvelope(source: string): Readonly<Record<string, unknown>> {
  try {
    return object(JSON.parse(source))
  } catch {
    fail('MCP_PROTOCOL_ERROR', 502, 'MCP returned invalid JSON.')
  }
}

function object(value: unknown): Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail('MCP_PROTOCOL_ERROR', 502, 'MCP returned an invalid object.')
  return value as Readonly<Record<string, unknown>>
}

function schema(value: unknown): Readonly<Record<string, Json>> {
  const normalized = object(jsonValue(value)) as Readonly<Record<string, Json>>
  if (Buffer.byteLength(JSON.stringify(normalized)) > MAX_MCP_SCHEMA_BYTES) {
    fail('MCP_PROTOCOL_ERROR', 502, 'MCP tool schema exceeds 256 KiB.')
  }
  return normalized
}

function string(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) fail('MCP_PROTOCOL_ERROR', 502, 'MCP returned an invalid string.')
  return value
}

function jsonValue(value: unknown): Json {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') return value
  if (Array.isArray(value)) return value.map(jsonValue)
  if (typeof value === 'object') {
    const out: Record<string, Json> = {}
    for (const [key, entry] of Object.entries(value)) {
      Object.defineProperty(out, key, { value: jsonValue(entry), enumerable: true, configurable: true, writable: true })
    }
    return out
  }
  fail('MCP_PROTOCOL_ERROR', 502, 'MCP returned a non-JSON value.')
}
