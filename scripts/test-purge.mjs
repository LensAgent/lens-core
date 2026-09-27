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
const { Buffer } = globalThis

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'lens-purge-'))
  const events = new EventBus('test', { maxBufferedEvents: 10, maxBufferedBytes: 10000 }, () => 0)
  let store = new Store(openDatabase(root, 'test.db'), events)
  const project = store.createProject('test', [root])
  const task = store.createTask(project.id, 'task')
  const session = store.createSession(project.id, task.id, 'session')
  const workspace = store.listWorkspaces(project.id)[0]
  const agent = store.createAgent(project.id, { taskId: task.id, sessionId: session.id, workspaceId: workspace.id, name: 'test', model: 'test/model', modelReasoningEffort: 'none', policyPreset: 'Read', capabilities: {}, loadedCapabilities: [] })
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

function httpFixture(f, executor) {
  return createServer({
    store: f.store, artifacts: f.artifacts, executor,
    config: { current: { config: { tls: { enabled: false } } } },
    pair: { authorize: async () => ({ clientId: 'fixture', strongTrust: true }) },
    defaultProjectId: f.project.id, runtime: () => ({}),
    observability: { record() {} }, ready: () => ({ mode: 'full', blockers: [] })
  })
}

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
