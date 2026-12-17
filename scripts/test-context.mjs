import { fixturePair } from './helpers/access.mjs'
import assert from 'node:assert/strict'
import { APICallError } from 'ai'
import console from 'node:console'
import { createServer } from 'node:http'
import { createServer as createHarnessServer } from '../src/http/server.ts'
import { AiModelGateway, compileModelRequest } from '../src/runtime/model.ts'
import { adapterTarget, capabilityManifest } from '../src/runtime/manifests.ts'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { parse } from 'jsonc-parser'
import { ConfigRuntime } from '../src/config/runtime.ts'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import process from 'node:process'
import { EventLog } from '../src/store/event-log.ts'
import { openDatabase } from '../src/store/database.ts'
import { encodeJson } from '../src/store/compression.ts'
import { Store } from '../src/store/store.ts'
import { EventBus } from '../src/runtime/events.ts'
import { ContextEngine } from '../src/runtime/context.ts'
import { AgentRuntime } from '../src/runtime/agent.ts'
import { initialCapabilities } from '../src/runtime/agent-defaults.ts'
import { executorCapabilities } from '../src/adapters/executor.ts'
import { KernelAdapter, kernelCapabilities } from '../src/runtime/kernel-capabilities.ts'
import { resolveProfile } from '../src/runtime/profile.ts'
import { compactionRange, compactionThreshold } from '../src/runtime/compaction.ts'
import { estimateTokens } from '../src/runtime/tokenizer.ts'
import { CapabilityRegistry } from '../src/runtime/capabilities.ts'
import { Scheduler } from '../src/runtime/scheduler.ts'
import { CallRuntime } from '../src/runtime/calls.ts'

const { AbortController, Response, URL, structuredClone } = globalThis
const baseline = parse(await readFile(new URL('../config/lens.example.jsonc', import.meta.url), 'utf8'))

test('Todo supports read/update/clear and persists without injecting its contents', async t => {
  const f = await fixture(t)
  const adapter = new KernelAdapter(f.store, {}, {}, () => {}, async () => ({}), async () => ({}))
  const ids = kernelCapabilities(adapter).map(entry => entry.definition.id)
  assert.ok(ids.includes('todo'))
  assert.ok(!ids.includes('update_plan') && !ids.includes('update_todo'))
  const invoke = args => {
    const registry = new CapabilityRegistry(adapterTarget('node'))
    const kernel = new KernelAdapter(f.store, registry, {}, () => {}, async () => ({}), async () => ({}))
    registry.register(kernelCapabilities(kernel).find(entry => entry.definition.id === 'todo'))
    return registry.execute({ projectId: f.project.id, agentId: f.agent.id, capabilityId: 'todo', arguments: args, signal: new AbortController().signal })
  }
  assert.deepEqual((await invoke({})).content.items, [])
  historyForCompact(f)
  const before = f.prepare()
  const items = [{ content: 'UNIQUE_CHECKLIST_FACT', status: 'in_progress' }]
  await invoke({ items })
  assert.deepEqual((await invoke({})).content.items, items)
  assert.deepEqual(f.prepare().messages, before.messages)
  const revision = f.store.getTodo(f.project.id, f.agent.id).revision
  await invoke({ items })
  assert.equal(f.store.getTodo(f.project.id, f.agent.id).revision, revision)
  await compact(f, undefined, async function* (request) {
    assert.ok(!JSON.stringify(request.messages).includes('UNIQUE_CHECKLIST_FACT'))
    yield { type: 'text', text: 'summary without checklist' }
    yield { type: 'end', reason: 'stop' }
  })
  await f.reopen()
  assert.deepEqual((await invoke({})).content.items, items)
  assert.ok(!f.prepare().messages.some(m => m.content.includes('UNIQUE_CHECKLIST_FACT')))
  await invoke({ items: [] })
  assert.deepEqual(f.store.getTodo(f.project.id, f.agent.id).items, [])
})

test('Agent plan reads project-scoped todo items as Facet steps and supports an empty checklist', async t => {
  const f = await fixture(t)
  const app = createHarnessServer({ store: f.store, config: { current: { config: f.config, digest: 'fixture' } },
    pair: fixturePair(), observability: { record() {} }, defaultProjectId: f.project.id,
    runtime: () => ({}), ready: () => ({ mode: 'full', blockers: [] }) })
  t.after(() => app.close())
  const url = `/api/v1/agents/${f.agent.id}/plan`
  const read = async () => {
    const response = await app.inject({ url })
    assert.equal(response.statusCode, 200, response.body)
    return response.json().data
  }
  assert.deepEqual(await read(), { agent_id: f.agent.id, items: [], revision: 0, updated_at: null })
  const todo = f.store.updateTodo(f.project.id, f.agent.id, [{ content: 'Verify totals', status: 'in_progress' }])
  assert.deepEqual(await read(), { agent_id: f.agent.id, items: [{ step: 'Verify totals', status: 'in_progress' }],
    revision: todo.revision, updated_at: todo.updated_at })
  f.store.updateTodo(f.project.id, f.agent.id, [])
  assert.deepEqual((await read()).items, [])
  assert.equal((await app.inject({ url: '/api/v1/agents/unknown/plan' })).statusCode, 404)
})

function enableTodo(f) {
  f.db.prepare("INSERT INTO capability_assignments VALUES (?, 'todo', 'workspace_write', 'now')").run(f.agent.id)
  f.db.prepare("INSERT INTO capability_loads VALUES (?, 'todo', 'now')").run(f.agent.id)
  const adapter = new KernelAdapter(f.store, f.registry, {}, () => {}, async () => ({}), async () => ({}))
  const definition = kernelCapabilities(adapter).find(entry => entry.definition.id === 'todo').definition
  const previousFind = f.registry.find
  f.registry.find = id => id === 'todo' ? definition : previousFind(id)
}

test('Todo reminder is a user message every 30000 new tokens, survives compact/restart, and never replays on retries', async t => {
  const f = await fixture(t)
  enableTodo(f)
  f.store.updateTodo(f.project.id, f.agent.id, [{ content: 'SECRET_CHECKLIST_CONTENT', status: 'pending' }])
  const reminders = () => f.prepare().messages.filter(m => m.metadata?.purpose === 'todo_reminder')
  f.turn('中'.repeat(29000))
  assert.equal(reminders().length, 0)
  f.turn('中'.repeat(1500))
  const first = reminders()
  assert.equal(first.length, 1)
  assert.equal(first[0].role, 'user')
  assert.ok(first[0].content.includes('todo({})'))
  assert.ok(!first[0].content.includes('SECRET_CHECKLIST_CONTENT'))
  const state = () => f.db.prepare('SELECT * FROM todo_reminder_state WHERE agent_id = ?').get(f.agent.id)
  const counted = state()
  f.prepare(); f.prepare()
  assert.deepEqual(state(), counted)
  await f.reopen()
  assert.deepEqual(state(), counted)
  assert.deepEqual(reminders(), first)
  f.turn('tail ' + '新'.repeat(6000))
  f.prepare()
  const pending = state().pending_tokens
  await compact(f)
  assert.equal(state().pending_tokens, pending)
  const before = f.store.contextSource(f.project.id, f.agent.id).items.filter(i => i.metadata?.purpose === 'todo_reminder').length
  f.turn('中'.repeat(30000 - pending + 10))
  const current = reminders()
  assert.equal(current.at(-1).role, 'user')
  assert.equal(f.store.contextSource(f.project.id, f.agent.id).items.filter(i => i.metadata?.purpose === 'todo_reminder').length, before + 1)
})

test('Todo reminder waits for the whole tool batch to complete', async t => {
  const f = await fixture(t)
  enableTodo(f)
  f.store.enqueueMessage(f.project.id, f.agent.id, '中'.repeat(31000))
  const run = f.store.claimRun(f.project.id, f.agent.id)
  for (const pending of run.pending) f.store.consumePending(f.project.id, pending.id)
  f.store.appendToolCalls(f.project.id, f.agent.id, run.step.id, [{ id: 'pending', name: 'todo', arguments: {} }])
  assert.ok(!f.prepare().messages.some(m => m.metadata?.purpose === 'todo_reminder'))
  const call = f.store.createCall(f.project.id, { workspaceId: f.store.defaultWorkspace(f.project.id).id, agentId: f.agent.id, stepId: run.step.id, source: 'llm', capabilityId: 'todo', providerCallId: 'pending', callOrdinal: 0, arguments: {}, effect: 'workspace_write', state: 'QUEUED' })
  f.store.startCall(f.project.id, call.id)
  f.store.completeCall(f.project.id, call.id, 'success', { items: [] })
  f.store.yieldResults(f.project.id, f.agent.id, [call.id])
  const messages = f.prepare().messages
  assert.equal(messages.at(-2).role, 'tool')
  assert.equal(messages.at(-1).metadata.purpose, 'todo_reminder')
})

test('Todo edits reject an in-flight stale compact candidate', async t => {
  const f = await fixture(t)
  historyForCompact(f)
  await assert.rejects(compact(f, undefined, async function* () {
    f.store.updateTodo(f.project.id, f.agent.id, [{ content: 'New direction', status: 'pending' }])
    yield { type: 'text', text: 'stale summary' }
    yield { type: 'end', reason: 'stop' }
  }), { code: 'REVISION_CONFLICT' })
})

test('legacy checklist config and assignments migrate without losing data', async t => {
  const f = await fixture(t)
  const config = structuredClone(baseline)
  config.roles.agent.capabilities = ['update_plan', 'update_todo']
  config.policyPresets.Write.capabilities = { update_plan: 'ask', update_todo: 'workspace_write' }
  const migrated = new ConfigRuntime('.').parse(JSON.stringify(config))
  assert.deepEqual(migrated.roles.agent.capabilities, ['todo'])
  assert.deepEqual(migrated.policyPresets.Write.capabilities, { todo: 'workspace_write' })
  const items = [{ step: 'legacy goal', status: 'pending' }]
  f.store.updateTodo(f.project.id, f.agent.id, items)
  f.db.prepare("INSERT INTO capability_assignments VALUES (?, 'update_plan', 'ask', 'now')").run(f.agent.id)
  f.db.prepare("INSERT INTO capability_assignments VALUES (?, 'update_todo', 'workspace_write', 'now')").run(f.agent.id)
  f.db.prepare("INSERT INTO capability_loads VALUES (?, 'update_plan', 'now')").run(f.agent.id)
  await f.reopen()
  assert.deepEqual(f.store.listCapabilities(f.project.id, f.agent.id), [{ capability_id: 'todo', policy: 'workspace_write', loaded: true }])
  assert.deepEqual(f.store.getTodo(f.project.id, f.agent.id).items, items)
  assert.ok(!f.prepare().messages.some(m => m.content.includes('legacy goal')))
  await f.reopen()
  assert.equal(f.store.listCapabilities(f.project.id, f.agent.id).length, 1)
})

test('MCP assignments require both role selection and current discovery', async t => {
  const f = await fixture(t)
  const tool = { id: 'mcp:localmath/double', defaultAssignment: 'configured', loadMode: 'deferred', effect: 'external' }
  const available = []
  const registry = { list: () => available, get: id => {
    const definition = available.find(item => item.id === id)
    if (!definition) throw new Error('unknown capability')
    return definition
  } }
  const defaults = () => initialCapabilities(f.config, 'agent', 'Write', registry, f.store, f.project.id)
  f.config.roles.agent.capabilities = [tool.id]
  assert.deepEqual(defaults().capabilities, {})
  available.push(tool)
  assert.deepEqual(defaults(), { capabilities: { [tool.id]: 'ask' }, loadedCapabilities: [] })
  f.config.roles.agent.capabilities = []
  assert.deepEqual(defaults().capabilities, {})
  f.config.roles.agent.capabilities = ['unknown_builtin']
  assert.throws(defaults, /unknown capability/)
})

test('capability search returns and loads assigned matches beyond unassigned candidates without a count limit', async t => {
  const f = await fixture(t)
  const registry = new CapabilityRegistry(adapterTarget('node'))
  const assigned = []
  for (let index = 0; index < 50; index++) {
    const id = `search_${String(index).padStart(2, '0')}`
    const definition = {
      id, title: 'needle', description: index < 25 ? 'needle needle' : 'available tool',
      adapterId: 'test', effect: 'read_only', loadMode: 'deferred', outputLimitBytes: 1000,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false }
    }
    registry.register({ definition, manifest: capabilityManifest(definition), claims: () => [],
      adapter: { id: 'test', execute: async () => ({ content: {} }) } })
    if (index >= 25) assigned.push(id)
  }
  f.store.replaceCapabilities(f.project.id, f.agent.id, Object.fromEntries(assigned.map(id => [id, 'ask'])), [])
  const adapter = new KernelAdapter(f.store, registry, {}, () => {}, async () => ({}), async () => ({}))
  for (const capability of kernelCapabilities(adapter)) registry.register(capability)
  const invoke = args => registry.execute({ projectId: f.project.id, agentId: f.agent.id,
    capabilityId: 'capability_search', arguments: args, signal: new AbortController().signal })
  assert.equal(registry.search('needle').length, 50)
  const result = await invoke({ query: 'needle' })
  assert.deepEqual(result.content.map(entry => entry.id), assigned)
  assert.ok(f.store.listCapabilities(f.project.id, f.agent.id).every(entry => !entry.loaded))
  const load = await registry.execute({ projectId: f.project.id, agentId: f.agent.id,
    capabilityId: 'capability_load', arguments: { capability_ids: assigned }, signal: new AbortController().signal })
  assert.deepEqual(load.content.loaded, assigned)
  assert.equal(load.content.effective_from, 'next_eligible_model_attempt')
  const assignments = f.store.listCapabilities(f.project.id, f.agent.id)
  assert.equal(assignments.length, assigned.length)
  assert.ok(assignments.every(entry => entry.loaded && entry.policy === 'ask'))
  assert.deepEqual((await invoke({ query: 'needle' })).content.map(entry => entry.id), assigned)
  assert.deepEqual(f.store.listCapabilities(f.project.id, f.agent.id), assignments)
  const revision = f.store.stateRevision()
  const empty = await invoke({ query: 'no-match' })
  assert.deepEqual(empty.content, [])
  assert.equal(f.store.stateRevision(), revision)
  await assert.rejects(registry.execute({ projectId: f.project.id, agentId: null,
    capabilityId: 'capability_search', arguments: { query: 'needle' }, signal: new AbortController().signal }), { code: 'AGENT_REQUIRED' })
})

function childAgent(f, parent = f.agent, forkContext = 'none') {
  return f.store.createSubagent(f.project.id, parent.id, {
    name: 'child', model: 'openai/gpt-5', modelReasoningEffort: 'none', policyPreset: 'Read',
    capabilities: {}, loadedCapabilities: [], forkContext,
    ...(forkContext === 'none' ? { initialMessage: 'child assignment' } : {})
  }).agent
}

test('Agent messages wake parents, siblings and roots while rejecting idle cross-Session recipients', async t => {
  const f = await fixture(t)
  const child = childAgent(f)
  const sibling = childAgent(f)
  const root = f.createAgent()
  const wakes = []
  const registry = new CapabilityRegistry(adapterTarget('node'))
  const adapter = new KernelAdapter(f.store, registry, {}, (_project, agent) => wakes.push(agent), async () => ({}), async () => ({}))
  for (const capability of kernelCapabilities(adapter)) registry.register(capability)
  const send = target => registry.execute({ projectId: f.project.id, agentId: child.id, capabilityId: 'agents_send_messages', arguments: { agent_ids: [target], content: 'report' }, signal: new AbortController().signal })
  for (const target of [f.agent, sibling, root]) {
    const result = await send(target.id)
    const message = f.store.getMessage(f.project.id, result.content.deliveries[0].message_id)
    assert.equal(message.source_agent_id, child.id)
    assert.equal(message.agent_id, target.id)
  }
  assert.deepEqual(wakes, [f.agent.id, sibling.id, root.id])
  const session = f.store.createSession(f.project.id, f.agent.task_id, 'other')
  const other = f.store.createAgent(f.project.id, { taskId: f.agent.task_id, sessionId: session.id, name: 'other', model: 'openai/gpt-5', modelReasoningEffort: 'none', policyPreset: 'Read', capabilities: {}, loadedCapabilities: [] })
  await send(other.id)
  assert.equal(wakes.at(-1), other.id)
  const ingress = { clientId: 'test', key: 'report', operation: 'subagent.message', digest: 'report' }
  const delivered = f.store.enqueueSubagentMessage(f.project.id, child.id, f.agent.id, 'http report', ingress)
  assert.equal(delivered.message.source_agent_id, child.id)
  assert.deepEqual(f.store.enqueueSubagentMessage(f.project.id, child.id, f.agent.id, 'http report', ingress), delivered)
  assert.throws(() => f.store.enqueueSubagentMessage(f.project.id, child.id, other.id, 'no', { ...ingress, key: 'other' }), { code: 'AGENT_NOT_FOUND' })
})

test('Agent wait returns consumed messages once per cursor and terminal outcomes with final answers', async t => {
  const f = await fixture(t)
  const child = childAgent(f)
  const signal = new AbortController().signal
  const wait = cursor => f.store.waitForAgents(f.project.id, f.agent.id, { agent_ids: [child.id], timeout_ms: 1000, cursor }, signal)
  const report = f.store.enqueueMessage(f.project.id, f.agent.id, 'progress', child.id)
  f.store.consumePending(f.project.id, report.pending.id)
  const received = await wait()
  assert.equal(received.events[0].type, 'message')
  assert.equal(received.events[0].message.content, 'progress')
  const run = f.store.claimRun(f.project.id, child.id)
  for (const pending of run.pending) f.store.consumePending(f.project.id, pending.id)
  const waiting = wait(received.cursor)
  f.store.appendAssistantMessage(f.project.id, child.id, run.step.id, 'final answer')
  f.store.finishStep(f.project.id, run.step.id, 'success')
  const done = await waiting
  let cursor = done.cursor
  assert.equal(done.events[0].run.outcome, 'success')
  assert.equal(done.events[0].message.content, 'final answer')
  for (const outcome of ['failed', 'cancelled', 'interrupted']) {
    f.store.enqueueMessage(f.project.id, child.id, 'next')
    const next = f.store.claimRun(f.project.id, child.id)
    for (const pending of next.pending) f.store.consumePending(f.project.id, pending.id)
    f.store.finishStep(f.project.id, next.step.id, outcome, 'TEST_REASON')
    const terminal = await wait(cursor)
    cursor = terminal.cursor
    assert.equal(terminal.events.length, 1)
    assert.equal(terminal.events[0].run.outcome, outcome)
    assert.equal(terminal.events[0].run.error_code, 'TEST_REASON')
    assert.equal(terminal.events[0].message, null, 'must not return the previous run answer')
  }
  const idle = f.createAgent()
  assert.equal((await f.store.waitForAgents(f.project.id, child.id, { agent_ids: [idle.id], timeout_ms: 5 }, signal)).status, 'timeout')
  await assert.rejects(wait('invalid'), { code: 'INVALID_INPUT' })
})

test('full Subagent inherits current Working payload and open turn without inheriting live tool execution', async t => {
  const f = await fixture(t)
  f.turn('earlier', Array.from({ length: 16 }, () => 'x'.repeat(12000)))
  f.prepare(10000)
  const snipped = f.store.workingContext(f.project.id, f.agent.id).items.find(item => item.snipped)
  assert.ok(snipped)
  f.store.enqueueMessage(f.project.id, f.agent.id, 'CURRENT_USER_GOAL')
  const run = f.store.claimRun(f.project.id, f.agent.id)
  for (const pending of run.pending) f.store.consumePending(f.project.id, pending.id)
  f.store.appendToolCalls(f.project.id, f.agent.id, run.step.id, [{ id: 'live', name: 'subagent_create', arguments: { forkContext: 'full' } }])
  const before = f.store.workingContext(f.project.id, f.agent.id)
  const child = childAgent(f, f.agent, 'full')
  const items = f.store.workingContext(f.project.id, child.id).items
  assert.ok(items.some(item => item.content === 'CURRENT_USER_GOAL'))
  assert.ok(items.some(item => item.content === snipped.content && item.snipped))
  assert.ok(items.some(item => item.content.includes('Unfinished parent tool calls')))
  assert.ok(!items.some(item => item.tool_call_id === 'live'))
  assert.deepEqual(f.store.workingContext(f.project.id, f.agent.id), before)
  const prepared = f.context.prepare(f.project.id, child.id, f.config, 100000, f.profile)
  assert.doesNotThrow(() => compileModelRequest({ model: child.model, messages: prepared.messages, tools: [], reasoningEffort: 'none', signal: new AbortController().signal }, f.config))
  f.store.cancelAgent(f.project.id, f.agent.id)
  const parentState = (await f.store.waitForAgents(f.project.id, child.id, { agent_ids: [f.agent.id], timeout_ms: 10 }, new AbortController().signal)).events[0]
  assert.equal(parentState.run.outcome, 'cancelled', 'copied Context is not an incoming message')
  await f.reopen()
  assert.ok(f.store.workingContext(f.project.id, child.id).items.some(item => item.content === snipped.content && item.snipped))
})

test('full Subagent inherits the active Working summary and tail rather than archived originals', async t => {
  const f = await fixture(t)
  historyForCompact(f)
  await compact(f)
  const working = f.store.workingContext(f.project.id, f.agent.id).items
  const child = childAgent(f, f.agent, 'full')
  assert.deepEqual(f.store.workingContext(f.project.id, child.id).items.map(item => item.content), working.map(item => item.content))
  assert.ok(!f.store.contextSource(f.project.id, child.id).items.some(item => item.locked))
})

test('Agent wait leaves the only tool slot available for the target Agent', async t => {
  const f = await fixture(t)
  const child = childAgent(f)
  const childRun = f.store.claimRun(f.project.id, child.id)
  for (const pending of childRun.pending) f.store.consumePending(f.project.id, pending.id)
  const registry = new CapabilityRegistry(adapterTarget('node'))
  const kernel = new KernelAdapter(f.store, registry, {}, () => {}, async () => ({}), async () => ({}))
  for (const capability of kernelCapabilities(kernel)) registry.register(capability)
  const scheduler = new Scheduler({ instanceMax: 1, perStepMax: 1, perAdapterMax: 1 })
  const calls = new CallRuntime(f.store, registry, scheduler, { save: async () => [] }, f.events)
  const controller = new AbortController()
  const timer = globalThis.setTimeout(() => controller.abort(new Error('wait blocked child tools')), 2000)
  try {
    const waitCall = f.store.createCall(f.project.id, { workspaceId: f.store.defaultWorkspace(f.project.id).id, agentId: f.agent.id, source: 'user', capabilityId: 'wait_agents', arguments: { agent_ids: [child.id], timeout_ms: 1500 }, effect: 'read_only', state: 'QUEUED' })
    calls.dispatch(f.project.id, waitCall.id, controller.signal)
    const echo = f.store.createCall(f.project.id, { workspaceId: f.store.defaultWorkspace(f.project.id).id, agentId: child.id, stepId: childRun.step.id, source: 'llm', capabilityId: 'system_echo', arguments: {}, effect: 'read_only', state: 'QUEUED' })
    calls.dispatch(f.project.id, echo.id, controller.signal)
    await calls.waitAll(f.project.id, [echo.id], controller.signal)
    f.store.appendAssistantMessage(f.project.id, child.id, childRun.step.id, 'child finished using tools')
    f.store.finishStep(f.project.id, childRun.step.id, 'success')
    await calls.waitAll(f.project.id, [waitCall.id], controller.signal)
    const result = f.store.getResult(f.project.id, f.db.prepare('SELECT id FROM results WHERE call_id = ?').get(waitCall.id).id)
    assert.equal(result.content.events[0].run.outcome, 'success')
    assert.equal(result.content.events[0].message.content, 'child finished using tools')
  } finally {
    globalThis.clearTimeout(timer)
    await calls.close()
    scheduler.close()
  }
})

test('subagent_create returns the created Agent and Run through the registry with and without an initial message', async t => {
  const f = await fixture(t)
  f.config.roles.subagent.capabilities = []
  f.turn('inherited assignment')
  const requests = []
  const runtime = f.runtime(async function* (request) {
    requests.push(request)
    yield { type: 'text', text: 'child answer' }
    yield { type: 'end', reason: 'stop' }
  })
  const registry = new CapabilityRegistry(adapterTarget('node'))
  const kernel = new KernelAdapter(f.store, registry, { current: { config: f.config } }, () => {},
    runtime.createSubagent.bind(runtime), async () => ({}))
  for (const capability of kernelCapabilities(kernel)) registry.register(capability)
  try {
    for (const args of [
      { name: 'inherited child', forkContext: 'full' },
      { name: 'assigned child', forkContext: 'none', message: 'explicit assignment' }
    ]) {
      const before = f.store.listAgents(f.project.id, 'task_id', f.agent.task_id).length
      const { content: created } = await registry.execute({ projectId: f.project.id, agentId: f.agent.id,
        capabilityId: 'subagent_create', arguments: args, signal: new AbortController().signal })
      assert.equal(created.agent.name, args.name)
      assert.equal(created.agent.parent_agent_id, f.agent.id)
      assert.equal(created.agent.session_id, f.agent.session_id)
      assert.equal(created.agent.task_id, f.agent.task_id)
      assert.equal(created.run.agent_id, created.agent.id)
      assert.equal(f.store.listAgents(f.project.id, 'task_id', f.agent.task_id).length, before + 1)
      if (args.message === undefined) {
        assert.equal(created.message, null)
        assert.equal(created.pending, null)
      } else {
        assert.equal(created.message.content, args.message)
        assert.equal(created.message.agent_id, created.agent.id)
        assert.equal(created.pending.message_id, created.message.id)
      }
      const finished = (await f.store.waitForAgents(f.project.id, f.agent.id, { agent_ids: [created.agent.id], timeout_ms: 1000 }, new AbortController().signal)).events[0]
      assert.equal(finished.type, 'result')
      assert.equal(finished.run.id, created.run.id)
      assert.equal(finished.run.outcome, 'success')
      assert.equal(finished.message.content, 'child answer')
    }
    assert.equal(requests.length, 2)
    assert.ok(requests[0].messages.some(message => message.content === 'inherited assignment'))
    assert.ok(requests[1].messages.some(message => message.content ===
      `Agent message\nsource_session_id: ${f.agent.session_id}\nsource_agent_id: ${f.agent.id}\n\nexplicit assignment`))
  } finally {
    await runtime.close()
  }
})

test('runtime full fork sends the current parent goal to the child model', async t => {
  const f = await fixture(t)
  f.config.roles.subagent.capabilities = []
  f.store.enqueueMessage(f.project.id, f.agent.id, 'CURRENT_PARENT_GOAL')
  const run = f.store.claimRun(f.project.id, f.agent.id)
  for (const pending of run.pending) f.store.consumePending(f.project.id, pending.id)
  f.store.appendToolCalls(f.project.id, f.agent.id, run.step.id, [{ id: 'spawn', name: 'subagent_create', arguments: { forkContext: 'full' } }])
  const requests = []
  const runtime = f.runtime(async function* (request) {
    requests.push(request)
    yield { type: 'text', text: 'child answer' }
    yield { type: 'end', reason: 'stop' }
  })
  try {
    const created = await runtime.createSubagent(f.project.id, { parentAgentId: f.agent.id, name: 'child', forkContext: 'full' }, new AbortController().signal)
    const result = (await f.store.waitForAgents(f.project.id, f.agent.id, { agent_ids: [created.agent.id], timeout_ms: 1000 }, new AbortController().signal)).events[0]
    assert.equal(result.run.outcome, 'success')
    assert.equal(result.message.content, 'child answer')
    assert.ok(requests[0].messages.some(message => message.content === 'CURRENT_PARENT_GOAL'))
    assert.doesNotThrow(() => compileModelRequest(requests[0], f.config))
  } finally {
    await runtime.close()
  }
})

test('pending messages stay outside active Context until the complete tool batch is delivered', async t => {
  const f = await fixture(t)
  f.store.enqueueMessage(f.project.id, f.agent.id, 'original')
  const claimed = f.store.claimRun(f.project.id, f.agent.id)
  f.store.consumePendingForStep(f.project.id, claimed.step.id)
  f.store.appendToolCalls(f.project.id, f.agent.id, claimed.step.id, [{ id: 'read', name: 'read_file', arguments: {} }])
  const call = f.store.createCall(f.project.id, { workspaceId: f.store.defaultWorkspace(f.project.id).id, agentId: f.agent.id,
    stepId: claimed.step.id, source: 'llm', capabilityId: 'read_file', providerCallId: 'read', callOrdinal: 0,
    arguments: {}, effect: 'read_only', state: 'QUEUED' })
  f.store.startCall(f.project.id, call.id)
  const revision = f.store.getAgent(f.project.id, f.agent.id).context_revision
  const first = f.store.enqueueMessage(f.project.id, f.agent.id, 'first pending')
  const second = f.store.enqueueMessage(f.project.id, f.agent.id, 'second pending')
  const removed = f.store.enqueueMessage(f.project.id, f.agent.id, 'removed pending')
  assert.equal(f.store.getAgent(f.project.id, f.agent.id).context_revision, revision)
  assert.ok(!JSON.stringify(f.prepare().messages).includes('pending'))
  f.store.updatePending(f.project.id, first.pending.id, 0, 'edited pending')
  f.store.deletePending(f.project.id, removed.pending.id, 0)
  f.store.reorderPending(f.project.id, f.agent.id, [second.pending.id, first.pending.id])
  assert.throws(() => f.store.consumePendingForStep(f.project.id, claimed.step.id), { code: 'CONTEXT_BOUNDARY_INVALID' })
  f.store.completeCall(f.project.id, call.id, 'success', 'read result')
  f.store.yieldResults(f.project.id, f.agent.id, [call.id])
  const step = f.store.continueRun(f.project.id, claimed.step.id)
  const delivered = f.store.consumePendingForStep(f.project.id, step.id)
  assert.deepEqual(delivered.map(m => m.id), [second.pending.id, first.pending.id])
  const messages = f.prepare().messages
  assert.deepEqual(messages.slice(-3).map(m => m.role), ['tool', 'user', 'user'])
  assert.deepEqual(messages.slice(-2).map(m => m.content), ['second pending', 'edited pending'])
  assert.ok(!JSON.stringify(messages).includes('removed pending'))
  assert.equal(f.store.listPending(f.project.id, f.agent.id, { limit: 100 }).items.length, 0)
  assert.deepEqual(f.store.getRunGoal(f.project.id, claimed.run.id).message_ids,
    [claimed.pending[0].message_id, second.message.id, first.message.id])
  assert.equal(f.store.finishStep(f.project.id, step.id, 'success').run.state, 'TERMINAL')
  assert.equal(f.store.claimRun(f.project.id, f.agent.id), null)
})

test('idle pending edits, deletion and order are reflected in the claimed Context', async t => {
  const f = await fixture(t)
  const first = f.store.enqueueMessage(f.project.id, f.agent.id, 'first')
  const second = f.store.enqueueMessage(f.project.id, f.agent.id, 'second')
  const removed = f.store.enqueueMessage(f.project.id, f.agent.id, 'removed')
  f.store.deletePending(f.project.id, removed.pending.id, 0)
  assert.ok(!f.prepare().messages.some(m => m.content === 'removed'))
  f.store.reorderPending(f.project.id, f.agent.id, [second.pending.id, first.pending.id])
  const claimed = f.store.claimRun(f.project.id, f.agent.id)
  f.store.consumePendingForStep(f.project.id, claimed.step.id)
  assert.deepEqual(f.prepare().messages.filter(m => m.role === 'user').map(m => m.content), ['second', 'first'])
})

test('environment snapshots survive restart and fork, avoid open tool batches, and refresh after compaction', async t => {
  const f = await fixture(t)
  const catalog = { status: 'available', shells: [{ kind: 'custom', executable: '/fixture-shell/custom' }], truncated: false }
  const capture = (agent = f.agent) => f.context.captureForStep(f.project.id, agent.id, catalog)
  const snapshots = source => source.items.filter(item => item.metadata?.purpose === 'runtime_context')
  const first = snapshots(capture())[0]
  await f.reopen()
  assert.deepEqual(snapshots(capture()).map(item => item.id), [first.id])
  const child = childAgent(f, f.agent, 'full')
  const inherited = snapshots(capture(child))
  assert.equal(inherited.length, 1)
  assert.equal(f.store.getMessage(f.project.id, inherited[0].source_id).origin, 'system')
  historyForCompact(f)
  const range = compactionRange(f.prepare())
  assert.ok(range.ids.includes(first.id))
  assert.ok(range.messages.every(message => message.metadata?.purpose !== 'runtime_context'))
  await compact(f)
  assert.equal(snapshots(capture()).filter(item => !item.locked).length, 1)
  assert.notEqual(snapshots(capture()).at(-1).id, first.id)
  f.store.enqueueMessage(f.project.id, f.agent.id, 'tool batch')
  const run = f.store.claimRun(f.project.id, f.agent.id)
  f.store.consumePendingForStep(f.project.id, run.step.id)
  f.store.appendToolCalls(f.project.id, f.agent.id, run.step.id, [{ id: 'pending', name: 'read_file', arguments: {} }])
  const before = snapshots(capture()).length
  const later = f.context.captureForStep(f.project.id, f.agent.id, { status: 'unavailable' })
  assert.equal(snapshots(later).length, before)
})

test('an authorized step receives the Workspace Shell catalog; a later restricted run cannot replay its paths', async t => {
  const f = await fixture(t)
  const registry = new CapabilityRegistry(adapterTarget('node'))
  for (const capability of executorCapabilities({})) registry.register(capability)
  const id = 'terminal_command_run'
  f.store.replaceCapabilities(f.project.id, f.agent.id, { [id]: 'ask' }, [id])
  const requests = []
  const gateway = { resolve: () => ({ profile: f.profile, contextWindowTokens: 100000 }), stream: async function* (request) {
    requests.push(request)
    yield { type: 'text', text: 'done' }
    yield { type: 'end', reason: 'stop' }
  } }
  let discoveries = 0
  const discover = async (projectId, workspace) => {
    assert.equal(workspace.id, f.store.defaultWorkspace(projectId).id)
    discoveries++
    return { status: 'available', shells: [{ kind: 'bash', executable: '/fixture-shell/bash' }], truncated: false }
  }
  const runtime = new AgentRuntime(f.store, { current: { config: f.config, digest: 'test' } },
    new ContextEngine(f.store, registry), gateway, registry, {}, {}, f.events, undefined, undefined, discover)
  try {
    for (const allowed of [true, false]) {
      const permissions = ['run.start', 'project.read', ...(allowed ? ['process.execute'] : [])]
      const authorization = { clientId: 'fixture', authEpoch: 1, policyRevision: 1, permissions, projectIds: ['*'] }
      const queued = f.store.enqueueMessage(f.project.id, f.agent.id, 'inspect environment', undefined,
        { clientId: 'fixture', key: String(allowed), digest: String(allowed), operation: 'message', authorization })
      runtime.wake(f.project.id, f.agent.id)
      await until(() => f.store.getRun(f.project.id, queued.run.id).state === 'TERMINAL')
      assert.equal(f.store.getRun(f.project.id, queued.run.id).outcome, 'success')
      assert.equal(requests.at(-1).messages.some(message => message.content.includes('/fixture-shell/bash')), allowed)
    }
    assert.equal(discoveries, 1)
  } finally { await runtime.close() }
})

test('runtime delivers model and ask_user pending input after tool results without an extra turn', async t => {
  const f = await fixture(t)
  const registry = new CapabilityRegistry(adapterTarget('node'))
  const events = f.events
  const kernel = new KernelAdapter(f.store, registry, {}, () => {}, async () => ({}), async () => ({}))
  for (const capability of kernelCapabilities(kernel)) registry.register(capability)
  f.store.replaceCapabilities(f.project.id, f.agent.id, { system_echo: 'read_only', ask_user: 'read_only' }, ['system_echo', 'ask_user'])
  const scheduler = new Scheduler({ instanceMax: 2, perStepMax: 2, perAdapterMax: 2 })
  const calls = new CallRuntime(f.store, registry, scheduler, { save: async () => [] }, events)
  const requests = []
  const gateway = { resolve: () => ({ profile: f.profile, contextWindowTokens: 100000 }), stream: async function* (request) {
    requests.push(request)
    if (requests.length === 1) {
      f.store.enqueueMessage(f.project.id, f.agent.id, 'during model')
      assert.equal(request.signal.aborted, false)
      yield { type: 'tool', ordinal: 0, id: 'echo', name: 'system_echo', arguments: {} }
      yield { type: 'tool', ordinal: 1, id: 'question', name: 'ask_user', arguments: { question: 'Which option?' } }
    } else yield { type: 'text', text: 'done' }
    yield { type: 'end', reason: 'stop' }
  } }
  const runtime = new AgentRuntime(f.store, { current: { config: f.config, digest: 'test' } },
    new ContextEngine(f.store, registry), gateway, registry, calls, {}, events)
  const queued = f.store.enqueueMessage(f.project.id, f.agent.id, 'original')
  try {
    runtime.wake(f.project.id, f.agent.id)
    const question = await until(() => f.db.prepare("SELECT * FROM calls WHERE capability_id = 'ask_user' AND state = 'WAITING'").get())
    f.store.enqueueMessage(f.project.id, f.agent.id, 'during ask_user')
    assert.equal(requests.length, 1)
    assert.ok(!JSON.stringify(f.prepare().messages).includes('during '))
    f.store.answerCall(f.project.id, question.id, question.revision, 'chosen answer')
    calls.dispatch(f.project.id, question.id)
    await until(() => f.store.getRun(f.project.id, queued.run.id).state === 'TERMINAL')
    assert.equal(f.store.getRun(f.project.id, queued.run.id).outcome, 'success')
    assert.equal(requests.length, 2)
    const messages = requests[1].messages
    assert.deepEqual(messages.slice(-4).map(m => m.role), ['tool', 'tool', 'user', 'user'])
    assert.equal(messages.at(-3).toolName, 'ask_user')
    assert.ok(messages.at(-3).content.includes('chosen answer'))
    assert.deepEqual(messages.slice(-2).map(m => m.content), ['during model', 'during ask_user'])
    assert.equal(f.store.listPending(f.project.id, f.agent.id, { limit: 100 }).items.length, 0)
    assert.doesNotThrow(() => compileModelRequest(requests[1], f.config))
  } finally {
    await runtime.close()
    await calls.close()
    scheduler.close()
  }
})

test('runtime keeps the same Run READY after a final answer with pending input', async t => {
  const f = await fixture(t)
  const requests = []
  let queued
  const runtime = f.runtime(async function* (request) {
    requests.push(request)
    if (requests.length === 1) {
      queued = f.store.enqueueMessage(f.project.id, f.agent.id, 'correction')
      assert.equal(request.signal.aborted, false)
    }
    yield { type: 'text', text: requests.length === 1 ? 'first final' : 'second final' }
    yield { type: 'end', reason: 'stop' }
  })
  const initial = f.store.enqueueMessage(f.project.id, f.agent.id, 'original')
  try {
    runtime.wake(f.project.id, f.agent.id)
    await until(() => f.store.getRun(f.project.id, initial.run.id).state === 'TERMINAL')
    assert.equal(queued.run.id, initial.run.id)
    assert.equal(requests.length, 2)
    assert.deepEqual(requests[1].messages.slice(-2).map(m => [m.role, m.content]), [['assistant', 'first final'], ['user', 'correction']])
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM runs WHERE agent_id = ?').get(f.agent.id).n, 1)
    assert.equal(f.store.getRun(f.project.id, initial.run.id).outcome, 'success')
  } finally { await runtime.close() }
})

test('runtime admits pending input before a provider retry', async t => {
  const f = await fixture(t)
  f.config.roles.agent.providerRouting.retryMaxAttempts = 2
  const requests = []
  const runtime = f.runtime(async function* (request) {
    requests.push(request)
    if (requests.length === 1) {
      f.store.enqueueMessage(f.project.id, f.agent.id, 'retry correction')
      throw providerFailure('transient provider failure')
    }
    yield { type: 'text', text: 'done' }
    yield { type: 'end', reason: 'stop' }
  })
  const queued = f.store.enqueueMessage(f.project.id, f.agent.id, 'original')
  try {
    runtime.wake(f.project.id, f.agent.id)
    await until(() => f.store.getRun(f.project.id, queued.run.id).state === 'TERMINAL')
    assert.equal(f.store.getRun(f.project.id, queued.run.id).outcome, 'success')
    assert.equal(requests.length, 2)
    assert.equal(requests[1].messages.at(-1).content, 'retry correction')
  } finally { await runtime.close() }
})

async function until(read) {
  for (let i = 0; i < 400; i++) {
    const value = read()
    if (value) return value
    await delay(5)
  }
  assert.fail('Runtime did not reach the expected state')
}

for (const newInput of [false, true]) {
  test(`compaction failure after tools preserves delivered input on retry (new input: ${newInput})`, async t => {
    const f = await fixture(t)
    historyForCompact(f)
    const registry = new CapabilityRegistry(adapterTarget('node'))
    const events = f.events
    const kernel = new KernelAdapter(f.store, registry, {}, () => {}, async () => ({}), async () => ({}))
    for (const capability of kernelCapabilities(kernel)) registry.register(capability)
    f.store.replaceCapabilities(f.project.id, f.agent.id, { system_echo: 'read_only' }, ['system_echo'])
    const scheduler = new Scheduler({ instanceMax: 1, perStepMax: 1, perAdapterMax: 1 })
    const calls = new CallRuntime(f.store, registry, scheduler, { save: async () => [] }, events)
    const requests = []
    let compactions = 0
    let beforeFailure
    const gateway = { resolve: () => ({ profile: f.profile, contextWindowTokens: 100000 }), stream: async function* (request) {
      if (request.messages.some(m => m.content.startsWith('Summarize the durable facts'))) {
        compactions += 1
        beforeFailure = f.store.contextSource(f.project.id, f.agent.id).items
        throw new Error('compactor unavailable')
      }
      requests.push(request)
      if (requests.length === 1) {
        if (newInput) f.store.enqueueMessage(f.project.id, f.agent.id, 'new correction')
        f.config.providers.openai.models['gpt-5'].compactionThresholdTokens = 11000
        yield { type: 'tool', ordinal: 0, id: 'echo', name: 'system_echo', arguments: {} }
      } else yield { type: 'text', text: 'done' }
      yield { type: 'end', reason: 'stop' }
    } }
    const runtime = new AgentRuntime(f.store, { current: { config: f.config, digest: 'test' } },
      new ContextEngine(f.store, registry), gateway, registry, calls, {}, events)
    const queued = f.store.enqueueMessage(f.project.id, f.agent.id, 'original request')
    try {
      runtime.wake(f.project.id, f.agent.id)
      await until(() => f.store.getRun(f.project.id, queued.run.id).state === 'TERMINAL')
      assert.equal(f.store.getRun(f.project.id, queued.run.id).error_code, 'COMPACTION_FAILED')
      assert.equal(compactions, 1)
      assert.deepEqual(f.store.listPending(f.project.id, f.agent.id, { limit: 100 }).items.map(m => m.content), newInput ? ['new correction'] : [])
      assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM calls WHERE agent_id = ? AND outcome = 'success'").get(f.agent.id).n, 1)
      const original = beforeFailure.find(m => m.source_id === queued.message.id)
      delete f.config.providers.openai.models['gpt-5'].compactionThresholdTokens
      const retry = f.store.retryAgent(f.project.id, f.agent.id)
      runtime.wake(f.project.id, f.agent.id)
      await until(() => f.store.getRun(f.project.id, retry.id).state === 'TERMINAL')
      assert.equal(f.store.getRun(f.project.id, retry.id).outcome, 'success')
      assert.equal(requests.length, 2)
      const after = f.store.contextSource(f.project.id, f.agent.id).items
      assert.deepEqual(after.find(m => m.id === original.id), original)
      assert.deepEqual(requests[1].messages.slice(newInput ? -4 : -3).map(m => m.role), newInput ? ['user', 'assistant', 'tool', 'user'] : ['user', 'assistant', 'tool'])
      assert.equal(requests[1].messages.filter(m => m.content === 'original request').length, 1)
      if (newInput) assert.equal(requests[1].messages.at(-1).content, 'new correction')
      assert.equal(f.store.listPending(f.project.id, f.agent.id, { limit: 100 }).items.length, 0)
      assert.doesNotThrow(() => compileModelRequest(requests[1], f.config))
    } finally {
      await runtime.close()
      await calls.close()
      scheduler.close()
    }
  })
}

test('pending restored after compaction failure can be claimed without deleting the old Step group', async t => {
  const f = await fixture(t)
  f.store.enqueueMessage(f.project.id, f.agent.id, 'original')
  const claimed = f.store.claimRun(f.project.id, f.agent.id)
  const pending = f.store.consumePendingForStep(f.project.id, claimed.step.id)
  for (const message of pending) f.store.restorePending(f.project.id, message)
  f.store.finishStep(f.project.id, claimed.step.id, 'failed', 'COMPACTION_FAILED')
  f.store.retryAgent(f.project.id, f.agent.id)
  const retry = f.store.claimRun(f.project.id, f.agent.id)
  f.store.consumePendingForStep(f.project.id, retry.step.id)
  assert.equal(f.prepare().messages.filter(m => m.content === 'original').length, 1)
  assert.equal(f.store.getStep(f.project.id, claimed.step.id).outcome, 'failed')
})

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'lens-context-'))
  let db = openDatabase(root, 'test.db')
  const events = new EventBus('test', { maxBufferedEvents: 100, maxBufferedBytes: 1000000 }, () => 0)
  let store = new Store(db, events)
  const project = store.createProject('test', [root])
  const workspace = store.listWorkspaces(project.id)[0]
  const task = store.createTask(project.id, 'test')
  const session = store.createSession(project.id, task.id, 'test')
  const createAgent = () => store.createAgent(project.id, { taskId: task.id, sessionId: session.id, name: 'test', model: 'openai/gpt-5', modelReasoningEffort: 'none', policyPreset: 'Read', capabilities: {}, loadedCapabilities: [] })
  const agent = createAgent()
  const config = structuredClone(baseline)
  config.roles.compactor.providerRouting.retryMaxAttempts = 1
  config.compaction = { summaryMaxTokens: 1000 }
  config.contextBudget = { outputReserveTokens: 100, safetyMarginTokens: 100 }
  const registry = { find: () => undefined, list: () => [], available: () => true }
  const profile = resolveProfile(config)
  let context = new ContextEngine(store, registry)
  const prepare = (window = 100000) => context.prepare(project.id, agent.id, config, window, profile)
  function turn(text, results = []) {
    store.enqueueMessage(project.id, agent.id, text)
    const run = store.claimRun(project.id, agent.id)
    for (const pending of run.pending) store.consumePending(project.id, pending.id)
    for (const [index, content] of results.entries()) {
      const toolId = `${run.step.id}-${index}`
      store.appendToolCalls(project.id, agent.id, run.step.id, [{ id: toolId, name: 'read_file', arguments: { path: `file-${index}` } }])
      const call = store.createCall(project.id, { workspaceId: workspace.id, agentId: agent.id, stepId: run.step.id, source: 'llm', capabilityId: 'read_file', providerCallId: toolId, callOrdinal: index, arguments: {}, effect: 'read_only', state: 'QUEUED' })
      store.startCall(project.id, call.id)
      store.completeCall(project.id, call.id, 'success', content)
      store.yieldResults(project.id, agent.id, [call.id])
    }
    store.appendAssistantMessage(project.id, agent.id, run.step.id, 'done')
    store.finishStep(project.id, run.step.id, 'success')
  }
  function runtime(stream, resolve = () => ({ profile, contextWindowTokens: 100000 }), authorize) {
    const gateway = { resolve, stream }
    return new AgentRuntime(store, { current: { config, digest: 'test' } }, context, gateway, registry, {}, {}, events, undefined, authorize)
  }
  const f = {
    get store() { return store }, get db() { return db }, get context() { return context },
    project, agent, config, profile, prepare, turn, runtime, createAgent, registry, events,
    async reopen() {
      await store.close()
      db = openDatabase(root, 'test.db')
      store = new Store(db, events)
      context = new ContextEngine(store, registry)
    }
  }
  t.after(async () => { await store.close(); await rm(root, { recursive: true, force: true }) })
  return f
}

function compact(f, focus, stream = async function* () { yield { type: 'text', text: 'durable summary' }; yield { type: 'end', reason: 'stop' } }) {
  return f.runtime(stream).compact(f.project.id, f.agent.id, f.store.getAgent(f.project.id, f.agent.id).context_revision, focus, new AbortController().signal)
}

test('Context overrides use real targets, revisions and prepend semantics', async t => {
  const f = await fixture(t)
  f.turn('Original message')
  const target = f.store.contextSource(f.project.id, f.agent.id).items.find(item => item.kind === 'message' && item.content === 'Original message')
  const revision = f.store.getAgent(f.project.id, f.agent.id).context_revision
  const app = createHarnessServer({ store: f.store, config: { current: { config: f.config, digest: 'fixture' } },
    pair: fixturePair(), models: { resolve() {} }, observability: { record() {} }, defaultProjectId: f.project.id,
    runtime: () => ({}), ready: () => ({ mode: 'full', blockers: [] }) })
  t.after(() => app.close())
  const payload = { agent_id: f.agent.id, target_kind: 'message', target_id: target.source_id,
    instructions: 'First instruction', expected_context_revision: revision }
  const create = body => app.inject({ method: 'POST', url: '/api/v1/context-overrides', payload: body })
  assert.equal((await create({ ...payload, expected_context_revision: revision + 1 })).statusCode, 409)
  assert.equal((await create({ ...payload, target_id: 'missing-target' })).json().error.code, 'CONTEXT_OVERRIDE_TARGET_INVALID')
  const created = await create(payload)
  assert.equal(created.statusCode, 201, created.body)
  const override = created.json().data
  assert.ok(f.prepare().messages.some(item => item.content === 'First instruction\n\nOriginal message'))
  const currentRevision = f.store.getAgent(f.project.id, f.agent.id).context_revision
  assert.equal((await create({ ...payload, expected_context_revision: currentRevision })).json().error.code, 'CONTEXT_OVERRIDE_EXISTS')
  const url = `/api/v1/context-overrides/${override.id}`
  const update = await app.inject({ method: 'PUT', url, payload: { instructions: 'Updated instruction', expected_revision: override.revision } })
  assert.equal(update.statusCode, 200, update.body)
  assert.equal(update.json().data.id, override.id)
  assert.ok(f.prepare().messages.some(item => item.content === 'Updated instruction\n\nOriginal message'))
  assert.equal((await app.inject({ method: 'PUT', url, payload: { instructions: 'stale', expected_revision: override.revision } })).statusCode, 409)
  assert.equal((await app.inject({ method: 'DELETE', url: `${url}?expected_revision=${update.json().data.revision}` })).statusCode, 200)
  assert.ok(f.prepare().messages.some(item => item.content === 'Original message'))
})

function historyForCompact(f) {
  f.turn('OLD_FACT ' + '古'.repeat(6000))
  f.turn('TAIL_TO_KEEP ' + '新'.repeat(6000))
}

test('compact Subagent fixes its authority ceiling after an in-flight permission reduction', async t => {
  const f = await fixture(t)
  historyForCompact(f)
  f.config.roles.subagent.capabilities = []
  const original = { clientId: 'client-a', authEpoch: 1, policyRevision: 1,
    permissions: ['run.start', 'project.read', 'file.write'], projectIds: [f.project.id] }
  const narrowed = original.permissions.filter(permission => permission !== 'file.write')
  let permissions = original.permissions
  f.store.enqueueMessage(f.project.id, f.agent.id, 'parent goal', undefined,
    { clientId: original.clientId, key: 'parent', operation: 'message', digest: 'parent', authorization: original })
  const runtime = f.runtime(async function* () {
    await Promise.resolve()
    permissions = narrowed
    yield { type: 'text', text: 'durable summary' }
    yield { type: 'end', reason: 'stop' }
  }, undefined, (authority, permission) => {
    const effective = { ...authority, permissions: authority.permissions.filter(value => permissions.includes(value)) }
    assert.ok(effective.permissions.includes(permission))
    return effective
  })
  t.mock.method(runtime, 'wake', () => {})
  const child = await runtime.createSubagent(f.project.id, { parentAgentId: f.agent.id, name: 'child',
    forkContext: 'compact', authorization: original }, new AbortController().signal)
  permissions = original.permissions
  assert.deepEqual(f.store.runAuthority(f.project.id, child.run.id), { ...original, permissions: narrowed })
})

test('threshold formula and Provider/Model override precedence', () => {
  const config = structuredClone(baseline)
  assert.equal(compactionThreshold(config, 'openai/gpt-5', 400000), 380000)
  assert.equal(compactionThreshold(config, 'openai/gpt-5', 1000000), 975000)
  config.providers.openai.compactionThresholdTokens = 300000
  assert.equal(compactionThreshold(config, 'openai/gpt-5', 400000), 300000)
  config.providers.openai.models['gpt-5'].compactionThresholdTokens = 320000
  assert.equal(compactionThreshold(config, 'openai/gpt-5', 400000), 320000)
})

test('configuration requires safe positive integer model context windows', () => {
  const runtime = new ConfigRuntime('.')
  const modelPath = '/providers/openai/models/context-boundary'
  for (const value of [undefined, '', ' ', 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const config = structuredClone(baseline)
    config.providers.openai.models['context-boundary'] = { contextWindowTokens: value }
    const result = runtime.validate(JSON.stringify(config))
    assert.equal(result.valid, false, `must reject contextWindowTokens=${String(value)}`)
    assert.ok(result.errors.some(error => typeof error.path === 'string' && error.path.startsWith(modelPath)))
  }
  for (const value of [1, 400000, Number.MAX_SAFE_INTEGER]) {
    const config = structuredClone(baseline)
    config.providers.openai.models['context-boundary'] = { contextWindowTokens: value }
    const result = runtime.validate(JSON.stringify(config))
    assert.equal(result.valid, true, JSON.stringify(result.errors))
  }
})

test('configuration accepts Provider/Model thresholds and rejects impossible values', () => {
  const runtime = new ConfigRuntime('.')
  const config = structuredClone(baseline)
  assert.equal(runtime.validate(JSON.stringify(config)).valid, true)
  config.providers.openai.compactionThresholdTokens = 350000
  config.providers.openai.models['gpt-5'].compactionThresholdTokens = 380000
  assert.equal(runtime.validate(JSON.stringify(config)).valid, true)
  config.providers.openai.models['gpt-5'].compactionThresholdTokens = 400001
  assert.equal(runtime.validate(JSON.stringify(config)).valid, false)
  config.providers.openai.models['gpt-5'].compactionThresholdTokens = 0
  assert.equal(runtime.validate(JSON.stringify(config)).valid, false)
})

test('configuration rejects output reserves that leave no model input capacity', () => {
  const config = structuredClone(baseline)
  config.providers.openai.models['gpt-5'].contextWindowTokens = config.contextBudget.outputReserveTokens + config.contextBudget.safetyMarginTokens
  const result = new ConfigRuntime('.').validate(JSON.stringify(config))
  assert.equal(result.valid, false)
  assert.ok(JSON.stringify(result.errors).includes('leave input space'))
  const auxiliary = structuredClone(baseline)
  auxiliary.providers.openai.models.small = { contextWindowTokens: 4000 }
  auxiliary.roles.compactor.model = 'openai/small'
  auxiliary.roles.compactor.providerRouting.fallback = []
  auxiliary.compaction = { summaryMaxTokens: 1000 }
  const accepted = new ConfigRuntime('.').validate(JSON.stringify(auxiliary))
  assert.equal(accepted.valid, true, JSON.stringify(accepted.errors))
})

test('safe input budget compacts before an expected estimate reaches the configured threshold', async t => {
  const f = await fixture(t)
  historyForCompact(f)
  const before = f.prepare(14000).estimate
  assert.ok(before.expected < compactionThreshold(f.config, 'openai/gpt-5', 14000))
  assert.ok(before.safe > 13800)
  const purposes = []
  const runtime = f.runtime(async function* (request) {
    purposes.push(request.auditContext.purpose)
    yield { type: 'text', text: request.auditContext.purpose === 'compaction' ? 'durable checkpoint' : 'answer' }
    yield { type: 'end', reason: 'stop' }
  }, () => ({ profile: f.profile, contextWindowTokens: 14000 }))
  t.after(() => runtime.close())
  const queued = f.store.enqueueMessage(f.project.id, f.agent.id, 'next')
  runtime.wake(f.project.id, f.agent.id)
  await until(() => f.store.getRun(f.project.id, queued.run.id).state === 'TERMINAL')
  assert.deepEqual(purposes, ['compaction', 'agent'])
  assert.equal(f.store.getRun(f.project.id, queued.run.id).outcome, 'success')
})

test('opening an incomplete database rejects its format without recreating tables or deleting Full history', async t => {
  const f = await fixture(t)
  f.turn('existing conversation')
  const original = f.db.prepare('SELECT * FROM context_items ORDER BY rowid').all()
  f.db.exec('DROP TABLE working_context_items; DROP TABLE working_contexts; DROP TABLE context_compactions;')
  assert.throws(() => openDatabase('.', f.db.name), { code: 'DATABASE_FORMAT_UNSUPPORTED' })
  assert.deepEqual(f.db.prepare('SELECT * FROM context_items ORDER BY rowid').all(), original)
  assert.equal(f.db.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE name = 'working_contexts'").get().count, 0)
})

test('Snip at 60% only changes results older than the last 15; metadata and Full survive restart', async t => {
  const f = await fixture(t)
  f.turn('inspect', Array.from({ length: 17 }, (_, i) => `${i} START` + '中'.repeat(2000) + 'END'))
  const originals = f.store.contextSource(f.project.id, f.agent.id).items.filter(i => i.kind === 'result')
  f.db.prepare('UPDATE context_items SET metadata_json = ? WHERE id = ?').run(encodeJson({ cache_prefix: true, providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } } }), originals[0].id)
  assert.equal(f.prepare(100000).decisions.length, 0)
  const beforeRevision = f.store.getAgent(f.project.id, f.agent.id).context_revision
  const prepared = f.prepare(50000)
  assert.equal(prepared.decisions[0].stage, 'snip')
  const work = f.store.workingContext(f.project.id, f.agent.id)
  assert.equal(work.items.filter(i => i.snipped).length, 2)
  const first = work.items.find(i => i.id === originals[0].id)
  assert.equal(JSON.parse(first.content).payload.view, 'preview')
  assert.equal(JSON.parse(first.content).payload.capture, 'unknown')
  assert.equal(f.store.readHistoryItem(f.project.id, f.agent.id, first.id).content, originals.find(i => i.id === first.id).content)
  const payload = JSON.parse(first.content).content
  const [head, tail] = payload.split('\n\n[... snipped; original retained in Full Context ...]\n\n')
  assert.equal(estimateTokens(head).expected, 800)
  assert.equal(estimateTokens(tail).expected, 400)
  assert.equal(first.metadata.cache_prefix, true)
  assert.equal(prepared.messages.find(m => m.contextItemId === first.id).metadata.cache_prefix, true)
  assert.equal(f.store.getContextItem(f.project.id, first.id).content, originals[0].content)
  assert.equal(f.store.getAgent(f.project.id, f.agent.id).context_revision, beforeRevision)
  await f.reopen()
  assert.equal(f.store.workingContext(f.project.id, f.agent.id).items.find(i => i.id === first.id).content, first.content)
  const replayed = f.prepare(100000).messages.find(m => m.contextItemId === first.id)
  assert.deepEqual(JSON.parse(replayed.content), { ...JSON.parse(first.content), history_read: { context_item_id: first.id } })
  f.turn('new message')
  assert.equal(f.store.workingContext(f.project.id, f.agent.id).items.find(i => i.id === first.id).snipped, true)
})

test('1500-token results are not snipped and recent results are protected', async t => {
  const f = await fixture(t)
  f.turn('inspect', ['中'.repeat(1500), ...Array.from({ length: 15 }, () => '新'.repeat(3000))])
  f.prepare(50000)
  assert.equal(f.store.workingContext(f.project.id, f.agent.id).items.filter(i => i.snipped).length, 0)
})

test('a Snip hint reads the omitted evidence after restart and from a Working fork', async t => {
  const f = await fixture(t)
  const marker = 'E_CONTEXT_MIDDLE'
  f.turn('inspect', ['a'.repeat(3500) + marker + 'b'.repeat(4200), ...Array.from({ length: 15 }, () => 'ok')])
  const parentPreview = f.prepare(1000).messages.find(m => m.metadata?.snipped)
  const hint = JSON.parse(parentPreview.content).history_read
  assert.equal(hint.context_item_id, parentPreview.contextItemId)
  assert.ok(!parentPreview.content.includes(marker))
  // Existing databases can have a persisted preview from before readback hints.
  const legacy = JSON.parse(parentPreview.content)
  delete legacy.history_read
  f.db.prepare('UPDATE working_context_items SET content = ? WHERE context_item_id = ?').run(JSON.stringify(legacy), hint.context_item_id)
  const child = childAgent(f, f.agent, 'full')
  await f.reopen()
  const childPreview = f.context.prepare(f.project.id, child.id, f.config, 100000, f.profile).messages.find(m => m.metadata?.snipped)
  assert.deepEqual(JSON.parse(childPreview.content).history_read, hint)
  const registry = new CapabilityRegistry(adapterTarget('node'))
  const adapter = new KernelAdapter(f.store, registry, {}, () => {}, async () => ({}), async () => ({}))
  registry.register(kernelCapabilities(adapter).find(entry => entry.definition.id === 'history_read'))
  const read = args => registry.execute({ capabilityId: 'history_read', projectId: f.project.id, agentId: child.id,
    arguments: args, signal: new AbortController().signal })
  const first = (await read(hint)).content
  assert.ok(!first.content.includes(marker))
  const next = (await read({ ...hint, offset: first.next_offset, digest: first.digest })).content
  assert.ok(next.content.includes(marker))
})

test('compact uses Working source, inserts at cutoff, retains tail and rebuilds persistent Working', async t => {
  const f = await fixture(t)
  f.turn('inspect', Array.from({ length: 17 }, (_, i) => '前'.repeat(900) + `MIDDLE_FACT_${i}` + '后'.repeat(900)))
  f.turn('TAIL_TO_KEEP ' + '新'.repeat(6000))
  f.prepare(50000)
  assert.ok(f.store.workingContext(f.project.id, f.agent.id).items.some(i => i.snipped))
  let request
  const summary = await compact(f, 'Preserve tool outcomes', async function* (value) {
    request = value
    yield { type: 'text', text: 'summary with key facts' }
    yield { type: 'usage', inputTokens: 1234, outputTokens: 56, cacheReadTokens: 1000, cacheWriteTokens: 100, uncachedInputTokens: 134 }
    yield { type: 'end', reason: 'stop' }
  })
  const serialized = JSON.stringify(request.messages)
  assert.ok(!serialized.includes('MIDDLE_FACT_0'))
  assert.ok(serialized.includes('MIDDLE_FACT_2'))
  assert.ok(serialized.includes('snipped; original retained in Full Context'))
  assert.deepEqual(f.store.listAttempts(f.project.id, 'agent_id', f.agent.id, { limit: 10 }).items[0].usage, { input_tokens: 1234, output_tokens: 56, cache_read_tokens: 1000, cache_write_tokens: 100, uncached_input_tokens: 134 })
  assert.ok(serialized.includes('Preserve tool outcomes'))
  assert.ok(!serialized.includes('TAIL_TO_KEEP'))
  assert.ok(serialized.includes('file-0'))
  const full = f.store.contextSource(f.project.id, f.agent.id).items
  const tail = full.find(i => i.content.startsWith('TAIL_TO_KEEP'))
  assert.equal(summary.role, 'assistant')
  assert.ok(summary.ordinal < tail.ordinal)
  assert.equal(tail.locked, false)
  const coverage = f.store.compactionSources(f.project.id, summary.id)
  assert.ok(coverage.items.length > 0)
  assert.ok(coverage.items.some(i => i.content.includes('MIDDLE_FACT_0')))
  assert.ok(coverage.items.every(i => i.locked))
  const work = f.store.workingContext(f.project.id, f.agent.id)
  assert.equal(work.items.filter(i => i.snipped).length, 0)
  assert.ok(work.items.some(i => i.id === summary.id))
  assert.ok(work.messages[0].content.includes('Lens Agent'))
  assert.ok(work.messages.some(m => m.content.startsWith('TAIL_TO_KEEP')))
  const projected = work.messages.find(m => m.contextItemId === summary.id)
  assert.equal(projected.role, 'assistant')
  assert.equal(projected.metadata.purpose, 'compaction')
  assert.ok(work.messages.indexOf(projected) < work.messages.findIndex(m => m.content.startsWith('TAIL_TO_KEEP')))
  assert.ok(!work.messages.filter(m => m.role === 'system').some(m => m.content.includes('summary with key facts')))
  await f.reopen()
  assert.deepEqual(f.prepare().messages, work.messages)
})

test('range keeps whole multi-tool exchanges at the 5000-token boundary', async t => {
  const f = await fixture(t)
  f.turn('older ' + '旧'.repeat(6000))
  f.turn('newer', ['新'.repeat(3000), '新'.repeat(3000)])
  const prepared = f.prepare()
  const range = compactionRange(prepared)
  const retained = prepared.fullMessages.filter(m => !range.ids.includes(m.contextItemId))
  assert.ok(retained.some(m => m.role === 'tool'))
  for (const m of retained.filter(m => m.role === 'tool')) assert.ok(retained.some(call => call.toolCalls?.some(c => c.id === m.toolCallId)))
  assert.ok(!range.messages.some(m => m.role === 'tool'))
})

test('successive compactions retain recursive provenance and Fork preserves the active tail', async t => {
  const f = await fixture(t)
  historyForCompact(f)
  const first = await compact(f)
  f.turn('SECOND_TAIL ' + '二'.repeat(6000))
  const second = await compact(f)
  assert.ok(f.store.compactionSources(f.project.id, second.id).covered_item_ids.includes(first.id))
  assert.ok(f.store.compactionSources(f.project.id, first.id).items.length > 0)
  const target = f.createAgent()
  const source = f.store.contextSource(f.project.id, f.agent.id)
  f.store.forkContext(f.project.id, f.agent.id, target.id, Math.max(...source.items.map(i => i.ordinal)))
  const child = f.context.prepare(f.project.id, target.id, f.config, 100000, f.profile)
  assert.deepEqual(child.messages.map(m => [m.role, m.content]), f.prepare().messages.map(m => [m.role, m.content]))
  const childSummary = f.store.contextSource(f.project.id, target.id).items.find(i => i.kind === 'compaction' && !i.locked)
  const childCoverage = f.store.compactionSources(f.project.id, childSummary.id)
  assert.ok(childCoverage.items.every(i => i.agent_id === target.id))
})

for (const [name, summary, reason] of [['whitespace', '   ', 'stop'], ['length', 'partial', 'length'], ['missing end', 'partial', undefined]]) {
  test(`${name} candidate cannot mutate Full or replace Working`, async t => {
    const f = await fixture(t)
    historyForCompact(f)
    const before = f.prepare()
    await assert.rejects(compact(f, undefined, async function* () {
      yield { type: 'text', text: summary }
      yield { type: 'usage', inputTokens: 321, outputTokens: 12 }
      if (reason) yield { type: 'end', reason }
    }), { code: 'COMPACTION_FAILED' })
    assert.deepEqual(f.store.listAttempts(f.project.id, 'agent_id', f.agent.id, { limit: 10 }).items[0].usage, { input_tokens: 321, output_tokens: 12 })
    assert.equal(f.store.getAgent(f.project.id, f.agent.id).context_revision, before.sourceRevision)
    assert.ok(!f.store.contextSource(f.project.id, f.agent.id).items.some(i => i.kind === 'compaction'))
    assert.deepEqual(f.prepare().messages, before.messages)
  })
}

test('editing Full while the compactor streams rejects the stale candidate', async t => {
  const f = await fixture(t)
  historyForCompact(f)
  await assert.rejects(compact(f, undefined, async function* () {
    const item = f.store.contextSource(f.project.id, f.agent.id).items[0]
    f.store.updateContextItem(f.project.id, item.id, item.revision, 'edited fact')
    yield { type: 'text', text: 'stale summary' }
    yield { type: 'end', reason: 'stop' }
  }), { code: 'REVISION_CONFLICT' })
  assert.ok(!f.store.contextSource(f.project.id, f.agent.id).items.some(i => i.kind === 'compaction'))
  assert.equal(f.store.workingContext(f.project.id, f.agent.id).items[0].content, 'edited fact')
})

test('enabled slash command forwards focus to the Compactor rather than accepting a supplied summary', async t => {
  const f = await fixture(t)
  historyForCompact(f)
  let requestedFocus
  f.config.slashCommands = { llmVisible: ['compact'] }
  const registry = new CapabilityRegistry(adapterTarget('node'))
  const adapter = new KernelAdapter(f.store, registry, { current: { config: f.config } }, () => {}, async () => ({}), async (projectId, agentId, focus, signal) => {
    requestedFocus = focus
    return f.runtime(async function* () { yield { type: 'text', text: 'model generated' }; yield { type: 'end', reason: 'stop' } }).compactFromTool(projectId, agentId, focus, signal)
  })
  for (const capability of kernelCapabilities(adapter)) registry.register(capability)
  const result = await registry.execute({ projectId: f.project.id, agentId: f.agent.id, capabilityId: 'slash_command', arguments: { command: 'compact', focus: 'keep errors' }, signal: new AbortController().signal })
  assert.equal(requestedFocus, 'keep errors')
  assert.equal(result.content.content, 'model generated')
})

test('automatic compaction admits newly arrived pending input before the main LLM call', async t => {
  const f = await fixture(t)
  historyForCompact(f)
  f.config.providers.openai.models['gpt-5'].compactionThresholdTokens = 11000
  let compactions = 0
  let calls = 0
  const runtime = f.runtime(async function* (request) {
    const isCompactor = request.messages.some(m => m.content.startsWith('Summarize the durable facts'))
    if (isCompactor) {
      compactions += 1
      const queued = f.store.enqueueMessage(f.project.id, f.agent.id, 'during compaction')
      f.store.updatePending(f.project.id, queued.pending.id, 0, 'edited during compaction')
    } else {
      calls += 1
      assert.equal(request.messages.at(-1).content, 'edited during compaction')
    }
    yield { type: 'text', text: isCompactor ? 'checkpoint' : 'TEST_ANSWER' }
    yield { type: 'end', reason: 'stop' }
  })
  f.store.enqueueMessage(f.project.id, f.agent.id, 'continue')
  runtime.wake(f.project.id, f.agent.id)
  for (let i = 0; i < 100 && f.store.getAgent(f.project.id, f.agent.id).state !== 'IDLE'; i += 1) await delay(10)
  await runtime.close()
  assert.equal(compactions, 1)
  assert.equal(calls, 1)
  assert.ok(f.store.workingContext(f.project.id, f.agent.id).items.some(i => i.content === 'TEST_ANSWER'))
})

test('a cancelled candidate cannot activate a checkpoint', async t => {
  const f = await fixture(t)
  historyForCompact(f)
  const controller = new AbortController()
  const runtime = f.runtime(async function* () {
    yield { type: 'text', text: 'candidate' }
    yield { type: 'usage', inputTokens: 456, outputTokens: 7 }
    controller.abort(new Error('cancelled during summary'))
    yield { type: 'end', reason: 'stop' }
  })
  const revision = f.store.getAgent(f.project.id, f.agent.id).context_revision
  await assert.rejects(runtime.compact(f.project.id, f.agent.id, revision, undefined, controller.signal), /cancelled during summary/)
  const attempt = f.store.listAttempts(f.project.id, 'agent_id', f.agent.id, { limit: 10 }).items[0]
  assert.equal(attempt.outcome, 'cancelled')
  assert.equal(attempt.error_code, 'COMPACTION_FAILED')
  assert.equal(attempt.observation.cache_usage_reported, false)
  assert.deepEqual(attempt.usage, { input_tokens: 456, output_tokens: 7 })
  assert.equal(f.store.getAgent(f.project.id, f.agent.id).context_revision, revision)
  assert.ok(!f.store.contextSource(f.project.id, f.agent.id).items.some(i => i.kind === 'compaction'))
})

test('one assistant block with two parallel calls and results is retained atomically', () => {
  const fullMessages = [
    { contextItemId: 'old', role: 'user', content: '旧'.repeat(6000) },
    { contextItemId: 'calls', role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'tool', arguments: {} }, { id: 'b', name: 'tool', arguments: {} }] },
    { contextItemId: 'a', role: 'tool', toolCallId: 'a', toolName: 'tool', content: '甲'.repeat(3000) },
    { contextItemId: 'b', role: 'tool', toolCallId: 'b', toolName: 'tool', content: '乙'.repeat(3000) }
  ]
  const source = { items: fullMessages.map((m, i) => ({ id: m.contextItemId, kind: m.role === 'tool' ? 'result' : m.toolCalls ? 'tool_calls' : 'message', role: m.role, ordinal: i * 100 })) }
  assert.deepEqual(compactionRange({ source, fullMessages, messages: fullMessages }).ids, ['old'])
})

test('Snip starts at 60 percent, not before it', async t => {
  const f = await fixture(t)
  f.turn('inspect', ['中'.repeat(2000), ...Array.from({ length: 15 }, () => 'small')])
  const source = f.store.contextSource(f.project.id, f.agent.id)
  const original = f.context.prepareSource(source, f.config, 100000, f.profile)
  const thresholdWindow = original.estimate.expected / 0.6
  assert.equal(f.context.prepareSource(source, f.config, Math.ceil(thresholdWindow) + 1, f.profile).decisions.length, 0)
  assert.equal(f.context.prepareSource(source, f.config, Math.floor(thresholdWindow), f.profile).decisions[0].stage, 'snip')
})

test('capture reads one complete snapshot when no reminder or skill instruction is due', async t => {
  const f = await fixture(t)
  f.turn('inspect', Array.from({ length: 25 }, () => 'history '.repeat(240)))
  const before = f.prepare()
  const snapshot = t.mock.method(f.store, 'contextSource')
  const after = f.prepare()
  assert.equal(snapshot.mock.callCount(), 1)
  assert.deepEqual(after.messages, before.messages)
  assert.equal(after.digest, before.digest)
})

test('compact Subagent inherits the checkpoint and 5000-token tail with parent provenance', async t => {
  const f = await fixture(t)
  historyForCompact(f)
  f.config.roles.subagent.capabilities = []
  const parentRevision = f.store.getAgent(f.project.id, f.agent.id).context_revision
  let summaries = 0
  const runtime = f.runtime(async function* (request) {
    summaries++
    assert.ok(JSON.stringify(request.messages).includes('focus for child'))
    assert.ok(!JSON.stringify(request.messages).includes('TAIL_TO_KEEP'))
    yield { type: 'text', text: 'child checkpoint' }
    yield { type: 'end', reason: 'stop' }
  })
  let wakeups = 0
  runtime.wake = () => { wakeups++ }
  const input = { parentAgentId: f.agent.id, name: 'child', forkContext: 'compact', compactFocus: 'focus for child',
    ingress: { clientId: 'test', key: 'compact-replay', operation: 'subagent.create', digest: 'test-request' } }
  const signal = new AbortController().signal
  const created = await runtime.createSubagent(f.project.id, input, signal)
  assert.deepEqual(await runtime.createSubagent(f.project.id, input, signal), created)
  assert.equal(summaries, 1)
  assert.equal(wakeups, 1)
  const childId = created.agent.id
  const work = f.store.workingContext(f.project.id, childId)
  assert.ok(work.items.some(i => i.content === 'child checkpoint'))
  assert.ok(work.items.some(i => i.content.startsWith('TAIL_TO_KEEP')))
  const checkpoint = work.items.find(i => i.kind === 'compaction')
  assert.equal(checkpoint.role, 'assistant')
  assert.equal(f.db.prepare('SELECT role FROM messages WHERE id = ?').get(checkpoint.source_id).role, 'assistant')
  assert.ok(f.store.compactionSources(f.project.id, checkpoint.id).items.some(i => i.content.startsWith('OLD_FACT')))
  assert.equal(f.store.getAgent(f.project.id, f.agent.id).context_revision, parentRevision)
  f.db.prepare("UPDATE context_items SET role = 'system' WHERE id = ?").run(checkpoint.id)
  f.db.prepare("UPDATE messages SET role = 'system' WHERE id = ?").run(checkpoint.source_id)
  await f.reopen()
  assert.equal(f.db.prepare('SELECT role FROM messages WHERE id = ?').get(checkpoint.source_id).role, 'assistant')
  assert.equal(f.store.getContextItem(f.project.id, checkpoint.id).role, 'assistant')
})

test('Context HTTP exposes Fork boundaries and preserves source history for root and child forks', async t => {
  const f = await fixture(t)
  f.turn('first turn')
  const first = f.store.listContext(f.project.id, f.agent.id, { limit: 100 }).items.find(item => item.kind === 'message')
  f.turn('later turn')
  const app = createHarnessServer({ store: f.store, config: { current: { config: f.config, digest: 'fixture' } },
    pair: fixturePair(), models: { resolve() {} }, observability: { record() {} },
    defaultProjectId: f.project.id, runtime: () => ({}), ready: () => ({ mode: 'full', blockers: [] }) })
  t.after(() => app.close())
  const page = await app.inject({ url: `/api/v1/agents/${f.agent.id}/context?limit=1&direction=forward` })
  assert.equal(page.statusCode, 200, page.body)
  assert.equal(page.json().data.items[0].context_item_id, first.id)
  assert.equal(page.json().data.items[0].turn_group_state, 'COMPLETE')
  assert.equal(page.json().data.items[0].turn_group_locked, false)
  assert.ok(page.json().data.next_cursor)
  const next = await app.inject({ url: `/api/v1/agents/${f.agent.id}/context?limit=1&direction=forward&cursor=${encodeURIComponent(page.json().data.next_cursor)}` })
  assert.equal(next.statusCode, 200, next.body)
  assert.ok(next.json().data.items[0].context_item_id)
  assert.equal(next.json().data.items[0].turn_group_id, first.turn_group_id)
  assert.equal(next.json().data.items[0].turn_group_state, 'COMPLETE')
  const detail = await app.inject({ url: `/api/v1/context/${first.id}` })
  assert.equal(detail.json().data.turn_group_id, first.turn_group_id)
  assert.equal(detail.json().data.turn_group_state, 'COMPLETE')
  assert.equal(detail.json().data.turn_group_locked, false)
  const before = f.store.contextSource(f.project.id, f.agent.id).items
  const workspaces = f.store.listWorkspaces(f.project.id)
  const revision = f.store.getAgent(f.project.id, f.agent.id).context_revision
  const post = (agentId, group, expected, name) => app.inject({ method: 'POST', url: `/api/v1/agents/${agentId}/context/fork`,
    payload: { through_turn_group_id: group, expected_context_revision: expected, name } })
  const stale = await post(f.agent.id, first.turn_group_id, revision - 1, 'stale')
  assert.equal(stale.statusCode, 409, stale.body)
  assert.equal(stale.json().error.code, 'FORK_SOURCE_CHANGED')
  const fork = await post(f.agent.id, first.turn_group_id, revision, 'root fork')
  assert.equal(fork.statusCode, 201, fork.body)
  assert.notEqual(fork.json().data.aggregate_session_id, f.agent.session_id)
  assert.deepEqual(f.store.contextSource(f.project.id, f.agent.id).items, before)
  assert.deepEqual(f.store.listWorkspaces(f.project.id), workspaces)
  const copied = f.store.contextSource(f.project.id, fork.json().data.agent_id).items
  assert.ok(copied.some(item => item.content === 'first turn'))
  assert.ok(!copied.some(item => item.content === 'later turn'))

  const child = childAgent(f)
  const run = f.store.claimRun(f.project.id, child.id)
  for (const pending of run.pending) f.store.consumePending(f.project.id, pending.id)
  f.store.appendAssistantMessage(f.project.id, child.id, run.step.id, 'child answer')
  f.store.finishStep(f.project.id, run.step.id, 'success')
  const childItem = f.store.listContext(f.project.id, child.id, { limit: 100 }).items.find(item => item.kind === 'message')
  const childFork = await post(child.id, childItem.turn_group_id, f.store.getAgent(f.project.id, child.id).context_revision, 'child fork')
  assert.equal(childFork.statusCode, 201, childFork.body)
  assert.equal(childFork.json().data.aggregate_session_id, child.session_id)
  assert.equal(childFork.json().data.parent_agent_id, child.parent_agent_id)
})

test('Session snapshot identifies each run by a bounded preview of its own input', async t => {
  const f = await fixture(t)
  f.turn('first request')
  f.turn('second request '.repeat(20))
  const { runs } = f.store.sessionSnapshot(f.project.id, f.agent.session_id)
  assert.deepEqual(runs.map(run => run.goal_preview).sort(), ['first request', 'second request '.repeat(20).slice(0, 96)])
})

test('Session timeline returns an empty page and paginates messages with runs', async t => {
  const f = await fixture(t)
  const app = createHarnessServer({ store: f.store, config: { current: { config: f.config, digest: 'fixture' } },
    pair: fixturePair(), observability: { record() {} }, defaultProjectId: f.project.id,
    runtime: () => ({}), ready: () => ({ mode: 'full', blockers: [] }) })
  t.after(() => app.close())
  const url = `/api/v1/sessions/${f.agent.session_id}/timeline?limit=2`
  const empty = await app.inject({ url })
  assert.equal(empty.statusCode, 200, empty.body)
  assert.deepEqual(empty.json().data.items, [])
  f.turn('timeline input')
  const first = await app.inject({ url })
  assert.equal(first.statusCode, 200, first.body)
  const { items, next_cursor } = first.json().data
  assert.equal(items.length, 2)
  assert.ok(next_cursor)
  const next = await app.inject({ url: `${url}&cursor=${encodeURIComponent(next_cursor)}` })
  assert.equal(next.statusCode, 200, next.body)
  const entries = [...items, ...next.json().data.items]
  assert.deepEqual(entries.map(item => item.entity_type).sort(), ['message', 'message', 'run'])
  assert.equal(entries.find(item => item.state === 'user').content, 'timeline input')
  assert.equal(next.json().data.next_cursor, null)
})

test('Session timeline labels runtime snapshots and exposes only the names of tool-only replies', async t => {
  const f = await fixture(t)
  const projectId = f.project.id
  const agentId = f.agent.id
  const input = '{"purpose":"runtime_context"}'
  f.store.enqueueMessage(projectId, agentId, input)
  const { step } = f.store.claimRun(projectId, agentId)
  f.store.consumePendingForStep(projectId, step.id)
  f.context.captureForStep(projectId, agentId)
  f.store.appendModelResponse(projectId, agentId, step.id, '', [{ id: 'call', name: 'ask_user', arguments: {} }], {
    route: 'fixture', content: [{ type: 'reasoning', text: 'private reasoning' },
      { type: 'tool-call', toolCallId: 'call', toolName: 'ask_user', input: { question: 'private argument' } }]
  })
  const entries = f.store.sessionTimeline(projectId, f.agent.session_id, { limit: 20 }).items
  assert.equal(entries.filter(item => item.purpose === 'runtime_context').length, 1)
  assert.equal(entries.find(item => item.content === input).purpose, null)
  assert.deepEqual(entries.find(item => item.state === 'assistant').tool_names, ['ask_user'])
  assert.doesNotMatch(JSON.stringify(entries), /private reasoning|private argument|authorization/)
})

test('Session timeline distinguishes queued and withdrawn messages while preserving the original record', async t => {
  const f = await fixture(t)
  const agentId = f.agent.id
  const projectId = f.project.id
  const queue = content => f.store.enqueueMessage(projectId, agentId, content)
  const timeline = () => f.store.sessionTimeline(projectId, f.agent.session_id, { limit: 20 }).items
  const blue = queue('BLUE')
  const red = queue('RED')
  const green = queue('GREEN')
  f.store.updatePending(projectId, blue.pending.id, blue.pending.revision, 'GOLD')
  f.store.reorderPending(projectId, agentId, [green.pending.id, red.pending.id, blue.pending.id])
  const pending = f.store.getPending(projectId, red.pending.id)
  assert.equal(timeline().find(item => item.id === red.message.id).pending_status, 'queued')
  f.store.deletePending(projectId, pending.id, pending.revision)
  const messages = timeline().filter(item => item.entity_type === 'message')
  assert.deepEqual(Object.fromEntries(messages.map(row => [row.content, row.pending_status])), { GOLD: 'queued', RED: 'cancelled', GREEN: 'queued' })
  assert.ok(messages.every(row => row.agent_id === agentId && row.agent_name === f.agent.name))
  assert.equal(f.store.getMessage(projectId, red.message.id).metadata.ingress_origin, 'user')
  assert.ok(!f.store.contextSource(projectId, agentId).items.some(item => item.content === 'RED'))
})

test('Explicit model retry reuses the failed input once and rejects stale or tool-bearing runs', async t => {
  const f = await fixture(t)
  const { store, project, agent } = f
  const failedStep = () => {
    store.enqueueMessage(project.id, agent.id, 'try once')
    const claimed = store.claimRun(project.id, agent.id)
    store.consumePendingForStep(project.id, claimed.step.id)
    return claimed.step
  }
  const first = failedStep()
  const { run } = store.finishStep(project.id, first.id, 'failed', 'MODEL_STREAM_FAILED')
  assert.equal(run.retryable, true)
  assert.throws(() => store.retryAgent(project.id, agent.id, undefined, { id: run.id, revision: run.revision - 1 }), { code: 'RUN_STATE_CONFLICT' })
  const retry = store.retryAgent(project.id, agent.id, undefined, { id: run.id, revision: run.revision })
  assert.equal(store.getRunGoal(project.id, retry.id).content, 'try once')
  const runtime = f.runtime(async function* (request) {
    assert.equal(request.messages.filter(message => message.content === 'try once').length, 1)
    yield { type: 'text', text: 'success' }
    yield { type: 'end', reason: 'stop' }
  })
  runtime.wake(project.id, agent.id)
  await until(() => store.getRun(project.id, retry.id).state === 'TERMINAL')
  assert.equal(store.getRun(project.id, retry.id).outcome, 'success')
  assert.throws(() => store.retryAgent(project.id, agent.id, undefined, { id: run.id, revision: run.revision }), { code: 'RUN_STATE_CONFLICT' })

  const later = failedStep()
  const call = store.createCall(project.id, { workspaceId: store.listWorkspaces(project.id)[0].id, agentId: agent.id,
    stepId: later.id, source: 'llm', capabilityId: 'edit_file', providerCallId: 'edit', callOrdinal: 0,
    arguments: {}, effect: 'workspace_write', state: 'QUEUED' })
  store.startCall(project.id, call.id)
  store.completeCall(project.id, call.id, 'success', 'done')
  assert.equal(store.finishStep(project.id, later.id, 'failed', 'MODEL_STREAM_FAILED').run.retryable, false)
  assert.throws(() => store.retryAgent(project.id, agent.id), { code: 'RUN_NOT_RETRYABLE' })
})

test('Fork preserves an earlier aborted turn but never accepts it as the boundary', async t => {
  const f = await fixture(t)
  const { store, project, agent } = f
  store.enqueueMessage(project.id, agent.id, 'failed input')
  const failed = store.claimRun(project.id, agent.id)
  for (const entry of failed.pending) store.consumePending(project.id, entry.id)
  store.finishStep(project.id, failed.step.id, 'failed', 'MODEL_STREAM_FAILED')
  f.turn('resend')
  const source = store.listContext(project.id, agent.id, { limit: 100 }).items
  const fork = throughTurnGroupId => store.createContextFork(project.id, agent.id, {
    throughTurnGroupId, expectedContextRevision: store.getAgent(project.id, agent.id).context_revision,
    name: 'recovered', model: agent.model, modelReasoningEffort: 'none'
  })
  assert.throws(() => fork(failed.step.turn_group_id), { code: 'CONTEXT_GROUP_INVALID' })
  const recovered = fork(source.find(item => item.role === 'assistant').turn_group_id)
  const copy = store.listContext(project.id, recovered.id, { limit: 100 }).items
  assert.deepEqual(copy.map(item => [item.content, item.turn_group_state]), source.map(item => [item.content, item.turn_group_state]))
  assert.ok(copy.some(item => item.content === 'failed input' && item.turn_group_state === 'ABORTED'))
  assert.ok(copy.some(item => item.content === 'done' && item.turn_group_state === 'COMPLETE'))
})

test('Context HTTP marks open and locked TurnGroups as unavailable for Fork', async t => {
  const f = await fixture(t)
  f.turn('locked turn')
  const locked = f.store.listContext(f.project.id, f.agent.id, { limit: 100 }).items.find(item => item.kind === 'message')
  f.db.prepare('UPDATE context_items SET locked = 1 WHERE turn_group_id = ?').run(locked.turn_group_id)
  f.store.enqueueMessage(f.project.id, f.agent.id, 'open turn')
  const run = f.store.claimRun(f.project.id, f.agent.id)
  const app = createHarnessServer({ store: f.store, config: { current: { config: f.config, digest: 'fixture' } },
    pair: fixturePair(), models: { resolve() {} }, observability: { record() {} },
    defaultProjectId: f.project.id, runtime: () => ({}), ready: () => ({ mode: 'full', blockers: [] }) })
  t.after(() => app.close())
  const page = await app.inject({ url: `/api/v1/agents/${f.agent.id}/context?limit=100` })
  const items = page.json().data.items
  assert.equal(items.find(item => item.context_item_id === locked.id).turn_group_locked, true)
  assert.equal(items.find(item => item.turn_group_id === run.step.turn_group_id).turn_group_state, 'OPEN')
  const revision = f.store.getAgent(f.project.id, f.agent.id).context_revision
  for (const [group, code] of [[locked.turn_group_id, 'CONTEXT_LOCKED'], [run.step.turn_group_id, 'CONTEXT_GROUP_INVALID']]) {
    const response = await app.inject({ method: 'POST', url: `/api/v1/agents/${f.agent.id}/context/fork`,
      payload: { through_turn_group_id: group, expected_context_revision: revision, name: 'unavailable' } })
    assert.equal(response.statusCode, 409, response.body)
    assert.equal(response.json().error.code, code)
  }
})

test('reorder and public Fork remain valid when Compact splits a long TurnGroup', async t => {
  const f = await fixture(t)
  f.turn('older ' + '旧'.repeat(6000), ['新'.repeat(6000)])
  await compact(f)
  f.turn('another group')
  const full = f.store.contextSource(f.project.id, f.agent.id).items
  const movableGroups = [...new Set(full.filter(i => !i.locked).map(i => i.turn_group_id))]
    .filter(id => !full.some(i => i.turn_group_id === id && i.locked))
  const revision = f.store.getAgent(f.project.id, f.agent.id).context_revision
  assert.throws(() => f.store.reorderContext(f.project.id, f.agent.id, [...movableGroups].reverse(), revision), { code: 'CONTEXT_BOUNDARY_INVALID' })
  assert.deepEqual(f.store.contextSource(f.project.id, f.agent.id).items, full)
  f.store.reorderContext(f.project.id, f.agent.id, movableGroups, revision)
  const boundary = full.find(i => i.kind === 'result').turn_group_id
  const fork = f.store.createContextFork(f.project.id, f.agent.id, { throughTurnGroupId: boundary, expectedContextRevision: f.store.getAgent(f.project.id, f.agent.id).context_revision, name: 'fork', model: 'openai/gpt-5', modelReasoningEffort: 'none' })
  assert.ok(fork)
})

test('a legacy end-appended checkpoint is replaced at the actual retained-tail cutoff', async t => {
  const f = await fixture(t)
  historyForCompact(f)
  const first = await compact(f)
  const tail = f.store.contextSource(f.project.id, f.agent.id).items.filter(i => i.ordinal > first.ordinal)
  f.db.transaction(() => {
    f.db.prepare('UPDATE context_items SET ordinal = 1000000 WHERE id = ?').run(first.id)
    for (const item of tail) f.db.prepare('UPDATE context_items SET ordinal = ordinal - 1 WHERE id = ?').run(item.id)
    f.db.prepare('UPDATE context_items SET ordinal = ? WHERE id = ?').run(Math.max(...tail.map(i => i.ordinal)), first.id)
    f.db.prepare('UPDATE agents SET context_revision = context_revision + 1 WHERE id = ?').run(f.agent.id)
  })()
  await f.reopen()
  const second = await compact(f)
  const retained = f.store.contextSource(f.project.id, f.agent.id).items.find(i => i.content.startsWith('TAIL_TO_KEEP'))
  assert.ok(second.ordinal < retained.ordinal)
  assert.ok(f.store.compactionSources(f.project.id, second.id).covered_item_ids.includes(first.id))
})

test('Working digest tracks changes to preserved system prefixes', async t => {
  const f = await fixture(t)
  f.turn('hello')
  f.prepare()
  const previous = f.store.workingContext(f.project.id, f.agent.id).digest
  const profile = structuredClone(f.profile)
  profile.value.systemPrompt.content = 'A different system prefix'
  f.context.prepare(f.project.id, f.agent.id, f.config, 100000, profile)
  const next = f.store.workingContext(f.project.id, f.agent.id)
  assert.notEqual(next.digest, previous)
  assert.equal(next.prefixes[0].content, 'A different system prefix')
})


test('compact cutoff counts Working tokens rather than Full tokens', () => {
  const fullMessages = [
    { contextItemId: 'old', role: 'user', content: '旧'.repeat(6000) },
    { contextItemId: 'middle', role: 'user', content: '中'.repeat(6000) },
    { contextItemId: 'last', role: 'user', content: '尾'.repeat(6000) }
  ]
  const messages = fullMessages.map(m => m.contextItemId === 'last' ? { ...m, content: 'short Working payload' } : m)
  const source = { items: fullMessages.map(m => ({ id: m.contextItemId, kind: 'message', role: m.role })) }
  assert.deepEqual(compactionRange({ source, fullMessages, messages }).ids, ['old'])
})


test('slash commands are hidden and blocked unless enabled, with no compact tool alias', async t => {
  const f = await fixture(t)
  let invoked = false
  const registry = new CapabilityRegistry(adapterTarget('node'))
  const adapter = new KernelAdapter(f.store, registry, { current: { config: f.config } }, () => {}, async () => ({}), async () => {
    invoked = true
    return { id: 'compaction', agent_id: f.agent.id, kind: 'compaction', content: 'summary' }
  })
  for (const capability of kernelCapabilities(adapter)) registry.register(capability)
  const ids = kernelCapabilities(adapter).map(c => c.definition.id)
  assert.ok(!ids.includes('compact') && !ids.includes('slash_command_list') && !ids.includes('slash_command_run'))
  assert.equal(kernelCapabilities(adapter).find(c => c.definition.id === 'slash_command').definition.kind, 'slash_command')
  const invocation = { projectId: f.project.id, agentId: f.agent.id, capabilityId: 'slash_command', arguments: {}, signal: new AbortController().signal }
  assert.deepEqual((await registry.execute(invocation)).content.commands, [])
  await assert.rejects(registry.execute({ ...invocation, arguments: { command: '/compact' } }), { code: 'SLASH_COMMAND_NOT_AVAILABLE' })
  await assert.rejects(registry.execute({ ...invocation, capabilityId: 'compact' }), { code: 'CAPABILITY_NOT_FOUND' })
  assert.equal(invoked, false)
  f.config.slashCommands = { llmVisible: ['compact'] }
  assert.equal((await registry.execute(invocation)).content.commands[0].name, '/compact')
  await registry.execute({ ...invocation, arguments: { command: '/compact' } })
  assert.equal(invoked, true)
})


test('Store refuses partial compact and identity edits without changing Full or Working', async t => {
  const f = await fixture(t)
  f.turn('old', ['result'])
  f.turn('tail ' + '新'.repeat(6000))
  const source = f.store.contextSource(f.project.id, f.agent.id)
  const batch = source.items.find(i => i.kind === 'tool_calls')
  const cut = source.items.findIndex(i => i.id === batch.id) + 1
  const before = f.store.workingContext(f.project.id, f.agent.id)
  assert.throws(() => f.store.compactContext(f.project.id, f.agent.id, 'invalid', source.items.slice(0, cut).map(i => i.id), source.agent.context_revision), { code: 'CONTEXT_BOUNDARY_INVALID' })
  const changed = JSON.parse(batch.content)
  changed[0].id = 'different-call'
  assert.throws(() => f.store.updateContextItem(f.project.id, batch.id, batch.revision, JSON.stringify(changed)), { code: 'CONTEXT_BOUNDARY_INVALID' })
  assert.deepEqual(f.store.contextSource(f.project.id, f.agent.id), source)
  assert.deepEqual(f.store.workingContext(f.project.id, f.agent.id), before)
  changed[0].id = JSON.parse(batch.content)[0].id
  changed[0].arguments.path = 'edited-path'
  f.store.updateContextItem(f.project.id, batch.id, batch.revision, JSON.stringify(changed))
  assert.ok(JSON.stringify(f.prepare().messages).includes('edited-path'))
})

test('visibility and reorder reject split protocol groups and roll back mutations', async t => {
  const f = await fixture(t)
  f.turn('first', ['result'])
  f.turn('second')
  const source = f.store.contextSource(f.project.id, f.agent.id)
  const result = source.items.find(i => i.kind === 'result')
  const second = source.items.find(i => i.content === 'second')
  // Reproduce imported history whose call and response straddle TurnGroups.
  f.db.prepare('UPDATE context_items SET turn_group_id = ?, turn_group_ordinal = 100 WHERE id = ?').run(second.turn_group_id, result.id)
  const before = f.store.contextSource(f.project.id, f.agent.id)
  const revision = before.agent.context_revision
  assert.throws(() => f.store.setContextVisibility(f.project.id, f.agent.id, [second.turn_group_id], false, revision), { code: 'CONTEXT_BOUNDARY_INVALID' })
  assert.deepEqual(f.store.contextSource(f.project.id, f.agent.id), before)
  const groups = [...new Set(before.items.map(i => i.turn_group_id))]
  assert.throws(() => f.store.reorderContext(f.project.id, f.agent.id, groups.reverse(), revision), { code: 'CONTEXT_BOUNDARY_INVALID' })
  assert.deepEqual(f.store.contextSource(f.project.id, f.agent.id), before)
})

test('Fork and reopened Working reject duplicate results instead of repairing execution facts', async t => {
  const f = await fixture(t)
  f.turn('first', ['one', 'two'])
  const items = f.store.contextSource(f.project.id, f.agent.id).items
  const results = items.filter(i => i.kind === 'result')
  f.db.prepare('UPDATE context_items SET tool_call_id = ? WHERE id = ?').run(results[0].tool_call_id, results[1].id)
  const target = f.createAgent()
  assert.throws(() => f.store.forkContext(f.project.id, f.agent.id, target.id, Math.max(...items.map(i => i.ordinal))), { code: 'CONTEXT_BOUNDARY_INVALID' })
  assert.equal(f.store.contextSource(f.project.id, target.id).items.length, 0)
  await f.reopen()
  assert.throws(() => f.prepare(), { code: 'CONTEXT_BOUNDARY_INVALID' })
})

test('persisted Result does not close a group when its source Call is still running', async t => {
  const f = await fixture(t)
  f.turn('first', ['data'])
  f.turn('tail ' + '新'.repeat(6000))
  const source = f.store.contextSource(f.project.id, f.agent.id)
  const result = source.items.find(i => i.kind === 'result')
  f.db.prepare("UPDATE calls SET state = 'RUNNING' WHERE id = (SELECT call_id FROM results WHERE id = ?)").run(result.source_id)
  const prepared = f.prepare()
  assert.ok(prepared.source.unsettledItemIds.includes(result.id))
  assert.deepEqual(compactionRange(prepared).ids, [source.items[0].id])
  const revision = f.store.getAgent(f.project.id, f.agent.id).context_revision
  assert.throws(() => f.store.compactContext(f.project.id, f.agent.id, 'wrong', source.items.slice(0, source.items.indexOf(result) + 1).map(i => i.id), revision), { code: 'CONTEXT_BOUNDARY_INVALID' })
})

test('Compact preserves a live PTC batch while earlier complete history can be summarized', async t => {
  const f = await fixture(t)
  historyForCompact(f)
  f.store.enqueueMessage(f.project.id, f.agent.id, 'continue')
  const run = f.store.claimRun(f.project.id, f.agent.id)
  for (const pending of run.pending) f.store.consumePending(f.project.id, pending.id)
  f.store.appendToolCalls(f.project.id, f.agent.id, run.step.id, [{ id: 'ptc-live', name: 'programmatic_tool_run', arguments: { program: 'return await tools.ask_user({question:"next?"});' } }])
  const prepared = f.prepare()
  const range = compactionRange(prepared)
  const live = prepared.source.items.find(i => i.kind === 'tool_calls')
  assert.ok(!range.ids.includes(live.id))
  f.store.compactContext(f.project.id, f.agent.id, 'earlier work', range.ids, prepared.sourceRevision)
  assert.ok(f.prepare().messages.some(m => m.toolCalls?.some(c => c.id === 'ptc-live')))
  assert.equal(f.store.getContextItem(f.project.id, live.id).locked, false)
})


test('legacy summaries migrate once, preserving provenance and rebuilding Working roles', async t => {
  const f = await fixture(t)
  historyForCompact(f)
  const first = await compact(f)
  f.turn('SECOND_TAIL ' + '二'.repeat(6000))
  const second = await compact(f)
  const before = [first, second].map(i => f.store.getContextItem(f.project.id, i.id))
  const coverage = f.store.compactionSources(f.project.id, second.id)
  f.db.prepare("UPDATE context_items SET role = 'system' WHERE kind = 'compaction'").run()
  const legacy = f.store.contextSource(f.project.id, f.agent.id)
  const projected = f.context.prepareSource({ ...legacy, workingItems: legacy.items }, f.config, 100000, f.profile)
  assert.equal(projected.messages.find(m => m.contextItemId === second.id).role, 'assistant')
  const revision = f.store.getAgent(f.project.id, f.agent.id).context_revision
  await f.reopen()
  for (const old of before) {
    const item = f.store.getContextItem(f.project.id, old.id)
    assert.equal(item.role, 'assistant')
    for (const key of ['content', 'ordinal', 'locked', 'source_id']) assert.equal(item[key], old[key])
  }
  assert.deepEqual(f.store.compactionSources(f.project.id, second.id).covered_item_ids, coverage.covered_item_ids)
  assert.ok(f.store.getAgent(f.project.id, f.agent.id).context_revision > revision)
  assert.equal(f.store.workingContext(f.project.id, f.agent.id).items.find(i => i.id === second.id).role, 'assistant')
  const prepared = f.prepare()
  await f.reopen()
  assert.equal(f.store.getAgent(f.project.id, f.agent.id).context_revision, prepared.sourceRevision)
  assert.deepEqual(f.prepare().messages, prepared.messages)
})

test('Provider wire requests keep summary as assistant history before the retained tail', async t => {
  const f = await fixture(t)
  historyForCompact(f)
  await compact(f, undefined, async function* () {
    yield { type: 'text', text: 'UNIQUE_HISTORY_CHECKPOINT' }
    yield { type: 'end', reason: 'stop' }
  })
  t.mock.method(console, 'error', () => {})
  let body
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    body = JSON.parse(chunks.join(''))
    response.writeHead(400, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: { message: 'fixture stops after capturing request', type: 'invalid_request_error' } }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  for (const adapter of ['@ai-sdk/openai', '@ai-sdk/anthropic', '@ai-sdk/openai-compatible']) {
    body = undefined
    const config = structuredClone(f.config)
    config.providers.openai.adapter = adapter
    config.providers.openai.options = { apiKey: 'fixture', baseURL: `http://127.0.0.1:${server.address().port}/v1` }
    const gateway = new AiModelGateway({ current: { config } }, adapterTarget('node'))
    await assert.rejects(async () => {
      for await (const event of gateway.stream({ model: 'openai/gpt-5', messages: f.prepare().messages, tools: [], reasoningEffort: null, maxOutputTokens: 100, signal: new AbortController().signal })) void event
    })
    assert.ok(body, adapter)
    const messages = body.input ?? body.messages
    const summaryIndex = messages.findIndex(m => JSON.stringify(m).includes('UNIQUE_HISTORY_CHECKPOINT'))
    const tailIndex = messages.findIndex(m => JSON.stringify(m).includes('TAIL_TO_KEEP'))
    assert.ok(summaryIndex >= 0 && tailIndex > summaryIndex, adapter)
    assert.equal(messages[summaryIndex].role, 'assistant', adapter)
    const instructions = JSON.stringify([body.instructions, body.system, messages.filter(m => ['system', 'developer'].includes(m.role))])
    assert.ok(!instructions.includes('UNIQUE_HISTORY_CHECKPOINT'), adapter)
  }
})


function providerFailure(message, statusCode = 503, responseHeaders) {
  return new APICallError({ message, statusCode, responseHeaders, url: 'https://provider.invalid', requestBodyValues: {} })
}

test('permanent provider errors skip repeated primary requests while local failures stop all routes', async t => {
  for (const local of [false, true]) {
    const f = await fixture(t)
    f.config.roles.agent.providerRouting = { retryMaxAttempts: 3, fallback: ['openai/fallback'] }
    f.config.providers.openai.models.fallback = { ...f.config.providers.openai.models['gpt-5'] }
    const requests = []
    const runtime = f.runtime(async function* (request) {
      requests.push(request.model)
      if (request.model === 'openai/gpt-5') throw local ? new Error('audit unavailable') : providerFailure('bad request', 400)
      yield { type: 'text', text: 'fallback answer' }
      yield { type: 'end', reason: 'stop' }
    })
    t.after(() => runtime.close())
    const queued = f.store.enqueueMessage(f.project.id, f.agent.id, 'question')
    runtime.wake(f.project.id, f.agent.id)
    await until(() => f.store.getRun(f.project.id, queued.run.id).state === 'TERMINAL')
    assert.deepEqual(requests, local ? ['openai/gpt-5'] : ['openai/gpt-5', 'openai/fallback'])
  }
})

test('rate limiting is abortable and a partial model response is never retried', async t => {
  for (const partial of [false, true]) {
    const f = await fixture(t)
    f.config.roles.agent.providerRouting.retryMaxAttempts = 3
    let requests = 0
    const runtime = f.runtime(async function* () {
      requests++
      if (partial) yield { type: 'text', text: 'partial' }
      throw providerFailure('rate limited', 429, { 'retry-after': '30' })
    })
    t.after(() => runtime.close())
    const queued = f.store.enqueueMessage(f.project.id, f.agent.id, 'question')
    runtime.wake(f.project.id, f.agent.id)
    await until(() => requests === 1)
    if (!partial) await runtime.close()
    else await until(() => f.store.getRun(f.project.id, queued.run.id).state === 'TERMINAL')
    assert.equal(requests, 1)
  }
})

test('Compactor retries an empty summary once but does not repeat a truncated response', async t => {
  for (const truncated of [false, true]) {
    const f = await fixture(t)
    historyForCompact(f)
    f.config.roles.compactor.providerRouting.retryMaxAttempts = 5
    let requests = 0
    await assert.rejects(compact(f, undefined, async function* () {
      requests++
      if (truncated) yield { type: 'text', text: 'cut off' }
      yield { type: 'end', reason: truncated ? 'length' : 'stop' }
    }), { code: 'COMPACTION_FAILED' })
    assert.equal(requests, truncated ? 1 : 2)
  }
})

test('same-model retries reuse the compiled object and persist cache usage and prefix diagnostics', async t => {
  const f = await fixture(t)
  f.config.roles.agent.providerRouting.retryMaxAttempts = 2
  const compiled = []
  const requests = []
  const publishedFrames = []
  const saveWorking = f.store.saveWorkingContext.bind(f.store)
  f.store.saveWorkingContext = (...args) => { publishedFrames.push(args[6]); return saveWorking(...args) }
  const runtime = f.runtime(async function* (request, _config, prepared) {
    compiled.push(prepared)
    requests.push(request)
    yield { type: 'providerWarnings', warnings: [{ type: 'unsupported', feature: 'fixture' }] }
    if (requests.length === 1) {
      yield { type: 'usage', inputTokens: 10, outputTokens: 0, cacheWriteTokens: 0 }
      throw providerFailure('transient fixture failure')
    }
    yield { type: 'text', text: 'answer' }
    yield { type: 'usage', inputTokens: 100, outputTokens: 5, cacheReadTokens: 80, uncachedInputTokens: 20 }
    yield { type: 'end', reason: 'stop' }
  })
  t.after(() => runtime.close())
  f.store.enqueueMessage(f.project.id, f.agent.id, 'run')
  runtime.wake(f.project.id, f.agent.id)
  for (let i = 0; i < 100 && f.store.getAgent(f.project.id, f.agent.id).state !== 'IDLE'; i++) await delay(10)
  assert.equal(requests.length, 2)
  assert.equal(publishedFrames.length, 1, 'unchanged retries must not republish or compare the full Working payload')
  assert.ok(publishedFrames[0]?.tools)
  assert.strictEqual(compiled[0], compiled[1])
  const attempts = f.store.listAttempts(f.project.id, 'agent_id', f.agent.id, { limit: 10 }).items
  assert.equal(attempts[0].request_digest, attempts[1].request_digest)
  const failed = attempts.find(a => a.outcome === 'failed')
  assert.equal(failed.state, 'TERMINAL')
  assert.deepEqual(failed.usage, { input_tokens: 10, output_tokens: 0, cache_write_tokens: 0 })
  assert.equal(failed.observation.cache_usage_reported, true)
  assert.equal(failed.observation.first_output_ms, null)
  const last = attempts.find(a => a.outcome === 'success')
  assert.equal(last.usage.cache_write_tokens, undefined)
  assert.equal(last.usage.cache_read_tokens, 80)
  assert.ok(last.observation.request_ms >= last.observation.first_output_ms)
  assert.ok(last.observation.first_text_ms >= 0)
  assert.equal(last.observation.cache_usage_reported, true)
  assert.equal(last.observation.provider_warnings.length, 1)
  assert.deepEqual(last.request.messages, compiled[0].messages)
  assert.equal(last.preparation.cache_plan.unchangedPrefixMessages, compiled[0].messages.length)
  assert.equal(last.preparation.cache_plan.providerVisibleFingerprint, compiled[0].cachePlan.providerVisibleFingerprint)
})

test('context preview retains pending Snip edits without publishing and checks revision at publication', async t => {
  const f = await fixture(t)
  f.turn('history', Array.from({ length: 18 }, () => '中'.repeat(2000)))
  const source = f.context.capture(f.project.id, f.agent.id)
  const before = f.store.workingContext(f.project.id, f.agent.id)
  const revision = f.store.stateRevision()
  const preview = f.context.previewSource(source, f.config, 40000, f.profile, { tools: [] }, f.project.id)
  assert.equal(preview.edits.length, 3)
  assert.equal(f.store.stateRevision(), revision)
  assert.deepEqual(f.store.workingContext(f.project.id, f.agent.id), before)
  f.context.publish(f.project.id, preview, { tools: [] })
  assert.equal(f.store.workingContext(f.project.id, f.agent.id).items.filter(item => item.snipped).length, 3)
  f.turn('concurrent new input')
  assert.throws(() => f.context.publish(f.project.id, preview, { tools: [] }), { code: 'REVISION_CONFLICT' })
})

test('same-model compaction replays Working prefix and appends focus; tool events reject the candidate', async t => {
  const f = await fixture(t)
  f.config.roles.compactor.modelReasoningEffort = 'none'
  historyForCompact(f)
  const prefix = compactionRange(f.prepare()).messages
  await compact(f, 'keep errors', async function* (request) {
    assert.deepEqual(request.messages.slice(0, -1), prefix)
    assert.equal(request.messages.at(-1).role, 'user')
    assert.ok(request.messages.at(-1).content.includes('keep errors'))
    assert.equal(request.toolChoice, 'none')
    yield { type: 'text', text: 'summary' }
    yield { type: 'end', reason: 'stop' }
  })
  f.turn('older ' + '古'.repeat(6000))
  f.turn('tail ' + '新'.repeat(6000))
  const before = f.store.contextSource(f.project.id, f.agent.id)
  await assert.rejects(compact(f, undefined, async function* () {
    yield { type: 'toolStart', ordinal: 0, id: 'illegal', name: 'todo' }
    yield { type: 'text', text: 'must not activate' }
    yield { type: 'end', reason: 'stop' }
  }), { code: 'COMPACTION_FAILED' })
  assert.deepEqual(f.store.contextSource(f.project.id, f.agent.id).items, before.items)
})

test('attempt snapshots and latest-sent ordering survive reopen across compaction kinds', async t => {
  const f = await fixture(t)
  f.turn('history')
  const request = { model: 'openai/gpt-5', cacheIdentity: f.agent.id, messages: f.prepare().messages, tools: [], reasoningEffort: 'none', signal: new AbortController().signal }
  const compiled = compileModelRequest(request, f.config)
  const create = (kind, usage = null, sent = true) => {
    const { cachePlan, ...snapshot } = compiled
    const attempt = f.store.createAttempt(f.project.id, { agentId: f.agent.id, stepId: null, kind, model: request.model,
      profileId: f.profile.id, profileVersion: 1, profileDigest: f.profile.digest, configDigest: 'test', contextRevision: f.prepare().sourceRevision,
      request: snapshot, preparation: { cache_plan: cachePlan, kind }, capabilities: [] })
    if (sent) {
      f.store.transitionAttempt(f.project.id, attempt.id, 'PREPARED', 'RUNNING')
      f.store.transitionAttempt(f.project.id, attempt.id, 'RUNNING', 'TERMINAL', 'success', usage)
    }
    return attempt
  }
  create('agent')
  create('agent', { input_tokens: 100, output_tokens: 1, cache_read_tokens: 80 })
  const lastAgent = create('agent', { input_tokens: 200, output_tokens: 1, cache_read_tokens: 20 })
  const compactAttempt = create('compaction')
  const unsent = create('agent', null, false)
  assert.equal(f.store.latestModelAttempt(f.project.id, f.agent.id).id, compactAttempt.id)
  assert.equal(f.store.latestModelAttempt(f.project.id, f.agent.id, 'agent').id, lastAgent.id)
  assert.equal(f.store.listAttempts(f.project.id, 'agent_id', f.agent.id, { limit: 10 }).items[0].id, unsent.id)
  await f.reopen()
  const saved = f.store.latestModelAttempt(f.project.id, f.agent.id, 'agent')
  const inputs = f.store.modelAttemptInputs(f.project.id, f.agent.id, request.model)
  assert.equal(inputs.preparation.kind, 'compaction')
  assert.deepEqual(inputs.request, saved.request)
  assert.equal(f.store.modelAttemptInputs(f.project.id, f.agent.id, 'different/model').request, null)
  const restored = compileModelRequest(request, f.config, saved)
  assert.equal(restored.cachePlan.baselineRestored, true)
  assert.deepEqual(restored.messages, compiled.messages)
  assert.equal(restored.cachePlan.providerVisibleFingerprint, compiled.cachePlan.providerVisibleFingerprint)
  const stats = f.store.cacheUsage(f.project.id, f.agent.id)
  assert.equal(stats.reported_hit_ratio, 100 / 300)
  assert.equal(stats.reported_attempts, 2)
  assert.equal(stats.unknown_attempts, 3)
  assert.equal(stats.cache_write_tokens, null)
  assert.equal(stats.latest_attempt_mode, compiled.cachePlan.mode)
  assert.equal(stats.latest_attempt_status, compiled.cachePlan.status)
  assert.equal(stats.latest_attempt_hints_applied, compiled.cachePlan.hintsApplied)
})

test('capability revocation cancels frozen retries rather than exposing the removed tool again', async t => {
  const f = await fixture(t)
  enableTodo(f)
  f.config.roles.agent.providerRouting.retryMaxAttempts = 2
  let attempts = 0
  const runtime = f.runtime(async function* () {
    attempts++
    f.db.prepare("DELETE FROM capability_loads WHERE agent_id = ? AND capability_id = 'todo'").run(f.agent.id)
    yield { type: 'providerWarnings', warnings: [] }
    throw providerFailure('retry after revoke')
  })
  t.after(() => runtime.close())
  f.store.enqueueMessage(f.project.id, f.agent.id, 'continue')
  runtime.wake(f.project.id, f.agent.id)
  for (let i = 0; i < 100 && f.store.getAgent(f.project.id, f.agent.id).state !== 'IDLE'; i++) await delay(10)
  assert.equal(attempts, 1)
})

test('Compactor respects different effort and model rather than claiming prefix compatibility', async t => {
  for (const differentModel of [false, true]) {
    const f = await fixture(t)
    historyForCompact(f)
    f.config.roles.compactor.modelReasoningEffort = 'high'
    if (differentModel) {
      f.config.providers.openai.models.other = { contextWindowTokens: 100000 }
      f.config.roles.compactor.model = 'openai/other'
    }
    await compact(f, 'keep facts', async function* (request) {
      assert.equal(request.model, differentModel ? 'openai/other' : 'openai/gpt-5')
      assert.equal(request.reasoningEffort, 'high')
      assert.equal(request.messages[1].role, 'system')
      assert.deepEqual(request.tools, [])
      yield { type: 'text', text: 'summary' }
      yield { type: 'end', reason: 'stop' }
    })
    assert.equal(f.store.latestModelAttempt(f.project.id, f.agent.id).preparation.cache_plan.compactor_prefix_reused, false)
  }
})

test('Fork changes local identities while preserving the compiled conversation payload', async t => {
  const f = await fixture(t)
  f.turn('first', ['one', 'two'])
  f.turn('tail')
  const source = f.store.contextSource(f.project.id, f.agent.id)
  const target = f.createAgent()
  f.store.forkContext(f.project.id, f.agent.id, target.id, Math.max(...source.items.map(i => i.ordinal)))
  const after = f.context.prepare(f.project.id, target.id, f.config, 100000, f.profile)
  const compile = messages => compileModelRequest({ model: 'openai/gpt-5', messages, tools: [], reasoningEffort: 'none', signal: new AbortController().signal }, f.config)
  assert.deepEqual(compile(after.messages).messages, compile(f.prepare().messages).messages)
  assert.notEqual(after.messages.find(m => m.contextItemId).contextItemId, f.prepare().messages.find(m => m.contextItemId).contextItemId)
})


test('cache usage HTTP endpoint preserves unknown values and enforces project ownership', async t => {
  const f = await fixture(t)
  const app = createHarnessServer({
    store: f.store, config: { current: { config: f.config } },
    pair: fixturePair(), observability: { record() {} },
    defaultProjectId: f.project.id, runtime: () => ({}), ready: () => ({ mode: 'full', blockers: [] })
  })
  t.after(() => app.close())
  const response = await app.inject({ method: 'GET', url: `/api/v1/agents/${f.agent.id}/cache-usage` })
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(response.json().data.reported_hit_ratio, null)
  assert.equal(response.json().data.cache_read_tokens, null)
  const other = f.store.createProject('other', ['C:/other'])
  const denied = await app.inject({ method: 'GET', url: `/api/v1/agents/${f.agent.id}/cache-usage`, headers: { 'x-lens-project-id': other.id } })
  assert.equal(denied.statusCode, 404)
})


test('event-log rebuild preserves request snapshots and Todo token accounting with rowid gaps', async t => {
  const f = await fixture(t)
  enableTodo(f)
  f.turn('old')
  // A real deleted history row leaves a gap; reminder cursors must survive the rebuild.
  const first = f.store.contextSource(f.project.id, f.agent.id).items[0]
  f.db.prepare('DELETE FROM context_items WHERE id = ?').run(first.id)
  f.turn('中'.repeat(30500))
  f.prepare()
  const expected = f.db.prepare('SELECT * FROM todo_reminder_state WHERE agent_id = ?').get(f.agent.id)
  const root = await mkdtemp(join(tmpdir(), 'lens-cache-rebuild-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const log = new EventLog(root, 'events.jsonl', false)
  await log.load()
  const compiled = compileModelRequest({ model: 'openai/gpt-5', messages: f.prepare().messages, tools: [], reasoningEffort: 'none', signal: new AbortController().signal }, f.config)
  const { cachePlan, ...snapshot } = compiled
  const attempt = f.store.createAttempt(f.project.id, { agentId: f.agent.id, stepId: null, kind: 'agent', model: 'openai/gpt-5', profileId: f.profile.id, profileVersion: 1, profileDigest: f.profile.digest, configDigest: 'test', contextRevision: f.prepare().sourceRevision, request: snapshot, preparation: { cache_plan: cachePlan }, capabilities: [] })
  log.append(f.store.stateRevision(), f.store.exportState())
  await log.close()
  const output = join(root, 'rebuilt.db')
  await promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/entry/rebuild.ts', '--event-log', log.path, '--output', output])
  const db = openDatabase(root, 'rebuilt.db')
  const events = new EventBus('test', { maxBufferedEvents: 100, maxBufferedBytes: 1000000 }, () => 0)
  const store = new Store(db, events)
  try {
    assert.deepEqual(store.getAttempt(f.project.id, attempt.id).request, snapshot)
    assert.deepEqual(db.prepare('SELECT * FROM todo_reminder_state WHERE agent_id = ?').get(f.agent.id), expected)
    store.syncTodoReminder(f.project.id, f.agent.id)
    assert.deepEqual(db.prepare('SELECT * FROM todo_reminder_state WHERE agent_id = ?').get(f.agent.id), expected)
  } finally { await store.close() }
})


test('larger-window fallback retains Snip first triggered by the native tool schema budget', async t => {
  const f = await fixture(t)
  f.config.roles.agent.providerRouting.retryMaxAttempts = 1
  f.config.roles.agent.providerRouting.fallback = ['openai/wide']
  f.config.providers.openai.models.wide = { contextWindowTokens: 500000 }
  f.turn('history', Array.from({ length: 18 }, () => '中'.repeat(2000)))
  f.db.prepare("INSERT INTO capability_assignments VALUES (?, 'heavy', 'read_only', 'now')").run(f.agent.id)
  f.db.prepare("INSERT INTO capability_loads VALUES (?, 'heavy', 'now')").run(f.agent.id)
  f.registry.find = id => id === 'heavy' ? { id, description: 'x'.repeat(80000), inputSchema: { type: 'object' } } : undefined
  const requests = []
  const runtime = f.runtime(async function* (request) {
    requests.push(request)
    if (requests.length === 1) throw providerFailure('switch to fallback')
    yield { type: 'text', text: 'done' }
    yield { type: 'end', reason: 'stop' }
  }, reference => ({ profile: f.profile, contextWindowTokens: reference === 'openai/wide' ? 500000 : 80000 }))
  t.after(() => runtime.close())
  f.store.enqueueMessage(f.project.id, f.agent.id, 'continue')
  runtime.wake(f.project.id, f.agent.id)
  for (let i = 0; i < 100 && f.store.getAgent(f.project.id, f.agent.id).state !== 'IDLE'; i++) await delay(10)
  assert.equal(requests.length, 2)
  assert.equal(requests[1].model, 'openai/wide')
  const before = requests[0].messages.filter(m => m.role === 'tool')
  const after = requests[1].messages.filter(m => m.role === 'tool')
  assert.ok(before.some(m => m.metadata?.snipped))
  assert.deepEqual(after, before)
  assert.ok(f.store.latestModelAttempt(f.project.id, f.agent.id).preparation.cache_plan.reasons.includes('model_switch'))
})

test('Snip publication survives new retry input followed by a larger-window fallback', async t => {
  const f = await fixture(t)
  f.config.roles.agent.providerRouting = { retryMaxAttempts: 2, fallback: ['openai/wide'] }
  f.config.providers.openai.models.wide = { contextWindowTokens: 500000 }
  f.turn('history', Array.from({ length: 18 }, () => '中'.repeat(2000)))
  f.db.prepare("INSERT INTO capability_assignments VALUES (?, 'heavy', 'read_only', 'now')").run(f.agent.id)
  f.db.prepare("INSERT INTO capability_loads VALUES (?, 'heavy', 'now')").run(f.agent.id)
  f.registry.find = id => id === 'heavy' ? { id, description: 'x'.repeat(80000), inputSchema: { type: 'object' } } : undefined
  const requests = []
  const runtime = f.runtime(async function* (request) {
    requests.push(request)
    if (requests.length === 1) {
      f.store.enqueueMessage(f.project.id, f.agent.id, 'new retry instruction')
      throw providerFailure('transient')
    }
    if (requests.length === 2) throw providerFailure('permanent primary rejection', 400)
    yield { type: 'text', text: 'done' }
    yield { type: 'end', reason: 'stop' }
  }, reference => ({ profile: f.profile, contextWindowTokens: reference === 'openai/wide' ? 500000 : 80000 }))
  t.after(() => runtime.close())
  const queued = f.store.enqueueMessage(f.project.id, f.agent.id, 'continue')
  runtime.wake(f.project.id, f.agent.id)
  await until(() => f.store.getRun(f.project.id, queued.run.id).state === 'TERMINAL')
  assert.deepEqual(requests.map(request => request.model), ['openai/gpt-5', 'openai/gpt-5', 'openai/wide'])
  for (const request of requests.slice(1)) {
    assert.equal(request.messages.filter(message => message.content === 'new retry instruction').length, 1)
    assert.deepEqual(request.messages.filter(message => message.role === 'tool'), requests[0].messages.filter(message => message.role === 'tool'))
  }
  assert.equal(f.store.workingContext(f.project.id, f.agent.id).items.filter(item => item.snipped).length, 3)
  assert.equal(f.store.getRun(f.project.id, queued.run.id).outcome, 'success')
})

test('new input immediately after cancelling WAITING starts a new Run without replay', async t => {
  const f = await fixture(t)
  const registry = new CapabilityRegistry(adapterTarget('node'))
  const kernel = new KernelAdapter(f.store, registry, {}, () => {}, async () => ({}), async () => ({}))
  for (const capability of kernelCapabilities(kernel)) registry.register(capability)
  f.store.replaceCapabilities(f.project.id, f.agent.id, { ask_user: 'read_only' }, ['ask_user'])
  const scheduler = new Scheduler({ instanceMax: 2, perStepMax: 2, perAdapterMax: 2 })
  const calls = new CallRuntime(f.store, registry, scheduler, { save: async () => [] }, f.events)
  const requests = []
  const gateway = { resolve: () => ({ profile: f.profile, contextWindowTokens: 100000 }), async *stream(request) {
    requests.push(request)
    if (requests.length === 1) yield { type: 'tool', ordinal: 0, id: 'question', name: 'ask_user', arguments: { question: 'Choose?' } }
    else yield { type: 'text', text: 'continued' }
    yield { type: 'end', reason: 'stop' }
  } }
  const runtime = new AgentRuntime(f.store, { current: { config: f.config, digest: 'test' } }, new ContextEngine(f.store, registry), gateway, registry, calls, {}, f.events)
  try {
    f.store.enqueueMessage(f.project.id, f.agent.id, 'first')
    runtime.wake(f.project.id, f.agent.id)
    await until(() => f.db.prepare("SELECT id FROM calls WHERE state = 'WAITING'").get())
    runtime.cancel(f.project.id, f.agent.id)
    const next = f.store.enqueueMessage(f.project.id, f.agent.id, 'next')
    runtime.wake(f.project.id, f.agent.id)
    await until(() => f.store.getRun(f.project.id, next.run.id).state === 'TERMINAL')
    assert.equal(f.store.getRun(f.project.id, next.run.id).outcome, 'success')
    assert.equal(requests.length, 2)
    assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM calls').get().count, 1)
    assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM runs').get().count, 2)
    assert.ok(requests[1].messages.some(message => message.role === 'tool' && message.content.includes('CALL_CANCELLED')))
  } finally { await runtime.close(); await calls.close(); scheduler.close() }
})

test('preview is read-only on success and revision conflict, including pending Todo reminders', async t => {
  const f = await fixture(t)
  enableTodo(f)
  f.turn('中'.repeat(31000), Array.from({ length: 17 }, () => '中'.repeat(2000)))
  const app = createHarnessServer({
    store: f.store, config: { current: { config: f.config } },
    pair: fixturePair(), observability: { record() {} },
    models: { resolve: () => ({ contextWindowTokens: 50000, profile: f.profile }) },
    defaultProjectId: f.project.id, runtime: () => ({ context: f.context }), ready: () => ({ mode: 'full', blockers: [] })
  })
  t.after(() => app.close())
  const before = f.store.exportState()
  const revision = f.store.getAgent(f.project.id, f.agent.id).context_revision
  for (const [expected, status] of [[revision - 1, 409], [revision, 200]]) {
    const response = await app.inject({ method: 'POST', url: `/api/v1/agents/${f.agent.id}/context/preview`, payload: { expected_context_revision: expected } })
    assert.equal(response.statusCode, status, response.body)
    assert.deepEqual(f.store.exportState(), before)
    if (status === 200) assert.equal(response.json().data.decisions[0].stage, 'snip')
  }
})

test('projection reset restores only Working snips and invalidates prepared messages', async t => {
  const f = await fixture(t)
  f.turn('inspect', Array.from({ length: 17 }, () => '中'.repeat(2000)))
  const full = f.store.contextSource(f.project.id, f.agent.id).items
  f.prepare(50000)
  assert.ok(f.store.workingContext(f.project.id, f.agent.id).items.some(i => i.snipped))
  const revision = f.store.getAgent(f.project.id, f.agent.id).context_revision
  const before = f.store.exportState()
  assert.throws(() => f.store.resetProjection(f.project.id, f.agent.id, revision, ['unknown']), { code: 'VALIDATION_ERROR' })
  assert.deepEqual(f.store.exportState(), before)
  f.store.resetProjection(f.project.id, f.agent.id, revision, ['snip'])
  const working = f.store.workingContext(f.project.id, f.agent.id)
  assert.equal(working.messages, null)
  assert.ok(working.items.every(i => !i.snipped))
  assert.deepEqual(working.items.map(i => i.content), full.map(i => i.content))
  assert.deepEqual(f.store.contextSource(f.project.id, f.agent.id).items, full)
  assert.throws(() => f.store.resetProjection(f.project.id, f.agent.id, revision), { code: 'REVISION_CONFLICT' })
})

test('Pending reorder handles ordinal gaps and rejects an invalid set atomically', async t => {
  const f = await fixture(t)
  const entries = ['one', 'two', 'three'].map(text => f.store.enqueueMessage(f.project.id, f.agent.id, text).pending)
  f.store.deletePending(f.project.id, entries[1].id, entries[1].revision)
  const reordered = f.store.reorderPending(f.project.id, f.agent.id, [entries[2].id, entries[0].id])
  assert.deepEqual(reordered.map(i => i.ordinal), [0, 1])
  const before = f.store.exportState()
  assert.throws(() => f.store.reorderPending(f.project.id, f.agent.id, [entries[0].id, entries[0].id]), { code: 'PENDING_SET_MISMATCH' })
  assert.deepEqual(f.store.exportState(), before)
})

test('change events use Result IDs, retain deleted scope, and expose readable routes', async t => {
  const f = await fixture(t)
  const changes = []
  const publish = f.events.publish.bind(f.events)
  f.events.publish = change => { changes.push(...change.changes); publish(change) }
  f.turn('read', ['result'])
  const result = changes.filter(c => c.type === 'result').at(-1)
  assert.ok(f.db.prepare('SELECT id FROM results WHERE id = ?').get(result.id))
  assert.equal(result.agent_id, f.agent.id)
  assert.equal(result.session_id, f.agent.session_id)
  const override = f.store.createOverride(f.project.id, f.agent.id, 'agent', f.agent.id, 'instructions')
  f.store.deleteOverride(f.project.id, override.id, override.revision)
  const deleted = changes.filter(c => c.type === 'context_override').at(-1)
  assert.equal(deleted.change, 'deleted')
  assert.equal(deleted.owner_id, f.agent.id)
  assert.equal(deleted.project_id, f.project.id)
  assert.equal(deleted.agent_id, f.agent.id)
  assert.equal(deleted.session_id, f.agent.session_id)
  f.store.updateTodo(f.project.id, f.agent.id, [{ content: 'next', status: 'pending' }])
  f.store.appendProjectionDecision(f.project.id, f.agent.id, null, 'snip', 100, 50, {})
  f.store.enqueueMessage(f.project.id, f.agent.id, 'more')
  const run = f.store.claimRun(f.project.id, f.agent.id)
  f.store.createPartition(f.project.id, run.step.id, 'parallel')
  const app = createHarnessServer({
    store: f.store, config: { current: { config: f.config } },
    pair: fixturePair(), observability: { record() {} },
    defaultProjectId: f.project.id, runtime: () => ({}), ready: () => ({ mode: 'full', blockers: [] })
  })
  t.after(() => app.close())
  for (const type of ['result', 'agent_plan', 'projection_decision', 'call_partition']) {
    const change = changes.filter(c => c.type === type).at(-1)
    assert.equal(change.agent_id, f.agent.id)
    const response = await app.inject({ method: 'GET', url: change.read_route })
    assert.equal(response.statusCode, 200, `${type}: ${response.body}`)
  }
  const count = changes.length
  assert.throws(() => f.store.reorderPending(f.project.id, f.agent.id, ['absent']))
  assert.equal(changes.length, count)
})

test('declared structured output is required for success but not for tool errors', async () => {
  const registry = new CapabilityRegistry(adapterTarget('node'))
  const definition = { id: 'structured_test', title: 'test', description: 'test', inputSchema: {},
    outputSchema: { type: 'object', required: ['value'], properties: { value: { type: 'number' } } },
    effect: 'read_only', adapterId: 'test', loadMode: 'eager', outputLimitBytes: 1000 }
  let output
  registry.register({ definition, manifest: capabilityManifest(definition), claims: () => [], adapter: { id: 'test', execute: async () => output } })
  for (const content of [{}, { structured_content: { value: 'wrong' } }]) {
    output = { content }
    await assert.rejects(registry.execute({ capabilityId: definition.id, arguments: {} }), { code: 'RESULT_NORMALIZATION_FAILED' })
  }
  output = { content: { structured_content: { value: 1 } } }
  assert.deepEqual(await registry.execute({ capabilityId: definition.id, arguments: {} }), output)
  output = { content: { message: 'tool error' }, outcome: 'failed' }
  assert.deepEqual(await registry.execute({ capabilityId: definition.id, arguments: {} }), output)
})

test('configuration validation identifies legacy settings that do not enforce runtime limits', async t => {
  const f = await fixture(t)
  const runtime = new ConfigRuntime('.')
  const validation = runtime.validate(JSON.stringify({ ...f.config, capabilityInput: { catalogMaxTokens: 4096, searchResultMaxTokens: 4096 } }))
  assert.equal(validation.valid, true)
  assert.ok(validation.warnings.some(w => w.path === '/capabilityInput' && w.code === 'CONFIG_NOT_IMPLEMENTED'))
  const config = structuredClone(f.config)
  assert.ok(!runtime.validate(JSON.stringify(config)).warnings.some(w => w.path === '/capabilityInput'))
  config.compaction = { ...config.compaction, summaryMaxTokens: config.compaction?.summaryMaxTokens ?? 5000,
    preservedSegmentTokens: 6000, preservedSegmentBytes: 10000 }
  const legacy = runtime.validate(JSON.stringify(config))
  assert.equal(legacy.valid, true)
  for (const path of ['/compaction/preservedSegmentTokens', '/compaction/preservedSegmentBytes']) {
    const warning = legacy.warnings.find(w => w.path === path)
    assert.equal(warning?.code, 'CONFIG_NOT_IMPLEMENTED')
    assert.match(warning.message, /at least 5000 estimated tokens/)
  }
  delete config.compaction.preservedSegmentTokens
  delete config.compaction.preservedSegmentBytes
  assert.ok(!runtime.validate(JSON.stringify(config)).warnings.some(w => w.path.startsWith('/compaction/preservedSegment')))
})

test('model options expose actual compaction thresholds and their configured source', async t => {
  const f = await fixture(t)
  const app = createHarnessServer({ store: f.store, config: { current: { config: f.config, digest: 'fixture' } },
    pair: fixturePair(), observability: { record() {} },
    defaultProjectId: f.project.id, runtime: () => ({ registry: { list: () => [] } }), ready: () => ({ mode: 'full', blockers: [] }) })
  t.after(() => app.close())
  const provider = f.config.providers.openai
  const model = provider.models['gpt-5']
  for (const [source, value] of [['default', null], ['provider', 22000], ['model', 18000]]) {
    if (source === 'provider') provider.compactionThresholdTokens = value
    if (source === 'model') model.compactionThresholdTokens = value
    const response = await app.inject({ url: '/api/v1/config/options' })
    assert.equal(response.statusCode, 200, response.body)
    const option = response.json().data.models.find(entry => entry.model_reference === 'openai/gpt-5')
    assert.equal(option.automatic_compaction_threshold_tokens, value ?? compactionThreshold(f.config, 'openai/gpt-5', model.contextWindowTokens))
    assert.equal(option.input_limit_tokens, model.contextWindowTokens - f.config.contextBudget.outputReserveTokens - f.config.contextBudget.safetyMarginTokens)
    assert.equal(option.compaction_threshold_source, source)
  }
})

test('Step output distinguishes live, unpublished success, committed response and failed attempts', async t => {
  const f = await fixture(t)
  f.store.enqueueMessage(f.project.id, f.agent.id, 'question')
  const { step } = f.store.claimRun(f.project.id, f.agent.id)
  const attempt = f.store.createAttempt(f.project.id, { agentId: f.agent.id, stepId: step.id, kind: 'agent', model: 'openai/gpt-5',
    profileId: f.profile.id, profileDigest: f.profile.digest, profileVersion: 1, configDigest: 'fixture', contextRevision: 0,
    request: {}, preparation: {}, capabilities: [] })
  const output = () => f.store.stepOutput(f.project.id, step.id)
  assert.equal(output().attempt_id, attempt.id)
  assert.equal(output().stream_closed, false)
  assert.equal(output().source, 'none')
  f.store.transitionAttempt(f.project.id, attempt.id, 'PREPARED', 'RUNNING')
  f.store.transitionAttempt(f.project.id, attempt.id, 'RUNNING', 'TERMINAL', 'success')
  assert.equal(output().stream_closed, true)
  assert.equal(output().incomplete, true, 'terminal success can precede the message commit')
  f.store.appendModelResponse(f.project.id, f.agent.id, step.id, 'answer', [], { route: 'fixture', content: [
    { type: 'reasoning', text: 'saved thinking' }, { type: 'text', text: 'answer' }
  ] })
  const fileCall = f.store.createCall(f.project.id, { workspaceId: f.store.defaultWorkspace(f.project.id).id,
    agentId: f.agent.id, stepId: step.id, attemptId: attempt.id, source: 'llm', capabilityId: 'edit_file',
    arguments: {}, effect: 'workspace_write', state: 'QUEUED' })
  f.store.startCall(f.project.id, fileCall.id)
  f.store.completeCall(f.project.id, fileCall.id, 'success', { structured_content: { path: 'fixture.txt', changed: true, units_applied: 1, bytes_written: 5 } })
  const committed = output()
  assert.equal(committed.source, 'assistant_message')
  assert.equal(committed.incomplete, false)
  assert.equal(committed.text, 'answer')
  assert.equal(committed.thinking, 'saved thinking')
  assert.equal(f.store.getMessage(f.project.id, committed.assistant_message_id).content, 'answer')
  const app = createHarnessServer({ store: f.store, config: { current: { config: f.config, digest: 'fixture' } },
    pair: fixturePair(), observability: { record() {} },
    defaultProjectId: f.project.id, runtime: () => ({}), ready: () => ({ mode: 'full', blockers: [] }) })
  t.after(() => app.close())
  const messageResponse = await app.inject({ method: 'POST', url: '/api/v1/messages/batch', payload: { message_ids: [committed.assistant_message_id] } })
  assert.equal(messageResponse.statusCode, 200, messageResponse.body)
  assert.equal(messageResponse.json().data.items[0].metadata.source_step_id, step.id)
  const attemptsResponse = await app.inject({ url: `/api/v1/steps/${step.id}/model-attempts?limit=100` })
  assert.equal(attemptsResponse.statusCode, 200, attemptsResponse.body)
  assert.equal(attemptsResponse.json().data.items[0].model, 'openai/gpt-5')
  const callsResponse = await app.inject({ url: `/api/v1/steps/${step.id}/calls?limit=100` })
  assert.equal(callsResponse.statusCode, 200, callsResponse.body)
  assert.equal(callsResponse.json().data.items[0].capability_id, 'edit_file')
  const outputResponse = await app.inject({ url: `/api/v1/steps/${step.id}/output` })
  assert.equal(outputResponse.statusCode, 200, outputResponse.body)
  assert.deepEqual(outputResponse.json().data.results[0].content.structured_content,
    { path: 'fixture.txt', changed: true, units_applied: 1, bytes_written: 5 })
  assert.equal(committed.last_persisted_stream_sequence, null)
  assert.equal(committed.attempt_revision, null)
  assert.equal(committed.step_revision, null)
  f.store.finishStep(f.project.id, step.id, 'success')
  f.store.enqueueMessage(f.project.id, f.agent.id, 'next')
  const next = f.store.claimRun(f.project.id, f.agent.id)
  const failed = f.store.createAttempt(f.project.id, { agentId: f.agent.id, stepId: next.step.id, kind: 'agent', model: 'openai/gpt-5',
    profileId: f.profile.id, profileDigest: f.profile.digest, profileVersion: 1, configDigest: 'fixture', contextRevision: 0,
    request: {}, preparation: {}, capabilities: [] })
  f.store.transitionAttempt(f.project.id, failed.id, 'PREPARED', 'RUNNING')
  f.store.transitionAttempt(f.project.id, failed.id, 'RUNNING', 'TERMINAL', 'failed')
  const failedOutput = f.store.stepOutput(f.project.id, next.step.id)
  assert.equal(failedOutput.attempt_outcome, 'failed')
  assert.equal(failedOutput.source, 'none')
  assert.equal(failedOutput.text, '', 'do not expose a previous Step response')
  await f.reopen()
  assert.deepEqual(f.store.stepOutput(f.project.id, step.id), committed)
})

test('HTTP pagination uses configured default and maximum page sizes', async t => {
  const f = await fixture(t)
  f.config.snapshot.pageSizeDefault = 2
  f.config.snapshot.pageSizeMax = 3
  for (let i = 0; i < 5; i++) f.store.createProject(`project-${i}`, [])
  const app = createHarnessServer({ store: f.store, config: { current: { config: f.config } },
    pair: fixturePair(), observability: { record() {} },
    defaultProjectId: f.project.id, runtime: () => ({}), ready: () => ({ mode: 'full', blockers: [] }) })
  t.after(() => app.close())
  for (const [query, expected] of [['', 2], ['?limit=100', 3], ['?limit=1', 1]]) {
    const response = await app.inject({ url: `/api/v1/projects${query}` })
    assert.equal(response.statusCode, 200, response.body)
    assert.equal(response.json().data.items.length, expected)
  }
})

test('Project Skill discovery reports skipped executors until the workspace path is verified', async t => {
  const f = await fixture(t)
  const { mkdir, writeFile } = await import('node:fs/promises')
  const { ProjectRuntimes } = await import('../src/runtime/projects.ts')
  const root = f.store.listWorkspaces(f.project.id)[0].paths[0]
  const dir = join(root, '.agents', 'skills', 'sales-check')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'SKILL.md'), '---\nname: sales-check\ndescription: Check sales\n---\nCheck the total.')
  let verified = false
  f.config.roles.agent.capabilities = []
  const config = { current: { config: f.config, digest: 'test' } }
  const runtimes = new ProjectRuntimes(f.store, config, new Scheduler(f.config.concurrency), {}, {}, {}, [], adapterTarget('node'),
    f.events, f.project.id, path => verified && path === root)
  const app = createHarnessServer({ store: f.store, config, pair: fixturePair(), observability: { record() {} },
    models: { resolve: () => ({ profile: f.profile, contextWindowTokens: 100000 }) },
    defaultProjectId: f.project.id, runtime: id => runtimes.get(id), ready: () => ({ mode: 'full', blockers: [] }) })
  const read = async () => {
    const response = await app.inject({ url: `/api/v1/projects/${f.project.id}/skills` })
    assert.equal(response.statusCode, 200, response.body)
    return response.json().data
  }
  try {
    const skipped = await read()
    assert.equal(skipped.discovery_available, false)
    assert.deepEqual(skipped.unshared_executors, ['remote'])
    assert.deepEqual(skipped.skills, [])
    assert.ok(!JSON.stringify(skipped).includes('sales-check'))
    verified = true
    const created = await app.inject({ method: 'POST', url: `/api/v1/tasks/${f.agent.task_id}/sessions`,
      headers: { 'idempotency-key': 'first-paired-session' }, payload: { title: 'First session after pairing' } })
    assert.equal(created.statusCode, 201, created.body)
    const agentId = created.json().data.agent.id
    assert.ok(f.store.listCapabilities(f.project.id, agentId).some(entry => entry.capability_id === 'skill:sales-check'))
    const runtime = runtimes.get(f.project.id)
    await runtime.registry.execute({ projectId: f.project.id, agentId, capabilityId: 'skill', arguments: { name: 'sales-check' },
      signal: new AbortController().signal })
    assert.ok(f.store.listCapabilities(f.project.id, agentId).some(entry => entry.capability_id === 'skill:sales-check' && entry.loaded))
    const found = await read()
    assert.equal(found.discovery_available, true)
    assert.deepEqual(found.unshared_executors, [])
    assert.equal(found.skills[0].capability_id, 'skill:sales-check')
  } finally {
    await app.close()
    await runtimes.close()
  }
})

test('Skill edits invalidate only the project capability digest and reach the next model request', async t => {
  const f = await fixture(t)
  const { mkdir, writeFile } = await import('node:fs/promises')
  const { ProjectRuntimes } = await import('../src/runtime/projects.ts')
  const root = f.store.listWorkspaces(f.project.id)[0].paths[0]
  await mkdir(join(root, 'skills', 'fixture'), { recursive: true })
  const file = join(root, 'skills', 'fixture', 'SKILL.md')
  await writeFile(file, '# Fixture\nfirst instructions')
  const messages = []
  const models = { resolve: () => ({ profile: f.profile, contextWindowTokens: 100000 }), stream: async function* (request) {
    messages.push(request.messages)
    yield { type: 'text', text: 'done' }; yield { type: 'end', reason: 'stop' }
  } }
  const runtimes = new ProjectRuntimes(f.store, { current: { config: f.config, digest: 'test' } }, new Scheduler(f.config.concurrency), {}, models, {}, [], adapterTarget('node'), f.events, f.project.id, () => true)
  try {
    const runtime = runtimes.get(f.project.id)
    const before = runtime.contractDigest()
    const localBefore = runtime.capabilitiesDigest()
    const changes = []
    const emit = f.events.emit.bind(f.events)
    f.events.emit = (...args) => { if (args[2] === 'runtime.notice' && args[3].code === 'snapshot_required') changes.push(args[3]); emit(...args) }
    f.store.replaceCapabilities(f.project.id, f.agent.id, { 'skill:fixture': 'read_only' }, ['skill:fixture'])
    await writeFile(file, '# Fixture\nupdated instructions')
    const queued = f.store.enqueueMessage(f.project.id, f.agent.id, 'go')
    runtime.agents.wake(f.project.id, f.agent.id)
    await until(() => f.store.getRun(f.project.id, queued.run.id).state === 'TERMINAL')
    assert.equal(runtime.contractDigest(), before)
    assert.notEqual(runtime.capabilitiesDigest(), localBefore)
    assert.ok(changes.some(change => change.project_capabilities_digest === runtime.capabilitiesDigest()))
    assert.ok(messages[0].some(message => message.content.includes('updated instructions')))
    const count = changes.length
    runtime.refreshSkills()
    assert.equal(changes.length, count)
  } finally { await runtimes.close() }
})

test('community model catalog keeps the selected Provider mapping and previous result on failure', async t => {
  const f = await fixture(t)
  f.config.providers.catalog_fixture = { adapter: '@ai-sdk/openai-compatible', options: { baseURL: 'https://example.invalid/v1' }, models: {} }
  const config = { current: { config: f.config, digest: 'fixture-config' } }
  const app = createHarnessServer({ store: f.store, config, pair: fixturePair(), observability: { record() {} },
    defaultProjectId: f.project.id, ready: () => ({ mode: 'full', blockers: [] }) })
  const originalFetch = globalThis.fetch
  t.after(async () => { globalThis.fetch = originalFetch; await app.close() })
  const path = '/api/v1/config/model-catalogs/catalog_fixture/community'
  globalThis.fetch = async (_url, options) => {
    assert.equal(options.headers.has('authorization'), false)
    return Response.json({ openai: { models: { exact: { id: 'exact', limit: { context: 120000 } }, unknown: { id: 'unknown' } } } })
  }
  const refreshed = await app.inject({ method: 'POST', url: `${path}/refresh`, payload: { source_provider_id: 'openai' } })
  assert.equal(refreshed.statusCode, 200, refreshed.body)
  assert.equal(refreshed.json().data.source_provider_id, 'openai')
  assert.deepEqual(refreshed.json().data.models, [{ model_id: 'exact', context_window_tokens: 120000, source_updated_at: null }])
  const invalid = await app.inject({ method: 'POST', url: `${path}/refresh`, payload: { source_provider_id: 'missing' } })
  assert.equal(invalid.statusCode, 404, invalid.body)
  const saved = (await app.inject({ url: path })).json().data
  assert.equal(saved.source_provider_id, 'openai')
  assert.equal(saved.models.length, 1)
})

test('Provider catalog refresh retains successful results after upstream failure or revoked permission', async t => {
  const f = await fixture(t)
  f.config.providers.catalog_fixture = { adapter: '@ai-sdk/openai-compatible', options: { baseURL: 'https://example.invalid/v1' }, models: {} }
  const config = { current: { config: f.config, digest: 'fixture-config-v1' } }
  let trusted = true
  const app = createHarnessServer({ store: f.store, config, pair: fixturePair({ strongTrust: () => trusted }),
    observability: { record() {} }, defaultProjectId: f.project.id, ready: () => ({ mode: 'full', blockers: [] }) })
  const originalFetch = globalThis.fetch
  t.after(async () => { globalThis.fetch = originalFetch; await app.close() })
  const path = '/api/v1/config/model-catalogs/catalog_fixture'
  const read = async () => (await app.inject({ url: path })).json().data
  const refresh = () => app.inject({ method: 'POST', url: `${path}/refresh`, payload: {} })
  globalThis.fetch = async () => Response.json({ data: [{ id: 'model-b' }, { id: 'model-a' }] })
  const first = await refresh()
  assert.equal(first.statusCode, 200, first.body)
  assert.deepEqual(first.json().data.model_ids, ['model-a', 'model-b'])
  assert.equal((await read()).configuration_changed, false)
  globalThis.fetch = async () => new Response(null, { status: 503 })
  assert.equal((await refresh()).statusCode, 502)
  assert.deepEqual((await read()).model_ids, ['model-a', 'model-b'])
  globalThis.fetch = async () => { trusted = false; return Response.json({ data: [{ id: 'other' }] }) }
  assert.equal((await refresh()).statusCode, 403)
  trusted = true
  config.current.digest = 'fixture-config-v2'
  const saved = await read()
  assert.equal(saved.configuration_changed, true)
  assert.deepEqual(saved.model_ids, ['model-a', 'model-b'])
})

test('new Sessions snapshot default or explicit initial instructions and replay the original choice', async t => {
  const f = await fixture(t)
  f.config.roles.agent.capabilities = []
  f.config.userPrompts = { initial: { version: 1, content: 'Configured initial instruction' } }
  const app = createHarnessServer({ store: f.store, config: { current: { config: f.config } },
    pair: fixturePair(), observability: { record() {} }, models: { resolve: () => ({ profile: f.profile, contextWindowTokens: 100000 }) },
    defaultProjectId: f.project.id, runtime: () => ({ async ensureSkills() {}, registry: { list: () => [] } }), ready: () => ({ mode: 'full', blockers: [] }) })
  t.after(() => app.close())
  const url = `/api/v1/tasks/${f.agent.task_id}/sessions`
  const post = (key, payload) => app.inject({ method: 'POST', url, headers: { 'idempotency-key': key }, payload })
  const create = async (key, payload) => {
    const response = await post(key, payload)
    assert.equal(response.statusCode, 201, response.body)
    return response.json().data
  }
  const messages = agent => f.store.contextSource(f.project.id, agent.id).items.filter(item => item.metadata?.purpose === 'initial_prompt')
  const first = await create('initial-default', { title: 'default' })
  assert.equal(messages(first.agent)[0].content, 'Configured initial instruction')
  assert.equal(messages(first.agent)[0].metadata.prompt_version, 1)
  assert.equal(messages(first.agent)[0].metadata.prompt_source, 'config')
  f.config.userPrompts.initial = { version: 2, content: 'Updated initial instruction' }
  const replay = await create('initial-default', { title: 'default' })
  assert.equal(replay.agent.id, first.agent.id)
  assert.equal(messages(replay.agent)[0].content, 'Configured initial instruction')
  const custom = await create('initial-custom', { title: 'custom', initial_prompt: 'Explicit instruction' })
  assert.equal(messages(custom.agent)[0].content, 'Explicit instruction')
  assert.equal(messages(custom.agent)[0].metadata.prompt_source, 'request')
  const disabled = await create('initial-empty', { title: 'empty', initial_prompt: '' })
  assert.equal(messages(disabled.agent).length, 0)
})

test('HTTP idempotent Calls keep their DTO, recheck trust, and bind Session/Subagent parameters', async t => {
  const f = await fixture(t)
  f.config.roles.agent.capabilities = []
  f.config.roles.subagent.capabilities = []
  const agents = f.runtime(async function* () { yield { type: 'text', text: 'done' }; yield { type: 'end', reason: 'stop' } })
  let trusted = true, dispatches = 0
  const app = createHarnessServer({ store: f.store, config: { current: { config: f.config } },
    pair: fixturePair({ strongTrust: () => trusted }), observability: { record() {} },
    models: { resolve: () => ({ profile: f.profile, contextWindowTokens: 100000 }) },
    defaultProjectId: f.project.id, runtime: () => ({ agents, async ensureSkills() {}, registry: { list: () => [], effect: () => 'read_only' }, calls: { dispatch() { dispatches++ } } }),
    ready: () => ({ mode: 'full', blockers: [] }) })
  t.after(async () => { await app.close(); await agents.close() })
  const post = (url, key, payload) => app.inject({ method: 'POST', url, headers: { 'idempotency-key': key }, payload })
  const unbound = { capability_id: 'echo', workspace_id: f.store.defaultWorkspace(f.project.id).id, arguments: { value: 1 } }
  assert.equal((await post('/api/v1/calls', 'unbound', unbound)).statusCode, 400)
  const input = { ...unbound, agent_id: f.agent.id }
  const first = await post('/api/v1/calls', 'call', input)
  assert.equal(first.statusCode, 202, first.body)
  const replay = await post('/api/v1/calls', 'call', input)
  assert.deepEqual(replay.json().data, first.json().data)
  assert.equal(dispatches, 1)
  assert.equal((await post('/api/v1/calls', 'call', { ...input, arguments: { value: 2 } })).statusCode, 409)
  trusted = false
  assert.equal((await post('/api/v1/calls', 'call', input)).statusCode, 403)
  trusted = true
  const sessionUrl = `/api/v1/tasks/${f.agent.task_id}/sessions`
  const session = await post(sessionUrl, 'session', { title: 'session', agent_name: 'one' })
  assert.equal(session.statusCode, 201, session.body)
  assert.equal((await post(sessionUrl, 'session', { title: 'session', agent_name: 'two' })).statusCode, 409)
  const subUrl = `/api/v1/agents/${f.agent.id}/subagents`
  const child = { name: 'child', fork_context: 'none', initial_prompt: 'one' }
  const created = await post(subUrl, 'child', child)
  assert.equal(created.statusCode, 201, created.body)
  assert.equal((await post(subUrl, 'child', { ...child, fork_context: 'full' })).statusCode, 409)
  assert.equal((await post(subUrl, 'child', { ...child, initial_prompt: 'two' })).statusCode, 409)
})

test('Run projection preserves boolean initial-step state and OpenAPI accepts actual envelopes', async t => {
  const f = await fixture(t)
  const queued = f.store.enqueueMessage(f.project.id, f.agent.id, 'go')
  f.db.prepare('UPDATE runs SET initial_step_pending = 1 WHERE id = ?').run(queued.run.id)
  assert.equal(f.store.runDetail(f.project.id, queued.run.id).run.initial_step_pending, true)
  const app = createHarnessServer({ store: f.store, config: { current: { config: f.config } },
    pair: fixturePair(), observability: { record() {} },
    defaultProjectId: f.project.id, runtime: () => ({}), ready: () => ({ mode: 'full', blockers: [] }) })
  t.after(() => app.close())
  const spec = (await app.inject({ url: '/api/v1/openapi.json' })).json()
  const schemas = spec.components.schemas
  const shell = spec.paths['/api/v1/projects/{project_id}/workspaces/{workspace_id}/shells'].get.responses['200']
    .content['application/json'].schema.properties.data.properties.shells.items
  assert.deepEqual(shell.required, ['kind', 'executable'])
  assert.ok(shell.properties.kind.enum.includes('custom'))
  const { Ajv } = await import('ajv')
  const ajv = new Ajv({ strict: false })
  const ok = ajv.compile(schemas.Success), error = ajv.compile(schemas.Error)
  assert.equal(ok((await app.inject({ url: '/api/v1/projects' })).json()), true, JSON.stringify(ok.errors))
  assert.equal(error((await app.inject({ url: '/api/v1/absent' })).json()), true, JSON.stringify(error.errors))
})

test('different Project Skills preserve ready/SSE/Snapshot global digest compatibility', async t => {
  const f = await fixture(t)
  const { mkdir, writeFile } = await import('node:fs/promises')
  const { ProjectRuntimes } = await import('../src/runtime/projects.ts')
  const root = f.store.listWorkspaces(f.project.id)[0].paths[0]
  const otherRoot = join(root, 'other')
  await mkdir(join(otherRoot, 'skills', 'local'), { recursive: true })
  const skill = join(otherRoot, 'skills', 'local', 'SKILL.md')
  await writeFile(skill, '# Local\nonly in the other Project')
  const other = f.store.createProject('other', [otherRoot])
  const config = { current: { config: f.config, digest: 'config', metadataRevision: 0 } }
  const runtimes = new ProjectRuntimes(f.store, config, new Scheduler(f.config.concurrency), {}, {}, {}, [], adapterTarget('node'), f.events, f.project.id, () => true)
  const pair = fixturePair({ pairDigest: 'pair' })
  const app = createHarnessServer({ store: f.store, config, pair, events: f.events, observability: { record() {} },
    defaultProjectId: f.project.id, runtime: id => runtimes.get(id), ready: () => ({ mode: 'full', blockers: [] }) })
  const controller = new AbortController()
  try {
    const base = runtimes.get(f.project.id), selected = runtimes.get(other.id)
    assert.equal(base.contractDigest(), selected.contractDigest())
    assert.notEqual(base.capabilitiesDigest(), selected.capabilitiesDigest())
    const ready = (await app.inject({ url: '/health/ready' })).json().data
    const snapshot = (await app.inject({ url: '/api/v1/snapshot', headers: { 'x-lens-project-id': other.id } })).json().data
    const address = await app.listen({ host: '127.0.0.1', port: 0 })
    const response = await globalThis.fetch(`${address}/api/v1/events`, { headers: { 'x-lens-project-id': other.id }, signal: controller.signal })
    const reader = response.body.getReader()
    const first = new globalThis.TextDecoder().decode((await reader.read()).value)
    const handshake = JSON.parse(first.split('\n').find(line => line.startsWith('data:')).slice(5))
    assert.equal(handshake.code, 'subscription.ready')
    assert.equal(handshake.runtime_contract_digest, ready.runtime_contract_digest)
    assert.equal(snapshot.runtime_contract_digest, ready.runtime_contract_digest)
    assert.equal(handshake.project_capabilities_digest, selected.capabilitiesDigest())
    const localBefore = selected.capabilitiesDigest()
    await writeFile(skill, '# Local\nupdated local instructions')
    selected.refreshSkills()
    const changed = new globalThis.TextDecoder().decode((await reader.read()).value)
    const notice = JSON.parse(changed.split('\n').find(line => line.startsWith('data:')).slice(5))
    assert.equal(notice.code, 'snapshot_required')
    assert.equal(notice.project_id, other.id)
    assert.notEqual(notice.project_capabilities_digest, localBefore)
    assert.equal(selected.contractDigest(), ready.runtime_contract_digest)
    controller.abort()
  } finally { controller.abort(); await app.close(); await runtimes.close() }
})

for (const nextFails of [false, true]) test(`new input after the final model attempt starts gets a fresh Run (next fails: ${nextFails})`, async t => {
  const f = await fixture(t)
  f.config.roles.agent.providerRouting = { retryMaxAttempts: 1, fallback: [] }
  f.turn('completed history', ['finished tool result'])
  const oldCalls = f.db.prepare('SELECT * FROM calls').all()
  const requests = []
  let runtime
  runtime = f.runtime(async function* (request) {
    requests.push(request)
    if (requests.length === 1) {
      f.store.enqueueMessage(f.project.id, f.agent.id, 'new instruction')
      runtime.wake(f.project.id, f.agent.id)
      throw new Error('final provider attempt failed')
    }
    if (nextFails) throw new Error('new request also failed')
    yield { type: 'text', text: 'done' }; yield { type: 'end', reason: 'stop' }
  })
  try {
    const first = f.store.enqueueMessage(f.project.id, f.agent.id, 'first instruction')
    runtime.wake(f.project.id, f.agent.id)
    await until(() => requests.length === 2 && f.db.prepare("SELECT COUNT(*) AS n FROM runs WHERE state != 'TERMINAL'").get().n === 0)
    assert.equal(f.store.getRun(f.project.id, first.run.id).outcome, 'failed')
    assert.ok(requests[1].messages.some(message => message.content === 'new instruction'))
    assert.equal(f.store.listPending(f.project.id, f.agent.id, { limit: 100 }).items.length, 0)
    assert.deepEqual(f.db.prepare('SELECT * FROM calls').all(), oldCalls)
    await delay(30)
    assert.equal(requests.length, 2, 'failure without further input must stop')
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM runs').get().n, 3)
  } finally { await runtime.close() }
})

test('a cancelled Run with queued input is not automatically restarted', async t => {
  const f = await fixture(t)
  f.store.enqueueMessage(f.project.id, f.agent.id, 'first')
  const current = f.store.claimRun(f.project.id, f.agent.id)
  f.store.consumePendingForStep(f.project.id, current.step.id)
  f.store.enqueueMessage(f.project.id, f.agent.id, 'queued before cancellation')
  f.store.finishStep(f.project.id, current.step.id, 'cancelled', 'USER_CANCELLED')
  assert.equal(f.store.claimRun(f.project.id, f.agent.id), null)
  assert.equal(f.store.listPending(f.project.id, f.agent.id, { limit: 100 }).items.length, 1)
})

test('idle eviction removes the old runtime before asynchronous cleanup', async t => {
  const f = await fixture(t)
  const { ProjectRuntimes } = await import('../src/runtime/projects.ts')
  let requests = 0
  const models = { resolve: () => ({ profile: f.profile, contextWindowTokens: 100000 }), async *stream() {
    requests++
    yield { type: 'text', text: 'done' }
    yield { type: 'end', reason: 'stop' }
  } }
  const runtimes = new ProjectRuntimes(f.store, { current: { config: f.config, digest: 'test' } }, new Scheduler(f.config.concurrency), {}, models, {}, [], adapterTarget('node'), f.events, 'another-project')
  const old = runtimes.get(f.project.id)
  const memory = old.agents.store.programState(f.project.id, f.agent.id)
  memory.set('key', '42')
  assert.equal(f.store.programState(f.project.id, f.createAgent().id).has('key'), false)
  const close = old.agents.close.bind(old.agents)
  let release, entered
  const blocked = new Promise(resolve => { release = resolve })
  const closing = new Promise(resolve => { entered = resolve })
  old.agents.close = async () => { await close(); entered(); await blocked }
  try {
    runtimes.startIdleEviction(20)
    await closing
    const fresh = runtimes.get(f.project.id)
    assert.notEqual(fresh, old)
    assert.equal(fresh.agents.store.programState(f.project.id, f.agent.id).get('key'), '42')
    // Prevent a second idle eviction while the old close finishes.
    const queued = f.store.enqueueMessage(f.project.id, f.agent.id, 'new input')
    release()
    await delay(40)
    assert.equal(runtimes.get(f.project.id), fresh)
    fresh.agents.wake(f.project.id, f.agent.id)
    await until(() => f.store.getRun(f.project.id, queued.run.id).state === 'TERMINAL')
    assert.equal(requests, 1)
  } finally { release(); await runtimes.close() }
})


test('file history OpenAPI describes optional bounded content previews', async t => {
  const f = await fixture(t)
  const app = createHarnessServer({ store: f.store, config: { current: { config: f.config } },
    pair: fixturePair(), observability: { record() {} },
    defaultProjectId: f.project.id, runtime: () => ({}), ready: () => ({ mode: 'full', blockers: [] }) })
  t.after(() => app.close())
  const operation = (await app.inject({ url: '/api/v1/openapi.json' })).json().paths['/api/v1/calls/file-history'].post
  const { Ajv } = await import('ajv')
  const ajv = new Ajv({ strict: false })
  const request = ajv.compile(operation.requestBody.content['application/json'].schema)
  assert.equal(request({ call_ids: ['call'] }), true)
  assert.equal(request({ call_ids: ['call'], preview_path: '' }), false)
  const response = ajv.compile(operation.responses['200'].content['application/json'].schema)
  const data = { calls: [] }
  assert.equal(response({ data, correlation_id: 'request' }), true, JSON.stringify(response.errors))
  assert.equal(response({ data: { ...data, preview: null }, correlation_id: 'request' }), true)
  const preview = { path: 'file', before_hash: 'hash', after_hash: '', before_text: '', after_text: '',
    before_exists: true, after_exists: false, binary: false, truncated: false }
  assert.equal(response({ data: { ...data, preview }, correlation_id: 'request' }), true, JSON.stringify(response.errors))
  delete preview.after_exists
  assert.equal(response({ data: { ...data, preview }, correlation_id: 'request' }), false)
})

test('removed broadcast endpoint is absent from HTTP and OpenAPI without sending messages', async t => {
  const f = await fixture(t)
  const child = childAgent(f)
  const revision = f.store.stateRevision()
  const pending = f.store.listPending(f.project.id, child.id, { limit: 100 })
  const app = createHarnessServer({ store: f.store, config: { current: { config: f.config } },
    pair: fixturePair(), observability: { record() {} },
    defaultProjectId: f.project.id, runtime: () => ({}), ready: () => ({ mode: 'full', blockers: [] }) })
  try {
    const spec = (await app.inject({ url: '/api/v1/openapi.json' })).json()
    assert.equal(spec.paths['/api/v1/agents/{agent_id}/subagent-broadcasts'], undefined)
    const response = await app.inject({ method: 'POST', url: `/api/v1/agents/${f.agent.id}/subagent-broadcasts`,
      headers: { 'idempotency-key': 'removed-broadcast' }, payload: { message: 'must not be delivered' } })
    assert.equal(response.statusCode, 404)
    assert.equal(f.store.stateRevision(), revision)
    assert.deepEqual(f.store.listPending(f.project.id, child.id, { limit: 100 }), pending)
  } finally { await app.close() }
})

test('projection reset HTTP and OpenAPI accept only implemented stages', async t => {
  const f = await fixture(t)
  const app = createHarnessServer({ store: f.store, config: { current: { config: f.config } },
    pair: fixturePair(), observability: { record() {} },
    defaultProjectId: f.project.id, runtime: () => ({}), ready: () => ({ mode: 'full', blockers: [] }) })
  try {
    const path = '/api/v1/agents/{agent_id}/context/projection/reset'
    const spec = (await app.inject({ url: '/api/v1/openapi.json' })).json()
    assert.deepEqual(spec.paths[path].post.requestBody.content['application/json'].schema.properties.stages.items.enum, ['snip'])
    for (const stages of [['snip'], undefined, ['microcompact'], ['context_collapse'], ['tool_result_budget']]) {
      const revision = f.store.getAgent(f.project.id, f.agent.id).context_revision
      const response = await app.inject({ method: 'POST', url: `/api/v1/agents/${f.agent.id}/context/projection/reset`,
        payload: { expected_context_revision: revision, ...(stages === undefined ? {} : { stages }) } })
      assert.equal(response.statusCode, stages === undefined || stages[0] === 'snip' ? 200 : 400)
      if (response.statusCode === 400) {
        assert.equal(response.json().error.code, 'SCHEMA_INVALID')
        assert.equal(f.store.getAgent(f.project.id, f.agent.id).context_revision, revision)
      }
    }
  } finally { await app.close() }
})

test('unavailable Workspace retains the complete Skill catalog without failing new Runs', async t => {
  const f = await fixture(t)
  const { mkdir, writeFile, rename } = await import('node:fs/promises')
  const { ProjectRuntimes } = await import('../src/runtime/projects.ts')
  const root = f.store.listWorkspaces(f.project.id)[0].paths[0]
  const workspace = join(root, 'skill-workspace'), offline = join(root, 'offline-workspace')
  await mkdir(join(workspace, 'skills', 'fixture'), { recursive: true })
  await writeFile(join(workspace, 'skills', 'fixture', 'SKILL.md'), '# Fixture\noriginal instructions')
  f.store.createWorkspace(f.project.id, 'skills', [workspace], false)
  let requests = 0
  const models = { resolve: () => ({ profile: f.profile, contextWindowTokens: 100000 }), async *stream() {
    requests++
    yield { type: 'text', text: 'done' }; yield { type: 'end', reason: 'stop' }
  } }
  const notices = []
  const emit = f.events.emit.bind(f.events)
  f.events.emit = (...args) => { if (args[2] === 'runtime.notice') notices.push(args[3]); emit(...args) }
  const runtimes = new ProjectRuntimes(f.store, { current: { config: f.config, digest: 'test' } }, new Scheduler(f.config.concurrency), {}, models, {}, [], adapterTarget('node'), f.events, f.project.id, () => true)
  try {
    const runtime = runtimes.get(f.project.id)
    const before = runtime.capabilitiesDigest(), definitions = runtime.registry.list()
    assert.ok(definitions.some(entry => entry.id === 'skill:fixture'))
    await rename(workspace, offline)
    runtime.refreshSkills()
    assert.deepEqual(runtime.registry.list(), definitions)
    assert.equal(runtime.capabilitiesDigest(), before)
    assert.ok(notices.some(notice => notice.code === 'skill_refresh_failed'))
    const queued = f.store.enqueueMessage(f.project.id, f.agent.id, 'go')
    runtime.agents.wake(f.project.id, f.agent.id)
    await until(() => f.store.getRun(f.project.id, queued.run.id).state === 'TERMINAL')
    assert.equal(requests, 1)
    await rename(offline, workspace)
    await writeFile(join(workspace, 'skills', 'fixture', 'SKILL.md'), '# Fixture\nupdated instructions')
    runtime.refreshSkills()
    assert.notEqual(runtime.capabilitiesDigest(), before)
    assert.ok(notices.some(notice => notice.code === 'snapshot_required'))
    assert.ok(runtime.registry.list().find(entry => entry.id === 'skill:fixture').promptText.includes('updated instructions'))
  } finally { await runtimes.close() }
})


test('Project Skill HTTP settings enforce revision and project permissions during refresh failure', async t => {
  const f = await fixture(t)
  const { mkdir, writeFile, rename } = await import('node:fs/promises')
  const { ProjectRuntimes } = await import('../src/runtime/projects.ts')
  const root = f.store.listWorkspaces(f.project.id)[0].paths[0]
  const workspace = join(root, 'skill-workspace'), offline = join(root, 'offline-workspace')
  await mkdir(join(workspace, 'skills', 'fixture'), { recursive: true })
  await writeFile(join(workspace, 'skills', 'fixture', 'SKILL.md'), '# Fixture\nfixture instructions')
  f.store.createWorkspace(f.project.id, 'skills', [workspace], false)
  const other = f.store.createProject('other skills', [root])
  const config = { current: { config: f.config, digest: 'test' } }
  const models = { resolve: () => ({ profile: f.profile, contextWindowTokens: 100000 }) }
  const runtimes = new ProjectRuntimes(f.store, config, new Scheduler(f.config.concurrency), {}, models, {}, [], adapterTarget('node'), f.events, f.project.id, () => true)
  const dependencies = { store: f.store, config, events: f.events, models, observability: { record() {} },
    defaultProjectId: f.project.id, runtime: id => runtimes.get(id), ready: () => ({ mode: 'full', blockers: [] }) }
  const app = createHarnessServer({ ...dependencies, pair: fixturePair() })
  const reader = createHarnessServer({ ...dependencies, pair: fixturePair({ permissions: ['project.read'], projectIds: [f.project.id] }) })
  try {
    const url = `/api/v1/projects/${f.project.id}/skills`
    const initial = await app.inject({ url })
    assert.equal(initial.statusCode, 200, initial.body)
    const first = initial.json().data
    assert.deepEqual(first.disabled_skill_ids, [])
    assert.ok(first.skills.some(skill => skill.capability_id === 'skill:fixture'))
    f.store.replaceCapabilities(f.project.id, f.agent.id, { skill: 'read_only', 'skill:fixture': 'read_only' }, ['skill:fixture'])
    runtimes.get(f.project.id).context.prepare(f.project.id, f.agent.id, f.config, 100000, f.profile)
    f.turn('History survives disabling')
    const denied = await reader.inject({ method: 'PUT', url, payload: { disabled_skill_ids: ['skill:fixture'], expected_project_revision: first.project_revision } })
    assert.equal(denied.statusCode, 403)
    assert.equal((await reader.inject({ url: `/api/v1/projects/${other.id}/skills` })).statusCode, 403)
    await rename(workspace, offline)
    const updated = await app.inject({ method: 'PUT', url, payload: { disabled_skill_ids: ['skill:fixture', 'skill:missing'], expected_project_revision: first.project_revision } })
    assert.equal(updated.statusCode, 200, updated.body)
    assert.deepEqual(updated.json().data.disabled_skill_ids, ['skill:fixture', 'skill:missing'])
    assert.equal(runtimes.get(f.project.id).registry.list().some(skill => skill.id === 'skill:fixture'), false)
    assert.deepEqual(f.store.disabledSkills(other.id), [])
    f.config.roles.agent.capabilities = ['skill:fixture']
    const created = await app.inject({ method: 'POST', url: `/api/v1/tasks/${f.agent.task_id}/agents`, payload: { name: 'new agent' } })
    assert.equal(created.statusCode, 201, created.body)
    assert.equal(f.store.listCapabilities(f.project.id, created.json().data.agent_id).some(item => item.capability_id === 'skill:fixture'), false)
    const source = f.store.contextSource(f.project.id, f.agent.id)
    const fork = f.store.createContextFork(f.project.id, f.agent.id, {
      throughTurnGroupId: source.items.find(item => item.role === 'user').turn_group_id,
      expectedContextRevision: f.store.getAgent(f.project.id, f.agent.id).context_revision,
      name: 'fork', model: 'openai/gpt-5', modelReasoningEffort: 'none'
    })
    assert.equal(f.store.listCapabilities(f.project.id, fork.id).some(item => item.capability_id === 'skill:fixture'), false)
    assert.equal(f.store.contextSource(f.project.id, fork.id).items.some(item => String(item.content).includes('fixture instructions')), false)
    const conflict = await app.inject({ method: 'PUT', url, payload: { disabled_skill_ids: [], expected_project_revision: first.project_revision } })
    assert.equal(conflict.statusCode, 409)
    assert.deepEqual((await app.inject({ url })).json().data.disabled_skill_ids, ['skill:fixture', 'skill:missing'])
  } finally { await app.close(); await reader.close(); await runtimes.close() }
})

test('Agents, subagents and forks inherit current Project Workspaces without a binding', async t => {
  const f = await fixture(t)
  const original = f.store.defaultWorkspace(f.project.id)
  const second = f.store.createWorkspace(f.project.id, 'second', [join(original.paths[0], 'second')], true)
  assert.equal(f.store.defaultWorkspace(f.project.id).id, second.id)
  f.turn('a completed turn')
  const source = f.store.contextSource(f.project.id, f.agent.id)
  const child = childAgent(f)
  const fork = f.store.createContextFork(f.project.id, f.agent.id, {
    throughTurnGroupId: source.items.find(item => !item.locked).turn_group_id,
    expectedContextRevision: f.store.getAgent(f.project.id, f.agent.id).context_revision,
    name: 'fork', model: 'openai/gpt-5', modelReasoningEffort: 'none'
  })
  for (const agent of [f.agent, child, fork]) {
    assert.equal(Object.hasOwn(agent, 'workspace_id'), false)
    assert.deepEqual(f.store.contextSource(f.project.id, agent.id).workspaces.map(w => w.id), [second.id, original.id])
  }
  const capture = () => f.context.captureForStep(f.project.id, f.agent.id).items.filter(item => item.metadata?.purpose === 'runtime_context')
  const [hints] = capture()
  assert.deepEqual(JSON.parse(hints.content.split('\n')[1])['workspace.current'][0].paths, second.paths)
  assert.deepEqual(capture().map(item => item.id), [hints.id], 'unchanged environment is retained once')
  assert.deepEqual(f.store.taskDetail(f.project.id, f.agent.task_id).task.workspace_ids, [second.id, original.id])
  f.store.deleteWorkspace(f.project.id, original.id, original.revision)
  assert.equal(f.store.listWorkspaces(f.project.id).length, 1, 'Agents do not pin a former default')
  await f.reopen()
  assert.equal(Object.hasOwn(f.store.getAgent(f.project.id, f.agent.id), 'workspace_id'), false)
  assert.equal(f.store.defaultWorkspace(f.project.id).id, second.id)
})

test('Agent and Session HTTP contracts reject Workspace bindings and create without them', async t => {
  const f = await fixture(t)
  f.config.roles.agent.capabilities = []
  const app = createHarnessServer({ store: f.store, config: { current: { config: f.config } },
    models: { resolve: () => ({}) },
    pair: fixturePair(), observability: { record() {} },
    defaultProjectId: f.project.id, runtime: () => ({ async ensureSkills() {}, registry: { list: () => [] } }), ready: () => ({ mode: 'full', blockers: [] }) })
  t.after(() => app.close())
  for (const [url, payload] of [
    [`/api/v1/tasks/${f.agent.task_id}/agents`, { name: 'root' }],
    [`/api/v1/sessions/${f.agent.session_id}/agents`, { name: 'root' }],
    [`/api/v1/tasks/${f.agent.task_id}/sessions`, { title: 'new session' }]
  ]) {
    const invalid = await app.inject({ method: 'POST', url, payload: { ...payload, workspace_id: f.store.defaultWorkspace(f.project.id).id } })
    assert.equal(invalid.statusCode, 400, invalid.body)
    const created = await app.inject({ method: 'POST', url, payload, headers: { 'idempotency-key': 'workspace-inheritance' } })
    assert.equal(created.statusCode, 201, created.body)
    const agent = created.json().data.agent ?? created.json().data
    assert.equal(Object.hasOwn(agent, 'workspace_id'), false)
    assert.equal(agent.project_id, f.project.id)
  }
})

test('revocation covers detached tools after their Run ends and preserves other principals', async t => {
  const f = await fixture(t)
  const { ProjectRuntimes } = await import('../src/runtime/projects.ts')
  const runtimes = new ProjectRuntimes(f.store, { current: { config: f.config } }, new Scheduler(f.config.concurrency),
    {}, {}, {}, [], adapterTarget('node'), f.events, f.project.id)
  const { calls } = runtimes.get(f.project.id)
  const start = async (clientId, detach) => {
    const authorization = { clientId, authEpoch: 1, policyRevision: 1, permissions: ['project.read','run.start'], projectIds: ['*'] }
    f.store.enqueueMessage(f.project.id, f.agent.id, 'run', undefined, { clientId, key: clientId, operation: 'message', digest: 'test', authorization })
    const { step } = f.store.claimRun(f.project.id, f.agent.id)
    f.store.consumePendingForStep(f.project.id, step.id)
    const call = f.store.createCall(f.project.id, { workspaceId: f.store.defaultWorkspace(f.project.id).id, agentId: f.agent.id, stepId: step.id,
      source: 'llm', capabilityId: 'sleep_milliseconds', arguments: { milliseconds: 30000 }, effect: 'read_only', state: 'QUEUED' })
    calls.dispatch(f.project.id, call.id)
    await until(() => f.store.getCall(f.project.id, call.id).state === 'RUNNING')
    if (detach) {
      f.store.detachCall(f.project.id, call.id)
      f.store.finishStep(f.project.id, step.id, 'success')
    }
    return call.id
  }
  try {
    const first = await start('first', true)
    const second = await start('second', false)
    runtimes.revokeClient('second')
    assert.equal(f.store.getCall(f.project.id, second).outcome, 'cancelled')
    assert.equal(f.store.getCall(f.project.id, first).state, 'RUNNING')
    runtimes.revokeClient('first')
    assert.equal(f.store.getCall(f.project.id, first).outcome, 'cancelled')
    assert.deepEqual(f.store.authorityTargets('first'), { agents: [], calls: [] })
  } finally { await runtimes.close() }
})

test('Agent state survives rejected deletion but is cleared on committed Task purge', async t => {
  const f = await fixture(t)
  const memory = f.store.programState(f.project.id, f.agent.id)
  memory.set('key', '42')
  const task = f.store.getTask(f.project.id, f.agent.task_id)
  assert.throws(() => f.store.deleteTask(f.project.id, task.id, task.revision, ''), { code: 'TASK_NOT_ARCHIVED' })
  assert.equal(memory.get('key'), '42')
  const archived = f.store.archiveTask(f.project.id, task.id, task.revision, true)
  f.store.deleteTask(f.project.id, task.id, archived.revision, '')
  assert.equal(memory.size, 0)
})
