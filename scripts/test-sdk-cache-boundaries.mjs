import assert from 'node:assert/strict'
import { test } from 'node:test'
import { convertToLanguageModelMessage } from '../node_modules/ai/src/prompt/convert-to-language-model-prompt.ts'
import { convertToAnthropicPrompt } from '../node_modules/@ai-sdk/anthropic/src/convert-to-anthropic-prompt.ts'
import { anthropicCachePositions, cacheMark, selectCacheBreakpoints } from '../src/runtime/cache.ts'

const toolCall = id => ({ type: 'tool-call', toolCallId: id, toolName: 'echo', input: {} })
const toolResult = id => ({ type: 'tool-result', toolCallId: id, toolName: 'echo', output: { type: 'text', value: 'ok' } })
const head = [{ role: 'system', content: 'Base instructions' }, { role: 'user', content: 'Earlier input' }]

// Exercise the installed SDK's actual grouping and conversion, without a network call.
async function sdkPositions(messages) {
  const positions = []
  for (let end = 1; end <= messages.length; end += 1) {
    const { prompt } = await convertToAnthropicPrompt({
      prompt: messages.slice(0, end).map(message => convertToLanguageModelMessage({ message, downloadedAssets: {}, provider: 'anthropic' })),
      sendReasoning: true, warnings: [], toolNameMapping: { toProviderToolName: value => value }
    })
    let count = prompt.system?.length ?? 0
    for (const message of prompt.messages) {
      let previous
      for (const part of message.content) {
        if (!['tool_use', 'tool_result'].includes(part.type) || previous !== part.type) count += 1
        previous = part.type
      }
    }
    positions.push(count)
  }
  return positions
}

function entries(messages) {
  return anthropicCachePositions(messages).map((blocks, ordinal) => ({ ordinal, blocks, prefixDigest: `prefix-${ordinal}`, prefixTokens: ordinal + 1 }))
}

function select(messages, options = {}) {
  return selectCacheBreakpoints(messages, entries(messages), {
    mode: 'anthropic', maximum: 4, minimum: 1, positions: ['tool', 'system', 'message'],
    supported: messages.map(() => true), toolsTokens: 0, hasTools: false, ttl: '5m', ...options
  })
}

test('Anthropic retains the longest previous prefix at exactly 20 and at 21 new positions', () => {
  const previous = { entries: entries(head), breakpoints: [0, 1] }
  for (const added of [19, 20, 21]) {
    const messages = [...head, ...Array.from({ length: added }, (_, index) => ({ role: 'user', content: `More input ${index}` }))]
    const plan = select(messages, { previous })
    assert.equal(plan.breakpoints.includes(1), added >= 20, `${added} positions`)
    if (added >= 20) assert.ok(plan.candidates.some(candidate => candidate.ordinal === 1 && candidate.kind === 'lookback_anchor' && candidate.status === 'applied'))
  }
})

test('30 parallel client calls and results add only two Anthropic lookback positions', async () => {
  const ids = Array.from({ length: 30 }, (_, index) => `call-${index}`)
  const messages = [...head, { role: 'assistant', content: ids.map(toolCall) }, ...ids.map(id => ({ role: 'tool', content: [toolResult(id)] }))]
  const positions = anthropicCachePositions(messages)
  assert.deepEqual(positions, [1, 2, 3, ...ids.map(() => 4)])
  assert.deepEqual(positions, await sdkPositions(messages))
  const logical = [...head, { role: 'assistant', content: '', toolCalls: ids.map(id => ({ id, name: 'echo', arguments: {} })) },
    ...ids.map(id => ({ role: 'tool', toolCallId: id, toolName: 'echo', content: 'ok' }))]
  const plan = selectCacheBreakpoints(logical, entries(messages), {
    mode: 'anthropic', maximum: 4, minimum: 1, positions: ['system', 'message'], supported: messages.map(() => true),
    toolsTokens: 0, hasTools: false, ttl: '5m', previous: { entries: entries(head), breakpoints: [0, 1] }
  })
  assert.ok(!plan.candidates.some(candidate => candidate.kind === 'lookback_anchor'))
})

test('Anthropic counts mixed text, thinking, images and tool-result envelopes like the SDK', async () => {
  const image = { type: 'file', mediaType: 'image/png', data: { type: 'data', data: new Uint8Array([1, 2, 3]), mediaType: 'image/png' } }
  const messages = [head[0], { role: 'user', content: [{ type: 'text', text: 'Compare' }, image, { type: 'text', text: '' }] },
    { role: 'assistant', content: [
      { type: 'reasoning', text: 'thinking', providerOptions: { anthropic: { signature: 'fixture-signature' } } },
      toolCall('a'), { type: 'text', text: 'checking' }, toolCall('b'),
      { type: 'reasoning', text: '', providerOptions: { anthropic: { redactedData: 'fixture-redacted' } } }, toolCall('c')
    ] },
    { role: 'tool', content: ['a', 'b', 'c'].map(toolResult) },
    { role: 'user', content: [{ type: 'text', text: 'Next input' }, image] }
  ]
  assert.deepEqual(anthropicCachePositions(messages), [1, 3, 8, 9, 11])
  assert.deepEqual(anthropicCachePositions(messages), await sdkPositions(messages))
})

test('SDK aggregation preserves tool runs across adjacent messages and skips dropped parts', async () => {
  const messages = [...head,
    { role: 'assistant', content: [toolCall('a')] },
    { role: 'assistant', content: [{ type: 'text', text: '' }, toolCall('b')] },
    { role: 'tool', content: [toolResult('a')] },
    { role: 'tool', content: [toolResult('b')] },
    { role: 'user', content: [{ type: 'text', text: '' }] },
    { role: 'user', content: 'More input' },
    { role: 'assistant', content: [{ type: 'reasoning', text: 'unsigned reasoning' }, { type: 'text', text: 'Answer' }] }
  ]
  assert.deepEqual(anthropicCachePositions(messages), [1, 2, 3, 3, 4, 4, 4, 5, 6])
  assert.deepEqual(anthropicCachePositions(messages), await sdkPositions(messages))
  assert.throws(() => anthropicCachePositions([{ role: 'assistant', content: [{ ...toolCall('server'), providerExecuted: true }] }]), { code: 'MODEL_CACHE_POSITION_UNSUPPORTED' })
})

test('OpenAI explicit TTLs retain each selected boundary value without Anthropic TTL ordering', () => {
  const mark = ttl => ({ role: 'user', content: 'Marked input', metadata: { providerOptions: { openai: { promptCacheBreakpoint: { mode: 'explicit', ttl } } } } })
  const messages = [head[0], mark('30m'), mark('12h')]
  const plan = select(messages, { mode: 'openai-explicit', ttl: '30m' })
  assert.equal(plan.ttls[1], '30m')
  assert.equal(plan.ttls[2], '12h')
  assert.ok(!plan.candidates.some(candidate => candidate.reason === 'ttl_order'))
  for (const ttl of ['5m', '1h', '1d']) {
    assert.deepEqual(cacheMark(mark(ttl), 'openai-explicit'), { error: 'invalid_user_mark' })
    const invalid = select([head[0], mark(ttl)], { mode: 'openai-explicit', ttl: '30m' })
    assert.ok(invalid.candidates.some(candidate => candidate.kind === 'user_mark' && candidate.reason === 'invalid_user_mark'))
    assert.ok(!invalid.breakpoints.includes(1), 'an automatic candidate must not replace an invalid requested TTL')
  }
  assert.deepEqual(cacheMark(mark('12h'), 'anthropic'), { error: 'invalid_user_mark' })
  assert.equal(select(head, { mode: 'openai-explicit', ttl: '12h' }).ttls[1], '12h')
})

test('Anthropic native search blocks count like the installed SDK between local tool groups', async () => {
  const messages = [...head, { role: 'assistant', content: [
    toolCall('a'),
    { type: 'tool-call', toolCallId: 's', toolName: 'web_search', input: { query: 'fixture' }, providerExecuted: true },
    { type: 'tool-result', toolCallId: 's', toolName: 'web_search', output: { type: 'json', value: [
      { type: 'web_search_result', url: 'https://example.com', title: 'Fixture', pageAge: null, encryptedContent: 'opaque' }
    ] }, providerExecuted: true },
    toolCall('b'), { type: 'text', text: 'done' }
  ] }]
  assert.deepEqual(anthropicCachePositions(messages), await sdkPositions(messages))
})
