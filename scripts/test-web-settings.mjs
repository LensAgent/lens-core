import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { parse } from 'jsonc-parser'
import { ConfigRuntime } from '../src/config/runtime.ts'
import { CapabilityRegistry } from '../src/runtime/capabilities.ts'
import { adapterTarget } from '../src/runtime/manifests.ts'
import { webCapabilities } from '../src/adapters/web.ts'
import { authorizeNativeSearch, resolveWebSearch } from '../src/runtime/web-settings.ts'

const { URL, structuredClone, AbortController } = globalThis
const baseline = parse(readFileSync(new URL('../config/lens.example.jsonc', import.meta.url), 'utf8'))

test('four search modes preserve independent paths and require declared native support', () => {
  for (const supported of [false, true]) for (const mode of ['none', 'native', 'standalone', 'both']) {
    const config = structuredClone(baseline)
    config.web = { search: { mode } }
    config.providers.openai.models['gpt-5'].nativeWebSearch = supported
    const actual = resolveWebSearch(config, 'openai/gpt-5')
    assert.equal(actual.standalone_enabled, mode === 'standalone' || mode === 'both')
    assert.equal(actual.native_enabled, supported && (mode === 'native' || mode === 'both'))
    assert.equal(actual.unavailable_reason !== null, !supported && (mode === 'native' || mode === 'both'))
  }
  assert.equal(resolveWebSearch(baseline, 'openai/gpt-5').mode, 'standalone')
})

test('native requests require external access before send and never fall back to standalone', () => {
  const config = structuredClone(baseline)
  config.web = { search: { mode: 'native' } }
  assert.throws(() => authorizeNativeSearch(config, 'openai/gpt-5', 'external'), { code: 'WEB_NATIVE_UNAVAILABLE' })
  config.providers.openai.models['gpt-5'].nativeWebSearch = true
  for (const policy of [undefined, 'ask', 'auto_approve', 'read_only', 'workspace_write']) {
    assert.throws(() => authorizeNativeSearch(config, 'openai/gpt-5', policy), { code: 'WEB_NATIVE_PERMISSION_REQUIRED' })
  }
  for (const policy of ['external', 'full_access']) assert.equal(authorizeNativeSearch(config, 'openai/gpt-5', policy), true)
})

test('hot changes hide disabled tools and reject previously discovered direct or PTC invocations', async () => {
  const config = structuredClone(baseline)
  const registry = new CapabilityRegistry(adapterTarget('node'))
  for (const capability of webCapabilities(() => config)) registry.register(capability)
  assert.equal(registry.search('web').length, 2)
  config.web = { search: { mode: 'native' }, fetch: { enabled: false } }
  assert.equal(registry.list().length, 0)
  assert.equal(registry.catalog().length, 0)
  assert.equal(registry.search('web').length, 0)
  for (const [capabilityId, args] of [['web_search', { query: 'test' }], ['web_fetch', { url: 'https://example.com' }]]) {
    assert.throws(() => registry.effect(capabilityId, args), { code: 'CAPABILITY_DISABLED' })
    await assert.rejects(registry.execute({ capabilityId, arguments: args, signal: new AbortController().signal }), { code: 'CAPABILITY_DISABLED' })
  }
  config.web.search.mode = 'both'
  assert.deepEqual(registry.list().map(tool => tool.id), ['web_search'])
  config.web.fetch.enabled = true
  assert.equal(registry.list().length, 2)
})

test('configuration validates backend contracts and exposes incomplete native modes', () => {
  const runtime = new ConfigRuntime('.')
  const config = structuredClone(baseline)
  config.web = { search: { mode: 'both', standalone: { backend: 'exa' } } }
  const result = runtime.validate(JSON.stringify(config))
  assert.equal(result.valid, true)
  assert.ok(result.warnings.some(warning => warning.code === 'WEB_NATIVE_UNAVAILABLE'))
  config.web.search.standalone.backend = 'native-model'
  assert.equal(runtime.validate(JSON.stringify(config)).valid, false)
})
