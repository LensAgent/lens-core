import assert from 'node:assert/strict'
import console from 'node:console'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { parse } from 'jsonc-parser'
import { ConfigRuntime } from '../src/config/runtime.ts'
import { AiModelGateway, compileModelRequest } from '../src/runtime/model.ts'
import { adapterTarget } from '../src/runtime/manifests.ts'

const { AbortController, Response, URL, structuredClone } = globalThis
const template = parse(await readFile(new URL('../config/lens.example.jsonc', import.meta.url), 'utf8'))
const system = content => ({ role: 'system', content })
const user = content => ({ role: 'user', content })
const assistant = content => ({ role: 'assistant', content })

function config(mode) {
  const value = structuredClone(template)
  value.providers.openai.adapter = '@ai-sdk/anthropic'
  value.providers.openai.options = { apiKey: 'fixture' }
  value.providers.openai.promptCache = { mode: 'off' }
  if (mode !== undefined) value.providers.openai.lateSystemMessages = mode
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

test('Anthropic native instructions keep authority only at protocol-valid positions', async t => {
  const f = capture(t, config())
  await f.send([system('Base'), user('Question'), system('Update one'), system('Update two')])
  assert.deepEqual(f.bodies[0].messages.map(message => message.role), ['user', 'system'])
  assert.deepEqual(f.bodies[0].messages[1].content.map(part => part.text), ['Update one', 'Update two'])
  for (const messages of [
    [system('Base'), user('Question'), assistant('Answer'), system('Update')],
    [system('Base'), user('Question'), system('Update'), user('Later input')],
    [user('Question'), system('Update')]
  ]) await assert.rejects(f.send(messages), { code: 'MODEL_MESSAGE_ORDER_UNSUPPORTED' })
  assert.equal(f.bodies.length, 1, 'invalid native placement must fail before transport')
})

test('Anthropic explicit user adaptation keeps old content blocks as a prefix on retries and appended input', async t => {
  const c = config('user')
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
  await f.send(next, { request: after, preparation: { cache_plan: after.cachePlan } })
  assert.deepEqual(f.bodies[2], f.bodies[1])
})

test('Anthropic model override adapts a late first system without inventing an initial header', async t => {
  const c = config('native')
  c.providers.openai.models['gpt-5'].lateSystemMessages = 'user'
  const f = capture(t, c)
  const compiled = await f.send([user('Earlier history'), system('Late instructions')])
  assert.deepEqual(compiled.baseline.messages, [])
  assert.equal(f.bodies[0].system, undefined)
  assert.deepEqual(f.bodies[0].messages[0].content.map(part => part.text), ['Earlier history', 'Lens instruction update:\nLate instructions'])
  assert.equal(new ConfigRuntime('.').validate(JSON.stringify(c)).valid, true)
  c.providers.openai.adapter = '@ai-sdk/openai'
  assert.equal(new ConfigRuntime('.').validate(JSON.stringify(c)).valid, false)
})
