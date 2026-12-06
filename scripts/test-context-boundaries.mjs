import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assertContextBoundaries, assertContextTransition, contextBoundaries } from '../src/core/context-boundaries.ts'
import { activeContextItems } from '../src/core/context.ts'
import { compactionRange } from '../src/runtime/compaction.ts'
import { AiModelGateway } from '../src/runtime/model.ts'

const { AbortController } = globalThis

const batch = { contextItemId: 'batch', role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'echo', arguments: {} }, { id: 'b', name: 'echo', arguments: {} }] }
const result = id => ({ contextItemId: `result-${id}`, role: 'tool', toolCallId: id, toolName: 'echo', content: 'ok' })
const text = (id, content = 'text') => ({ contextItemId: id, role: 'user', content })

test('active context preserves history order for system instructions and the current checkpoint', () => {
  const items = [
    { id: 'initial', role: 'system', kind: 'message', locked: true },
    { id: 'old', role: 'user', kind: 'message', locked: true },
    { id: 'previous-summary', role: 'assistant', kind: 'compaction', locked: true },
    { id: 'summary', role: 'assistant', kind: 'compaction' },
    { id: 'tail', role: 'user', kind: 'message' },
    { id: 'skill', role: 'system', kind: 'message' },
    { id: 'answer', role: 'assistant', kind: 'message' },
    { id: 'ledger', role: 'system', kind: 'message' }
  ].map((item, ordinal) => ({ ...item, ordinal, visible: true }))
  assert.deepEqual(activeContextItems(items).map(item => item.id), ['initial', 'summary', 'tail', 'skill', 'answer', 'ledger'])
  const legacy = [...items.filter(item => item.id !== 'summary'), items.find(item => item.id === 'summary')]
  assert.deepEqual(activeContextItems(legacy).map(item => item.id), ['initial', 'summary', 'tail', 'skill', 'answer', 'ledger'])
})

test('compaction keeps retained system instructions in source order around complete tool groups', () => {
  const messages = [
    { role: 'system', content: 'Base instructions' },
    { contextItemId: 'initial', role: 'system', content: 'Initial instructions' },
    text('old', '古'.repeat(6000)),
    { contextItemId: 'skill', role: 'system', content: 'Loaded skill' },
    batch, result('a'), result('b'),
    text('tail', '新'.repeat(6000)),
    { contextItemId: 'later-skill', role: 'system', content: 'Later loaded skill' }
  ]
  const source = { items: messages.filter(m => m.contextItemId !== undefined).map(m => ({ id: m.contextItemId,
    kind: m.toolCalls ? 'tool_calls' : m.role === 'tool' ? 'result' : 'message', role: m.role, turn_group_id: 'same-turn' })) }
  const range = compactionRange({ source, messages })
  assert.deepEqual(range.ids, ['old', 'batch', 'result-a', 'result-b'])
  assert.deepEqual(range.messages, messages.filter(m => m.contextItemId !== 'tail'))
  assert.doesNotThrow(() => assertContextBoundaries(range.messages))
})

test('parallel results may arrive out of order; only the complete batch has a cut', () => {
  const messages = [text('old'), batch, result('b'), result('a'), text('next')]
  assert.deepEqual(assertContextBoundaries(messages).legalCuts, [0, 1, 4, 5])
  assert.deepEqual(contextBoundaries(messages).protectedRanges, [{ start: 1, end: 4, complete: true }])
  assert.doesNotThrow(() => assertContextBoundaries([batch, result('a'), result('b'), batch, result('b'), result('a')]))
})

test('image tokens retain a complete recent tool batch while earlier text can be compacted', () => {
  const images = ['first', 'second'].map(artifactId => ({ projectId: 'project', artifactId }))
  const messages = [text('old', '旧'.repeat(2000)), text('new', 'inspect images'), batch, result('a'), { ...result('b'), images }]
  const items = messages.map(m => ({ id: m.contextItemId, role: m.role,
    kind: m.toolCalls ? 'tool_calls' : m.role === 'tool' ? 'result' : 'message', turn_group_id: m.contextItemId === 'old' ? 'old' : 'new' }))
  const range = compactionRange({ source: { items }, messages })
  assert.deepEqual(range.ids, ['old'])
  assert.deepEqual(range.messages, [messages[0]])
})

test('duplicate calls, orphan/duplicate results, mismatched names and interleaving are rejected', () => {
  for (const messages of [
    [result('a')],
    [{ ...batch, toolCalls: [batch.toolCalls[0], batch.toolCalls[0]] }, result('a')],
    [batch, result('a'), result('a'), result('b')],
    [batch, { ...result('a'), toolName: 'other' }, result('b')],
    [batch, text('interrupt'), result('a'), result('b')],
    [batch, batch, result('a'), result('b')]
  ]) assert.throws(() => assertContextBoundaries(messages, { allowOpenTail: true }), { code: 'CONTEXT_BOUNDARY_INVALID' })
})

test('unfinished batches are persistable but cannot be sent, forked, or covered', () => {
  const messages = [text('old', '古'.repeat(6000)), batch, result('a')]
  assert.deepEqual(assertContextBoundaries(messages, { allowOpenTail: true }).legalCuts, [0, 1])
  assert.throws(() => assertContextBoundaries(messages), { code: 'CONTEXT_BOUNDARY_INVALID' })
  const complete = [text('old'), batch, result('a'), result('b')]
  assert.deepEqual(contextBoundaries(complete, ['result-b']).legalCuts, [0, 1])
  assert.throws(() => assertContextBoundaries(complete, { unsettledItemIds: ['result-b'] }), { code: 'CONTEXT_BOUNDARY_INVALID' })
})

test('long unfinished PTC tail leaves earlier closed history eligible for compact', () => {
  const messages = [text('old', '古'.repeat(6000)), { ...batch, toolCalls: [{ id: 'ptc', name: 'programmatic_tool_run', arguments: { program: 'x'.repeat(24000) } }] }]
  const source = { items: messages.map(m => ({ id: m.contextItemId, kind: m.toolCalls ? 'tool_calls' : 'message', role: m.role })) }
  assert.deepEqual(compactionRange({ source, messages }).ids, ['old'])
})

test('a long business turn remains splittable at a closed protocol boundary', () => {
  const messages = [text('old', '古'.repeat(6000)), batch, result('a'), result('b'), text('tail', '新'.repeat(6000))]
  const source = { items: messages.map(m => ({ id: m.contextItemId, kind: m.toolCalls ? 'tool_calls' : m.role === 'tool' ? 'result' : 'message', role: m.role, turn_group_id: 'same-turn' })) }
  assert.deepEqual(compactionRange({ source, messages }).ids, ['old', 'batch', 'result-a', 'result-b'])
})

test('provider gateway rejects malformed history before accessing provider configuration', async () => {
  const gateway = new AiModelGateway({ current: { config: {} } }, {})
  await assert.rejects(async () => {
    for await (const event of gateway.stream({ model: 'unused/model', messages: [result('a')], tools: [], signal: new AbortController().signal })) void event
  }, { code: 'CONTEXT_BOUNDARY_INVALID' })
})


test('nearby user turn boundaries are preferred without protecting an entire long turn', () => {
  const messages = [text('old', '旧'.repeat(6000)), text('new-turn', 'goal'),
    { contextItemId: 'progress', role: 'assistant', content: '中'.repeat(2000) },
    { contextItemId: 'tail', role: 'assistant', content: '新'.repeat(6000) }]
  const source = { items: messages.map((m, i) => ({ id: m.contextItemId, kind: 'message', role: m.role, turn_group_id: i === 0 ? 'old' : 'new' })) }
  assert.deepEqual(compactionRange({ source, messages }).ids, ['old'])
  messages[2].content = '中'.repeat(6000)
  assert.deepEqual(compactionRange({ source, messages }).ids, ['old', 'new-turn', 'progress'])
})


test('reordering cannot exchange results between batches that reuse wire IDs', () => {
  const first = [batch, result('a'), result('b')]
  const second = first.map(m => ({ ...m, contextItemId: 'second-' + m.contextItemId }))
  const before = [...first, ...second]
  const crossed = [first[0], second[1], second[2], second[0], first[1], first[2]]
  assert.doesNotThrow(() => assertContextBoundaries(crossed))
  assert.throws(() => assertContextTransition(before, crossed, []), { code: 'CONTEXT_BOUNDARY_INVALID' })
  assert.doesNotThrow(() => assertContextTransition(before, [...second, ...first], []))
  assert.doesNotThrow(() => assertContextTransition(before, second, []))
})
