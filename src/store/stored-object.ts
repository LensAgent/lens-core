import { constants as fsConstants } from 'node:fs'
import { lstat, open, rm, type FileHandle } from 'node:fs/promises'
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

async function openRegularRead(path: string): Promise<{ readonly file: FileHandle; readonly size: number }> {
  if (process.platform === 'win32') {
    const info = await lstat(path)
    if (!info.isFile()) throw new Error('Storage object must be a regular file.')
  }
  const flags = process.platform === 'win32' ? 'r' : fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
  const file = await open(path, flags)
  try {
    const stat = await file.stat()
    if (!stat.isFile()) throw new Error('Storage object must be a regular file.')
    return { file, size: stat.size }
  } catch (error) {
    await file.close()
    throw error
  }
}

async function readObjectHeader(file: FileHandle, size: number, maximum: number): Promise<{ readonly encoding: 0 | 1; readonly rawLength: number }> {
  const header = Buffer.alloc(16)
  const read = await file.read(header, 0, 16, 0)
  if (read.bytesRead !== 16 || !header.subarray(0, 8).equals(OBJECT_MAGIC)) throw new Error('Unsupported object storage format.')
  const encoding = header.readUInt32LE(8)
  const rawLength = header.readUInt32LE(12)
  if (encoding > 1 || rawLength > maximum || size > maximum + 65552 || (encoding === 0 && size !== rawLength + 16)) {
    throw new Error('Invalid object storage length or encoding.')
  }
  return { encoding: encoding as 0 | 1, rawLength }
}

/** Header and bytes use one descriptor, so atomic cooling cannot mix two representations. */
export async function scanStoredObject(path: string, maximum: number, consume: (chunk: Buffer, offset: number) => void | Promise<void>, signal?: AbortSignal, observe = true): Promise<{ cold: boolean; size: number }> {
  const finish = observe ? beginStorageAccess(path) : () => {}
  try {
    const { file, size } = await openRegularRead(path)
    try {
      const { encoding, rawLength } = await readObjectHeader(file, size, maximum)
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
        const windowLog = Math.min(27, Math.max(23, Math.ceil(Math.log2(Math.max(1024, Math.min(maximum, rawLength))))))
        await pipeline(source, validate, createZstdDecompress({ params: { [constants.ZSTD_d_windowLogMax]: windowLog } }), sink, { signal })
      }
      if (decoded !== rawLength) throw new Error('Object does not match its declared size.')
      return { cold: encoding === 1, size: rawLength }
    } finally { await file.close() }
  } finally { finish() }
}

/** Streaming native zstd runs outside the JS thread and retains only bounded chunks. */
export async function rewriteStoredObject(path: string, maximum: number, publish: (temporary: string) => boolean, warm: boolean, current = () => true): Promise<'updated' | 'unchanged' | 'skipped'> {
  assertRewriteCurrent(current)
  const targetEncoding: 0 | 1 = warm ? 0 : 1
  let rawLength: number
  {
    const { file, size } = await openRegularRead(path)
    try {
      const header = await readObjectHeader(file, size, maximum)
      if (header.encoding === targetEncoding) return 'unchanged'
      rawLength = header.rawLength
    } finally { await file.close() }
  }
  const temporary = `${path}.${randomUUID()}.tmp`
  let file: FileHandle | undefined = await open(temporary, 'wx', 0o600)
  try {
    const output = file
    await output.writeFile(Buffer.alloc(16))
    const windowLog = Math.min(27, Math.max(10, Math.ceil(Math.log2(Math.max(1024, rawLength)))))
    const encoder = warm ? undefined : createZstdCompress({ params: {
      [constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL,
      [constants.ZSTD_c_checksumFlag]: 1,
      [constants.ZSTD_c_windowLog]: windowLog
    } })
    const draining = encoder === undefined ? undefined : pipeline(encoder, new Writable({ write(chunk: Buffer, _encoding, done) {
      output.writeFile(chunk).then(() => done(), (error: unknown) => done(error as Error))
    } }))
    // Attach rejection handling immediately while input is still being supplied.
    void draining?.catch(() => undefined)
    let result
    try {
      result = await scanStoredObject(path, maximum, async chunk => {
        assertRewriteCurrent(current)
        if (encoder === undefined) await output.writeFile(chunk)
        else await new Promise<void>((resolve, reject) => { encoder.write(chunk, error => { if (error) reject(error); else resolve() }) })
      }, undefined, false)
      encoder?.end()
      await draining
    } catch (error) { encoder?.destroy(error as Error); await draining?.catch(() => undefined); throw error }
    await output.write(objectHeader(targetEncoding, result.size), 0, 16, 0)
    await output.sync()
    await output.close()
    file = undefined
    return publish(temporary) ? 'updated' : 'skipped'
  } finally {
    await file?.close()
    await rm(temporary, { force: true })
  }
}
