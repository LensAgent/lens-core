import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { appendCompressedLog, compactCompressedLog, LOG_BLOCK_BYTES, scanCompressedLines } from '../src/store/compressed-log.ts'

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'lens-log-streaming-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test('streamed lines preserve split UTF-8 and CRLF across hot and cold blocks', async t => {
  const path = join(await directory(t), 'lines.zlog')
  const first = `${'a'.repeat(LOG_BLOCK_BYTES - 1)}中😀`
  await appendCompressedLog(path, Buffer.from(`${first}\r\nsecond\ntail`))
  for (let pass = 0; pass < 2; pass++) {
    const lines = []
    const state = await scanCompressedLines(path, line => { lines.push(line) }, LOG_BLOCK_BYTES + 32)
    assert.deepEqual(lines, pass === 0 ? [first, 'second'] : [first, 'second', 'tail'])
    assert.equal(state.incompleteTail, pass === 0)
    if (pass === 0) {
      await appendCompressedLog(path, Buffer.from('\n'))
      await compactCompressedLog(path)
    }
  }
})

test('streamed records remain bounded and malformed UTF-8 is rejected', async t => {
  const path = join(await directory(t), 'lines.zlog')
  await appendCompressedLog(path, Buffer.from('12345678'))
  await assert.rejects(scanCompressedLines(path, () => {}, 7), { code: 'COMPRESSED_LOG_LIMIT' })
  await appendCompressedLog(path, Buffer.from([0xff, 10]))
  await assert.rejects(scanCompressedLines(path, () => {}, 32), { code: 'COMPRESSED_LOG_CORRUPT' })
})
