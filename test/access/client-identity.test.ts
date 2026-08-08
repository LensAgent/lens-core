import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { canonicalizeMac, identifyClient } from '../../apps/server/src/modules/access/client-identity.js'

describe('client identity', () => {
  it('canonicalizes native MAC addresses and hashes the exact v1 payload', () => {
    const identity = identifyClient({
      'x-lens-client-kind': 'native',
      'x-lens-client-mac': '00-11-22-AA-BB-CC',
      'x-lens-hardware-id': '\tdevice-1 '
    })
    const payload = 'lens-client-id-v1\nkind=native\nmac=00:11:22:aa:bb:cc\nhardware_id_b64=ZGV2aWNlLTE'
    const expected = `sha256:${createHash('sha256').update(payload).digest('hex')}`
    expect(identity).toMatchObject({
      clientKind: 'native',
      mac: '00:11:22:aa:bb:cc',
      hardwareId: 'device-1',
      clientId: expected
    })
  })

  it('rejects malformed identities', () => {
    expect(() => canonicalizeMac('not-a-mac')).toThrow(/MAC/)
    expect(() => identifyClient({ 'x-lens-client-kind': 'browser' })).toThrow(/fingerprint/i)
  })
})
