import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { PairStore } from '../src/core/access.ts'
import { ConfigRuntime } from '../src/config/runtime.ts'
import { openDatabase } from '../src/store/database.ts'
import { Store } from '../src/store/store.ts'
import { EventBus } from '../src/runtime/events.ts'
import { CallRuntime } from '../src/runtime/calls.ts'
import { Scheduler } from '../src/runtime/scheduler.ts'
import { createServer } from '../src/http/server.ts'
import { withPairFileLock, writePairFile } from '../src/core/pair-file.ts'

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lens-pair-http-')))
  const config = new ConfigRuntime(root, 'lens.jsonc')
  await writeFile(config.path, await readFile('config/lens.example.jsonc', 'utf8'))
  await config.load()
  const db = openDatabase(root, 'test.db')
  const events = new EventBus('test', { maxBufferedEvents: 100, maxBufferedBytes: 1000000 }, () => 0)
  const store = new Store(db, events)
  const project = store.createProject('allowed', [root])
  const other = store.createProject('private', [root])
  const pair = new PairStore(root, 'pair.json', client => events.revoke(client))
  await pair.load()
  let ready = false
  const runtime = {}
  const executor = {}
  const app = createServer({ config, pair, store, events, artifacts: { store }, executor, runtime: () => runtime, defaultProjectId: project.id,
    observability: { record() {} }, ready: () => ({ mode: ready ? 'full' : 'health_only', blockers: ready ? [] : ['fixture'] }) })
  const headers = { host: 'localhost:4317', origin: 'http://localhost:4317', 'x-lens-client-kind': 'browser', 'x-lens-browser-fingerprint': 'synthetic-http-browser' }
  t.after(async () => { await app.close(); await runtime.calls?.close(); pair.close(); config.close(); events.close(); await store.close(); await rm(root, { recursive: true, force: true }) })
  async function update(clientId, change) {
    await withPairFileLock(pair.path, async () => {
      const document = JSON.parse(await readFile(pair.path, 'utf8'))
      change(document.clients.find(row => row.client_id === clientId))
      document.revision++
      await writePairFile(pair.path, JSON.stringify(document))
    })
    await pair.reload()
  }
  async function connect(clientHeaders = headers, permissions = ['project.read', 'project.write', 'run.start']) {
    const started = await app.inject({ method: 'POST', url: '/api/v1/pair/start', headers: clientHeaders, payload: {} })
    assert.equal(started.statusCode, 200, started.body)
    assert.match(started.headers['set-cookie'], /HttpOnly; SameSite=Strict/u)
    const cookie = started.headers['set-cookie'].split(';')[0]
    const receipt = cookie.slice(cookie.indexOf('=') + 1)
    assert.equal(started.body.includes(receipt), false)
    const authenticated = { ...clientHeaders, cookie }
    const confirmed = await app.inject({ method: 'POST', url: '/api/v1/pair/confirm', headers: authenticated, payload: { request_id: started.json().data.request_id } })
    assert.equal(confirmed.statusCode, 200, confirmed.body)
    assert.equal(confirmed.json().data.status, 'pending')
    await update(started.json().data.client_id, row => { row.state = 'active'; row.isVerified = true; row.permissions = permissions; row.project_ids = [project.id]; row.policy_revision++ })
    return { headers: authenticated, clientId: started.json().data.client_id }
  }
  return { app, pair, store, events, runtime, executor, project, other, headers, connect, update, ready: () => { ready = true } }
}

test('HTTP pairing completes before runtime readiness and uses only its HttpOnly cookie afterwards', async t => {
  const f = await fixture(t)
  const connected = await f.connect()
  const status = await f.app.inject({ url: '/api/v1/pair/status', headers: connected.headers })
  assert.equal(status.json().data.status, 'active')
  assert.equal((await f.app.inject({ url: '/api/v1/access', headers: connected.headers })).statusCode, 503)
  f.ready()
  const access = await f.app.inject({ url: '/api/v1/access', headers: connected.headers })
  assert.equal(access.statusCode, 200, access.body)
  assert.deepEqual(access.json().data.project_ids, [f.project.id])
  const projects = await f.app.inject({ url: '/api/v1/projects', headers: connected.headers })
  assert.deepEqual(projects.json().data.items.map(row => row.id), [f.project.id])
  const forged = await f.app.inject({ url: `/api/v1/projects/${f.other.id}`, headers: { ...connected.headers, 'x-lens-project-id': f.project.id } })
  assert.equal(forged.statusCode, 403)
  assert.equal(forged.json().error.code, 'PERMISSION_DENIED')
  assert.equal((await f.app.inject({ url: '/api/v1/pair/status', headers: f.headers })).json().data.status, 'recovery_required')
  const logout = await f.app.inject({ method: 'POST', url: '/api/v1/pair/logout', headers: connected.headers, payload: {} })
  assert.match(logout.headers['set-cookie'], /Max-Age=0/u)
  await f.update(connected.clientId, row => { row.state = 'revoked'; row.isVerified = false; row.auth_epoch++; row.policy_revision++ })
  const revoked = await f.app.inject({ url: '/api/v1/access', headers: connected.headers })
  assert.equal(revoked.json().error.code, 'CLIENT_REVOKED')
})

test('cross-site pairing is rejected before a candidate or record is issued', async t => {
  const f = await fixture(t)
  const response = await f.app.inject({ method: 'POST', url: '/api/v1/pair/start', headers: { ...f.headers, origin: 'https://example.invalid' }, payload: {} })
  assert.equal(response.statusCode, 403)
  assert.equal(response.headers['set-cookie'], undefined)
  assert.deepEqual(JSON.parse((await f.pair.document()).content).clients, [])
})

async function pairedAgents(t) {
  const f = await fixture(t)
  const first = await f.connect()
  const second = await f.connect({ ...f.headers, 'x-lens-browser-fingerprint': 'synthetic-second-browser' })
  f.ready()
  const task = f.store.createTask(f.project.id, 'task')
  const session = f.store.createSession(f.project.id, task.id, 'session')
  const agent = f.store.createAgent(f.project.id, { taskId: task.id, sessionId: session.id, name: 'agent', model: 'fixture/model', modelReasoningEffort: 'none', policyPreset: 'Read', capabilities: {}, loadedCapabilities: [] })
  const authorization = (await f.pair.authorize(first.headers, 'http', 'fixture')).authorization
  return { ...f, first, second, agent, authorization }
}

test('authorized devices can decide and answer another device’s Calls once, under the original execution authority', async t => {
  const { app, store, pair, runtime, project, events, agent, authorization, first, second, update, other } = await pairedAgents(t)
  const executed = []
  const registry = {
    get: id => ({ id, adapterId: 'test' }), claims: () => [],
    async execute(input) { executed.push(input); return { content: 'ok' } }
  }
  runtime.calls = new CallRuntime(store, registry, new Scheduler({ instanceMax: 1, perStepMax: 1, perAdapterMax: 1 }),
    { save: async () => [] }, events, pair.validateAuthority.bind(pair))
  const waiting = (kind = 'policy_approval') => store.createCall(project.id, {
    workspaceId: store.defaultWorkspace(project.id).id, agentId: agent.id, source: 'user', authorization,
    capabilityId: kind === 'question' ? 'ask_user' : 'system_echo', arguments: {}, effect: 'read_only',
    state: 'WAITING', waitReason: 'user_input', prompt: { kind, question: 'Continue?' }
  })
  const decide = (client, call, action, answer) => app.inject({
    method: 'POST', url: `/api/v1/calls/${call.id}/${action}`, headers: { ...client.headers, 'x-lens-project-id': project.id },
    payload: { expected_revision: call.revision, answer }
  })
  const approval = waiting()
  const approved = await decide(second, approval, 'approve')
  assert.equal(approved.statusCode, 200, approved.body)
  const stale = await decide(first, approval, 'reject')
  assert.equal(stale.statusCode, 409)
  assert.equal(stale.json().error.code, 'REVISION_CONFLICT')
  await update(second.clientId, row => { row.permissions.push('file.write'); row.project_ids.push(other.id); row.policy_revision++ })
  for (const [action, answer] of [['reject'], ['answer', 'reject']]) {
    const rejected = await decide(second, waiting(), action, answer)
    assert.equal(rejected.statusCode, 200, rejected.body)
    assert.equal(rejected.json().data.result.error_code, 'CALL_REJECTED')
  }
  const viaAnswer = waiting()
  const question = waiting('question')
  for (const [call, answer] of [[viaAnswer, 'approve'], [question, 'yes']]) {
    const response = await decide(second, call, 'answer', answer)
    assert.equal(response.statusCode, 200, response.body)
  }
  const ids = [approval.id, viaAnswer.id, question.id]
  await runtime.calls.waitAll(project.id, ids, globalThis.AbortSignal.timeout(5000))
  assert.deepEqual(executed.map(input => input.callId), ids)
  for (const input of executed) assert.deepEqual(input.authorization, authorization)
  assert.equal(executed.at(-1).continuation.answer, 'yes')

  const pending = waiting()
  for (const [permissions, projects] of [[['project.read'], [project.id]], [['project.write'], [project.id]], [['project.write', 'run.start'], [other.id]]]) {
    await update(second.clientId, row => { row.permissions = permissions; row.project_ids = projects; row.policy_revision++ })
    const denied = await decide(second, pending, 'answer', 'approve')
    assert.equal(denied.statusCode, 403)
    assert.equal(denied.json().error.code, 'PERMISSION_DENIED')
  }
  await update(second.clientId, row => { row.state = 'revoked'; row.isVerified = false; row.auth_epoch++; row.policy_revision++ })
  assert.equal((await decide(second, pending, 'approve')).json().error.code, 'CLIENT_REVOKED')
  assert.equal(store.getCall(project.id, pending.id).revision, pending.revision)
})

test('an authorized peer can edit pending input, continue an active Run and retry a failed Run', async t => {
  const f = await pairedAgents(t)
  const { agent, authorization, first, second } = f
  f.runtime.agents = { wake() {} }
  f.store.enqueueMessage(f.project.id, agent.id, 'original', undefined, { clientId: first.clientId, key: 'input', operation: 'message', digest: 'input', authorization })
  const pending = f.store.listPending(f.project.id, agent.id, { limit: 10 }).items[0]
  const response = await f.app.inject({ method: 'PATCH', url: `/api/v1/pending-messages/${pending.id}`, headers: second.headers, payload: { expected_revision: pending.revision, text: 'changed by another client' } })
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(f.store.getPending(f.project.id, pending.id).content, 'changed by another client')
  const claimed = f.store.claimRun(f.project.id, agent.id)
  const sent = await f.app.inject({ method: 'POST', url: `/api/v1/agents/${agent.id}/messages`,
    headers: { ...second.headers, 'idempotency-key': 'continue' }, payload: { text: 'follow up' } })
  assert.equal(sent.statusCode, 202, sent.body)
  assert.equal(sent.json().data.run.id, claimed.run.id)
  assert.deepEqual(f.store.stepAuthority(f.project.id, claimed.step.id), authorization)
  f.store.consumePendingForStep(f.project.id, claimed.step.id)
  f.store.finishStep(f.project.id, claimed.step.id, 'failed', 'COMPACTION_FAILED')
  const retry = await f.app.inject({ method: 'POST', url: `/api/v1/agents/${agent.id}/retry`, headers: second.headers, payload: {} })
  assert.equal(retry.statusCode, 202, retry.body)
  assert.equal(f.store.runAuthority(f.project.id, retry.json().data.id).clientId, second.clientId)
})

test('terminal observation checks the viewing device grants and uses the launch workspace roots', async t => {
  const { app, store, executor, project, agent, authorization, second, update } = await pairedAgents(t)
  const workspace = store.defaultWorkspace(project.id)
  store.createWorkspace(project.id, 'sibling', [join(workspace.paths[0], 'sibling')], false, workspace.executor_id)
  const launch = policy => store.createCall(project.id, {
    workspaceId: workspace.id, agentId: agent.id, source: 'user', authorization, policy,
    capabilityId: 'terminal_command_run', arguments: { command: 'echo hello' }, effect: 'full', state: 'QUEUED'
  })
  const read = call => app.inject({ url: `/api/v1/calls/${call.id}/terminal`, headers: second.headers })
  const command = launch('ask')
  const full = launch('full_access')
  const observed = []
  executor.execute = async input => { observed.push(input); return { content: { structured_content: { output: 'hello' } } } }
  assert.equal((await read(command)).statusCode, 403)
  await update(second.clientId, row => { row.permissions = ['project.read', 'process.execute']; row.policy_revision++ })
  const response = await read(command)
  assert.equal(response.statusCode, 200, response.body)
  assert.equal((await read(full)).statusCode, 403)
  assert.equal(observed.length, 1)
  assert.equal(observed[0].authorization.clientId, second.clientId)
  assert.deepEqual(observed[0].workspacePaths, store.projectWorkspacePaths(project.id, workspace.id))
  await update(second.clientId, row => { row.permissions.push('host.full_access'); row.policy_revision++ })
  assert.equal((await read(full)).statusCode, 200)
  assert.equal(observed[1].fullAccess, true)
})
