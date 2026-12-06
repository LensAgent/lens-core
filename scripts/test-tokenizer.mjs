import assert from 'node:assert/strict'
import { test } from 'node:test'
import { estimateRequest, estimateTokens, tokenSlice } from '../src/runtime/tokenizer.ts'

test('the current estimator accounts for large whitespace runs inside requests', () => {
  const request = content => estimateRequest({ messages: [{ role: 'user', content }] })
  const plain = request('x')
  const padded = request(' '.repeat(200000) + 'x')
  assert.equal(padded.expected - plain.expected, 50000)
  assert.equal(padded.version, 3)
  assert.ok(padded.safe > padded.expected)
  for (const content of ['    indented code', '\t\t\n', '中文 😀', '{"nested":    "value"}']) {
    assert.ok(estimateTokens(content).expected > 0)
    for (const fromEnd of [false, true]) {
      const clipped = tokenSlice(content, 3, fromEnd)
      assert.ok(estimateTokens(clipped).expected <= 3)
      assert.ok(clipped.isWellFormed())
    }
  }
})
