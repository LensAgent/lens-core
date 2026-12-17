import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parse } from 'jsonc-parser'
import { ConfigRuntime } from '../src/config/runtime.ts'
import { openDatabase } from '../src/store/database.ts'
import { Store } from '../src/store/store.ts'
import { EventBus } from '../src/runtime/events.ts'
import { ContextEngine } from '../src/runtime/context.ts'
import { CapabilityRegistry } from '../src/runtime/capabilities.ts'
import { KernelAdapter, kernelCapabilities } from '../src/runtime/kernel-capabilities.ts'
import { adapterTarget } from '../src/runtime/manifests.ts'
import { resolveProfile } from '../src/runtime/profile.ts'

const { AbortController, URL, structuredClone } = globalThis
const baseline = parse(await readFile(new URL('../config/lens.example.jsonc', import.meta.url), 'utf8'))

const authority = (projectIds, clientId = 'client-a') => ({ clientId, authEpoch: 1, policyRevision: 1,
  permissions: ['project.read', 'project.write', 'run.start'], projectIds })
const ingress = (authorization, key) => ({ clientId: authorization.clientId, key, operation: 'message', digest: key, authorization })

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'lens-agent-messages-'))
  let db = openDatabase(directory, 'test.db')
  const events = new EventBus('test', { maxBufferedEvents: 100, maxBufferedBytes: 1000000 }, () => 0)
  let store = new Store(db, events, undefined, undefined, { intervalMs: 0 })
  const wakes = []
  const registry = new CapabilityRegistry(adapterTarget('node'))
  const adapter = new KernelAdapter(store, registry, {}, (projectId, agentId) => wakes.push({ projectId, agentId }),
    async () => ({}), async () => ({}))
  for (const capability of kernelCapabilities(adapter)) registry.register(capability)
  const context = new ContextEngine(store, registry)
  const config = structuredClone(baseline)
  const profile = resolveProfile(config)
  const createScope = (name, parentScope) => {
    const project = parentScope?.project ?? store.createProject(name, [directory])
    const workspace = store.listWorkspaces(project.id)[0]
    const task = parentScope?.task ?? store.createTask(project.id, name)
    const session = store.createSession(project.id, task.id, name)
    return { project, workspace, task, session }
  }
  const createAgent = (scope, name, parent) => store.createAgent(scope.project.id, {
    taskId: scope.task.id, sessionId: scope.session.id, name,
    ...(parent === undefined ? {} : { parentAgentId: parent.id }),
    model: 'openai/gpt-5', modelReasoningEffort: 'none', policyPreset: 'Read', capabilities: {}, loadedCapabilities: []
  })
  const scope = createScope('source')
  const source = createAgent(scope, 'root')
  const invoke = async (capabilityId, args, sender = source, senderScope = scope) => (await registry.execute({
    projectId: senderScope.project.id, agentId: sender.id, capabilityId, arguments: args,
    signal: new AbortController().signal
  })).content
  const send = (agentIds, content = 'agent update', sender = source, senderScope = scope) =>
    invoke('agents_send_messages', { agent_ids: agentIds, content }, sender, senderScope)
  const start = (agent, owner = scope) => {
    store.enqueueMessage(owner.project.id, agent.id, 'begin work')
    const claimed = store.claimRun(owner.project.id, agent.id)
    assert.ok(claimed)
    store.consumePendingForStep(owner.project.id, claimed.step.id)
    return claimed
  }
  t.after(async () => { events.close(); await store.close(); await rm(directory, { recursive: true, force: true }) })
  return { get db() { return db }, events, get store() { return store }, wakes, registry, context, config, profile,
    scope, source, createScope, createAgent, invoke, send, start,
    async reopen() {
      await store.close()
      db = openDatabase(directory, 'test.db')
      store = new Store(db, events, undefined, undefined, { intervalMs: 0 })
    }
  }
}

test('opening an existing database removes retired language server assignments and loads', async t => {
  const f = await fixture(t)
  const { project } = f.scope
  f.store.replaceCapabilities(project.id, f.source.id,
    { lsp_request: 'ask', read_file: 'read_only' }, ['lsp_request', 'read_file'])
  await f.reopen()
  assert.deepEqual(f.store.listCapabilities(project.id, f.source.id),
    [{ capability_id: 'read_file', policy: 'read_only', loaded: true }])
  assert.deepEqual(f.db.pragma('foreign_key_check'), [])
})

test('version 15 terminal owners gain the session list once', async t => {
  const f = await fixture(t)
  f.store.replaceCapabilities(f.scope.project.id, f.source.id, { terminal_command_run: 'ask' }, [])
  f.db.pragma('user_version = 15')
  await f.reopen()
  const assigned = () => f.store.listCapabilities(f.scope.project.id, f.source.id).find(row => row.capability_id === 'list_terminal_sessions')
  assert.deepEqual(assigned(), { capability_id: 'list_terminal_sessions', policy: 'read_only', loaded: true })
  f.store.replaceCapabilities(f.scope.project.id, f.source.id, { terminal_command_run: 'ask' }, [])
  await f.reopen()
  assert.equal(assigned(), undefined)
})

test('wait tool renames preserve assigned policies, explicit native lists and loaded state', async t => {
  const config = structuredClone(baseline)
  config.roles.agent.capabilities = ['subagent_wait', 'wait_agent', 'wait_tool']
  config.localPtc = { timeoutMs: 3000, maxToolCalls: 8, nativeCapabilities: ['wait_agent', 'wait_tool'] }
  config.policyPresets.Write.capabilities = { wait_tool: 'ask', wait_agent: 'ask', wait_agents: 'read_only' }
  const parsed = new ConfigRuntime('.').parse(JSON.stringify(config))
  assert.deepEqual(parsed.roles.agent.capabilities, ['wait_agents', 'wait_tools'])
  assert.deepEqual(parsed.localPtc.nativeCapabilities, parsed.roles.agent.capabilities)
  assert.deepEqual(parsed.policyPresets.Write.capabilities, { wait_tools: 'ask', wait_agents: 'read_only' })
  const f = await fixture(t)
  f.store.replaceCapabilities(f.scope.project.id, f.source.id, { wait_tool: 'ask', wait_agent: 'read_only' }, ['wait_agent'])
  await f.reopen()
  assert.deepEqual(f.store.listCapabilities(f.scope.project.id, f.source.id), [
    { capability_id: 'wait_agents', policy: 'read_only', loaded: true },
    { capability_id: 'wait_tools', policy: 'ask', loaded: false }
  ])
})

test('legacy messaging configuration and persisted assignments migrate while retaining policies', async t => {
  const config = structuredClone(baseline)
  config.roles.agent.capabilities = ['subagent_message', 'subagent_broadcast']
  delete config.policyPresets.Write.capabilities.agents_send_messages
  config.policyPresets.Write.capabilities.subagent_message = 'ask'
  config.policyPresets.Write.capabilities.subagent_broadcast = 'full_access'
  const parsed = new ConfigRuntime('.').parse(JSON.stringify(config))
  assert.deepEqual(parsed.roles.agent.capabilities, ['agents_send_messages'])
  assert.equal(parsed.policyPresets.Write.capabilities.agents_send_messages, 'ask')
  assert.equal(parsed.policyPresets.Write.capabilities.subagent_message, undefined)
  assert.equal(parsed.policyPresets.Write.capabilities.subagent_broadcast, undefined)
  config.policyPresets.Write.capabilities.agents_send_messages = 'workspace_write'
  assert.equal(new ConfigRuntime('.').parse(JSON.stringify(config)).policyPresets.Write.capabilities.agents_send_messages, 'workspace_write')

  const f = await fixture(t)
  f.store.replaceCapabilities(f.scope.project.id, f.source.id,
    { subagent_message: 'ask', subagent_broadcast: 'full_access' }, ['subagent_message', 'subagent_broadcast'])
  const assignedAt = '2020-01-01T00:00:00.000Z'
  const loadedAt = '2020-01-02T00:00:00.000Z'
  f.db.prepare('UPDATE capability_assignments SET assigned_at = ? WHERE agent_id = ?').run(assignedAt, f.source.id)
  f.db.prepare('UPDATE capability_loads SET loaded_at = ? WHERE agent_id = ?').run(loadedAt, f.source.id)
  await f.reopen()
  assert.deepEqual(f.db.prepare('SELECT capability_id, policy, assigned_at FROM capability_assignments WHERE agent_id = ? ORDER BY capability_id').all(f.source.id), [
    { capability_id: 'agents_send_messages', policy: 'ask', assigned_at: assignedAt },
    { capability_id: 'list_agents', policy: 'read_only', assigned_at: assignedAt },
    { capability_id: 'list_sessions', policy: 'read_only', assigned_at: assignedAt }
  ])
  assert.deepEqual(f.db.prepare('SELECT capability_id, loaded_at FROM capability_loads WHERE agent_id = ? ORDER BY capability_id').all(f.source.id), [
    { capability_id: 'agents_send_messages', loaded_at: loadedAt },
    { capability_id: 'list_agents', loaded_at: assignedAt },
    { capability_id: 'list_sessions', loaded_at: assignedAt }
  ])
  f.store.replaceCapabilities(f.scope.project.id, f.source.id, { agents_send_messages: 'ask' }, ['agents_send_messages'])
  await f.reopen()
  assert.deepEqual(f.store.listCapabilities(f.scope.project.id, f.source.id), [
    { capability_id: 'agents_send_messages', policy: 'ask', loaded: true }
  ])
  for (const capabilityId of ['subagent_message', 'subagent_broadcast']) {
    await assert.rejects(f.invoke(capabilityId, {}), { code: 'CAPABILITY_NOT_FOUND' })
  }
})

test('agent messages support one or several explicit recipients and wake same-session parents and siblings', async t => {
  const f = await fixture(t)
  const child = f.createAgent(f.scope, 'child', f.source)
  const sibling = f.createAgent(f.scope, 'sibling', f.source)
  const result = await f.send([f.source.id, sibling.id], 'shared report', child)
  assert.deepEqual(result.deliveries.map(delivery => delivery.agent_id), [f.source.id, sibling.id])
  for (const delivery of result.deliveries) {
    assert.equal(delivery.session_id, f.scope.session.id)
    assert.equal(delivery.project_id, f.scope.project.id)
    assert.equal(delivery.wake_requested, true)
    const message = f.store.getMessage(delivery.project_id, delivery.message_id)
    assert.equal(message.source_agent_id, child.id)
    assert.equal(message.agent_id, delivery.agent_id)
    assert.equal(message.content, 'shared report')
    assert.equal(f.store.getRun(delivery.project_id, delivery.run_id).state, 'READY')
  }
  assert.deepEqual(f.wakes, [f.source.id, sibling.id].map(agentId => ({ projectId: f.scope.project.id, agentId })))
  const prepared = f.context.prepare(f.scope.project.id, sibling.id, f.config, 100000, f.profile)
  const received = prepared.messages.find(message => message.content.includes('shared report'))
  assert.ok(received?.content.includes(child.id))
  assert.ok(received.content.includes(f.scope.session.id))
  const single = await f.send([child.id], 'follow up')
  assert.equal(single.deliveries.length, 1)
  assert.equal(single.deliveries[0].agent_id, child.id)
  assert.equal(f.registry.find('subagent_message'), undefined)
  assert.equal(f.registry.find('subagent_broadcast'), undefined)
})

test('agent message batches reject malformed or invalid targets without partially sending', async t => {
  const f = await fixture(t)
  const target = f.createAgent(f.scope, 'target', f.source)
  const before = () => ({
    revision: f.store.stateRevision(),
    messages: f.db.prepare('SELECT COUNT(*) AS count FROM messages').get().count,
    pending: f.db.prepare('SELECT COUNT(*) AS count FROM pending_messages').get().count,
    runs: f.db.prepare('SELECT COUNT(*) AS count FROM runs').get().count
  })
  const initial = before()
  for (const ids of [[], [target.id, target.id], ['not-an-agent-id']]) {
    await assert.rejects(f.send(ids), { code: 'CAPABILITY_ARGUMENT_INVALID' })
    assert.deepEqual(before(), initial)
  }
  await assert.rejects(f.send([target.id, `agent_${randomUUID()}`]), { code: 'AGENT_NOT_FOUND' })
  assert.deepEqual(before(), initial)
  assert.deepEqual(f.wakes, [])
})

test('cross-session and cross-project messages wake idle recipients and reuse active Runs', async t => {
  const f = await fixture(t)
  for (const scope of [f.createScope('session', f.scope), f.createScope('project')]) {
    const target = f.createAgent(scope, 'recipient')
    const result = await f.send([target.id])
    assert.equal(result.deliveries[0].wake_requested, true)
    assert.deepEqual(f.wakes.at(-1), { projectId: scope.project.id, agentId: target.id })
    const active = f.store.claimRun(scope.project.id, target.id)
    for (const state of ['RUNNING', 'WAITING']) {
      f.store.setAgentState(scope.project.id, target.id, state)
      const receipt = await f.send([target.id], state)
      assert.equal(receipt.deliveries[0].run_id, active.run.id)
      assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM runs WHERE agent_id = ?').get(target.id).count, 1)
    }
  }
})

test('wait_agents returns all ready events and binds cursors to the authorized targets and filter', async t => {
  const f = await fixture(t)
  const other = f.createScope('remote')
  const a = f.createAgent(f.scope, 'a')
  const b = f.createAgent(other, 'b')
  const run = f.start(b, other)
  const args = { agent_ids: [a.id, b.id], timeout_ms: 1000, mode: 'all' }
  await f.send([f.source.id], 'first', a)
  await f.send([f.source.id], 'second', a)
  const wait = f.invoke('wait_agents', args)
  f.store.appendAssistantMessage(other.project.id, b.id, run.step.id, 'answer')
  f.store.finishStep(other.project.id, run.step.id, 'success')
  const { events, cursor, status } = await wait
  assert.equal(status, 'ready')
  assert.deepEqual(events.map(event => event.message.content).sort(), ['answer', 'first', 'second'])
  const next = await f.invoke('wait_agents', { ...args, cursor, timeout_ms: 5 })
  assert.equal(next.status, 'timeout')
  assert.deepEqual(next.events, [])
  let resumeCursor = cursor
  for (const timeout_ms of [0, -1, -42]) {
    const waiting = f.invoke('wait_agents', { ...args, cursor: resumeCursor, timeout_ms, mode: 'any' })
    await new Promise(resolve => globalThis.setTimeout(resolve, 10))
    await f.send([f.source.id], 'resume', a)
    const resumed = await waiting
    assert.equal(resumed.status, 'ready')
    resumeCursor = resumed.cursor
  }
  await assert.rejects(f.invoke('wait_agents', { ...args, wait_ms: 1 }), { code: 'CAPABILITY_ARGUMENT_INVALID' })
  await assert.rejects(f.invoke('wait_agents', { ...args, cursor, event: 'result' }), { code: 'INVALID_INPUT' })
  await assert.rejects(f.invoke('wait_agents', { ...args, cursor, agent_ids: [a.id] }), { code: 'INVALID_INPUT' })
  await assert.rejects(f.store.waitForAgents(f.scope.project.id, f.source.id, args, new AbortController().signal,
    authority([f.scope.project.id])), { code: 'PERMISSION_DENIED' })
  const detail = await f.invoke('list_agents', { session_id: other.session.id })
  assert.equal(detail.agents[0].last_result.text, 'answer')
  assert.equal(detail.agents[0].run_id, run.run.id)
  assert.equal(detail.agents[0].role, 'agent')
  assert.equal(detail.agents[0].model, b.model)
})

test('received model messages preserve the source agent and Session across Project boundaries', async t => {
  const f = await fixture(t)
  const scope = f.createScope('recipient project')
  const target = f.createAgent(scope, 'recipient')
  const active = f.start(target, scope)
  const result = await f.send([target.id], 'IDENTIFIABLE_AGENT_REPORT')
  f.store.consumePendingForStep(scope.project.id, active.step.id)
  const prepared = f.context.prepare(scope.project.id, target.id, f.config, 100000, f.profile)
  const message = prepared.messages.find(entry => entry.content.includes('IDENTIFIABLE_AGENT_REPORT'))
  assert.ok(message)
  assert.ok(message.content.includes(f.source.id))
  assert.ok(message.content.includes(f.scope.session.id))
  assert.equal(f.store.getMessage(scope.project.id, result.deliveries[0].message_id).source_agent_id, f.source.id)
  const pending = f.db.prepare('SELECT COUNT(*) AS count FROM pending_messages WHERE agent_id = ?').get(target.id).count
  assert.equal(pending, 0)
})

test('cross-project message notifications stay scoped to each recipient Project', async t => {
  const f = await fixture(t)
  const local = f.createAgent(f.scope, 'local child', f.source)
  const otherScope = f.createScope('other project')
  const remote = f.createAgent(otherScope, 'remote')
  f.start(remote, otherScope)
  const published = []
  const publish = f.events.publish.bind(f.events)
  t.mock.method(f.events, 'publish', change => { published.push(change); publish(change) })
  const result = await f.send([local.id, remote.id], 'one batch across two projects')
  assert.deepEqual(new Set(published.map(change => change.projectId)), new Set([f.scope.project.id, otherScope.project.id]))
  for (const delivery of result.deliveries) {
    const containing = published.filter(change => change.changes.some(entry => entry.id === delivery.message_id))
    assert.equal(containing.length, 1)
    assert.equal(containing[0].projectId, delivery.project_id)
  }
  for (const change of published) {
    assert.ok(change.changes.every(entry => entry.project_id === undefined || entry.project_id === change.projectId))
  }
  assert.deepEqual(f.wakes, [{ projectId: f.scope.project.id, agentId: local.id }, { projectId: otherScope.project.id, agentId: remote.id }])
  published.length = 0
  await f.send([remote.id], 'cross-project only')
  assert.ok(published.length > 0)
  assert.ok(published.every(change => change.projectId === otherScope.project.id))
})

test('list_agents returns a rooted tree for the current or a specified Session', async t => {
  const f = await fixture(t)
  const child = f.createAgent(f.scope, 'child', f.source)
  const grandchild = f.createAgent(f.scope, 'grandchild', child)
  const sibling = f.createAgent(f.scope, 'sibling', f.source)
  const anotherRoot = f.createAgent(f.scope, 'another root')
  const otherScope = f.createScope('other project')
  const otherRoot = f.createAgent(otherScope, 'other root')
  const otherChild = f.createAgent(otherScope, 'other child', otherRoot)
  const result = await f.invoke('list_agents', {})
  assert.equal(result.session_id, f.scope.session.id)
  assert.equal(result.project_id, f.scope.project.id)
  assert.equal(result.task_id, f.scope.task.id)
  assert.deepEqual(new Set(result.root_agent_ids), new Set([f.source.id, anotherRoot.id]))
  assert.deepEqual(new Set(result.agents.map(agent => agent.agent_id)), new Set([f.source.id, child.id, grandchild.id, sibling.id, anotherRoot.id]))
  for (const [agent, parent, depth] of [[f.source, null, 0], [child, f.source, 1], [grandchild, child, 2], [sibling, f.source, 1], [anotherRoot, null, 0]]) {
    const item = result.agents.find(entry => entry.agent_id === agent.id)
    assert.equal(item.name, agent.name)
    assert.equal(item.parent_agent_id, parent?.id ?? null)
    assert.equal(item.depth, depth)
    assert.equal(item.state, 'IDLE')
    if (parent !== null) assert.ok(result.agents.findIndex(entry => entry.agent_id === parent.id) < result.agents.indexOf(item))
  }
  const explicit = await f.invoke('list_agents', { session_id: otherScope.session.id })
  assert.equal(explicit.project_id, otherScope.project.id)
  assert.deepEqual(explicit.root_agent_ids, [otherRoot.id])
  assert.deepEqual(explicit.agents.map(agent => agent.agent_id), [otherRoot.id, otherChild.id])
})

test('list_sessions covers the Harness and sorts by actual message, Run and Call activity', async t => {
  const f = await fixture(t)
  const messageScope = f.createScope('message activity', f.scope)
  const runScope = f.createScope('run activity')
  const callScope = f.createScope('call activity')
  const messageAgent = f.createAgent(messageScope, 'message agent')
  const runAgent = f.createAgent(runScope, 'run agent')
  const callAgent = f.createAgent(callScope, 'call agent')
  const message = f.store.enqueueMessage(messageScope.project.id, messageAgent.id, 'latest inbound')
  const run = f.start(runAgent, runScope)
  const callRun = f.start(callAgent, callScope)
  const call = f.store.createCall(callScope.project.id, {
    workspaceId: callScope.workspace.id, agentId: callAgent.id, stepId: callRun.step.id,
    source: 'llm', capabilityId: 'system_echo', providerCallId: 'test-call', callOrdinal: 0,
    arguments: {}, effect: 'read_only', state: 'QUEUED'
  })
  const baselineAt = '2020-01-01T00:00:00.000Z'
  for (const table of ['projects', 'tasks', 'sessions', 'agents', 'runs', 'steps', 'calls', 'pending_messages']) {
    f.db.prepare(`UPDATE ${table} SET created_at = ?, updated_at = ?`).run(baselineAt, baselineAt)
  }
  f.db.prepare('UPDATE messages SET created_at = ?').run(baselineAt)
  f.db.prepare('UPDATE messages SET created_at = ? WHERE id = ?').run('2020-01-02T00:00:00.000Z', message.message.id)
  f.db.prepare('UPDATE runs SET updated_at = ? WHERE id = ?').run('2020-01-03T00:00:00.000Z', run.run.id)
  f.db.prepare('UPDATE calls SET updated_at = ? WHERE id = ?').run('2020-01-04T00:00:00.000Z', call.id)
  f.db.prepare('UPDATE sessions SET archived_at = ? WHERE id = ?').run(baselineAt, f.scope.session.id)
  const { sessions } = await f.invoke('list_sessions', {})
  assert.deepEqual(sessions.map(session => session.session_id), [callScope.session.id, runScope.session.id, messageScope.session.id, f.scope.session.id])
  for (const [scope, root] of [[f.scope, f.source], [messageScope, messageAgent], [runScope, runAgent], [callScope, callAgent]]) {
    const listed = sessions.find(session => session.session_id === scope.session.id)
    assert.equal(listed.title, scope.session.title)
    assert.equal(listed.project_id, scope.project.id)
    assert.equal(listed.project_name, scope.project.name)
    assert.equal(listed.task_id, scope.task.id)
    assert.equal(listed.task_title, scope.task.title)
    assert.equal(listed.root_agent_id, root.id)
    assert.equal(listed.archived, scope === f.scope)
  }
  assert.equal(sessions[0].last_activity_at, '2020-01-04T00:00:00.000Z')
})

test('active Runs and recovered pending input never adopt another client authority', async t => {
  const f = await fixture(t)
  const first = authority([f.scope.project.id])
  const queued = f.store.enqueueMessage(f.scope.project.id, f.source.id, 'first', undefined, ingress(first, 'first'))
  assert.deepEqual(f.store.runAuthority(f.scope.project.id, queued.run.id), first)
  const revision = f.store.stateRevision()
  assert.throws(() => f.store.enqueueMessage(f.scope.project.id, f.source.id, 'other', undefined,
    ingress(authority([f.scope.project.id], 'client-b'), 'second')), { code: 'RUN_AUTHORITY_CONFLICT' })
  assert.equal(f.store.stateRevision(), revision)
  assert.throws(() => f.store.enqueueMessage(f.scope.project.id, f.source.id, 'broader', undefined,
    ingress(authority(['*']), 'broader')), { code: 'RUN_AUTHORITY_CONFLICT' })
  await f.reopen()
  assert.deepEqual(f.store.runAuthority(f.scope.project.id, queued.run.id), first)
  f.store.recover()
  assert.throws(() => f.store.enqueueMessage(f.scope.project.id, f.source.id, 'after restart', undefined,
    ingress(authority([f.scope.project.id], 'client-b'), 'after')), { code: 'RUN_AUTHORITY_CONFLICT' })
  const retried = f.store.enqueueMessage(f.scope.project.id, f.source.id, 'same owner', undefined, ingress(first, 'same'))
  assert.deepEqual(f.store.runAuthority(f.scope.project.id, retried.run.id), first)
})

test('compaction retries require the original caller and retain the original authority ceiling', async t => {
  const f = await fixture(t)
  const original = authority([f.scope.project.id])
  f.store.enqueueMessage(f.scope.project.id, f.source.id, 'original', undefined, ingress(original, 'retry-original'))
  const claimed = f.store.claimRun(f.scope.project.id, f.source.id)
  f.store.finishStep(f.scope.project.id, claimed.step.id, 'failed', 'COMPACTION_FAILED')
  const revision = f.store.stateRevision()
  for (const candidate of [undefined, authority([f.scope.project.id], 'client-b'), authority(['*'])]) {
    assert.throws(() => f.store.retryAgent(f.scope.project.id, f.source.id, candidate), { code: 'RUN_AUTHORITY_CONFLICT' })
    assert.equal(f.store.stateRevision(), revision)
  }
  const retry = f.store.retryAgent(f.scope.project.id, f.source.id, { ...original, policyRevision: 2 })
  assert.deepEqual(f.store.runAuthority(f.scope.project.id, retry.id), original)
  assert.ok(f.store.claimRun(f.scope.project.id, f.source.id))
})

test('authorized Agent discovery and delivery are confined to granted projects', async t => {
  const f = await fixture(t)
  const otherScope = f.createScope('other')
  const other = f.createAgent(otherScope, 'other')
  f.start(other, otherScope)
  const allowed = authority([f.scope.project.id])
  assert.deepEqual(f.store.listHarnessSessions(allowed).sessions.map(row => row.project_id), [f.scope.project.id])
  assert.throws(() => f.store.listSessionAgents(f.scope.project.id, f.source.id, otherScope.session.id, allowed), { code: 'PERMISSION_DENIED' })
  assert.throws(() => f.store.sendAgentMessages(f.scope.project.id, f.source.id, [other.id], 'outside', allowed), { code: 'PERMISSION_DENIED' })
  const sibling = f.createAgent(f.scope, 'sibling')
  const result = f.store.sendAgentMessages(f.scope.project.id, f.source.id, [sibling.id], 'inside', allowed)
  assert.deepEqual(f.store.runAuthority(f.scope.project.id, result.deliveries[0].run_id), allowed)
  assert.deepEqual(f.store.authorityTargets(allowed.clientId).agents, [{ projectId: f.scope.project.id, agentId: sibling.id }])
})

test('derived Agents and messages cannot exceed the source Run authority', async t => {
  const f = await fixture(t)
  const original = authority([f.scope.project.id])
  f.store.enqueueMessage(f.scope.project.id, f.source.id, 'source', undefined, ingress(original, 'source'))
  const input = { name: 'child', model: 'openai/gpt-5', modelReasoningEffort: 'none', policyPreset: 'Read',
    capabilities: {}, loadedCapabilities: [], forkContext: 'none', initialMessage: 'child task' }
  const broader = { ...authority(['*']), permissions: [...original.permissions, 'file.write'] }
  const child = f.store.createSubagent(f.scope.project.id, f.source.id, { ...input, authorization: broader })
  assert.deepEqual(f.store.runAuthority(f.scope.project.id, child.run.id), original)
  const before = f.store.stateRevision()
  assert.throws(() => f.store.sendAgentMessages(f.scope.project.id, f.source.id, [child.agent.id], 'spoof',
    authority([f.scope.project.id], 'client-b')), { code: 'RUN_AUTHORITY_CONFLICT' })
  assert.equal(f.store.stateRevision(), before)
  const otherScope = f.createScope('outside')
  const outside = f.createAgent(otherScope, 'outside')
  assert.throws(() => f.store.sendAgentMessages(f.scope.project.id, f.source.id, [outside.id], 'outside', broader), { code: 'PERMISSION_DENIED' })
})
