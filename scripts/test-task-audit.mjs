import { fixturePair } from './helpers/access.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, writeFile, appendFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TaskAuditReader } from '../src/runtime/task-audit.ts'
import { ModelAuditLog } from '../src/runtime/model-audit.ts'
import { createServer } from '../src/http/server.ts'
import { LensError } from '../src/core/domain.ts'
import { ExecutorCallError } from '../src/adapters/executor.ts'
import { LOG_MAGIC, encodeLogBlocks, readCompressedLog } from '../src/store/compressed-log.ts'
import { Buffer } from 'node:buffer'

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'lens-task-audit-'))
  const path = join(directory, 'segment.active.zlog')
  const log = new ModelAuditLog(path)
  for (const [projectId, taskId] of [['p1', 't1'], ['p2', 't1'], ['p1', 't2'], ['p1', 't1']]) {
    await log.append({ event_type: 'model_send_started', context: { projectId, taskId } })
  }
  return { directory, path, log, reader: new TaskAuditReader(directory) }
}

test('task audit filters project/task, checks hash chains and pages without exposing other scopes', async () => {
  const { reader } = await fixture()
  const first = await reader.query('p1', 't1', 1)
  assert.equal(first.items.length, 1)
  assert.equal(first.items[0].sequence, 1)
  assert.ok(first.next_cursor)
  assert.equal(first.coverage.executor_access, 'not_queried')
  assert.equal(first.coverage.completeness, 'partial')
  const second = await reader.query('p1', 't1', 1, first.next_cursor)
  assert.equal(second.items[0].sequence, 4)
  assert.equal(second.next_cursor, null)
  await assert.rejects(reader.query('p2', 't1', 1, first.next_cursor), { code: 'AUDIT_CURSOR_INVALID' })
  await assert.rejects(reader.query('p1', 't1', 1, 'invalid'), { code: 'AUDIT_CURSOR_INVALID' })
})

test('sealed audit reblocking preserves hash chains and existing pagination cursors', async () => {
  const { reader, log, path } = await fixture()
  const first = await reader.query('p1', 't1', 1)
  assert.deepEqual((await readFile(path)).subarray(0, 8), LOG_MAGIC)
  await log.close()
  const next = await reader.query('p1', 't1', 1, first.next_cursor)
  assert.equal(next.items[0].sequence, 4)
  await assert.rejects(log.append({ event_type: 'late' }))
})

test('a truncated sealed audit segment is corruption rather than an incomplete active tail', async () => {
  const { reader, log } = await fixture()
  await log.close()
  const complete = await readFile(log.sealedPath)
  await writeFile(log.sealedPath, complete.subarray(0, complete.length - 1))
  await assert.rejects(reader.query('p1', 't1', 10), { code: 'AUDIT_INTEGRITY_ERROR' })
  await writeFile(log.sealedPath, '')
  await assert.rejects(reader.query('p1', 't1', 10), { code: 'AUDIT_INTEGRITY_ERROR' })
})

test('task audit fails closed on modified records even outside requested scope', async () => {
  const { reader, path } = await fixture()
  const lines = (await readCompressedLog(path)).bytes.toString('utf8').trim().split('\n')
  const event = JSON.parse(lines[1]); event.event_type = 'tampered'
  lines[1] = JSON.stringify(event)
  await writeFile(path, Buffer.concat([LOG_MAGIC, encodeLogBlocks(Buffer.from(`${lines.join('\n')}\n`))]))
  await assert.rejects(reader.query('p1', 't1', 10), { code: 'AUDIT_INTEGRITY_ERROR' })
})

test('task audit reports an incomplete last record, rejects malformed committed records and stale cursors', async () => {
  const { reader, path } = await fixture()
  const first = await reader.query('p1', 't1', 1)
  await appendFile(path, encodeLogBlocks(Buffer.from('{"partial":')))
  const result = await reader.query('p1', 't1', 10)
  assert.equal(result.items.length, 2)
  assert.equal(result.coverage.incomplete_tail, true)
  await appendFile(path, encodeLogBlocks(Buffer.from('\n')))
  await assert.rejects(reader.query('p1', 't1', 10), { code: 'AUDIT_INTEGRITY_ERROR' })
  await writeFile(path, '')
  await assert.rejects(reader.query('p1', 't1', 1, first.next_cursor), { code: 'AUDIT_CURSOR_STALE' })
})

test('task audit HTTP requires runtime permission, checks task ownership and disables caching', async t => {
  const { reader } = await fixture()
  let strongTrust = false
  const app = createServer({
    config: { current: { config: { tls: { enabled: false }, listen: { host: '127.0.0.1' }, snapshot: { pageSizeDefault: 10, pageSizeMax: 100 } } } },
    pair: fixturePair({ strongTrust: () => strongTrust }),
    store: { getProject: () => ({}), getTask(projectId, taskId) {
      if (projectId !== 'p1' || taskId !== 't1') throw new LensError('TASK_NOT_FOUND', 404, 'Task not found.')
      return { id: taskId }
    } },
    taskAudit: reader, runtime: () => ({}), defaultProjectId: 'p1',
    observability: { record() {} }, ready: () => ({ mode: 'full', blockers: [] })
  })
  t.after(() => app.close())
  const url = '/api/v1/tasks/t1/audit?limit=1'
  const denied = await app.inject({ url })
  assert.equal(denied.statusCode, 403)
  assert.equal(denied.json().error.code, 'PERMISSION_DENIED')
  strongTrust = true
  const response = await app.inject({ url })
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.equal(response.json().data.items.length, 1)
  assert.equal((await app.inject({ url, headers: { 'x-lens-project-id': 'p2' } })).statusCode, 404)
  assert.equal((await app.inject({ url: '/api/v1/tasks/missing/audit' })).statusCode, 404)
})

test('remote task audit preserves source coverage and distinguishes unavailable, forbidden and invalid history', async t => {
  let failure
  let received
  const app = createServer({
    config: { current: { config: { tls: { enabled: false }, listen: { host: '127.0.0.1' }, snapshot: { pageSizeDefault: 10, pageSizeMax: 100 } } } },
    pair: fixturePair(),
    store: { getProject: () => ({}), getTask: () => ({}) },
    executor: { async taskAudit(...args) {
      received = args
      if (failure) throw failure
      return { items: [], next_cursor: null, coverage: { executor_access: 'executor_observed_requesting_declared_client_only', completeness: 'partial' } }
    } }, runtime: () => ({}), defaultProjectId: 'p1',
    observability: { record() {} }, ready: () => ({ mode: 'full', blockers: [] })
  })
  t.after(() => app.close())
  const url = '/api/v1/tasks/t1/audit?source=executor&limit=2&cursor=fixture'
  const response = await app.inject({ url })
  assert.equal(response.statusCode, 200)
  assert.deepEqual(received, ['p1', 't1', 2, 'fixture'])
  assert.equal(response.json().data.coverage.completeness, 'partial')
  for (const [code, status, expected] of [[3, 400, 'AUDIT_CURSOR_INVALID'], [9, 409, 'AUDIT_CURSOR_STALE'],
    [7, 403, 'EXECUTOR_AUDIT_FORBIDDEN'], [16, 403, 'EXECUTOR_AUDIT_FORBIDDEN'],
    [15, 503, 'AUDIT_INTEGRITY_ERROR'], [8, 503, 'AUDIT_QUERY_LIMIT'],
    [12, 503, 'EXECUTOR_AUDIT_UNSUPPORTED'], [14, 503, 'EXECUTOR_AUDIT_UNAVAILABLE']]) {
    failure = new ExecutorCallError('fixture', code)
    const rejected = await app.inject({ url })
    assert.equal(rejected.statusCode, status)
    assert.equal(rejected.json().error.code, expected)
    assert.equal(rejected.json().data, undefined)
  }
  assert.equal((await app.inject({ url: '/api/v1/tasks/t1/audit?source=other' })).statusCode, 400)
})
