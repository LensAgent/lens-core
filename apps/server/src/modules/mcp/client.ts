import {
  lensError,
  MCP_PROTOCOL_VERSION,
  type McpCallToolInput,
  type McpClientInfo,
  type McpClientPort,
  type McpHeaderBinding,
  type McpInputRequiredResult,
  type McpListToolsInput,
  type McpListToolsResult,
  type McpToolCallResult,
  type McpToolDescriptor
} from '../../../../../packages/contracts/src/index.js'
import { digestJson } from '../../shared/codec.js'
import { isRecord } from '../../shared/json-schema.js'

interface JsonRpcResponse {
  readonly jsonrpc?: unknown
  readonly id?: unknown
  readonly result?: unknown
  readonly error?: unknown
}

interface CachedToolList {
  readonly expiresAt: number
  readonly result: McpListToolsResult
}

const CLIENT_CAPABILITIES = Object.freeze({
  elicitation: Object.freeze({
    form: Object.freeze({}),
    url: Object.freeze({})
  })
})

const MCP_MAX_RESPONSE_BYTES = 8 * 1024 * 1024
const MCP_MAX_RESPONSE_MESSAGES = 1024
const MCP_MAX_TOOLS = 4096
const MCP_MAX_TOOLS_LIST_PAGES = 256

export class McpHttpClient implements McpClientPort {
  readonly #clientInfo: McpClientInfo
  readonly #cache = new Map<string, CachedToolList>()
  #requestId = 0

  constructor(clientInfo: McpClientInfo = { name: 'Lens', version: '0.1.0' }) {
    this.#clientInfo = Object.freeze({ ...clientInfo })
  }

  async listTools(input: McpListToolsInput, signal: AbortSignal): Promise<McpListToolsResult> {
    const cacheKey = digestJson({
      serverId: input.target.serverId,
      endpoint: input.target.endpoint,
      headers: input.target.headers
    })
    const cached = this.#cache.get(cacheKey)
    if (cached !== undefined && cached.expiresAt > Date.now()) return cached.result

    const tools: McpToolDescriptor[] = []
    let cursor: string | undefined
    let ttlMs: number | null = null
    let cacheScope: 'public' | 'private' | undefined
    for (let page = 0; page < MCP_MAX_TOOLS_LIST_PAGES; page += 1) {
      const params: Record<string, unknown> = {}
      if (cursor !== undefined) params.cursor = cursor
      const result = await this.#request(
        input.target,
        'tools/list',
        params,
        undefined,
        undefined,
        signal
      )
      const parsed = parseListToolsResult(result)
      tools.push(...parsed.tools)
      if (tools.length > MCP_MAX_TOOLS) {
        throw lensError('MCP_PROTOCOL_ERROR', 'The MCP server returned too many tools.', 502)
      }
      const pageTtlMs = parsed.ttlMs ?? 0
      ttlMs = ttlMs === null ? pageTtlMs : Math.min(ttlMs, pageTtlMs)
      if (parsed.cacheScope !== undefined && cacheScope !== undefined && parsed.cacheScope !== cacheScope) {
        throw lensError('MCP_PROTOCOL_ERROR', 'The MCP server changed cache scope between tools/list pages.', 502)
      }
      cacheScope = parsed.cacheScope ?? cacheScope
      if (parsed.nextCursor === undefined) break
      if (parsed.nextCursor === cursor) {
        throw lensError('MCP_PROTOCOL_ERROR', 'The MCP server returned a repeated tools/list cursor.', 502)
      }
      cursor = parsed.nextCursor
      if (page === MCP_MAX_TOOLS_LIST_PAGES - 1) {
        throw lensError('MCP_PROTOCOL_ERROR', 'The MCP server returned too many tools/list pages.', 502)
      }
    }
    const result: McpListToolsResult = {
      resultType: 'complete',
      tools: tools.sort((left, right) => compareCodePoint(left.name, right.name)),
      ...(ttlMs === null ? {} : { ttlMs }),
      ...(cacheScope === undefined ? {} : { cacheScope })
    }
    if (ttlMs !== null && ttlMs > 0) {
      this.#cache.set(cacheKey, { expiresAt: Date.now() + ttlMs, result })
    }
    return result
  }

  async callTool(input: McpCallToolInput, signal: AbortSignal): Promise<McpToolCallResult | McpInputRequiredResult> {
    const params: Record<string, unknown> = {
      name: input.name,
      arguments: input.arguments
    }
    if (input.inputResponses !== undefined) params.inputResponses = input.inputResponses
    if (input.requestState !== undefined) params.requestState = input.requestState
    const result = await this.#request(
      input.target,
      'tools/call',
      params,
      input.name,
      input.headerBindings,
      signal
    )
    return parseToolCallResult(result)
  }

  async #request(
    target: McpListToolsInput['target'],
    method: string,
    paramsWithoutMeta: Readonly<Record<string, unknown>>,
    name: string | undefined,
    headerBindings: readonly McpHeaderBinding[] | undefined,
    signal: AbortSignal
  ): Promise<unknown> {
    const requestId = ++this.#requestId
    const params = {
      ...paramsWithoutMeta,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': MCP_PROTOCOL_VERSION,
        'io.modelcontextprotocol/clientInfo': this.#clientInfo,
        'io.modelcontextprotocol/clientCapabilities': CLIENT_CAPABILITIES
      }
    }
    const headers = new Headers(target.headers)
    headers.set('Content-Type', 'application/json')
    headers.set('Accept', 'application/json, text/event-stream')
    headers.set('MCP-Protocol-Version', MCP_PROTOCOL_VERSION)
    headers.set('Mcp-Method', method)
    if (name !== undefined) headers.set('Mcp-Name', encodeHeaderValue(name))
    if (headerBindings !== undefined) {
      const argumentsValue = isRecord(paramsWithoutMeta.arguments) ? paramsWithoutMeta.arguments : {}
      for (const binding of headerBindings) {
        const value = valueAtPath(argumentsValue, binding.path)
        if (value === undefined || value === null) continue
        headers.set(`Mcp-Param-${binding.name}`, encodeHeaderValue(headerParameterValue(value)))
      }
    }
    const body = JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params })
    let response: Response
    try {
      response = await fetch(target.endpoint, {
        method: 'POST',
        headers,
        body,
        signal
      })
    } catch (cause) {
      if (signal.aborted) throw new DOMException('The MCP request was cancelled.', 'AbortError')
      throw lensError('MCP_SERVER_UNAVAILABLE', 'The MCP server could not be reached.', 502, {
        retryable: true,
        cause
      })
    }
    const contentType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() ?? ''
    const responseBody = await readResponseBody(response, signal)
    let messages: readonly JsonRpcResponse[]
    try {
      messages = contentType === 'text/event-stream'
        ? parseSseMessages(responseBody.toString('utf8'))
        : [parseJsonRpcMessage(responseBody.toString('utf8'))]
    } catch (cause) {
      throw lensError('MCP_PROTOCOL_ERROR', 'The MCP server returned an invalid response.', 502, { cause })
    }
    const message = messages.find((candidate) => candidate.id === requestId)
    if (message === undefined) {
      throw lensError('MCP_PROTOCOL_ERROR', 'The MCP server did not return the matching response.', 502)
    }
    if (message.jsonrpc !== '2.0') {
      throw lensError('MCP_PROTOCOL_ERROR', 'The MCP server returned an invalid JSON-RPC version.', 502)
    }
    if (isRecord(message.error)) {
      const remoteCode = typeof message.error.code === 'number' ? message.error.code : null
      throw lensError('MCP_PROTOCOL_ERROR', 'The MCP server returned a JSON-RPC error.', 502, {
        details: { http_status: response.status, remote_code: remoteCode }
      })
    }
    if (!response.ok) {
      throw lensError('MCP_SERVER_UNAVAILABLE', 'The MCP server rejected the request.', 502, {
        retryable: response.status >= 500,
        details: { http_status: response.status }
      })
    }
    if (!Object.prototype.hasOwnProperty.call(message, 'result')) {
      throw lensError('MCP_PROTOCOL_ERROR', 'The MCP server response has no result.', 502)
    }
    return message.result
  }
}

function parseListToolsResult(value: unknown): McpListToolsResult {
  if (!isRecord(value) || !Array.isArray(value.tools)) {
    throw lensError('MCP_PROTOCOL_ERROR', 'The MCP tools/list result is invalid.', 502)
  }
  if (value.tools.length > MCP_MAX_TOOLS) {
    throw lensError('MCP_PROTOCOL_ERROR', 'The MCP server returned too many tools.', 502)
  }
  if (value.resultType !== undefined && value.resultType !== 'complete') {
    throw lensError('MCP_PROTOCOL_ERROR', 'The MCP tools/list result type is invalid.', 502)
  }
  const tools = value.tools.map((candidate) => parseToolDescriptor(candidate))
  const nextCursor = optionalStringField(value, 'nextCursor', 'The MCP tools/list cursor is invalid.')
  const ttlMs = optionalTtl(value)
  const cacheScope = optionalCacheScope(value)
  return {
    resultType: 'complete',
    tools,
    ...(nextCursor === undefined ? {} : { nextCursor }),
    ...(ttlMs === undefined ? {} : { ttlMs }),
    ...(cacheScope === undefined ? {} : { cacheScope })
  }
}

function parseToolDescriptor(value: unknown): McpToolDescriptor {
  if (!isRecord(value) || typeof value.name !== 'string' || !isRecord(value.inputSchema)
    || value.inputSchema.type !== 'object') {
    throw lensError('MCP_PROTOCOL_ERROR', 'The MCP server returned an invalid tool definition.', 502)
  }
  if (value.name.length === 0 || value.name.length > 128) {
    throw lensError('MCP_PROTOCOL_ERROR', 'The MCP server returned an invalid tool name.', 502)
  }
  if (hasOwn(value, 'title') && typeof value.title !== 'string') {
    throw lensError('MCP_PROTOCOL_ERROR', 'The MCP server returned an invalid tool title.', 502)
  }
  if (hasOwn(value, 'description') && typeof value.description !== 'string') {
    throw lensError('MCP_PROTOCOL_ERROR', 'The MCP server returned an invalid tool description.', 502)
  }
  if (hasOwn(value, 'outputSchema') && !isRecord(value.outputSchema)) {
    throw lensError('MCP_PROTOCOL_ERROR', 'The MCP server returned an invalid tool output schema.', 502)
  }
  if (hasOwn(value, 'annotations') && !isRecord(value.annotations)) {
    throw lensError('MCP_PROTOCOL_ERROR', 'The MCP server returned invalid tool annotations.', 502)
  }
  return {
    name: value.name,
    ...(typeof value.title === 'string' ? { title: value.title } : {}),
    ...(typeof value.description === 'string' ? { description: value.description } : {}),
    inputSchema: value.inputSchema,
    ...(isRecord(value.outputSchema) ? { outputSchema: value.outputSchema } : {}),
    ...(isRecord(value.annotations) ? { annotations: value.annotations } : {})
  }
}

function parseToolCallResult(value: unknown): McpToolCallResult | McpInputRequiredResult {
  if (!isRecord(value)) {
    throw lensError('MCP_PROTOCOL_ERROR', 'The MCP server returned an invalid tools/call result.', 502)
  }
  const resultType = typeof value.resultType === 'string' ? value.resultType : 'complete'
  if (resultType === 'input_required') {
    const inputRequests = hasOwn(value, 'inputRequests')
      ? isRecord(value.inputRequests)
        ? value.inputRequests
        : null
      : undefined
    const requestState = optionalStringField(value, 'requestState', 'The MCP request state is invalid.')
    if (inputRequests === null) {
      throw lensError('MCP_PROTOCOL_ERROR', 'The MCP input requests are invalid.', 502)
    }
    if (inputRequests === undefined && requestState === undefined) {
      throw lensError('MCP_PROTOCOL_ERROR', 'The MCP input_required result has no continuation data.', 502)
    }
    return {
      resultType: 'input_required',
      ...(inputRequests === undefined ? {} : { inputRequests }),
      ...(requestState === undefined ? {} : { requestState })
    }
  }
  if (resultType !== 'complete' || !Array.isArray(value.content)
    || !value.content.every((item) => isRecord(item))) {
    throw lensError('MCP_PROTOCOL_ERROR', 'The MCP server returned an unsupported tools/call result.', 502)
  }
  if (value.content.length > MCP_MAX_RESPONSE_MESSAGES) {
    throw lensError('MCP_PROTOCOL_ERROR', 'The MCP tool result contains too many content blocks.', 502)
  }
  if (hasOwn(value, 'isError') && typeof value.isError !== 'boolean') {
    throw lensError('MCP_PROTOCOL_ERROR', 'The MCP tool result error flag is invalid.', 502)
  }
  return {
    resultType,
    content: value.content,
    ...(Object.prototype.hasOwnProperty.call(value, 'structuredContent')
      ? { structuredContent: value.structuredContent } : {}),
    ...(typeof value.isError === 'boolean' ? { isError: value.isError } : {})
  }
}

function parseJsonRpcMessage(value: string): JsonRpcResponse {
  const parsed: unknown = JSON.parse(value)
  if (!isRecord(parsed)) throw new TypeError('A JSON-RPC message must be an object.')
  return parsed
}

function parseSseMessages(value: string): readonly JsonRpcResponse[] {
  const normalized = value.replaceAll('\r\n', '\n').replaceAll('\r', '\n')
  const messages: JsonRpcResponse[] = []
  for (const event of normalized.split('\n\n')) {
    const data: string[] = []
    for (const line of event.split('\n')) {
      if (line.startsWith(':')) continue
      if (!line.startsWith('data:')) continue
      data.push(line.slice(5).startsWith(' ') ? line.slice(6) : line.slice(5))
    }
    if (data.length === 0) continue
    if (messages.length >= MCP_MAX_RESPONSE_MESSAGES) {
      throw lensError('MCP_PROTOCOL_ERROR', 'The MCP response contains too many messages.', 502)
    }
    messages.push(parseJsonRpcMessage(data.join('\n')))
  }
  return messages
}

async function readResponseBody(response: Response, signal: AbortSignal): Promise<Buffer> {
  if (response.body === null) {
    const value = Buffer.from(await response.arrayBuffer())
    if (value.byteLength > MCP_MAX_RESPONSE_BYTES) {
      throw lensError('MCP_PROTOCOL_ERROR', 'The MCP response exceeded the byte limit.', 502)
    }
    return value
  }
  const reader: ReadableStreamDefaultReader<Uint8Array> = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      if (signal.aborted) throw new DOMException('The MCP request was cancelled.', 'AbortError')
      const next = await reader.read()
      if (next.done) break
      const chunk = next.value
      total += chunk.byteLength
      if (total > MCP_MAX_RESPONSE_BYTES) {
        await reader.cancel()
        throw lensError('MCP_PROTOCOL_ERROR', 'The MCP response exceeded the byte limit.', 502)
      }
      chunks.push(chunk)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), total)
}

function encodeHeaderValue(value: string): string {
  const safe = !isBase64Sentinel(value)
    && !value.startsWith(' ')
    && !value.endsWith(' ')
    && !value.startsWith('\t')
    && !value.endsWith('\t')
    && isPlainHeaderValue(value)
  if (safe) return value
  return `=?base64?${Buffer.from(value, 'utf8').toString('base64')}?=`
}

function isBase64Sentinel(value: string): boolean {
  return value.startsWith('=?base64?') && value.endsWith('?=')
}

function isPlainHeaderValue(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (!((code >= 0x21 && code <= 0x7e) || code === 0x20 || code === 0x09)) return false
  }
  return true
}

function valueAtPath(value: Readonly<Record<string, unknown>>, path: readonly string[]): unknown {
  let current: unknown = value
  for (const key of path) {
    if (!isRecord(current)) return undefined
    current = current[key]
  }
  return current
}

function headerParameterValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value)
  throw lensError('MCP_PROTOCOL_ERROR', 'An MCP header parameter value is invalid.', 502)
}

function optionalStringField(
  value: Readonly<Record<string, unknown>>,
  key: string,
  message: string
): string | undefined {
  if (!hasOwn(value, key)) return undefined
  if (typeof value[key] !== 'string') throw lensError('MCP_PROTOCOL_ERROR', message, 502)
  return value[key]
}

function optionalTtl(value: Readonly<Record<string, unknown>>): number | undefined {
  if (!hasOwn(value, 'ttlMs')) return undefined
  if (!Number.isSafeInteger(value.ttlMs)) {
    throw lensError('MCP_PROTOCOL_ERROR', 'The MCP cache TTL is invalid.', 502)
  }
  return Math.max(0, value.ttlMs as number)
}

function optionalCacheScope(value: Readonly<Record<string, unknown>>): 'public' | 'private' | undefined {
  if (!hasOwn(value, 'cacheScope')) return undefined
  if (value.cacheScope !== 'public' && value.cacheScope !== 'private') {
    throw lensError('MCP_PROTOCOL_ERROR', 'The MCP cache scope is invalid.', 502)
  }
  return value.cacheScope
}

function hasOwn(value: Readonly<Record<string, unknown>>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function compareCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
