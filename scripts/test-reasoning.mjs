import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parse } from 'jsonc-parser'
import { AiModelGateway, compileModelRequest, estimateModelMessages, messageBudgetRoute } from '../src/runtime/model.ts'
import { estimateRequest } from '../src/runtime/tokenizer.ts'
import { adapterTarget } from '../src/runtime/manifests.ts'
import { resolveProfile } from '../src/runtime/profile.ts'
import { ConfigRuntime } from '../src/config/runtime.ts'
import { openDatabase } from '../src/store/database.ts'
import { Store } from '../src/store/store.ts'
import { EventBus } from '../src/runtime/events.ts'
import { ContextEngine } from '../src/runtime/context.ts'
import { AgentRuntime } from '../src/runtime/agent.ts'
import { CapabilityRegistry } from '../src/runtime/capabilities.ts'
import { KernelAdapter, kernelCapabilities } from '../src/runtime/kernel-capabilities.ts'
import { Scheduler } from '../src/runtime/scheduler.ts'
import { CallRuntime } from '../src/runtime/calls.ts'
import { compactionRange } from '../src/runtime/compaction.ts'
import { webCapabilities } from '../src/adapters/web.ts'
import { authorityAllows } from '../src/contracts/authorization.ts'

const { URL, AbortController, structuredClone } = globalThis
const baseline = parse(await readFile(new URL('../config/lens.example.jsonc', import.meta.url), 'utf8'))
const blocks = [
  { type: 'thinking', thinking: 'first thought', signature: 'opaque-signature-1' },
  { type: 'text', text: 'before tool' },
  { type: 'thinking', thinking: '', signature: 'opaque-empty-signature' },
  { type: 'redacted_thinking', data: 'opaque-redacted-data' },
  { type: 'tool_use', id: 'call-1', name: 'system_echo', input: { value: 'echo' } }
]

function anthropic(res, content, stop = 'end_turn') {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const send = value => res.write(`event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`)
  send({ type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: 'claude-fixture', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 } } })
  for (const [index, block] of content.entries()) {
    if (block.type === 'thinking') {
      send({ type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '' } })
      if (block.thinking) send({ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: block.thinking } })
      send({ type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: block.signature } })
    } else if (block.type === 'tool_use' || block.type === 'server_tool_use') {
      send({ type: 'content_block_start', index, content_block: { ...block, input: {} } })
      send({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } })
    } else if (block.type === 'text') {
      send({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } })
      send({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } })
    } else send({ type: 'content_block_start', index, content_block: block })
    send({ type: 'content_block_stop', index })
  }
  if (stop !== null) {
    send({ type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 10 } })
    send({ type: 'message_stop' })
  }
  res.end()
}

async function endpoint(t, respond) {
  const requests = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    requests.push(JSON.parse(chunks.join('')))
    respond(res, requests.length)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  return { requests, baseURL: `http://127.0.0.1:${server.address().port}/v1` }
}

function config(baseURL, adapter = '@ai-sdk/anthropic') {
  const c = structuredClone(baseline)
  c.providers.openai.adapter = adapter
  c.providers.openai.options = { apiKey: 'fixture', baseURL }
  c.providers.openai.models['gpt-5'].wireModel = adapter === '@ai-sdk/anthropic' ? 'claude-fixture' : 'gpt-5'
  c.providerPromptCache = { enabled: true, minimumEligiblePrefixTokens: 1, maximumBreakpoints: 4 }
  c.providers.openai.promptCache = { mode: adapter === '@ai-sdk/anthropic' ? 'anthropic' : 'off' }
  c.roles.agent.providerRouting = { retryMaxAttempts: 1, fallback: [] }
  return c
}

function request(messages = [{ role: 'user', content: 'test' }]) {
  return { model: 'openai/gpt-5', messages, tools: [{ id: 'system_echo', description: 'echo', inputSchema: { type: 'object' } }], reasoningEffort: null, signal: new AbortController().signal }
}

async function fixture(t, c, web = false) {
  const root = await mkdtemp(join(tmpdir(), 'lens-reasoning-'))
  const events = new EventBus('reasoning-test', { maxBufferedEvents: 100, maxBufferedBytes: 1000000 }, () => 0)
  let store = new Store(openDatabase(root, 'test.db'), events)
  const project = store.createProject('test', [root])
  const task = store.createTask(project.id, 'test')
  const session = store.createSession(project.id, task.id, 'test')
  const createAgent = () => store.createAgent(project.id, { taskId: task.id, sessionId: session.id, name: 'test', model: 'openai/gpt-5', modelReasoningEffort: 'high', policyPreset: 'Read', capabilities: { system_echo: 'read_only', ...(web ? { web_search: 'external' } : {}) }, loadedCapabilities: ['system_echo', ...(web ? ['web_search'] : [])] })
  const agent = createAgent()
  const registry = new CapabilityRegistry(adapterTarget('node'))
  let runtime
  function start(gateway = new AiModelGateway({ current: { config: c } }, adapterTarget('node')), authorize) {
    const kernel = new KernelAdapter(store, registry, {}, () => {}, async () => ({}), async () => ({}))
    if (registry.list().length === 0) {
      for (const capability of kernelCapabilities(kernel)) registry.register(capability)
      if (web) for (const capability of webCapabilities(() => c)) registry.register(capability)
    }
    const calls = new CallRuntime(store, registry, new Scheduler({ instanceMax: 2, perStepMax: 2, perAdapterMax: 2 }), { save: async () => [] }, events)
    runtime = new AgentRuntime(store, { current: { config: c, digest: 'test' } }, new ContextEngine(store, registry), gateway, registry, calls, {}, events, undefined, authorize)
    return runtime
  }
  t.after(async () => { await runtime?.close(); await store.close(); await rm(root, { recursive: true, force: true }) })
  return {
    get store() { return store }, project, agent, createAgent, start,
    prepare(target = agent) { return new ContextEngine(store, registry).prepare(project.id, target.id, c, 100000, resolveProfile(c)) },
    async reopen() { await runtime?.close(); await store.close(); store = new Store(openDatabase(root, 'test.db'), events) }
  }
}

test('the context budget charges replayable text, reasoning and call arguments once on the selected route', () => {
  const c = structuredClone(baseline)
  c.providers.openai.promptCache = { mode: 'off' }
  const model = 'openai/gpt-5'
  const target = messageBudgetRoute(c, model)
  const text = '任务进度'.repeat(1000)
  const input = { value: '证据'.repeat(500) }
  const response = { route: target.route, content: [{ type: 'text', text },
    { type: 'reasoning', text: 'state', providerOptions: { openai: { reasoningEncryptedContent: 'opaque' } } },
    { type: 'tool-call', toolCallId: 'call', toolName: 'echo', input }] }
  const messages = [{ role: 'user', content: 'go' }, { role: 'assistant', content: text, response,
    contextItemId: 'local-id', metadata: { diagnostic: text }, toolCalls: [{ id: 'call', name: 'echo', arguments: input }] },
  { role: 'tool', toolName: 'echo', toolCallId: 'call', content: 'ok' }]
  const compiled = compileModelRequest(request(messages), c)
  const expected = estimateRequest({ messages: compiled.messages })
  assert.deepEqual(estimateModelMessages(messages, target), expected)
  assert.deepEqual(estimateModelMessages(JSON.parse(JSON.stringify(messages)), target), expected)
  const fallback = { route: 'different', adapter: target.adapter }
  const textReplay = [{ role: 'assistant', content: text, response: { ...response, content: [{ type: 'text', text }] } }]
  assert.deepEqual(estimateModelMessages(textReplay, fallback), estimateRequest({ messages: [{ role: 'assistant', content: text }] }))
})

async function run(f, runtime, text = 'test', authorization) {
  const queued = f.store.enqueueMessage(f.project.id, f.agent.id, text, undefined,
    authorization === undefined ? undefined : { clientId: authorization.clientId, key: text, operation: 'message', digest: text, authorization })
  runtime.wake(f.project.id, f.agent.id)
  for (let i = 0; i < 400; i++) {
    const state = f.store.getRun(f.project.id, queued.run.id)
    if (state.state === 'TERMINAL') return state
    await delay(10)
  }
  assert.fail('Agent run timed out')
}

test('Anthropic reasoning, empty thinking and redaction survive Agent/Store/Context, tool continuation and restart', async t => {
  const api = await endpoint(t, (res, count) => anthropic(res, count === 1 ? blocks : [{ type: 'text', text: 'done' }], count === 1 ? 'tool_use' : 'end_turn'))
  const c = config(api.baseURL)
  const f = await fixture(t, c)
  assert.equal((await run(f, f.start())).outcome, 'success')
  assert.equal(api.requests.length, 2)
  const sent = api.requests[1].messages.find(m => m.role === 'assistant').content
  assert.deepEqual(sent.map(part => { const value = { ...part }; delete value.cache_control; return value }), blocks)
  const before = f.prepare().messages.find(m => m.toolCalls)
  assert.equal(before.response.content[2].text, '')
  assert.equal(before.response.content[3].providerOptions.anthropic.redactedData, blocks[3].data)
  assert.equal(before.content, 'before tool')
  assert.ok(!before.metadata.model_response, 'protocol data must not be counted twice in Context')
  const batch = f.store.contextSource(f.project.id, f.agent.id).items.find(i => i.kind === 'tool_calls')
  f.store.updateContextItem(f.project.id, batch.id, batch.revision, JSON.stringify([{ id: 'call-1', name: 'system_echo', arguments: { value: 'edited' } }]))
  const edited = f.prepare().messages.find(m => m.toolCalls)
  assert.deepEqual(edited.response.content.at(-1).input, { value: 'edited' })
  assert.deepEqual(edited.response.content.slice(0, -1), before.response.content.slice(0, -1))
  await f.reopen()
  assert.deepEqual(f.prepare().messages.find(m => m.toolCalls).response, edited.response)
  const target = f.createAgent()
  const items = f.store.contextSource(f.project.id, f.agent.id).items
  f.store.forkContext(f.project.id, f.agent.id, target.id, Math.max(...items.map(i => i.ordinal)))
  assert.deepEqual(f.prepare(target).messages.find(m => m.toolCalls).response, edited.response)
  assert.equal((await run(f, f.start(), 'continue after restart')).outcome, 'success')
  assert.equal(api.requests[2].messages.find(m => m.role === 'assistant').content[0].signature, blocks[0].signature)
})

test('incomplete SSE never commits reasoning, text or tool calls to Agent history', async t => {
  for (const stop of [null, 'max_tokens']) {
    const api = await endpoint(t, res => anthropic(res, blocks, stop))
    const f = await fixture(t, config(api.baseURL))
    const outcome = await run(f, f.start())
    assert.equal(outcome.outcome, 'failed')
    assert.equal(outcome.error_code, 'MODEL_RESPONSE_INCOMPLETE')
    assert.equal(f.prepare().messages.filter(m => m.role === 'assistant').length, 0)
  }
})

test('required and forbidden Profiles and incompatible routes fail explicitly before sending', async t => {
  const api = await endpoint(t, res => anthropic(res, blocks, 'tool_use'))
  const c = config(api.baseURL)
  const gateway = new AiModelGateway({ current: { config: c } }, adapterTarget('node'))
  const events = await Array.fromAsync(gateway.stream(request()))
  const response = events.find(e => e.type === 'response').response
  const messages = [{ role: 'assistant', content: 'before tool', response, toolCalls: [{ id: 'call-1', name: 'system_echo', arguments: { value: 'echo' } }] }, { role: 'tool', toolCallId: 'call-1', toolName: 'system_echo', content: '{}' }]
  const other = structuredClone(c)
  other.providers.openai.models['gpt-5'].wireModel = 'different-model'
  assert.throws(() => compileModelRequest(request(messages), other), { code: 'MODEL_REASONING_STATE_INCOMPATIBLE' })
  c.modelHarnessProfiles = { strict: structuredClone(resolveProfile(c).value) }
  c.providers.openai.models['gpt-5'].harnessProfile = 'strict'
  c.modelHarnessProfiles.strict.semantics.reasoningStateRoundTrip = 'required'
  assert.doesNotThrow(() => compileModelRequest(request(messages), c))
  assert.throws(() => compileModelRequest(request(messages.map(m => { const value = { ...m }; delete value.response; return value })), c), { code: 'MODEL_REASONING_STATE_MISSING' })
  c.modelHarnessProfiles.strict.semantics.reasoningStateRoundTrip = 'forbidden'
  assert.throws(() => compileModelRequest(request(messages), c), { code: 'MODEL_REASONING_STATE_FORBIDDEN' })
  c.modelHarnessProfiles.strict.semantics.reasoningStateRoundTrip = 'required'
  c.providers.openai.adapter = '@ai-sdk/openai-compatible'
  c.providers.openai.promptCache.mode = 'off'
  assert.throws(() => compileModelRequest(request(), c), { code: 'MODEL_REASONING_UNSUPPORTED' })
  assert.equal(new ConfigRuntime('.').validate(JSON.stringify(c)).valid, false)
  assert.equal(api.requests.length, 1)
})

test('Compact cannot split reasoning from its tool exchange', async t => {
  const api = await endpoint(t, (res, count) => anthropic(res, count === 1 ? blocks : [{ type: 'text', text: 'tail'.repeat(10000) }], count === 1 ? 'tool_use' : 'end_turn'))
  const f = await fixture(t, config(api.baseURL))
  assert.equal((await run(f, f.start())).outcome, 'success')
  const prepared = f.prepare()
  const range = compactionRange(prepared)
  const batch = prepared.messages.find(m => m.toolCalls)
  const result = prepared.messages.find(m => m.role === 'tool')
  assert.ok(range.ids.includes(batch.contextItemId))
  assert.ok(range.ids.includes(result.contextItemId))
  assert.deepEqual(range.messages.find(m => m.toolCalls).response, batch.response)
})

test('OpenAI encrypted reasoning with multiple summaries reaches the next wire request and survives restart', async t => {
  const api = await endpoint(t, (res, count) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = value => res.write(`data: ${JSON.stringify(value)}\n\n`)
    if (count === 1) {
      send({ type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_fixture' } })
      for (const [summary_index, delta] of ['first summary', 'second summary'].entries()) {
        send({ type: 'response.reasoning_summary_part.added', item_id: 'rs_fixture', summary_index })
        send({ type: 'response.reasoning_summary_text.delta', item_id: 'rs_fixture', summary_index, delta })
        send({ type: 'response.reasoning_summary_part.done', item_id: 'rs_fixture', summary_index })
      }
      send({ type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_fixture', encrypted_content: 'opaque-ciphertext' } })
      const call = { type: 'function_call', id: 'fc_fixture', call_id: 'call-1', name: 'system_echo', arguments: '{}' }
      send({ type: 'response.output_item.added', output_index: 1, item: call })
      send({ type: 'response.output_item.done', output_index: 1, item: { ...call, status: 'completed' } })
    } else {
      send({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_fixture' } })
      send({ type: 'response.output_text.delta', item_id: 'msg_fixture', output_index: 0, content_index: 0, delta: 'done' })
      send({ type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_fixture' } })
    }
    send({ type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 5 } } })
    res.end()
  })
  const f = await fixture(t, config(api.baseURL, '@ai-sdk/openai'))
  assert.equal((await run(f, f.start())).outcome, 'success')
  assert.equal(api.requests[0].store, false)
  assert.ok(api.requests[0].include.includes('reasoning.encrypted_content'))
  const reasoning = api.requests[1].input.find(item => item.type === 'reasoning')
  assert.deepEqual(reasoning, { type: 'reasoning', id: 'rs_fixture', encrypted_content: 'opaque-ciphertext', summary: [
    { type: 'summary_text', text: 'first summary' }, { type: 'summary_text', text: 'second summary' }
  ] })
  await f.reopen()
  assert.equal((await run(f, f.start(), 'continue')).outcome, 'success')
  assert.deepEqual(api.requests[2].input.find(item => item.type === 'reasoning'), reasoning)
})

test('Google tool calls retain thought signatures through Agent continuation and restart', async t => {
  const api = await endpoint(t, (res, count) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const parts = count === 1
      ? [{ text: 'thinking', thought: true }, { functionCall: { name: 'system_echo', args: { value: 'echo' } }, thoughtSignature: 'opaque-google-signature' }]
      : [{ text: 'done' }]
    res.write(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, cachedContentTokenCount: 2, totalTokenCount: 15 } })}\n\n`)
    res.end()
  })
  const c = config(api.baseURL, '@ai-sdk/google')
  c.providers.openai.models['gpt-5'].wireModel = 'gemini-3-flash'
  c.modelHarnessProfiles = { strict: structuredClone(resolveProfile(c).value) }
  c.modelHarnessProfiles.strict.semantics.reasoningStateRoundTrip = 'required'
  c.providers.openai.models['gpt-5'].harnessProfile = 'strict'
  assert.equal(new ConfigRuntime('.').validate(JSON.stringify(c)).valid, true)
  const unsupported = structuredClone(c)
  unsupported.providers.openai.models['gpt-5'].nativeWebSearch = true
  assert.equal(new ConfigRuntime('.').validate(JSON.stringify(unsupported)).valid, false)
  delete unsupported.providers.openai.models['gpt-5'].nativeWebSearch
  unsupported.providers.openai.models['gpt-5'].reasoningEfforts = ['unsupported']
  assert.equal(new ConfigRuntime('.').validate(JSON.stringify(unsupported)).valid, false)
  const f = await fixture(t, c)
  assert.equal((await run(f, f.start())).outcome, 'success')
  assert.equal(api.requests.length, 2)
  assert.equal(api.requests[0].generationConfig.thinkingConfig.thinkingLevel, 'high')
  const call = api.requests[1].contents.find(message => message.role === 'model').parts.find(part => part.functionCall)
  assert.equal(call.thoughtSignature, 'opaque-google-signature')
  const original = f.prepare().messages.find(message => message.toolCalls)
  assert.equal(original.response.content.find(part => part.type === 'tool-call').providerOptions.google.thoughtSignature, 'opaque-google-signature')
  const unsigned = structuredClone(original)
  delete unsigned.response.content.find(part => part.type === 'tool-call').providerOptions.google.thoughtSignature
  const tail = { role: 'tool', toolCallId: unsigned.toolCalls[0].id, toolName: 'system_echo', content: '{}' }
  assert.throws(() => compileModelRequest(request([unsigned, tail]), c), { code: 'MODEL_REASONING_STATE_MISSING' })
  const other = structuredClone(c)
  other.providers.openai.models['gpt-5'].wireModel = 'different-model'
  assert.throws(() => compileModelRequest(request([original, tail]), other), { code: 'MODEL_REASONING_STATE_INCOMPATIBLE' })
  await f.reopen()
  assert.equal((await run(f, f.start(), 'continue after restart')).outcome, 'success')
  assert.equal(api.requests[2].contents.find(message => message.role === 'model').parts.find(part => part.functionCall).thoughtSignature, 'opaque-google-signature')
  const gateway = new AiModelGateway({ current: { config: c } }, adapterTarget('node'))
  const usage = (await Array.fromAsync(gateway.stream(request()))).find(event => event.type === 'usage')
  assert.equal(usage.cacheReadTokens, 2)
})

test('OpenAI document citations do not disappear from an otherwise successful answer', async t => {
  const api = await endpoint(t, res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = value => res.write(`data: ${JSON.stringify(value)}\n\n`)
    send({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_fixture' } })
    send({ type: 'response.output_text.delta', item_id: 'msg_fixture', output_index: 0, content_index: 0, delta: 'Answer with a file citation.' })
    send({ type: 'response.output_text.annotation.added', annotation: { type: 'file_citation', file_id: 'file_fixture', filename: 'source.txt', index: 0 } })
    send({ type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_fixture' } })
    send({ type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 5 } } })
    res.end()
  })
  const c = config(api.baseURL, '@ai-sdk/openai')
  const gateway = new AiModelGateway({ current: { config: c } }, adapterTarget('node'))
  await assert.rejects(async () => Array.fromAsync(gateway.stream(request())), { code: 'MODEL_RESPONSE_UNSUPPORTED' })
})

test('unsupported provider custom stream parts fail with their type', async t => {
  const api = await endpoint(t, res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = value => res.write(`data: ${JSON.stringify(value)}\n\n`)
    send({ type: 'response.output_item.done', output_index: 0, item: { type: 'compaction', id: 'compact_fixture', encrypted_content: 'opaque' } })
    send({ type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 5 } } })
    res.end()
  })
  const c = config(api.baseURL, '@ai-sdk/openai')
  const gateway = new AiModelGateway({ current: { config: c } }, adapterTarget('node'))
  await assert.rejects(async () => Array.fromAsync(gateway.stream(request())), { code: 'MODEL_RESPONSE_UNSUPPORTED', details: { part_type: 'custom' } })
})

test('full Subagent Fork converts an unfinished response to evidence without replaying its tool calls', async t => {
  const api = await endpoint(t, res => anthropic(res, blocks, 'tool_use'))
  const c = config(api.baseURL)
  const f = await fixture(t, c)
  const gateway = new AiModelGateway({ current: { config: c } }, adapterTarget('node'))
  const response = (await Array.fromAsync(gateway.stream(request()))).find(e => e.type === 'response').response
  f.store.enqueueMessage(f.project.id, f.agent.id, 'parent goal')
  const claimed = f.store.claimRun(f.project.id, f.agent.id)
  for (const pending of claimed.pending) f.store.consumePending(f.project.id, pending.id)
  f.store.appendModelResponse(f.project.id, f.agent.id, claimed.step.id, 'before tool', [{ id: 'call-1', name: 'system_echo', arguments: { value: 'echo' } }], response)
  const child = f.store.createSubagent(f.project.id, f.agent.id, {
    name: 'child', model: f.agent.model, modelReasoningEffort: 'high', policyPreset: 'Read', capabilities: {}, loadedCapabilities: [], forkContext: 'full'
  }).agent
  const messages = f.prepare(child).messages
  assert.ok(messages.some(m => m.content.includes('Unfinished parent tool calls')))
  assert.ok(!messages.some(m => m.response || m.toolCalls))
  assert.doesNotThrow(() => compileModelRequest(request(messages), c))
})

test('empty reasoning-only responses persist, remain editable, and never receive cache hints on thinking blocks', async t => {
  const api = await endpoint(t, res => anthropic(res, [blocks[2]]))
  const c = config(api.baseURL)
  const f = await fixture(t, c)
  assert.equal((await run(f, f.start())).outcome, 'success')
  const prepared = f.prepare()
  const message = prepared.messages.at(-1)
  assert.equal(message.content, '')
  assert.equal(message.response.content[0].providerOptions.anthropic.signature, blocks[2].signature)
  const compiled = compileModelRequest(request(prepared.messages), c)
  assert.ok(!compiled.cachePlan.breakpoints.includes(compiled.messages.length - 1))
  const item = prepared.source.items.find(i => i.id === message.contextItemId)
  f.store.updateContextItem(f.project.id, item.id, item.revision, 'edited display text')
  const edited = f.prepare().messages.at(-1).response
  assert.deepEqual(edited.content[0], message.response.content[0])
  assert.deepEqual(edited.content[1], { type: 'text', text: 'edited display text' })
})

test('Anthropic native search and local calls coexist, replay encrypted results and survive restart', async t => {
  const native = [
    { type: 'server_tool_use', id: 'search-1', name: 'web_search', input: { query: 'fixture documentation' } },
    { type: 'web_search_tool_result', tool_use_id: 'search-1', content: [{ type: 'web_search_result', url: 'https://example.com/docs', title: 'Fixture docs', page_age: null, encrypted_content: 'opaque-search-content' }] }
  ]
  const api = await endpoint(t, (res, count) => anthropic(res, count === 1
    ? [...native, { type: 'tool_use', id: 'local-1', name: 'system_echo', input: { value: 'local' } }]
    : [{ type: 'text', text: 'done' }], count === 1 ? 'tool_use' : 'end_turn'))
  const c = config(api.baseURL)
  c.web = { search: { mode: 'both' } }
  c.providers.openai.models['gpt-5'].nativeWebSearch = true
  const f = await fixture(t, c, true)
  assert.equal((await run(f, f.start())).outcome, 'success')
  assert.equal(api.requests.length, 2, 'provider search must not create an extra local call or auxiliary model request')
  assert.ok(api.requests[0].tools.some(tool => tool.type === 'web_search_20250305' && tool.name === 'web_search'))
  assert.ok(api.requests[0].tools.some(tool => tool.name === 'lens__web_search' && tool.input_schema))
  const sent = api.requests[1].messages.find(message => message.role === 'assistant').content
  assert.deepEqual(sent.slice(0, 2).map(part => { const value = { ...part }; delete value.cache_control; return value }), native)
  assert.equal(sent[2].name, 'system_echo')
  const prepared = f.prepare()
  const batch = prepared.messages.find(message => message.toolCalls)
  assert.deepEqual(batch.toolCalls.map(call => call.id), ['local-1'])
  assert.equal(batch.response.content.filter(part => part.type === 'tool-call').length, 2)
  await f.reopen()
  assert.equal((await run(f, f.start(), 'continue')).outcome, 'success')
  assert.equal(api.requests[2].messages.find(message => message.role === 'assistant').content[1].content[0].encrypted_content, 'opaque-search-content')
  c.web.search.mode = 'none'
  assert.equal((await run(f, f.start(), 'continue without search')).outcome, 'success')
  assert.ok(!api.requests[3].tools.some(tool => tool.name === 'web_search' || tool.name === 'lens__web_search'))
  assert.equal(api.requests[3].messages.find(message => message.role === 'assistant').content[1].content[0].encrypted_content, 'opaque-search-content')
})

test('OpenAI native search completes without local execution and retains clickable sources', async t => {
  const api = await endpoint(t, (res, count) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = value => res.write(`data: ${JSON.stringify(value)}\n\n`)
    if (count === 1) {
      const item = { type: 'web_search_call', id: 'ws_fixture', status: 'in_progress' }
      send({ type: 'response.output_item.added', output_index: 0, item })
      send({ type: 'response.output_item.done', output_index: 0, item: { ...item, status: 'completed', action: { type: 'search', query: 'fixture', sources: [{ type: 'url', url: 'https://example.com/docs' }] } } })
    }
    send({ type: 'response.output_item.added', output_index: 1, item: { type: 'message', id: 'msg_web' } })
    send({ type: 'response.output_text.delta', item_id: 'msg_web', output_index: 1, content_index: 0, delta: 'Read the docs.' })
    send({ type: 'response.output_text.annotation.added', item_id: 'msg_web', output_index: 1, content_index: 0, annotation_index: 0,
      annotation: { type: 'url_citation', url: 'https://example.com/docs', title: 'Fixture docs', start_index: 0, end_index: 13 } })
    send({ type: 'response.output_item.done', output_index: 1, item: { type: 'message', id: 'msg_web' } })
    send({ type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 5 } } })
    res.end()
  })
  const c = config(api.baseURL, '@ai-sdk/openai')
  c.web = { search: { mode: 'native' } }
  c.providers.openai.models['gpt-5'].nativeWebSearch = true
  const f = await fixture(t, c, true)
  assert.equal((await run(f, f.start())).outcome, 'success')
  assert.equal(api.requests.length, 1)
  assert.ok(api.requests[0].tools.some(tool => tool.type === 'web_search'))
  assert.ok(!api.requests[0].tools.some(tool => tool.name === 'lens__web_search'))
  const message = f.prepare().messages.at(-1)
  assert.equal(message.toolCalls, undefined)
  assert.equal(message.response.sources[0].url, 'https://example.com/docs')
  assert.equal(message.response.content.find(part => part.type === 'tool-call').providerExecuted, true)
  const switched = config(api.baseURL, '@ai-sdk/openai-compatible')
  const projection = compileModelRequest(request(f.prepare().messages), switched)
  assert.ok(JSON.stringify(projection.messages).includes('https://example.com/docs'))
  assert.ok(!projection.messages.some(entry => Array.isArray(entry.content) && entry.content.some(part => part.type === 'tool-call' && part.providerExecuted)))
  assert.equal((await run(f, f.start(), 'follow up')).outcome, 'success')
  assert.equal(api.requests[1].store, false)
  assert.ok(JSON.stringify(api.requests[1].input).includes('https://example.com/docs'))
  assert.ok(!api.requests[1].input.some(item => item.type === 'function_call' && item.name === 'web_search'))
})

test('native search authorization is explicit and never inherited by compaction requests', () => {
  const c = config('http://localhost', '@ai-sdk/openai')
  c.web = { search: { mode: 'native' } }
  c.providers.openai.models['gpt-5'].nativeWebSearch = true
  const ordinary = compileModelRequest(request(), c)
  assert.equal(ordinary.nativeWebSearch, false)
  const enabled = compileModelRequest({ ...request(), nativeWebSearch: true }, c)
  assert.equal(enabled.nativeWebSearch, true)
  assert.notEqual(enabled.cachePlan.providerVisibleFingerprint, ordinary.cachePlan.providerVisibleFingerprint)
  for (const purpose of ['compaction', 'auto-review']) {
    assert.equal(compileModelRequest({ ...request(), nativeWebSearch: true, auditContext: { projectId: 'fixture', purpose } }, c).nativeWebSearch, false)
  }
  assert.equal(compileModelRequest({ ...request(), nativeWebSearch: true, toolChoice: 'none' }, c).nativeWebSearch, false)
})

test('native search errors remain provider results and unfinished native calls fail clearly', async t => {
  const call = { type: 'server_tool_use', id: 'search-failure', name: 'web_search', input: { query: 'fixture' } }
  const failed = { type: 'web_search_tool_result', tool_use_id: call.id, content: { type: 'web_search_tool_result_error', error_code: 'unavailable' } }
  for (const complete of [true, false]) {
    const api = await endpoint(t, res => anthropic(res, [call, ...(complete ? [failed] : []), { type: 'text', text: 'Search unavailable.' }]))
    const c = config(api.baseURL)
    c.web = { search: { mode: 'native' } }
    c.providers.openai.models['gpt-5'].nativeWebSearch = true
    const f = await fixture(t, c, true)
    const outcome = await run(f, f.start())
    assert.equal(api.requests.length, 1)
    assert.equal(outcome.outcome, complete ? 'success' : 'failed')
    if (complete) {
      const response = f.prepare().messages.at(-1).response
      assert.equal(response.content.find(part => part.type === 'tool-result').output.type, 'error-json')
    } else assert.equal(outcome.error_code, 'MODEL_RESPONSE_INCOMPLETE')
  }
})

test('a Run without originating authority is rejected before invoking its model', async t => {
  const api = await endpoint(t, res => anthropic(res, [{ type: 'text', text: 'unexpected' }]))
  const f = await fixture(t, config(api.baseURL))
  const result = await run(f, f.start(undefined, value => value))
  assert.equal(result.outcome, 'failed')
  assert.equal(result.error_code, 'AUTHORITY_REQUIRED')
  assert.equal(api.requests.length, 0)
})

test('provider-native search requires the originating principal network permission', async t => {
  const api = await endpoint(t, res => anthropic(res, [{ type: 'text', text: 'unexpected' }]))
  const c = config(api.baseURL)
  c.web = { search: { mode: 'native' } }
  c.providers.openai.models['gpt-5'].nativeWebSearch = true
  const f = await fixture(t, c, true)
  const authorization = { clientId: 'client-a', authEpoch: 1, policyRevision: 1, permissions: ['run.start', 'project.read'], projectIds: [f.project.id] }
  const runtime = f.start(undefined, (value, permission, projectId) => {
    if (!authorityAllows(value, permission, projectId)) throw Object.assign(new Error('permission denied'), { code: 'PERMISSION_DENIED' })
    return value
  })
  const result = await run(f, runtime, 'search', authorization)
  assert.equal(result.outcome, 'failed')
  assert.equal(result.error_code, 'PERMISSION_DENIED')
  assert.equal(api.requests.length, 0)
})

test('model output after authority revocation cannot be published as a successful response', async t => {
  const c = config('http://127.0.0.1:1')
  const f = await fixture(t, c)
  let revoked = false, requests = 0
  const gateway = {
    resolve: () => ({ profile: resolveProfile(c), contextWindowTokens: 100000 }),
    async *stream() {
      requests++
      revoked = true
      yield { type: 'text', text: 'must not publish' }
      yield { type: 'end', reason: 'stop' }
    }
  }
  const runtime = f.start(gateway, authority => {
    if (revoked) throw Object.assign(new Error('revoked'), { code: 'AUTHORIZATION_REVOKED' })
    return authority
  })
  const authorization = { clientId: 'client-a', authEpoch: 1, policyRevision: 1,
    permissions: ['run.start', 'project.read'], projectIds: [f.project.id] }
  const result = await run(f, runtime, 'start', authorization)
  assert.equal(result.outcome, 'failed')
  assert.equal(result.error_code, 'AUTHORIZATION_REVOKED')
  assert.equal(requests, 1)
  assert.ok(!f.store.contextSource(f.project.id, f.agent.id).items.some(item => item.content.includes('must not publish')))
})
