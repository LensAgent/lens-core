import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { test } from 'node:test'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import Database from 'better-sqlite3'
import { EventBus } from '../src/runtime/events.ts'
import { compressBytesAsync, decodeText } from '../src/store/compression.ts'
import { openDatabase } from '../src/store/database.ts'
import { EventLog } from '../src/store/event-log.ts'
import { Store } from '../src/store/store.ts'

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'lens-temperature-'))
  let clock = 0
  let db = openDatabase(root, 'test.db')
  const events = new EventBus('storage', { maxBufferedEvents: 100, maxBufferedBytes: 100000 }, () => 0)
  const settings = { idleMs: 100, intervalMs: 0, batchRows: 1024, now: () => clock, ...options }
  const mirror = options.mirror ? new EventLog(root, 'events.zlog', false) : undefined
  let store = new Store(db, events, mirror, undefined, settings)
  const project = store.createProject('temperature', [root])
  function create(name) {
    const task = store.createTask(project.id, name)
    const session = store.createSession(project.id, task.id, name)
    const agent = store.createAgent(project.id, { taskId: task.id, sessionId: session.id, name, model: 'test/model', modelReasoningEffort: 'none', policyPreset: 'Read', capabilities: {}, loadedCapabilities: [] })
    const queued = store.enqueueMessage(project.id, agent.id, `\uFEFF${name} 中文\u0000🙂`, undefined, { clientId: 'test', key: name, operation: 'message', digest: name })
    return { task, session, agent, ...queued }
  }
  const first = create('first')
  t.after(async () => { if (db.open) await store.close(); await rm(root, { recursive: true, force: true }) })
  return {
    get store() { return store }, get db() { return db }, project, first, create,
    setClock(value) { clock = value },
    type(message = first.message) { return db.prepare('SELECT typeof(content) AS type FROM messages WHERE id = ?').get(message.id)?.type },
    raw(message = first.message) { return db.prepare('SELECT content FROM messages WHERE id = ?').get(message.id)?.content },
    async maintain() { return store.maintainStorage() },
    async reopen() { await store.close(); db = openDatabase(root, 'test.db'); store = new Store(db, events, undefined, undefined, settings) }
  }
}

test('physical cooling leaves the business event mirror empty', async t => {
  const f = await fixture(t, { mirror: true })
  f.setClock(101)
  assert.ok((await f.maintain()).cooled > 0)
  assert.deepEqual(f.db.prepare('SELECT * FROM mirror_changes').all(), [])
})

test('first scope access after restart uses persisted indexed cold metadata instead of payload scans', async t => {
  const f = await fixture(t)
  f.setClock(101)
  await f.maintain()
  const scope = `task:${f.first.task.id}`
  assert.ok(f.db.prepare('SELECT 1 FROM storage_cold_scopes WHERE scope = ?').get(scope))
  await f.reopen()
  const plan = f.db.prepare('EXPLAIN QUERY PLAN SELECT 1 FROM storage_cold_scopes WHERE scope = ?').all(scope)
  assert.ok(plan.every(row => !row.detail.includes('SCAN')))
  const statements = []
  const prepare = f.db.prepare.bind(f.db)
  t.mock.method(f.db, 'prepare', sql => { statements.push(sql); return prepare(sql) })
  assert.equal(f.store.getMessage(f.project.id, f.first.message.id).content, f.first.message.content)
  assert.ok(statements.some(sql => sql.includes('storage_cold_scopes WHERE scope = ?')))
  assert.ok(statements.every(sql => !sql.includes('typeof(')))
})

test('expired scope activity is released after a cooling pass and fresh activity still delays cooling', async t => {
  const f = await fixture(t)
  assert.ok(f.store.storageMaintenanceStatus().tracked_scopes > 0)
  f.setClock(101)
  await f.maintain()
  assert.equal(f.store.storageMaintenanceStatus().tracked_scopes, 0)
  f.store.getMessage(f.project.id, f.first.message.id)
  await f.maintain()
  assert.equal(f.type(), 'text')
  assert.ok(f.store.storageMaintenanceStatus().tracked_scopes > 0)
  f.setClock(150)
  assert.equal((await f.maintain()).cooled, 0)
})

test('hot writes stay native, task access resets the 30-minute idle threshold, and cooling leaves logical revisions unchanged', async t => {
  let compressionCalls = 0
  const f = await fixture(t, { idleMs: 30 * 60 * 1000, compress: bytes => { compressionCalls++; return compressBytesAsync(bytes) } })
  assert.equal(compressionCalls, 0)
  assert.equal(f.type(), 'text')
  f.setClock(30 * 60 * 1000 - 1)
  assert.deepEqual(await f.maintain(), { cooled: 0, warmed: 0 })
  f.store.getMessage(f.project.id, f.first.message.id)
  f.setClock(30 * 60 * 1000 + 1)
  assert.equal((await f.maintain()).cooled, 0)
  const logical = f.store.exportState()
  const revision = f.store.stateRevision()
  f.setClock(60 * 60 * 1000)
  assert.ok((await f.maintain()).cooled > 0)
  assert.equal(f.type(), 'blob')
  assert.equal(decodeText(f.raw()), f.first.message.content)
  assert.equal(f.store.stateRevision(), revision)
  assert.deepEqual(f.store.exportState(), logical)
})

test('summary lists do not warm unrelated tasks; a cold business read transparently queues only its task', async t => {
  const f = await fixture(t)
  const second = f.create('second')
  f.setClock(101)
  await f.maintain()
  assert.equal(f.type(), 'blob')
  assert.equal(f.type(second.message), 'blob')
  const revision = f.store.stateRevision()
  f.store.listTasks(f.project.id, { limit: 10 })
  assert.equal(f.store.storageMaintenanceStatus().warming_scopes, 0)
  assert.equal(f.store.getMessage(f.project.id, f.first.message.id).content, f.first.message.content)
  assert.equal(f.store.storageMaintenanceStatus().warming_scopes, 1)
  await f.maintain()
  assert.equal(f.type(), 'text')
  assert.equal(f.type(second.message), 'blob')
  assert.equal(f.store.stateRevision(), revision)
  assert.equal(f.store.ingressReplay({ clientId: 'test', key: 'second', operation: 'message', digest: 'second' }).message.content, second.message.content)
  await f.maintain()
  assert.equal(f.type(second.message), 'text')
})

test('restart grants hot data a fresh grace period and does not eagerly decode or warm cold tasks', async t => {
  const f = await fixture(t)
  f.setClock(101)
  await f.maintain()
  const cold = Buffer.from(f.raw())
  const second = f.create('new-hot')
  const revision = f.store.stateRevision()
  await f.reopen()
  assert.deepEqual(f.raw(), cold)
  assert.equal(f.type(second.message), 'text')
  assert.equal(f.store.storageMaintenanceStatus().warming_scopes, 0)
  assert.equal(f.store.stateRevision(), revision)
  f.setClock(200)
  assert.equal((await f.maintain()).cooled, 0)
  f.setClock(202)
  assert.ok((await f.maintain()).cooled > 0)
  assert.equal(f.type(second.message), 'blob')
})

test('consuming cold queued input and forking cold context create hot payloads without waiting for warming', async t => {
  const f = await fixture(t)
  const run = f.store.claimRun(f.project.id, f.first.agent.id)
  for (const pending of run.pending) f.store.consumePending(f.project.id, pending.id)
  const queued = f.store.enqueueMessage(f.project.id, f.first.agent.id, 'queued during the running turn')
  f.setClock(101)
  await f.maintain()
  f.store.consumePendingForStep(f.project.id, run.step.id)
  const claimed = f.db.prepare('SELECT typeof(content) AS type FROM context_items WHERE source_id = ?').all(queued.message.id)
  assert.ok(claimed.length > 0 && claimed.every(row => row.type === 'text'))
  f.store.appendAssistantMessage(f.project.id, f.first.agent.id, run.step.id, 'finished')
  f.store.finishStep(f.project.id, run.step.id, 'success')
  // Drain the earlier access's warming before beginning another idle period.
  await f.maintain()
  f.setClock(202)
  for (let batch = 0; batch < 3; batch++) await f.maintain()
  assert.equal(f.type(), 'blob')
  const created = f.store.createSubagent(f.project.id, f.first.agent.id, {
    name: 'cold fork', model: 'test/model', modelReasoningEffort: 'none', policyPreset: 'Read',
    capabilities: {}, loadedCapabilities: [], forkContext: 'full'
  })
  for (const table of ['messages', 'context_items', 'working_context_items']) {
    const rows = f.db.prepare(`SELECT typeof(content) AS type FROM ${table} WHERE agent_id = ?`).all(created.agent.id)
    assert.ok(rows.length > 0 && rows.every(row => row.type === 'text'), `${table} copied as hot TEXT`)
  }
})

function pausedCompression() {
  let release
  let first = true
  return {
    compress(bytes) {
      if (!first) return compressBytesAsync(bytes)
      first = false
      return new Promise(resolve => { release = () => { void compressBytesAsync(bytes).then(resolve) } })
    },
    release() { assert.ok(release); release() }
  }
}

test('generation checks cancel cooling when a read races its native compression without changing stored bytes', async t => {
  const gate = pausedCompression()
  const f = await fixture(t, { batchRows: 1, compress: gate.compress })
  f.setClock(101)
  const cooling = f.maintain()
  f.store.getMessage(f.project.id, f.first.message.id)
  gate.release()
  await cooling
  assert.equal(f.raw(), f.first.message.content)
  assert.equal(f.type(), 'text')
  assert.equal(f.store.storageMaintenanceStatus().last_error, null)
})

test('new foreground writes win against both cooling and warming already in flight', async t => {
  const gate = pausedCompression()
  const f = await fixture(t, { compress: gate.compress })
  f.setClock(101)
  const cooling = f.maintain()
  const pending = f.store.updatePending(f.project.id, f.first.pending.id, f.first.pending.revision, 'new authoritative text')
  gate.release()
  await cooling
  assert.equal(f.raw(), 'new authoritative text')
  f.setClock(202)
  for (let batch = 0; batch < 3; batch++) await f.maintain()
  assert.equal(f.type(), 'blob')
  f.store.getMessage(f.project.id, f.first.message.id)
  const warming = f.maintain()
  f.store.updatePending(f.project.id, f.first.pending.id, pending.revision, 'even newer hot text')
  await warming
  assert.equal(f.raw(), 'even newer hot text')
})

test('expected-value CAS protects direct changes even without an activity notification', async t => {
  const gate = pausedCompression()
  const f = await fixture(t, { batchRows: 1, compress: gate.compress })
  f.setClock(101)
  const cooling = f.maintain()
  f.db.prepare('UPDATE messages SET content = ? WHERE id = ?').run('concurrent value', f.first.message.id)
  gate.release()
  await cooling
  assert.equal(f.raw(), 'concurrent value')
})

test('cooling never resurrects a deleted row and bounds each batch', async t => {
  const gate = pausedCompression()
  const f = await fixture(t, { batchRows: 1, compress: gate.compress })
  f.setClock(101)
  const cooling = f.maintain()
  f.db.prepare('DELETE FROM messages WHERE id = ?').run(f.first.message.id)
  gate.release()
  const result = await cooling
  assert.equal(f.raw(), undefined)
  assert.ok(result.cooled <= 1)
})

test('close waits for outstanding native work, cancels publication and disables future maintenance', async t => {
  const gate = pausedCompression()
  const f = await fixture(t, { batchRows: 1, compress: gate.compress })
  f.setClock(101)
  const cooling = f.maintain()
  let closed = false
  const closing = f.store.close().then(() => { closed = true })
  await delay(0)
  assert.equal(closed, false)
  gate.release()
  assert.deepEqual(await cooling, { cooled: 0, warmed: 0 })
  await closing
  assert.equal(f.db.open, false)
  assert.deepEqual(await f.maintain(), { cooled: 0, warmed: 0 })
})

test('periodic maintenance runs while Store is alive and reports compression failures', async t => {
  const f = await fixture(t, { intervalMs: 5 })
  f.setClock(101)
  for (let attempt = 0; attempt < 100 && f.type() !== 'blob'; attempt++) await delay(10)
  assert.equal(f.type(), 'blob')
  const failed = await fixture(t, { compress: async () => { throw new Error('controlled compression failure') } })
  failed.setClock(101)
  await assert.rejects(failed.maintain(), /controlled compression failure/)
  assert.equal(failed.type(), 'text')
  assert.equal(failed.store.storageMaintenanceStatus().last_error, 'controlled compression failure')
})

test('idle cooling reclaims physical pages incrementally without a foreground full VACUUM', async t => {
  const f = await fixture(t)
  assert.equal(f.db.pragma('auto_vacuum', { simple: true }), 2)
  f.store.enqueueMessage(f.project.id, f.first.agent.id, 'compressible 中文 paragraph\n'.repeat(50000))
  const state = f.store.exportState()
  const revision = f.store.stateRevision()
  f.db.pragma('wal_checkpoint(TRUNCATE)')
  const before = (await stat(f.db.name)).size
  f.setClock(101)
  const result = await f.maintain()
  assert.ok(result.cooled > 0)
  const initialFree = f.db.pragma('freelist_count', { simple: true })
  assert.ok(initialFree > 64, 'sample leaves more than a single reclamation batch')
  const afterFirst = (await stat(f.db.name)).size
  assert.ok(afterFirst < before, 'PASSIVE checkpoint publishes reclaimed tail pages without a reader')
  await f.maintain()
  const nextFree = f.db.pragma('freelist_count', { simple: true })
  assert.ok(initialFree - nextFree > 0 && initialFree - nextFree <= 64, 'one batch reclaims at most 64 pages')
  for (let batch = 0; batch < 100 && f.db.pragma('freelist_count', { simple: true }) > 0; batch++) await f.maintain()
  const after = (await stat(f.db.name)).size
  assert.ok(after < before / 2)
  assert.equal(f.store.stateRevision(), revision)
  assert.deepEqual(f.store.exportState(), state)
})

test('a productive timer batch schedules another bounded batch before the next periodic tick', async t => {
  let start
  const started = new Promise(resolve => { start = resolve })
  let calls = 0
  const f = await fixture(t, { intervalMs: 1000, batchRows: 1, compress: bytes => {
    calls++
    start()
    return compressBytesAsync(bytes)
  } })
  f.setClock(101)
  await started
  for (let attempt = 0; attempt < 50 && calls < 2; attempt++) await delay(10)
  assert.ok(calls >= 2, 'progress continues through setImmediate rather than waiting another second')
})

test('a WAL reader may delay reclamation and a later batch finishes the checkpoint after it leaves', async t => {
  const f = await fixture(t)
  f.store.enqueueMessage(f.project.id, f.first.agent.id, 'large payload with retained reader\n'.repeat(30000))
  f.db.pragma('wal_checkpoint(TRUNCATE)')
  const before = (await stat(f.db.name)).size
  const reader = new Database(f.db.name, { readonly: true })
  t.after(() => { if (reader.open) reader.close() })
  reader.exec('BEGIN')
  assert.equal(reader.prepare('SELECT count(*) AS count FROM messages').get().count, 2)
  f.setClock(101)
  await f.maintain()
  for (let batch = 0; batch < 100 && f.db.pragma('freelist_count', { simple: true }) > 0; batch++) await f.maintain()
  assert.equal(reader.prepare("SELECT count(*) AS count FROM messages WHERE typeof(content) = 'text'").get().count, 2)
  reader.exec('ROLLBACK')
  reader.close()
  // No new payload conversion or free pages remain; the pending PASSIVE checkpoint must still retry.
  assert.equal(f.db.pragma('freelist_count', { simple: true }), 0)
  await f.maintain()
  assert.ok((await stat(f.db.name)).size < before / 2)
})
