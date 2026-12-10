import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { PairStore } from '../src/core/access.ts'
import { assertRequestOrigin, isRelayed, localPairingRequest, loopbackAddress } from '../src/core/access-policy.ts'
import { withPairFileLock, writePairFile } from '../src/core/pair-file.ts'

const NATIVE = { 'x-lens-client-kind': 'native', 'x-lens-client-mac': 'aa:bb:cc:dd:ee:ff', 'x-lens-hardware-id': 'synthetic-native' }
const BROWSER = { 'x-lens-client-kind': 'browser', 'x-lens-browser-fingerprint': 'synthetic-browser' }
async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lens-pair-v2-')))
  const revoked = []
  const store = new PairStore(root, 'pair.json', clientId => revoked.push(clientId))
  await store.load()
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }) })
  return { root, store, revoked }
}
async function edit(store, change) {
  await withPairFileLock(store.path, async () => {
    const document = JSON.parse(await readFile(store.path, 'utf8'))
    change(document.clients[0], document)
    document.revision++
    await writePairFile(store.path, JSON.stringify(document))
  })
  await store.reload()
}
async function pair(store, headers = BROWSER, local = true) {
  const started = store.startPair(headers, local)
  const authenticated = { ...headers, cookie: `${store.cookieName}=${started.credential}` }
  await store.confirmPair(authenticated, started.status.request_id, 'project-a')
  await edit(store, row => { row.state = 'active'; row.isVerified = true; row.policy_revision++ })
  return { headers: authenticated, credential: started.credential, clientId: started.status.client_id }
}

test('unknown API requests never auto-admit native callers or write pairing records', async t => {
  const { store } = await fixture(t)
  for (const headers of [NATIVE, BROWSER]) await assert.rejects(store.authorize(headers, 'http', 'request', true, '127.0.0.1'), { code: 'CLIENT_UNVERIFIED' })
  assert.deepEqual(JSON.parse(await readFile(store.path, 'utf8')).clients, [])
})

test('only receipt possession confirms a pending pairing; confirmation retries are idempotent', async t => {
  const { store } = await fixture(t)
  const started = store.startPair(BROWSER, true)
  assert.match(started.credential, /^[A-Za-z0-9_-]{43}$/u)
  assert.deepEqual(JSON.parse(await readFile(store.path, 'utf8')).clients, [])
  await assert.rejects(store.confirmPair(BROWSER, started.status.request_id, 'project-a'), { code: 'PAIR_REQUEST_EXPIRED' })
  const headers = { ...BROWSER, cookie: `${store.cookieName}=${started.credential}` }
  const pending = await store.confirmPair(headers, started.status.request_id, 'project-a')
  assert.equal(pending.status, 'pending')
  assert.equal((await store.confirmPair(headers, started.status.request_id, 'project-a')).status, 'pending')
  const document = JSON.parse(await readFile(store.path, 'utf8'))
  assert.equal(document.clients.length, 1)
  assert.equal(document.clients[0].auto_approve, true)
  assert.equal(document.clients[0].isVerified, false)
  assert.equal(JSON.stringify(document).includes(started.credential), false)
  await assert.rejects(store.authorize(headers, 'http', 'request'), { code: 'CLIENT_UNVERIFIED' })
})

test('active credentials are required even on loopback, and a fingerprint cannot replace them', async t => {
  const { store } = await fixture(t)
  const paired = await pair(store, NATIVE)
  assert.equal((await store.authorize(paired.headers, 'http', 'request')).strongTrust, true)
  await assert.rejects(store.authorize(NATIVE, 'http', 'request', true, '127.0.0.1'), { code: 'CLIENT_CREDENTIAL_INVALID' })
  assert.equal(store.status(NATIVE).status, 'recovery_required')
  assert.throws(() => store.startPair(NATIVE, true), { code: 'PAIR_RECOVERY_REQUIRED' })
})

test('ordinary authentication does not reload the pairing file', async t => {
  const { store } = await fixture(t)
  const paired = await pair(store)
  t.mock.method(store, 'reload', async () => { throw new Error('request performed disk reload') })
  assert.equal((await store.authorize(paired.headers, 'http', 'request')).clientId, paired.clientId)
})

test('remote confirmation never qualifies for automatic approval', async t => {
  const { store } = await fixture(t)
  const started = store.startPair(BROWSER, false)
  await store.confirmPair({ ...BROWSER, authorization: `Bearer ${started.credential}` }, started.status.request_id, 'project-a')
  const row = JSON.parse(await readFile(store.path, 'utf8')).clients[0]
  assert.equal(row.auto_approve, false)
  assert.deepEqual(row.permissions, ['project.read'])
  assert.deepEqual(row.project_ids, ['project-a'])
})

test('revocation and explicit recovery never resurrect the old run authority', async t => {
  const { store, revoked } = await fixture(t)
  const paired = await pair(store)
  const initial = (await store.authorize(paired.headers, 'http', 'request')).authorization
  await edit(store, row => { row.state = 'revoked'; row.isVerified = false; row.auto_approve = false; row.auth_epoch++; row.policy_revision++ })
  assert.equal(store.status(paired.headers).status, 'revoked')
  assert.throws(() => store.startPair(BROWSER, true), { code: 'CLIENT_REVOKED' })
  assert.ok(revoked.includes(paired.clientId))
  await edit(store, row => { row.state = 'pending'; row.credentialHash = null; row.request_id = null; row.request_expires_at = null; row.auth_epoch++; row.policy_revision++ })
  const replacement = await pair(store)
  const next = (await store.authorize(replacement.headers, 'http', 'request')).authorization
  assert.ok(next.authEpoch > initial.authEpoch)
  assert.throws(() => store.validateAuthority(initial, 'project.read', 'project-a'), { code: 'AUTHORIZATION_REVOKED' })
  await assert.rejects(store.authorize(paired.headers, 'http', 'request'), { code: 'CLIENT_CREDENTIAL_INVALID' })
})

test('current permission reductions narrow an existing run without changing its initial ceiling', async t => {
  const { store } = await fixture(t)
  const paired = await pair(store)
  const initial = (await store.authorize(paired.headers, 'http', 'request')).authorization
  await edit(store, row => { row.permissions = ['project.read']; row.project_ids = ['project-a']; row.policy_revision++ })
  assert.deepEqual(store.validateAuthority(initial, 'project.read', 'project-a').permissions, ['project.read'])
  assert.throws(() => store.validateAuthority(initial, 'file.write', 'project-a'), { code: 'PERMISSION_DENIED' })
  assert.throws(() => store.validateAuthority(initial, 'project.read', 'project-b'), { code: 'PERMISSION_DENIED' })
})

test('a candidate issued before explicit recovery cannot bind to the replacement identity epoch', async t => {
  const { store } = await fixture(t)
  const first = store.startPair(BROWSER, true)
  const second = store.startPair(BROWSER, true)
  await store.confirmPair({ ...BROWSER, authorization: `Bearer ${first.credential}` }, first.status.request_id, 'project-a')
  await edit(store, row => { row.credentialHash = null; row.request_id = null; row.request_expires_at = null; row.auto_approve = false; row.auth_epoch++; row.policy_revision++ })
  await assert.rejects(store.confirmPair({ ...BROWSER, authorization: `Bearer ${second.credential}` }, second.status.request_id, 'project-a'), { code: 'PAIR_REQUEST_EXPIRED' })
  assert.equal(store.status(BROWSER).status, 'unpaired')
})

test('invalid authoritative state fails closed until a complete valid snapshot loads', async t => {
  const { store } = await fixture(t)
  const paired = await pair(store)
  const source = await readFile(store.path, 'utf8')
  await writeFile(store.path, '{')
  await assert.rejects(store.reload(), { code: 'PAIR_FILE_INVALID' })
  await assert.rejects(store.authorize(paired.headers, 'http', 'request'), { code: 'AUTHORIZATION_UNAVAILABLE' })
  await writeFile(store.path, source)
  await store.reload()
  assert.equal((await store.authorize(paired.headers, 'http', 'request')).clientId, paired.clientId)
})

test('local proxy eligibility and origin checks do not trust remote forwarded claims', () => {
  const relay = { host: '127.0.0.1:4317', 'x-forwarded-for': '127.0.0.1', 'x-forwarded-host': 'localhost:4173', 'x-forwarded-proto': 'http', origin: 'http://localhost:4173' }
  assert.equal(localPairingRequest('127.0.0.1', relay), true)
  assert.equal(assertRequestOrigin(relay, '127.0.0.1', false, '127.0.0.1'), true)
  assert.equal(assertRequestOrigin({ ...relay, origin: 'https://localhost:4173' }, '127.0.0.1', false, '127.0.0.1'), false)
  assert.equal(assertRequestOrigin({ ...relay, 'x-forwarded-proto': 'https', origin: 'https://localhost:4173' }, '127.0.0.1', false, '127.0.0.1'), true)
  assert.equal(localPairingRequest('192.0.2.1', relay), false)
  assert.equal(localPairingRequest('127.0.0.1', { ...relay, 'x-forwarded-for': '192.0.2.1' }), false)
  assert.equal(assertRequestOrigin({ ...relay, origin: 'https://example.invalid' }, '127.0.0.1', false, '127.0.0.1'), false)
  assert.equal(assertRequestOrigin({ host: 'example.invalid', origin: 'http://example.invalid' }, '127.0.0.1', false, '127.0.0.1'), false)
  assert.equal(assertRequestOrigin({ ...relay, 'sec-fetch-site': 'cross-site' }, '127.0.0.1', false, '127.0.0.1'), false)
  assert.equal(loopbackAddress('127.0.0.1.example.invalid'), false)
  assert.equal(loopbackAddress('::ffff:127.0.0.1'), true)
  assert.equal(isRelayed({ forwarded: 'for=192.0.2.1' }), true)
})
