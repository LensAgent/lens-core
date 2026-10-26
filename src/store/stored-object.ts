import { open, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { constants, createZstdCompress, createZstdDecompress } from 'node:zlib'
import { ZSTD_LEVEL, ZstdFrameValidator } from './compression.js'
import { beginStorageAccess, assertRewriteCurrent } from './file-activity.js'

export const OBJECT_MAGIC = Buffer.from('LENSOBJ2', 'ascii')

export function objectHeader(encoding: 0 | 1, length: number): Buffer {
  const header = Buffer.alloc(16)
  OBJECT_MAGIC.copy(header)
  header.writeUInt32LE(encoding, 8)
  header.writeUInt32LE(length, 12)
  return header
}

/** Header and bytes use one descriptor, so atomic cooling cannot mix two representations. */
export async function scanStoredObject(path: string, maximum: number, consume: (chunk: Buffer, offset: number) => void | Promise<void>, signal?: AbortSignal, observe = true): Promise<{ cold: boolean; size: number }> {
  const finish = observe ? beginStorageAccess(path) : () => {}
  try {
  const file = await open(path, 'r')
  try {
    const header = Buffer.alloc(16)
    const read = await file.read(header, 0, 16, 0)
    const size = (await file.stat()).size
    if (read.bytesRead !== 16 || !header.subarray(0, 8).equals(OBJECT_MAGIC)) throw new Error('Unsupported object storage format.')
    const encoding = header.readUInt32LE(8)
    const rawLength = header.readUInt32LE(12)
    if (encoding > 1 || rawLength > maximum || size > maximum + 65552 || (encoding === 0 && size !== rawLength + 16)) throw new Error('Invalid object storage length or encoding.')
    let decoded = 0
    const sink = new Writable({ write(chunk: Buffer, _encoding, done) {
      const offset = decoded
      decoded += chunk.length
      if (decoded > rawLength) { done(new Error('Object exceeds its declared size.')); return }
      Promise.resolve().then(() => consume(chunk, offset)).then(() => done(), (error: unknown) => done(error as Error))
    } })
    const source = file.createReadStream({ start: 16, autoClose: false })
    if (encoding === 0) await pipeline(source, sink, { signal })
    else {
      const frame = new ZstdFrameValidator()
      const validate = new Transform({ transform(chunk: Buffer, _encoding, done) {
        try { frame.push(chunk); done(null, chunk) } catch (error) { done(error as Error) }
      }, flush(done) { try { frame.finish(); done() } catch (error) { done(error as Error) } } })
      await pipeline(source, validate, createZstdDecompress({ params: { [constants.ZSTD_d_windowLogMax]: Math.max(23, Math.ceil(Math.log2(maximum))) } }), sink, { signal })
    }
    if (decoded !== rawLength) throw new Error('Object does not match its declared size.')
    return { cold: encoding === 1, size: rawLength }
  } finally { await file.close() }
  } finally { finish() }
}

/** Streaming native zstd runs outside the JS thread and retains only bounded chunks. */
export async function rewriteStoredObject(path: string, maximum: number, publish: (temporary: string) => boolean, warm: boolean, current = () => true): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`
  const file = await open(temporary, 'wx', 0o600)
  try {
    await file.writeFile(Buffer.alloc(16))
    const encoder = warm ? undefined : createZstdCompress({ params: { [constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL, [constants.ZSTD_c_checksumFlag]: 1 } })
    const draining = encoder === undefined ? undefined : pipeline(encoder, new Writable({ write(chunk: Buffer, _encoding, done) {
      file.writeFile(chunk).then(() => done(), (error: unknown) => done(error as Error))
    } }))
    // Attach rejection handling immediately while input is still being supplied.
    void draining?.catch(() => undefined)
    let result
    try {
      result = await scanStoredObject(path, maximum, async chunk => {
        assertRewriteCurrent(current)
        if (encoder === undefined) await file.writeFile(chunk)
        else await new Promise<void>((resolve, reject) => { encoder.write(chunk, error => { if (error) reject(error); else resolve() }) })
      }, undefined, false)
      encoder?.end()
      await draining
    } catch (error) { encoder?.destroy(error as Error); await draining?.catch(() => undefined); throw error }
    await file.write(objectHeader(warm ? 0 : 1, result.size), 0, 16, 0)
    await file.sync()
    await file.close()
    publish(temporary)
  } finally {
    await file.close()
    await rm(temporary, { force: true })
  }
}
