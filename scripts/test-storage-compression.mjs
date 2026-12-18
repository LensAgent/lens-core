import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { gzipSync } from 'node:zlib'
import Database from 'better-sqlite3'
import { EventBus } from '../src/runtime/events.ts'
import { compressBytes, decompressBytes, decodeJson, decodeText, encodeJson, encodeText, ZstdFrameValidator } from '../src/store/compression.ts'
import { openDatabase } from '../src/store/database.ts'
import { EventLog } from '../src/store/event-log.ts'
import { DATABASE_FORMAT_VERSION, PAYLOAD_COLUMNS, schema } from '../src/store/schema.ts'
import { Store } from '../src/store/store.ts'

test('checksummed zstd preserves bytes, UTF-8, BOM, empty text and JSON while rejecting damaged or unbounded input', () => {
  for (const value of ['', '\uFEFF中文\u0000\n🙂', 'repeated payload '.repeat(10000)]) {
    assert.equal(encodeText(value), value)
    assert.equal(decodeText(value), value)
    const encoded = compressBytes(Buffer.from(value))
    assert.equal(encoded.readUInt32LE(0), 0xfd2fb528)
    assert.equal(encoded[4] & 4, 4, 'each frame includes its checksum')
    assert.equal(decodeText(encoded), value)
    assert.equal(decodeText(new Uint8Array(encoded)), value)
    for (const chunkSize of [1, 2, 7, 4096]) {
      const validator = new ZstdFrameValidator()
      for (let offset = 0; offset < encoded.length; offset += chunkSize) validator.push(encoded.subarray(offset, offset + chunkSize))
      validator.finish()
      assert.throws(() => validator.push(Buffer.from([0])), /trailing/)
    }
    const corrupt = Buffer.from(encoded)
    corrupt[corrupt.length - 1] ^= 1
    assert.throws(() => decodeText(corrupt), { code: 'DATABASE_CORRUPT' })
    assert.throws(() => decodeText(encoded.subarray(0, -1)), { code: 'DATABASE_CORRUPT' })
    assert.throws(() => decodeText(Buffer.concat([encoded, encoded])), { code: 'DATABASE_CORRUPT' })
  }
  const bytes = Buffer.from(Array.from({ length: 256 }, (_, index) => index))
  assert.deepEqual(decompressBytes(compressBytes(bytes), bytes.length), bytes)
  assert.throws(() => decompressBytes(compressBytes(bytes), bytes.length - 1))
  assert.throws(() => decompressBytes(compressBytes(bytes), 0), RangeError)
  assert.throws(() => decodeText(compressBytes(Buffer.from([0xff]))), { code: 'DATABASE_CORRUPT' })
  assert.throws(() => decodeText(gzipSync('legacy')), { code: 'DATABASE_CORRUPT' })
  assert.throws(() => decodeText(42), { code: 'DATABASE_CORRUPT' })
  assert.throws(() => decodeJson(encodeText('not JSON')), { code: 'DATABASE_CORRUPT' })
  const value = { empty: [], nested: { null: null, boolean: true, number: 42, text: '中文' } }
  assert.deepEqual(decodeJson(encodeJson(value)), value)
  assert.equal(decodeJson(encodeJson(null)), null)
  assert.equal(decodeJson(null), null)
})

test('old versions and inconsistent payload schemas are rejected before the database is modified', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lens-format-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const oldPath = join(root, 'old.db')
  const old = new Database(oldPath)
  old.exec("CREATE TABLE messages (id TEXT PRIMARY KEY, content TEXT) STRICT; INSERT INTO messages VALUES ('saved', 'preserve me')")
  old.close()
  const before = await readFile(oldPath)
  assert.throws(() => openDatabase(root, 'old.db'), { code: 'DATABASE_FORMAT_UNSUPPORTED' })
  assert.deepEqual(await readFile(oldPath), before)

  const malformedPath = join(root, 'malformed.db')
  const malformed = new Database(malformedPath)
  malformed.pragma('auto_vacuum = INCREMENTAL')
  malformed.exec(schema.replace('content ANY NOT NULL', 'content TEXT NOT NULL'))
  malformed.pragma(`user_version = ${DATABASE_FORMAT_VERSION}`)
  malformed.close()
  assert.throws(() => openDatabase(root, 'malformed.db'), { code: 'DATABASE_FORMAT_UNSUPPORTED' })
  const inspect = new Database(malformedPath, { readonly: true })
  assert.equal(inspect.prepare('PRAGMA table_info(messages)').all().find(column => column.name === 'content').type, 'TEXT')
  inspect.close()

  const noReclamationPath = join(root, 'without-reclamation.db')
  const noReclamation = new Database(noReclamationPath)
  noReclamation.exec(schema)
  noReclamation.pragma(`user_version = ${DATABASE_FORMAT_VERSION}`)
  noReclamation.close()
  const noReclamationBytes = await readFile(noReclamationPath)
  assert.throws(() => openDatabase(root, noReclamationPath), { code: 'DATABASE_FORMAT_UNSUPPORTED' })
  assert.deepEqual(await readFile(noReclamationPath), noReclamationBytes)
})

test('all database payloads support hot TEXT, cold BLOB and logical export rebuild', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lens-storage-'))
  const db = openDatabase(root, 'source.db')
  const events = new EventBus('storage', { maxBufferedEvents: 100, maxBufferedBytes: 1000000 }, () => 0)
  let clock = 0
  const store = new Store(db, events, undefined, undefined, { intervalMs: 0, now: () => clock, idleMs: 100, batchRows: 1024 })
  t.after(async () => { await store.close(); await rm(root, { recursive: true, force: true }) })
  const project = store.createProject('storage', [root])
  const workspace = store.listWorkspaces(project.id)[0]
  const task = store.createTask(project.id, 'storage')
  const session = store.createSession(project.id, task.id, 'storage')
  const createAgent = (name, targetTask = task, targetSession = session) => store.createAgent(project.id, {
    taskId: targetTask.id, sessionId: targetSession.id,
    name, model: 'test/model', modelReasoningEffort: 'none', policyPreset: 'Read',
    capabilities: { 'skill:storage': 'read_only' }, loadedCapabilities: ['skill:storage']
  })
  const agent = createAgent('main')
  const idleCompactionAuthority = {
    clientId: 'storage-test', authEpoch: 1, policyRevision: 1,
    permissions: ['run.start'], projectIds: [project.id]
  }
  store.setIdleCompaction(project.id, agent.id, true, 0, idleCompactionAuthority)
  assert.deepEqual(decodeJson(db.prepare('SELECT authorization_json FROM agent_idle_compactions WHERE agent_id = ?').get(agent.id).authorization_json), idleCompactionAuthority)
  const ingress = { clientId: 'test', key: 'message-once', operation: 'message', digest: 'body-digest' }
  const message = '\uFEFF中文正文 🙂 searchable needle'
  const queued = store.enqueueMessage(project.id, agent.id, message, undefined, ingress)
  assert.deepEqual(store.ingressReplay(ingress), queued)
  const claimed = store.claimRun(project.id, agent.id)
  for (const pending of claimed.pending) store.consumePending(project.id, pending.id)
  const attempt = store.createAttempt(project.id, {
    agentId: agent.id, stepId: claimed.step.id, kind: 'agent', model: agent.model,
    profileId: 'profile', profileVersion: 1, profileDigest: 'profile-digest', configDigest: 'config-digest',
    contextRevision: 0, request: { messages: [{ content: message }] }, preparation: { source: 'test' },
    capabilities: [{ id: 'echo', schema: { type: 'object' } }]
  })
  store.transitionAttempt(project.id, attempt.id, 'PREPARED', 'TERMINAL', 'success',
    { input_tokens: 100, cache_read_tokens: 80, cache_write_tokens: 10, uncached_input_tokens: 20 }, null, { ended: true })
  assert.equal(store.cacheUsage(project.id, agent.id).reported_hit_ratio, 0.8)
  store.appendToolCalls(project.id, agent.id, claimed.step.id, [{ id: 'tool', name: 'echo', arguments: { message } }])
  const call = store.createCall(project.id, {
    workspaceId: workspace.id, agentId: agent.id, stepId: claimed.step.id, attemptId: attempt.id,
    source: 'llm', capabilityId: 'echo', providerCallId: 'tool', callOrdinal: 0,
    arguments: { message }, effect: 'read_only', state: 'WAITING', waitReason: 'policy_review'
  })
  store.reviewCall(project.id, call.id, { status: 'reviewed', outcome: 'allow', rationale: 'Allowed by the test.' })
  store.startCall(project.id, call.id)
  store.completeCall(project.id, call.id, 'failed', { message }, 'TEST_ERROR', '\uFEFF错误正文')
  store.yieldResults(project.id, agent.id, [call.id])
  store.appendAssistantMessage(project.id, agent.id, claimed.step.id, '')
  store.finishStep(project.id, claimed.step.id, 'failed', 'TEST_ERROR', '\uFEFF失败说明')
  assert.equal(store.runDetail(project.id, claimed.run.id).error.message, '\uFEFF失败说明')
  const original = store.contextSource(project.id, agent.id).items
  store.createOverride(project.id, agent.id, 'message', queued.message.id, 'override needle')
  assert.equal(store.readHistoryItem(project.id, agent.id, original[0].id).content, `override needle\n\n${message}`)
  assert.ok(store.searchHistory(project.id, agent.id, 'needle', -1, 10).matches.length > 0)
  store.syncSkillInstructions(project.id, agent.id, [{ capabilityId: 'skill:storage', instructions: 'skill body' }])
  store.setCapabilityLoaded(project.id, agent.id, 'skill:storage', false)
  const skill = db.prepare("SELECT metadata_json FROM context_items WHERE json_extract(zstd_decode_text(metadata_json), '$.purpose') = 'skill'").get()
  assert.equal(decodeJson(skill.metadata_json).active, false)
  store.updateTodo(project.id, agent.id, [{ content: 'verify', status: 'in_progress' }])
  store.appendProjectionDecision(project.id, agent.id, attempt.id, 'snip', 100, 50, { saved: true })
  const checkpoint = store.compactContext(project.id, agent.id, '中文 summary', original.map(item => item.id),
    store.getAgent(project.id, agent.id).context_revision, '中文 focus')

  const terminal = store.createCall(project.id, { workspaceId: workspace.id, agentId: agent.id, source: 'user',
    capabilityId: 'terminal_command_run', arguments: { command: 'echo ok', shell_executable_path: '/bin/sh' }, effect: 'full', state: 'QUEUED' })
  store.startCall(project.id, terminal.id)
  store.completeCall(project.id, terminal.id, 'success', { terminal_id: terminal.terminal_id })
  store.archiveTerminal(project.id, agent.id, terminal.id, { terminal_id: terminal.terminal_id, exit_code: 0 }, [])

  const recovering = createAgent('recovering')
  store.enqueueMessage(project.id, recovering.id, 'recover')
  const recoveryRun = store.claimRun(project.id, recovering.id)
  for (const pending of recoveryRun.pending) store.consumePending(project.id, pending.id)
  store.appendToolCalls(project.id, recovering.id, recoveryRun.step.id, [{ id: 'interrupted', name: 'echo', arguments: {} }])
  store.recover()
  assert.ok(store.contextSource(project.id, recovering.id).items.some(item => item.content.includes('failed-attempt-side-effect-ledger-v1')))
  store.enqueueMessage(project.id, agent.id, 'pending')
  store.saveWorkingContext(project.id, agent.id, store.getAgent(project.id, agent.id).context_revision,
    [{ id: checkpoint.id, content: 'working summary' }], [{ role: 'assistant', content: 'working summary' }], ['prefix'], { model: agent.model })

  const discardedTask = store.createTask(project.id, 'discarded')
  const discardedSession = store.createSession(project.id, discardedTask.id, 'discarded')
  const discarded = createAgent('discarded', discardedTask, discardedSession)
  store.createCall(project.id, { workspaceId: workspace.id, agentId: discarded.id, source: 'user', capabilityId: 'echo', arguments: {}, effect: 'read_only', state: 'QUEUED' })
  const archived = store.archiveTask(project.id, discardedTask.id, discardedTask.revision, true)
  store.deleteTask(project.id, discardedTask.id, archived.revision, 'executor-test')

  assert.equal(db.pragma('user_version', { simple: true }), DATABASE_FORMAT_VERSION)
  for (const [table, columns] of Object.entries(PAYLOAD_COLUMNS)) {
    const declared = db.prepare(`PRAGMA table_info(${table})`).all()
    for (const column of columns) {
      assert.equal(declared.find(entry => entry.name === column).type, 'ANY', `${table}.${column} declaration`)
      const values = db.prepare(`SELECT typeof(${column}) AS type, ${column} AS value FROM ${table} WHERE ${column} IS NOT NULL`).all()
      assert.ok(values.length > 0, `${table}.${column} exercised through Store`)
      for (const value of values) {
        assert.equal(value.type, 'text', `${table}.${column} physical type`)
        assert.equal(typeof decodeText(value.value), 'string')
      }
    }
  }
  assert.throws(() => db.prepare('UPDATE messages SET content = ? WHERE id = ?').run(42, queued.message.id), /CHECK/)
  const state = store.exportState()
  const beforeMaintenance = store.stateRevision()
  clock = 101
  for (let batch = 0; batch < 3; batch++) await store.maintainStorage()
  assert.equal(store.stateRevision(), beforeMaintenance)
  assert.deepEqual(store.exportState(), state)
  for (const [table, columns] of Object.entries(PAYLOAD_COLUMNS)) {
    for (const column of columns) assert.equal(db.prepare(`SELECT count(*) AS count FROM ${table} WHERE ${column} IS NOT NULL AND typeof(${column}) != 'blob'`).get().count, 0, `${table}.${column} cooled`)
  }
  assert.equal(state.messages.find(row => row.id === queued.message.id).content, message)
  assert.ok(Object.values(state).flat().every(row => Object.values(row).every(value => value === null || typeof value === 'string' || typeof value === 'number')))
  const log = new EventLog(root, 'snapshot.zlog', false)
  await log.load()
  log.append(store.stateRevision(), state)
  await log.close()
  const output = join(root, 'rebuilt.db')
  await promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/entry/rebuild.ts', '--event-log', log.path, '--output', output])
  const rebuilt = new Store(openDatabase(root, 'rebuilt.db'), events)
  try {
    assert.deepEqual(rebuilt.exportState(), state)
    assert.deepEqual(rebuilt.ingressReplay(ingress), queued)
    assert.equal(rebuilt.getMessage(project.id, queued.message.id).content, message)
    assert.equal(rebuilt.workingContext(project.id, agent.id).items.find(item => item.id === checkpoint.id).content, 'working summary')
  } finally { await rebuilt.close() }
})
