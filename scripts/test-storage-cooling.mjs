import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { test } from 'node:test'
import { mkdtemp, readFile, writeFile, rm, rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { FileStorageMaintenance, touchStorageFile, requestStorageWarm } from '../src/store/file-activity.ts'
import { LOG_MAGIC, encodeLogBlocks, appendCompressedLog, compactCompressedLog, readCompressedLog } from '../src/store/compressed-log.ts'
import { objectHeader, rewriteStoredObject, scanStoredObject } from '../src/store/stored-object.ts'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'lens-cooling-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test('hot logs remain native until idle and appends invalidate in-flight cooling', async t => {
  const root = await fixture(t)
  const path = join(root, 'audit.zlog')
  const source = Buffer.from('native evidence '.repeat(5000))
  await appendCompressedLog(path, source)
  let racing = false
  const maintenance = new FileStorageMaintenance([{ directory: root, accepts: name => name.endsWith('.zlog'), rewrite: async (file, publish) => {
    await compactCompressedLog(file, temporary => {
      if (racing) touchStorageFile(file)
      return publish(temporary)
    })
  } }], 1000)
  t.after(() => maintenance.close())
  assert.equal((await readFile(path)).readUInt32LE(16), 0)
  await maintenance.runOnce(Date.now())
  assert.equal((await readFile(path)).readUInt32LE(16), 0)
  racing = true
  await maintenance.runOnce(Date.now() + 1001)
  assert.equal((await readFile(path)).readUInt32LE(16), 0, 'access cancels an old cooling result')
  racing = false
  await maintenance.runOnce(Date.now() + 1001)
  assert.equal((await readFile(path)).readUInt32LE(16), 1)
  await appendCompressedLog(path, Buffer.from('new hot tail'))
  assert.deepEqual((await readCompressedLog(path)).bytes, Buffer.concat([source, Buffer.from('new hot tail')]))
})

test('new writes and deletion during native async compression are never overwritten or resurrected', async t => {
  const root = await fixture(t)
  const path = join(root, 'audit.zlog')
  await appendCompressedLog(path, Buffer.from('old '.repeat(10000)))
  let mode = 'append'
  const maintenance = new FileStorageMaintenance([{ directory: root, accepts: name => name.endsWith('.zlog'), rewrite: async (file, publish) => {
    // Exercise the real asynchronous window before publication.
    let temporary
    await compactCompressedLog(file, candidate => { temporary = candidate; return false })
    assert.ok(temporary)
    if (mode === 'append') await appendCompressedLog(file, Buffer.from('new data'))
    else await rm(file)
    // A stale candidate is rejected even if its temporary file no longer exists.
    assert.equal(publish(temporary), false)
  } }], 1)
  t.after(() => maintenance.close())
  await maintenance.runOnce(Date.now() + 100)
  assert.ok((await readCompressedLog(path)).bytes.toString().endsWith('new data'))
  mode = 'delete'
  await maintenance.runOnce(Date.now() + 100)
  await assert.rejects(readFile(path), { code: 'ENOENT' })
})

test('objects preserve binary bytes through cold storage, warm-up and checksum validation', async t => {
  const root = await fixture(t)
  const path = join(root, 'object.blob')
  const source = Buffer.concat([Buffer.from('\ufeff中文\0🙂'), Buffer.alloc(100000, 65)])
  await writeFile(path, Buffer.concat([objectHeader(0, source.length), source]))
  const maintenance = new FileStorageMaintenance([{ directory: root, accepts: name => name.endsWith('.blob'), rewrite: (file, publish, warm) => rewriteStoredObject(file, 200000, publish, warm) }], 1000)
  t.after(() => maintenance.close())
  const start = Date.now()
  await maintenance.runOnce(start)
  await maintenance.runOnce(start + 999)
  assert.equal((await readFile(path)).readUInt32LE(8), 0, 'restart gives old hot files a grace period')
  await maintenance.runOnce(start + 1000)
  const cold = await readFile(path)
  assert.equal(cold.readUInt32LE(8), 1)
  assert.ok(cold.length < source.length / 10)
  const chunks = []
  await scanStoredObject(path, 200000, chunk => { chunks.push(chunk) })
  assert.deepEqual(Buffer.concat(chunks), source)
  touchStorageFile(path)
  requestStorageWarm(path)
  await maintenance.runOnce()
  const warm = await readFile(path)
  assert.equal(warm.readUInt32LE(8), 0)
  assert.deepEqual(warm.subarray(16), source)
  cold[cold.length - 1] ^= 1
  await writeFile(path, cold)
  await assert.rejects(scanStoredObject(path, 200000, () => {}))
})

test('an open object reader keeps one representation while its path is replaced', async t => {
  const root = await fixture(t)
  const path = join(root, 'object.blob')
  const source = Buffer.alloc(200000, 65)
  await writeFile(path, Buffer.concat([objectHeader(0, source.length), source]))
  const chunks = []
  let replaced = false
  await scanStoredObject(path, source.length, async chunk => {
    chunks.push(chunk)
    if (!replaced) {
      replaced = true
      await writeFile(`${path}.new`, Buffer.concat([objectHeader(0, 1), Buffer.from('x')]))
      await rename(`${path}.new`, path).catch(error => {
        // Windows protects an open destination; POSIX readers retain the old descriptor.
        assert.equal(process.platform, 'win32')
        assert.equal(error.code, 'EPERM')
      })
    }
  })
  assert.deepEqual(Buffer.concat(chunks), source)
})

test('a shared audit directory never cools another live writer segment', async t => {
  const root = await fixture(t)
  const path = join(root, `other.p${process.pid}.active.zlog`)
  const original = Buffer.concat([LOG_MAGIC, encodeLogBlocks(Buffer.from('another writer'))])
  await writeFile(path, original)
  let rewrites = 0
  const maintenance = new FileStorageMaintenance([{ directory: root, accepts: name => name.endsWith('.zlog'), rewrite: async () => { rewrites++ } }], 1)
  t.after(() => maintenance.close())
  await maintenance.runOnce(Date.now() + 10000)
  await maintenance.runOnce(Date.now() + 20000)
  assert.equal(rewrites, 0)
  assert.deepEqual(await readFile(path), original)
})

test('cancelled file conversion keeps original bytes and removes its temporary output', async t => {
  const root = await fixture(t)
  const path = join(root, 'object.blob')
  const original = Buffer.concat([objectHeader(0, 100000), Buffer.alloc(100000, 65)])
  await writeFile(path, original)
  await assert.rejects(rewriteStoredObject(path, 200000, () => { throw new Error('must not publish') }, false, () => false), { code: 'STORAGE_REWRITE_CANCELLED' })
  assert.deepEqual(await readFile(path), original)
})
