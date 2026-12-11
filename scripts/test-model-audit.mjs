import { readCompressedLines } from './helpers/compressed-lines.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsPromises, { mkdtemp, mkdir, readFile, rm, access } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parse } from 'jsonc-parser'
import { ModelAuditLog, sha256 } from '../src/runtime/model-audit.ts'
import { AiModelGateway } from '../src/runtime/model.ts'
import { adapterTarget } from '../src/runtime/manifests.ts'

const { AbortController, ReadableStream, Response, TextEncoder, URL, structuredClone } = globalThis
const template = parse(await readFile(new URL('../config/lens.example.jsonc', import.meta.url), 'utf8'))

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'lens-model-audit-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test('model audit serializes async durable writes and close drains accepted records before sealing', async t => {
  const root = await directory(t)
  const enteredSync = Promise.withResolvers()
  const releaseSync = Promise.withResolvers()
  const originalOpen = fsPromises.open
  let syncs = 0
  const openMock = t.mock.method(fsPromises, 'open', async (...args) => {
    const handle = await originalOpen(...args)
    if (args[1] === 'a+') {
      const sync = handle.sync.bind(handle)
      handle.sync = async () => {
        syncs++
        if (syncs === 1) { enteredSync.resolve(); await releaseSync.promise }
        await sync()
      }
    }
    return handle
  })
  const syncMock = t.mock.method(fs, 'fsyncSync', () => { throw new Error('Synchronous audit fsync') })
  syncBuiltinESMExports()
  t.after(() => { openMock.mock.restore(); syncMock.mock.restore(); syncBuiltinESMExports() })
  const log = new ModelAuditLog(join(root, 'segment.active.zlog'))
  let confirmed = false
  const writes = Promise.all([1, 2, 3].map(ordinal => log.append({ event_type: 'test', ordinal }))).then(() => { confirmed = true })
  const closing = log.close()
  assert.equal(log.close(), closing)
  await assert.rejects(log.append({ event_type: 'late' }), /closed/)
  await enteredSync.promise
  assert.equal(confirmed, false, 'durable acknowledgement waits for fsync without blocking the event loop')
  await assert.rejects(access(log.sealedPath), { code: 'ENOENT' })
  releaseSync.resolve()
  await writes
  await closing
  assert.equal(syncs, 3)
  const { lines } = await readCompressedLines(log.sealedPath, 100000)
  const records = lines.map(line => JSON.parse(line))
  assert.deepEqual(records.map(record => [record.sequence, record.ordinal]), [[1, 1], [2, 2], [3, 3]])
  let previous = null
  for (const { hash, ...record } of records) {
    assert.equal(record.previous_hash, previous)
    assert.equal(hash, sha256(JSON.stringify(record)))
    previous = hash
  }
})

test('failed audit writes reject queued calls and close without sealing or resuming the log', async t => {
  const root = await directory(t)
  const path = join(root, 'unwritable.active.zlog')
  await mkdir(path)
  const log = new ModelAuditLog(path)
  const results = await Promise.allSettled([log.append({ event_type: 'first' }), log.append({ event_type: 'queued' })])
  assert.ok(results.every(result => result.status === 'rejected'))
  assert.equal(results[1].reason, results[0].reason)
  await rm(path, { recursive: true })
  await assert.rejects(log.append({ event_type: 'later' }), error => error === results[0].reason)
  await assert.rejects(log.close(), error => error === results[0].reason)
  await assert.rejects(access(path), { code: 'ENOENT' })
  await assert.rejects(access(log.sealedPath), { code: 'ENOENT' })
})

function gateway(audit) {
  const config = structuredClone(template)
  config.providers.openai.adapter = '@ai-sdk/openai-compatible'
  config.providers.openai.options = { baseURL: 'https://model.invalid/v1' }
  config.providers.openai.promptCache = { mode: 'off' }
  return new AiModelGateway({ current: { config } }, adapterTarget('node'), undefined, audit)
}

function response() {
  const events = [
    { id: 'fixture', object: 'chat.completion.chunk', created: 0, model: 'gpt-5', choices: [{ index: 0, delta: { role: 'assistant', content: 'answer' }, finish_reason: null }] },
    { id: 'fixture', object: 'chat.completion.chunk', created: 0, model: 'gpt-5', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }
  ]
  return new Response(`${events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
}

async function collect(model, outputs = []) {
  const request = { model: 'openai/gpt-5', reasoningEffort: null, messages: [{ role: 'user', content: 'question' }], tools: [], signal: new AbortController().signal }
  for await (const event of model.stream(request)) outputs.push(event)
  return outputs
}

test('model transport and final response await audit confirmation and reuse the request manifest', async t => {
  const started = Promise.withResolvers()
  const allowSend = Promise.withResolvers()
  const completed = Promise.withResolvers()
  const allowComplete = Promise.withResolvers()
  const records = []
  const outputs = []
  let sent = 0
  t.mock.method(globalThis, 'fetch', async () => { sent++; return response() })
  const model = gateway({ async append(event) {
    records.push(event)
    if (event.event_type === 'model_send_started') { started.resolve(); await allowSend.promise }
    if (event.event_type === 'model_stream_completed') { completed.resolve(); await allowComplete.promise }
  } })
  const pending = collect(model, outputs)
  await started.promise
  assert.equal(sent, 0)
  allowSend.resolve()
  await completed.promise
  assert.equal(sent, 1)
  assert.equal(outputs.some(event => event.type === 'response'), false)
  allowComplete.resolve()
  await pending
  assert.ok(outputs.some(event => event.type === 'response'))
  assert.deepEqual(records.map(record => record.event_type), ['model_send_started', 'model_response_headers', 'model_stream_completed'])
  assert.ok(records.every(record => record.input_manifest === records[0].input_manifest))
  assert.equal(records[0].input_manifest[0].content_sha256, sha256('question'))
})

for (const failedEvent of ['model_send_started', 'model_response_headers', 'model_stream_completed']) {
  test(`audit failure at ${failedEvent} rejects the model without reporting a transport failure or success`, async t => {
    const failure = new Error('Audit persistence failed')
    const records = []
    const outputs = []
    let sent = 0
    t.mock.method(console, 'error', () => {})
    t.mock.method(globalThis, 'fetch', async () => { sent++; return response() })
    const model = gateway({ async append(event) {
      records.push(event.event_type)
      if (event.event_type === failedEvent) throw failure
    } })
    await assert.rejects(collect(model, outputs), error => error === failure || error.cause === failure)
    assert.equal(sent, failedEvent === 'model_send_started' ? 0 : 1)
    assert.equal(records.at(-1), failedEvent)
    assert.equal(records.includes('model_send_failed'), false)
    assert.equal(records.includes('model_stream_incomplete'), false, 'a failed sink is not retried from finally')
    assert.equal(outputs.some(event => event.type === 'response' || event.type === 'end'), false)
  })
}

test('transport failure and failure to record it preserve both errors', async t => {
  const transportFailure = new Error('Transport failed')
  const auditFailure = new Error('Audit persistence failed')
  t.mock.method(console, 'error', () => {})
  t.mock.method(globalThis, 'fetch', async () => { throw transportFailure })
  const model = gateway({ async append(event) { if (event.event_type === 'model_send_failed') throw auditFailure } })
  await assert.rejects(collect(model), error => {
    const failure = error instanceof AggregateError ? error : error.cause
    assert.ok(failure instanceof AggregateError)
    assert.deepEqual(failure.errors, [transportFailure, auditFailure])
    return true
  })
})

for (const cancellationFails of [false, true]) {
  test(`response header audit failure cancels the provider stream${cancellationFails ? ' and preserves cancellation failure' : ''}`, async t => {
    const auditFailure = new Error('Audit persistence failed')
    const cancellationFailure = new Error('Response cancellation failed')
    const cancellations = []
    const records = []
    const outputs = []
    const body = new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n')) },
      cancel(reason) {
        cancellations.push(reason)
        if (cancellationFails) throw cancellationFailure
      }
    })
    t.mock.method(console, 'error', () => {})
    t.mock.method(globalThis, 'fetch', async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }))
    const model = gateway({ async append(event) {
      records.push(event.event_type)
      if (event.event_type === 'model_response_headers') throw auditFailure
    } })
    await assert.rejects(collect(model, outputs), error => {
      if (!cancellationFails) return error === auditFailure || error.cause === auditFailure
      const failure = error instanceof AggregateError ? error : error.cause
      assert.ok(failure instanceof AggregateError)
      assert.equal(failure.cause, auditFailure)
      assert.deepEqual(failure.errors, [auditFailure, cancellationFailure])
      return true
    })
    assert.deepEqual(cancellations, [auditFailure])
    assert.deepEqual(records, ['model_send_started', 'model_response_headers'])
    assert.equal(outputs.some(event => event.type === 'text' || event.type === 'response' || event.type === 'end'), false)
  })
}
