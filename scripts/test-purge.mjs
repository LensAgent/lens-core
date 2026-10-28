import { fixturePair } from './helpers/access.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../src/store/database.ts'
import { Store } from '../src/store/store.ts'
import { EventBus } from '../src/runtime/events.ts'
import { ArtifactStore } from '../src/runtime/artifacts.ts'
import { applyPurge, commitPurge } from '../src/runtime/cleanup.ts'
import { createServer } from '../src/http/server.ts'
import { LensError } from '../src/core/domain.ts'
import { ExecutorRouter } from '../src/adapters/executor-router.ts'
import { digest } from '../src/core/codec.ts'
const { Buffer } = globalThis

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'lens-purge-'))
  const events = new EventBus('test', { maxBufferedEvents: 10, maxBufferedBytes: 10000 }, () => 0)
  let store = new Store(openDatabase(root, 'test.db'), events)
  const project = store.createProject('test', [root])
  const task = store.createTask(project.id, 'task')
  const session = store.createSession(project.id, task.id, 'session')
  const workspace = store.listWorkspaces(project.id)[0]
  const agent = store.createAgent(project.id, { taskId: task.id, sessionId: session.id, name: 'test', model: 'test/model', modelReasoningEffort: 'none', policyPreset: 'Read', capabilities: {}, loadedCapabilities: [] })
  let artifacts = new ArtifactStore(root, 'artifacts', store, 'content_addressed')
  const output = { name: 'body', mediaType: 'text/plain', bytes: Buffer.from('shared content') }
  const [artifactId] = await artifacts.save(project.id, [output])
  const original = store.getArtifact(project.id, artifactId)
  const call = store.createCall(project.id, { agentId: agent.id, workspaceId: workspace.id, capabilityId: 'read_file', source: 'user', arguments: {}, effect: 'read_only', state: 'QUEUED' })
  store.startCall(project.id, call.id)
  store.completeCall(project.id, call.id, 'success', {}, null, null, [artifactId])
  const archived = store.archiveTask(project.id, task.id, task.revision, true)
  t.after(async () => { await store.close(); await rm(root, { recursive: true, force: true }) })
  return { project, task: archived, call, original, output,
    get store() { return store }, get artifacts() { return artifacts },
    async reopen() { await store.close(); store = new Store(openDatabase(root, 'test.db'), events); artifacts = new ArtifactStore(root, 'artifacts', store, 'content_addressed') }
  }
}

test('purge cleanup survives commit/restart and retries files and remote history idempotently', async t => {
  const f = await fixture(t)
  f.store.deleteTask(f.project.id, f.task.id, f.task.revision, 'state-one')
  assert.throws(() => f.store.getTask(f.project.id, f.task.id))
  await f.reopen()
  assert.equal(f.store.pendingPurges(f.project.id).length, 1)
  let calls = 0
  const executor = { health: async () => ({ state_id: 'state-one' }), async deleteCallHistory(_, ids) {
    assert.deepEqual(ids, [f.call.id]); if (++calls === 1) throw new Error('offline')
  } }
  await assert.rejects(applyPurge(f.project.id, f.store, f.artifacts, executor), { code: 'PURGE_INCOMPLETE' })
  assert.equal(f.store.pendingPurges(f.project.id).length, 1)
  await applyPurge(f.project.id, f.store, f.artifacts, executor)
  assert.equal(f.store.pendingPurges(f.project.id).length, 0)
  await applyPurge(f.project.id, f.store, f.artifacts, executor)
  assert.equal(calls, 2)
})

test('cleanup preserves failed intents and never deletes a replacement Executor or newly referenced bytes', async t => {
  const f = await fixture(t)
  f.store.deleteTask(f.project.id, f.task.id, f.task.revision, 'state-one')
  const executor = { health: async () => ({ state_id: 'state-two' }), deleteCallHistory() { assert.fail('wrong target') } }
  await assert.rejects(applyPurge(f.project.id, f.store, f.artifacts, executor), error => error.code === 'PURGE_INCOMPLETE' && error.details.cause === 'EXECUTOR_STATE_CHANGED')
  executor.health = async () => ({ state_id: 'state-one' })
  executor.deleteCallHistory = async () => ({})
  await assert.rejects(applyPurge(f.project.id, f.store, { remove: async () => ({ deleted: 0, failed: 1 }) }, executor), { code: 'PURGE_INCOMPLETE' })
  const [newId] = await f.artifacts.save(f.project.id, [f.output])
  await applyPurge(f.project.id, f.store, f.artifacts, executor)
  assert.deepEqual(await f.artifacts.read(f.store.getArtifact(f.project.id, newId)), f.output.bytes)
})

test('missing cleanup identity rolls back logical deletion and its event', async t => {
  const f = await fixture(t)
  const before = f.store.exportState()
  assert.throws(() => f.store.deleteTask(f.project.id, f.task.id, f.task.revision, ''), { code: 'EXECUTOR_IDENTITY_REQUIRED' })
  assert.deepEqual(f.store.exportState(), before)
})

function httpFixture(f, executor, pair = fixturePair()) {
  return createServer({
    store: f.store, artifacts: f.artifacts, executor,
    config: { current: { config: { tls: { enabled: false }, listen: { host: '127.0.0.1' } } } },
    pair,
    defaultProjectId: f.project.id, runtime: () => ({}),
    observability: { record() {} }, ready: () => ({ mode: 'full', blockers: [] })
  })
}

for (const mode of ['delete', 'maintenance']) test(`HTTP ${mode} rechecks authorization after waiting for Executor identity`, async t => {
  const f = await fixture(t)
  const before = f.store.exportState()
  let authenticated = true
  const app = httpFixture(f, { health: async () => { authenticated = false; return { state_id: 'state-one' } } }, fixturePair({ authenticated: () => authenticated }))
  try {
    const response = await app.inject(mode === 'delete'
      ? { method: 'DELETE', url: `/api/v1/tasks/${f.task.id}?expected_revision=${f.task.revision}` }
      : { method: 'POST', url: '/api/v1/runtime/maintenance/run', payload: { before: '2999-01-01T00:00:00.000Z' } })
    assert.equal(response.statusCode, 403, response.body)
    assert.equal(response.json().error.code, 'AUTHORIZATION_REVOKED')
    assert.deepEqual(f.store.exportState(), before)
  } finally { await app.close() }
})

test('runtime management permission does not grant maintenance access to another project', async t => {
  const f = await fixture(t)
  const before = f.store.exportState()
  const app = httpFixture(f, { health: () => assert.fail('out-of-scope maintenance reached Executor') }, fixturePair({ permissions: ['runtime.manage'], projectIds: ['another-project'] }))
  try {
    const response = await app.inject({ method: 'POST', url: '/api/v1/runtime/maintenance/run', headers: { 'x-lens-project-id': f.project.id }, payload: {} })
    assert.equal(response.statusCode, 403, response.body)
    assert.deepEqual(f.store.exportState(), before)
  } finally { await app.close() }
})

function emptyTask(f) {
  const task = f.store.createTask(f.project.id, 'empty')
  return f.store.archiveTask(f.project.id, task.id, task.revision, true)
}

test('HTTP deletes an empty Task offline without touching unrelated pending cleanup', async t => {
  const f = await fixture(t)
  f.store.deleteTask(f.project.id, f.task.id, f.task.revision, 'state-one')
  const task = emptyTask(f)
  let healthCalls = 0
  const app = httpFixture(f, { health: async () => { healthCalls++; throw new LensError('EXECUTOR_UNAVAILABLE', 503, 'offline') } })
  try {
    const response = await app.inject({ method: 'DELETE', url: `/api/v1/tasks/${task.id}?expected_revision=${task.revision}` })
    assert.equal(response.statusCode, 200, response.body)
    assert.throws(() => f.store.getTask(f.project.id, task.id), { code: 'TASK_NOT_FOUND' })
    assert.equal(healthCalls, 0)
    assert.equal(f.store.pendingPurges(f.project.id).length, 1)
  } finally { await app.close() }
})

test('HTTP maintenance skips Executor health when neither new nor pending remote cleanup exists', async t => {
  const f = await fixture(t)
  // Leave the Task with Calls active (unarchived); only the empty Task is eligible.
  f.store.archiveTask(f.project.id, f.task.id, f.task.revision, false)
  const task = emptyTask(f)
  let healthCalls = 0
  const app = httpFixture(f, { health: async () => { healthCalls++; throw new Error('offline') } })
  try {
    for (let i = 0; i < 2; i++) {
      const response = await app.inject({ method: 'POST', url: '/api/v1/runtime/maintenance/run', payload: { before: '2999-01-01T00:00:00.000Z' } })
      assert.equal(response.statusCode, 200, response.body)
      assert.equal(response.json().data.purged_tasks, i === 0 ? 1 : 0)
    }
    assert.throws(() => f.store.getTask(f.project.id, task.id), { code: 'TASK_NOT_FOUND' })
    assert.equal(healthCalls, 0)
  } finally { await app.close() }
})

test('remote purge waits for identity with no committed changes and revalidates after the await', async t => {
  const f = await fixture(t)
  const before = f.store.exportState()
  await assert.rejects(commitPurge({ health: async () => {
    assert.deepEqual(f.store.exportState(), before)
    throw new LensError('EXECUTOR_UNAVAILABLE', 503, 'offline')
  } }, stateId => f.store.deleteTask(f.project.id, f.task.id, f.task.revision, stateId)), { code: 'EXECUTOR_UNAVAILABLE' })
  assert.deepEqual(f.store.exportState(), before)
  await assert.rejects(commitPurge({ health: async () => {
    f.store.archiveTask(f.project.id, f.task.id, f.task.revision, false)
    return { state_id: 'state-one' }
  } }, stateId => f.store.deleteTask(f.project.id, f.task.id, f.task.revision, stateId)), { code: 'REVISION_CONFLICT' })
  assert.equal(f.store.getTask(f.project.id, f.task.id).archived_at, null)
  assert.equal(f.store.pendingPurges(f.project.id).length, 0)
})

test('remote purge retains the identified target and local validation never probes Executor', async t => {
  const f = await fixture(t)
  let healthCalls = 0
  const executor = { health: async () => { healthCalls++; return { state_id: 'state-one' } } }
  await assert.rejects(commitPurge(executor, stateId => f.store.deleteTask(f.project.id, f.task.id, f.task.revision - 1, stateId)), { code: 'REVISION_CONFLICT' })
  assert.equal(healthCalls, 0)
  await commitPurge(executor, stateId => f.store.deleteTask(f.project.id, f.task.id, f.task.revision, stateId))
  assert.equal(healthCalls, 1)
  assert.equal(f.store.pendingPurges(f.project.id)[0].executor_state_id, 'state-one')
})

test('scoped purge survives restart without checking unrelated offline Executors and rejects replacement state', async t => {
  const f = await fixture(t)
  let state = 'remote-original'
  const deleted = []
  const remote = { health: async () => ({ state_id: state }), deleteCallHistory: async (workspace, calls) => { deleted.push({ workspace, calls }) } }
  const local = { health: () => assert.fail('unrelated local endpoint') }
  const makeRouter = () => new ExecutorRouter(f.store, remote, local)
  const purged = await commitPurge(makeRouter(), identity => f.store.deleteTask(f.project.id, f.task.id, f.task.revision, identity))
  assert.equal(typeof purged.cleanup_id, 'string')
  assert.match(f.store.pendingPurges(f.project.id)[0].executor_state_id, /^workspace-v1:/)
  await f.reopen()
  state = 'replacement'
  await assert.rejects(applyPurge(f.project.id, f.store, f.artifacts, makeRouter()), error => error.code === 'PURGE_INCOMPLETE' && error.details.cause === 'EXECUTOR_STATE_CHANGED')
  assert.equal(deleted.length, 0)
  state = 'remote-original'
  await applyPurge(f.project.id, f.store, f.artifacts, makeRouter())
  assert.deepEqual(deleted, [{ workspace: f.call.workspace_id, calls: [f.call.id] }])
  assert.equal(f.store.pendingPurges(f.project.id).length, 0)
})

test('legacy multi-Executor cleanup retains the original all-endpoint identity rule', async t => {
  const f = await fixture(t)
  f.store.deleteTask(f.project.id, f.task.id, f.task.revision, digest({ remote: 'remote-original', local: 'local-original' }))
  let localState = 'local-replaced'
  let deleted = 0
  const router = new ExecutorRouter(f.store, {
    health: async () => ({ state_id: 'remote-original' }),
    deleteCallHistory: async () => { deleted++ }
  }, { health: async () => ({ state_id: localState }) })
  await assert.rejects(applyPurge(f.project.id, f.store, f.artifacts, router), error => error.code === 'PURGE_INCOMPLETE' && error.details.cause === 'EXECUTOR_STATE_CHANGED')
  assert.equal(deleted, 0)
  localState = 'local-original'
  await applyPurge(f.project.id, f.store, f.artifacts, router)
  assert.equal(deleted, 1)
  assert.equal(f.store.pendingPurges(f.project.id).length, 0)
})

test('purge rechecks the Workspace scope after awaiting identity and rolls back a changed scope', async t => {
  const f = await fixture(t)
  const before = f.store.exportState()
  const executor = {
    forWorkspaces: async workspaceIds => ({ stateId: 'workspace-v1:checked', workspaceBindings: Object.fromEntries(workspaceIds.map(id => [id, 'local'])) }),
    health: () => assert.fail('global probe')
  }
  await assert.rejects(commitPurge(executor, identity => f.store.deleteTask(f.project.id, f.task.id, f.task.revision, identity)), { code: 'EXECUTOR_STATE_CHANGED' })
  assert.deepEqual(f.store.exportState(), before)
})

function archivedTaskWithCall(f) {
  const task = f.store.createTask(f.project.id, 'another task')
  const session = f.store.createSession(f.project.id, task.id, 'session')
  const agent = f.store.createAgent(f.project.id, { taskId: task.id, sessionId: session.id, name: 'test', model: 'test/model', modelReasoningEffort: 'none', policyPreset: 'Read', capabilities: {}, loadedCapabilities: [] })
  const call = f.store.createCall(f.project.id, { agentId: agent.id, workspaceId: f.call.workspace_id, capabilityId: 'read_file', source: 'user', arguments: {}, effect: 'read_only', state: 'QUEUED' })
  f.store.startCall(f.project.id, call.id)
  f.store.completeCall(f.project.id, call.id, 'success', {}, null, null, [])
  return { task: f.store.archiveTask(f.project.id, task.id, task.revision, true), call }
}

test('HTTP deletion applies only its own cleanup and does not inspect an unrelated old intent', async t => {
  const f = await fixture(t)
  f.store.deleteTask(f.project.id, f.task.id, f.task.revision, 'old-unavailable-state')
  const next = archivedTaskWithCall(f)
  const deleted = []
  const router = new ExecutorRouter(f.store, { health: async () => ({ state_id: 'remote-state' }), deleteCallHistory: async (_, calls) => { deleted.push(...calls) } }, { health: () => assert.fail('unrelated legacy cleanup') })
  const app = httpFixture(f, router)
  t.after(() => app.close())
  const response = await app.inject({ method: 'DELETE', url: `/api/v1/tasks/${next.task.id}?expected_revision=${next.task.revision}` })
  assert.equal(response.statusCode, 200, response.body)
  assert.deepEqual(deleted, [next.call.id])
  assert.equal(f.store.pendingPurges(f.project.id).length, 1)
})

test('maintenance completes independent cleanup after a failed intent and reports the remaining failure', async t => {
  const f = await fixture(t)
  f.store.deleteTask(f.project.id, f.task.id, f.task.revision, 'legacy-state')
  const next = archivedTaskWithCall(f)
  const deleted = []
  const router = new ExecutorRouter(f.store, { health: async () => ({ state_id: 'remote-state' }), deleteCallHistory: async (_, calls) => { deleted.push(...calls) } }, { health: async () => { throw new LensError('EXECUTOR_UNAVAILABLE', 503, 'offline') } })
  await commitPurge(router, identity => f.store.deleteTask(f.project.id, next.task.id, next.task.revision, identity))
  await assert.rejects(applyPurge(f.project.id, f.store, f.artifacts, router), error => error.code === 'PURGE_INCOMPLETE' && error.details.failures.length === 1 && error.details.cause === 'EXECUTOR_UNAVAILABLE')
  assert.deepEqual(deleted, [next.call.id])
  assert.equal(f.store.pendingPurges(f.project.id).length, 1)
})
