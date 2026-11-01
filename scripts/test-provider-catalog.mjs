import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { listProviderModels } from '../src/runtime/provider-catalog.ts'

const { Response } = globalThis

test('Provider model discovery returns only explicit IDs and rejects ambiguous responses', async () => {
  const credential = randomUUID()
  const provider = { adapter: '@ai-sdk/openai-compatible', options: { baseURL: 'https://example.invalid/v1', apiKey: credential }, models: {} }
  let captured
  const models = await listProviderModels(provider, undefined, async (url, options) => {
    captured = { url: String(url), options }
    return Response.json({ data: [{ id: 'model-b', context_window: 123 }, { id: 'model-a' }] })
  })
  assert.deepEqual(models, ['model-a', 'model-b'])
  assert.equal(captured.url, 'https://example.invalid/v1/models')
  assert.equal(captured.options.redirect, 'error')
  assert.equal(captured.options.headers.get('authorization'), `Bearer ${credential}`)
  await assert.rejects(listProviderModels(provider, undefined, async () => Response.json({ data: [{ id: 'same' }, { id: 'same' }] })),
    error => error.code === 'MODEL_CATALOG_INVALID')
  await assert.rejects(listProviderModels(provider, undefined, async () => new Response('not json')),
    error => error.code === 'MODEL_CATALOG_INVALID')
  await assert.rejects(listProviderModels(provider, undefined, async () => new Response(null, { status: 403 })),
    error => error.code === 'MODEL_CATALOG_UPSTREAM_FAILED' && error.details.upstream_status === 403)
})
