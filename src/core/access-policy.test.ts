import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isRelayed, loopbackAddress, qualifiesForAutoApproval } from './access-policy.ts'

/**
 * The rule that decides whether a caller reaches the API without a person agreeing.
 *
 * The case that makes the third condition necessary is not obvious: Facet's host proxies browser traffic to Core
 * from loopback, so judging locality by socket address alone would extend Facet's own locality to every caller
 * that can reach Facet, from any machine.
 */
describe('loopbackAddress', () => {
  it('accepts this machine', () => {
    for (const address of ['127.0.0.1', '127.1.2.3', '::1', '::ffff:127.0.0.1']) {
      assert.equal(loopbackAddress(address), true, address)
    }
  })

  it('refuses another machine', () => {
    for (const address of ['10.79.192.38', '192.168.1.5', 'fe80::1', '8.8.8.8', '::ffff:10.0.0.1']) {
      assert.equal(loopbackAddress(address), false, address)
    }
  })

  it('refuses something that merely starts with 127', () => {
    assert.equal(loopbackAddress('127.0.0.1.example.com'), false)
    assert.equal(loopbackAddress('1270.0.0.1'), false)
  })

  it('refuses an absent address, because a non-IP socket cannot be shown to be local', () => {
    assert.equal(loopbackAddress(undefined), false)
  })
})

describe('isRelayed', () => {
  it('detects the headers a proxy adds', () => {
    for (const name of ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'forwarded', 'via']) {
      assert.equal(isRelayed({ [name]: '10.0.0.1' }), true, name)
    }
  })

  it('handles a header repeated by more than one hop', () => {
    assert.equal(isRelayed({ 'x-forwarded-for': ['10.0.0.1', '10.0.0.2'] }), true)
  })

  it('ignores an empty value, which carries no claim', () => {
    assert.equal(isRelayed({ 'x-forwarded-for': '' }), false)
    assert.equal(isRelayed({ 'x-forwarded-for': '   ' }), false)
    assert.equal(isRelayed({ 'x-forwarded-for': [] }), false)
  })

  it('says nothing is relayed for an ordinary request', () => {
    assert.equal(isRelayed({ 'x-lens-client-kind': 'native', 'content-type': 'application/json' }), false)
    assert.equal(isRelayed({}), false)
  })
})

describe('qualifiesForAutoApproval', () => {
  it('approves a native component connecting directly from this machine', () => {
    assert.equal(qualifiesForAutoApproval('native', '127.0.0.1', {}), true)
  })

  it('refuses a browser, however local', () => {
    // A web page can reach 127.0.0.1, and the fingerprint is whatever the other end says it is.
    assert.equal(qualifiesForAutoApproval('browser', '127.0.0.1', {}), false)
  })

  it('refuses a native caller from another machine', () => {
    assert.equal(qualifiesForAutoApproval('native', '10.79.192.38', {}), false)
  })

  it('refuses anything relayed, which is what closes the proxy path', () => {
    // A remote caller reaching Facet and claiming to be native arrives at Core from loopback. Without this it
    // would be approved automatically.
    assert.equal(qualifiesForAutoApproval('native', '127.0.0.1', { 'x-forwarded-for': '203.0.113.9' }), false)
    assert.equal(qualifiesForAutoApproval('native', '::1', { via: '1.1 facet' }), false)
  })
})
