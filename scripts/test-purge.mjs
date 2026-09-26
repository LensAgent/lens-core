import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../src/store/database.ts'
import { Store } from '../src/store/store.ts'
import { EventBus } from '../src/runtime/events.ts'
import { ArtifactStore } from '../src/runtime/artifacts.ts'
import { applyPurge } from '../src/runtime/cleanup.ts'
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
