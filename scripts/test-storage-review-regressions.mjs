import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { test } from 'node:test'
import { mkdtemp, readFile, writeFile, readdir, rm, utimes, open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { openDatabase } from '../src/store/database.ts'
import { Store } from '../src/store/store.ts'
import { EventLog, readEventLog, repairEventLog } from '../src/store/event-log.ts'
import { EventBus } from '../src/runtime/events.ts'
import { compressBytes } from '../src/store/compression.ts'
import { Observability } from '../src/runtime/observability.ts'
import { appendCompressedLog, readCompressedLines, compactCompressedLog } from '../src/store/compressed-log.ts'
import { FileStorageMaintenance } from '../src/store/file-activity.ts'

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'lens-review-regression-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'lens-review-regression-'))
  const db = openDatabase(root, 'state.db')
  const log = new EventLog(root, 'events.zlog', false)
  await log.load()
  const events = new EventBus('review', { maxBufferedEvents: 100, maxBufferedBytes: 100000 }, () => 0)
  const store = new Store(db, events, log, undefined, { intervalMs: 0 })
  t.after(async () => { await store.close().catch(() => {}); await rm(root, { recursive: true, force: true }) })
  const project = store.createProject('first', [root])
  const task = store.createTask(project.id, 'task')
  const session = store.createSession(project.id, task.id, 'session')
  const agent = store.createAgent(project.id, { taskId: task.id, sessionId: session.id, name: 'a', model: 'test/model', modelReasoningEffort: 'none', policyPreset: 'Read', capabilities: {}, loadedCapabilities: [] })
  const queued = store.enqueueMessage(project.id, agent.id, 'original message')
  return { root, db, log, events, store, project, ...queued }
}

test('a corrupt cold payload fails the mirror explicitly without misreporting a committed write or losing ChangeSet', async t => {
  const f = await fixture(t)
  await f.log.close()
  const changes = []
  t.mock.method(f.events, 'publish', change => { changes.push(change) })
  f.db.prepare('UPDATE messages SET content = ? WHERE id = ?').run(Buffer.from([1, 2, 3]), f.message.id)
  const created = f.store.createProject('still committed', [f.root])
  assert.equal(f.store.getProject(created.id).name, 'still committed')
  assert.equal(changes.at(-1).projectId, created.id)
  await assert.rejects(f.log.close(), { code: 'DATABASE_CORRUPT' })
  assert.equal(f.log.failed, true)
  const later = f.store.createProject('mirror disabled', [f.root])
  assert.equal(changes.at(-1).projectId, later.id)
})

test('queued snapshots preserve their commit revision while cold decoding runs asynchronously', async t => {
  const f = await fixture(t)
  await f.log.close()
  f.db.prepare('UPDATE messages SET content = ? WHERE id = ?').run(compressBytes(Buffer.from('cold at commit')), f.message.id)
  t.mock.method(f.store, 'exportState', () => { throw new Error('foreground logical export must not run') })
  f.store.createProject('snapshot A', [f.root])
  const revisionA = f.store.stateRevision()
  f.db.prepare('UPDATE messages SET content = ? WHERE id = ?').run('changed after A', f.message.id)
  f.store.createProject('snapshot B', [f.root])
  const revisionB = f.store.stateRevision()
  await f.log.close()
  const records = await readEventLog(f.log.path)
  assert.equal(records.find(record => record.revision === revisionA).state.messages.find(row => row.id === f.message.id).content, 'cold at commit')
  assert.equal(records.find(record => record.revision === revisionB).state.messages.find(row => row.id === f.message.id).content, 'changed after A')
})

test('observability quarantines an unfinished tail before accepting later records', async t => {
  const root = await directory(t)
  const path = join(root, 'runtime.zlog')
  await appendCompressedLog(path, Buffer.from('{"old":true}\n'))
  await appendCompressedLog(path, Buffer.from('{"unfinished":"long body"}\n'))
  const torn = (await readFile(path)).subarray(0, -7)
  await writeFile(path, torn)
  const observer = new Observability(root, { logs: { enabled: true, path: 'runtime.zlog', maxFileBytes: 10000, maxFiles: 3, retentionDays: 7 } })
  observer.record('test', 'new', 'success', 0)
  await observer.close()
  assert.equal(observer.status().last_write_error, null)
  const preserved = (await readdir(root)).find(name => name.endsWith('.incomplete'))
  assert.ok(preserved)
  assert.deepEqual(await readFile(join(root, preserved)), torn)
  const result = await readCompressedLines(path, 10000)
  assert.equal(result.incompleteTail, false)
  assert.equal(JSON.parse(result.lines[0]).operation, 'new')
})

test('observability retention runs again during a long-lived process without touching quarantine files', async t => {
  const root = await directory(t)
  const path = join(root, 'runtime.zlog')
  let clock = Date.now()
  t.mock.method(Date, 'now', () => clock)
  const observer = new Observability(root, { logs: { enabled: true, path: 'runtime.zlog', maxFileBytes: 10000, maxFiles: 3, retentionDays: 7 } })
  observer.record('test', 'first', 'success', 0)
  while (observer.status().queued_records > 0) await delay(5)
  await appendCompressedLog(`${path}.2`, Buffer.from('old\n'))
  await utimes(`${path}.2`, new Date(0), new Date(0))
  await writeFile(`${path}.preserved.incomplete`, 'preserved evidence')
  clock += 3600001
  observer.record('test', 'later', 'success', 0)
  await observer.close()
  await assert.rejects(readFile(`${path}.2`), { code: 'ENOENT' })
  assert.equal(await readFile(`${path}.preserved.incomplete`, 'utf8'), 'preserved evidence')
})

test('a partial ENOSPC write triggers tail quarantine before the next queued observation', async t => {
  const root = await directory(t)
  const probe = await open(join(root, 'probe'), 'w')
  const prototype = Object.getPrototypeOf(probe)
  const originalWrite = prototype.writeFile
  await probe.close()
  let partial = true
  t.mock.method(prototype, 'writeFile', async function (bytes, ...args) {
    if (partial && bytes instanceof Uint8Array && bytes.length > 20) {
      partial = false
      await originalWrite.call(this, bytes.subarray(0, bytes.length - 7), ...args)
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    }
    return originalWrite.call(this, bytes, ...args)
  })
  const observer = new Observability(root, { logs: { enabled: true, path: 'runtime.zlog', maxFileBytes: 10000, maxFiles: 3, retentionDays: 7 } })
  observer.record('test', 'interrupted', 'success', 0)
  observer.record('test', 'surviving', 'success', 0)
  await observer.close()
  assert.equal(observer.status().last_write_error, 'ENOSPC')
  const decoded = await readCompressedLines(join(root, 'runtime.zlog'), 10000)
  assert.equal(decoded.incompleteTail, false)
  assert.deepEqual(decoded.lines.map(line => JSON.parse(line).operation), ['surviving'])
  assert.ok((await readdir(root)).some(name => name.endsWith('.incomplete')))
})

test('explicit EventLog repair preserves the source and only recovers complete hash-verified records', async t => {
  const root = await directory(t)
  const log = new EventLog(root, 'events.zlog', true)
  await log.load()
  log.append(1, { name: 'complete' })
  log.append(2, { name: 'unfinished' })
  await log.close()
  const torn = (await readFile(log.path)).subarray(0, -7)
  await writeFile(log.path, torn)
  const repaired = join(root, 'repaired.zlog')
  assert.deepEqual(await repairEventLog(log.path, repaired), { records: 1, revision: 1, incompleteTail: true })
  assert.deepEqual(await readFile(log.path), torn)
  assert.deepEqual((await readEventLog(repaired)).map(record => record.revision), [1])
  await assert.rejects(repairEventLog(log.path, repaired), { code: 'EEXIST' })
  await compactCompressedLog(repaired)
  const corrupt = await readFile(repaired)
  corrupt[corrupt.length - 1] ^= 1
  await writeFile(repaired, corrupt)
  const rejected = join(root, 'rejected.zlog')
  await assert.rejects(repairEventLog(repaired, rejected), { code: 'COMPRESSED_LOG_CORRUPT' })
  await assert.rejects(readFile(rejected), { code: 'ENOENT' })
})

test('rebuild refuses an existing destination without changing its bytes', async t => {
  const f = await fixture(t)
  await f.log.close()
  const destination = join(f.root, 'existing.db')
  const existing = new Store(openDatabase(f.root, 'existing.db'), f.events, undefined, undefined, { intervalMs: 0 })
  existing.createProject('do not overwrite this database', [f.root])
  await existing.close()
  const original = await readFile(destination)
  await assert.rejects(promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/entry/rebuild.ts', '--event-log', f.log.path, '--output', destination]), error => error.stderr.includes('EEXIST'))
  assert.deepEqual(await readFile(destination), original)
})

test('an overloaded asynchronous snapshot queue fails visibly instead of retaining unlimited snapshots', async t => {
  const root = await directory(t)
  const log = new EventLog(root, 'events.zlog', false)
  const payload = Buffer.alloc(1024 * 1024)
  log.appendSnapshot(1, { messages: Array.from({ length: 257 }, () => ({ content: payload })) })
  assert.equal(log.failed, true)
  await assert.rejects(log.close(), /memory budget/)
  await assert.rejects(readFile(log.path), { code: 'ENOENT' })
})

test('unchanged bad files back off while other files remain eligible', async t => {
  const root = await directory(t)
  await writeFile(join(root, 'bad.blob'), 'bad')
  await writeFile(join(root, 'good.blob'), 'good')
  const calls = []
  const maintenance = new FileStorageMaintenance([{ directory: root, accepts: name => name.endsWith('.blob'), rewrite: async path => {
    calls.push(path)
    if (path.endsWith('bad.blob')) throw new Error('damaged')
  } }], 1)
  t.after(() => maintenance.close())
  const start = Date.now()
  await maintenance.runOnce(start)
  await assert.rejects(maintenance.runOnce(start + 2), AggregateError)
  await maintenance.runOnce(start + 3)
  assert.equal(calls.filter(path => path.endsWith('bad.blob')).length, 1)
  assert.equal(calls.filter(path => path.endsWith('good.blob')).length, 2)
})


test('version 3 Agent Workspace bindings migrate while Calls and legacy rebuild snapshots retain history', async t => {
  const f = await fixture(t)
  const agent = f.store.getAgent(f.project.id, f.message.agent_id)
  const workspace = f.store.defaultWorkspace(f.project.id)
  const call = f.store.createCall(f.project.id, { workspaceId: workspace.id, agentId: agent.id,
    source: 'user', capabilityId: 'echo', arguments: {}, effect: 'read_only', state: 'QUEUED' })
  const legacy = f.store.exportState()
  for (const row of legacy.agents) row.workspace_id = workspace.id
  for (const row of legacy.projects) delete row.max_subagent_depth
  for (const row of legacy.ingress_requests) { delete row.response_pruned_at; delete row.result_reference_json }
  for (const row of legacy.model_attempts) { delete row.request_snapshot_state; delete row.request_snapshot_pruned_at }
  for (const table of ['runs', 'calls']) for (const row of legacy[table]) delete row.authorization_json
  const log = new EventLog(f.root, 'legacy.zlog', false)
  await log.load()
  log.append(f.store.stateRevision(), legacy)
  await log.close()
  f.db.exec('ALTER TABLE agents ADD COLUMN workspace_id TEXT REFERENCES workspaces(id) ON DELETE RESTRICT')
  f.db.exec('ALTER TABLE projects DROP COLUMN max_subagent_depth')
  dropIngressRetentionColumns(f.db)
  dropAttemptRetentionColumns(f.db)
  f.db.exec('ALTER TABLE runs DROP COLUMN authorization_json; ALTER TABLE calls DROP COLUMN authorization_json')
  f.db.prepare('UPDATE agents SET workspace_id = ?').run(workspace.id)
  f.db.pragma('user_version = 3')
  await f.store.close()
  const upgraded = new Store(openDatabase(f.root, 'state.db'), f.events, undefined, undefined, { intervalMs: 0 })
  try {
    assert.equal(Object.hasOwn(upgraded.getAgent(f.project.id, agent.id), 'workspace_id'), false)
    assert.equal(upgraded.getCall(f.project.id, call.id).workspace_id, workspace.id)
    assert.equal(upgraded.callAuthority(f.project.id, call.id), undefined)
    assert.equal(upgraded.contextSource(f.project.id, agent.id).items.length, legacy.context_items.length)
  } finally { await upgraded.close() }
  const output = join(f.root, 'legacy-restored.db')
  await promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/entry/rebuild.ts', '--event-log', log.path, '--output', output])
  const restored = new Store(openDatabase(f.root, 'legacy-restored.db'), f.events, undefined, undefined, { intervalMs: 0 })
  try {
    assert.equal(Object.hasOwn(restored.getAgent(f.project.id, agent.id), 'workspace_id'), false)
    assert.equal(restored.getCall(f.project.id, call.id).workspace_id, workspace.id)
    assert.equal(restored.contextSource(f.project.id, agent.id).items.length, legacy.context_items.length)
  } finally { await restored.close() }
})

test('event-log rebuild preserves Project Skill settings', async t => {
  const f = await fixture(t)
  f.store.replaceDisabledSkills(f.project.id, f.project.revision, ['skill:fixture'])
  await f.log.close()
  const output = join(f.root, 'skills-restored.db')
  await promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/entry/rebuild.ts', '--event-log', f.log.path, '--output', output])
  const restored = new Store(openDatabase(f.root, output), f.events, undefined, undefined, { intervalMs: 0 })
  try { assert.deepEqual(restored.disabledSkills(f.project.id), ['skill:fixture']) }
  finally { await restored.close() }
})

test('version 5 databases and snapshots migrate with empty Project Skill settings', async t => {
  const f = await fixture(t)
  const legacy = f.store.exportState()
  delete legacy.project_disabled_skills
  for (const row of legacy.projects) delete row.max_subagent_depth
  for (const row of legacy.ingress_requests) { delete row.response_pruned_at; delete row.result_reference_json }
  for (const row of legacy.model_attempts) { delete row.request_snapshot_state; delete row.request_snapshot_pruned_at }
  const log = new EventLog(f.root, 'version5.zlog', false)
  await log.load()
  log.append(f.store.stateRevision(), legacy)
  await log.close()
  f.db.exec('DROP TABLE project_disabled_skills')
  f.db.exec('ALTER TABLE projects DROP COLUMN max_subagent_depth')
  dropIngressRetentionColumns(f.db)
  dropAttemptRetentionColumns(f.db)
  f.db.pragma('user_version = 5')
  await f.store.close()
  const upgraded = new Store(openDatabase(f.root, 'state.db'), f.events, undefined, undefined, { intervalMs: 0 })
  try {
    assert.deepEqual(upgraded.disabledSkills(f.project.id), [])
    const project = upgraded.getProject(f.project.id)
    upgraded.replaceDisabledSkills(f.project.id, project.revision, ['skill:fixture'])
  } finally { await upgraded.close() }
  const reopened = new Store(openDatabase(f.root, 'state.db'), f.events, undefined, undefined, { intervalMs: 0 })
  try { assert.deepEqual(reopened.disabledSkills(f.project.id), ['skill:fixture']) }
  finally { await reopened.close() }
  const output = join(f.root, 'version5-restored.db')
  await promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/entry/rebuild.ts', '--event-log', log.path, '--output', output])
  const restored = new Store(openDatabase(f.root, output), f.events, undefined, undefined, { intervalMs: 0 })
  try {
    assert.deepEqual(restored.disabledSkills(f.project.id), [])
    assert.equal(restored.getProject(f.project.id).name, 'first')
  } finally { await restored.close() }
})

test('version 4 preserves history while leaving legacy execution authority unassigned', async t => {
  const f = await fixture(t)
  const agentId = f.message.agent_id
  const run = f.store.enqueueMessage(f.project.id, agentId, 'legacy pending input').run
  const workspace = f.store.defaultWorkspace(f.project.id)
  const call = f.store.createCall(f.project.id, { workspaceId: workspace.id, source: 'user',
    capabilityId: 'echo', arguments: {}, effect: 'read_only', state: 'QUEUED' })
  f.db.exec('ALTER TABLE runs DROP COLUMN authorization_json; ALTER TABLE calls DROP COLUMN authorization_json')
  f.db.exec('ALTER TABLE projects DROP COLUMN max_subagent_depth')
  dropIngressRetentionColumns(f.db)
  dropAttemptRetentionColumns(f.db)
  f.db.pragma('user_version = 4')
  await f.store.close()
  const upgraded = new Store(openDatabase(f.root, 'state.db'), f.events, undefined, undefined, { intervalMs: 0 })
  try {
    assert.equal(upgraded.runAuthority(f.project.id, run.id), undefined)
    assert.equal(upgraded.callAuthority(f.project.id, call.id), undefined)
    assert.equal(upgraded.getMessage(f.project.id, f.message.id).content, f.message.content)
  } finally { await upgraded.close() }
})

test('version 7 ingress records remain deduplicated after response retention', async t => {
  const f = await fixture(t)
  const task = f.store.createTask(f.project.id, 'retention')
  const ingress = { clientId: 'fixture-client', key: 'fixture-request', operation: 'session.create', digest: 'fixture-digest' }
  const session = f.store.createSession(f.project.id, task.id, 'original', ingress)
  dropIngressRetentionColumns(f.db)
  dropAttemptRetentionColumns(f.db)
  f.db.pragma('user_version = 7')
  await f.store.close()

  const db = openDatabase(f.root, 'state.db')
  const store = new Store(db, f.events, undefined, undefined, { intervalMs: 0 })
  try {
    assert.equal(store.ingressReplay(ingress).id, session.id)
    db.prepare('UPDATE ingress_requests SET created_at = ? WHERE client_id = ? AND key = ?').run('2000-01-01T00:00:00.000Z', ingress.clientId, ingress.key)
    const revision = store.stateRevision()
    assert.equal(store.pruneIngressResponses('2001-01-01T00:00:00.000Z'), 1)
    assert.equal(store.stateRevision(), revision)
    assert.throws(() => store.createSession(f.project.id, task.id, 'original', ingress), { code: 'IDEMPOTENCY_EXPIRED', status: 410 })
    assert.throws(() => store.ingressReplay({ ...ingress, digest: 'different' }), { code: 'IDEMPOTENCY_CONFLICT', status: 409 })
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM ingress_requests').get().count, 1)
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM sessions WHERE task_id = ?').get(task.id).count, 1)
  } finally { await store.close() }
})

test('attempt request retention preserves model baselines and active calls', async t => {
  const f = await fixture(t)
  const agentId = f.message.agent_id
  const create = (model, kind = 'agent', terminal = true) => {
    const attempt = f.store.createAttempt(f.project.id, {
      agentId, stepId: null, kind, model, profileId: 'fixture', profileVersion: 1,
      profileDigest: 'profile', configDigest: 'config', contextRevision: 0,
      request: { model, marker: 'fixture' }, preparation: { model }, capabilities: []
    })
    f.store.transitionAttempt(f.project.id, attempt.id, 'PREPARED', 'RUNNING')
    if (terminal) f.store.transitionAttempt(f.project.id, attempt.id, 'RUNNING', 'TERMINAL', 'success')
    return attempt.id
  }
  const obsolete = create('fixture/a')
  const protectedByCall = create('fixture/a')
  f.store.createCall(f.project.id, { workspaceId: f.store.defaultWorkspace(f.project.id).id, agentId, attemptId: protectedByCall,
    source: 'user', capabilityId: 'echo', arguments: {}, effect: 'read_only', state: 'QUEUED' })
  const baselineA = create('fixture/a')
  const baselineB = create('fixture/b')
  const active = create('fixture/c', 'agent', false)
  const latestDiagnostic = create('fixture/compact', 'compaction')
  f.db.prepare('UPDATE model_attempts SET updated_at = ? WHERE agent_id = ?').run('2000-01-01T00:00:00.000Z', agentId)
  const before = f.store.modelAttemptInputs(f.project.id, agentId, 'fixture/a')
  assert.equal(f.store.pruneAttemptRequests('2001-01-01T00:00:00.000Z', 1), 1)
  const pruned = f.store.getAttempt(f.project.id, obsolete)
  assert.equal(pruned.request, null)
  assert.equal(pruned.request_snapshot_state, 'pruned')
  assert.equal(typeof pruned.request_snapshot_pruned_at, 'string')
  for (const attemptId of [protectedByCall, baselineA, baselineB, active, latestDiagnostic]) {
    assert.equal(f.store.getAttempt(f.project.id, attemptId).request_snapshot_state, 'present')
  }
  assert.deepEqual(f.store.modelAttemptInputs(f.project.id, agentId, 'fixture/a'), before)
})

function dropIngressRetentionColumns(database) {
  database.exec('DROP INDEX ingress_response_retention; ALTER TABLE ingress_requests DROP COLUMN response_pruned_at; ALTER TABLE ingress_requests DROP COLUMN result_reference_json')
}

function dropAttemptRetentionColumns(database) {
  database.exec('DROP INDEX attempt_request_retention; ALTER TABLE model_attempts DROP COLUMN request_snapshot_state; ALTER TABLE model_attempts DROP COLUMN request_snapshot_pruned_at')
}
