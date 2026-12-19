import { fixturePair } from './helpers/access.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getEventListeners } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { openDatabase } from '../src/store/database.ts'
import { Store } from '../src/store/store.ts'
import { EventBus } from '../src/runtime/events.ts'
import { CapabilityRegistry } from '../src/runtime/capabilities.ts'
import { adapterTarget, capabilityManifest } from '../src/runtime/manifests.ts'
import { Scheduler } from '../src/runtime/scheduler.ts'
import { CallRuntime } from '../src/runtime/calls.ts'
import { policyPrompt } from '../src/runtime/policy.ts'
import { createServer } from '../src/http/server.ts'
import { authorityAllows } from '../src/contracts/authorization.ts'

const { AbortController, AbortSignal } = globalThis

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'lens-admission-'))
  const db = openDatabase(root, 'test.db')
  const events = new EventBus('test', { maxBufferedEvents: 100, maxBufferedBytes: 1000000 }, () => 0)
  const store = new Store(db, events)
  const project = store.createProject('test', [root])
  const workspace = store.listWorkspaces(project.id)[0]
  const task = store.createTask(project.id, 'test')
  const session = store.createSession(project.id, task.id, 'test')
  const agent = store.createAgent(project.id, {
    taskId: task.id, sessionId: session.id,
    name: 'test', model: 'fixture/model', modelReasoningEffort: 'none', policyPreset: 'Ask',
    capabilities: { fixture_tool: 'ask', programmatic_tool_run: 'full_access' },
    loadedCapabilities: ['fixture_tool', 'programmatic_tool_run']
  })
  store.enqueueMessage(project.id, agent.id, 'Execute the tools in order.', undefined,
    options.authorization === undefined ? undefined : { clientId: options.authorization.clientId, key: 'start', operation: 'message', digest: 'start', authorization: options.authorization })
  const { step } = store.claimRun(project.id, agent.id)
  const schema = { type: 'object', additionalProperties: false, properties: { label: { type: 'string' } } }
  const attempt = store.createAttempt(project.id, {
    agentId: agent.id, stepId: step.id, kind: 'agent', model: 'fixture/model',
    profileId: 'fixture', profileVersion: 1, profileDigest: 'fixture', configDigest: 'fixture',
    contextRevision: store.getAgent(project.id, agent.id).context_revision,
    request: {}, preparation: {}, capabilities: [
      { id: 'fixture_tool', schema }, { id: 'programmatic_tool_run', schema: { type: 'object' } }
    ]
  })
  store.transitionAttempt(project.id, attempt.id, 'PREPARED', 'RUNNING')
  store.transitionAttempt(project.id, attempt.id, 'RUNNING', 'TERMINAL', 'success')
  const registry = new CapabilityRegistry(adapterTarget('node'))
  const executions = []
  const invocations = []
  const definition = {
    id: 'fixture_tool', title: 'Fixture', description: 'Record the invocation.', adapterId: 'fixture',
    effect: 'read_only', loadMode: 'eager', outputLimitBytes: 1000, inputSchema: schema
  }
  registry.register({ definition, manifest: capabilityManifest(definition), claims: () => [],
    adapter: { id: 'fixture', execute: async invocation => {
      executions.push(invocation.arguments.label)
      invocations.push(invocation)
      return { content: invocation.arguments }
    } }
  })
  const scheduler = new Scheduler({ instanceMax: 1, perStepMax: 1, perAdapterMax: 1 })
  const calls = new CallRuntime(store, registry, scheduler, {
    async save(_, artifacts) { assert.deepEqual(artifacts, []); return [] }
  }, events, options.authorize)
  const app = createServer({
    config: { current: { config: { tls: { enabled: false }, listen: { host: '127.0.0.1' } } } },
    pair: fixturePair(),
    store, events, runtime: () => ({ calls }), defaultProjectId: project.id,
    observability: { record() {} }, ready: () => ({ mode: 'full', blockers: [] })
  })
  let expectedCloseFailure
  t.after(async () => {
    await app.close()
    if (expectedCloseFailure) await assert.rejects(calls.close(), expectedCloseFailure)
    else await calls.close()
    scheduler.close()
    events.close()
    await store.close()
    await rm(root, { recursive: true, force: true })
  })
  const partition = () => store.createPartition(project.id, step.id, 'serial')
  const call = (partitionId, label, options = {}) => store.createCall(project.id, {
    workspaceId: workspace.id, agentId: agent.id, stepId: step.id, attemptId: attempt.id,
    partitionId, source: 'llm', capabilityId: 'fixture_tool', providerCallId: label,
    arguments: { label }, effect: 'read_only', policy: 'ask', state: 'QUEUED', ...options
  })
  return { root, db, store, events, project, workspace, agent, step, attempt, schema, registry,
    scheduler, calls, app, executions, invocations, partition, call,
    expectCloseFailure(error) { expectedCloseFailure = error } }
}

for (const route of ['approve', 'answer']) {
  for (const predecessor of ['success', 'failed', 'reject', 'cancel']) {
    test(`HTTP ${route} keeps a later partition blocked until predecessor ${predecessor}`, { timeout: 5000 }, async t => {
      const f = await fixture(t)
      const first = f.call(f.partition().id, 'first', {
        state: 'WAITING', waitReason: 'user_input', prompt: policyPrompt('fixture_tool')
      })
      const second = f.call(f.partition().id, 'second', {
        state: 'WAITING', waitReason: 'user_input',
        prompt: route === 'approve' ? policyPrompt('fixture_tool') : { question: 'Choose', options: [], allow_freeform: true }
      })
      const response = await f.app.inject({ method: 'POST', url: `/api/v1/calls/${second.id}/${route}`,
        payload: { expected_revision: second.revision, ...(route === 'answer' ? { answer: 'yes' } : {}) } })
      assert.equal(response.statusCode, 200, response.body)
      await delay(20)
      assert.equal(f.store.getCall(f.project.id, second.id).state, 'QUEUED')
      assert.deepEqual(f.executions, [])
      if (predecessor === 'reject' || predecessor === 'cancel') f.store.decideCall(f.project.id, first.id, predecessor)
      else {
        f.store.decideCall(f.project.id, first.id, 'approve')
        f.store.startCall(f.project.id, first.id)
        f.store.completeCall(f.project.id, first.id, predecessor, {})
      }
      await f.calls.waitAll(f.project.id, [second.id], AbortSignal.timeout(1000))
      assert.deepEqual(f.executions, ['second'])
      assert.equal(f.store.getCall(f.project.id, second.id).outcome, 'success')
    })
  }
}

test('blocked admission is checked in the start transaction without changing revision', async t => {
  const f = await fixture(t)
  f.call(f.partition().id, 'first', { state: 'WAITING', waitReason: 'user_input', prompt: policyPrompt('fixture_tool') })
  const second = f.call(f.partition().id, 'second')
  const revision = f.store.stateRevision()
  assert.throws(() => f.store.startCall(f.project.id, second.id), { code: 'CALL_BLOCKED' })
  assert.equal(f.store.stateRevision(), revision)
  assert.equal(f.store.getCall(f.project.id, second.id).state, 'QUEUED')
})

test('an authorized member of a parallel partition can run while its sibling waits', async t => {
  const f = await fixture(t)
  const partition = f.store.createPartition(f.project.id, f.step.id, 'parallel')
  const waiting = f.call(partition.id, 'waiting', { state: 'WAITING', waitReason: 'user_input', prompt: policyPrompt('fixture_tool') })
  const ready = f.call(partition.id, 'ready')
  f.calls.dispatch(f.project.id, ready.id)
  await f.calls.waitAll(f.project.id, [ready.id], AbortSignal.timeout(1000))
  assert.equal(f.store.getCall(f.project.id, waiting.id).state, 'WAITING')
  assert.deepEqual(f.executions, ['ready'])
})

test('a partition that becomes blocked during scheduler admission waits without failing', async t => {
  const f = await fixture(t)
  const earlier = f.partition()
  const later = f.call(f.partition().id, 'later')
  await f.scheduler.acquire('holder', 'fixture', f.step.id, [], () => {})
  let entered
  const waiting = new Promise(resolve => { entered = resolve })
  const acquire = f.scheduler.acquire.bind(f.scheduler)
  t.mock.method(f.scheduler, 'acquire', (...args) => {
    if (args[0] === later.id) entered()
    return acquire(...args)
  })
  try {
    f.calls.dispatch(f.project.id, later.id)
    await waiting
    const predecessor = f.call(earlier.id, 'first', { state: 'WAITING', waitReason: 'user_input', prompt: policyPrompt('fixture_tool') })
    f.scheduler.release('holder')
    await delay(20)
    assert.equal(f.store.getCall(f.project.id, later.id).state, 'QUEUED')
    assert.deepEqual(f.executions, [])
    f.store.decideCall(f.project.id, predecessor.id, 'reject')
    await f.calls.waitAll(f.project.id, [later.id], AbortSignal.timeout(1000))
    assert.deepEqual(f.executions, ['later'])
  } finally { f.scheduler.release('holder') }
})

test('ordering waits are event-driven, hold no lease and detach on cancellation', async t => {
  const f = await fixture(t)
  const first = f.call(f.partition().id, 'first', { state: 'WAITING', waitReason: 'user_input', prompt: policyPrompt('fixture_tool') })
  const second = f.call(f.partition().id, 'second')
  const controller = new AbortController()
  let reads = 0
  const prepare = f.db.prepare.bind(f.db)
  t.mock.method(f.db, 'prepare', sql => {
    const statement = prepare(sql)
    if (/^\s*(SELECT|WITH)\b/iu.test(sql)) for (const name of ['get', 'all']) {
      const execute = statement[name].bind(statement)
      statement[name] = (...args) => { reads++; return execute(...args) }
    }
    return statement
  })
  f.calls.dispatch(f.project.id, second.id, controller.signal)
  await delay(20)
  const initial = reads
  await delay(60)
  assert.equal(reads, initial)
  const direct = f.store.createCall(f.project.id, { workspaceId: f.workspace.id, agentId: f.agent.id, source: 'user',
    capabilityId: 'fixture_tool', arguments: { label: 'direct' }, effect: 'read_only', state: 'QUEUED' })
  f.calls.dispatch(f.project.id, direct.id)
  await f.calls.waitAll(f.project.id, [direct.id], AbortSignal.timeout(1000))
  assert.deepEqual(f.executions, ['direct'])
  controller.abort(new Error('stop'))
  await f.calls.waitAll(f.project.id, [second.id], AbortSignal.timeout(1000))
  await delay(0)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  f.store.decideCall(f.project.id, first.id, 'reject')
  await delay(20)
  assert.deepEqual(f.executions, ['direct'])
})

test('an invalid queued tool fails without starting or bypassing an earlier partition', async t => {
  const f = await fixture(t)
  f.call(f.partition().id, 'first', { state: 'WAITING', waitReason: 'user_input', prompt: policyPrompt('fixture_tool') })
  const second = f.call(f.partition().id, 'invalid', { arguments: { label: 123 } })
  f.store.failQueuedCall(f.project.id, second.id, 'CAPABILITY_ARGUMENT_INVALID', 'Invalid label.', { error_code: 'CAPABILITY_ARGUMENT_INVALID' })
  const current = f.store.getCall(f.project.id, second.id)
  assert.equal(current.outcome, 'failed')
  assert.equal(current.outcome_unknown, false)
  assert.equal(current.result.error_code, 'CAPABILITY_ARGUMENT_INVALID')
  assert.deepEqual(f.executions, [])
})

test('a predecessor finishing during waiter subscription cannot lose the wakeup', async t => {
  const f = await fixture(t)
  const first = f.call(f.partition().id, 'first', { state: 'WAITING', waitReason: 'user_input', prompt: policyPrompt('fixture_tool') })
  const second = f.call(f.partition().id, 'second')
  const subscribe = f.events.onProjectChange.bind(f.events)
  let armed = true
  t.mock.method(f.events, 'onProjectChange', (...args) => {
    const unsubscribe = subscribe(...args)
    if (armed) {
      armed = false
      f.store.decideCall(f.project.id, first.id, 'reject')
    }
    return unsubscribe
  })
  f.calls.dispatch(f.project.id, second.id)
  await f.calls.waitAll(f.project.id, [second.id], AbortSignal.timeout(1000))
  assert.deepEqual(f.executions, ['second'])
})

test('removing a blocked capability prevents execution when its predecessor finishes', async t => {
  const f = await fixture(t)
  const first = f.call(f.partition().id, 'first', { state: 'WAITING', waitReason: 'user_input', prompt: policyPrompt('fixture_tool') })
  const second = f.call(f.partition().id, 'second')
  f.calls.dispatch(f.project.id, second.id)
  await delay(0)
  f.registry.prepareAdapterReplacement('fixture', [])()
  f.store.decideCall(f.project.id, first.id, 'reject')
  await f.calls.waitAll(f.project.id, [second.id], AbortSignal.timeout(1000))
  assert.equal(f.store.getCall(f.project.id, second.id).result.error_code, 'CAPABILITY_NOT_FOUND')
  assert.deepEqual(f.executions, [])
})

test('the frozen contract is rechecked after a scheduler wait and inside start', async t => {
  const f = await fixture(t)
  await f.scheduler.acquire('holder', 'fixture', f.step.id, [], () => {})
  const queued = f.call(f.partition().id, 'queued')
  let entered
  const waiting = new Promise(resolve => { entered = resolve })
  const acquire = f.scheduler.acquire.bind(f.scheduler)
  t.mock.method(f.scheduler, 'acquire', (...args) => {
    if (args[0] === queued.id) entered()
    return acquire(...args)
  })
  try {
    f.calls.dispatch(f.project.id, queued.id)
    await waiting
    assert.throws(() => f.store.replaceCapabilities(f.project.id, f.agent.id, { fixture_tool: 'read_only' }, ['fixture_tool']), { code: 'AGENT_BUSY' })
    const definition = { ...f.registry.get('fixture_tool'), inputSchema: { ...f.schema, additionalProperties: true } }
    f.registry.prepareAdapterReplacement('fixture', [{
      definition, manifest: capabilityManifest(definition), claims: () => [],
      adapter: { id: 'fixture', execute: async () => { f.executions.push('unexpected'); return { content: {} } } }
    }])()
    f.scheduler.release('holder')
    await f.calls.waitAll(f.project.id, [queued.id], AbortSignal.timeout(1000))
    assert.equal(f.store.getCall(f.project.id, queued.id).result.error_code, 'CAPABILITY_MANIFEST_CHANGED')
    assert.deepEqual(f.executions, [])
  } finally { f.scheduler.release('holder') }
})

test('parent cancellation reaches a nested scheduler wait without its parent signal', async t => {
  const f = await fixture(t)
  const parent = f.call(f.partition().id, 'parent', { capabilityId: 'programmatic_tool_run', policy: 'full_access', arguments: {} })
  f.store.startCall(f.project.id, parent.id)
  const nested = f.call(f.partition().id, 'nested', { source: 'program', parentCallId: parent.id })
  await f.scheduler.acquire('holder', 'fixture', f.step.id, [], () => {})
  try {
    f.calls.dispatch(f.project.id, nested.id)
    await delay(20)
    f.calls.cancel(f.project.id, parent.id)
    await f.calls.waitAll(f.project.id, [nested.id], AbortSignal.timeout(1000))
    assert.equal(f.store.getCall(f.project.id, nested.id).outcome, 'cancelled')
    f.scheduler.release('holder')
    await delay(20)
    assert.deepEqual(f.executions, [])
  } finally { f.scheduler.release('holder') }
})

test('nested admission rejects inactive parents, mismatched ownership and excluded selection', async t => {
  for (const scenario of ['inactive', 'ownership', 'selection', 'frozen']) {
    await t.test(scenario, async t => {
      const f = await fixture(t)
      const parent = f.call(f.partition().id, 'parent', {
        capabilityId: 'programmatic_tool_run', policy: 'full_access',
        arguments: scenario === 'selection' ? { capabilityIds: [] } : {}
      })
      if (scenario !== 'inactive') f.store.startCall(f.project.id, parent.id)
      const nested = f.call(f.partition().id, 'nested', { source: 'program', parentCallId: parent.id,
        ...(scenario === 'ownership' ? { stepId: undefined } : {}) })
      if (scenario === 'frozen') f.db.prepare("DELETE FROM attempt_capabilities WHERE capability_id = 'fixture_tool'").run()
      f.calls.dispatch(f.project.id, nested.id)
      await f.calls.waitAll(f.project.id, [nested.id], AbortSignal.timeout(1000))
      const current = f.store.getCall(f.project.id, nested.id)
      assert.equal(current.outcome, 'failed')
      assert.equal(current.outcome_unknown, false)
      assert.equal(current.result.error_code,
        scenario === 'inactive' ? 'CALL_PARENT_INACTIVE' : scenario === 'ownership' ? 'CALL_PARENT_INVALID' : 'CAPABILITY_NOT_LOADED')
      assert.deepEqual(f.executions, [])
    })
  }
})

test('storage failure is contained, closes admission and is reported by close', async t => {
  const f = await fixture(t)
  const queued = f.call(f.partition().id, 'queued')
  const failure = new Error('storage unavailable')
  f.expectCloseFailure(failure)
  const mock = t.mock.method(f.store, 'getCall', () => { throw failure })
  f.calls.dispatch(f.project.id, queued.id)
  await delay(0)
  assert.throws(() => f.calls.dispatch(f.project.id, queued.id), { code: 'CALL_RUNTIME_CLOSED' })
  await assert.rejects(f.calls.close(), failure)
  mock.mock.restore()
  assert.equal(f.store.getCall(f.project.id, queued.id).state, 'QUEUED')
  assert.equal(f.store.getCall(f.project.id, queued.id).result, null)
})

test('closing a blocked runtime prevents later dispatch and execution', async t => {
  const f = await fixture(t)
  const first = f.call(f.partition().id, 'first', { state: 'WAITING', waitReason: 'user_input', prompt: policyPrompt('fixture_tool') })
  const second = f.call(f.partition().id, 'second')
  f.calls.dispatch(f.project.id, second.id)
  await delay(0)
  await f.calls.close()
  assert.throws(() => f.calls.dispatch(f.project.id, first.id), { code: 'CALL_RUNTIME_CLOSED' })
  f.store.decideCall(f.project.id, first.id, 'reject')
  await delay(20)
  assert.deepEqual(f.executions, [])
  assert.equal(f.store.getCall(f.project.id, second.id).outcome, 'cancelled')
})

test('revocation while waiting for a scheduler slot prevents adapter execution', async t => {
  const authorization = { clientId: 'client-a', authEpoch: 1, policyRevision: 1, permissions: ['run.start', 'project.read'], projectIds: ['*'] }
  let revoked = false
  const f = await fixture(t, { authorization, authorize(value, permission, projectId) {
    if (revoked || !authorityAllows(value, permission, projectId)) throw Object.assign(new Error('revoked'), { code: 'PERMISSION_DENIED' })
    return value
  } })
  await f.scheduler.acquire('holder', 'fixture', f.step.id, [], () => {})
  let entered
  const waiting = new Promise(resolve => { entered = resolve })
  const acquire = f.scheduler.acquire.bind(f.scheduler)
  t.mock.method(f.scheduler, 'acquire', (...args) => { if (args[0] !== 'holder') entered(); return acquire(...args) })
  const call = f.call(f.partition().id, 'revoked')
  f.calls.dispatch(f.project.id, call.id)
  await waiting
  revoked = true
  f.scheduler.release('holder')
  await f.calls.waitAll(f.project.id, [call.id], AbortSignal.timeout(1000))
  assert.deepEqual(f.executions, [])
  assert.equal(f.store.getCall(f.project.id, call.id).result.error_code, 'PERMISSION_DENIED')
})

test('runtime rejects a direct Call without authority and forwards inherited authority on an authorized Call', async t => {
  const authorization = { clientId: 'client-a', authEpoch: 1, policyRevision: 1, permissions: ['run.start', 'project.read'], projectIds: ['*'] }
  const f = await fixture(t, { authorization, authorize(value, permission, projectId) {
    assert.ok(authorityAllows(value, permission, projectId))
    return value
  } })
  const direct = f.store.createCall(f.project.id, { workspaceId: f.workspace.id, agentId: f.agent.id, source: 'user', capabilityId: 'fixture_tool', arguments: { label: 'unowned' }, effect: 'read_only', state: 'QUEUED' })
  f.calls.dispatch(f.project.id, direct.id)
  await f.calls.waitAll(f.project.id, [direct.id], AbortSignal.timeout(1000))
  assert.equal(f.store.getCall(f.project.id, direct.id).result.error_code, 'AUTHORITY_REQUIRED')
  const parent = f.call(f.partition().id, 'parent')
  const child = f.call(f.partition().id, 'child', { source: 'program', parentCallId: parent.id })
  assert.deepEqual(f.store.callAuthority(f.project.id, child.id), authorization)
  const nested = f.call(f.partition().id, 'nested', { source: 'program', parentCallId: parent.id,
    authorization: { ...authorization, clientId: 'other', permissions: [...authorization.permissions, 'file.write'] } })
  assert.deepEqual(f.store.callAuthority(f.project.id, nested.id), authorization)
  f.calls.dispatch(f.project.id, parent.id)
  await f.calls.waitAll(f.project.id, [parent.id], AbortSignal.timeout(1000))
  assert.deepEqual(f.executions, ['parent'])
  assert.deepEqual(f.invocations[0].authorization, authorization)
  assert.equal(f.invocations[0].runId, f.step.run_id)
})
