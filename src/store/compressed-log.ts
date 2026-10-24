import { closeSync, fstatSync, openSync, readSync, writeFileSync, fsyncSync } from 'node:fs'
import { mkdir, open, rename, rm, type FileHandle } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import { compressBytes, decompressBytes } from './compression.js'

export const LOG_MAGIC = Buffer.from('LENSZLG1', 'ascii')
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
    const compressed = compressBytes(raw)
    const header = Buffer.alloc(8)
    header.writeUInt32LE(compressed.length, 0)
    header.writeUInt32LE(raw.length, 4)
    blocks.push(header, compressed)
  }
  return Buffer.concat(blocks)
}

/** Caller serializes appends. One logical record may span several independently bounded frames. */
export async function appendCompressedLog(path: string, bytes: Uint8Array, sync = false): Promise<void> {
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
}

/** Synchronous audit acknowledgement preserves write + fsync before the caller proceeds. */
export function appendCompressedLogSync(path: string, bytes: Uint8Array): void {
  const encoded = encodeLogBlocks(bytes)
  const file = openSync(path, 'a+', 0o600)
  try {
    if (fstatSync(file).size === 0) writeFileSync(file, LOG_MAGIC)
    else {
      const header = Buffer.alloc(8)
      assertMagic(header.subarray(0, readSync(file, header, 0, 8, 0)))
    }
    writeFileSync(file, encoded)
    fsyncSync(file)
  } finally { closeSync(file) }
}

export async function assertCompressedLogFile(path: string): Promise<void> {
  const file = await open(path, 'r')
  try {
    if ((await file.stat()).size > 0) assertMagic(await readAt(file, 8, 0))
  } finally { await file.close() }
}

export async function scanCompressedLog(path: string, consume: (bytes: Buffer) => void | Promise<void>, maximumBytes = Number.MAX_SAFE_INTEGER): Promise<{ rawBytes: number; incompleteTail: boolean }> {
  const file = await open(path, 'r')
  try {
    // Snapshot the physical end so concurrent appends cannot change this read's boundary.
    const size = (await file.stat()).size
    if (size === 0) return { rawBytes: 0, incompleteTail: false }
    const magic = await readAt(file, Math.min(8, size), 0)
    if (magic.length < 8 && LOG_MAGIC.subarray(0, magic.length).equals(magic)) return { rawBytes: 0, incompleteTail: true }
    assertMagic(magic)
    let position = 8
    let rawBytes = 0
    while (position < size) {
      if (size - position < 8) return { rawBytes, incompleteTail: true }
      const header = await readAt(file, 8, position)
      if (header.length < 8) return { rawBytes, incompleteTail: true }
      const compressedLength = header.readUInt32LE(0)
      const rawLength = header.readUInt32LE(4)
      if (compressedLength === 0 || compressedLength > maximumCompressedBlock || rawLength === 0 || rawLength > LOG_BLOCK_BYTES) {
        throw new CompressedLogError('COMPRESSED_LOG_CORRUPT', 'Invalid compressed log block length.')
      }
      position += 8
      if (size - position < compressedLength) return { rawBytes, incompleteTail: true }
      if (rawBytes + rawLength > maximumBytes) throw new CompressedLogError('COMPRESSED_LOG_LIMIT', 'Compressed log exceeds the decoded byte limit.')
      const compressed = await readAt(file, compressedLength, position)
      if (compressed.length < compressedLength) return { rawBytes, incompleteTail: true }
      let decoded: Buffer
      try { decoded = decompressBytes(compressed, rawLength) }
      catch { throw new CompressedLogError('COMPRESSED_LOG_CORRUPT', 'Compressed log frame failed integrity verification.') }
      if (decoded.length !== rawLength) throw new CompressedLogError('COMPRESSED_LOG_CORRUPT', 'Compressed log frame length does not match.')
      rawBytes += rawLength
      await consume(decoded)
      position += compressedLength
    }
    return { rawBytes, incompleteTail: false }
  } finally { await file.close() }
}

export async function readCompressedLog(path: string, maximumBytes = Number.MAX_SAFE_INTEGER) {
  const chunks: Buffer[] = []
  const state = await scanCompressedLog(path, bytes => { chunks.push(bytes) }, maximumBytes)
  return { ...state, bytes: Buffer.concat(chunks, state.rawBytes) }
}

export async function readCompressedLines(path: string, maximumBytes: number) {
  const decoded = await readCompressedLog(path, maximumBytes)
  const end = decoded.bytes.lastIndexOf(10) + 1
  let source: string
  try { source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(decoded.bytes.subarray(0, end)) }
  catch { throw new CompressedLogError('COMPRESSED_LOG_CORRUPT', 'Compressed log contains invalid UTF-8.') }
  return {
    lines: source.length === 0 ? [] : source.slice(0, -1).split('\n').map(line => line.endsWith('\r') ? line.slice(0, -1) : line),
    rawBytes: decoded.rawBytes,
    incompleteTail: decoded.incompleteTail || end !== decoded.bytes.length
  }
}

/** Only sealed files: bounded reblocking preserves the exact logical byte stream and filename. */
export async function compactCompressedLog(path: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`
  let file: FileHandle | undefined
  try {
    file = await open(temporary, 'wx', 0o600)
    await file.writeFile(LOG_MAGIC)
    let pending: Buffer[] = []
    let pendingBytes = 0
    const output = file
    const state = await scanCompressedLog(path, async bytes => {
      pending.push(bytes)
      pendingBytes += bytes.length
      if (pendingBytes >= LOG_BLOCK_BYTES) {
        const joined = Buffer.concat(pending, pendingBytes)
        await output.writeFile(encodeLogBlocks(joined.subarray(0, LOG_BLOCK_BYTES)))
        const tail = joined.subarray(LOG_BLOCK_BYTES)
        pending = tail.length === 0 ? [] : [tail]
        pendingBytes = tail.length
      }
    })
    if (state.incompleteTail) throw new CompressedLogError('COMPRESSED_LOG_CORRUPT', 'An incomplete log cannot be sealed.')
    if (pendingBytes > 0) await output.writeFile(encodeLogBlocks(Buffer.concat(pending, pendingBytes)))
    await file.sync()
    await file.close()
    file = undefined
    await rename(temporary, path)
  } finally {
    await file?.close()
    await rm(temporary, { force: true })
  }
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
