import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { providerToolName } from '../src/runtime/provider-tool-names.ts'
import { AiModelGateway, compileModelRequest } from '../src/runtime/model.ts'
import { adapterTarget } from '../src/runtime/manifests.ts'
import { kernelInputs } from '../src/runtime/tool-inputs.ts'

const { AbortSignal } = globalThis

test('Provider tool names keep ordinary IDs and map unsupported IDs into the shared protocol alphabet', () => {
  for (const name of ['echo', 'system_echo', 'tool-with-dashes', 'A0_-', 'a'.repeat(64)]) {
    assert.equal(providerToolName(name), name)
  }
  const unsupported = ['mcp:fixture/read', 'mcp/fixture/read', 'tool.with.dots', '工具', 'a'.repeat(65), '', 'two words', '\ud800', '\ud801']
  const mapped = unsupported.map(providerToolName)
  assert.equal(new Set(mapped).size, unsupported.length)
  for (const [index, name] of mapped.entries()) {
    assert.match(name, /^[a-zA-Z0-9_-]{1,64}$/)
    assert.notEqual(name, unsupported[index])
  }
})

test('Provider aliases remain stable across discovery order and cannot be shadowed by legal capability IDs', () => {
  const internal = 'mcp:fixture/read'
  const alias = providerToolName(internal)
  assert.equal(alias, 'lens__fca328daa6f73818ae61f1ab5850327adf8a7bd34c5054e2')
  const ids = ['echo', internal, alias, 'lens__reserved', 'mcp:second/write']
  const before = new Map(ids.map(id => [id, providerToolName(id)]))
  const after = new Map([...ids].reverse().map(id => [id, providerToolName(id)]))
  assert.deepEqual([...after].sort(), [...before].sort())
  assert.equal(new Set(before.values()).size, ids.length)
  assert.notEqual(providerToolName(alias), alias)
  assert.notEqual(providerToolName('lens__reserved'), 'lens__reserved')
})

for (const adapter of ['@ai-sdk/openai-compatible', '@ai-sdk/openai', '@ai-sdk/anthropic']) {
  test(`${adapter} sends legal tool names and restores internal identities through streaming and persisted history`, async t => {
    const internal = 'mcp:fixture/read'
    const ids = [internal, providerToolName(internal), 'slash_command']
    const wireNames = ids.map(providerToolName)
    const requests = []
    const server = createServer(async (request, response) => {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      requests.push(JSON.parse(chunks.join('')))
      respond(response, adapter, requests.length === 1 ? wireNames : [])
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => { server.closeAllConnections(); server.close() })
    const config = { providers: { fixture: { adapter, options: { apiKey: 'fixture', baseURL: `http://127.0.0.1:${server.address().port}/v1` },
      models: { model: { maxOutputTokens: 8192, contextWindowTokens: 100000 } }, promptCache: { mode: 'off' } } } }
    const gateway = new AiModelGateway({ current: { config } }, adapterTarget('node'))
    const request = { model: 'fixture/model', reasoningEffort: null, signal: AbortSignal.timeout(10000),
      tools: ids.map(id => ({ id, description: 'Fixture capability',
        inputSchema: id === 'slash_command' ? kernelInputs.slash_command : { type: 'object', properties: {} } })),
      messages: [{ role: 'system', content: 'Fixture instructions' }, { role: 'user', content: 'Use the supplied tools' }] }
    const events = await Array.fromAsync(gateway.stream(request))
    const definitions = requests[0].tools.map(tool => tool.function?.name ?? tool.name)
    if (adapter === '@ai-sdk/openai') {
      assert.ok(requests[0].tools.every(tool => tool.strict === false))
      assert.deepEqual(requests[0].tools.find(tool => tool.name === 'slash_command').parameters.dependencies, { focus: ['command'] })
    } else {
      assert.ok(requests[0].tools.every(tool => (tool.function ?? tool).strict === undefined))
    }
    assert.deepEqual(new Set(definitions), new Set(wireNames))
    assert.ok(definitions.every(name => /^[a-zA-Z0-9_-]{1,64}$/.test(name)))
    assert.deepEqual(events.filter(event => event.type === 'toolStart').map(event => event.name), ids)
    const calls = events.filter(event => event.type === 'tool')
    assert.deepEqual(calls.map(call => call.name), ids)
    assert.deepEqual(calls.map(call => call.id), ['call_0', 'call_1', 'call_2'])
    const savedResponse = JSON.parse(JSON.stringify(events.find(event => event.type === 'response').response))
    assert.deepEqual(savedResponse.content.filter(part => part.type === 'tool-call').map(part => part.toolName), ids)
    // Historical calls remain replayable after their current definitions disappear.
    const replay = { ...request, tools: [], messages: [...request.messages,
      { role: 'assistant', content: '', response: savedResponse,
        toolCalls: calls.map(call => ({ id: call.id, name: call.name, arguments: call.arguments })) },
      ...calls.map(call => ({ role: 'tool', toolCallId: call.id, toolName: call.name, content: '{}' })),
      { role: 'system', content: 'Instructions appended after tool results' }] }
    const compiled = compileModelRequest(replay, config)
    await Array.fromAsync(gateway.stream(replay, config, compiled))
    assert.deepEqual(wireCalls(requests[1], adapter).map(call => call.name), wireNames)
    assert.deepEqual(wireCalls(requests[1], adapter).map(call => call.id), calls.map(call => call.id))
    const snapshot = JSON.parse(JSON.stringify({ request: compiled, preparation: { cache_plan: compiled.cachePlan } }))
    const restored = compileModelRequest(replay, config, snapshot)
    await Array.fromAsync(gateway.stream(replay, config, restored))
    assert.deepEqual(requests[2], requests[1])
    // Older histories without a saved ModelResponse use the same boundary mapping.
    const fallback = { ...replay, messages: replay.messages.map(message => {
      const copy = { ...message }
      delete copy.response
      return copy
    }) }
    await Array.fromAsync(gateway.stream(fallback))
    assert.deepEqual(wireCalls(requests[3], adapter).map(call => call.name), wireNames)
  })
}

function wireCalls(body, adapter) {
  if (adapter === '@ai-sdk/openai') return body.input.filter(item => item.type === 'function_call').map(item => ({ id: item.call_id, name: item.name }))
  if (adapter === '@ai-sdk/anthropic') return body.messages.flatMap(message => message.content.filter(part => part.type === 'tool_use').map(part => ({ id: part.id, name: part.name })))
  return body.messages.flatMap(message => (message.tool_calls ?? []).map(call => ({ id: call.id, name: call.function.name })))
}

function respond(response, adapter, names) {
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  const send = value => response.write(`${adapter === '@ai-sdk/anthropic' ? `event: ${value.type}\n` : ''}data: ${JSON.stringify(value)}\n\n`)
  if (adapter === '@ai-sdk/openai-compatible') {
    const delta = names.length > 0 ? { tool_calls: names.map((name, index) => ({ index, id: `call_${index}`, type: 'function', function: { name, arguments: '{}' } })) } : { content: 'done' }
    send({ id: 'fixture', choices: [{ index: 0, delta, finish_reason: null }] })
    send({ id: 'fixture', choices: [{ index: 0, delta: {}, finish_reason: names.length > 0 ? 'tool_calls' : 'stop' }] })
    response.end('data: [DONE]\n\n')
    return
  }
  if (adapter === '@ai-sdk/openai') {
    for (const [index, name] of names.entries()) {
      const item = { type: 'function_call', id: `fc_${index}`, call_id: `call_${index}`, name, arguments: '{}' }
      send({ type: 'response.output_item.added', output_index: index, item })
      send({ type: 'response.output_item.done', output_index: index, item: { ...item, status: 'completed' } })
    }
    if (names.length === 0) {
      send({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_fixture' } })
      send({ type: 'response.output_text.delta', item_id: 'msg_fixture', output_index: 0, content_index: 0, delta: 'done' })
      send({ type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_fixture' } })
    }
    send({ type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 5 } } })
    response.end()
    return
  }
  send({ type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: 'fixture', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 } } })
  for (const [index, name] of names.entries()) {
    send({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: `call_${index}`, name, input: {} } })
    send({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: '{}' } })
    send({ type: 'content_block_stop', index })
  }
  if (names.length === 0) {
    send({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
    send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'done' } })
    send({ type: 'content_block_stop', index: 0 })
  }
  send({ type: 'message_delta', delta: { stop_reason: names.length > 0 ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } })
  send({ type: 'message_stop' })
  response.end()
}
