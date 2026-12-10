import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { test } from 'node:test'
import { mkdtemp, readFile, writeFile, rm, realpath, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { ConfigRuntime } from '../src/config/runtime.ts'
import { PairStore } from '../src/core/access.ts'
import { ConfigFiles } from '../src/config/files.ts'
import { createServer } from '../src/http/server.ts'
import { LensError } from '../src/core/domain.ts'

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lens-pair-config-')))
  const source = await readFile('config/lens.example.jsonc', 'utf8')
  const config = new ConfigRuntime(root, 'lens.jsonc')
  await writeFile(config.path, source)
  await config.load()
  const revoked = []
  const pair = new PairStore(root, 'pair.json', id => revoked.push(id))
  await pair.load()
  const headers = { 'x-lens-client-kind': 'browser', 'x-lens-browser-fingerprint': 'synthetic-client' }
  await assert.rejects(pair.authorize(headers, 'http', 'test'), { code: 'CLIENT_UNVERIFIED' })
  const candidate = pair.startPair(headers, true)
  await pair.confirmPair({ ...headers, authorization: `Bearer ${candidate.credential}` }, candidate.status.request_id, 'project')
  const clientId = pair.identify(headers).clientId
  const credential = await pair.issueCredential(clientId, true)
  headers.authorization = `Bearer ${credential}`
  t.after(async () => { config.close(); pair.close(); await rm(root, { recursive: true, force: true }) })
  return { root, source, config, pair, headers, clientId, revoked, credential }
}

test('Pair requires credential possession and applies downgrade, rotation and revocation immediately', async t => {
  const f = await fixture(t)
  assert.equal((await f.pair.authorize(f.headers, 'http', 'test')).strongTrust, true)
  await assert.rejects(f.pair.authorize({ ...f.headers, authorization: '' }, 'http', 'test'), { code: 'CLIENT_CREDENTIAL_INVALID' })
  const old = await f.pair.document()
  assert.ok(!old.content.includes(f.credential))
  const document = JSON.parse(old.content)
  document.clients[0].strongTrust = false
  document.clients[0].permissions = ['project.read']
  await f.pair.replace(JSON.stringify(document), old.file_digest, f.headers)
  assert.equal((await f.pair.authorize(f.headers, 'http', 'test')).strongTrust, false)
  await assert.rejects(f.pair.requireStrong(f.headers), { code: 'PERMISSION_DENIED' })
  await assert.rejects(f.pair.replace(old.content, (await f.pair.document()).file_digest, f.headers), { code: 'PERMISSION_DENIED' })
  assert.ok(f.revoked.includes(f.clientId))
  await f.pair.issueCredential(f.clientId, true)
  await assert.rejects(f.pair.authorize(f.headers, 'http', 'test'), { code: 'CLIENT_CREDENTIAL_INVALID' })
  // Invalid on-disk trust configuration must not retain a previously cached grant.
  await writeFile(f.pair.path, '{')
  await assert.rejects(f.pair.reload(), { code: 'PAIR_FILE_INVALID' })
  await assert.rejects(f.pair.authorize(f.headers, 'http', 'test'), { code: 'AUTHORIZATION_UNAVAILABLE' })
})

test('Pair restores existing credentials after the identical valid file is restored', async t => {
  const f = await fixture(t)
  const source = await readFile(f.pair.path, 'utf8')
  await writeFile(f.pair.path, '{')
  await assert.rejects(f.pair.reload(), { code: 'PAIR_FILE_INVALID' })
  await writeFile(f.pair.path, source)
  await f.pair.reload()
  assert.equal((await f.pair.authorize(f.headers, 'http', 'test')).strongTrust, true)
})

test('local credential recovery can narrow project scope independently of trust', async t => {
  const f = await fixture(t)
  const token = await f.pair.issueCredential(f.clientId, true, ['project'])
  const recovered = await f.pair.authorize({ ...f.headers, authorization: `Bearer ${token}` }, 'http', 'test')
  assert.deepEqual(recovered.authorization.projectIds, ['project'])
  assert.equal(recovered.strongTrust, true)
})

test('a validated replacement that expands beyond capacity leaves the current document usable', async t => {
  const f = await fixture(t)
  const before = await f.pair.document()
  const proposed = JSON.parse(before.content)
  const client = proposed.clients[0]
  client.project_ids = Array.from({ length: 9500 }, (_, i) => `project-${i}-${'a'.repeat(91)}`)
  assert.ok(Buffer.byteLength(JSON.stringify(proposed)) < 1_048_576)
  assert.ok(Buffer.byteLength(JSON.stringify(proposed, null, 2)) > 1_048_576)
  await assert.rejects(f.pair.replace(JSON.stringify(proposed), before.file_digest, f.headers), { code: 'PAIR_CAPACITY' })
  assert.deepEqual(await f.pair.document(), before)
  assert.equal((await f.pair.authorize(f.headers, 'http', 'test')).strongTrust, true)
  assert.deepEqual(f.revoked, [])
})

test('managed configuration staging preserves an intervening administrator edit', async t => {
  const f = await fixture(t)
  const path = join(f.root, 'extra.json')
  await writeFile(path, '{}')
  const files = new ConfigFiles(f.root, [])
  const document = await files.document('extra.json')
  let checks = 0
  await assert.rejects(files.replace('extra.json', '{"enabled":true}', document.file_digest, async () => {
    if (++checks === 2) await writeFile(path, '{"enabled":false}')
  }), { code: 'CONFIG_CONFLICT' })
  assert.equal(await readFile(path, 'utf8'), '{"enabled":false}')
  assert.ok(!(await readdir(f.root)).some(name => name.endsWith('.tmp')))
  await files.replace('extra.json', '{}', (await files.document('extra.json')).file_digest, async () => {})
  assert.equal(await readFile(path, 'utf8'), '{}')
})

test('configuration preserves exact source and serializes CAS with hot notifications', async t => {
  const f = await fixture(t)
  const source = '// preserved comment\r\n' + f.source
  const notifications = []
  f.config.start(snapshot => snapshot.error === null && notifications.push(snapshot.fileDigest))
  await f.config.replace(source, f.config.current.fileDigest, () => f.pair.requireStrong(f.headers))
  assert.equal(f.config.document().content, source)
  assert.equal(await readFile(f.config.path, 'utf8'), source)
  await delay(60)
  assert.equal(notifications.length, 1)
  const expected = f.config.current.fileDigest
  const results = await Promise.allSettled([
    f.config.replace(source + '\n// first', expected),
    f.config.replace(source + '\n// second', expected)
  ])
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'CONFIG_CONFLICT')
  await writeFile(f.config.path, source + '\n// external')
  for (let i = 0; i < 100 && notifications.length < 3; i++) await delay(10)
  assert.ok(f.config.document().content.endsWith('// external'))
  assert.equal(notifications.length, 3)
})

test('queued configuration writes recheck authorization and failed application stays visible', async t => {
  const f = await fixture(t)
  let permitted = true
  const operation = f.config.replace(f.source + '\n', f.config.current.fileDigest, () => { if (!permitted) throw new Error('revoked') })
  permitted = false
  await assert.rejects(operation, /revoked/)
  assert.equal(await readFile(f.config.path, 'utf8'), f.source)
  f.config.start(() => { throw new Error('consumer failed') })
  await assert.rejects(f.config.replace(f.source + '\n', f.config.current.fileDigest), { code: 'CONFIG_APPLY_FAILED' })
  assert.equal(f.config.current.error, 'CONFIG_APPLY_FAILED')
  assert.deepEqual(f.config.current.appliedHot, [])
})

test('complete configuration routes require strong trust and protect execution bypasses', async t => {
  const f = await fixture(t)
  const app = createServer({ config: f.config, pair: f.pair, store: { getProject: () => ({ id: 'project' }) }, runtime: () => ({}), defaultProjectId: 'project', observability: { record() {} }, ready: () => ({ mode: 'full', blockers: [] }) })
  t.after(() => app.close())
  const response = await app.inject({ url: '/api/v1/config', headers: f.headers })
  assert.equal(response.statusCode, 200)
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.equal(response.json().data.content, f.source)
  const token = await f.pair.issueCredential(f.clientId, false)
  const headers = { ...f.headers, authorization: `Bearer ${token}` }
  for (const [method, url] of [['GET', '/api/v1/config'], ['GET', '/api/v1/config/files/pair'], ['PUT', '/api/v1/config'], ['POST', '/api/v1/calls'], ['POST', '/api/v1/agents/any/messages']]) {
    const response = await app.inject({ method, url, headers })
    assert.equal(response.statusCode, 403, `${method} ${url}`)
    assert.equal(response.json().error.code, 'PERMISSION_DENIED')
  }
})

test('MCP discovery refresh waits for a fresh strong-trust check', async t => {
  const f = await fixture(t)
  let refreshes = 0
  const app = createServer({
    config: f.config, pair: f.pair, store: { getProject: () => ({ id: 'project' }) }, runtime: () => ({}),
    defaultProjectId: 'project', observability: { record() {} }, ready: () => ({ mode: 'full', blockers: [] }),
    refreshMcp: async () => { refreshes++; return 2 }
  })
  t.after(() => app.close())
  const check = t.mock.method(f.pair, 'requireStrong', async () => {
    await Promise.resolve()
    throw new LensError('PERMISSION_DENIED', 403, 'Authorization changed.')
  })
  const denied = await app.inject({ method: 'POST', url: '/api/v1/config/mcp-servers/example/refresh', headers: f.headers, payload: {} })
  assert.equal(denied.statusCode, 403)
  assert.equal(denied.json().error.code, 'PERMISSION_DENIED')
  assert.equal(refreshes, 0)
  check.mock.restore()
  const allowed = await app.inject({ method: 'POST', url: '/api/v1/config/mcp-servers/example/refresh', headers: f.headers, payload: {} })
  assert.equal(allowed.statusCode, 200)
  assert.equal(allowed.json().data.tool_count, 2)
  assert.equal(refreshes, 1)
})

test('additional configuration uses server-listed filenames and version checks', async t => {
  const f = await fixture(t)
  await writeFile(join(f.root, 'extra.json'), '{}')
  const files = new ConfigFiles(f.root, [f.config.path, f.pair.path])
  assert.deepEqual(await files.list(), ['extra.json'])
  await assert.rejects(files.document('../pair.json'), { code: 'CONFIG_FILE_NOT_FOUND' })
  const current = await files.document('extra.json')
  await files.replace('extra.json', '{"enabled":true}', current.file_digest, () => f.pair.requireStrong(f.headers))
  await assert.rejects(files.replace('extra.json', '{}', current.file_digest, () => f.pair.requireStrong(f.headers)), { code: 'CONFIG_CONFLICT' })
})

for (const change of ['downgrade', 'revoke', 'remove', 'edit']) test(`Pair staging cannot overwrite a concurrent ${change}`, async t => {
  const f = await fixture(t)
  const original = await f.pair.document()
  const admin = JSON.parse(original.content)
  if (change === 'downgrade') { admin.clients[0].strongTrust = false; admin.clients[0].permissions = ['project.read'] }
  if (change === 'revoke') { admin.clients[0].isVerified = false; admin.clients[0].state = 'revoked'; admin.clients[0].auth_epoch++ }
  if (change === 'remove') admin.clients = []
  if (change === 'edit') admin.clients[0].label = 'administrator change'
  const adminSource = JSON.stringify(admin)
  const requireStrong = f.pair.requireStrong.bind(f.pair)
  let checks = 0
  t.mock.method(f.pair, 'requireStrong', async (headers, permission) => {
    if (++checks === 2) {
      const { readdir } = await import('node:fs/promises')
      assert.ok((await readdir(`${f.pair.path}.staging`)).some(name => name.endsWith('.tmp')), 'recheck follows staging')
      await writeFile(f.pair.path, adminSource)
    }
    return requireStrong(headers, permission)
  })
  const expected = change === 'edit' ? 'CONFIG_CONFLICT' : change === 'downgrade' ? 'PERMISSION_DENIED' : change === 'revoke' ? 'CLIENT_REVOKED' : 'CLIENT_UNVERIFIED'
  await assert.rejects(f.pair.replace(original.content, original.file_digest, f.headers), { code: expected })
  assert.equal(checks, 2)
  assert.equal(await readFile(f.pair.path, 'utf8'), adminSource)
  const { readdir } = await import('node:fs/promises')
  assert.ok((await readdir(`${f.pair.path}.staging`)).every(name => !name.endsWith('.tmp')))
})

for (const unreadable of ['deleted', 'directory']) test(`unreadable configuration (${unreadable}) omits cached content and recovers`, async t => {
  const f = await fixture(t)
  const { mkdir } = await import('node:fs/promises')
  const { createHash } = await import('node:crypto')
  const active = f.config.current.digest
  f.config.start(() => {})
  await rm(f.config.path)
  if (unreadable === 'directory') await mkdir(f.config.path)
  for (let i = 0; i < 100 && !f.config.document().content_omitted; i++) await delay(10)
  const missing = f.config.document()
  assert.equal(missing.content, null)
  assert.equal(missing.content_omitted, true)
  assert.equal(missing.file_valid, false)
  assert.equal(missing.file_size_bytes, '0')
  assert.equal(missing.active_config_digest, active)
  assert.equal(missing.validation_errors[0].code, 'CONFIG_INVALID')
  if (unreadable === 'directory') await rm(f.config.path, { recursive: true })
  const restored = f.source + '\n// restored file'
  await writeFile(f.config.path, restored)
  for (let i = 0; i < 100 && f.config.document().content !== restored; i++) await delay(10)
  const current = f.config.document()
  assert.equal(current.content, restored)
  assert.equal(current.content_omitted, false)
  assert.equal(current.file_valid, true)
  assert.equal(current.file_digest, createHash('sha256').update(restored).digest('hex'))
  await f.config.replace(restored + '\n', current.file_digest)
  assert.equal(f.config.document().content, restored + '\n')
})

test('invalid but readable configuration returns its actual text and matching digest', async t => {
  const f = await fixture(t)
  const { createHash } = await import('node:crypto')
  f.config.start(() => {})
  await writeFile(f.config.path, '{invalid')
  for (let i = 0; i < 100 && f.config.current.error === null; i++) await delay(10)
  const invalid = f.config.document()
  assert.equal(invalid.content, '{invalid')
  assert.equal(invalid.content_omitted, false)
  assert.equal(invalid.file_valid, false)
  assert.equal(invalid.file_digest, createHash('sha256').update(invalid.content).digest('hex'))
})

test('OpenAPI declares Pair bearer auth and 401 only on protected operations', async t => {
  const f = await fixture(t)
  const app = createServer({ config: f.config, pair: f.pair, events: { instanceEpoch: 'test' }, store: { getProject: () => ({ id: 'project' }) },
    runtime: () => ({}), defaultProjectId: 'project', observability: { record() {} }, ready: () => ({ mode: 'full', blockers: [] }) })
  try {
    const response = await app.inject({ url: '/api/v1/openapi.json', headers: f.headers })
    assert.equal(response.statusCode, 200, response.body)
    const spec = response.json()
    assert.equal(spec.components.securitySchemes.PairBearer.type, 'http')
    assert.equal(spec.components.securitySchemes.PairBearer.scheme, 'bearer')
    assert.equal(spec.security, undefined)
    for (const [path, methods] of Object.entries(spec.paths)) {
      for (const operation of Object.values(methods)) {
        if (path.startsWith('/api/v1/') && !path.startsWith('/api/v1/pair/')) {
          assert.deepEqual(operation.security, [{ PairCookie: [] }, { PairBearer: [] }], path)
          assert.equal(operation.responses['401'].content['application/json'].schema.$ref, '#/components/schemas/Error')
        } else {
          assert.equal(operation.security, undefined, path)
          if (!path.startsWith('/api/v1/')) assert.equal(operation.responses['401'], undefined, path)
        }
      }
    }
    const denied = await app.inject({ url: '/api/v1/config', headers: { ...f.headers, authorization: '' } })
    assert.equal(denied.statusCode, 401)
    assert.equal(denied.json().error.code, 'CLIENT_CREDENTIAL_INVALID')
    const { Ajv } = await import('ajv')
    const validate = new Ajv({ strict: false }).compile(spec.components.schemas.Error)
    assert.equal(validate(denied.json()), true)
    assert.equal((await app.inject({ url: '/health/live' })).statusCode, 200)
  } finally { await app.close() }
})


test('main configuration staging preserves an intervening administrator edit', async t => {
  const f = await fixture(t)
  const external = f.source + '\n// administrator edit'
  let checks = 0
  await assert.rejects(f.config.replace(f.source + '\n// submitted edit', f.config.current.fileDigest, async () => {
    if (++checks === 2) {
      assert.ok((await readdir(`${f.config.path}.staging`)).some(name => name.endsWith('.tmp')))
      await writeFile(f.config.path, external)
    }
  }), { code: 'CONFIG_CONFLICT' })
  assert.equal(await readFile(f.config.path, 'utf8'), external)
  assert.ok(!(await readdir(f.root)).some(name => name.endsWith('.tmp')))
  assert.deepEqual(await readdir(`${f.config.path}.staging`), [])
  await f.config.load()
  await f.config.replace(f.source, f.config.current.fileDigest)
  assert.equal(await readFile(f.config.path, 'utf8'), f.source)
  assert.deepEqual(await readdir(`${f.config.path}.staging`), [])
})
