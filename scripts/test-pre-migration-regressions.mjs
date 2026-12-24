import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm, writeFile, mkdir } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { request as httpRequest } from 'node:http'
import { test } from 'node:test'
import { parse } from 'jsonc-parser'
const { AbortController, AbortSignal, URL, setTimeout } = globalThis
import { fixturePair } from './helpers/access.mjs'
import { ExecutorClient } from '../src/adapters/executor.ts'
import { withScreenRenderSlot } from '../src/adapters/terminal.ts'
import { ConfigFiles } from '../src/config/files.ts'
import { ConfigRuntime } from '../src/config/runtime.ts'
import { PairStore } from '../src/core/access.ts'
import { assertRequestOrigin, loopbackAddress, relayProtocol } from '../src/core/access-policy.ts'
import { launchCore } from '../src/core/host.ts'
import { createServer as createHttpServer } from '../src/http/server.ts'
import { EventBus } from '../src/runtime/events.ts'
import { Observability } from '../src/runtime/observability.ts'
import { ProjectRuntimes } from '../src/runtime/projects.ts'
import { openDatabase } from '../src/store/database.ts'
import { EventLog, readLatestEventLog } from '../src/store/event-log.ts'
import { Store } from '../src/store/store.ts'
import { StoreKernel } from '../src/store/store-kernel.ts'

async function storeFixture(t, options = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lens-regress-')))
  const db = openDatabase(root, 'test.db')
  const events = new EventBus('test', { maxBufferedEvents: 100, maxBufferedBytes: 1_000_000 }, () => 0)
  const records = []
  const observability = options.observability ?? {
    record(component, operation, outcome, durationMs, attributes) {
      records.push({ component, operation, outcome, durationMs, attributes })
    }
  }
  const eventLog = options.eventLog ? new EventLog(root, 'events.zlog', false) : undefined
  if (eventLog) await eventLog.load()
  const store = new Store(db, events, eventLog, observability)
  const project = store.createProject('proj', [root])
  const task = store.createTask(project.id, 'task')
  const session = store.createSession(project.id, task.id, 'session')
  const agent = store.createAgent(project.id, {
    taskId: task.id, sessionId: session.id, name: 'agent', model: 'openai/gpt-5',
    modelReasoningEffort: 'none', policyPreset: 'Read', capabilities: {}, loadedCapabilities: []
  })
  t.after(async () => {
    if (db.open) await store.close()
    await rm(root, { recursive: true, force: true })
  })
  return { root, db, events, eventLog, records, store, project, task, session, agent }
}

test('HTTP preHandler re-validates authorization after async body streaming and blocks revoked mutations', async t => {
  let authenticated = true
  let created = 0
  const app = createHttpServer({
    config: { current: { config: { tls: { enabled: false }, listen: { host: '127.0.0.1' } } } },
    pair: fixturePair({ authenticated: () => authenticated }),
    store: {
      getProject: () => ({ id: 'project' }),
      createTask: () => { created++; return { id: 'task-1', revision: 0 } }
    },
    runtime: () => ({}),
    defaultProjectId: 'project',
    observability: { record() {} },
    ready: () => ({ mode: 'full', blockers: [] })
  })
  await app.listen({ host: '127.0.0.1', port: 0 })
  t.after(() => app.close())
  const port = app.server.address().port
  const status = await new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1', port, method: 'POST', path: '/api/v1/projects/project/tasks',
      headers: { 'content-type': 'application/json', 'x-lens-client-kind': 'browser', 'x-lens-browser-fingerprint': 'fp', 'transfer-encoding': 'chunked' }
    }, res => {
      let body = ''
      res.on('data', chunk => { body += chunk })
      res.on('end', () => resolve({ code: res.statusCode, body }))
    })
    req.on('error', reject)
    req.write('{"title":')
    setTimeout(() => {
      authenticated = false
      req.end('"late"}')
    }, 30)
  })
  assert.equal(status.code, 403)
  assert.equal(JSON.parse(status.body).error.code, 'AUTHORIZATION_REVOKED')
  assert.equal(created, 0)
})

test('HTTP schemas preserve >512 item arrays while strict query ints, correlation IDs and 304/416 responses hold', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lens-http-reg-')))
  const configDir = join(root, 'config')
  await mkdir(configDir, { recursive: true })
  await writeFile(join(configDir, 'audit.json'), '{}')
  await writeFile(join(configDir, 'bad name.json'), '{}')
  await writeFile(join(configDir, 'good.jsonc'), '// comment\n{"ok":true}\n')
  const artifactBody = Buffer.from('0123456789')
  const etag = `"${createHash('sha256').update(artifactBody).digest('hex')}"`
  let updatedSkillsCount = 0
  const app = createHttpServer({
    config: {
      root,
      path: join(configDir, 'lens.jsonc'),
      current: {
        config: {
          tls: { enabled: false },
          listen: { host: '127.0.0.1' },
          pagination: { pageSizeDefault: 20, pageSizeMax: 50 }
        },
        fileConfig: {}
      }
    },
    pair: { ...fixturePair({ pairDigest: 'p' }), path: join(configDir, 'pair.json') },
    events: { emit() {} },
    store: {
      getProject: () => ({ id: 'project', revision: 0 }),
      stateRevision: () => 0,
      replaceDisabledSkills: (_pid, _rev, ids) => { updatedSkillsCount = ids.length },
      disabledSkills: () => [],
      skillSnapshotDigests: () => [],
      listProjects: (opts, _archive, allowed) => {
        if (Array.isArray(allowed) && allowed.length === 0) return { items: [], nextCursor: null, collectionRevision: 0 }
        return { items: [{ id: 'allowed', name: 'allowed' }], nextCursor: null, collectionRevision: 0 }
      },
      getArtifact: () => ({ id: 'art-1', project_id: 'project', name: 'a.txt', media_type: 'text/plain', size_bytes: artifactBody.length, sha256: etag.slice(1, -1) })
    },
    artifacts: {
      readRange: async (_art, start, len) => ({ content: artifactBody.subarray(start, start + len).toString() }),
      read: async () => artifactBody
    },
    runtime: () => ({
      ensureSkills: async () => {},
      capabilitiesDigest: () => 'cap',
      skillDiscovery: () => ({ available: true, unsharedExecutors: [], sources: {}, issues: [] }),
      registry: { discoveredSkills: () => [] }
    }),
    defaultProjectId: 'project',
    observability: { record() {} },
    ready: () => ({ mode: 'full', blockers: [] })
  })
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }) })

  // >512 disabled skill IDs are still accepted (no unapproved maxItems tightening).
  const manyIds = Array.from({ length: 600 }, (_, i) => `skill:s${i}`)
  const putSkills = await app.inject({
    method: 'PUT', url: '/api/v1/projects/project/skills',
    payload: { disabled_skill_ids: manyIds, expected_project_revision: 0 }
  })
  assert.equal(putSkills.statusCode, 200)
  assert.equal(updatedSkillsCount, 600)

  // Strict query integer parsing & correlation ID sanitization.
  const emptyRev = await app.inject({ method: 'DELETE', url: '/api/v1/projects/project/workspaces/ws-1?expected_revision=' })
  assert.equal(emptyRev.statusCode, 400)
  assert.equal(emptyRev.json().error.code, 'INVALID_INPUT')

  const plusLimit = await app.inject({ method: 'GET', url: '/api/v1/projects?limit=+5', headers: { 'x-correlation-id': 'bad correlation id\r\n' } })
  assert.equal(plusLimit.statusCode, 400)
  assert.equal(plusLimit.json().error.code, 'INVALID_INPUT')
  assert.match(plusLimit.json().correlation_id, /^[0-9a-f-]{36}$/u)

  // Artifacts 304 and 416 Content-Range.
  const notModified = await app.inject({ method: 'GET', url: '/api/v1/artifacts/art-1', headers: { 'if-none-match': etag } })
  assert.equal(notModified.statusCode, 304)
  const badRange = await app.inject({ method: 'GET', url: '/api/v1/artifacts/art-1', headers: { range: 'bytes=50-60' } })
  assert.equal(badRange.statusCode, 416)
  assert.equal(badRange.headers['content-range'], `bytes */${artifactBody.length}`)

  // Config files exclude audit.json and disallowed filenames consistently with GET/PUT.
  const listed = await app.inject({ method: 'GET', url: '/api/v1/config/files' })
  assert.equal(listed.statusCode, 200)
  assert.deepEqual(listed.json().data.map(entry => entry.id), ['lens', 'pair', 'good.jsonc'])
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/config/files/audit.json' })).statusCode, 404)
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/config/files/bad%20name.json' })).statusCode, 404)
})

test('ConfigRuntime preserves CONFIG_APPLY_FAILED without double onChange and ConfigFiles enforces strict JSON', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lens-cfg-reg-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const base = await readFile('config/lens.example.jsonc', 'utf8')
  const config = new ConfigRuntime(root, 'lens.jsonc')
  await writeFile(config.path, base)
  await config.load()
  let calls = 0
  config.start(() => {
    calls++
    throw new Error('apply boom')
  })
  t.after(() => config.close())
  const original = config.document()
  const updated = base.replace('"pageSizeDefault": 100', '"pageSizeDefault": 40')
  assert.notEqual(updated, base)
  await assert.rejects(config.replace(updated, original.file_digest), { code: 'CONFIG_APPLY_FAILED' })
  await delay(100)
  assert.equal(calls, 1)
  assert.equal(config.current.config.snapshot.pageSizeDefault, 100)
  assert.equal(config.document().validation_errors[0].code, 'CONFIG_APPLY_FAILED')

  // ConfigFiles strict .json vs .jsonc and prototype key rejection.
  const files = new ConfigFiles(root, [])
  await writeFile(join(root, 'strict.json'), '{"a":1}')
  await writeFile(join(root, 'lenient.jsonc'), '{"a":1}')
  const strictDoc = await files.document('strict.json')
  await assert.rejects(files.replace('strict.json', '// comment\n{"a":2}', strictDoc.file_digest, async () => {}), { code: 'CONFIG_INVALID' })
  await assert.rejects(files.replace('strict.json', '{"__proto__":{"polluted":true}}', strictDoc.file_digest, async () => {}), { code: 'CONFIG_INVALID' })
  const lenientDoc = await files.document('lenient.jsonc')
  await files.replace('lenient.jsonc', '// allowed comment\n{"a":2}', lenientDoc.file_digest, async () => {})
  assert.equal(config.validate('{"constructor":{"x":1}}').valid, false)
})

test('PairStore and access-policy enforce wildcard project_ids, auth_epoch bump, expired pending, close guard and strict headers', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lens-pair-reg-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const revoked = []
  const pair = new PairStore(root, 'pair.json', id => revoked.push(id))
  await pair.load()
  const headers = { 'x-lens-client-kind': 'browser', 'x-lens-browser-fingerprint': 'fp-reg' }
  const started = pair.startPair(headers, true)
  await pair.confirmPair({ ...headers, authorization: `Bearer ${started.credential}` }, started.status.request_id, 'proj-1')
  const clientId = pair.identify(headers).clientId
  const token = await pair.issueCredential(clientId, true)
  headers.authorization = `Bearer ${token}`

  // Reject wildcard mixed with specific project IDs.
  const doc1 = await pair.document()
  const bad = JSON.parse(doc1.content)
  bad.clients[0].project_ids = ['*', 'proj-1']
  await assert.rejects(pair.replace(JSON.stringify(bad), doc1.file_digest, headers), { code: 'PAIR_FILE_INVALID' })

  // Revoke -> active increments auth_epoch.
  const beforeEpoch = (await pair.authorize(headers, 'http', 't')).authorization.authEpoch
  const doc2 = JSON.parse((await pair.document()).content)
  doc2.clients[0].state = 'revoked'
  doc2.clients[0].isVerified = false
  await writeFile(pair.path, JSON.stringify(doc2))
  await pair.reload()
  doc2.clients[0].state = 'active'
  doc2.clients[0].isVerified = true
  const afterToken = await pair.issueCredential(clientId, true)
  const afterEpoch = (await pair.authorize({ ...headers, authorization: `Bearer ${afterToken}` }, 'http', 't')).authorization.authEpoch
  assert.ok(afterEpoch > beforeEpoch)

  // Expired pending without credential reports unpaired.
  const otherHeaders = { 'x-lens-client-kind': 'browser', 'x-lens-browser-fingerprint': 'fp-exp' }
  const otherStart = pair.startPair(otherHeaders, true)
  await pair.confirmPair({ ...otherHeaders, authorization: `Bearer ${otherStart.credential}` }, otherStart.status.request_id, 'proj-1')
  const doc3 = JSON.parse((await pair.document()).content)
  const otherRecord = doc3.clients.find(c => c.client_id === pair.identify(otherHeaders).clientId)
  otherRecord.request_expires_at = new Date(Date.now() - 10_000).toISOString()
  await writeFile(pair.path, JSON.stringify(doc3))
  await pair.reload()
  assert.equal(pair.status(otherHeaders).status, 'unpaired')

  // Close suppresses trailing watcher callbacks.
  let lateCallbacks = 0
  pair.start(() => { lateCallbacks++ }, () => { lateCallbacks++ })
  const pendingReload = pair.reload()
  await pair.close()
  await pendingReload
  assert.equal(lateCallbacks, 0)

  // access-policy tightening checks.
  assert.equal(loopbackAddress('127.0.0.01'), false)
  assert.equal(relayProtocol({ 'x-forwarded-proto': 'https', 'x-forwarded-host': 'example.com', 'x-forwarded-for': 'not-an-ip' }, '127.0.0.1'), undefined)
  assert.equal(assertRequestOrigin({ host: 'evil.example' }, '127.0.0.1', false, '0.0.0.0'), false)
  assert.equal(assertRequestOrigin({ host: '127.0.0.1:8080?x=1' }, '127.0.0.1', false, '127.0.0.1'), false)
  assert.equal(assertRequestOrigin({ host: 'user:pass@127.0.0.1:8080' }, '127.0.0.1', false, '127.0.0.1'), false)
})

test('searchHistory enforces UTF-8 byte budget on multi-byte Chinese content and paginates accurately', async t => {
  const f = await storeFixture(t)
  // 18 items x 340,000 Chinese chars = 6.12M chars (< 16M chars) but ~18.36 MiB UTF-8 (> 16 MiB bytes).
  const chunk = '中'.repeat(340_000)
  for (let i = 0; i < 18; i++) {
    f.store.enqueueMessage(f.project.id, f.agent.id, `${chunk}MARKER_${i}`)
  }
  const first = f.store.searchHistory(f.project.id, f.agent.id, 'MARKER_17', -1, 10)
  assert.equal(first.matches.length, 0)
  assert.equal(first.has_more, true, '16 MiB UTF-8 byte budget must trigger before scanning 18.36 MiB of Chinese text')
  assert.ok(typeof first.next_after_context_item_id === 'string')

  const second = f.store.searchHistory(f.project.id, f.agent.id, 'MARKER_17', -1, 10, {
    after_context_item_id: first.next_after_context_item_id
  })
  assert.equal(second.matches.length, 1)
  assert.ok(second.matches[0].snippet.includes('MARKER_17'))
  assert.equal(second.has_more, false)
})

test('finishStep, continueRun, pending/override edits, commitBatch, listProjects and recover maintain exact invariants', async t => {
  const f = await storeFixture(t, { eventLog: true })
  const other = f.store.createProject('other', [f.root + '-other'])
  // listProjects validates pagination even with empty allowlist.
  assert.throws(() => f.store.listProjects({ limit: 0 }, 'active', []), { code: 'INVALID_INPUT' })
  assert.throws(() => f.store.listProjects({ limit: 10, cursor: 'not-valid' }, 'active', []), { code: 'CURSOR_INVALID' })

  f.store.enqueueMessage(f.project.id, f.agent.id, 'hello')
  const claimed = f.store.claimRun(f.project.id, f.agent.id)
  const stepId = claimed.step.id
  f.records.length = 0
  const step2 = f.store.continueRun(f.project.id, stepId)
  // continueRun must not emit a spurious run transition when run stayed RUNNING.
  assert.equal(f.records.some(r => r.component === 'agent' && r.operation === 'run'), false)

  // Cross-project finishStep fails cleanly.
  assert.throws(() => f.store.finishStep(other.id, step2.id, 'success'), { code: 'PROJECT_NOT_FOUND' })
  f.store.finishStep(f.project.id, step2.id, 'success')
  const revAfterFinish = f.store.stateRevision()
  const published = []
  f.events.onProjectChange(f.project.id, () => published.push(true))
  f.records.length = 0
  // No-op finishStep on already-terminal step must not bump revision or emit observability/events.
  f.store.finishStep(f.project.id, step2.id, 'cancelled')
  await delay(5)
  assert.equal(f.store.stateRevision(), revAfterFinish)
  assert.equal(published.length, 0)
  assert.equal(f.records.length, 0)

  // updatePending / deletePending must not emit spurious agent observability records.
  const queued = f.store.enqueueMessage(f.project.id, f.agent.id, 'pending-1')
  f.records.length = 0
  const edited = f.store.updatePending(f.project.id, queued.pending.id, queued.pending.revision, 'pending-2')
  f.store.deletePending(f.project.id, edited.id, edited.revision)
  assert.equal(f.records.some(r => r.operation === 'agent'), false)

  // commitBatch retains refs pushed inside nested write callback.
  const kernel = new StoreKernel(f.db, f.events, undefined, undefined)
  const seenChanges = []
  const sub = f.events.subscribe('c', f.project.id)
  kernel.commitBatch(f.project.id, () => {
    const inner = []
    kernel.write(f.project.id, inner, () => {
      inner.push({ type: 'agent', id: f.agent.id })
    })
    return []
  })
  const evt = await sub.next(AbortSignal.timeout(500))
  sub.close()
  if (evt?.payload?.changes) seenChanges.push(...evt.payload.changes)
  assert.ok(seenChanges.some(c => c.entity_type === 'agent' && c.entity_id === f.agent.id))

  // recover() with ONLY an orphaned OPEN turn group bumps revision and persists EventLog snapshot.
  const tgId = 'turn_orphan_1'
  f.db.prepare("INSERT INTO context_turn_groups(id, agent_id, ordinal, kind, state, revision, created_at) VALUES (?, ?, 999, 'turn', 'OPEN', 0, '2026-01-01T00:00:00.000Z')").run(tgId, f.agent.id)
  const revBeforeRecover = f.store.stateRevision()
  const recovered = f.store.recover()
  assert.ok(recovered.some(r => r.type === 'turn_group' && r.id === tgId))
  assert.equal(f.store.stateRevision(), revBeforeRecover + 1)
  assert.equal(f.db.prepare('SELECT state FROM context_turn_groups WHERE id = ?').get(tgId).state, 'ABORTED')
  const expectedRevision = f.store.stateRevision()
  await f.store.close()
  const latest = await readLatestEventLog(join(f.root, 'events.zlog'))
  assert.equal(latest.revision, expectedRevision)
})

test('withScreenRenderSlot hands off slots safely when woken waiters abort before resuming', async () => {
  const holders = []
  const active = []
  for (let i = 0; i < 4; i++) {
    let release
    holders.push(() => release())
    active.push(withScreenRenderSlot(new AbortController().signal, () => new Promise(r => { release = r })))
  }
  const aborters = Array.from({ length: 4 }, () => new AbortController())
  const abortedWaiters = aborters.map(c => withScreenRenderSlot(c.signal, async () => 'should-not-run'))
  let fifthRan = false
  const fifth = withScreenRenderSlot(new AbortController().signal, async () => { fifthRan = true; return 'ok' })

  // Release all 4 active holders, waking W1..W4, then immediately abort W1..W4 before microtasks resume.
  for (const release of holders) release()
  for (const c of aborters) c.abort(new Error('aborted after wake'))

  await Promise.all(active)
  for (const w of abortedWaiters) await assert.rejects(w, /aborted/i)
  assert.equal(await fifth, 'ok')
  assert.equal(fifthRan, true)
})

test('shutdown drains fileMaintenance, audit, store and observability even when runtimes hang past graceMs', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lens-host-drain-')))
  let launched
  t.after(async () => {
    await launched?.close().catch(() => {})
    await rm(root, { recursive: true, force: true })
  })
  const listener = createServer()
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve))
  const port = listener.address().port
  await new Promise(resolve => listener.close(resolve))
  const config = parse(await readFile(new URL('../config/lens.example.jsonc', import.meta.url), 'utf8'))
  config.listen = { host: '127.0.0.1', port }
  config.observability.logs.enabled = false
  config.persistence.eventLog.enabled = false
  config.shutdown = { graceMs: 60 }
  t.mock.method(ExecutorClient.prototype, 'health', async () => ({}))
  await writeFile(join(root, 'lens.jsonc'), JSON.stringify(config))
  launched = await launchCore({ installRoot: root, configPath: 'lens.jsonc' })

  const runtimeClose = ProjectRuntimes.prototype.close
  t.mock.method(ProjectRuntimes.prototype, 'close', async function () {
    await runtimeClose.call(this)
    await new Promise(() => {})
  })
  let storeClosed = false
  let logsClosed = false
  const storeClose = Store.prototype.close
  t.mock.method(Store.prototype, 'close', async function () { await storeClose.call(this); storeClosed = true })
  const logClose = Observability.prototype.close
  t.mock.method(Observability.prototype, 'close', async function () { await logClose.call(this); logsClosed = true })

  await assert.rejects(launched.close(), AggregateError)
  assert.equal(storeClosed, true)
  assert.equal(logsClosed, true)
})
