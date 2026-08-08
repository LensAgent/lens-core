import { describe, expect, it } from 'vitest'
import { lensError } from '../../packages/contracts/src/index.js'
import { normalizeModelFailure } from '../../apps/server/src/modules/model/model-gateway.js'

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
