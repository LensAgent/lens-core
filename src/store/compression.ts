import { constants, zstdCompress, zstdCompressSync, zstdDecompress, zstdDecompressSync } from 'node:zlib'
import { fail, type Json } from '../core/domain.js'

export const ZSTD_LEVEL = 19
/** A single database body or JSON value may contain at most 256 MiB of UTF-8. */
export const MAX_DATABASE_PAYLOAD_BYTES = 256 * 1024 * 1024

export function compressBytes(data: Uint8Array): Buffer {
  return zstdCompressSync(data, {
    params: {
      [constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL,
      [constants.ZSTD_c_checksumFlag]: 1
    }
  })
}

/** Compression runs in the native thread pool, never in a foreground Store mutation. */
export function compressBytesAsync(data: Uint8Array, maxInputLength = MAX_DATABASE_PAYLOAD_BYTES): Promise<Buffer> {
  if (!Number.isSafeInteger(maxInputLength) || maxInputLength < 1 || data.byteLength > maxInputLength) return Promise.reject(new RangeError('The compression input exceeds its allowed size.'))
  return new Promise((resolve, reject) => {
    zstdCompress(data, { params: { [constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL, [constants.ZSTD_c_checksumFlag]: 1 } },
      (error, result) => { if (error !== null) reject(error); else resolve(result) })
  })
}

function windowLogMax(maxOutputLength: number): number {
  return Math.min(27, Math.max(23, Math.ceil(Math.log2(Math.max(1024, maxOutputLength)))))
}

export function decompressBytesAsync(data: Uint8Array, maxOutputLength: number): Promise<Buffer> {
  if (!Number.isSafeInteger(maxOutputLength) || maxOutputLength < 1) return Promise.reject(new RangeError('The decompression limit must be a positive safe integer.'))
  const frame = new ZstdFrameValidator()
  frame.push(data)
  frame.finish()
  return new Promise((resolve, reject) => {
    zstdDecompress(data, { maxOutputLength, params: { [constants.ZSTD_d_windowLogMax]: windowLogMax(maxOutputLength) } },
      (error, result) => { if (error !== null) reject(error); else resolve(result) })
  })
}

export function decompressBytes(data: Uint8Array, maxOutputLength: number): Buffer {
  if (!Number.isSafeInteger(maxOutputLength) || maxOutputLength < 1) throw new RangeError('The decompression limit must be a positive safe integer.')
  const frame = new ZstdFrameValidator()
  frame.push(data)
  frame.finish()
  return zstdDecompressSync(data, { maxOutputLength, params: { [constants.ZSTD_d_windowLogMax]: windowLogMax(maxOutputLength) } })
}

/**
 * Native zstd accepts some truncated frames. Validate one checksummed RFC 8878 frame
 * independently of chunk boundaries, retaining at most its 18-byte header. The native
 * decompressor must still validate compressed blocks and the content checksum.
 */
export class ZstdFrameValidator {
  readonly #header = Buffer.alloc(18)
  #buffered = 0
  #needed = 5
  #stage: 'prefix' | 'header' | 'block' | 'payload' | 'checksum' | 'done' = 'prefix'
  #remaining = 0
  #last = false

  push(data: Uint8Array): void {
    let offset = 0
    while (offset < data.length) {
      if (this.#stage === 'done') throw new Error('A storage zstd frame has trailing bytes.')
      if (this.#stage === 'payload') {
        const consumed = Math.min(this.#remaining, data.length - offset)
        offset += consumed
        this.#remaining -= consumed
        if (this.#remaining === 0) this.#next(this.#last ? 'checksum' : 'block', this.#last ? 4 : 3)
        continue
      }
      const consumed = Math.min(this.#needed - this.#buffered, data.length - offset)
      this.#header.set(data.subarray(offset, offset + consumed), this.#buffered)
      this.#buffered += consumed
      offset += consumed
      if (this.#buffered !== this.#needed) continue
      if (this.#stage === 'prefix') {
        if (this.#header.readUInt32LE(0) !== 0xfd2fb528) throw new Error('A storage payload must contain one zstd frame.')
        const descriptor = this.#header[4] as number
        if ((descriptor & 0x08) !== 0 || (descriptor & 0x04) === 0) throw new Error('A storage zstd frame must include its checksum and use a supported header.')
        const singleSegment = (descriptor & 0x20) !== 0
        const sizeFlag = descriptor >>> 6
        const dictionaryFlag = descriptor & 3
        const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
        const contentSizeBytes = sizeFlag === 0 ? (singleSegment ? 1 : 0) : 2 ** sizeFlag
        this.#needed = 5 + (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
        this.#stage = 'header'
      } else if (this.#stage === 'header') {
        this.#next('block', 3)
      } else if (this.#stage === 'block') {
        const header = this.#header.readUIntLE(0, 3)
        this.#last = (header & 1) !== 0
        const type = (header >>> 1) & 3
        if (type === 3) throw new Error('A storage zstd block type is invalid.')
        this.#remaining = type === 1 ? 1 : header >>> 3
        this.#stage = 'payload'
      } else {
        this.#stage = 'done'
      }
    }
  }

  finish(): void {
    if (this.#stage !== 'done') throw new Error('A storage zstd frame is truncated.')
  }

  #next(stage: 'block' | 'checksum', needed: number): void {
    this.#stage = stage
    this.#buffered = 0
    this.#needed = needed
  }
}

export function encodeText(text: string): string {
  if (Buffer.byteLength(text, 'utf8') > MAX_DATABASE_PAYLOAD_BYTES) fail('STORAGE_PAYLOAD_TOO_LARGE', 413, 'A database payload exceeds the 256 MiB limit.')
  return text
}

export function decodeText(value: unknown): string {
  if (typeof value === 'string') return encodeText(value)
  if (!(value instanceof Uint8Array)) fail('DATABASE_CORRUPT', 503, 'A database payload must be hot TEXT or a cold zstd BLOB.')
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(decompressBytes(value, MAX_DATABASE_PAYLOAD_BYTES))
  } catch {
    fail('DATABASE_CORRUPT', 503, 'A database payload is invalid, damaged, or exceeds the 256 MiB limit.')
  }
}

export function encodeJson(value: Json): string {
  return encodeText(JSON.stringify(value))
}

export function decodeJson(value: unknown): Json {
  if (value === null) return null
  try {
    return JSON.parse(decodeText(value)) as Json
  } catch {
    fail('DATABASE_CORRUPT', 503, 'A database JSON payload is invalid, damaged, or exceeds the 256 MiB limit.')
  }
}
