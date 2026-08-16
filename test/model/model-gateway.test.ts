import { describe, expect, it } from 'vitest'
import { lensError } from '../../packages/contracts/src/index.js'
import { ConfigRuntime } from '../../apps/server/src/modules/config/runtime.js'
import {
  normalizeModelFailure,
  reasoningProviderOptions,
  resolveLanguageModel
} from '../../apps/server/src/modules/model/model-gateway.js'

describe('Model Gateway error normalization', () => {
  it('separates context, media, retryable transport, and local configuration failures', () => {
    expect(normalizeModelFailure({
      statusCode: 400,
      responseBody: '{"error":{"code":"context_length_exceeded"}}'
    })).toEqual({ code: 'MODEL_CONTEXT_LIMIT', retryable: false, kind: 'context_limit' })
    expect(normalizeModelFailure({
      statusCode: 413,
      message: 'Image media size is too large'
    })).toEqual({ code: 'MODEL_MEDIA_TOO_LARGE', retryable: false, kind: 'media_too_large' })
    expect(normalizeModelFailure({ statusCode: 503 })).toEqual({
      code: 'MODEL_STREAM_FAILED', retryable: true, kind: 'other'
    })
    expect(normalizeModelFailure(lensError('CONFIG_INVALID', 'invalid', 422))).toEqual({
      code: 'CONFIG_INVALID', retryable: false, kind: 'other'
    })
  })
})

describe('Model Gateway reasoning options', () => {
  it('maps the configured effort to each supported AI SDK adapter', () => {
    expect(reasoningProviderOptions({
      adapter: '@ai-sdk/openai', providerId: 'openai'
    }, 'high')).toEqual({ openai: { reasoningEffort: 'high' } })
    expect(reasoningProviderOptions({
      adapter: '@ai-sdk/anthropic', providerId: 'anthropic'
    }, 'medium')).toEqual({ anthropic: { effort: 'medium' } })
    expect(reasoningProviderOptions({
      adapter: '@ai-sdk/openai-compatible', providerId: 'local-provider'
    }, 'low')).toEqual({ localProvider: { reasoningEffort: 'low' } })
  })
})

describe('Model Gateway model references', () => {
  it('resolves full references from Provider-internal model IDs', async () => {
    const config = new ConfigRuntime('config/lens.jsonc')
    await config.loadInitial()
    const previousKey = process.env.OPENAI_API_KEY
    process.env.OPENAI_API_KEY = 'test-key'
    try {
      const resolved = resolveLanguageModel(config.current, 'openai/gpt-5')
      expect(resolved.providerId).toBe('openai')
      expect(resolved.modelId).toBe('gpt-5')
      const custom = resolveLanguageModel(config.current, 'custom-provider-1/gpt-5.6-luna')
      expect(custom.providerId).toBe('custom-provider-1')
      expect(custom.modelId).toBe('gpt-5.6-luna')
      expect(custom.adapter).toBe('@ai-sdk/openai')
      expect(() => resolveLanguageModel(config.current, 'openai/gpt-4')).toThrow()
    } finally {
      if (previousKey === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = previousKey
    }
  })
})
