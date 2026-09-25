import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from '../src/http/server.ts'
import { LensError } from '../src/core/domain.ts'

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
