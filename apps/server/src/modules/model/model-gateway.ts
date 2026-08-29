import {
  jsonSchema,
  Output,
  stepCountIs,
  streamText,
  tool,
  type LanguageModel,
  type LanguageModelUsage,
  type Tool,
  type ToolSet
} from 'ai'
import { createAnthropic } from '@ai-sdk/anthropic'
import { createOpenAI } from '@ai-sdk/openai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import {
  assertAdapterManifestCompatible,
  isLensError,
  isModelReference,
  lensError,
  PORT_CONTRACT_VERSIONS,
  type ErrorCode,
  type FrozenProviderRequestContract,
  type ModelDescriptor,
  type ModelGatewayConfig,
  type ModelGatewayPort,
  type ModelGatewayRequest,
  type ModelStreamError,
  type ModelStreamPayload,
  type ModelStreamResult,
  type ModelToolBridge,
  type ModelToolDefinition,
  type ProviderRequestValue,
  type ProviderReasoningOptions,
  type ProviderUsage,
  type StructuredModelOutput
} from '../../../../../packages/contracts/src/index.js'
import {
  createProviderAdapterManifest,
  providerAdapterId
} from '../adapters/manifests.js'
import type { HarnessConfig } from '../config/schema.js'

interface ResolvedLanguageModel {
  readonly model: LanguageModel
  readonly programmaticTool?: Tool
}

interface PtcCallerReference {
  readonly parentProviderCallId: string | null
}

export interface NormalizedModelFailure {
  readonly code: ErrorCode
  readonly retryable: boolean
  readonly kind: 'context_limit' | 'media_too_large' | 'other'
}

export type ModelCredentialStatus = 'available' | 'missing' | 'not_required'

export function modelCredentialStatus(
  config: ModelGatewayConfig,
  reference: string
): ModelCredentialStatus {
  if (!isModelReference(reference)) return 'not_required'
  const providerId = reference.slice(0, reference.indexOf('/'))
  const credential = config.providers[providerId]?.options.apiKey
  if (typeof credential === 'string') return credential.length > 0 ? 'available' : 'missing'
  if (typeof credential !== 'object' || credential === null || Array.isArray(credential)) {
    return 'not_required'
  }
  const env = (credential as Readonly<Record<string, unknown>>).env
  if (typeof env !== 'string') return 'not_required'
  const value = process.env[env]
  if (typeof value === 'string' && value.length > 0) return 'available'
  return (credential as Readonly<Record<string, unknown>>).optional === true ? 'not_required' : 'missing'
}

export function assertModelCredentialAvailable(
  config: ModelGatewayConfig,
  reference: string
): void {
  if (modelCredentialStatus(config, reference) !== 'missing') return
  const providerId = isModelReference(reference) ? reference.slice(0, reference.indexOf('/')) : 'unknown'
  throw lensError(
    'PROVIDER_CREDENTIAL_MISSING',
    'The selected model Provider credential is unavailable.',
    503,
    { details: { provider_id: providerId } }
  )
}

export function createModelGateway(): ModelGatewayPort {
  return new AiSdkModelGateway()
}

class AiSdkModelGateway implements ModelGatewayPort {
  resolve(config: ModelGatewayConfig, reference: `${string}/${string}`): ModelDescriptor {
    if (!isModelReference(reference)) {
      throw lensError('CONFIG_INVALID', 'The model reference is invalid.', 422)
    }
    const slash = reference.indexOf('/')
    const providerId = reference.slice(0, slash)
    const modelId = reference.slice(slash + 1)
    const providerConfig = config.providers[providerId]
    const modelConfig = providerConfig?.models[modelId]
    if (providerConfig === undefined || modelConfig === undefined) {
      throw lensError('CONFIG_INVALID', 'The model reference does not exist.', 422)
    }
    const harnessConfig = config as unknown as HarnessConfig
    assertAdapterManifestCompatible(createProviderAdapterManifest(harnessConfig, providerId), {
      adapterId: providerAdapterId(providerId),
      requiredPortVersions: { model_gateway: PORT_CONTRACT_VERSIONS.model_gateway },
      modelReference: reference,
      effectScope: 'external'
    })
    return {
      reference,
      providerId,
      modelId,
      adapter: providerConfig.adapter,
      contextWindowTokens: modelConfig.contextWindowTokens ?? null,
      usageReliable: modelConfig.usageReliable ?? false,
      cacheSupported: modelConfig.cacheSupported ?? false,
      programmaticToolCallingSupported: modelConfig.programmaticToolCallingSupported ?? false
    }
  }

  reasoningOptions(model: ModelDescriptor, reasoningEffort: string): ProviderReasoningOptions {
    const providerKey = model.adapter === '@ai-sdk/openai'
      ? 'openai'
      : model.adapter === '@ai-sdk/anthropic'
        ? 'anthropic'
        : camelCaseProviderKey(model.providerId)
    return {
      [providerKey]: model.adapter === '@ai-sdk/anthropic'
        ? { effort: reasoningEffort }
        : { reasoningEffort }
    }
  }

  stream(request: ModelGatewayRequest): ModelStreamResult {
    if (!isModelReference(request.model)) {
      throw lensError('CONFIG_INVALID', 'The model reference is invalid.', 422)
    }
    const descriptor = this.resolve(request.config, request.model)
    const resolvedModel = resolveLanguageModel(request.config, descriptor)
    const model = resolvedModel.model
    const frozenPtcEnabled = request.frozen.ptc?.enabled === true
    if (frozenPtcEnabled && descriptor.adapter !== '@ai-sdk/openai') {
      throw lensError(
        'ADAPTER_INCOMPATIBLE',
        'The configured Provider Adapter does not support hosted Programmatic Tool Calling.',
        503
      )
    }
    if (frozenPtcEnabled && !descriptor.programmaticToolCallingSupported) {
      throw lensError(
        'ADAPTER_INCOMPATIBLE',
        'The configured Model does not support hosted Programmatic Tool Calling.',
        503
      )
    }
    if (frozenPtcEnabled && resolvedModel.programmaticTool === undefined) {
      throw lensError(
        'ADAPTER_INCOMPATIBLE',
        'The configured Provider Adapter did not expose hosted Programmatic Tool Calling.',
        503
      )
    }
    const ptcBridge = request.ptcBridge
    if (frozenPtcEnabled && ptcBridge === undefined) {
      throw lensError(
        'INTERNAL_ERROR',
        'The hosted Programmatic Tool Calling bridge is unavailable.',
        500
      )
    }
    const ptcEnabled = frozenPtcEnabled
    const callerByToolCallId = new Map<string, PtcCallerReference>()
    const toolOrdinals = new Map<string, number>()
    const toolSet = request.frozen.tools.length === 0 && !ptcEnabled
      ? undefined
      : buildTools(
          request.frozen.tools as readonly ModelToolDefinition[],
          ptcEnabled ? {
            capabilityIds: request.frozen.ptc.capabilityIds,
            bridge: ptcBridge as ModelToolBridge,
            callerByToolCallId,
            toolOrdinals,
            programmaticTool: resolvedModel.programmaticTool as Tool
          } : undefined
        )
    const providerOptions = frozenProviderOptions(request.frozen.settings?.provider_options)
    const experimentalToolCallers = ptcEnabled
      ? buildPtcToolCallers(request.frozen.ptc.capabilityIds)
      : undefined
    const streamOptions = {
      model,
      system: request.frozen.system,
      prompt: promptText(request.frozen),
      ...(toolSet === undefined ? {} : { tools: toolSet }),
      ...(experimentalToolCallers === undefined ? {} : { experimental_toolCallers: experimentalToolCallers }),
      ...(ptcEnabled ? { stopWhen: stepCountIs(1) } : {}),
      ...(ptcEnabled ? {
        onToolExecutionStart: (event: unknown) => {
          const record = isRecord(event) ? event : null
          const call = record !== null && isRecord(record.toolCall) ? record.toolCall : null
          if (call === null) return
          const toolCallId = validProviderCallId(call.toolCallId)
          if (toolCallId === null) return
          const caller = providerCaller(call.providerMetadata)
          callerByToolCallId.set(toolCallId, {
            parentProviderCallId: caller.parentProviderCallId
          })
        }
       } : {}),
      ...(providerOptions === undefined ? {} : { providerOptions }),
      ...(request.abortSignal === undefined ? {} : { abortSignal: request.abortSignal }),
      ...(request.frozen.maxOutputTokens === undefined || request.frozen.maxOutputTokens === null
        ? {} : { maxOutputTokens: request.frozen.maxOutputTokens }),
      maxRetries: 0,
      ...(request.frozen.structuredOutput === undefined || request.frozen.structuredOutput === null
        ? {} : { output: buildStructuredOutput(request.frozen.structuredOutput) })
    }
    const response = streamText(streamOptions as Parameters<typeof streamText>[0])
    const usage = Promise.resolve(response.usage)
      .then((value) => normalizeProviderUsage(value, descriptor))
      .catch((error: unknown) => { throw providerFailure(error) })
    const output = request.frozen.structuredOutput === undefined || request.frozen.structuredOutput === null
      ? Promise.resolve(null)
      : Promise.resolve(response.output)
        .then((value) => isRecord(value) ? value : null)
        .catch((error: unknown) => { throw providerFailure(error) })
    // Every caller drains `stream` first and only reaches `usage`/`output`
    // afterward — when the Provider fails before producing any stream event
    // (e.g. a missing API key), the caller's for-await throws immediately on
    // the resulting `stream_error` event and never touches these two
    // promises at all. Without a handler attached, that rejection becomes an
    // unhandled promise rejection, which crashes the whole process (Node's
    // default since v15) instead of just failing this one Call. This no-op
    // catch on a *derived* promise doesn't consume or alter the original
    // rejection — callers that do `await usage`/`await output` still see the
    // same failure; it only prevents the crash when nobody does.
    usage.catch(() => {})
    output.catch(() => {})
    return {
      stream: normalizeStream(
        response.stream,
        usage,
        toolOrdinals,
        ptcEnabled ? request.frozen.ptc.capabilityIds : undefined
      ),
      usage,
      output
    }
  }
}

function frozenProviderOptions(value: unknown): ProviderReasoningOptions | undefined {
  if (!isRecord(value)) return undefined
  const result: Record<string, Readonly<Record<string, string>>> = {}
  for (const [provider, options] of Object.entries(value)) {
    if (!isRecord(options)) return undefined
    const strings: Record<string, string> = {}
    for (const [key, option] of Object.entries(options)) {
      if (typeof option !== 'string') return undefined
      strings[key] = option
    }
    result[provider] = strings
  }
  return result
}

function resolveLanguageModel(
  config: ModelGatewayConfig,
  descriptor: ModelDescriptor
): ResolvedLanguageModel {
  const providerConfig = config.providers[descriptor.providerId]
  if (providerConfig === undefined) {
    throw lensError('CONFIG_INVALID', 'The model Provider is not configured.', 422)
  }
  const apiKey = resolveApiKey(providerConfig.options.apiKey)
  const headers = resolveHeaders(providerConfig.options.headers)
  let provider: (modelId: string) => LanguageModel
  let programmaticTool: Tool | undefined
  if (providerConfig.adapter === '@ai-sdk/openai') {
    const openaiProvider = createOpenAI({
      ...(apiKey === undefined ? {} : { apiKey }),
      ...(typeof providerConfig.options.baseURL === 'string' ? { baseURL: providerConfig.options.baseURL } : {}),
      ...(headers === undefined ? {} : { headers })
    })
    provider = openaiProvider
    programmaticTool = openaiProvider.tools.programmaticToolCalling()
  } else if (providerConfig.adapter === '@ai-sdk/anthropic') {
    provider = createAnthropic({
      ...(apiKey === undefined ? {} : { apiKey }),
      ...(typeof providerConfig.options.baseURL === 'string' ? { baseURL: providerConfig.options.baseURL } : {}),
      ...(headers === undefined ? {} : { headers })
    })
  } else if (providerConfig.adapter === '@ai-sdk/openai-compatible') {
    const baseURL = providerConfig.options.baseURL
    if (typeof baseURL !== 'string' || baseURL.length === 0) {
      throw lensError('CONFIG_INVALID', 'An OpenAI-compatible Provider requires baseURL.', 422)
    }
    provider = createOpenAICompatible({
      name: descriptor.providerId,
      baseURL,
      ...(apiKey === undefined ? {} : { apiKey }),
      includeUsage: descriptor.usageReliable,
      ...(headers === undefined ? {} : { headers })
    })
  } else {
    throw lensError('ADAPTER_INCOMPATIBLE', 'The configured Provider Adapter is unsupported.', 503)
  }
  return {
    model: provider(descriptor.modelId),
    ...(programmaticTool === undefined ? {} : { programmaticTool })
  }
}

function buildTools(
  definitions: readonly ModelToolDefinition[],
  ptc: {
    readonly capabilityIds: readonly string[]
    readonly bridge: ModelToolBridge
    readonly callerByToolCallId: ReadonlyMap<string, PtcCallerReference>
    readonly toolOrdinals: ReadonlyMap<string, number>
    readonly programmaticTool: Tool
  } | undefined
): ToolSet {
  const tools: ToolSet = {}
  for (const definition of definitions) {
    const ptcEligible = ptc?.capabilityIds.includes(definition.name) === true
    const providerOutputSchema = ptcEligible
      ? mutableJsonObject(definition.output_schema)
      : undefined
    const definitionTool = {
      description: definition.description,
      inputSchema: jsonSchema(definition.input_schema as never),
      outputSchema: jsonSchema(
        (definition.output_schema ?? { type: 'object', additionalProperties: true }) as never
      ),
      ...(providerOutputSchema === undefined ? {} : {
        providerOptions: { openai: { outputSchema: providerOutputSchema } }
      })
    }
    if (ptcEligible) {
      tools[definition.name] = tool({
        ...definitionTool,
        execute: async (input: unknown, options: { readonly toolCallId: string; readonly abortSignal?: AbortSignal }) => {
          const caller = ptc.callerByToolCallId.get(options.toolCallId)
          const parentProviderCallId = caller?.parentProviderCallId ?? undefined
          const toolOrdinal = ptc.toolOrdinals.get(options.toolCallId) ?? 1
          const result = await ptc.bridge.execute({
            capabilityId: definition.name,
            arguments: input,
            providerCallId: options.toolCallId,
            toolOrdinal,
            ...(parentProviderCallId === undefined ? {} : { parentProviderCallId })
          }, options.abortSignal)
          return result.output
        }
      })
    } else {
      tools[definition.name] = tool(definitionTool)
    }
  }
  if (ptc !== undefined) {
    tools.programmatic_tool_run = ptc.programmaticTool
  }
  return tools
}

type MutableJsonValue =
  | null
  | boolean
  | number
  | string
  | MutableJsonValue[]
  | { [key: string]: MutableJsonValue }

function mutableJsonObject(value: ProviderRequestValue | undefined): {
  [key: string]: MutableJsonValue
} | undefined {
  if (!isRecord(value)) return undefined
  return structuredClone(value) as { [key: string]: MutableJsonValue }
}

function buildPtcToolCallers(capabilityIds: readonly string[]): Readonly<Record<string, readonly string[]>> {
  const callers: Record<string, readonly string[]> = {}
  for (const capabilityId of capabilityIds) {
    if (capabilityId === 'programmatic_tool_run' || capabilityId === 'capability_search') continue
    callers[capabilityId] = ['programmatic_tool_run', 'AI_SDK_DIRECT_TOOL_CALL']
  }
  return callers
}

function buildStructuredOutput(output: StructuredModelOutput): unknown {
  return Output.object({
    schema: jsonSchema(output.schema as never),
    name: output.name,
    description: output.description
  })
}

async function* normalizeStream(
  stream: AsyncIterable<Readonly<Record<string, unknown>>>,
  usage: Promise<ProviderUsage | null>,
  toolOrdinalSink?: Map<string, number>,
  ptcCapabilityIds?: readonly string[]
): AsyncIterable<ModelStreamPayload> {
  const ordinals = new Map<string, number>()
  const started = new Set<string>()
  const ended = new Set<string>()
  const called = new Set<string>()
  let nextOrdinal = 0
  try {
    for await (const part of stream) {
      const type = part.type
      if (type === 'text-delta' && typeof part.text === 'string') {
        yield { kind: 'text_delta', text: part.text }
      } else if (type === 'reasoning-delta' && typeof part.text === 'string') {
        yield { kind: 'thinking_delta', text: part.text }
      } else if (type === 'tool-input-start') {
        const providerCallId = validProviderCallId(part.id)
        if (providerCallId === null || started.has(providerCallId)
          || ended.has(providerCallId) || called.has(providerCallId)) {
          throw invalidToolBlock()
        }
        const toolOrdinal = ordinals.get(providerCallId) ?? ++nextOrdinal
        ordinals.set(providerCallId, toolOrdinal)
        toolOrdinalSink?.set(providerCallId, toolOrdinal)
        started.add(providerCallId)
        yield { kind: 'tool_start', providerCallId, toolOrdinal }
      } else if (type === 'tool-input-delta') {
        const providerCallId = validProviderCallId(part.id)
        if (providerCallId === null || typeof part.delta !== 'string') throw invalidToolBlock()
        const toolOrdinal = ordinals.get(providerCallId)
        if (toolOrdinal === undefined || !started.has(providerCallId)
          || ended.has(providerCallId) || called.has(providerCallId)) {
          throw invalidToolBlock()
        }
        yield { kind: 'tool_delta', providerCallId, toolOrdinal, bytes: part.delta }
      } else if (type === 'tool-input-end') {
        const providerCallId = validProviderCallId(part.id)
        if (providerCallId === null) throw invalidToolBlock()
        const toolOrdinal = ordinals.get(providerCallId)
        if (toolOrdinal === undefined || !started.has(providerCallId)
          || ended.has(providerCallId) || called.has(providerCallId)) {
          throw invalidToolBlock()
        }
        ended.add(providerCallId)
        yield { kind: 'tool_end', providerCallId, toolOrdinal }
      } else if (type === 'tool-call') {
        const providerCallId = validProviderCallId(part.toolCallId)
        if (providerCallId === null || typeof part.toolName !== 'string'
          || called.has(providerCallId)) throw invalidToolBlock()
        const caller = providerCaller(part.providerMetadata)
        const parentProviderCallId = caller.parentProviderCallId
        const toolOrdinal = ordinals.get(providerCallId) ?? ++nextOrdinal
        ordinals.set(providerCallId, toolOrdinal)
        toolOrdinalSink?.set(providerCallId, toolOrdinal)
        if (!ended.has(providerCallId)) {
          ended.add(providerCallId)
          yield { kind: 'tool_end', providerCallId, toolOrdinal }
        }
        called.add(providerCallId)
        yield {
          kind: 'tool_call',
          providerCallId,
          toolOrdinal,
          toolName: part.toolName,
          input: part.toolName === 'programmatic_tool_run' && part.providerExecuted === true
            ? normalizeProviderProgramInput(part.input, ptcCapabilityIds ?? [])
            : part.input,
          ...(parentProviderCallId === null ? {} : { parentProviderCallId }),
          ...(part.providerExecuted === true || part.toolName === 'programmatic_tool_run'
            ? { providerExecuted: true } : {}),
          ...(caller.programmatic ? { programmaticCaller: true } : {})
        }
      } else if (type === 'tool-result') {
        const providerCallId = validProviderCallId(part.toolCallId)
        if (providerCallId === null || typeof part.toolName !== 'string') throw invalidToolBlock()
        const caller = providerCaller(part.providerMetadata)
        const toolOrdinal = ordinals.get(providerCallId) ?? ++nextOrdinal
        ordinals.set(providerCallId, toolOrdinal)
        toolOrdinalSink?.set(providerCallId, toolOrdinal)
        yield {
          kind: 'tool_result',
          providerCallId,
          toolOrdinal,
          toolName: part.toolName,
          output: 'output' in part ? part.output : part.result,
          ...(part.providerExecuted === true || part.toolName === 'programmatic_tool_run'
            ? { providerExecuted: true } : {}),
          ...(caller.programmatic ? { programmaticCaller: true } : {})
        }
      } else if (type === 'error') {
        throw part.error
      } else if (type === 'abort') {
        throw modelStreamAborted()
      }
    }
    const finalUsage = await usage
    yield finalUsage === null
      ? { kind: 'stream_end' }
      : { kind: 'stream_end', usage: finalUsage }
  } catch (error) {
    yield { kind: 'stream_error', error: modelStreamError(error) }
  }
}

function normalizeProviderProgramInput(
  value: unknown,
  capabilityIds: readonly string[]
): unknown {
  if (!isRecord(value)
    || typeof value.code !== 'string'
    || typeof value.fingerprint !== 'string') return value
  return {
    program: value.code,
    capabilityIds: [...capabilityIds]
  }
}

function providerCaller(value: unknown): {
  readonly programmatic: boolean
  readonly parentProviderCallId: string | null
} {
  if (!isRecord(value)) return { programmatic: false, parentProviderCallId: null }
  const candidates = [value, ...Object.values(value).filter(isRecord)]
  for (const candidate of candidates) {
    const caller = candidate.caller
    if (!isRecord(caller) || typeof caller.type !== 'string') continue
    if (caller.type === 'program') {
      return {
        programmatic: true,
        parentProviderCallId: validProviderCallId(caller.callerId)
          ?? validProviderCallId(caller.caller_id)
          ?? validProviderCallId(caller.toolId)
          ?? validProviderCallId(caller.tool_id)
      }
    }
  }
  return { programmatic: false, parentProviderCallId: null }
}

function modelStreamAborted(): Error {
  const error = new Error('The Provider model stream was aborted.')
  error.name = 'AbortError'
  return error
}

function normalizeProviderUsage(
  usage: LanguageModelUsage,
  descriptor: ModelDescriptor
): ProviderUsage | null {
  if (!descriptor.usageReliable || descriptor.contextWindowTokens === null
    || usage.inputTokens === undefined || usage.outputTokens === undefined) return null
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    contextWindowTokens: descriptor.contextWindowTokens,
    ...(usage.inputTokenDetails.cacheReadTokens === undefined
      ? {} : { cacheReadInputTokens: usage.inputTokenDetails.cacheReadTokens }),
    ...(usage.inputTokenDetails.cacheWriteTokens === undefined
      ? {} : { cacheWriteInputTokens: usage.inputTokenDetails.cacheWriteTokens })
  }
}

function promptText(frozen: FrozenProviderRequestContract): string {
  return typeof frozen.prompt === 'string' ? frozen.prompt : JSON.stringify(frozen.prompt)
}

function resolveApiKey(reference: unknown): string | undefined {
  if (typeof reference === 'string') return reference
  if (typeof reference !== 'object' || reference === null || Array.isArray(reference)) return undefined
  const value = reference as Readonly<Record<string, unknown>>
  const env = value.env
  const optional = value.optional === true
  if (typeof env !== 'string') return undefined
  const apiKey = process.env[env]
  if ((apiKey === undefined || apiKey.length === 0) && !optional) {
    throw lensError('PROVIDER_CREDENTIAL_MISSING', 'A required Provider credential is unavailable.', 503)
  }
  return apiKey
}

/**
 * Custom Provider Adapter headers, OpenCode-style: each entry may be a direct string or a
 * `{ env, optional }` secret reference, resolved the same way as `apiKey`. Used for gateways
 * (e.g. Portkey) that require an additional header beyond the underlying model's own auth header.
 */
function resolveHeaders(value: unknown): Record<string, string> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const result: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value as Readonly<Record<string, unknown>>)) {
    const resolved = resolveApiKey(entry)
    if (resolved !== undefined) result[key] = resolved
  }
  return Object.keys(result).length === 0 ? undefined : result
}

function validProviderCallId(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null
  if (new TextEncoder().encode(value).byteLength > 4096) return null
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) return null
  }
  return value
}

function invalidToolBlock(): Error {
  return lensError('MODEL_TOOL_BLOCK_INVALID', 'The Provider returned an invalid Tool block.', 502)
}

function providerFailure(error: unknown): Error {
  if (isLensError(error)) return error
  const failure = normalizeModelFailure(error)
  return lensError(failure.code, 'The Provider model request failed.', 502, {
    retryable: failure.retryable,
    cause: error
  })
}

function modelStreamError(error: unknown): ModelStreamError {
  if (isLensError(error)) {
    return {
      code: error.code,
      safeMessage: error.safeMessage,
      retryable: error.retryable
    }
  }
  const failure = normalizeModelFailure(error)
  return {
    code: failure.code,
    safeMessage: 'The Provider model stream failed.',
    retryable: failure.retryable
  }
}

function normalizeModelFailure(error: unknown): NormalizedModelFailure {
  if (isLensError(error)) {
    return {
      code: error.code,
      retryable: error.retryable,
      kind: error.code === 'MODEL_CONTEXT_LIMIT' ? 'context_limit'
        : error.code === 'MODEL_MEDIA_TOO_LARGE' ? 'media_too_large' : 'other'
    }
  }
  const record = typeof error === 'object' && error !== null
    ? error as Readonly<Record<string, unknown>>
    : {}
  const diagnostic = [record.name, record.message, record.responseBody, record.data]
    .map((value) => typeof value === 'string' ? value : safeJson(value))
    .join(' ')
    .toLowerCase()
  if (/(context[_ -]?(length|window)|prompt[_ -]?too[_ -]?long|maximum context|max_tokens.*input)/.test(diagnostic)) {
    return { code: 'MODEL_CONTEXT_LIMIT', retryable: false, kind: 'context_limit' }
  }
  if (/(media|image|audio).*(too large|size|limit)|request_too_large.*(image|media|audio)/.test(diagnostic)) {
    return { code: 'MODEL_MEDIA_TOO_LARGE', retryable: false, kind: 'media_too_large' }
  }
  const statusCode = typeof record.statusCode === 'number' ? record.statusCode
    : typeof record.status === 'number' ? record.status : null
  const explicitlyRetryable = record.isRetryable === true || record.retryable === true
  return {
    code: 'MODEL_STREAM_FAILED',
    retryable: explicitlyRetryable || statusCode === 408 || statusCode === 409 || statusCode === 429
      || (statusCode !== null && statusCode >= 500),
    kind: 'other'
  }
}

function camelCaseProviderKey(providerId: string): string {
  return providerId.replace(/[._-]+([a-z0-9])/g, (_, character: string) => character.toUpperCase())
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function safeJson(value: unknown): string {
  if (value === undefined) return ''
  try {
    return JSON.stringify(value)
  } catch {
    return ''
  }
}
