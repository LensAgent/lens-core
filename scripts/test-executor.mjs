import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { test } from 'node:test'
import { ExecutorClient, ExecutorCallError } from '../src/adapters/executor.ts'

const { AbortController, queueMicrotask } = globalThis

test('already cancelled RPC never reaches the transport', async () => {
  let invoked = false
  const client = new ExecutorClient({ health() { invoked = true } }, {})
  const controller = new AbortController()
  const reason = new Error('cancelled before dispatch')
  controller.abort(reason)
  await assert.rejects(client.health(controller.signal), error => error === reason)
  assert.equal(invoked, false)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
})

test('RPC success, transport failure and synchronous throw all remove cancellation listeners', async () => {
  for (const outcome of ['success', 'failure', 'throw']) {
    let cancellations = 0
    const client = new ExecutorClient({ health(_request, _metadata, _options, callback) {
      if (outcome === 'throw') throw new Error('invoke failed')
      queueMicrotask(() => callback(outcome === 'failure' ? { code: 14, details: 'unavailable' } : null, {}))
      return { cancel() { cancellations++ } }
    } }, {})
    const controller = new AbortController()
    for (let i = 0; i < 20; i++) {
      const pending = client.health(controller.signal)
      if (outcome === 'success') assert.deepEqual(await pending, {})
      else await assert.rejects(pending, outcome === 'failure' ? ExecutorCallError : /invoke failed/)
      assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
    }
    controller.abort()
    assert.equal(cancellations, 0)
  }
})

test('in-flight cancellation cancels the transport and removes the listener', async () => {
  let cancellations = 0
  const client = new ExecutorClient({ health(_request, _metadata, _options, callback) {
    return { cancel() { cancellations++; queueMicrotask(() => callback({ code: 1, details: 'cancelled' })) } }
  } }, {})
  const controller = new AbortController()
  const pending = client.health(controller.signal)
  controller.abort()
  await assert.rejects(pending, error => error instanceof ExecutorCallError && error.grpcCode === 1)
  assert.equal(cancellations, 1)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
})
