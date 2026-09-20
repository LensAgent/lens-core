import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { canonicalize } from 'json-canonicalize'
import { openDatabase } from '../src/store/database.ts'
import { Store } from '../src/store/store.ts'
import { EventBus } from '../src/runtime/events.ts'
import { ArtifactStore } from '../src/runtime/artifacts.ts'
import { CallRuntime } from '../src/runtime/calls.ts'
import { Scheduler } from '../src/runtime/scheduler.ts'
import { ContextEngine } from '../src/runtime/context.ts'
import { resolveProfile } from '../src/runtime/profile.ts'
import { storeOutput } from '../src/runtime/results.ts'
import { estimateTokens } from '../src/runtime/tokenizer.ts'

// Run with: pnpm exec tsx --test scripts/test-results.mjs
const omission = '\n\n[... result truncated; full content is stored in artifacts ...]\n\n'
const { AbortSignal } = globalThis

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'lens-results-'))
  const db = openDatabase(root, 'test.db')
  const events = new EventBus('test', { maxBufferedEvents: 100, maxBufferedBytes: 1000000 }, () => 0)
  const store = new Store(db, events)
  const project = store.createProject('test', [root])
  const workspace = store.listWorkspaces(project.id)[0]
  const task = store.createTask(project.id, 'test')
  const session = store.createSession(project.id, task.id, 'test')
  const agent = store.createAgent(project.id, {
    taskId: task.id, sessionId: session.id, workspaceId: workspace.id,
    name: 'test', model: 'test/model', modelReasoningEffort: 'none', policyPreset: 'Read',
    capabilities: {}, loadedCapabilities: []
  })
  store.enqueueMessage(project.id, agent.id, 'test goal')
  const run = store.claimRun(project.id, agent.id)
  for (const pending of run.pending) store.consumePending(project.id, pending.id)
  const artifacts = new ArtifactStore(root, 'artifacts', store, 'filesystem')
  const scheduler = new Scheduler({ instanceMax: 4, perStepMax: 4, perAdapterMax: 4 })
  const runtimes = []
  t.after(async () => {
    await Promise.all(runtimes.map(runtime => runtime.close()))
    await store.close()
    await rm(root, { recursive: true, force: true })
  })
  let ordinal = 0
  function createCall(source = 'llm', capabilityId = 'test_tool') {
    const current = ordinal++
    return store.createCall(project.id, {
      workspaceId: workspace.id, agentId: agent.id, stepId: run.step.id,
      source, capabilityId, providerCallId: `tool-${current}`, callOrdinal: current,
      arguments: {}, effect: 'read_only', state: 'QUEUED'
    })
  }
  function runtime(execute, artifactStore = artifacts) {
    const registry = {
      get: () => ({ adapterId: 'test', outputLimitBytes: 1 }),
      claims: () => [], execute
    }
    const result = new CallRuntime(store, registry, scheduler, artifactStore, events)
    runtimes.push(result)
    return result
  }
  async function dispatch(output, source = 'llm', artifactStore = artifacts) {
    const call = createCall(source)
    const calls = runtime(async () => output, artifactStore)
    calls.dispatch(project.id, call.id)
    await calls.waitAll(project.id, [call.id], AbortSignal.timeout(5000))
    return { call, result: store.getCall(project.id, call.id).result }
  }
  function yieldResult(call) {
    store.appendToolCalls(project.id, agent.id, run.step.id, [{ id: call.provider_call_id, name: call.capability_id, arguments: call.input }])
    store.yieldResults(project.id, agent.id, [call.id])
    const item = store.contextSource(project.id, agent.id).items.at(-1)
    return JSON.parse(item.content)
  }
  return { store, project, agent, artifacts, createCall, runtime, dispatch, yieldResult }
}

for (const [label, unit, count] of [['ASCII', 'abcd', 12000], ['CJK', '汉', 12000], ['emoji', '😀', 6000]]) {
  test(`${label}: 12000 boundary, full storage and 2000+500 preview`, async t => {
    const f = await fixture(t)
    const exact = unit.repeat(count)
    assert.equal(estimateTokens(exact).expected, 12000)
    const short = await storeOutput(f.project.id, { content: exact }, f.artifacts)
    assert.equal(short.content, exact)
    assert.equal(short.truncated, false)
    assert.deepEqual(short.artifacts, [])
    const full = exact + unit
    const result = await storeOutput(f.project.id, { content: full }, f.artifacts)
    assert.equal(result.truncated, true)
    const [head, tail] = result.content.split(omission)
    assert.equal(estimateTokens(head).expected, 2000)
    assert.equal(estimateTokens(tail).expected, 500)
    assert.ok(full.startsWith(head))
    assert.ok(full.endsWith(tail))
    assert.ok(head.isWellFormed() && tail.isWellFormed())
    assert.equal((await f.artifacts.read(f.store.getArtifact(f.project.id, result.artifacts[0]))).toString(), full)
  })
}

test('mixed Unicode retains exact endpoints without splitting surrogate pairs', async t => {
  const f = await fixture(t)
  const full = ('start 中 e\u0301 😀 code_123! \n').repeat(2500) + '末尾_END'
  const result = await storeOutput(f.project.id, { content: full }, f.artifacts)
  const [head, tail] = result.content.split(omission)
  assert.ok(estimateTokens(head).expected <= 2000)
  assert.ok(estimateTokens(tail).expected <= 500)
  assert.ok(full.startsWith(head) && full.endsWith(tail))
  assert.ok(head.isWellFormed() && tail.isWellFormed())
  assert.ok(tail.endsWith('末尾_END'))
})

test('byte size no longer triggers clipping below the token threshold', async t => {
  const f = await fixture(t)
  const full = ' '.repeat(70000) + 'small'
  const { result } = await f.dispatch({ content: full })
  assert.equal(result.content, full)
  assert.equal(result.truncated, false)
})

test('large JSON and attachments survive, Yield and Include use the same envelope', async t => {
  const f = await fixture(t)
  const full = { records: '汉'.repeat(20000), last: 'original JSON' }
  const attachment = Buffer.from('attachment'.repeat(10000))
  const { call, result } = await f.dispatch({ content: full, artifacts: [{ name: 'extra.txt', mediaType: 'text/plain', bytes: attachment }] })
  assert.equal(result.outcome, 'success')
  assert.equal(result.truncated, true)
  const view = f.yieldResult(call)
  assert.equal(view.outcome, 'success')
  assert.equal(view.error_code, null)
  assert.equal(view.error_message, null)
  assert.equal(view.outcome_unknown, false)
  assert.equal(view.call_id, call.id)
  assert.equal(view.result_id, result.id)
  assert.equal(view.artifacts.length, 2)
  const saved = f.store.getResult(f.project.id, result.id).artifacts
  const body = saved.find(a => a.name === 'result.json')
  assert.equal((await f.artifacts.read(body)).toString(), canonicalize(full))
  assert.deepEqual(JSON.parse((await f.artifacts.read(body)).toString()), full)
  assert.deepEqual(await f.artifacts.read(saved.find(a => a.name === 'extra.txt')), attachment)
  const included = f.store.includeResult(f.project.id, result.id, f.agent.id, f.store.getAgent(f.project.id, f.agent.id).context_revision)
  assert.deepEqual(JSON.parse(included.content), view)
  const context = new ContextEngine(f.store, { find: () => undefined })
  const config = { contextBudget: { outputReserveTokens: 100, safetyMarginTokens: 100 } }
  const prepared = context.prepare(f.project.id, f.agent.id, config, 100000, resolveProfile(config))
  assert.deepEqual(JSON.parse(prepared.messages.find(m => m.role === 'tool').content), view)
})

test('errors and cancellation retain their terminal metadata in Context', async t => {
  const f = await fixture(t)
  const failed = f.createCall()
  const runtime = f.runtime(async () => { throw Object.assign(new Error('missing file'), { code: 'ENOENT' }) })
  runtime.dispatch(f.project.id, failed.id)
  await runtime.waitAll(f.project.id, [failed.id], AbortSignal.timeout(5000))
  const error = f.yieldResult(failed)
  assert.equal(error.outcome, 'failed')
  assert.equal(error.error_code, 'ENOENT')
  assert.equal(error.error_message, 'missing file')
  const cancelled = f.createCall()
  f.store.startCall(f.project.id, cancelled.id)
  f.store.decideCall(f.project.id, cancelled.id, 'cancel')
  const cancellation = f.yieldResult(cancelled)
  assert.equal(cancellation.outcome, 'cancelled')
  assert.equal(cancellation.error_code, 'CALL_CANCELLED')
  assert.equal(cancellation.outcome_unknown, true)
})

test('the Call cannot publish a preview before full-body storage succeeds', async t => {
  const f = await fixture(t)
  let release
  let reached
  const gate = new Promise(resolve => { release = resolve })
  const saving = new Promise(resolve => { reached = resolve })
  const full = '汉'.repeat(12001)
  const runtime = f.runtime(async () => ({ content: full }), {
    async save(projectId, outputs) {
      assert.equal(Buffer.from(outputs[0].bytes).toString(), full)
      reached()
      await gate
      return f.artifacts.save(projectId, outputs)
    }
  })
  const call = f.createCall()
  runtime.dispatch(f.project.id, call.id)
  await saving
  assert.equal(f.store.getCall(f.project.id, call.id).state, 'RUNNING')
  assert.equal(f.store.getCall(f.project.id, call.id).result, null)
  release()
  await runtime.waitAll(f.project.id, [call.id], AbortSignal.timeout(5000))
  assert.equal(f.yieldResult(call).truncated, true)
})

test('storage failure fails the Call instead of publishing an unrecoverable preview', async t => {
  const f = await fixture(t)
  const { call, result } = await f.dispatch({ content: '汉'.repeat(12001) }, 'llm', {
    async save() { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }) }
  })
  assert.equal(result.outcome, 'failed')
  const view = f.yieldResult(call)
  assert.equal(view.error_code, 'ENOSPC')
  assert.deepEqual(view.artifacts, [])
  assert.equal(view.truncated, false)
})

test('PTC nested calls keep raw JSON and skip Artifact storage', async t => {
  const f = await fixture(t)
  const full = { content: '汉'.repeat(20000), tail: 'raw' }
  const { result } = await f.dispatch({ content: full }, 'program', {
    save() { assert.fail('PTC must not enter the Result storage/preview pipeline') }
  })
  assert.equal(result.outcome, 'success')
  assert.deepEqual(result.content, full)
  assert.equal(result.truncated, false)
  assert.equal(f.store.contextSource(f.project.id, f.agent.id).items.filter(i => i.kind === 'result').length, 0)
})

test('PTC root Yield retains its existing protocol result', async t => {
  const f = await fixture(t)
  const call = f.createCall('llm', 'programmatic_tool_run')
  const full = { output: '汉'.repeat(15000) }
  f.store.startCall(f.project.id, call.id)
  f.store.completeCall(f.project.id, call.id, 'success', full)
  assert.deepEqual(f.yieldResult(call), { content: full, artifacts: [], truncated: false })
})
