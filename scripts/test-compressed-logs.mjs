import { readCompressedLines } from './helpers/compressed-lines.mjs'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { test } from 'node:test'
import { mkdtemp, readFile, writeFile, rm, readdir, stat, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LOG_MAGIC, LOG_BLOCK_BYTES, appendCompressedLog, compactCompressedLog, encodeLogBlocks, readCompressedLog } from '../src/store/compressed-log.ts'
import { EventLog, readEventLog, readLatestEventLog } from '../src/store/event-log.ts'
import { Observability } from '../src/runtime/observability.ts'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'lens-zstd-log-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test('binary log preserves bytes across block boundaries and bounds decoded input', async t => {
  const path = join(await fixture(t), 'events.zlog')
  const source = Buffer.concat([Buffer.from('\ufeff中文😀\0'), Buffer.alloc(LOG_BLOCK_BYTES + 17, 65), Buffer.from('\n')])
  await appendCompressedLog(path, source, true)
  const stored = await readFile(path)
  assert.deepEqual(stored.subarray(0, 8), LOG_MAGIC)
  const decoded = await readCompressedLog(path, source.length)
  assert.deepEqual(decoded.bytes, source)
  assert.equal(decoded.incompleteTail, false)
  await assert.rejects(readCompressedLog(path, source.length - 1), { code: 'COMPRESSED_LOG_LIMIT' })
})

test('missing tail bytes are distinct from a damaged complete frame or invalid legacy format', async t => {
  const path = join(await fixture(t), 'events.zlog')
  const first = Buffer.from('{"sequence":1}\n')
  const second = Buffer.from('{"sequence":2}\n')
  await appendCompressedLog(path, first)
  await appendCompressedLog(path, second)
  const complete = await readFile(path)
  await writeFile(path, complete.subarray(0, complete.length - 1))
  const partial = await readCompressedLines(path, 4096)
  assert.deepEqual(partial.lines, ['{"sequence":1}'])
  assert.equal(partial.incompleteTail, true)
  await writeFile(path, complete)
  await compactCompressedLog(path)
  const corrupt = await readFile(path)
  corrupt[corrupt.length - 1] ^= 1
  await writeFile(path, corrupt)
  await assert.rejects(readCompressedLog(path), { code: 'COMPRESSED_LOG_CORRUPT' })
  const block = encodeLogBlocks(second)
  block.writeUInt32LE(block.readUInt32LE(0) - 1, 0)
  await writeFile(path, Buffer.concat([LOG_MAGIC, block.subarray(0, block.length - 1)]))
  await assert.rejects(readCompressedLog(path), { code: 'COMPRESSED_LOG_CORRUPT' })
  await writeFile(path, '{"old":"JSONL"}\n')
  await assert.rejects(appendCompressedLog(path, first), { code: 'COMPRESSED_LOG_FORMAT' })
  assert.equal(await readFile(path, 'utf8'), '{"old":"JSONL"}\n')
})

test('background cooling reblocks exact logical bytes and never replaces an incomplete file', async t => {
  const path = join(await fixture(t), 'audit.zlog')
  const records = Array.from({ length: 40 }, (_, sequence) => Buffer.from(`${JSON.stringify({ sequence, content: 'repeated evidence '.repeat(100) })}\n`))
  for (const record of records) await appendCompressedLog(path, record)
  const before = (await stat(path)).size
  await compactCompressedLog(path)
  assert.deepEqual((await readCompressedLog(path)).bytes, Buffer.concat(records))
  assert.ok((await stat(path)).size < before)
  const complete = await readFile(path)
  const incomplete = complete.subarray(0, complete.length - 1)
  await writeFile(path, incomplete)
  await assert.rejects(compactCompressedLog(path), { code: 'COMPRESSED_LOG_CORRUPT' })
  assert.deepEqual(await readFile(path), incomplete)
})

test('EventLog verifies its chain from zstd bytes and rejects incomplete snapshots', async t => {
  const root = await fixture(t)
  const log = new EventLog(root, 'events.zlog', true)
  await log.load()
  log.append(1, { content: '中文\0原文', values: [null, 1] })
  log.append(2, { content: 'second' })
  await log.close()
  assert.deepEqual((await readEventLog(log.path)).map(record => record.revision), [1, 2])
  const bytes = await readFile(log.path)
  await writeFile(log.path, bytes.subarray(0, bytes.length - 2))
  await assert.rejects(readEventLog(log.path), { code: 'EVENT_LOG_INVALID' })
})

test('EventLog streaming startup and latest-state reads do not retain the full history', async t => {
  const root = await fixture(t)
  const log = new EventLog(root, 'events.zlog', false)
  await log.load()
  for (let i = 0; i < 12; i++) log.append(i + 1, { body: 'repeated state '.repeat(100), last: i })
  await log.close()
  await assert.rejects(readEventLog(log.path, 2000), { code: 'EVENT_LOG_LIMIT' })
  assert.equal((await readLatestEventLog(log.path)).state.last, 11)
  const reopened = new EventLog(root, 'events.zlog', false)
  await reopened.load()
  reopened.append(13, { last: 12 })
  await reopened.close()
  assert.equal((await readLatestEventLog(log.path)).revision, 13)
})

test('runtime log rotation preserves native hot records', async t => {
  const root = await fixture(t)
  const observer = new Observability(root, { logs: { enabled: true, path: 'runtime.zlog', maxFileBytes: 300, maxFiles: 3, retentionDays: 14 } })
  for (let i = 0; i < 20; i++) observer.record('agent', 'run', 'success', i, { run_id: `run-${i}` })
  await observer.close()
  assert.equal(observer.status().last_write_error, null)
  const files = (await readdir(root)).sort()
  assert.ok(files.length > 1 && files.length <= 3)
  for (const name of files) {
    const decoded = await readCompressedLines(join(root, name), 100000)
    assert.equal(decoded.incompleteTail, false)
    assert.ok(decoded.lines.every(line => JSON.parse(line).operation === 'run'))
  }
})

test('retention cannot silently delete or overwrite a legacy plaintext log', async t => {
  const root = await fixture(t)
  const path = join(root, 'runtime.zlog')
  const original = 'legacy runtime evidence\n'
  await writeFile(path, original)
  await utimes(path, new Date(0), new Date(0))
  const observer = new Observability(root, { logs: { enabled: true, path: 'runtime.zlog', maxFileBytes: 1, maxFiles: 1, retentionDays: 1 } })
  observer.record('agent', 'run', 'success', 0)
  await observer.close()
  assert.equal(observer.status().last_write_error, 'COMPRESSED_LOG_FORMAT')
  assert.equal(await readFile(path, 'utf8'), original)
})
