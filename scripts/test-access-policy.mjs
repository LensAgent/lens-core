import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { PairStore } from '../src/core/access.ts'
import { isRelayed, loopbackAddress, qualifiesForAutoApproval } from '../src/core/access-policy.ts'

/**
 * Admitting a component that runs on this machine, without admitting anything else.
 *
 * The condition that is easy to miss is the third one. Facet's host proxies browser traffic to Core from
 * loopback, so a rule that judged locality by the socket alone would extend Facet's locality to every caller
 * behind it: a request arriving at Facet from any machine, claiming to be native, would reach Core over loopback.
 */

const NATIVE = { 'x-lens-client-kind': 'native', 'x-lens-client-mac': 'aa:bb:cc:dd:ee:ff', 'x-lens-hardware-id': 'hw-1' }
const BROWSER = { 'x-lens-client-kind': 'browser', 'x-lens-browser-fingerprint': 'fp-1' }

const withStore = async (body) => {
  const root = mkdtempSync(join(tmpdir(), 'lens-pair-'))
  const store = new PairStore(root, 'config/pair.json', () => {})
  await store.load()
  try {
    return await body(store, root)
  } finally {
    store.close()
    rmSync(root, { recursive: true, force: true })
  }
}

const records = (root) => JSON.parse(readFileSync(join(root, 'config/pair.json'), 'utf8')).clients

test('a native component on this machine is admitted on first contact, with no credential', async () => {
  await withStore(async (store, root) => {
    const ingress = await store.authorize(NATIVE, 'http', 'r1', true, '127.0.0.1')
    assert.equal(ingress.source, 'user')
    // Ordinary access and nothing more: raw configuration holds Provider credentials and still needs one issued.
    assert.equal(ingress.strongTrust, false)
    const [record] = records(root)
    assert.equal(record.isVerified, true)
    assert.equal(record.strongTrust, false)
    assert.equal(record.credentialHash, null)
    assert.match(record.label, /Approved automatically/u)
  })
})

test('a browser is refused however local it is, and recorded for someone to approve', async () => {
  // A page can reach 127.0.0.1, and the fingerprint is whatever the other end says it is.
  await withStore(async (store, root) => {
    await assert.rejects(store.authorize(BROWSER, 'http', 'r1', true, '127.0.0.1'), (error) => error.code === 'CLIENT_UNVERIFIED')
    const [record] = records(root)
    assert.equal(record.client_kind, 'browser')
    assert.equal(record.isVerified, false)
    assert.equal(record.label, null)
  })
})

test('a native claim relayed by a proxy is refused, which is what closes the Facet path', async () => {
  await withStore(async (store) => {
    const relayed = { ...NATIVE, 'x-forwarded-for': '203.0.113.9' }
    await assert.rejects(store.authorize(relayed, 'http', 'r1', true, '127.0.0.1'), (error) => error.code === 'CLIENT_UNVERIFIED')
  })
})

test('a native caller from another machine is refused', async () => {
  await withStore(async (store) => {
    await assert.rejects(store.authorize(NATIVE, 'https', 'r1', true, '10.79.192.38'), (error) => error.code === 'CLIENT_UNVERIFIED')
  })
})

test('a revoked client stays refused, even locally', async () => {
  // Otherwise revoking an approval would be undone by the next request the client made.
  await withStore(async (store, root) => {
    await store.authorize(NATIVE, 'http', 'r1', true, '127.0.0.1')
    const current = records(root)
    current[0].isVerified = false
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(root, 'config/pair.json'), `${JSON.stringify({ clients: current }, null, 2)}\n`)
    await assert.rejects(store.authorize(NATIVE, 'http', 'r2', true, '127.0.0.1'), (error) => error.code === 'CLIENT_UNVERIFIED')
  })
})

test('an issued credential still grants strong trust, and only while it is presented', async () => {
  await withStore(async (store, root) => {
    await store.authorize(NATIVE, 'http', 'r1', true, '127.0.0.1')
    const clientId = records(root)[0].client_id
    const token = await store.issueCredential(clientId, true)

    const withToken = await store.authorize({ ...NATIVE, authorization: `Bearer ${token}` }, 'http', 'r2', true, '127.0.0.1')
    assert.equal(withToken.strongTrust, true)

    // The same client, admitted locally but presenting nothing, gets ordinary access only. Strong trust follows
    // the credential rather than the network, so raw configuration cannot be reached by being local.
    const withoutToken = await store.authorize(NATIVE, 'http', 'r3', true, '127.0.0.1')
    assert.equal(withoutToken.strongTrust, false)
  })
})

test('a credential is still required for anything not admitted locally', async () => {
  await withStore(async (store, root) => {
    await assert.rejects(store.authorize(BROWSER, 'http', 'r1', true, '127.0.0.1'), (error) => error.code === 'CLIENT_UNVERIFIED')
    const clientId = records(root)[0].client_id
    await store.issueCredential(clientId, false)
    // Verified but presenting no credential, and a browser so never admitted locally.
    await assert.rejects(store.authorize(BROWSER, 'http', 'r2', true, '127.0.0.1'), (error) => error.code === 'CLIENT_CREDENTIAL_INVALID')
  })
})

test('raw configuration is unreachable without a credential, local or not', async () => {
  // `requireStrong` asks for authority without a peer address, so the local exemption never applies to it.
  await withStore(async (store) => {
    await store.authorize(NATIVE, 'http', 'r1', true, '127.0.0.1')
    await assert.rejects(store.requireStrong(NATIVE), (error) => error.code === 'CLIENT_CREDENTIAL_INVALID')
  })
})

test('the rule itself', () => {
  assert.equal(qualifiesForAutoApproval('native', '127.0.0.1', {}), true)
  assert.equal(qualifiesForAutoApproval('browser', '127.0.0.1', {}), false)
  assert.equal(qualifiesForAutoApproval('native', '10.79.192.38', {}), false)
  assert.equal(qualifiesForAutoApproval('native', '127.0.0.1', { via: '1.1 facet' }), false)
  // Every octet checked rather than the `127.` prefix, so a name that merely starts with it cannot pass.
  assert.equal(loopbackAddress('127.0.0.1.example.com'), false)
  assert.equal(loopbackAddress('::ffff:127.0.0.1'), true)
  assert.equal(isRelayed({ 'x-forwarded-for': ['10.0.0.1', '10.0.0.2'] }), true)
  assert.equal(isRelayed({ 'x-forwarded-for': '  ' }), false)
})
