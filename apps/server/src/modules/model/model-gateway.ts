import type { LanguageModel } from 'ai'
import { createOpenAI } from '@ai-sdk/openai'
import { createAnthropic } from '@ai-sdk/anthropic'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import {
  PORT_CONTRACT_VERSIONS,
  assertAdapterManifestCompatible,
  isLensError,
  lensError,
  type ErrorCode
} from '../../../../../packages/contracts/src/index.js'
import {
  createProviderAdapterManifest,
  providerAdapterId
} from '../adapters/manifests.js'
import type { HarnessConfig } from '../config/schema.js'

export interface ResolvedModel {
  readonly model: LanguageModel
  readonly providerId: string
  readonly modelId: string
  readonly contextWindowTokens: number | null
  readonly usageReliable: boolean
  readonly cacheSupported: boolean
  readonly adapter: '@ai-sdk/openai' | '@ai-sdk/openai-compatible' | '@ai-sdk/anthropic'
}

export interface NormalizedModelFailure {
  readonly code: ErrorCode
  readonly retryable: boolean
  readonly kind: 'context_limit' | 'media_too_large' | 'other'
}

export type ProviderReasoningOptions = Readonly<Record<string, Readonly<Record<string, string>>>>

export function normalizeModelFailure(error: unknown): NormalizedModelFailure {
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

export function resolveLanguageModel(config: HarnessConfig, reference: string): ResolvedModel {
  const slash = reference.indexOf('/')
  if (slash <= 0) throw lensError('CONFIG_INVALID', 'The model reference is invalid.', 422)
  const providerId = reference.slice(0, slash)
  const modelId = reference.slice(slash + 1)
  const providerConfig = config.providers[providerId]
  const modelConfig = providerConfig?.models[modelId]
  if (providerConfig === undefined || modelConfig === undefined) {
    throw lensError('CONFIG_INVALID', 'The model reference does not exist.', 422)
  }
  assertAdapterManifestCompatible(createProviderAdapterManifest(config, providerId), {
    adapterId: providerAdapterId(providerId),
    requiredPortVersions: { model_gateway: PORT_CONTRACT_VERSIONS.model_gateway },
    modelReference: reference as `${string}/${string}`,
    effectScope: 'external'
  })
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
  } else {
    const baseURL = providerConfig.options.baseURL
    if (typeof baseURL !== 'string' || baseURL.length === 0) {
      throw lensError('CONFIG_INVALID', 'An OpenAI-compatible Provider requires baseURL.', 422)
    }
    provider = createOpenAICompatible({
      name: providerId,
      baseURL,
      ...(apiKey === undefined ? {} : { apiKey }),
      includeUsage: modelConfig.usageReliable ?? false
    })
  }
  return {
    model: provider(modelId),
    providerId,
    modelId,
    contextWindowTokens: modelConfig.contextWindowTokens ?? null,
    usageReliable: modelConfig.usageReliable ?? false,
    cacheSupported: modelConfig.cacheSupported ?? false,
    adapter: providerConfig.adapter
  }
}

export function reasoningProviderOptions(
  resolved: Pick<ResolvedModel, 'adapter' | 'providerId'>,
  reasoningEffort: string
): ProviderReasoningOptions {
  const providerKey = resolved.adapter === '@ai-sdk/openai'
    ? 'openai'
    : resolved.adapter === '@ai-sdk/anthropic'
      ? 'anthropic'
      : camelCaseProviderKey(resolved.providerId)
  return {
    [providerKey]: resolved.adapter === '@ai-sdk/anthropic'
      ? { effort: reasoningEffort }
      : { reasoningEffort }
  }
}

function resolveApiKey(reference: unknown): string | undefined {
  if (typeof reference === 'string') return reference
  if (typeof reference !== 'object' || reference === null || Array.isArray(reference)) return undefined
  const env = (reference as Readonly<Record<string, unknown>>).env
  const optional = (reference as Readonly<Record<string, unknown>>).optional === true
  if (typeof env !== 'string') return undefined
  const value = process.env[env]
  if (value === undefined && !optional) {
    throw lensError('MODEL_STREAM_FAILED', `Required Provider environment variable is missing: ${env}`, 502)
  }
  return value
}

function camelCaseProviderKey(providerId: string): string {
  return providerId.replace(/[._-]+([a-z0-9])/g, (_, character: string) => character.toUpperCase())
}

function safeJson(value: unknown): string {
  if (value === undefined) return ''
  try {
    return JSON.stringify(value)
  } catch {
    return ''
  }
}
