import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { EventLog, readEventLog } from '../src/store/event-log.ts'
import { openDatabase } from '../src/store/database.ts'
import { Store } from '../src/store/store.ts'
import { EventBus } from '../src/runtime/events.ts'
import { parse } from 'jsonc-parser'
import { launchCore } from '../src/core/host.ts'
import { ExecutorClient } from '../src/adapters/executor.ts'

const { URL, fetch } = globalThis

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'lens-event-log-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test('event log drains ordered, fsynced records and extends a valid chain after reopen', async t => {
  const root = await directory(t)
  const log = new EventLog(root, 'events.jsonl', true)
  await log.load()
  log.append(1, { value: 'first' })
  log.append(2, { value: 'second' })
  await log.close()
  assert.equal(log.failed, false)
  const reopened = new EventLog(root, 'events.jsonl', true)
  await reopened.load()
  reopened.append(3, { value: 'third' })
  await reopened.close()
  assert.deepEqual((await readEventLog(log.path)).map(r => r.revision), [1, 2, 3])
})

test('write failure is handled immediately, stops queued appends and remains visible at close', async t => {
  const root = await directory(t)
  const log = new EventLog(root, 'events.jsonl', false)
  await log.load()
  await mkdir(log.path)
  log.append(1, {})
  log.append(2, {})
  // Leave close unattached across event-loop turns: an unhandled rejection fails node:test.
  for (let i = 0; i < 100 && !log.failed; i++) await delay(10)
  assert.equal(log.failed, true)
  let original
  await assert.rejects(log.close(), error => { original = error; return true })
  await rm(log.path, { recursive: true })
  log.append(3, {})
  await assert.rejects(log.close(), error => error === original)
  await assert.rejects(readFile(log.path), { code: 'ENOENT' })
})

test('Store closes SQLite even when event log shutdown reports a write failure', async t => {
  const root = await directory(t)
  const log = new EventLog(root, 'events.jsonl', false)
  await log.load()
  await mkdir(log.path)
  const database = openDatabase(root, 'test.db')
  const events = new EventBus('test', { maxBufferedEvents: 100, maxBufferedBytes: 1000000 }, () => 0)
  const store = new Store(database, events, log)
  store.createProject('test', [root])
  await assert.rejects(store.close())
  assert.equal(database.open, false)
})

test('host stays alive and reports event_log readiness blocker after a write failure', async t => {
  const root = await directory(t)
  const socket = createServer()
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve))
  const port = socket.address().port
  await new Promise((resolve, reject) => socket.close(error => error ? reject(error) : resolve()))
  const config = parse(await readFile(new URL('../config/lens.example.jsonc', import.meta.url), 'utf8'))
  config.listen.port = port
  config.persistence.eventLog = { enabled: true, path: 'events.jsonl', fsync: false }
  config.observability.logs.enabled = false
  await writeFile(join(root, 'lens.jsonc'), JSON.stringify(config))
  t.mock.method(ExecutorClient.prototype, 'health', async () => ({}))
  const load = EventLog.prototype.load
  let failed = () => false
  t.mock.method(EventLog.prototype, 'load', async function () {
    failed = () => this.failed
    await load.call(this)
    // The path becomes unwritable after startup validation, before the first Store append.
    await mkdir(this.path)
  })
  const runtime = await launchCore({ installRoot: root, configPath: 'lens.jsonc' })
  try {
    for (let i = 0; i < 100 && !failed(); i++) await delay(10)
    assert.equal(failed(), true)
    const response = await fetch(`${runtime.url}/health/ready`)
    assert.equal(response.status, 503)
    const body = await response.json()
    assert.deepEqual(body.error.details.blockers, ['event_log'])
    const api = await fetch(`${runtime.url}/api/v1/projects`)
    assert.equal(api.status, 503)
    assert.equal((await api.json()).error.code, 'RUNTIME_NOT_READY')
  } finally {
    await assert.rejects(runtime.close(), /cleanup failed/)
  }
})
