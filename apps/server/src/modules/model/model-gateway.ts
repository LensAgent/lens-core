import {
  jsonSchema,
  Output,
  streamText,
  tool,
  type LanguageModel,
  type LanguageModelUsage,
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
  type ModelToolDefinition,
  type ProviderReasoningOptions,
  type ProviderUsage,
  type StructuredModelOutput
} from '../../../../../packages/contracts/src/index.js'
import {
  createProviderAdapterManifest,
  providerAdapterId
} from '../adapters/manifests.js'
import type { HarnessConfig } from '../config/schema.js'

export interface NormalizedModelFailure {
  readonly code: ErrorCode
  readonly retryable: boolean
  readonly kind: 'context_limit' | 'media_too_large' | 'other'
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
      cacheSupported: modelConfig.cacheSupported ?? false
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
    const model = resolveLanguageModel(request.config, descriptor)
    const toolSet = request.tools === undefined ? undefined : buildTools(request.tools)
    const streamOptions = {
      model,
      system: request.frozen.system,
      prompt: promptText(request.frozen),
      ...(toolSet === undefined ? {} : { tools: toolSet }),
      ...(request.providerOptions === undefined ? {} : { providerOptions: request.providerOptions }),
      ...(request.abortSignal === undefined ? {} : { abortSignal: request.abortSignal }),
      ...(request.maxOutputTokens === undefined ? {} : { maxOutputTokens: request.maxOutputTokens }),
      maxRetries: 0,
      ...(request.output === undefined ? {} : { output: buildStructuredOutput(request.output) })
    }
    const response = streamText(streamOptions as Parameters<typeof streamText>[0])
    const usage = Promise.resolve(response.usage)
      .then((value) => normalizeProviderUsage(value, descriptor))
      .catch((error: unknown) => { throw providerFailure(error) })
    const output = request.output === undefined
      ? Promise.resolve(null)
      : Promise.resolve(response.output)
        .then((value) => isRecord(value) ? value : null)
        .catch((error: unknown) => { throw providerFailure(error) })
    return {
      stream: normalizeStream(response.stream, usage),
      usage,
      output
    }
  }
}

function resolveLanguageModel(
  config: ModelGatewayConfig,
  descriptor: ModelDescriptor
): LanguageModel {
  const providerConfig = config.providers[descriptor.providerId]
  if (providerConfig === undefined) {
    throw lensError('CONFIG_INVALID', 'The model Provider is not configured.', 422)
  }
  const apiKey = resolveApiKey(providerConfig.options.apiKey)
  let provider: (modelId: string) => LanguageModel
  if (providerConfig.adapter === '@ai-sdk/openai') {
    provider = createOpenAI({
      ...(apiKey === undefined ? {} : { apiKey }),
      ...(typeof providerConfig.options.baseURL === 'string' ? { baseURL: providerConfig.options.baseURL } : {})
    })
  } else if (providerConfig.adapter === '@ai-sdk/anthropic') {
    provider = createAnthropic({
      ...(apiKey === undefined ? {} : { apiKey }),
      ...(typeof providerConfig.options.baseURL === 'string' ? { baseURL: providerConfig.options.baseURL } : {})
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
      includeUsage: descriptor.usageReliable
    })
  } else {
    throw lensError('ADAPTER_INCOMPATIBLE', 'The configured Provider Adapter is unsupported.', 503)
  }
  return provider(descriptor.modelId)
}

function buildTools(definitions: readonly ModelToolDefinition[]): ToolSet {
  const tools: ToolSet = {}
  for (const definition of definitions) {
    tools[definition.name] = tool({
      description: definition.description,
      inputSchema: jsonSchema(definition.input_schema as never)
    })
  }
  return tools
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
  usage: Promise<ProviderUsage | null>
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
        const toolOrdinal = ordinals.get(providerCallId) ?? ++nextOrdinal
        ordinals.set(providerCallId, toolOrdinal)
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
          input: part.input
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
    ...(usage.inputTokenDetails?.cacheReadTokens === undefined
      ? {} : { cacheReadInputTokens: usage.inputTokenDetails.cacheReadTokens }),
    ...(usage.inputTokenDetails?.cacheWriteTokens === undefined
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
  if (apiKey === undefined && !optional) {
    throw lensError('MODEL_STREAM_FAILED', 'A required Provider credential is unavailable.', 502)
  }
  return apiKey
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
