import assert from 'node:assert/strict'
import console from 'node:console'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { parse } from 'jsonc-parser'
import { AiModelGateway, compileModelRequest, effectivePromptCache } from '../src/runtime/model.ts'
import { resolveProfile } from '../src/runtime/profile.ts'
import { compareCachePrefix } from '../src/runtime/cache.ts'
import { adapterTarget } from '../src/runtime/manifests.ts'
import { Buffer } from 'node:buffer'

const { URL, AbortController, structuredClone } = globalThis
const baseline = parse(await readFile(new URL('../config/lens.example.jsonc', import.meta.url), 'utf8'))
function config(adapter = '@ai-sdk/openai', mode = 'implicit') {
  const value = structuredClone(baseline)
  value.providerPromptCache = { enabled: true, minimumEligiblePrefixTokens: 1, maximumBreakpoints: 4 }
  value.providers.openai.adapter = adapter
  value.providers.openai.promptCache = { mode }
  return value
}
function request(messages = [{ role: 'system', content: 'Stable instructions' }, { role: 'user', content: 'hello' }]) {
  return { model: 'openai/gpt-5', cacheIdentity: 'session:agent', reasoningEffort: null, messages, tools: [], signal: new AbortController().signal }
}

test('effective cache diagnostics use the exact request policy and identify why hints are disabled', () => {
  for (const reason of ['global_disabled', 'profile_disabled', 'route_disabled', 'not_declared', null]) {
    const value = config()
    const provider = value.providers.openai
    const model = provider.models['gpt-5']
    if (reason === 'global_disabled') value.providerPromptCache.enabled = false
    if (reason === 'profile_disabled') { delete value.providerPromptCache; delete model.harnessProfile }
    if (reason === 'route_disabled') provider.promptCache = { mode: 'off' }
    if (reason === 'not_declared') { delete provider.promptCache; delete model.promptCache; model.cacheSupported = false }
    const policy = effectivePromptCache(value, provider, model, resolveProfile(value, model.harnessProfile))
    assert.equal(policy.disabledReason, reason)
    assert.equal(policy.mode, compileModelRequest(request(), value).cachePlan.mode)
    assert.equal(policy.mode === 'off', reason !== null)
  }
})

test('image bytes reach all three Provider protocols after a complete parallel tool group', async t => {
  t.mock.method(console, 'error', () => {})
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jHn0AAAAASUVORK5CYII='
  const image = { projectId: 'p', artifactId: 'a' }
  const artifacts = { store: { getArtifact(project, id) {
    assert.equal(project, 'p'); assert.equal(id, 'a')
    return { sha256: 'fixture-sha', media_type: 'image/png', size_bytes: Buffer.from(png, 'base64').length }
  } }, read: async () => Buffer.from(png, 'base64') }
  const endpoint = await server(t, res => {
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'captured', type: 'invalid_request_error' } }))
  })
  for (const [adapter, mode] of [['@ai-sdk/anthropic', 'anthropic'], ['@ai-sdk/openai', 'openai-explicit'], ['@ai-sdk/openai-compatible', 'implicit']]) {
    const c = config(adapter, mode)
    c.providers.openai.options = { apiKey: 'fixture', baseURL: endpoint.baseURL }
    const r = request([
      { role: 'system', content: 'Base instructions' },
      { role: 'user', content: 'Compare images' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'view_image', arguments: { path: 'one.png' } }, { id: 'b', name: 'view_image', arguments: { path: 'two.png' } }] },
      { role: 'tool', content: '{}', toolCallId: 'a', toolName: 'view_image', images: [image] },
      { role: 'tool', content: '{}', toolCallId: 'b', toolName: 'view_image', images: [image] },
      { role: 'system', content: 'Instructions loaded after the image results' }
    ])
    const compiled = compileModelRequest(r, c)
    assert.deepEqual(compiled.messages.map(m => m.role), ['system', 'user', 'assistant', 'tool', 'tool', 'user', adapter === '@ai-sdk/anthropic' ? 'user' : 'system'])
    assert.ok(!JSON.stringify(compiled).includes(png))
    assert.equal(compiled.messages.at(-2).content[1].image, 'lens-artifact:a')
    const snapshot = JSON.stringify(compiled)
    const gateway = new AiModelGateway({ current: { config: c } }, adapterTarget('node'), artifacts)
    await assert.rejects(async () => { for await (const event of gateway.stream(r, c, compiled)) void event })
    const body = endpoint.body()
    assert.ok(JSON.stringify(body).includes(png), adapter)
    assert.ok(!JSON.stringify(body).includes('lens-artifact:'), adapter)
    assert.equal(JSON.stringify(compiled), snapshot, 'sending must not replace persisted references with bytes')
    if (adapter === '@ai-sdk/anthropic') {
      assert.equal(body.messages.at(-1).content.filter(p => p.type === 'image').length, 2)
      assert.equal(body.messages.at(-1).content.at(-1).text, 'Lens instruction update:\nInstructions loaded after the image results')
    }
    else if (adapter === '@ai-sdk/openai') assert.equal(body.input.at(-2).content.filter(p => p.type === 'input_image').length, 2)
    else assert.equal(body.messages.at(-2).content.filter(p => p.type === 'image_url').length, 2)
  }
})
async function server(t, respond) {
  let captured
  const instance = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    captured = JSON.parse(chunks.join(''))
    respond(res)
  })
  await new Promise(resolve => instance.listen(0, '127.0.0.1', resolve))
  t.after(() => { instance.closeAllConnections(); instance.close() })
  return { baseURL: `http://127.0.0.1:${instance.address().port}/v1`, body: () => captured }
}

test('compiler excludes local annotations and fixes actual tool/schema order', () => {
  const a = request()
  a.tools = [
    { id: 'z', description: 'Z', inputSchema: { type: 'object', properties: { b: { type: 'number' }, a: { type: 'string' } } } },
    { id: 'a', description: 'A', inputSchema: { type: 'object' } }
  ]
  const b = { ...a, messages: a.messages.map(m => ({ ...m, contextItemId: 'different', metadata: { revision: 99, cache_prefix: true } })), tools: [...a.tools].reverse() }
  const first = compileModelRequest(a, config())
  const second = compileModelRequest(b, config())
  assert.deepEqual(first.messages, second.messages)
  assert.deepEqual(first.tools, second.tools)
  assert.equal(first.cachePlan.providerVisibleFingerprint, second.cachePlan.providerVisibleFingerprint)
  assert.deepEqual(first.tools.map(t => t.id), ['a', 'z'])
  assert.deepEqual(Object.keys(first.tools[1].inputSchema.properties), ['a', 'b'])
  assert.ok(!JSON.stringify(first.messages).includes('contextItemId'))
})

test('eligibility uses cumulative prefix tokens and never exceeds configured breakpoint limit', () => {
  const c = config('@ai-sdk/anthropic', 'anthropic')
  c.providerPromptCache.minimumEligiblePrefixTokens = 1000
  const r = request([{ role: 'system', content: '中'.repeat(700) }, { role: 'user', content: '中'.repeat(700) }])
  const compiled = compileModelRequest(r, c)
  assert.deepEqual(compiled.cachePlan.breakpoints, [1])
  c.providerPromptCache.maximumBreakpoints = 0
  assert.deepEqual(compileModelRequest(r, c).cachePlan.breakpoints, [])
})

test('prefix comparison preserves appended system messages and detects earlier message or tool edits', () => {
  const r = request([...request().messages, { role: 'assistant', content: 'old long output' }, { role: 'user', content: 'tail' }])
  const previous = compileModelRequest(r, config()).cachePlan
  const append = compileModelRequest({ ...r, messages: [...r.messages, { role: 'assistant', content: 'new' }] }, config())
  assert.equal(compareCachePrefix({ cache_plan: previous }, append.cachePlan).unchangedPrefixMessages, 4)
  const edit = compileModelRequest({ ...r, messages: r.messages.map((m, i) => i === 2 ? { ...m, content: 'snip' } : m) }, config())
  assert.equal(compareCachePrefix({ cache_plan: previous }, edit.cachePlan).firstChangedMessage, 2)
  const system = compileModelRequest({ ...r, messages: [...r.messages, { role: 'system', content: 'new authority' }] }, config())
  assert.equal(compareCachePrefix({ cache_plan: previous }, system.cachePlan).unchangedPrefixMessages, 4)
  assert.deepEqual(compareCachePrefix({ cache_plan: previous }, system.cachePlan).reasons, ['append'])
  assert.equal(system.messages.at(-1).role, 'system')
  const changedHeader = compileModelRequest({ ...r, messages: r.messages.map((m, i) => i === 0 ? { ...m, content: 'edited initial instructions' } : m) }, config())
  assert.equal(compareCachePrefix({ cache_plan: previous }, changedHeader.cachePlan).unchangedPrefixMessages, 0)
  assert.ok(compareCachePrefix({ cache_plan: previous }, changedHeader.cachePlan).reasons.includes('system_change'))
  const tools = compileModelRequest({ ...r, tools: [{ id: 'new', description: 'new', inputSchema: { type: 'object' } }] }, config())
  assert.equal(compareCachePrefix({ cache_plan: previous }, tools.cachePlan).unchangedPrefixMessages, 0)
  assert.equal(append.providerOptions.openai.promptCacheKey, edit.providerOptions.openai.promptCacheKey)
})

test('late system instructions preserve real HTTP message order and the restored initial header', async t => {
  t.mock.method(console, 'error', () => {})
  const endpoint = await server(t, res => {
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'captured', type: 'invalid_request_error' } }))
  })
  for (const adapter of ['@ai-sdk/anthropic', '@ai-sdk/openai', '@ai-sdk/openai-compatible']) {
    const c = config(adapter)
    c.providers.openai.options = { apiKey: 'fixture', baseURL: endpoint.baseURL }
    const gateway = new AiModelGateway({ current: { config: c } }, adapterTarget('node'))
    const first = request([
      { role: 'system', content: 'Base instructions', contextItemId: 'base' },
      { role: 'system', content: 'Initial task instructions', contextItemId: 'initial' },
      { role: 'user', content: 'Earlier request', contextItemId: 'user' },
      { role: 'assistant', content: 'Earlier answer', contextItemId: 'answer' }
    ])
    const before = compileModelRequest(first, c)
    await assert.rejects(async () => { for await (const event of gateway.stream(first, c, before)) void event })
    const priorBody = endpoint.body()
    const next = { ...first, messages: [...first.messages,
      { role: 'user', content: 'Use the loaded skill', contextItemId: 'next' },
      { role: 'system', content: 'Loaded skill instructions', contextItemId: 'skill', metadata: { purpose: 'skill' } }
    ] }
    const saved = JSON.parse(JSON.stringify({ request: before, preparation: { cache_plan: before.cachePlan } }))
    const after = compileModelRequest(next, c, saved)
    assert.equal(after.cachePlan.baselineRestored, true, adapter)
    assert.deepEqual(after.baseline.messages, before.baseline.messages, adapter)
    assert.equal(after.baseline.messages.length, 2)
    assert.deepEqual(after.cachePlan.historyIds, next.messages.map(m => m.contextItemId))
    assert.deepEqual(after.messages.map(m => m.role), next.messages.map((m, index) =>
      adapter === '@ai-sdk/anthropic' && index >= 2 && m.role === 'system' ? 'user' : m.role))
    assert.equal(compareCachePrefix(saved.preparation, after.cachePlan).unchangedPrefixMessages, first.messages.length)
    await assert.rejects(async () => { for await (const event of gateway.stream(next, c, after)) void event })
    const body = endpoint.body()
    const wire = adapter === '@ai-sdk/openai' ? body.input : body.messages
    const oldWire = adapter === '@ai-sdk/openai' ? priorBody.input : priorBody.messages
    assert.deepEqual(wire.slice(0, oldWire.length), oldWire, adapter)
    const text = message => typeof message.content === 'string' ? message.content : message.content.map(part => part.text).join('')
    if (adapter === '@ai-sdk/anthropic') {
      assert.deepEqual(wire.at(-1).content.map(part => part.text), ['Use the loaded skill', 'Lens instruction update:\nLoaded skill instructions'])
      assert.equal(wire.at(-1).role, 'user')
      assert.deepEqual(body.system, priorBody.system)
    } else {
      assert.equal(text(wire.at(-2)), 'Use the loaded skill', adapter)
      assert.equal(text(wire.at(-1)), 'Loaded skill instructions', adapter)
      assert.ok(['system', 'developer'].includes(wire.at(-1).role), adapter)
    }
  }
  const noHeader = compileModelRequest(request([{ role: 'user', content: 'history' }, { role: 'system', content: 'late instructions' }]), config())
  assert.deepEqual(noHeader.baseline.messages, [])
  assert.deepEqual(noHeader.messages.map(m => m.role), ['user', 'system'])
})

test('Anthropic sends a late first system message as marked user content without hoisting', async t => {
  t.mock.method(console, 'error', () => {})
  const endpoint = await server(t, res => { res.writeHead(400); res.end() })
  const c = config('@ai-sdk/anthropic')
  c.providers.openai.options = { apiKey: 'fixture', baseURL: endpoint.baseURL }
  const r = request([{ role: 'user', content: 'Earlier history' }, { role: 'system', content: 'Late first instructions' }])
  const gateway = new AiModelGateway({ current: { config: c } }, adapterTarget('node'))
  await assert.rejects(async () => { for await (const event of gateway.stream(r)) void event })
  assert.equal(endpoint.body().system, undefined)
  assert.deepEqual(endpoint.body().messages[0].content.map(part => part.text), ['Earlier history', 'Lens instruction update:\nLate first instructions'])
})

test('Provider and Model configuration select explicit modes without guessing model names', () => {
  const c = config()
  c.providers.openai.models['gpt-5'].promptCache = { mode: 'off' }
  assert.equal(compileModelRequest(request(), c).cachePlan.mode, 'off')
  c.providers.openai.models['gpt-5'].promptCache = { mode: 'anthropic' }
  assert.throws(() => compileModelRequest(request(), c), { code: 'CONFIG_INVALID' })
  c.providerPromptCache.enabled = false
  assert.equal(compileModelRequest(request(), c).cachePlan.mode, 'off')
})

test('explicit hints and stable key reach real HTTP requests; none preserves tool schemas', async t => {
  t.mock.method(console, 'error', () => {})
  const endpoint = await server(t, res => {
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'captured', type: 'invalid_request_error' } }))
  })
  for (const [adapter, mode] of [['@ai-sdk/anthropic', 'anthropic'], ['@ai-sdk/openai', 'openai-explicit'], ['@ai-sdk/openai', 'implicit'], ['@ai-sdk/openai-compatible', 'implicit']]) {
    const c = config(adapter, mode)
    c.providers.openai.options = { apiKey: 'fixture', baseURL: endpoint.baseURL }
    const gateway = new AiModelGateway({ current: { config: c } }, adapterTarget('node'))
    const r = request()
    r.tools = [{ id: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: {} } }]
    r.toolChoice = 'none'
    await assert.rejects(async () => { for await (const event of gateway.stream(r)) void event })
    const body = endpoint.body()
    assert.ok(body, adapter)
    assert.equal(body.tools.length, 1, `${adapter} must retain schemas for compaction`)
    if (mode === 'anthropic') {
      assert.deepEqual(body.system[0].cache_control, { type: 'ephemeral', ttl: '5m' })
      assert.deepEqual(body.messages.at(-1).content.at(-1).cache_control, { type: 'ephemeral', ttl: '5m' })
    } else if (adapter === '@ai-sdk/openai') {
      assert.equal(body.prompt_cache_key, 'session:agent')
      if (mode === 'openai-explicit') {
        assert.deepEqual(body.prompt_cache_options, { mode: 'explicit', ttl: '30m' })
        assert.deepEqual(body.input[0].content[0].prompt_cache_breakpoint, { mode: 'explicit' })
        assert.deepEqual(body.input.at(-1).content[0].prompt_cache_breakpoint, { mode: 'explicit' })
        const first = compileModelRequest(r, c)
        const continued = { ...r, messages: [...r.messages, { role: 'assistant', content: 'answer' }, { role: 'user', content: 'continue' }] }
        const next = compileModelRequest(continued, c, { request: first, preparation: { cache_plan: first.cachePlan } })
        await assert.rejects(async () => { for await (const event of gateway.stream(continued, c, next)) void event })
        assert.deepEqual(endpoint.body().input.slice(0, body.input.length), body.input)
        assert.deepEqual(endpoint.body().input.at(-1).content[0].prompt_cache_breakpoint, { mode: 'explicit' })
      } else assert.ok(!JSON.stringify(body).includes('prompt_cache_breakpoint'))
    } else assert.ok(!JSON.stringify(body).includes('cache_control'))
  }
})

test('Anthropic result hints reach the last block of a complete tool exchange', async t => {
  t.mock.method(console, 'error', () => {})
  const endpoint = await server(t, res => {
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'captured', type: 'invalid_request_error' } }))
  })
  const c = config('@ai-sdk/anthropic', 'anthropic')
  c.providers.openai.options = { apiKey: 'fixture', baseURL: endpoint.baseURL }
  const gateway = new AiModelGateway({ current: { config: c } }, adapterTarget('node'))
  const r = request([...request().messages,
    { role: 'assistant', content: '', toolCalls: [{ id: 'c', name: 'echo', arguments: {} }] },
    { role: 'tool', toolCallId: 'c', toolName: 'echo', content: '{"answer":42}' }])
  await assert.rejects(async () => { for await (const event of gateway.stream(r)) void event })
  assert.equal(endpoint.body().messages.at(-1).content.at(-1).cache_control.type, 'ephemeral')
})

test('stream usage preserves DeepSeek cache hits/misses and leaves missing cache usage unknown', async t => {
  for (const [extra, expected] of [
    [{ prompt_cache_hit_tokens: 80, prompt_cache_miss_tokens: 20 }, { cacheReadTokens: 80, uncachedInputTokens: 20 }],
    [{ prompt_tokens_details: { cached_tokens: 60 } }, { cacheReadTokens: 60, uncachedInputTokens: 40 }],
    [{}, {}]
  ]) {
    const endpoint = await server(t, res => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 5, ...extra } })}\n\n`)
      res.end('data: [DONE]\n\n')
    })
    const c = config('@ai-sdk/openai-compatible')
    c.providers.openai.options = { apiKey: 'fixture', baseURL: endpoint.baseURL }
    const gateway = new AiModelGateway({ current: { config: c } }, adapterTarget('node'))
    const events = []
    for await (const event of gateway.stream(request())) events.push(event)
    assert.deepEqual(events.find(e => e.type === 'usage'), { type: 'usage', inputTokens: 100, outputTokens: 5, ...expected })
  }
})


test('OpenAI explicit tool output breakpoints reach HTTP without changing older output representation', async t => {
  t.mock.method(console, 'error', () => {})
  const endpoint = await server(t, res => {
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'captured', type: 'invalid_request_error' } }))
  })
  const c = config('@ai-sdk/openai', 'openai-explicit')
  c.providers.openai.options = { apiKey: 'fixture', baseURL: endpoint.baseURL }
  const r = request([...request().messages,
    { role: 'assistant', content: '', toolCalls: [{ id: 'c', name: 'echo', arguments: {} }] },
    { role: 'tool', toolCallId: 'c', toolName: 'echo', content: '{"answer":42}' }])
  const compiled = compileModelRequest(r, c)
  assert.equal(compiled.messages.at(-1).content[0].output.type, 'content')
  const gateway = new AiModelGateway({ current: { config: c } }, adapterTarget('node'))
  await assert.rejects(async () => { for await (const event of gateway.stream(r)) void event })
  const output = endpoint.body().input.find(item => item.type === 'function_call_output')
  assert.equal(output.output[0].text, '{"answer":42}')
  assert.deepEqual(output.output[0].prompt_cache_breakpoint, { mode: 'explicit' })
})

test('OpenAI caches multimodal input blocks, excludes assistant output and sends the planned TTLs', async t => {
  t.mock.method(console, 'error', () => {})
  const endpoint = await server(t, res => {
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'captured', type: 'invalid_request_error' } }))
  })
  const c = config('@ai-sdk/openai', 'openai-explicit')
  c.providers.openai.options = { apiKey: 'fixture', baseURL: endpoint.baseURL }
  c.providers.openai.promptCache.ttl = '12h'
  const artifacts = { store: { getArtifact: () => ({ media_type: 'image/png', size_bytes: 4 }) }, read: async () => Buffer.from([137, 80, 78, 71]) }
  const gateway = new AiModelGateway({ current: { config: c } }, adapterTarget('node'), artifacts)
  const r = request([
    { role: 'system', content: 'Stable shared instructions' },
    { role: 'user', content: 'Inspect the image', images: [{ projectId: 'p', artifactId: 'image' }] },
    { role: 'assistant', content: 'Earlier answer' }
  ])
  const compiled = compileModelRequest(r, c)
  assert.deepEqual(compiled.cachePlan.breakpoints, [0, 1])
  assert.deepEqual(compiled.cachePlan.ttls, { 0: '12h', 1: '12h' })
  assert.ok(compiled.cachePlan.candidates.some(candidate => candidate.ordinal === 2 && candidate.reason === 'unsupported_block'))
  await assert.rejects(async () => { for await (const event of gateway.stream(r, c, compiled)) void event })
  const body = endpoint.body()
  assert.deepEqual(body.prompt_cache_options, { mode: 'explicit', ttl: '30m' })
  assert.deepEqual(body.input[0].content[0].prompt_cache_breakpoint, { mode: 'explicit', ttl: '12h' })
  assert.equal(body.input[1].content.at(-1).type, 'input_image')
  assert.deepEqual(body.input[1].content.at(-1).prompt_cache_breakpoint, { mode: 'explicit', ttl: '12h' })
  assert.ok(!JSON.stringify(body.input[2]).includes('prompt_cache_breakpoint'))

  r.messages[1].metadata = { providerOptions: { openai: { promptCacheBreakpoint: { mode: 'explicit', ttl: '30m' } } } }
  const mixed = compileModelRequest(r, c)
  assert.deepEqual(mixed.cachePlan.ttls, { 0: '12h', 1: '30m' })
  await assert.rejects(async () => { for await (const event of gateway.stream(r, c, mixed)) void event })
  assert.deepEqual(endpoint.body().input[1].content.at(-1).prompt_cache_breakpoint, { mode: 'explicit' })

  r.messages[1].metadata.providerOptions.openai.promptCacheBreakpoint.ttl = '5m'
  const invalid = compileModelRequest(r, c)
  assert.ok(!invalid.cachePlan.breakpoints.includes(1))
  assert.ok(invalid.cachePlan.candidates.some(candidate => candidate.ordinal === 1 && candidate.reason === 'invalid_user_mark'))
  const { ConfigRuntime } = await import('../src/config/runtime.ts')
  assert.equal(new ConfigRuntime('.').validate(JSON.stringify(c)).valid, true)
  c.providers.openai.adapter = '@ai-sdk/anthropic'
  c.providers.openai.promptCache.mode = 'anthropic'
  assert.equal(new ConfigRuntime('.').validate(JSON.stringify(c)).valid, false)
})

test('semantic cuts and user marks share budget without splitting a parallel tool batch', () => {
  const c = config('@ai-sdk/anthropic', 'anthropic')
  const r = request([
    { role: 'system', content: 'system' },
    { role: 'assistant', content: 'summary', metadata: { purpose: 'compaction', cache_prefix: true } },
    { role: 'user', content: 'task' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'echo', arguments: {} }, { id: 'b', name: 'echo', arguments: {} }] },
    { role: 'tool', content: 'one', toolCallId: 'a', toolName: 'echo', metadata: { cache_prefix: true } },
    { role: 'tool', content: 'two', toolCallId: 'b', toolName: 'echo' },
    { role: 'assistant', content: 'done' }
  ])
  const compiled = compileModelRequest(r, c)
  assert.deepEqual(compiled.cachePlan.breakpoints, [0, 1, 5, 6])
  assert.ok(compiled.cachePlan.candidates.some(x => x.ordinal === 4 && x.kind === 'user_mark' && x.reason === 'inside_tool_group'))
  assert.ok(compiled.cachePlan.candidates.some(x => x.kind === 'user' && x.reason === 'breakpoint_budget'))
  assert.ok(compiled.cachePlan.candidates.some(x => x.kind === 'summary'))
})

test('OpenAI explicit preserves the previous boundary while extending the cacheable tail', () => {
  const c = config('@ai-sdk/openai', 'openai-explicit')
  c.providerPromptCache.minimumEligiblePrefixTokens = 1024
  const initial = request([{ role: 'system', content: 'system' }, { role: 'user', content: '文'.repeat(3000) }])
  const before = compileModelRequest(initial, c)
  assert.deepEqual(before.cachePlan.breakpoints, [1])
  const saved = JSON.parse(JSON.stringify({ request: before, preparation: { cache_plan: before.cachePlan } }))
  const next = { ...initial, messages: [...initial.messages, { role: 'assistant', content: 'answer' }, { role: 'user', content: 'next' }] }
  const after = compileModelRequest(next, c, saved)
  assert.deepEqual(after.cachePlan.breakpoints, [1, 3])
  assert.equal(after.cachePlan.entries[1].prefixDigest, before.cachePlan.entries[1].prefixDigest)
  assert.equal(after.cachePlan.baselineRestored, true)
  for (const maximum of [2, 1, 0]) {
    c.providerPromptCache.maximumBreakpoints = maximum
    const compiled = compileModelRequest(next, c, saved)
    assert.deepEqual(compiled.cachePlan.breakpoints, maximum === 2 ? [1, 3] : maximum === 1 ? [1] : [])
    if (maximum < 2) assert.ok(compiled.cachePlan.candidates.some(x => x.kind === 'tail' && x.reason === 'breakpoint_budget'))
    if (maximum === 0) assert.ok(compiled.cachePlan.candidates.some(x => x.kind === 'previous_prefix' && x.reason === 'breakpoint_budget'))
  }
})

test('OpenAI previous boundaries require matching prefixes and obey current cache settings', () => {
  const c = config('@ai-sdk/openai', 'openai-explicit')
  const initial = request([...request().messages, { role: 'assistant', content: 'answer' }])
  const before = compileModelRequest(initial, c)
  const saved = { preparation: { cache_plan: before.cachePlan } }
  const next = { ...initial, messages: [...initial.messages, { role: 'user', content: 'next' }] }
  const selected = compiled => compiled.cachePlan.candidates.find(x => x.kind === 'previous_prefix')
  assert.equal(selected(compileModelRequest(next, c, saved)).ordinal, 1)
  for (const [index, expected] of [[2, 1], [1, 0], [0, undefined]]) {
    const edited = { ...next, messages: next.messages.map((m, i) => i === index ? { ...m, content: 'edited' } : m) }
    assert.equal(selected(compileModelRequest(edited, c, saved))?.ordinal, expected)
  }
  assert.equal(selected(compileModelRequest({ ...next, cacheIdentity: 'another-agent' }, c, saved)), undefined)
  assert.equal(selected(compileModelRequest({ ...next, tools: [{ id: 'new', description: 'New', inputSchema: { type: 'object' } }] }, c, saved)), undefined)
  const switched = structuredClone(c)
  switched.providers.openai.models['gpt-5'].wireModel = 'another-model'
  assert.equal(selected(compileModelRequest(next, switched, saved)), undefined)
  c.providers.openai.promptCache.positions = ['system']
  assert.equal(selected(compileModelRequest(next, c, saved)).reason, 'unsupported_position')
  delete c.providers.openai.promptCache.positions
  c.providerPromptCache.minimumEligiblePrefixTokens = 100000
  assert.equal(selected(compileModelRequest(next, c, saved)).reason, 'below_minimum')
})

test('manual cache marks take precedence over previous and moving boundaries', () => {
  const c = config('@ai-sdk/openai', 'openai-explicit')
  const initial = request([...request().messages, { role: 'assistant', content: 'answer' }])
  const before = compileModelRequest(initial, c)
  const saved = { preparation: { cache_plan: before.cachePlan } }
  c.providerPromptCache.maximumBreakpoints = 1
  const next = { ...initial, messages: [...initial.messages, { role: 'user', content: 'next' }] }
  next.messages[1] = { ...next.messages[1], metadata: { cache_prefix: true } }
  assert.deepEqual(compileModelRequest(next, c, saved).cachePlan.breakpoints, [1])
  c.providerPromptCache.maximumBreakpoints = 0
  assert.deepEqual(compileModelRequest(next, c, saved).cachePlan.breakpoints, [])
  c.providerPromptCache.maximumBreakpoints = 1
  next.messages[1].metadata = { providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } } }
  const invalid = compileModelRequest(next, c, saved)
  assert.deepEqual(invalid.cachePlan.breakpoints, [3])
  assert.ok(invalid.cachePlan.candidates.some(x => x.kind === 'user_mark' && x.reason === 'user_mark_provider_mismatch'))
})

test('automatic cache boundaries preserve tools and stable system layers before dynamic history', () => {
  const r = request([
    { role: 'system', content: 'stable base instructions' },
    { role: 'system', content: 'project instructions' },
    { role: 'user', content: 'task' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'c', name: 'echo', arguments: {} }] },
    { role: 'tool', content: 'result', toolCallId: 'c', toolName: 'echo' },
    { role: 'assistant', content: 'answer' }
  ])
  r.tools = [{ id: 'echo', description: 'Echo', inputSchema: { type: 'object' } }]
  for (const [adapter, mode, points] of [
    ['@ai-sdk/anthropic', 'anthropic', [-1, 0, 1, 5]],
    ['@ai-sdk/openai', 'openai-explicit', [0, 1, 2, 4]]
  ]) {
    const c = config(adapter, mode)
    const first = compileModelRequest(r, c)
    assert.deepEqual(first.cachePlan.breakpoints, points)
    const edited = { ...r, messages: r.messages.map((m, i) => i === 1 ? { ...m, content: 'updated project instructions' } : m) }
    const next = compileModelRequest(edited, c, { preparation: { cache_plan: first.cachePlan } })
    assert.ok(next.cachePlan.breakpoints.includes(0))
    assert.deepEqual(next.messages[0], first.messages[0])
    assert.equal(next.cachePlan.entries[0].prefixDigest, first.cachePlan.entries[0].prefixDigest)
    assert.notEqual(next.cachePlan.entries[1].prefixDigest, first.cachePlan.entries[1].prefixDigest)
  }
})

test('OpenAI can reuse a compactor boundary independently of the restored agent baseline', () => {
  const c = config('@ai-sdk/openai', 'openai-explicit')
  const initial = request()
  const agent = compileModelRequest(initial, c)
  const compactor = compileModelRequest({ ...initial, toolChoice: 'none', messages: [...initial.messages, { role: 'user', content: 'summarize' }] }, c,
    { request: agent, preparation: { cache_plan: agent.cachePlan } })
  const previous = JSON.parse(JSON.stringify({ request: agent, preparation: { cache_plan: compactor.cachePlan } }))
  const next = compileModelRequest({ ...initial, messages: [...initial.messages, { role: 'assistant', content: 'answer' }, { role: 'user', content: 'next' }] }, c, previous)
  assert.equal(next.cachePlan.baselineRestored, true)
  assert.ok(next.cachePlan.candidates.some(x => x.kind === 'previous_prefix' && x.ordinal === 1 && x.status === 'applied'))
  const compacted = compileModelRequest(request([initial.messages[0], { role: 'assistant', content: 'summary' }, { role: 'user', content: 'next' }]), c, previous)
  assert.ok(!compacted.cachePlan.candidates.some(x => x.kind === 'previous_prefix' && x.ordinal > 0))
})

test('Anthropic counts parallel tool runs once and anchors the previous prefix at 20 positions', () => {
  const c = config('@ai-sdk/anthropic', 'anthropic')
  c.providerPromptCache.maximumBreakpoints = 2
  const base = request()
  const before = compileModelRequest(base, c)
  const calls = Array.from({ length: 25 }, (_, i) => ({ id: `call${i}`, name: 'echo', arguments: {} }))
  const parallel = { ...base, messages: [...base.messages,
    { role: 'assistant', content: '', toolCalls: calls },
    ...calls.map(call => ({ role: 'tool', content: 'result', toolCallId: call.id, toolName: call.name }))] }
  const grouped = compileModelRequest(parallel, c, { preparation: { cache_plan: before.cachePlan } })
  assert.equal(grouped.cachePlan.entries.at(-1).blocks - before.cachePlan.entries.at(-1).blocks, 2)
  assert.ok(!grouped.cachePlan.candidates.some(x => x.kind === 'lookback_anchor'))
  const next = { ...parallel, messages: [...parallel.messages, ...Array.from({ length: 18 }, (_, i) => ({ role: 'user', content: `follow-up ${i}` }))] }
  const after = compileModelRequest(next, c, { request: before, preparation: { cache_plan: before.cachePlan } })
  assert.deepEqual(after.cachePlan.breakpoints, [1, next.messages.length - 1])
  assert.ok(after.cachePlan.candidates.some(x => x.kind === 'lookback_anchor' && x.ordinal === 1 && x.status === 'applied'))
  assert.equal(after.cachePlan.entries.at(-1).blocks - before.cachePlan.entries.at(-1).blocks, 20)
  c.providerPromptCache.maximumBreakpoints = 1
  const limited = compileModelRequest(next, c, { preparation: { cache_plan: before.cachePlan } })
  assert.deepEqual(limited.cachePlan.breakpoints, [1])
})

test('user TTLs are honored in legal order and incompatible marks get explicit reasons', () => {
  const c = config('@ai-sdk/anthropic', 'anthropic')
  const r = request([
    { role: 'system', content: 'system' },
    { role: 'user', content: 'task', metadata: { providerOptions: { anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } } } } },
    { role: 'assistant', content: 'answer' }
  ])
  const compiled = compileModelRequest(r, c)
  assert.equal(compiled.messages[0].providerOptions.anthropic.cacheControl.ttl, '1h')
  assert.equal(compiled.messages[1].content[0].providerOptions.anthropic.cacheControl.ttl, '1h')
  assert.equal(compiled.messages[2].content[0].providerOptions.anthropic.cacheControl.ttl, '5m')
  const mismatch = compileModelRequest(r, config('@ai-sdk/openai', 'openai-explicit'))
  assert.ok(mismatch.cachePlan.candidates.some(x => x.kind === 'user_mark' && x.reason === 'user_mark_provider_mismatch'))
  c.providers.openai.promptCache.positions = ['system']
  const restricted = compileModelRequest(r, c)
  assert.deepEqual(restricted.cachePlan.breakpoints, [0])
  assert.ok(restricted.cachePlan.candidates.some(x => x.reason === 'unsupported_position'))
})

test('Anthropic tool-only baseline cache hint reaches actual HTTP', async t => {
  t.mock.method(console, 'error', () => {})
  const endpoint = await server(t, res => {
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'captured', type: 'invalid_request_error' } }))
  })
  const c = config('@ai-sdk/anthropic', 'anthropic')
  c.providers.openai.options = { apiKey: 'fixture', baseURL: endpoint.baseURL }
  c.providers.openai.promptCache.positions = ['tool']
  const r = request()
  r.tools = [{ id: 'echo', description: 'Echo', inputSchema: { type: 'object' } }]
  const gateway = new AiModelGateway({ current: { config: c } }, adapterTarget('node'))
  await assert.rejects(async () => { for await (const event of gateway.stream(r)) void event })
  assert.equal(endpoint.body().tools[0].cache_control.type, 'ephemeral')
  assert.equal(endpoint.body().system[0].cache_control, undefined)
})

test('serialized baseline restoration produces identical Provider HTTP bodies', async t => {
  t.mock.method(console, 'error', () => {})
  const endpoint = await server(t, res => {
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'captured', type: 'invalid_request_error' } }))
  })
  for (const [adapter, mode] of [['@ai-sdk/anthropic', 'anthropic'], ['@ai-sdk/openai', 'openai-explicit'], ['@ai-sdk/openai-compatible', 'implicit']]) {
    const c = config(adapter, mode)
    c.providers.openai.options = { apiKey: 'fixture', baseURL: endpoint.baseURL }
    const r = request()
    const first = compileModelRequest(r, c)
    const saved = JSON.parse(JSON.stringify({ request: first, preparation: { cache_plan: first.cachePlan } }))
    const restored = compileModelRequest(r, c, saved)
    assert.equal(restored.cachePlan.baselineRestored, true)
    assert.strictEqual(restored.baseline, saved.request.baseline)
    const gateway = new AiModelGateway({ current: { config: c } }, adapterTarget('node'))
    await assert.rejects(async () => { for await (const event of gateway.stream(r, c, first)) void event })
    const before = endpoint.body()
    await assert.rejects(async () => { for await (const event of gateway.stream(r, c, restored)) void event })
    assert.deepEqual(endpoint.body(), before)
    const changed = compileModelRequest({ ...r, messages: r.messages.map(m => m.role === 'system' ? { ...m, content: 'new authority' } : m) }, c, saved)
    assert.equal(changed.cachePlan.baselineRestored, false)
  }
})

test('diagnostics distinguish Snip, Compact, schema, route and model changes', () => {
  const c = config()
  const r = request([{ role: 'system', content: 'system' }, { role: 'user', content: 'history', contextItemId: 'old' }])
  const before = compileModelRequest(r, c)
  const compare = (next, cfg = c) => compareCachePrefix({ cache_plan: before.cachePlan }, compileModelRequest(next, cfg).cachePlan)
  assert.ok(compare({ ...r, messages: [r.messages[0], { ...r.messages[1], content: 'snipped', metadata: { snipped: true } }] }).reasons.includes('snip'))
  assert.ok(compare({ ...r, messages: [r.messages[0], { role: 'assistant', content: 'summary', contextItemId: 'summary', metadata: { purpose: 'compaction' } }] }).reasons.includes('compact'))
  assert.ok(compare({ ...r, tools: [{ id: 'new', description: 'New', inputSchema: { type: 'object' } }] }).reasons.includes('tool_schema_change'))
  const switched = structuredClone(c)
  switched.providers.openai.models.other = { contextWindowTokens: 100000 }
  assert.ok(compare({ ...r, model: 'openai/other' }, switched).reasons.includes('model_switch'))
  assert.equal(compare({ ...r, model: 'openai/other' }, switched).unchangedPrefixTokens, 0)
  switched.providers.openai.options.baseURL = 'http://127.0.0.1:1234'
  assert.ok(compare(r, switched).reasons.includes('route_change'))
  assert.equal(compare(r, switched).unchangedPrefixTokens, 0)
})

test('OpenAI and Anthropic SSE retain real cache accounting and distinguish omitted fields from zero', async t => {
  for (const adapter of ['@ai-sdk/openai', '@ai-sdk/anthropic']) {
    for (const reported of [false, true]) {
      const endpoint = await server(t, res => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const emit = event => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
        if (adapter === '@ai-sdk/openai') {
          emit({ type: 'response.completed', response: { usage: { input_tokens: 100, output_tokens: 5,
            ...(reported ? { input_tokens_details: { cached_tokens: 70, cache_write_tokens: 10 } } : {}) } } })
        } else {
          emit({ type: 'message_start', message: { id: 'fixture', model: 'fixture', role: 'assistant', usage: { input_tokens: 20,
            ...(reported ? { cache_read_input_tokens: 70, cache_creation_input_tokens: 10 } : {}) } } })
          emit({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } })
          emit({ type: 'message_stop' })
        }
        res.end()
      })
      const c = config(adapter, adapter === '@ai-sdk/anthropic' ? 'anthropic' : 'implicit')
      c.providers.openai.options = { apiKey: 'fixture', baseURL: endpoint.baseURL }
      const gateway = new AiModelGateway({ current: { config: c } }, adapterTarget('node'))
      const events = []
      for await (const event of gateway.stream(request())) events.push(event)
      const usage = events.find(e => e.type === 'usage')
      assert.equal(usage.cacheReadTokens, reported ? 70 : undefined, adapter)
      assert.equal(usage.cacheWriteTokens, reported ? 10 : undefined, adapter)
      assert.equal(usage.uncachedInputTokens, reported || adapter === '@ai-sdk/anthropic' ? 20 : undefined, adapter)
      assert.equal(usage.inputTokens, reported || adapter === '@ai-sdk/openai' ? 100 : 20)
    }
  }
})


test('active profile cache controls remain effective and are not warned as unsupported', async () => {
  const { ConfigRuntime } = await import('../src/config/runtime.ts')
  const { resolveProfile } = await import('../src/runtime/profile.ts')
  const c = config('@ai-sdk/anthropic', 'anthropic')
  delete c.providerPromptCache
  const profile = structuredClone(resolveProfile(c).value)
  c.modelHarnessProfiles = { fixture: profile }
  c.providers.openai.models['gpt-5'].harnessProfile = 'fixture'
  profile.cache.enabledByDefault = true
  profile.cache.minimumEligiblePrefixTokens = 1
  profile.cache.maximumBreakpoints = 1
  const validation = new ConfigRuntime('.').validate(JSON.stringify(c))
  assert.equal(validation.valid, true)
  const warnings = validation.warnings.filter(warning => warning.path.startsWith('/modelHarnessProfiles/fixture/cache'))
  assert.deepEqual(warnings.map(warning => warning.path), ['/modelHarnessProfiles/fixture/cache/segmentStability'])
  assert.equal(compileModelRequest(request(), c).cachePlan.breakpoints.length, 1)
  profile.cache.maximumBreakpoints = 0
  assert.deepEqual(compileModelRequest(request(), c).cachePlan.breakpoints, [])
  profile.cache.maximumBreakpoints = 1
  profile.cache.minimumEligiblePrefixTokens = 100000
  assert.deepEqual(compileModelRequest(request(), c).cachePlan.breakpoints, [])
  profile.cache.minimumEligiblePrefixTokens = 1
  profile.cache.enabledByDefault = false
  assert.equal(compileModelRequest(request(), c).cachePlan.mode, 'off')
})
