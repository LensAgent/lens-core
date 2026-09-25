import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parse } from 'jsonc-parser'
import { AiModelGateway, compileModelRequest } from '../src/runtime/model.ts'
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
    } else if (block.type === 'tool_use') {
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

async function fixture(t, c) {
  const root = await mkdtemp(join(tmpdir(), 'lens-reasoning-'))
  const events = new EventBus('reasoning-test', { maxBufferedEvents: 100, maxBufferedBytes: 1000000 }, () => 0)
  let store = new Store(openDatabase(root, 'test.db'), events)
  const project = store.createProject('test', [root])
  const workspace = store.listWorkspaces(project.id)[0]
  const task = store.createTask(project.id, 'test')
  const session = store.createSession(project.id, task.id, 'test')
  const createAgent = () => store.createAgent(project.id, { taskId: task.id, sessionId: session.id, workspaceId: workspace.id, name: 'test', model: 'openai/gpt-5', modelReasoningEffort: 'high', policyPreset: 'Read', capabilities: { system_echo: 'read_only' }, loadedCapabilities: ['system_echo'] })
  const agent = createAgent()
  const registry = new CapabilityRegistry(adapterTarget('node'))
  let runtime
  function start(gateway = new AiModelGateway({ current: { config: c } }, adapterTarget('node'))) {
    const kernel = new KernelAdapter(store, registry, {}, () => {}, async () => ({}), async () => ({}))
    if (registry.list().length === 0) for (const capability of kernelCapabilities(kernel)) registry.register(capability)
    const calls = new CallRuntime(store, registry, new Scheduler({ instanceMax: 2, perStepMax: 2, perAdapterMax: 2 }), { save: async () => [] }, events)
    runtime = new AgentRuntime(store, { current: { config: c, digest: 'test' } }, new ContextEngine(store, registry), gateway, registry, calls, {}, events)
    return runtime
  }
  t.after(async () => { await runtime?.close(); await store.close(); await rm(root, { recursive: true, force: true }) })
  return {
    get store() { return store }, project, agent, createAgent, start,
    prepare(target = agent) { return new ContextEngine(store, registry).prepare(project.id, target.id, c, 100000, resolveProfile(c)) },
    async reopen() { await runtime?.close(); await store.close(); store = new Store(openDatabase(root, 'test.db'), events) }
  }
}

async function run(f, runtime, text = 'test') {
  const queued = f.store.enqueueMessage(f.project.id, f.agent.id, text)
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
