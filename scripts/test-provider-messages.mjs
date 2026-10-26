import assert from 'node:assert/strict'
import console from 'node:console'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { parse } from 'jsonc-parser'
import { AiModelGateway, compileModelRequest } from '../src/runtime/model.ts'
import { adapterTarget } from '../src/runtime/manifests.ts'

const { AbortController, Response, URL, structuredClone } = globalThis
const template = parse(await readFile(new URL('../config/lens.example.jsonc', import.meta.url), 'utf8'))
const system = content => ({ role: 'system', content })
const user = content => ({ role: 'user', content })
const assistant = content => ({ role: 'assistant', content })

function config() {
  const value = structuredClone(template)
  value.providers.openai.adapter = '@ai-sdk/anthropic'
  value.providers.openai.options = { apiKey: 'fixture' }
  value.providers.openai.promptCache = { mode: 'off' }
  return value
}

function capture(t, value) {
  const bodies = []
  t.mock.method(console, 'error', () => {})
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    bodies.push(JSON.parse(init.body))
    return new Response('{"error":{"message":"captured"}}', { status: 400, headers: { 'content-type': 'application/json' } })
  })
  const gateway = new AiModelGateway({ current: { config: value } }, adapterTarget('node'))
  return { bodies, async send(messages, previous) {
    const request = { model: 'openai/gpt-5', reasoningEffort: null, messages, tools: [], signal: new AbortController().signal }
    const compiled = compileModelRequest(request, value, previous)
    await assert.rejects(async () => { for await (const event of gateway.stream(request, value, compiled)) void event })
    return compiled
  } }
}

test('Anthropic always lowers late instructions at user, assistant and tool-result boundaries', async t => {
  const f = capture(t, config())
  for (const messages of [
    [system('Base'), system('Initial task'), user('Question'), system('Update one'), system('Update two')],
    [system('Base'), user('Question'), assistant('Answer'), system('Update')],
    [system('Base'), user('Question'), system('Update'), user('Later input')],
    [system('Base'), user('Question'),
      { role: 'assistant', content: '', toolCalls: ['a', 'b'].map(id => ({ id, name: 'echo', arguments: {} })) },
      ...['a', 'b'].map(id => ({ role: 'tool', toolCallId: id, toolName: 'echo', content: 'ok' })), system('Loaded skill')]
  ]) {
    await f.send(messages)
    const body = f.bodies.at(-1)
    assert.ok(body.messages.every(message => ['user', 'assistant'].includes(message.role)))
    const headerLength = messages.findIndex(message => message.role !== 'system')
    assert.deepEqual(body.system.map(part => part.text), messages.slice(0, headerLength).map(message => message.content))
    const blocks = body.messages.flatMap(message => message.content)
    assert.deepEqual(blocks.filter(part => part.type === 'text').map(part => part.text), messages.slice(headerLength)
      .filter(message => message.role !== 'tool' && !message.toolCalls)
      .map(message => message.role === 'system' ? `Lens instruction update:\n${message.content}` : message.content))
    if (messages.some(message => message.role === 'tool')) {
      assert.deepEqual(body.messages.at(-1).content.map(part => part.type), ['tool_result', 'tool_result', 'text'])
    }
  }
  assert.equal(f.bodies.length, 4)
})

test('Anthropic instruction adaptation keeps old content blocks as a prefix on retries and appended input', async t => {
  const c = config()
  const f = capture(t, c)
  const messages = [system('Base'), user('Question'), system('Skill instructions')]
  const original = JSON.stringify(messages)
  const before = await f.send(messages)
  assert.equal(JSON.stringify(messages), original, 'provider lowering must not modify persisted source roles')
  assert.equal(before.messages.at(-1).role, 'user')
  assert.equal(f.bodies[0].messages.at(-1).content.at(-1).text, 'Lens instruction update:\nSkill instructions')
  const previous = JSON.parse(JSON.stringify({ request: before, preparation: { cache_plan: before.cachePlan } }))
  const next = [...messages, user('New input'), assistant('Answer'), system('Recovery facts'), system('Another skill')]
  const after = await f.send(next, previous)
  assert.deepEqual(after.messages.slice(0, before.messages.length), before.messages)
  const blocks = body => body.messages.flatMap(message => message.content.map(part => ({ role: message.role, part })))
  const oldBlocks = blocks(f.bodies[0])
  assert.deepEqual(blocks(f.bodies[1]).slice(0, oldBlocks.length), oldBlocks)
  assert.deepEqual(f.bodies[1].system, f.bodies[0].system)
  assert.ok(f.bodies[1].messages.every(message => message.role !== 'system'))
  assert.deepEqual(f.bodies[1].messages.at(-1).content.map(part => part.text), [
    'Lens instruction update:\nRecovery facts', 'Lens instruction update:\nAnother skill'
  ])
  await f.send(next, { request: after, preparation: { cache_plan: after.cachePlan } })
  assert.deepEqual(f.bodies[2], f.bodies[1])
})

test('Anthropic adapts a late first system without inventing an initial header', async t => {
  const f = capture(t, config())
  const compiled = await f.send([user('Earlier history'), system('Late instructions')])
  assert.deepEqual(compiled.baseline.messages, [])
  assert.equal(f.bodies[0].system, undefined)
  assert.deepEqual(f.bodies[0].messages[0].content.map(part => part.text), ['Earlier history', 'Lens instruction update:\nLate instructions'])
})

test('Anthropic keeps late instruction identities and cache hints through appended input and persisted replay', async t => {
  const c = config()
  c.providerPromptCache = { enabled: true, minimumEligiblePrefixTokens: 1, maximumBreakpoints: 4 }
  c.providers.openai.promptCache = { mode: 'anthropic', ttl: '1h' }
  const f = capture(t, c)
  const messages = [system('Base'), user('Question'), {
    ...system('Skill instructions'), contextItemId: 'skill-snapshot',
    metadata: { purpose: 'skill', providerOptions: { anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } } } }
  }]
  const original = JSON.stringify(messages)
  const before = await f.send(messages)
  assert.equal(before.cachePlan.historyIds[2], 'skill-snapshot')
  assert.ok(before.cachePlan.breakpoints.includes(2))
  const oldBlocks = f.bodies[0].messages[0].content
  assert.deepEqual(oldBlocks.at(-1), { type: 'text', text: 'Lens instruction update:\nSkill instructions', cache_control: { type: 'ephemeral', ttl: '1h' } })
  const previous = JSON.parse(JSON.stringify({ request: before, preparation: { cache_plan: before.cachePlan } }))
  const next = [...messages, user('More input')]
  const after = await f.send(next, previous)
  assert.equal(JSON.stringify(messages), original)
  assert.deepEqual(after.baseline, before.baseline)
  assert.equal(after.cachePlan.entries[2].prefixDigest, before.cachePlan.entries[2].prefixDigest)
  assert.deepEqual(f.bodies[1].messages[0].content.slice(0, oldBlocks.length), oldBlocks)
  await f.send(next, JSON.parse(JSON.stringify({ request: after, preparation: { cache_plan: after.cachePlan } })))
  assert.deepEqual(f.bodies[2], f.bodies[1])
})
