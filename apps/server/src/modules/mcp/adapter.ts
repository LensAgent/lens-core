import type { TSchema } from '@sinclair/typebox'
import {
  isLensError,
  lensError,
  PORT_CONTRACT_VERSIONS,
  type ArtifactCandidate,
  type AdapterOutput,
  type CapabilityAdapter,
  type CapabilityDefinition,
  type McpCallToolInput,
  type McpClientPort,
  type McpHeaderBinding,
  type McpInputRequiredResult,
  type McpServerTarget,
  type McpToolCallResult,
  type McpToolDescriptor
} from '../../../../../packages/contracts/src/index.js'
import { digestJson, canonicalJson } from '../../shared/codec.js'
import { assertJsonSchemaValue, compileJsonSchema, isRecord } from '../../shared/json-schema.js'
import { createCapabilityAdapterManifest } from '../adapters/manifests.js'
import type { CapabilityRegistry } from '../capability/registry.js'
import { HarnessConfigSchema, type HarnessConfig, type McpServerConfig } from '../config/schema.js'
import { tryWriteLog, type StructuredLogRecorder } from '../observability/structured-log.js'
import { McpHttpClient } from './client.js'

const MCP_INPUT_STATE_VERSION = 'mcp-input-state-v1'
const MCP_INPUT_PROMPT_VERSION = 'mcp-input-required-v1'
const DEFAULT_TIMEOUT_MS = 30000
const DEFAULT_OUTPUT_LIMIT_BYTES = 1048576
const MAX_INPUT_REQUIRED_BYTES = 262144

interface PreparedMcpTool {
  readonly descriptor: McpToolDescriptor
  readonly headerBindings: readonly McpHeaderBinding[]
}

interface McpContinuation extends Readonly<Record<string, unknown>> {
  readonly version: typeof MCP_INPUT_STATE_VERSION
  readonly requestState?: string
  readonly inputResponses?: Readonly<Record<string, unknown>>
}

export async function registerMcpCapabilities(
  registry: CapabilityRegistry,
  config: Readonly<HarnessConfig>,
  logs?: StructuredLogRecorder
): Promise<void> {
  const client = new McpHttpClient()
  const registeredCapabilityIds = new Set<string>()
  for (const serverId of Object.keys(config.mcpServers ?? {}).sort(compareCodePoint)) {
    const server = config.mcpServers?.[serverId]
    if (server === undefined) continue
    let target: McpServerTarget
    let catalog: { readonly tools: readonly McpToolDescriptor[] }
    try {
      target = {
        serverId,
        endpoint: server.endpoint,
        headers: resolveHeaders(server, serverId)
      }
      catalog = await discoverTools(client, target, server.timeoutMs ?? DEFAULT_TIMEOUT_MS, serverId)
    } catch (error) {
      tryWriteLog(logs, {
        level: 'warn',
        class: 'diagnostic',
        event: 'mcp.server.discovery_failed',
        component: 'mcp',
        errorCode: isLensError(error) ? error.code : 'MCP_SERVER_UNAVAILABLE',
        adapterId: `mcp.http.${serverId}`
      })
      continue
    }
    for (const descriptor of catalog.tools) {
      const prepared = prepareTool(descriptor, serverId, logs)
      if (prepared === null) continue
      const definition = definitionForTool(
        serverId,
        prepared.descriptor,
        server.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        server.outputLimitBytes ?? DEFAULT_OUTPUT_LIMIT_BYTES
      )
      if (registeredCapabilityIds.has(definition.id)) {
        tryWriteLog(logs, {
          level: 'warn',
          class: 'diagnostic',
          event: 'mcp.tool.rejected',
          component: 'mcp',
          errorCode: 'CAPABILITY_CONFLICT',
          capabilityId: definition.id,
          adapterId: definition.adapterId
        })
        continue
      }
      const adapter = new McpToolAdapter(client, target, prepared)
      try {
        registry.register(
          definition,
          adapter,
          createCapabilityAdapterManifest(
            definition,
            HarnessConfigSchema.properties.mcpServers,
            { mcp_client: PORT_CONTRACT_VERSIONS.mcp_client }
          )
        )
        registeredCapabilityIds.add(definition.id)
      } catch (error) {
        if (!isLensError(error) || error.code !== 'CAPABILITY_CONFLICT') throw error
        tryWriteLog(logs, {
          level: 'warn',
          class: 'diagnostic',
          event: 'mcp.tool.rejected',
          component: 'mcp',
          errorCode: error.code,
          capabilityId: definition.id,
          adapterId: definition.adapterId
        })
      }
    }
  }
}

export function mcpCapabilityId(serverId: string, toolName: string): string {
  const candidate = `mcp.${serverId}.${toolName}`
  if (candidate.length <= 128 && /^[A-Za-z0-9._:-]+$/u.test(candidate)) return candidate
  return `mcp.${serverId.slice(0, 48)}.${digestJson({ serverId, toolName }).slice(-32)}`
}

async function discoverTools(
  client: McpHttpClient,
  target: McpServerTarget,
  timeoutMs: number,
  serverId: string
): Promise<{ readonly tools: readonly McpToolDescriptor[] }> {
  try {
    const timeout = AbortSignal.timeout(timeoutMs)
    return await client.listTools({ target }, timeout)
  } catch (error) {
    if (isLensError(error)) throw error
    throw lensError('MCP_SERVER_UNAVAILABLE', `The MCP server '${serverId}' could not be discovered.`, 502, {
      retryable: true,
      cause: error
    })
  }
}

function resolveHeaders(server: McpServerConfig, serverId: string): Readonly<Record<string, string>> {
  const headers: Record<string, string> = {}
  for (const [name, reference] of Object.entries(server.headers ?? {})) {
    if (typeof reference === 'string') {
      headers[name] = reference
      continue
    }
    const env = reference.env
    const value = process.env[env]
    if (value === undefined) {
      if (reference.optional === true) continue
      throw lensError('MCP_SERVER_UNAVAILABLE', `Required MCP environment variable is missing for '${serverId}'.`, 503)
    }
    headers[name] = value
  }
  return Object.freeze(headers)
}

function prepareTool(
  descriptor: McpToolDescriptor,
  serverId: string,
  logs: StructuredLogRecorder | undefined
): PreparedMcpTool | null {
  try {
    compileJsonSchema(descriptor.inputSchema)
    if (descriptor.outputSchema !== undefined) compileJsonSchema(descriptor.outputSchema)
    const headerBindings = headerBindingsForSchema(descriptor.inputSchema)
    return { descriptor, headerBindings }
  } catch (error) {
    tryWriteLog(logs, {
      level: 'warn',
      class: 'diagnostic',
      event: 'mcp.tool.rejected',
      component: 'mcp',
      errorCode: isLensError(error) ? error.code : 'MCP_PROTOCOL_ERROR',
      ...(serverId.length > 0 ? { adapterId: `mcp.http.${serverId}` } : {})
    })
    return null
  }
}

function definitionForTool(
  serverId: string,
  descriptor: McpToolDescriptor,
  timeoutMs: number,
  outputLimitBytes: number
): CapabilityDefinition {
  const capabilityId = mcpCapabilityId(serverId, descriptor.name)
  const description = descriptor.description ?? descriptor.title ?? `MCP tool ${descriptor.name}`
  return {
    id: capabilityId,
    version: '1.0.0',
    name: descriptor.title ?? `${serverId}/${descriptor.name}`,
    kind: 'mcp',
    shortDescription: description,
    searchHints: ['mcp', serverId, descriptor.name],
    loadMode: 'deferred',
    modelSurfaces: ['callable_schema'],
    inputSchema: descriptor.inputSchema as unknown as TSchema,
    ...(descriptor.outputSchema === undefined
      ? {} : { outputSchema: descriptor.outputSchema as unknown as TSchema }),
    inputSchemaDialect: 'json_schema',
    adapterId: `mcp.http.${capabilityId.slice(4)}`,
    staticEffectScope: 'full',
    concurrencyAnalyzerId: 'mcp.http',
    defaultAssignment: 'configured',
    timeoutMs,
    outputLimitBytes
  }
}

class McpToolAdapter implements CapabilityAdapter {
  constructor(
    private readonly client: McpClientPort,
    private readonly target: McpServerTarget,
    private readonly prepared: PreparedMcpTool
  ) {}

  async execute(input: Parameters<CapabilityAdapter['execute']>[0], signal: AbortSignal): Promise<AdapterOutput> {
    const continuation = parseContinuation(input.continuation)
    const request: McpCallToolInput = {
      target: this.target,
      name: this.prepared.descriptor.name,
      arguments: input.arguments,
      headerBindings: this.prepared.headerBindings,
      ...(continuation?.inputResponses === undefined
        ? {} : { inputResponses: continuation.inputResponses }),
      ...(continuation?.requestState === undefined ? {} : { requestState: continuation.requestState })
    }
    const result = await this.client.callTool(request, signal)
    if (result.resultType === 'input_required') return this.waitForInput(result, continuation)
    if (this.prepared.descriptor.outputSchema !== undefined
      && Object.prototype.hasOwnProperty.call(result, 'structuredContent')) {
      try {
        assertJsonSchemaValue(this.prepared.descriptor.outputSchema, result.structuredContent)
      } catch (error) {
        throw lensError('MCP_PROTOCOL_ERROR', 'The MCP server returned structured content that violates its output schema.', 502, {
          cause: error
        })
      }
    }
    return outputFromToolResult(result)
  }

  private waitForInput(result: McpInputRequiredResult, previous?: McpContinuation): AdapterOutput {
    const inputRequests = result.inputRequests ?? {}
    validateInputRequests(inputRequests)
    const state: McpContinuation = {
      version: MCP_INPUT_STATE_VERSION,
      ...(result.requestState === undefined ? {} : { requestState: result.requestState }),
      ...(previous?.inputResponses === undefined ? {} : { inputResponses: previous.inputResponses })
    }
    const serialized = canonicalJson({ inputRequests, state })
    if (Buffer.byteLength(serialized, 'utf8') > MAX_INPUT_REQUIRED_BYTES) {
      throw lensError('MCP_PROTOCOL_ERROR', 'The MCP input request is too large.', 502)
    }
    const messages = Object.values(inputRequests).flatMap((request) => {
      const record = isRecord(request) ? request : null
      const params = record === null ? null : isRecord(record.params) ? record.params : null
      return typeof params?.message === 'string' ? [params.message] : []
    })
    return {
      waitForUser: {
        prompt: {
          version: MCP_INPUT_PROMPT_VERSION,
          kind: 'mcp_input_required',
          question: messages.length === 0
            ? `The MCP tool '${this.prepared.descriptor.name}' requires additional user input.`
            : messages.join('\n\n'),
          input_requests: inputRequests,
          allowFreeform: true,
          multiSelect: false
        },
        continuation: state
      }
    }
  }
}

function outputFromToolResult(result: McpToolCallResult): AdapterOutput {
  const text: string[] = []
  const artifacts: ArtifactCandidate[] = []
  const resourceLinks: Array<Readonly<Record<string, unknown>>> = []
  for (const [index, block] of result.content.entries()) {
    const type = block.type
    if (type === 'text') {
      if (typeof block.text !== 'string') throw lensError('MCP_PROTOCOL_ERROR', 'An MCP text block is invalid.', 502)
      text.push(block.text)
    } else if (type === 'image' || type === 'audio') {
      artifacts.push({
        name: `mcp-${type}-${index}.${extensionForMediaType(typeof block.mimeType === 'string' ? block.mimeType : 'application/octet-stream')}`,
        mediaType: typeof block.mimeType === 'string' ? block.mimeType : 'application/octet-stream',
        bytes: decodeBase64(block.data)
      })
    } else if (type === 'resource') {
      const resource = isRecord(block.resource) ? block.resource : null
      if (resource === null) throw lensError('MCP_PROTOCOL_ERROR', 'An MCP resource block is invalid.', 502)
      if (typeof resource.text === 'string') text.push(resource.text)
      else if (typeof resource.blob === 'string') {
        const mediaType = typeof resource.mimeType === 'string' ? resource.mimeType : 'application/octet-stream'
        artifacts.push({
          name: `mcp-resource-${index}.${extensionForMediaType(mediaType)}`,
          mediaType,
          bytes: decodeBase64(resource.blob)
        })
      } else if (typeof resource.uri === 'string') {
        text.push(`MCP resource: ${resource.uri}`)
      } else {
        throw lensError('MCP_PROTOCOL_ERROR', 'An embedded MCP resource is invalid.', 502)
      }
    } else if (type === 'resource_link') {
      if (typeof block.uri !== 'string' || block.uri.length === 0) {
        throw lensError('MCP_PROTOCOL_ERROR', 'An MCP resource link block is invalid.', 502)
      }
      resourceLinks.push(block)
      text.push(`MCP resource link: ${block.uri}`)
    } else {
      throw lensError('MCP_PROTOCOL_ERROR', 'An MCP content block type is unsupported.', 502)
    }
  }
  const structured = Object.prototype.hasOwnProperty.call(result, 'structuredContent')
    ? result.structuredContent
    : resourceLinks.length === 0 ? undefined : { resource_links: resourceLinks }
  return {
    outcome: result.isError === true ? 'failed' : 'success',
    ...(result.isError === true ? { errorCode: 'MCP_TOOL_EXECUTION_FAILED' as const } : {}),
    ...(text.length === 0 ? {} : { text: text.join('\n') }),
    ...(structured === undefined ? {} : { structured }),
    ...(artifacts.length === 0 ? {} : { artifacts })
  }
}

function validateInputRequests(inputRequests: Readonly<Record<string, unknown>>): void {
  for (const request of Object.values(inputRequests)) {
    if (!isRecord(request) || request.method !== 'elicitation/create' || !isRecord(request.params)) {
      throw lensError('MCP_PROTOCOL_ERROR', 'The MCP server requested an unsupported client interaction.', 502)
    }
    const params = request.params
    const mode = params.mode === undefined ? 'form' : params.mode
    if (mode !== 'form' && mode !== 'url') {
      throw lensError('MCP_PROTOCOL_ERROR', 'The MCP elicitation mode is unsupported.', 502)
    }
    if (typeof params.message !== 'string' || params.message.length === 0) {
      throw lensError('MCP_PROTOCOL_ERROR', 'The MCP elicitation message is invalid.', 502)
    }
    if (mode === 'url') {
      if (typeof params.url !== 'string' || params.url.length === 0) {
        throw lensError('MCP_PROTOCOL_ERROR', 'The MCP elicitation URL is invalid.', 502)
      }
      try {
        const url = new URL(params.url)
        if (url.protocol !== 'https:' && url.protocol !== 'http:') {
          throw new TypeError('Unsupported MCP elicitation URL protocol.')
        }
      } catch {
        throw lensError('MCP_PROTOCOL_ERROR', 'The MCP elicitation URL is invalid.', 502)
      }
      continue
    }
    if (!isRecord(params.requestedSchema)) {
      throw lensError('MCP_PROTOCOL_ERROR', 'The MCP form schema is invalid.', 502)
    }
    try {
      validateElicitationSchema(params.requestedSchema)
    } catch (error) {
      throw lensError('MCP_PROTOCOL_ERROR', 'The MCP form schema is invalid.', 502, { cause: error })
    }
  }
}

function validateElicitationSchema(schema: Readonly<Record<string, unknown>>): void {
  compileJsonSchema(schema)
  if (schema.type !== 'object') throw new TypeError('An MCP form schema must be an object schema.')
  const properties = schema.properties === undefined ? {} : schema.properties
  if (!isRecord(properties)) throw new TypeError('An MCP form schema properties value is invalid.')
  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required) || !schema.required.every((item) => typeof item === 'string')) {
      throw new TypeError('An MCP form schema required value is invalid.')
    }
    if (new Set(schema.required).size !== schema.required.length) {
      throw new TypeError('An MCP form schema required value contains duplicates.')
    }
  }
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') {
    throw new TypeError('An MCP form schema additionalProperties value is invalid.')
  }
  for (const property of Object.values(properties)) {
    if (!isRecord(property)) throw new TypeError('An MCP form property schema is invalid.')
    validateElicitationPropertySchema(property)
  }
}

function validateElicitationPropertySchema(schema: Readonly<Record<string, unknown>>): void {
  const type = schema.type
  if (type !== 'string' && type !== 'number' && type !== 'integer' && type !== 'boolean' && type !== 'array') {
    throw new TypeError('An MCP form property must use a primitive or enum-array type.')
  }
  if (schema.properties !== undefined || schema.additionalProperties !== undefined) {
    throw new TypeError('MCP form properties must be flat.')
  }
  if (schema.format !== undefined
    && (type !== 'string' || !['email', 'uri', 'date', 'date-time'].includes(schema.format as string))) {
    throw new TypeError('An MCP form string format is unsupported.')
  }
  if (schema.enum !== undefined) validateElicitationEnum(schema.enum, type)
  validateElicitationChoices(schema.oneOf, type)
  validateElicitationChoices(schema.anyOf, type)
  if (type === 'array') {
    if (!isRecord(schema.items) || schema.items.type !== 'string') {
      throw new TypeError('MCP form arrays must contain strings.')
    }
    if (schema.items.enum === undefined && schema.items.oneOf === undefined && schema.items.anyOf === undefined) {
      throw new TypeError('MCP form arrays must be enum selections.')
    }
    validateElicitationPropertySchema(schema.items)
  } else if (schema.items !== undefined) {
    throw new TypeError('Only MCP form enum arrays may define items.')
  }
}

function validateElicitationEnum(value: unknown, type: unknown): void {
  if (!Array.isArray(value) || value.length === 0 || value.some((item) => !matchesElicitationType(item, type))) {
    throw new TypeError('An MCP form enum is invalid.')
  }
}

function validateElicitationChoices(value: unknown, type: unknown): void {
  if (value === undefined) return
  if (!Array.isArray(value) || value.length === 0) throw new TypeError('An MCP form choice schema is invalid.')
  for (const choice of value) {
    if (!isRecord(choice) || !Object.prototype.hasOwnProperty.call(choice, 'const')
      || !matchesElicitationType(choice.const, type)
      || (choice.title !== undefined && typeof choice.title !== 'string')) {
      throw new TypeError('An MCP form choice schema is invalid.')
    }
  }
}

function matchesElicitationType(value: unknown, type: unknown): boolean {
  if (type === 'string') return typeof value === 'string'
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value)
  if (type === 'integer') return typeof value === 'number' && Number.isSafeInteger(value)
  if (type === 'boolean') return typeof value === 'boolean'
  return false
}

function parseContinuation(value: Readonly<Record<string, unknown>> | undefined): McpContinuation | undefined {
  if (value === undefined) return undefined
  if (value.version !== MCP_INPUT_STATE_VERSION) {
    throw lensError('MCP_PROTOCOL_ERROR', 'The MCP continuation state is invalid.', 502)
  }
  const requestState = typeof value.requestState === 'string' ? value.requestState : undefined
  const inputResponses = value.inputResponses === undefined
    ? undefined
    : isRecord(value.inputResponses) ? value.inputResponses : null
  if (inputResponses === null) {
    throw lensError('MCP_PROTOCOL_ERROR', 'The MCP input response state is invalid.', 502)
  }
  return {
    version: MCP_INPUT_STATE_VERSION,
    ...(requestState === undefined ? {} : { requestState }),
    ...(inputResponses === undefined ? {} : { inputResponses })
  }
}

function headerBindingsForSchema(schema: Readonly<Record<string, unknown>>): readonly McpHeaderBinding[] {
  const bindings: McpHeaderBinding[] = []
  const names = new Set<string>()
  visitReachableHeaderSchema(schema, [], bindings, names, 0)
  return Object.freeze(bindings)
}

function visitReachableHeaderSchema(
  schema: Readonly<Record<string, unknown>>,
  path: readonly string[],
  bindings: McpHeaderBinding[],
  names: Set<string>,
  depth: number
): void {
  if (depth > 64) throw new TypeError('The MCP input schema is too deeply nested.')
  const annotation = schema['x-mcp-header']
  if (annotation !== undefined) {
    if (path.length === 0
      || typeof annotation !== 'string'
      || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u.test(annotation)) {
      throw new TypeError('An x-mcp-header annotation is invalid.')
    }
    const type = schema.type
    if (type !== 'string' && type !== 'integer' && type !== 'boolean') {
      throw new TypeError('An x-mcp-header annotation must target a string, integer, or boolean.')
    }
    const normalized = annotation.toLowerCase()
    if (names.has(normalized)) throw new TypeError('x-mcp-header annotations must be unique.')
    names.add(normalized)
    bindings.push({ name: annotation, path })
  }
  const properties = isRecord(schema.properties) ? schema.properties : null
  if (properties !== null) {
    for (const [property, child] of Object.entries(properties)) {
      if (!isRecord(child)) continue
      visitReachableHeaderSchema(child, [...path, property], bindings, names, depth + 1)
    }
  }
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'properties' || key === 'x-mcp-header') continue
    assertNoHeaderAnnotation(value, depth + 1)
  }
}

function assertNoHeaderAnnotation(value: unknown, depth: number): void {
  if (depth > 64) throw new TypeError('The MCP input schema is too deeply nested.')
  if (Array.isArray(value)) {
    for (const item of value) assertNoHeaderAnnotation(item, depth + 1)
    return
  }
  if (!isRecord(value)) return
  if (Object.prototype.hasOwnProperty.call(value, 'x-mcp-header')) {
    throw new TypeError('x-mcp-header must be statically reachable through properties.')
  }
  for (const child of Object.values(value)) assertNoHeaderAnnotation(child, depth + 1)
}

function decodeBase64(value: unknown): Uint8Array {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/u.test(value) || value.length % 4 === 1) {
    throw lensError('MCP_PROTOCOL_ERROR', 'An MCP binary content block is invalid.', 502)
  }
  const bytes = Buffer.from(value, 'base64')
  const normalized = value.replace(/=+$/u, '')
  const canonical = bytes.toString('base64').replace(/=+$/u, '')
  if (normalized !== canonical) throw lensError('MCP_PROTOCOL_ERROR', 'An MCP binary content block is invalid.', 502)
  return Uint8Array.from(bytes)
}

function extensionForMediaType(mediaType: string): string {
  const lower = mediaType.toLowerCase()
  if (lower.includes('json')) return 'json'
  if (lower.includes('png')) return 'png'
  if (lower.includes('jpeg')) return 'jpg'
  if (lower.includes('gif')) return 'gif'
  if (lower.includes('svg')) return 'svg'
  if (lower.startsWith('text/')) return 'txt'
  if (lower.includes('audio')) return 'bin'
  return 'bin'
}

function compareCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
