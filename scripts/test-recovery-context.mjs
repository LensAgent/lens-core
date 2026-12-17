import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../src/store/database.ts'
import { Store } from '../src/store/store.ts'
import { EventBus } from '../src/runtime/events.ts'
import { ContextEngine } from '../src/runtime/context.ts'
import { resolveProfile } from '../src/runtime/profile.ts'
import { assertContextBoundaries } from '../src/core/context-boundaries.ts'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'lens-recovery-context-'))
  let db = openDatabase(root, 'test.db')
  const events = new EventBus('test', { maxBufferedEvents: 100, maxBufferedBytes: 1000000 }, () => 0)
  let store = new Store(db, events)
  const project = store.createProject('test', [root])
  const workspace = store.listWorkspaces(project.id)[0]
  const task = store.createTask(project.id, 'test')
  const session = store.createSession(project.id, task.id, 'test')
  const agent = store.createAgent(project.id, { taskId: task.id, sessionId: session.id, name: 'test', model: 'openai/gpt-5', modelReasoningEffort: 'none', policyPreset: 'Read', capabilities: {}, loadedCapabilities: [] })
  store.enqueueMessage(project.id, agent.id, 'test recovery')
  const run = store.claimRun(project.id, agent.id)
  for (const pending of run.pending) store.consumePending(project.id, pending.id)
  t.after(async () => { await store.close(); await rm(root, { recursive: true, force: true }) })
  return {
    get store() { return store }, get db() { return db }, project, agent, run,
    batch(tools, step = run.step) { return store.appendToolCalls(project.id, agent.id, step.id, tools.map(([id, name]) => ({ id, name, arguments: {} }))) },
    call(id, name = 'system_echo', state = 'QUEUED', ordinal = 0, step = run.step, parentCallId) {
      return store.createCall(project.id, { workspaceId: workspace.id, agentId: agent.id, stepId: step.id, source: parentCallId ? 'program' : 'llm', ...(parentCallId ? { parentCallId } : {}), capabilityId: name, providerCallId: id, callOrdinal: parentCallId ? null : ordinal, arguments: {}, effect: 'read_only', state, ...(state === 'WAITING' ? { waitReason: 'user_input', policy: 'ask' } : {}) })
    },
    items() { return store.contextSource(project.id, agent.id).items },
    prepare() { return new ContextEngine(store, { find: () => undefined, list: () => [] }).prepare(project.id, agent.id, {}, 100000, resolveProfile({})) },
    async reopen() { await store.close(); db = openDatabase(root, 'test.db'); store = new Store(db, events) }
  }
}

test('restart projects successful, failed, running, queued and waiting Calls with their real terminal facts', async t => {
  const f = await fixture(t)
  const states = ['success', 'failed', 'running', 'queued', 'waiting']
  f.batch(states.map(state => [state, 'system_echo']))
  const calls = states.map((state, i) => f.call(state, 'system_echo', state === 'waiting' ? 'WAITING' : 'QUEUED', i))
  for (const [i, state] of states.entries()) {
    if (['success', 'failed', 'running'].includes(state)) f.store.startCall(f.project.id, calls[i].id)
    if (state === 'success' || state === 'failed') f.store.completeCall(f.project.id, calls[i].id, state, { actual: state }, state === 'failed' ? 'REAL_FAILURE' : null)
  }
  await f.reopen()
  f.store.recover()
  const results = f.items().filter(i => i.kind === 'result')
  assert.equal(results.length, 5)
  const values = results.map(i => JSON.parse(i.content))
  assert.deepEqual(values.map(r => r.outcome), ['success', 'failed', 'interrupted', 'cancelled', 'cancelled'])
  assert.deepEqual(values.map(r => r.outcome_unknown), [false, false, true, false, false])
  assert.equal(values[1].error_code, 'REAL_FAILURE')
  assert.equal(values[2].error_code, 'PROCESS_INTERRUPTED')
  assert.equal(values[3].error_code, 'RECOVERY_CANCELLED')
  assert.deepEqual(values[0].content, { actual: 'success' })
  assert.doesNotThrow(() => assertContextBoundaries(f.prepare().messages))
  const before = f.items()
  const revision = f.store.stateRevision()
  assert.deepEqual(f.store.recover(), [])
  assert.equal(f.store.stateRevision(), revision)
  assert.deepEqual(f.items(), before)
  await f.reopen()
  assert.doesNotThrow(() => assertContextBoundaries(f.prepare().messages))
})

test('partial Yield keeps existing results and inserts missing results before later messages', async t => {
  const f = await fixture(t)
  f.batch([['a', 'system_echo'], ['b', 'system_echo']])
  const a = f.call('a')
  const b = f.call('b', 'system_echo', 'QUEUED', 1)
  for (const call of [a, b]) { f.store.startCall(f.project.id, call.id); f.store.completeCall(f.project.id, call.id, 'success', call.provider_call_id) }
  f.store.yieldResults(f.project.id, f.agent.id, [b.id])
  const existing = f.items().find(i => i.kind === 'result')
  f.store.appendAssistantMessage(f.project.id, f.agent.id, f.run.step.id, 'later message')
  f.store.finishStep(f.project.id, f.run.step.id, 'success')
  // No live Run remains: also repair a Result missed by an earlier recovery.
  f.store.recover()
  const items = f.items()
  assert.deepEqual(items.filter(i => i.kind === 'result').map(i => i.tool_call_id), ['b', 'a'])
  assert.equal(items.find(i => i.id === existing.id).content, existing.content)
  assert.ok(items.find(i => i.tool_call_id === 'a').ordinal < items.find(i => i.content === 'later message').ordinal)
  assert.doesNotThrow(() => assertContextBoundaries(f.prepare().messages))
})

test('restart appends its system ledger after the previously prepared complete history', async t => {
  const f = await fixture(t)
  f.batch([['done', 'system_echo']])
  const call = f.call('done')
  f.store.startCall(f.project.id, call.id)
  f.store.completeCall(f.project.id, call.id, 'success', 'completed result')
  f.store.yieldResults(f.project.id, f.agent.id, [call.id])
  f.store.appendAssistantMessage(f.project.id, f.agent.id, f.run.step.id, 'Recorded progress')
  const before = f.prepare().messages
  await f.reopen()
  f.store.recover()
  const after = f.prepare().messages
  assert.deepEqual(after.slice(0, before.length), before)
  assert.equal(after.length, before.length + 1)
  assert.equal(after.at(-1).role, 'system')
  assert.equal(JSON.parse(after.at(-1).content).version, 'failed-attempt-side-effect-ledger-v1')
  assert.doesNotThrow(() => assertContextBoundaries(after))
  await f.reopen()
  f.store.recover()
  assert.deepEqual(f.prepare().messages, after)
})

test('reused wire IDs use source Steps and legacy unique batches remain recoverable', async t => {
  for (const legacy of [false, true]) {
    const f = await fixture(t)
    const batch = f.batch([['same', 'system_echo']])
    const first = f.call('same')
    f.store.startCall(f.project.id, first.id)
    f.store.completeCall(f.project.id, first.id, 'success', 'first')
    if (legacy) {
      f.db.prepare('UPDATE context_items SET metadata_json = NULL WHERE id = ?').run(batch.id)
    } else {
      f.store.yieldResults(f.project.id, f.agent.id, [first.id])
      const step = f.store.continueRun(f.project.id, f.run.step.id)
      f.batch([['same', 'system_echo']], step)
      const second = f.call('same', 'system_echo', 'QUEUED', 0, step)
      f.store.startCall(f.project.id, second.id)
      f.store.completeCall(f.project.id, second.id, 'success', 'second')
    }
    f.store.recover()
    assert.deepEqual(f.items().filter(i => i.kind === 'result').map(i => JSON.parse(i.content).content), legacy ? ['first'] : ['first', 'second'])
    assert.doesNotThrow(() => assertContextBoundaries(f.prepare().messages))
  }
})

test('PTC recovery projects only the root and exposes interruption, leaving child results out of the protocol', async t => {
  for (const legacy of [false, true]) {
    const f = await fixture(t)
    f.batch([['ptc', 'programmatic_tool_run']])
    let root, child
    if (legacy) {
      root = f.call('ptc', 'programmatic_tool_run')
      child = f.call('ptc:0', 'system_echo', 'QUEUED', 0, f.run.step, root.id)
      // Existing legacy rows may lack an Attempt; recovery reads them without admitting new execution.
      f.db.prepare("UPDATE calls SET state = 'RUNNING' WHERE id IN (?, ?)").run(root.id, child.id)
    } else {
      const profile = resolveProfile({})
      const attempt = f.store.createAttempt(f.project.id, { agentId: f.agent.id, stepId: f.run.step.id,
        kind: 'agent', model: 'openai/gpt-5', profileId: profile.id, profileVersion: profile.value.version,
        profileDigest: profile.digest, configDigest: 'test', contextRevision: f.store.getAgent(f.project.id, f.agent.id).context_revision,
        request: {}, preparation: {}, capabilities: ['programmatic_tool_run', 'system_echo'].map(id => ({ id, schema: { type: 'object' } })) })
      const common = { workspaceId: f.store.defaultWorkspace(f.project.id).id, agentId: f.agent.id, stepId: f.run.step.id,
        attemptId: attempt.id, arguments: {}, effect: 'read_only', state: 'QUEUED' }
      root = f.store.createCall(f.project.id, { ...common, source: 'llm', capabilityId: 'programmatic_tool_run', providerCallId: 'ptc', callOrdinal: 0 })
      child = f.store.createCall(f.project.id, { ...common, source: 'program', parentCallId: root.id, capabilityId: 'system_echo', providerCallId: 'ptc:0' })
      f.store.startCall(f.project.id, root.id)
      f.store.startCall(f.project.id, child.id)
    }
    f.store.recover()
    const results = f.items().filter(i => i.kind === 'result')
    assert.equal(results.length, 1)
    assert.equal(results[0].tool_name, 'programmatic_tool_run')
    assert.equal(JSON.parse(results[0].content).content.error_code, 'PROCESS_INTERRUPTED')
    assert.equal(JSON.parse(results[0].content).content.outcome_unknown, true)
    assert.equal(f.store.getCall(f.project.id, child.id).state, 'TERMINAL')
    assert.doesNotThrow(() => assertContextBoundaries(f.prepare().messages))
  }
})

test('a tool block anchored to a Step gets an interruption error without execution', async t => {
  const f = await fixture(t)
  f.batch([['never-created', 'system_echo']])
  f.store.recover()
  const results = f.items().filter(i => i.kind === 'result')
  assert.equal(results.length, 1)
  assert.equal(JSON.parse(results[0].content).error_code, 'PROCESS_INTERRUPTED')
  assert.doesNotThrow(() => assertContextBoundaries(f.prepare().messages))
})

test('ambiguous legacy IDs do not attach another batch result', async t => {
  const f = await fixture(t)
  f.batch([['same', 'system_echo']])
  const first = f.call('same')
  f.store.startCall(f.project.id, first.id)
  f.store.completeCall(f.project.id, first.id, 'success', 'first')
  const step = f.store.continueRun(f.project.id, f.run.step.id)
  f.batch([['same', 'system_echo']], step)
  const second = f.call('same', 'system_echo', 'QUEUED', 0, step)
  f.store.startCall(f.project.id, second.id)
  f.db.prepare("UPDATE context_items SET metadata_json = NULL WHERE kind = 'tool_calls'").run()
  f.store.recover()
  assert.equal(f.items().filter(i => i.kind === 'result').length, 0)
  assert.throws(() => f.prepare(), { code: 'CONTEXT_BOUNDARY_INVALID' })
})

test('recovery result projection and terminal state changes roll back together', async t => {
  const f = await fixture(t)
  f.batch([['a', 'system_echo']])
  const call = f.call('a')
  f.store.startCall(f.project.id, call.id)
  const before = f.items()
  f.db.exec("CREATE TRIGGER reject_projection BEFORE INSERT ON context_items WHEN NEW.kind = 'result' BEGIN SELECT RAISE(ABORT, 'projection failed'); END")
  assert.throws(() => f.store.recover(), /projection failed/)
  assert.equal(f.store.getCall(f.project.id, call.id).state, 'RUNNING')
  assert.equal(f.store.getCall(f.project.id, call.id).result, null)
  assert.deepEqual(f.items(), before)
  f.db.exec('DROP TRIGGER reject_projection')
  f.store.recover()
  assert.doesNotThrow(() => assertContextBoundaries(f.prepare().messages))
})

test('cancel and Run termination close tool protocol without replay, preserving terminal results', async t => {
  for (const cancel of [true, false]) {
    const f = await fixture(t)
    f.batch([['done', 'system_echo'], ['waiting', 'system_echo']])
    const done = f.call('done')
    const waiting = f.call('waiting', 'system_echo', 'WAITING', 1)
    f.store.startCall(f.project.id, done.id)
    f.store.completeCall(f.project.id, done.id, 'success', 'original')
    if (cancel) f.store.cancelAgent(f.project.id, f.agent.id)
    else f.store.finishStep(f.project.id, f.run.step.id, 'failed', 'FIXTURE_STOP')
    assert.equal(f.store.getCall(f.project.id, waiting.id).state, 'TERMINAL')
    assert.equal(f.store.getCall(f.project.id, done.id).result.content, 'original')
    assert.doesNotThrow(() => assertContextBoundaries(f.prepare().messages))
    const count = f.items().filter(i => i.kind === 'result').length
    f.store.cancelAgent(f.project.id, f.agent.id)
    f.store.recover()
    assert.equal(f.items().filter(i => i.kind === 'result').length, count)
    f.store.enqueueMessage(f.project.id, f.agent.id, 'new input')
    const next = f.store.claimRun(f.project.id, f.agent.id)
    assert.doesNotThrow(() => f.store.consumePendingForStep(f.project.id, next.step.id))
  }
})

test('restart terminates direct queued and waiting Calls instead of scheduling them', async t => {
  const f = await fixture(t)
  const ids = ['QUEUED', 'WAITING'].map(state => f.store.createCall(f.project.id, {
    workspaceId: f.store.defaultWorkspace(f.project.id).id, agentId: f.agent.id, source: 'user', capabilityId: 'system_echo', arguments: {}, effect: 'read_only', state,
    ...(state === 'WAITING' ? { waitReason: 'user_input' } : {})
  }).id)
  await f.reopen()
  f.store.recover()
  for (const id of ids) {
    const call = f.store.getCall(f.project.id, id)
    assert.equal(call.state, 'TERMINAL')
    assert.equal(call.result.error_code, 'RECOVERY_CANCELLED')
  }
  assert.deepEqual(f.store.listCalls(f.project.id, { limit: 1 }, { state: 'QUEUED' }).items, [])
})

test('a failed tool batch transaction publishes no partial Call or Context', async t => {
  const f = await fixture(t)
  const before = f.items()
  const revision = f.store.stateRevision()
  assert.throws(() => f.store.commitBatch(f.project.id, () => {
    f.batch([['a', 'system_echo'], ['b', 'system_echo']])
    f.call('a')
    throw new Error('injected batch write failure')
  }), /injected/)
  assert.equal(f.store.listCalls(f.project.id, { limit: 10 }).items.length, 0)
  assert.deepEqual(f.items(), before)
  assert.equal(f.store.stateRevision(), revision)
})
