import { constants as fsConstants } from 'node:fs'
import { lstat, mkdir, open, rename, rm, type FileHandle } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import { compressBytesAsync, decompressBytesAsync } from './compression.js'
import { beginStorageAccess, registerStorageWriter, assertRewriteCurrent } from './file-activity.js'

export const LOG_MAGIC = Buffer.from('LENSZLG2', 'ascii')
export const LOG_BLOCK_BYTES = 4 * 1024 * 1024
const maximumCompressedBlock = LOG_BLOCK_BYTES + 65536

export class CompressedLogError extends Error {
  constructor(readonly code: 'COMPRESSED_LOG_FORMAT' | 'COMPRESSED_LOG_CORRUPT' | 'COMPRESSED_LOG_LIMIT', message: string) {
    super(message)
  }
}

export function encodeLogBlocks(bytes: Uint8Array): Buffer {
  const blocks: Buffer[] = []
  for (let offset = 0; offset < bytes.length; offset += LOG_BLOCK_BYTES) {
    const raw = bytes.subarray(offset, offset + LOG_BLOCK_BYTES)
    const header = Buffer.alloc(12)
    header.writeUInt32LE(raw.length, 0)
    header.writeUInt32LE(raw.length, 4)
    blocks.push(header, Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength))
  }
  return Buffer.concat(blocks)
}

async function openRegularRead(path: string): Promise<FileHandle> {
  if (process.platform === 'win32') {
    const info = await lstat(path)
    if (!info.isFile()) throw new CompressedLogError('COMPRESSED_LOG_FORMAT', 'Compressed log must be a regular file.')
  }
  const flags = process.platform === 'win32' ? 'r' : fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
  const file = await open(path, flags)
  try {
    if (!(await file.stat()).isFile()) throw new CompressedLogError('COMPRESSED_LOG_FORMAT', 'Compressed log must be a regular file.')
    return file
  } catch (error) {
    await file.close()
    throw error
  }
}

/** Caller serializes appends. One logical record may span several independently bounded frames. */
export async function appendCompressedLog(path: string, bytes: Uint8Array, sync = false): Promise<void> {
  registerStorageWriter(path)
  const finish = beginStorageAccess(path)
  try {
    const encoded = encodeLogBlocks(bytes)
    await mkdir(dirname(path), { recursive: true })
    const file = await open(path, 'a+', 0o600)
    try {
      const size = (await file.stat()).size
      if (size === 0) await file.writeFile(LOG_MAGIC)
      else assertMagic(await readAt(file, 8, 0))
      await file.writeFile(encoded)
      if (sync) await file.sync()
    } finally { await file.close() }
  } finally { finish() }
}

export async function assertCompressedLogFile(path: string): Promise<void> {
  const file = await openRegularRead(path)
  try {
    if ((await file.stat()).size > 0) assertMagic(await readAt(file, 8, 0))
  } finally { await file.close() }
}

export async function scanCompressedLog(path: string, consume: (bytes: Buffer, block: number) => void | Promise<void>, maximumBytes = Number.MAX_SAFE_INTEGER, observe = true, firstBlock = LOG_MAGIC.length, handle?: FileHandle): Promise<{ rawBytes: number; incompleteTail: boolean }> {
  const finish = observe ? beginStorageAccess(path) : () => {}
  try {
    const file = handle ?? await openRegularRead(path)
    try {
      // Snapshot the physical end so concurrent appends cannot change this read's boundary.
      const size = (await file.stat()).size
      if (size === 0) return { rawBytes: 0, incompleteTail: false }
      const magic = await readAt(file, Math.min(8, size), 0)
      if (magic.length < 8 && LOG_MAGIC.subarray(0, magic.length).equals(magic)) return { rawBytes: 0, incompleteTail: true }
      assertMagic(magic)
      let position = firstBlock
      let rawBytes = 0
      while (position < size) {
        if (size - position < 12) return { rawBytes, incompleteTail: true }
        const header = await readAt(file, 12, position)
        if (header.length < 12) return { rawBytes, incompleteTail: true }
        const compressedLength = header.readUInt32LE(0)
        const rawLength = header.readUInt32LE(4)
        const encoding = header.readUInt32LE(8)
        if (encoding > 1 || (encoding === 0 && compressedLength !== rawLength) || compressedLength === 0 || compressedLength > maximumCompressedBlock || rawLength === 0 || rawLength > LOG_BLOCK_BYTES) {
          throw new CompressedLogError('COMPRESSED_LOG_CORRUPT', 'Invalid compressed log block length.')
        }
        position += 12
        if (size - position < compressedLength) return { rawBytes, incompleteTail: true }
        if (rawBytes + rawLength > maximumBytes) throw new CompressedLogError('COMPRESSED_LOG_LIMIT', 'Compressed log exceeds the decoded byte limit.')
        const compressed = await readAt(file, compressedLength, position)
        if (compressed.length < compressedLength) return { rawBytes, incompleteTail: true }
        let decoded: Buffer
        try { decoded = encoding === 0 ? compressed : await decompressBytesAsync(compressed, rawLength) }
        catch { throw new CompressedLogError('COMPRESSED_LOG_CORRUPT', 'Compressed log frame failed integrity verification.') }
        if (decoded.length !== rawLength) throw new CompressedLogError('COMPRESSED_LOG_CORRUPT', 'Compressed log frame length does not match.')
        rawBytes += rawLength
        await consume(decoded, position - 12)
        position += compressedLength
      }
      return { rawBytes, incompleteTail: false }
    } finally { if (!handle) await file.close() }
  } finally { finish() }
}

export async function readCompressedLog(path: string, maximumBytes = Number.MAX_SAFE_INTEGER) {
  const chunks: Buffer[] = []
  const state = await scanCompressedLog(path, bytes => { chunks.push(bytes) }, maximumBytes)
  return { ...state, bytes: Buffer.concat(chunks, state.rawBytes) }
}

/** Keep only one bounded record in memory while validating an arbitrarily long log. */
export interface LogPosition { block: number; offset: number }

export async function scanCompressedLines(path: string, consume: (line: string, bytes: number, position: LogPosition) => void, maximumLineBytes: number,
  from?: LogPosition, handle?: FileHandle): Promise<{ rawBytes: number; incompleteTail: boolean }> {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let pending: Buffer[] = []
  let pendingBytes = 0
  let start: LogPosition = from ?? { block: LOG_MAGIC.length, offset: 0 }
  const state = await scanCompressedLog(path, (chunk, block) => {
    let offset = block === from?.block ? from.offset : 0
    while (offset < chunk.length) {
      if (pendingBytes === 0) start = { block, offset }
      const newline = chunk.indexOf(10, offset)
      const part = chunk.subarray(offset, newline === -1 ? chunk.length : newline)
      pendingBytes += part.length
      if (pendingBytes > maximumLineBytes) throw new CompressedLogError('COMPRESSED_LOG_LIMIT', 'A log record exceeds the decoded byte limit.')
      pending.push(part)
      if (newline === -1) break
      const bytes = pending.length === 1 ? part : Buffer.concat(pending, pendingBytes)
      let line: string
      try { line = decoder.decode(bytes) }
      catch { throw new CompressedLogError('COMPRESSED_LOG_CORRUPT', 'Compressed log contains invalid UTF-8.') }
      consume(line.endsWith('\r') ? line.slice(0, -1) : line, pendingBytes, start)
      pending = []
      pendingBytes = 0
      offset = newline + 1
    }
  }, Number.MAX_SAFE_INTEGER, true, from?.block, handle)
  return { rawBytes: state.rawBytes, incompleteTail: state.incompleteTail || pendingBytes > 0 }
}

async function isAlreadyColdCompact(path: string): Promise<boolean> {
  const file = await openRegularRead(path)
  try {
    const size = (await file.stat()).size
    if (size === 0) return true
    if (size < LOG_MAGIC.length) return false
    const magic = await readAt(file, LOG_MAGIC.length, 0)
    assertMagic(magic)
    let position = LOG_MAGIC.length
    let sawPartial = false
    while (position < size) {
      if (size - position < 12) return false
      const header = await readAt(file, 12, position)
      if (header.length < 12) return false
      const compressedLength = header.readUInt32LE(0)
      const rawLength = header.readUInt32LE(4)
      const encoding = header.readUInt32LE(8)
      if (encoding !== 1 || compressedLength === 0 || compressedLength > maximumCompressedBlock || rawLength === 0 || rawLength > LOG_BLOCK_BYTES) {
        return false
      }
      position += 12 + compressedLength
      if (position > size) return false
      if (sawPartial) return false
      if (rawLength < LOG_BLOCK_BYTES) sawPartial = true
    }
    return true
  } finally { await file.close() }
}

/** Active writers must supply a guarded publisher; direct use requires a sealed file. */
export async function compactCompressedLog(path: string, publish?: (temporary: string) => boolean, current = () => true): Promise<'updated' | 'unchanged' | 'skipped'> {
  assertRewriteCurrent(current)
  if (publish !== undefined && await isAlreadyColdCompact(path)) return 'unchanged'
  const temporary = `${path}.${randomUUID()}.tmp`
  let file: FileHandle | undefined
  try {
    file = await open(temporary, 'wx', 0o600)
    await file.writeFile(LOG_MAGIC)
    let pending: Buffer[] = []
    let pendingBytes = 0
    const output = file
    const state = await scanCompressedLog(path, async bytes => {
      assertRewriteCurrent(current)
      pending.push(bytes)
      pendingBytes += bytes.length
      if (pendingBytes >= LOG_BLOCK_BYTES) {
        const joined = Buffer.concat(pending, pendingBytes)
        await output.writeFile(await encodeColdBlock(joined.subarray(0, LOG_BLOCK_BYTES)))
        const tail = joined.subarray(LOG_BLOCK_BYTES)
        pending = tail.length === 0 ? [] : [tail]
        pendingBytes = tail.length
      }
    }, Number.MAX_SAFE_INTEGER, false)
    if (state.incompleteTail) throw new CompressedLogError('COMPRESSED_LOG_CORRUPT', 'An incomplete log cannot be sealed.')
    if (pendingBytes > 0) await output.writeFile(await encodeColdBlock(Buffer.concat(pending, pendingBytes)))
    await file.sync()
    await file.close()
    file = undefined
    if (publish === undefined) {
      await rename(temporary, path)
      return 'updated'
    }
    return publish(temporary) ? 'updated' : 'skipped'
  } finally {
    await file?.close()
    await rm(temporary, { force: true })
  }
}

async function encodeColdBlock(raw: Buffer): Promise<Buffer> {
  const compressed = await compressBytesAsync(raw)
  const header = Buffer.alloc(12)
  header.writeUInt32LE(compressed.length, 0)
  header.writeUInt32LE(raw.length, 4)
  header.writeUInt32LE(1, 8)
  return Buffer.concat([header, compressed])
}

async function readAt(file: FileHandle, length: number, position: number): Promise<Buffer> {
  const bytes = Buffer.alloc(length)
  let offset = 0
  while (offset < length) {
    const result = await file.read(bytes, offset, length - offset, position + offset)
    if (result.bytesRead === 0) break
    offset += result.bytesRead
  }
  return bytes.subarray(0, offset)
}

function assertMagic(bytes: Buffer): void {
  if (!bytes.equals(LOG_MAGIC)) throw new CompressedLogError('COMPRESSED_LOG_FORMAT', 'Unsupported log storage format; use a new zstd data directory.')
}
