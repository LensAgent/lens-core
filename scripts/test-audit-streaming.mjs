import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { TaskAuditReader } from '../src/runtime/task-audit.ts'
import { sha256 } from '../src/runtime/model-audit.ts'
import { appendCompressedLog, compactCompressedLog, LOG_MAGIC, LOG_BLOCK_BYTES, scanCompressedLines } from '../src/store/compressed-log.ts'

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'lens-audit-streaming-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

async function writeEvents(path, events) {
  let previous = null
  let sequence = 0
  for (const event of events) {
    const record = { ...event, segment_id: 'segment', sequence: ++sequence, previous_hash: previous }
    const hash = sha256(JSON.stringify(record))
    await appendCompressedLog(path, Buffer.from(`${JSON.stringify({ ...record, hash })}\n`))
    previous = hash
  }
}

test('audit pagination works beyond 1000 segments and still checks later unrelated segments', async t => {
  const root = await directory(t)
  for (let index = 0; index < 1000; index++) {
    await writeFile(join(root, `${String(index).padStart(4, '0')}.zlog`), LOG_MAGIC)
  }
  await writeEvents(join(root, '1000.zlog'), [
    { context: { projectId: 'p', taskId: 't' }, value: 'first' },
    { context: { projectId: 'p', taskId: 't' }, value: 'second' }
  ])
  const reader = new TaskAuditReader(root)
  const first = await reader.query('p', 't', 1)
  assert.equal(first.items[0].value, 'first')
  const second = await reader.query('p', 't', 1, first.next_cursor)
  assert.equal(second.items[0].value, 'second')
  assert.equal(second.next_cursor, null)
  await appendCompressedLog(join(root, '1001.zlog'), Buffer.from('{"context":{"projectId":"other"}}\n'))
  await assert.rejects(reader.query('p', 't', 1), { code: 'AUDIT_INTEGRITY_ERROR' })
})

test('valid audit history above 32 MiB remains queryable with lossless byte-bounded pages', async t => {
  const root = await directory(t)
  const padding = 'x'.repeat(512 * 1024)
  await writeEvents(join(root, 'segment.zlog'), Array.from({ length: 66 }, (_, index) => ({
    context: { projectId: 'p', taskId: 't' }, index, padding: index === 65 ? '' : padding
  })))
  const reader = new TaskAuditReader(root)
  const first = await reader.query('p', 't', 500)
  assert.ok(first.items.length > 0 && first.items.length < 66)
  assert.ok(Buffer.byteLength(JSON.stringify(first.items)) <= 32 * 1024 * 1024)
  const second = await reader.query('p', 't', 500, first.next_cursor)
  assert.deepEqual([...first.items, ...second.items].map(event => event.index), Array.from({ length: 66 }, (_, index) => index))
  assert.equal(second.next_cursor, null)
})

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
