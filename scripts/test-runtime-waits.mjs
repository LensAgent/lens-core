import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getEventListeners } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { EventBus } from '../src/runtime/events.ts'
import { CallRuntime } from '../src/runtime/calls.ts'
import { Store } from '../src/store/store.ts'
import { openDatabase } from '../src/store/database.ts'

const { AbortController } = globalThis
const bus = () => new EventBus('test', { maxBufferedEvents: 1, maxBufferedBytes: 1 }, () => 0)
const publish = (events, projectId = 'p') => events.publish({ projectId, stateRevision: 1, changes: [] })

test('an overflowed subscription ends after its resync notice even if more events arrive', async () => {
  const events = new EventBus('test', { maxBufferedEvents: 2, maxBufferedBytes: 65536 }, () => 0)
  const subscription = events.subscribe('a', 'p')
  const signal = new AbortController().signal
  for (let i = 0; i < 4; i++) events.emit('p', i, 'runtime.notice', {})
  assert.equal((await subscription.next(signal)).type, 'snapshot.required')
  assert.equal(await subscription.next(signal), null)
  events.close()
})

test('condition reads cover changes before subscription and during the first read', async () => {
  const events = bus()
  const signal = new AbortController().signal
  let value = 'already committed'
  publish(events)
  assert.equal(await events.waitFor('p', () => value, signal), value)
  let reads = 0
  const waiting = events.waitFor('p', () => {
    if (++reads === 1) {
      value = 'committed during read'
      publish(events)
      return undefined
    }
    return value
  }, signal)
  assert.equal(await waiting, value)
  assert.equal(reads, 2)
  assert.equal(getEventListeners(signal, 'abort').length, 0)
  events.close()
})

test('bursts coalesce, all waiters wake, and other projects and stream traffic do not wake them', async () => {
  const events = bus()
  const signal = new AbortController().signal
  let ready = false
  let reads = 0
  const pending = Array.from({ length: 20 }, () => events.waitFor('p', () => {
    reads++
    return ready ? true : undefined
  }, new AbortController().signal))
  publish(events, 'other')
  events.emit('p', 1, 'attention.required', {})
  await delay(20)
  assert.equal(reads, 20)
  for (let i = 0; i < 20; i++) publish(events)
  await delay(20)
  assert.equal(reads, 40)
  ready = true
  publish(events)
  assert.deepEqual(await Promise.all(pending), Array(20).fill(true))
  publish(events)
  await delay(0)
  assert.equal(reads, 60, 'completed waits must unsubscribe')
  assert.equal(await events.waitFor('other', () => true, signal), true)
  events.close()
})

test('abort reasons, read errors, deadlines and shutdown clean up waiters', async () => {
  const events = bus()
  let reads = 0
  const read = () => { reads++; return undefined }
  const controller = new AbortController()
  controller.abort('caller reason')
  await assert.rejects(events.waitFor('p', read, controller.signal), error => error === 'caller reason')
  assert.equal(reads, 0)
  const live = new AbortController()
  const waiting = events.waitFor('p', read, live.signal)
  publish(events)
  live.abort(new Error('cancel now'))
  await assert.rejects(waiting, /cancel now/)
  const timeoutSignal = new AbortController().signal
  await assert.rejects(events.waitFor('p', read, timeoutSignal, { ms: 30, error: new Error('deadline') }), /deadline/)
  await assert.rejects(events.waitFor('p', () => { throw new Error('read failed') }, timeoutSignal), /read failed/)
  const closing = events.waitFor('p', read, timeoutSignal)
  events.close()
  await assert.rejects(closing, /Event bus closed/)
  await assert.rejects(events.waitFor('p', read, timeoutSignal), /Event bus closed/)
  const doneReads = reads
  publish(events)
  await delay(40)
  assert.equal(reads, doneReads)
  assert.equal(getEventListeners(live.signal, 'abort').length, 0)
  assert.equal(getEventListeners(timeoutSignal, 'abort').length, 0)
})

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'lens-waits-'))
  const db = openDatabase(root, 'test.db')
  const events = bus()
  const store = new Store(db, events)
  const calls = new CallRuntime(store, {}, {}, {}, events)
  t.after(async () => { events.close(); await store.close(); await rm(root, { recursive: true, force: true }) })
  const project = store.createProject('waits', [root])
  const workspace = store.listWorkspaces(project.id)[0]
  const task = store.createTask(project.id, 'waits')
  const session = store.createSession(project.id, task.id, 'waits')
  const createAgent = () => store.createAgent(project.id, {
    taskId: task.id, sessionId: session.id, name: 'waits',
    model: 'openai/gpt-5', modelReasoningEffort: 'none', policyPreset: 'Read', capabilities: {}, loadedCapabilities: []
  })
  const source = createAgent()
  const target = createAgent()
  const createCall = () => store.createCall(project.id, {
    workspaceId: workspace.id, agentId: source.id, source: 'user', capabilityId: 'system_echo', arguments: {}, effect: 'read_only', state: 'QUEUED'
  })
  // Count executed SQL reads, not Store method calls or prepared statements.
  const queries = []
  const prepare = db.prepare.bind(db)
  t.mock.method(db, 'prepare', sql => {
    const statement = prepare(sql)
    if (/^\s*(SELECT|WITH)\b/i.test(sql)) {
      for (const method of ['get', 'all']) {
        const execute = statement[method].bind(statement)
        statement[method] = (...args) => { queries.push({ sql, args }); return execute(...args) }
      }
    }
    return statement
  })
  return { root, db, events, store, calls, project, source, target, createCall, queries }
}

test('CallRuntime waits have zero idle SQL reads and cover partial completion and precompleted calls', { timeout: 5000 }, async t => {
  const f = await fixture(t)
  const a = f.createCall()
  const b = f.createCall()
  const signal = new AbortController().signal
  f.queries.length = 0
  const waiting = f.calls.waitAll(f.project.id, [a.id, b.id], signal)
  const initial = f.queries.length
  await delay(300)
  const idle = f.queries.length - initial
  t.diagnostic(`CallRuntime: initial SELECTs=${initial}, idle 300ms SELECTs=${idle}`)
  assert.equal(idle, 0)
  f.store.startCall(f.project.id, a.id)
  f.store.completeCall(f.project.id, a.id, 'success', {})
  let done = false
  void waiting.then(() => { done = true })
  await delay(20)
  assert.equal(done, false)
  f.store.startCall(f.project.id, b.id)
  f.store.completeCall(f.project.id, b.id, 'success', {})
  assert.ok((await waiting).every(call => call.state === 'TERMINAL'))
  assert.equal((await f.calls.waitAll(f.project.id, [a.id], signal))[0].state, 'TERMINAL')
  assert.deepEqual(await f.calls.waitAll(f.project.id, [], signal), [])
  const controller = new AbortController()
  const cancelled = f.calls.waitAll(f.project.id, [f.createCall().id], controller.signal)
  controller.abort(new Error('stop calls'))
  await assert.rejects(cancelled, /stop calls/)
  await assert.rejects(f.calls.waitAll(f.project.id, [a.id], controller.signal), /stop calls/)
})

test('Subagent waits have zero idle SQL reads, receive messages and honor cursors and terminal state', { timeout: 5000 }, async t => {
  const f = await fixture(t)
  const { store, project, source, target } = f
  store.enqueueMessage(project.id, target.id, 'work')
  const signal = new AbortController().signal
  const wait = cursor => store.waitForAgents(project.id, source.id, { agent_ids: [target.id], timeout_ms: 2000, cursor }, signal)
  f.queries.length = 0
  const waiting = wait()
  const initial = f.queries.length
  await delay(300)
  const idle = f.queries.length - initial
  t.diagnostic(`Store.waitForAgents: initial SELECTs=${initial}, idle 300ms SELECTs=${idle}`)
  assert.equal(idle, 0)
  const report = store.enqueueMessage(project.id, source.id, 'report', target.id)
  const result = await waiting
  assert.equal(result.events[0].message.id, report.message.id)
  assert.equal((await wait()).events[0].message.id, report.message.id, 'pre-subscription message is visible')
  const next = wait(result.cursor)
  store.cancelAgent(project.id, target.id)
  assert.equal((await next).events[0].run.outcome, 'cancelled')
  assert.equal((await wait(result.cursor)).events[0].run.outcome, 'cancelled', 'pre-subscription completion is visible')
})

test('Subagent timeout and abort stop SQL reads and detach AbortSignal listeners', { timeout: 5000 }, async t => {
  const f = await fixture(t)
  f.store.enqueueMessage(f.project.id, f.target.id, 'work')
  const controller = new AbortController()
  const wait = (ms, signal) => f.store.waitForAgents(f.project.id, f.source.id, { agent_ids: [f.target.id], timeout_ms: ms }, signal)
  assert.equal((await wait(40, controller.signal)).status, 'timeout')
  const pending = wait(1000, controller.signal)
  controller.abort(new Error('stop subagent'))
  await assert.rejects(pending, /stop subagent/)
  const count = f.queries.length
  publish(f.events, f.project.id)
  await delay(60)
  assert.equal(f.queries.length, count)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
})

test('another project finishes while the first waits, without querying the first project again', { timeout: 5000 }, async t => {
  const f = await fixture(t)
  const a = f.createCall()
  const other = f.store.createProject('other', [join(f.root, 'other')])
  const workspace = f.store.listWorkspaces(other.id)[0]
  const task = f.store.createTask(other.id, 'other')
  const session = f.store.createSession(other.id, task.id, 'other')
  const agent = f.store.createAgent(other.id, { taskId: task.id, sessionId: session.id, name: 'other',
    model: 'test/model', modelReasoningEffort: 'none', policyPreset: 'Read', capabilities: {}, loadedCapabilities: [] })
  const b = f.store.createCall(other.id, { workspaceId: workspace.id, agentId: agent.id, source: 'user', capabilityId: 'system_echo', arguments: {}, effect: 'read_only', state: 'QUEUED' })
  const controller = new AbortController()
  const waitingA = f.calls.waitAll(f.project.id, [a.id], controller.signal)
  const waitingB = f.calls.waitAll(other.id, [b.id], new AbortController().signal)
  f.queries.length = 0
  f.store.startCall(other.id, b.id)
  f.store.completeCall(other.id, b.id, 'success', {})
  assert.equal((await waitingB)[0].state, 'TERMINAL')
  assert.equal(f.queries.filter(query => query.args.includes(a.id)).length, 0)
  controller.abort(new Error('release first project'))
  await assert.rejects(waitingA, /release first project/)
})
