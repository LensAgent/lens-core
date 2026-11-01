import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import process from 'node:process'
import { test } from 'node:test'
import { parse } from 'jsonc-parser'
import { ConfigRuntime } from '../src/config/runtime.ts'
import { listProviderModels } from '../src/runtime/provider-catalog.ts'
import { readCommunityModelCatalog } from '../src/runtime/community-catalog.ts'

const { Response, URL } = globalThis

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

test('community metadata requires an exact Provider and model ID and does not infer missing windows', async () => {
  const fetcher = async (_url, options) => {
    assert.equal(options.headers.has('authorization'), false)
    return Response.json({ openai: { models: {
      known: { id: 'known', limit: { context: 120000 }, last_updated: '2026-01-01' },
      unknown: { id: 'unknown' }, mismatch: { id: 'another', limit: { context: 42 } }
    } } })
  }
  assert.deepEqual(await readCommunityModelCatalog('openai', undefined, fetcher), [
    { model_id: 'known', context_window_tokens: 120000, source_updated_at: '2026-01-01' }
  ])
  await assert.rejects(readCommunityModelCatalog('other', undefined, fetcher), error => error.code === 'MODEL_CATALOG_PROVIDER_NOT_FOUND')
})

test('catalog provenance preserves a manual window and rejects a different model ID', async () => {
  const config = parse(await readFile(new URL('../config/lens.example.jsonc', import.meta.url), 'utf8'))
  const model = config.providers.openai.models['gpt-5']
  model.catalogMetadata = { source: 'models.dev', sourceProviderId: 'openai', modelId: 'gpt-5', fetchedAt: '2026-01-01T00:00:00Z',
    contentDigest: 'a'.repeat(64), sourceUpdatedAt: null, contextWindowTokens: 120000 }
  const runtime = new ConfigRuntime(process.cwd())
  assert.equal(runtime.validate(JSON.stringify(config)).valid, true)
  assert.notEqual(model.contextWindowTokens, model.catalogMetadata.contextWindowTokens)
  model.catalogMetadata.modelId = 'different-model'
  assert.equal(runtime.validate(JSON.stringify(config)).valid, false)
})
