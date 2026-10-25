import assert from 'node:assert/strict'
import { test } from 'node:test'
import { APICallError } from 'ai'
import { ModelRetryBudget, retryAfterMs } from '../src/runtime/model-retry.ts'

const { AbortController } = globalThis

test('Retry-After accepts seconds and HTTP dates without shortening provider delays', () => {
  const now = Date.UTC(2026, 0, 1)
  assert.equal(retryAfterMs({ 'Retry-After': '120' }, now), 120000)
  assert.equal(retryAfterMs({ 'retry-after': 'Thu, 01 Jan 2026 00:00:05 GMT' }, now), 5000)
  assert.equal(retryAfterMs({ 'retry-after': 'Wed, 31 Dec 2025 23:59:59 GMT' }, now), 0)
  assert.equal(retryAfterMs({ 'retry-after': 'invalid' }, now), null)
})

test('an excessive Retry-After skips that route and keeps fallback available', async () => {
  const budget = new ModelRetryBudget()
  budget.failed('primary', new APICallError({ message: 'rate limit', url: 'https://provider.invalid', requestBodyValues: {}, statusCode: 429,
    responseHeaders: { 'retry-after': '120' } }))
  assert.equal(await budget.enter('primary', new AbortController().signal), false)
  assert.equal(await budget.enter('fallback', new AbortController().signal), true)
})

test('retry waits abort promptly and unknown errors do not qualify through lookalike properties', async () => {
  const budget = new ModelRetryBudget()
  const unknown = Object.assign(new Error('local fault'), { isRetryable: true, statusCode: 503 })
  assert.throws(() => budget.failed('primary', unknown), error => error === unknown)
  budget.failed('primary', new APICallError({ message: 'rate limit', url: 'https://provider.invalid', requestBodyValues: {}, statusCode: 429,
    responseHeaders: { 'retry-after': '30' } }))
  const controller = new AbortController()
  const waiting = budget.enter('primary', controller.signal)
  controller.abort()
  await assert.rejects(waiting, { name: 'AbortError' })
})
