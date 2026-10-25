import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from '../src/http/server.ts'
import { LensError } from '../src/core/domain.ts'
import { ExecutorCallError } from '../src/adapters/executor.ts'

test('HTTP authentication precedes parsing and unknown protected routes fail closed', async t => {
  let authenticated = false
  const app = createServer({
    config: { current: { config: { tls: { enabled: false } } } },
    pair: { authorize: async () => { if (!authenticated) throw new LensError('PAIR_REQUIRED', 403, 'Authentication required.'); return { clientId: 'fixture', strongTrust: true } } },
    store: { getProject: () => ({ id: 'project' }) },
    runtime: () => ({}), defaultProjectId: 'project',
    observability: { record() {} }, ready: () => ({ mode: 'full', blockers: [] })
  })
  t.after(() => app.close())
  for (const url of ['/api/v1/config', '/api/v1/unknown', '/api/v1/events']) {
    const response = await app.inject({ url, headers: { 'x-correlation-id': 'security-fixture' } })
    assert.equal(response.statusCode, 403)
    assert.equal(response.json().error.code, 'PAIR_REQUIRED')
    assert.equal(response.json().correlation_id, 'security-fixture')
  }
  for (const url of ['/api/v1/%ZZ', '/api/v1/%E0%A4%A']) {
    const response = await app.inject({ method: 'GET', url })
    assert.ok(response.statusCode >= 400 && response.statusCode < 500)
    assert.equal(response.json().data, undefined)
  }
  authenticated = true
  const malformed = await app.inject({ method: 'POST', url: '/api/v1/tasks', headers: { 'content-type': 'application/json' }, payload: '{' })
  assert.equal(malformed.statusCode, 400)
  const invalid = await app.inject({ method: 'POST', url: '/api/v1/tasks', payload: { unexpected: true } })
  assert.equal(invalid.statusCode, 400)
  assert.equal(invalid.json().error.code, 'SCHEMA_INVALID')
})

test('SSE pauses on socket backpressure, resumes on drain and bounds persistent stalls', async t => {
  const { EventBus } = await import('../src/runtime/events.ts')
  const { setTimeout: delay } = await import('node:timers/promises')
  for (const resume of [true, false]) {
    const events = new EventBus('test', { maxBufferedEvents: 2, maxBufferedBytes: 10000 }, () => 0)
    let raw, blocked = true, writes = 0, closed = false
    const subscribe = events.subscribe.bind(events)
    events.subscribe = (...args) => {
      const sub = subscribe(...args)
      return { ...sub, close() { closed = true; sub.close() } }
    }
    const app = createServer({
      config: { revision: 0, current: { digest: 'test', config: { tls: { enabled: false }, listen: { host: '127.0.0.1' }, sse: { heartbeatIntervalMs: 150 } } } },
      pair: { pairDigest: 'test', authorize: async () => ({ clientId: 'fixture', strongTrust: true }) },
      store: { getProject: () => ({ id: 'project' }), stateRevision: () => 0 }, events,
      runtime: () => ({ contractDigest: () => 'test', capabilitiesDigest: () => 'project-test', metadataRevision: 0 }), defaultProjectId: 'project',
      observability: { record() {} }, ready: () => ({ mode: 'full', blockers: [] })
    })
    app.addHook('onRequest', async (_, reply) => {
      raw = reply.raw
      const write = raw.write.bind(raw)
      Object.defineProperty(raw, 'writableNeedDrain', { get: () => blocked })
      raw.write = (...args) => { writes++; write(...args); return !blocked }
    })
    await app.listen({ host: '127.0.0.1', port: 0 })
    const controller = new globalThis.AbortController()
    t.after(async () => { controller.abort(); events.close(); await app.close() })
    const response = await globalThis.fetch(`http://127.0.0.1:${app.server.address().port}/api/v1/events`, { signal: controller.signal })
    const reader = response.body.getReader()
    await reader.read()
    for (let index = 0; index < 3; index++) events.emit('project', index, 'runtime.notice', { code: 'change' })
    await delay(20)
    assert.equal(writes, 1)
    if (resume) { blocked = false; raw.emit('drain') }
    await delay(200)
    assert.equal(closed, true)
    assert.equal(writes, resume ? 2 : 1)
    controller.abort()
  }
})


test('Workspace validation preserves shared-filesystem mismatch separately from outages', async t => {
  let failure = new LensError('SHARED_WORKSPACE_REQUIRED', 409, 'Core and Executor do not share this Workspace.')
  let attempts = 0
  const app = createServer({
    config: { current: { config: { tls: { enabled: false } } } },
    pair: { authorize: async () => ({ clientId: 'fixture', strongTrust: true }) },
    store: { getProject: () => ({ id: 'project' }), getWorkspace: () => ({ executor_id: 'remote' }) },
    executor: { validatePaths: async () => { attempts++; throw failure } },
    runtime: () => ({}), defaultProjectId: 'project',
    observability: { record() {} }, ready: () => ({ mode: 'full', blockers: [] })
  })
  t.after(() => app.close())
  const routes = [
    ['POST', '/api/v1/projects', { name: 'test', workspace_paths: ['/fixture'] }],
    ['POST', '/api/v1/projects/project/workspaces', { name: 'test', paths: ['/fixture'] }],
    ['PATCH', '/api/v1/projects/project/workspaces/workspace', { name: 'test', paths: ['/fixture'], expected_revision: 0 }]
  ]
  for (const [method, url, payload] of routes) {
    const response = await app.inject({ method, url, payload })
    assert.equal(response.statusCode, 409)
    assert.equal(response.json().error.code, 'SHARED_WORKSPACE_REQUIRED')
  }
  failure = new Error('transport unavailable')
  const [method, url, payload] = routes[0]
  const response = await app.inject({ method, url, payload })
  assert.equal(response.statusCode, 503)
  assert.equal(response.json().error.code, 'EXECUTOR_UNAVAILABLE')
  for (const grpcCode of [3, 5, 7, 9, 8, 10, 13, 14]) {
    failure = new ExecutorCallError('fixture executor error', grpcCode)
    const before = attempts
    const result = await app.inject({ method, url, payload })
    const refused = [3, 5, 7, 9].includes(grpcCode)
    assert.equal(result.statusCode, refused ? 422 : 503)
    assert.equal(result.json().error.code, refused ? 'WORKSPACE_PATH_INVALID' : 'EXECUTOR_UNAVAILABLE')
    assert.equal(attempts, before + 1, 'HTTP validation must not replay an Executor request')
  }
})
