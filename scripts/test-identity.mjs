import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { URL } from 'node:url'
import { componentIdentity } from '../src/core/identity.ts'

test('component identity reports the bundled RPC source digest separately from integer versions', () => {
  const source = readFileSync(new URL('../proto/executor.proto', import.meta.url), 'utf8').replace(/\r\n/gu, '\n')
  const identity = componentIdentity()
  assert.equal(identity.protocolDigests['core-executor-rpc'], createHash('sha256').update(source).digest('hex'))
  assert.ok(Number.isInteger(identity.protocols['core-executor-rpc']))
})
