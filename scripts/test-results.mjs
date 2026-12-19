import { createHash } from 'node:crypto'
import { ExecutorClient, executorCapabilities } from '../src/adapters/executor.ts'
import { McpAdapter } from '../src/adapters/mcp.ts'
import { writeFile, readFile, readdir, stat, unlink } from 'node:fs/promises'
import { compressBytes, decodeText, encodeText } from '../src/store/compression.ts'
import { KernelAdapter, kernelCapabilities } from '../src/runtime/kernel-capabilities.ts'
import { CapabilityRegistry } from '../src/runtime/capabilities.ts'
import { adapterTarget } from '../src/runtime/manifests.ts'
import { archivedTerminal } from '../src/runtime/terminal-history.ts'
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
import { resultImages, materializeImages, imageReference } from '../src/runtime/images.ts'

// Run with: pnpm exec tsx --test scripts/test-results.mjs
const omission = '\n\n[... result truncated; full content is stored in artifacts ...]\n\n'
const { AbortSignal, AbortController } = globalThis

function executorFixture(call, worker = {}) {
  const adapter = new ExecutorClient({}, { current: { config: { worker } } }, { address: '127.0.0.1:1' })
  adapter.call = call
  return adapter
}

function executorInvocation(input) {
  const projectId = input.projectId ?? 'fixture-project'
  return {
    callId: 'fixture-call', projectId, workspaceId: 'fixture-workspace', agentId: null,
    authorization: {
      clientId: 'fixture-results', authEpoch: 1, policyRevision: 1,
      permissions: ['file.read', 'process.execute'], projectIds: [projectId]
    },
    ...input
  }
}

test('image Results survive storage, Yield, Include and reject corrupt bytes and cross-project references', async t => {
  const f = await fixture(t)
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jHn0AAAAASUVORK5CYII=', 'base64')
  const { call } = await f.dispatch({ content: { path: 'pixel.png' }, artifacts: [{ name: 'pixel.png', mediaType: 'image/png', bytes }] })
  f.yieldResult(call)
  const source = f.store.contextSource(f.project.id, f.agent.id)
  const item = source.items.at(-1)
  const images = resultImages(item, f.project.id, f.store)
  assert.equal(images.length, 1)
  assert.deepEqual(Object.keys(images[0]).sort(), ['artifactId', 'projectId'])
  assert.deepEqual(resultImages({ ...item, snipped: true }, f.project.id, f.store), [])
  assert.deepEqual(resultImages({ ...item, kind: 'message' }, f.project.id, f.store), [])
  const context = new ContextEngine(f.store, { find: () => undefined })
  const messages = context.prepare(f.project.id, f.agent.id, {}, 100000, resolveProfile({})).messages
  assert.deepEqual(messages.at(-1).images, images)
  assert.ok(!JSON.stringify(messages).includes(bytes.toString('base64')))
  f.store.includeResult(f.project.id, f.store.getCall(f.project.id, call.id).result.id, f.agent.id, f.store.getAgent(f.project.id, f.agent.id).context_revision)
  const included = context.prepare(f.project.id, f.agent.id, {}, 100000, resolveProfile({})).messages.at(-1)
  assert.equal(included.role, 'user')
  assert.deepEqual(included.images, images)
  const compiled = [{ role: 'user', content: [{ type: 'image', image: imageReference(images[0]) }] }]
  const materialized = await materializeImages(compiled, messages, f.artifacts)
  assert.equal(materialized[0].content[0].image, `data:image/png;base64,${bytes.toString('base64')}`)
  const persisted = decodeText(f.db.prepare('SELECT messages_json FROM working_contexts WHERE agent_id = ?').get(f.agent.id).messages_json)
  assert.deepEqual(JSON.parse(persisted).at(-1).images, images)
  const full = decodeText(f.db.prepare('SELECT content FROM context_items WHERE id = ?').get(item.id).content)
  assert.deepEqual(JSON.parse(full).artifacts, [images[0].artifactId])
  for (const snapshot of [persisted, full, JSON.stringify(compiled), JSON.stringify(messages)]) {
    assert.ok(!snapshot.includes(bytes.toString('base64')))
    assert.ok(!snapshot.includes('data:image/'))
  }
  const other = f.store.createProject('other', [f.root])
  assert.throws(() => resultImages(item, other.id, f.store))
  const artifact = f.store.getArtifact(f.project.id, images[0].artifactId)
  await writeFile(f.artifacts.resolve(artifact.relative_path), compressBytes(Buffer.from('corrupt')))
  await assert.rejects(materializeImages(compiled, messages, f.artifacts), { code: 'ARTIFACT_INTEGRITY_FAILED' })
})

test('PTC image attachments persist without clipping raw results; parent references reuse stored images', async t => {
  const f = await fixture(t)
  const { result } = await f.dispatch({ content: '汉'.repeat(20000), artifacts: [{ name: 'image', mediaType: 'image/png', bytes: Buffer.from([137, 80, 78, 71]) }] }, 'program')
  assert.equal(result.outcome, 'success')
  assert.equal(result.truncated, false)
  const saved = f.store.getResult(f.project.id, result.id)
  assert.deepEqual(saved.artifacts.map(a => a.media_type), ['image/png', 'text/plain; charset=utf-8'])
  assert.equal((await f.artifacts.read(saved.artifacts[1])).toString(), result.content)
  const parent = await storeOutput(f.project.id, { content: 'selected', artifactReferences: [saved.artifacts[0].id] }, f.artifacts, false)
  assert.deepEqual(parent.artifacts, [saved.artifacts[0].id])
  assert.equal(f.store.listArtifacts(f.project.id, { limit: 100 }).items.length, 2)
  const oversized = await f.dispatch({ content: {}, artifacts: [{ name: 'large', mediaType: 'image/png', bytes: Buffer.alloc(5 * 1024 * 1024 + 1) }] })
  assert.equal(oversized.result.error_code, 'IMAGE_TOO_LARGE')
})

test('Executor and MCP images share the Result pipeline and older images can be snipped', async t => {
  const f = await fixture(t)
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jHn0AAAAASUVORK5CYII='
  const executor = executorFixture(async (method, request) => {
    assert.equal(method, 'viewImage')
    assert.deepEqual(request, { workspace_paths: [f.root], full_access: false, path: 'pixel.png' })
    return { data, media_type: 'image/png' }
  })
  const image = await executor.execute(executorInvocation({ projectId: f.project.id, capabilityId: 'view_image', arguments: { path: 'pixel.png' }, workspacePaths: [f.root], signal: AbortSignal.timeout(1000) }))
  const first = await f.dispatch(image)
  f.yieldResult(first.call)
  const mcp = new McpAdapter('test', { call: async () => ({ content: [{ type: 'text', text: 'screenshot' }, { type: 'image', mimeType: 'image/png', data }] }) })
  const second = await f.dispatch(await mcp.execute({ capabilityId: 'mcp:test/screenshot', arguments: {}, signal: AbortSignal.timeout(1000) }))
  f.yieldResult(second.call)
  for (let i = 0; i < 15; i++) f.yieldResult((await f.dispatch({ content: `later result ${i}` })).call)
  const context = new ContextEngine(f.store, { find: () => undefined })
  const prepared = context.prepare(f.project.id, f.agent.id, {}, 10000, resolveProfile({}))
  assert.equal(prepared.fullMessages.flatMap(m => m.images ?? []).length, 2)
  assert.equal(prepared.messages.flatMap(m => m.images ?? []).length, 0)
  const omitted = prepared.messages.filter(m => m.metadata?.snipped).map(m => JSON.parse(m.content))
  assert.equal(omitted.reduce((sum, item) => sum + (item.omitted_images ?? 0), 0), 2)
  assert.ok(omitted.every(item => item.image_notice.includes('Original artifacts remain available')))
  assert.ok(prepared.fullMessages.filter(m => m.images?.length).every(m => !m.content.includes('omitted_images')))
  assert.equal(prepared.decisions[0].stage, 'snip')
  assert.equal(context.prepare(f.project.id, f.agent.id, {}, 10000, resolveProfile({})).messages.flatMap(m => m.images ?? []).length, 0)
})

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
    taskId: task.id, sessionId: session.id,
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
  return { store, project, agent, artifacts, createCall, runtime, dispatch, yieldResult, db, root, run }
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
  const full = '\u3000'.repeat(24000) + 'small'
  assert.ok(Buffer.byteLength(full) > 65536)
  assert.ok(estimateTokens(full).expected < 12000)
  const { result } = await f.dispatch({ content: full })
  assert.equal(result.content, full)
  assert.equal(result.truncated, false)
})

test('large ASCII whitespace is clipped by its v2 token budget', async t => {
  const f = await fixture(t)
  const full = ' '.repeat(70000) + 'small'
  assert.ok(estimateTokens(full).expected > 12000)
  const { result } = await f.dispatch({ content: full })
  assert.equal(result.truncated, true)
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
  const config = {}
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

test('PTC nested calls keep raw JSON and archive full content without projecting it', async t => {
  const f = await fixture(t)
  const full = { content: '汉'.repeat(20000), tail: 'raw' }
  const { result } = await f.dispatch({ content: full }, 'program')
  const saved = f.store.getResult(f.project.id, result.id)
  assert.equal(saved.artifacts.length, 1)
  assert.equal(saved.artifacts[0].media_type, 'application/json')
  assert.deepEqual(JSON.parse((await f.artifacts.read(saved.artifacts[0])).toString()), full)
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


function reader(f, agentId = f.agent.id) {
  const registry = new CapabilityRegistry(adapterTarget('node'))
  const kernel = new KernelAdapter(f.store, registry, {}, () => {}, async () => {}, async () => {}, undefined, f.artifacts)
  for (const capability of kernelCapabilities(kernel)) registry.register(capability)
  return { kernel, call: (capabilityId, args) => registry.execute({ capabilityId, arguments: args,
    projectId: f.project.id, agentId, signal: AbortSignal.timeout(5000) }).then(r => r.content) }
}

test('terminal exit is searchable after launch, with both full streams and no wake', async t => {
  const f = await fixture(t)
  const launcher = { clientId: 'launcher', authEpoch: 1, policyRevision: 1, permissions: ['process.execute'], projectIds: [f.project.id] }
  const call = f.store.createCall(f.project.id, { agentId: f.agent.id, workspaceId: f.store.defaultWorkspace(f.project.id).id,
    capabilityId: 'terminal_command_run', arguments: { command: 'long-build', shell_executable_path: '/bin/sh' },
    source: 'user', effect: 'full', state: 'QUEUED', authorization: launcher })
  const exit = Promise.withResolvers()
  const page = { terminal_id: call.terminal_id, launch_call_id: call.id, running: false, total_bytes: 17,
    columns: 128, rows: 48, unread_offset: 0, tty: false, signal: '', duration_ms: 5, exit_code: 1 }
  let released = false
  const record = { launchCallId: call.id, terminalId: call.terminal_id, release: async end => { released = end === 17 },
    read: async offset => offset === 0 ? exit.promise : { ...page, offset, next_offset: 17, next_event_index: 4, has_more: false, read_ranges: [{ start: 5, end: 17 }], events: [
      { source: 'stdout', offset: 5, data: Buffer.from('end') }, { source: 'stderr', offset: 8, data: Buffer.from('bad-input') }
    ] } }
  let acknowledged = false
  const runtime = f.runtime(async () => ({ content: { running: true, terminal_id: record.terminalId, view: 'stream', offset: 5, next_offset: 17 },
    terminalRecords: [record], acknowledgeTerminal: () => {
      acknowledged = f.store.terminalArchiveTarget(f.project.id, f.agent.id, call.id).archive.total_bytes === 17
      return Promise.resolve()
    } }))
  runtime.dispatch(f.project.id, call.id)
  await runtime.waitAll(f.project.id, [call.id], AbortSignal.timeout(3000))
  f.store.finishStep(f.project.id, f.run.step.id, 'success')
  assert.equal(acknowledged, false)
  exit.resolve({ ...page, offset: 0, next_offset: 5, next_event_index: 2, has_more: true, events: [
    { source: 'resize', offset: 0, columns: 128, rows: 48, data: Buffer.alloc(0) },
    { source: 'stdout', offset: 0, data: Buffer.from('start') }
  ] })
  for (let i = 0; i < 100 && runtime.archiving; i++) await new Promise(resolve => globalThis.setTimeout(resolve, 10))
  const read = reader(f).call
  const found = await read('history_search', { query: call.terminal_id })
  assert.equal(found.matches.length, 1)
  const [event] = JSON.parse(f.store.contextSource(f.project.id, f.agent.id).items.at(-1).content).tool_events
  assert.equal(event.call_id, call.id)
  assert.equal(event.content.exit_code, 1)
  assert.equal((await read('artifact_search', { artifact_id: event.artifact_ids[0], query: 'bad-input' })).matches.length, 1)
  assert.equal((await read('artifact_read', { artifact_id: event.artifact_ids[0] })).content, 'startendbad-input')
  assert.equal(released, true)
  assert.equal(acknowledged, true)
  const history = archivedTerminal(f.artifacts, f.project.id, f.agent.id, call.workspace_id, call.terminal_id,
    { ...launcher, clientId: 'reader', authEpoch: 2 })
  const replay = await history.read(0, 0, AbortSignal.timeout(3000))
  assert.deepEqual(replay.events.map(e => e.source), ['resize', 'stdout', 'stderr'])
  assert.equal(Buffer.concat(replay.events.map(e => e.data)).toString(), 'startendbad-input')
  assert.equal(replay.unread_offset, 0)
  await history.acknowledge(0, 5)
  const resumed = archivedTerminal(f.artifacts, f.project.id, f.agent.id, call.workspace_id, call.terminal_id, launcher)
  assert.equal((await resumed.read(0, 0, AbortSignal.timeout(3000))).unread_offset, 17)
  assert.equal(archivedTerminal(f.artifacts, f.project.id, 'another', call.workspace_id, call.terminal_id), undefined)
  assert.equal(f.store.getAgent(f.project.id, f.agent.id).state, 'IDLE')
})

test('history and Artifact tools retrieve omitted middle content without re-execution or new Artifacts', async t => {
  const f = await fixture(t)
  const body = 'a'.repeat(30000) + 'MIDDLE_ERROR 汉😀' + 'b'.repeat(30000)
  const { call } = await f.dispatch({ content: body, capture: 'partial' })
  const envelope = f.yieldResult(call)
  assert.deepEqual(envelope.payload, { capture: 'partial', stored: 'full', view: 'preview' })
  const { kernel, call: read } = reader(f)
  assert.ok(kernelCapabilities(kernel).filter(x => ['history_read', 'history_search', 'artifact_read', 'artifact_search'].includes(x.definition.id)).every(x => x.definition.effect === 'read_only'))
  const search = await read('history_search', { query: 'artifacts' })
  const item = search.matches.find(x => x.kind === 'result')
  assert.ok(item)
  f.db.prepare('UPDATE context_items SET locked = 1 WHERE id = ?').run(item.context_item_id)
  const history = await read('history_read', { context_item_id: item.context_item_id })
  assert.equal(history.locked, true)
  let historyText = history.content
  let pageOffset = history.next_offset
  while (pageOffset !== null) {
    const page = await read('history_read', { context_item_id: item.context_item_id, offset: pageOffset, digest: history.digest })
    historyText += page.content
    pageOffset = page.next_offset
  }
  assert.ok(historyText.includes(envelope.artifacts[0]))
  const id = envelope.artifacts[0]
  const found = await read('artifact_search', { artifact_id: id, query: 'MIDDLE_ERROR' })
  assert.equal(found.matches[0].offset, 30000)
  assert.equal(found.capture, 'partial')
  const page = await read('artifact_read', { artifact_id: id, offset: 30000, limit: 30, sha256: found.sha256 })
  assert.ok(page.content.startsWith('MIDDLE_ERROR 汉😀'))
  assert.equal(page.integrity, 'verified')
  const before = f.store.listArtifacts(f.project.id, { limit: 100 }).items.length
  await f.dispatch({ content: page, capture: 'complete' })
  assert.equal(f.store.listArtifacts(f.project.id, { limit: 100 }).items.length, before)
  await assert.rejects(async () => read('history_read', { context_item_id: item.context_item_id, digest: 'stale' }), { code: 'HISTORY_CHANGED' })
  await assert.rejects(async () => read('artifact_read', { artifact_id: id, limit: 20000 }), { code: 'CAPABILITY_ARGUMENT_INVALID' })
})

test('background notifications inline up to 2000 estimated tokens per result', async t => {
  const f = await fixture(t)
  const values = ['a'.repeat(8000), '中'.repeat(2001)]
  for (const value of values) {
    const call = f.createCall()
    f.store.startCall(f.project.id, call.id)
    f.store.detachCall(f.project.id, call.id)
    f.store.completeCall(f.project.id, call.id, 'success', value)
  }
  f.store.deliverCallEvents(f.project.id, f.agent.id)
  const item = f.store.contextSource(f.project.id, f.agent.id).items.at(-1)
  const [small, large] = JSON.parse(item.content).tool_events
  assert.equal(small.content, values[0])
  assert.equal(large.content, undefined)
  assert.equal(large.estimated_tokens, 2001)
  assert.equal(f.store.getResult(f.project.id, large.result_id).content, values[1])
})

test('background results grant Artifact access through visible delivery only', async t => {
  const f = await fixture(t)
  const { call } = await f.dispatch({ content: 'long'.repeat(30000) })
  f.db.prepare("UPDATE calls SET delivery = 'background' WHERE id = ?").run(call.id)
  const other = f.store.createAgent(f.project.id, { taskId: f.agent.task_id, sessionId: f.agent.session_id,
    name: 'other', model: 'test/model', modelReasoningEffort: 'none', policyPreset: 'Read', capabilities: {}, loadedCapabilities: [] })
  f.store.deliverCallEvents(f.project.id, f.agent.id)
  const item = f.store.contextSource(f.project.id, f.agent.id).items.at(-1)
  const [event] = JSON.parse(item.content).tool_events
  const args = { artifact_id: event.artifact_ids[0], limit: 10 }
  assert.equal((await reader(f).call('artifact_read', args)).content, 'longlonglo')
  await assert.rejects(async () => reader(f, other.id).call('artifact_read', args), { code: 'ARTIFACT_NOT_ACCESSIBLE' })
  f.db.prepare('UPDATE context_items SET visible = 0 WHERE id = ?').run(item.id)
  await assert.rejects(async () => reader(f).call('artifact_read', args), { code: 'ARTIFACT_NOT_ACCESSIBLE' })
})

test('history visibility and Artifact grants are enforced for reads and searches', async t => {
  const f = await fixture(t)
  const { call } = await f.dispatch({ content: 'secret'.repeat(10000) })
  const envelope = f.yieldResult(call)
  const item = f.store.contextSource(f.project.id, f.agent.id).items.at(-1)
  const { call: read } = reader(f)
  f.db.prepare('UPDATE context_items SET visible = 0 WHERE id = ?').run(item.id)
  assert.equal((await read('history_search', { query: 'secret' })).matches.length, 0)
  await assert.rejects(async () => read('history_read', { context_item_id: item.id }), { code: 'HISTORY_NOT_ACCESSIBLE' })
  for (const name of ['artifact_read', 'artifact_search']) {
    await assert.rejects(async () => read(name, { artifact_id: envelope.artifacts[0], ...(name === 'artifact_search' ? { query: 'secret' } : {}) }), { code: 'ARTIFACT_NOT_ACCESSIBLE' })
  }
  f.db.prepare('UPDATE context_items SET visible = 1 WHERE id = ?').run(item.id)
  const agent = f.store.getAgent(f.project.id, f.agent.id)
  const other = f.store.createAgent(f.project.id, { taskId: agent.task_id, sessionId: agent.session_id,
    name: 'other', model: 'test/model', modelReasoningEffort: 'none', policyPreset: 'Read', capabilities: {}, loadedCapabilities: [] })
  await assert.rejects(async () => reader(f, other.id).call('artifact_read', { artifact_id: envelope.artifacts[0] }), { code: 'ARTIFACT_NOT_ACCESSIBLE' })
  assert.equal((await reader(f, other.id).call('history_read', { context_item_id: item.id })).agent_id, f.agent.id)
  f.store.finishStep(f.project.id, f.run.step.id, 'success')
  f.store.forkContext(f.project.id, f.agent.id, other.id, item.ordinal)
  const inherited = await reader(f, other.id).call('artifact_read', { artifact_id: envelope.artifacts[0], limit: 10 })
  assert.equal(inherited.integrity, 'verified')

})

test('history crosses sessions, tasks and subagents with stable paging and project isolation', async t => {
  const f = await fixture(t)
  const source = f.store.getAgent(f.project.id, f.agent.id)
  const session = f.store.createSession(f.project.id, source.task_id, 'another session')
  const task = f.store.createTask(f.project.id, 'another task')
  const secondSession = f.store.createSession(f.project.id, task.id, 'task session')
  const actor = (projectId, taskId, sessionId, parentAgentId = null) => f.store.createAgent(projectId, {
    taskId, sessionId, ...(parentAgentId === null ? {} : { parentAgentId }), name: 'history actor', model: 'test/model', modelReasoningEffort: 'none',
    policyPreset: 'Read', capabilities: {}, loadedCapabilities: []
  })
  const sibling = actor(f.project.id, source.task_id, session.id)
  const other = actor(f.project.id, task.id, secondSession.id)
  const child = actor(f.project.id, task.id, secondSession.id, other.id)
  const foreignProject = f.store.createProject('foreign project', [f.root])
  const foreignTask = f.store.createTask(foreignProject.id, 'foreign task')
  const foreignSession = f.store.createSession(foreignProject.id, foreignTask.id, 'foreign session')
  const foreign = actor(foreignProject.id, foreignTask.id, foreignSession.id)
  const addHistory = (projectId, agent) => {
    f.store.enqueueMessage(projectId, agent.id, 'needle ' + agent.id)
    const claimed = f.store.claimRun(projectId, agent.id)
    for (const pending of claimed.pending) f.store.consumePending(projectId, pending.id)
    f.store.appendAssistantMessage(projectId, agent.id, claimed.step.id, 'completed')
    f.store.finishStep(projectId, claimed.step.id, 'success')
    return f.store.contextSource(projectId, agent.id).items.find(item => item.role === 'user')
  }
  const items = [sibling, other, child].map(agent => addHistory(f.project.id, agent))
  const foreignItem = addHistory(foreignProject.id, foreign)
  const read = reader(f).call
  const found = []
  let after_context_item_id
  do {
    const page = await read('history_search', { query: 'needle', limit: 1, ...(after_context_item_id === undefined ? {} : { after_context_item_id }) })
    found.push(...page.matches)
    after_context_item_id = page.next_after_context_item_id
  } while (after_context_item_id !== null)
  assert.deepEqual(new Set(found.map(item => item.agent_id)), new Set([sibling.id, other.id, child.id]))
  assert.equal(new Set(found.map(item => item.context_item_id)).size, 3)
  assert.equal((await read('history_search', { query: 'needle', session_id: secondSession.id })).matches.length, 2)
  assert.equal((await read('history_search', { query: 'needle', task_id: task.id })).matches.length, 2)
  assert.equal((await read('history_search', { query: 'needle', agent_id: child.id })).matches.length, 1)
  const childRead = await read('history_read', { context_item_id: items[2].id })
  assert.equal(childRead.parent_agent_id, other.id)
  assert.equal(childRead.session_id, secondSession.id)
  assert.equal(childRead.task_id, task.id)
  assert.ok(childRead.content.includes(child.id))
  await assert.rejects(async () => read('history_read', { context_item_id: foreignItem.id }), { code: 'HISTORY_NOT_ACCESSIBLE' })
  await assert.rejects(async () => read('history_search', { query: 'needle', agent_id: foreign.id }))
  f.db.prepare('UPDATE context_items SET visible = 0 WHERE id = ?').run(items[0].id)
  assert.equal((await read('history_search', { query: 'needle' })).matches.length, 2)
  await assert.rejects(async () => read('history_read', { context_item_id: items[0].id }), { code: 'HISTORY_NOT_ACCESSIBLE' })
})

test('Artifact ranges preserve UTF-8, search chunk boundaries and paginate without duplicate matches', async t => {
  const f = await fixture(t)
  const body = 'a'.repeat(16382) + '汉😀needle' + 'b'.repeat(17000) + 'needle'
  const [id] = await f.artifacts.save(f.project.id, [{ name: 'test', mediaType: 'text/plain', bytes: Buffer.from(body) }])
  const artifact = f.store.getArtifact(f.project.id, id)
  const hit = await f.artifacts.search(artifact, '汉😀needle', 0, 1)
  assert.equal(hit.matches[0].offset, 16382)
  const first = await f.artifacts.search(artifact, 'needle', 0, 1)
  assert.equal(first.has_more, true)
  const second = await f.artifacts.search(artifact, 'needle', first.next_offset, 1)
  assert.equal(second.matches.length, 1)
  assert.ok(second.matches[0].offset > first.matches[0].offset)
  assert.equal(second.has_more, false)
  let offset = 16382
  let text = ''
  while (text.length < '汉😀needle'.length) {
    const part = await f.artifacts.readRange(artifact, offset, 4)
    text += part.content
    assert.ok(part.end_offset > offset)
    offset = part.end_offset
  }
  assert.ok(text.startsWith('汉😀needle'))
  assert.ok(!text.includes('�'))
  const aligned = await f.artifacts.readRange(artifact, 16383, 8)
  assert.equal(aligned.offset, 16385)
  assert.ok(aligned.content.startsWith('😀'))
})

test('duplicate saves retain the verified file and a failed batch leaves only referenced blobs', async t => {
  const f = await fixture(t)
  const make = name => ({ name, mediaType: 'text/plain', bytes: Buffer.from(name) })
  const [id] = await f.artifacts.save(f.project.id, [make('kept')])
  const path = f.artifacts.resolve(f.store.getArtifact(f.project.id, id).relative_path)
  const before = await stat(path, { bigint: true })
  assert.deepEqual(await f.artifacts.save(f.project.id, [make('kept')]), [id])
  assert.equal((await stat(path, { bigint: true })).ino, before.ino)
  const create = f.store.createArtifact.bind(f.store)
  t.mock.method(f.store, 'createArtifact', (project, input) => {
    if (input.name === 'failure') throw new Error('injected registration failure')
    return create(project, input)
  })
  await assert.rejects(f.artifacts.save(f.project.id, [make('kept'), make('new'), make('failure')]), /injected/)
  assert.equal((await readdir(join(f.artifacts.root, f.project.id))).length, 1)
  assert.equal(f.store.findArtifact(f.project.id, createHash('sha256').update('new').digest('hex'), 'new', 'text/plain'), undefined)
  assert.equal((await f.artifacts.read(f.store.getArtifact(f.project.id, id))).toString(), 'kept')
})

test('Artifact full and partial reads reject corrupt, missing, oversized and cancelled objects', async t => {
  const f = await fixture(t)
  const [id] = await f.artifacts.save(f.project.id, [{ name: 'test', mediaType: 'text/plain', bytes: Buffer.from('verified content') }])
  const artifact = f.store.getArtifact(f.project.id, id)
  const path = f.artifacts.resolve(artifact.relative_path)
  assert.equal((await f.artifacts.read(artifact, { start: 2, end: 3 })).toString(), 'ri')
  const original = await readFile(path)
  assert.equal(original.subarray(0, 8).toString(), 'LENSOBJ2')
  assert.equal(original.readUInt32LE(8), 0)
  await writeFile(path, original.subarray(0, original.length - 1))
  await assert.rejects(f.artifacts.read(artifact, { start: 0, end: 0 }), { code: 'ARTIFACT_INTEGRITY_FAILED' })
  await assert.rejects(f.artifacts.read(artifact), { code: 'ARTIFACT_INTEGRITY_FAILED' })
  await writeFile(path, Buffer.concat([original, Buffer.from([0])]))
  await assert.rejects(f.artifacts.read(artifact), { code: 'ARTIFACT_INTEGRITY_FAILED' })
  await writeFile(path, original)
  await assert.rejects(f.artifacts.readRange({ ...artifact, sha256: 'wrong' }, 0, 4), { code: 'ARTIFACT_INTEGRITY_FAILED' })
  await writeFile(path, compressBytes(Buffer.alloc(100000)))
  await assert.rejects(f.artifacts.readRange(artifact, 0, 4), { code: 'ARTIFACT_INTEGRITY_FAILED' })
  await writeFile(path, Buffer.from('invalid zstd'))
  await assert.rejects(f.artifacts.read(artifact), { code: 'ARTIFACT_INTEGRITY_FAILED' })
  await writeFile(path, original)
  await assert.rejects(f.artifacts.readRange({ ...artifact, size_bytes: 64 * 1024 * 1024 + 1 }, 0, 4), { code: 'ARTIFACT_READ_LIMIT' })
  const controller = new AbortController()
  controller.abort(new Error('cancelled'))
  await assert.rejects(f.artifacts.readRange(artifact, 0, 4, controller.signal), /cancelled/)
  await unlink(path)
  await assert.rejects(f.artifacts.search(artifact, 'content', 0, 1), { code: 'ARTIFACT_MISSING' })
})

test('Result capture completeness is independent of preview omission and legacy stays unknown', async t => {
  const f = await fixture(t)
  const first = await f.dispatch({ content: 'short but capture was cut', capture: 'partial' })
  assert.deepEqual(f.yieldResult(first.call).payload, { capture: 'partial', stored: 'full', view: 'full' })
  const second = await f.dispatch({ content: 'long'.repeat(15000), capture: 'complete' })
  assert.deepEqual(f.yieldResult(second.call).payload, { capture: 'complete', stored: 'full', view: 'preview' })
  const third = await f.dispatch({ content: 'unreported' })
  assert.equal(f.yieldResult(third.call).payload.capture, 'unknown')
})


test('Executor capture flags are lifted without interpreting a partial output as failed execution', async () => {
  const invoke = async (capabilityId, response) => executorFixture(async () => response, { timeoutMs: 1000, outputLimitBytes: 1000 })
    .execute(executorInvocation({ capabilityId, arguments: { command: 'test', shell_executable_path: '/bin/sh', path: 'file' }, workspacePaths: [], signal: AbortSignal.timeout(1000) }))
  assert.equal((await invoke('read_file', { content: 'head', truncated: true })).capture, 'partial')
  const partial = { running: false, terminal_id: 'terminal_550e8400-e29b-41d4-a716-446655440000', launch_call_id: 'fixture-call',
    offset: 0, next_offset: 4, total_bytes: 8, revision: 1, unread_offset: 0, next_event_index: 1,
    events: [{ source: 'stdout', data: Buffer.from('head').toString('base64'), offset: 0 }] }
  const read = bytes => executorFixture(async () => ({ ...partial, total_bytes: bytes }))
    .execute(executorInvocation({ agentId: 'reader', capabilityId: 'terminal_read',
      arguments: { terminal_id: partial.terminal_id }, workspacePaths: [], signal: AbortSignal.timeout(1000) }))
  assert.equal((await read(8)).capture, 'partial')
  assert.equal((await read(4)).capture, 'complete')
  assert.equal((await invoke('read_file', { content: 'unknown legacy' })).capture, 'unknown')
})

test('Executor file reads forward range controls and retain continuation metadata', async () => {
  const requests = []
  const registry = new CapabilityRegistry(adapterTarget('node'))
  const adapter = executorFixture(async (method, request) => {
    requests.push({ method, request })
    if (request.files) return { files: [{ content: 'abc', offset: 0, next_offset: 3, size_bytes: 3, truncated: false, eof: true, kind: 'file', total_entries: 0 }], truncated: true }
    if (request.directory_nul_delimited) return { content: 'x\0', offset: 0, next_offset: 2, size_bytes: 129,
      truncated: true, eof: false, kind: 'directory', total_entries: 1, directory_digest: 'a'.repeat(64) }
    return { content: 'page', offset: 123, next_offset: 127, size_bytes: 200, truncated: true, eof: false, kind: 'file', total_entries: 0 }
  })
  registry.register(executorCapabilities(adapter).find(capability => capability.definition.id === 'read_file'))
  const read = args => registry.execute(executorInvocation({
    capabilityId: 'read_file', arguments: { path: 'source.ts', ...args },
    workspacePaths: ['/workspace'], signal: AbortSignal.timeout(1000)
  }))
  const first = await read({ start_line: 50, max_lines: 20, max_bytes: 4096 })
  assert.deepEqual(requests[0], { method: 'readFile', request: {
    workspace_paths: ['/workspace'], full_access: false, path: 'source.ts',
    start_line: 50, max_lines: 20, max_bytes: 4096, offset: 0
  } })
  assert.equal(first.capture, 'partial')
  assert.ok(first.content.cursor)
  assert.equal(first.content.eof, false)
  await read({ cursor: first.content.cursor })
  assert.equal(requests[1].request.offset, 127)
  assert.equal(requests[1].request.start_line, 1)
  assert.equal(requests[1].request.max_bytes, 65536)
  assert.equal(requests[1].request.max_lines, 2000)
  const directory = await read({ directory_nul_delimited: true })
  await read({ cursor: directory.content.cursor })
  assert.equal(requests[3].request.directory_nul_delimited, true)
  assert.equal(requests[3].request.directory_digest, 'a'.repeat(64))
  assert.equal(directory.content.content, 'x\0')
  assert.equal(directory.content.directory_digest, undefined)
  await assert.rejects(async () => read({ cursor: first.content.cursor, path: 'other' }), /Invalid read cursor/)
  await assert.rejects(async () => read({ cursor: first.content.cursor, offset: 12 }))
  const batch = await registry.execute(executorInvocation({ capabilityId: 'read_file',
    arguments: { files: [{ path: 'a' }, { path: 'b', start_line: 2 }], max_bytes: 4 }, workspacePaths: ['/workspace'], signal: AbortSignal.timeout(1000) }))
  assert.equal(requests.length, 5)
  assert.equal(requests[4].request.files[1].start_line, 2)
  assert.equal(batch.content.files[0].path, 'a')
  assert.equal(batch.capture, 'partial')
})

test('history pagination honors compressed overrides and legacy Result formats are rejected', async t => {
  const f = await fixture(t)
  const { call } = await f.dispatch({ content: 'original' })
  f.yieldResult(call)
  const item = f.store.contextSource(f.project.id, f.agent.id).items.at(-1)
  f.db.prepare(`INSERT INTO context_overrides(id, agent_id, target_kind, target_id, instructions, revision, created_at, updated_at)
    VALUES ('override_test', ?, 'result', ?, ?, 0, 'now', 'now')`).run(f.agent.id, item.source_id, encodeText('effective instruction'))
  const read = reader(f).call
  assert.ok((await read('history_read', { context_item_id: item.id })).content.startsWith('effective instruction'))
  assert.equal((await read('history_search', { query: 'effective instruction' })).matches[0].context_item_id, item.id)
  const partial = await read('history_read', { context_item_id: item.id, limit: 4 })
  f.db.prepare("UPDATE context_overrides SET instructions = ? WHERE id = 'override_test'").run(encodeText('changed'))
  await assert.rejects(async () => read('history_read', { context_item_id: item.id, offset: partial.next_offset, digest: partial.digest }), { code: 'HISTORY_CHANGED' })
  f.db.exec('ALTER TABLE results DROP COLUMN capture; ALTER TABLE results DROP COLUMN stored; PRAGMA user_version = 0')
  assert.throws(() => openDatabase(f.root, 'test.db'), { code: 'DATABASE_FORMAT_UNSUPPORTED' })
  assert.ok(!f.db.prepare('PRAGMA table_info(results)').all().some(column => column.name === 'capture'))
})


test('readback of escaped control characters stays below preview thresholds and does not create nested Artifacts', async t => {
  const f = await fixture(t)
  const { call } = await f.dispatch({ content: '\0'.repeat(15000) })
  const envelope = f.yieldResult(call)
  const page = await reader(f).call('artifact_read', { artifact_id: envelope.artifacts[0], limit: 3000 })
  assert.ok(estimateTokens(canonicalize(page)).expected < 12000)
  const count = f.store.listArtifacts(f.project.id, { limit: 100 }).items.length
  const stored = await f.dispatch({ content: page, capture: 'complete' })
  assert.equal(stored.result.truncated, false)
  assert.equal(f.store.listArtifacts(f.project.id, { limit: 100 }).items.length, count)
})

test('Call arguments stay unchanged through approval and two MCP input rounds', async t => {
  const f = await fixture(t)
  const { McpAdapter, McpElicitationError } = await import('../src/adapters/mcp.ts')
  const args = { arguments: { answer: 'business' }, answer: 'data', prompt: { request_state: 'data' } }
  const call = f.store.createCall(f.project.id, { workspaceId: f.store.defaultWorkspace(f.project.id).id, agentId: f.agent.id,
    source: 'user', capabilityId: 'mcp:test/tool', arguments: args, effect: 'read_only', state: 'WAITING', waitReason: 'user_input',
    prompt: { kind: 'policy_approval', question: 'approve?', options: ['approve', 'reject'] } })
  f.store.decideCall(f.project.id, call.id, 'approve', call.revision)
  let round = 0
  const adapter = new McpAdapter('test', { async call(name, input, answer, state) {
    assert.deepEqual(input, args)
    assert.deepEqual(answer, round === 0 ? undefined : {})
    assert.equal(state, round === 0 ? undefined : `state-${round}`)
    if (round++ < 2) throw new McpElicitationError({ kind: 'mcp_input_required', request_state: `state-${round}`, input_requests: {} })
    return { content: [{ type: 'text', text: 'done' }] }
  } })
  const calls = f.runtime(invocation => adapter.execute(invocation))
  for (let index = 0; index < 3; index++) {
    calls.dispatch(f.project.id, call.id)
    // Dispatch cleanup must finish before the user's next explicit continuation.
    await new Promise(resolve => globalThis.setImmediate(resolve))
    const current = f.store.getCall(f.project.id, call.id)
    assert.deepEqual(current.input, args)
    assert.deepEqual(f.store.callDetail(f.project.id, call.id).arguments, args)
    if (index < 2) {
      assert.equal(current.state, 'WAITING')
      assert.throws(() => f.store.answerCall(f.project.id, call.id, current.revision - 1, 'stale'), { code: 'REVISION_CONFLICT' })
      f.store.answerCall(f.project.id, call.id, current.revision, {})
    } else assert.equal(current.state, 'TERMINAL')
  }
  const terminal = f.store.getCall(f.project.id, call.id)
  assert.throws(() => f.store.answerCall(f.project.id, call.id, terminal.revision, 'late'), { code: 'CALL_STATE_CONFLICT' })
})

test('missing Call payload columns are rejected without rewriting stored arguments', async t => {
  const f = await fixture(t)
  const old = { arguments: { path: 'original' }, prompt: { kind: 'question' } }
  const call = f.store.createCall(f.project.id, { workspaceId: f.store.defaultWorkspace(f.project.id).id, agentId: f.agent.id, source: 'user', capabilityId: 'test', arguments: old, effect: 'read_only', state: 'WAITING', waitReason: 'user_input' })
  f.db.exec('ALTER TABLE calls DROP COLUMN continuation_json')
  assert.throws(() => openDatabase(f.root, 'test.db'), { code: 'DATABASE_FORMAT_UNSUPPORTED' })
  const unchanged = f.db.prepare('SELECT input_json, state FROM calls WHERE id = ?').get(call.id)
  assert.deepEqual(JSON.parse(decodeText(unchanged.input_json)), old)
  assert.equal(unchanged.state, 'WAITING')
})

test('Artifact save rejects unreadable sizes before any object is written', async t => {
  const f = await fixture(t)
  const limit = 64 * 1024 * 1024
  const bytes = Buffer.alloc(limit + 1)
  const outputs = [{ name: 'small', mediaType: 'text/plain', bytes: Buffer.from('small') }, { name: 'large', mediaType: 'application/octet-stream', bytes }]
  await assert.rejects(f.artifacts.save(f.project.id, outputs), { code: 'ARTIFACT_WRITE_LIMIT' })
  assert.equal(f.store.listArtifacts(f.project.id, { limit: 100 }).items.length, 0)
  const { readdir } = await import('node:fs/promises')
  await assert.rejects(readdir(f.artifacts.root), { code: 'ENOENT' })
  const [id] = await f.artifacts.save(f.project.id, [{ ...outputs[1], bytes: bytes.subarray(0, limit) }])
  const read = await f.artifacts.read(f.store.getArtifact(f.project.id, id))
  assert.equal(read.byteLength, limit)
  assert.equal(read.compare(bytes.subarray(0, limit)), 0)
})
