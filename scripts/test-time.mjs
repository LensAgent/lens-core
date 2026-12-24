import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runLocalProgram } from '../src/runtime/ptc.ts'

test('PTC exposes the system clock and local date without a tool call', async () => {
  const start = Date.now()
  const result = await runLocalProgram({
    language: 'javascript', program: 'return [Date.now(), new Date().getTimezoneOffset()]',
    signal: new globalThis.AbortController().signal, timeoutMs: 5000, capabilityIds: [], maxToolCalls: 0, execute: async () => assert.fail()
  })
  assert.ok(result.value[0] >= start && result.value[0] <= Date.now())
  assert.equal(result.value[1], new Date().getTimezoneOffset())
})
