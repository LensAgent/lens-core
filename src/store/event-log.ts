import { createHash } from 'node:crypto'
import { resolve, dirname } from 'node:path'
import { mkdir, open, unlink } from 'node:fs/promises'
import { canonicalize } from 'json-canonicalize'
import { now } from '../core/codec.js'
import { fail, type Json } from '../core/domain.js'
import { appendCompressedLog, scanCompressedLog, LOG_MAGIC, encodeLogBlocks } from './compressed-log.js'
import { decompressBytesAsync, decodeText, MAX_DATABASE_PAYLOAD_BYTES } from './compression.js'
import { PAYLOAD_COLUMNS, STATE_TABLES } from './schema.js'

export const MAX_EVENT_RECORD_BYTES = 256 * 1024 * 1024
export type StoredSnapshot = Readonly<Record<string, readonly Readonly<Record<string, unknown>>[]>>

type RowFormat = 'rows-base-v1' | 'rows-delta-v1'

interface EventRecord {
  readonly format?: RowFormat
  readonly revision: number
  readonly occurred_at: string
  readonly previous_hash: string | null
  readonly state: Json
  readonly hash: string
}

export class EventLog {
  readonly path: string
  #tail: Promise<void> = Promise.resolve()
  #hash: string | null = null
  #error: Error | undefined
  #queuedBytes = 0

  constructor(root: string, path: string, readonly fsync: boolean) {
    this.path = resolve(root, path)
  }

  get failed(): boolean {
    return this.#error !== undefined
  }

  async load(): Promise<void> {
    this.#hash = await visitEventLog(this.path, () => {}).then(result => result.hash).catch((error: unknown) => {
      if (isMissing(error)) return null
      throw error
    })
  }

  append(revision: number, state: Json): void {
    this.#append(revision, () => state)
  }

  /** The Store captures immutable SQLite values in its transaction; cold decoding belongs to the mirror queue. */
  appendSnapshot(revision: number, snapshot: StoredSnapshot, format?: RowFormat): void {
    if (this.failed) return
    let bytes = 0
    for (const rows of Object.values(snapshot)) for (const row of rows) {
      bytes += 128
      for (const value of Object.values(row)) bytes += typeof value === 'string' ? value.length * 2 : value instanceof Uint8Array ? value.byteLength : 16
    }
    if (this.#queuedBytes + bytes > MAX_EVENT_RECORD_BYTES) {
      this.#error = new Error('Event Log snapshot queue exceeds its memory budget.')
      return
    }
    this.#queuedBytes += bytes
    this.#append(revision, () => materializeSnapshot(snapshot), () => { this.#queuedBytes -= bytes }, format)
  }

  #append(revision: number, materialize: () => Json | Promise<Json>, release = () => {}, format?: RowFormat): void {
    if (this.failed) return
    this.#tail = this.#tail.then(async () => {
      if (this.failed) return
      const state = await materialize()
      // Another queued append may exhaust the budget while native decoding is awaiting its callback.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      if (this.failed) return
      const base = { revision, occurred_at: now(), previous_hash: this.#hash, state, ...(format && { format }) }
      const record: EventRecord = { ...base, hash: hash(base as unknown as Json) }
      const bytes = Buffer.from(`${JSON.stringify(record)}\n`)
      if (bytes.length > MAX_EVENT_RECORD_BYTES) fail('EVENT_LOG_LIMIT', 503, 'An Event Log record exceeds the 256 MiB decoded limit.')
      await appendCompressedLog(this.path, bytes, this.fsync)
      this.#hash = record.hash
    }).catch((error: unknown) => {
      // A failed append may have written only part of a record. Do not extend that chain.
      this.#error = error instanceof Error ? error : new Error(String(error))
    }).finally(release)
  }

  async flush(): Promise<void> {
    await this.#tail
    if (this.#error !== undefined) throw this.#error
  }

  async close(): Promise<void> { await this.flush() }
}

async function materializeSnapshot(snapshot: StoredSnapshot): Promise<Json> {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const state: Record<string, Json> = {}
  let decodedBytes = 0
  for (const [table, rows] of Object.entries(snapshot)) {
    const output: Json[] = []
    for (const row of rows) {
      const result: Record<string, Json> = {}
      for (const [column, value] of Object.entries(row)) {
        let scalar: string | number | null
        if (value !== null && PAYLOAD_COLUMNS[table]?.includes(column)) {
          try {
            scalar = value instanceof Uint8Array
              ? decoder.decode(await decompressBytesAsync(value, MAX_DATABASE_PAYLOAD_BYTES))
              : decodeText(value)
          } catch { fail('DATABASE_CORRUPT', 503, 'An Event Log snapshot contains an invalid database payload.') }
        } else if (value === null || typeof value === 'string' || typeof value === 'number') scalar = value
        else fail('DATABASE_CORRUPT', 503, 'A database row cannot be exported.')
        decodedBytes += typeof scalar === 'string' ? Buffer.byteLength(scalar) : 16
        if (decodedBytes > MAX_EVENT_RECORD_BYTES) fail('EVENT_LOG_LIMIT', 503, 'An Event Log snapshot exceeds its decoded byte limit.')
        result[column] = scalar
      }
      output.push(result)
    }
    state[table] = output
  }
  return state
}

/** A new Store connection writes a baseline before its first row delta. Old full records remain readable. */
class RowReplay {
  readonly tables = new Map<string, Map<number, { readonly row: Json; readonly bytes: number }>>()
  #stateBytes = 0

  get stateBytes(): number { return this.#stateBytes }

  apply(record: EventRecord, maximumStateBytes = MAX_EVENT_RECORD_BYTES): void {
    if (record.format !== 'rows-delta-v1') {
      this.tables.clear()
      this.#stateBytes = 0
    }
    if (!record.format) return
    const state = record.state
    if (!state || typeof state !== 'object' || Array.isArray(state)) fail('EVENT_LOG_INVALID', 503, 'Invalid mirror tables.')
    if (record.format === 'rows-base-v1' && STATE_TABLES.some(table => !Object.hasOwn(state, table))) fail('EVENT_LOG_INVALID', 503, 'Incomplete mirror baseline.')
    for (const [table, changes] of Object.entries(state as Record<string, Json>)) {
      if (!Array.isArray(changes) || !STATE_TABLES.some(name => name === table)) fail('EVENT_LOG_INVALID', 503, 'Invalid mirror table.')
      let rows = this.tables.get(table)
      if (rows === undefined) {
        rows = new Map()
        this.tables.set(table, rows)
      }
      for (const entry of changes as Json[]) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail('EVENT_LOG_INVALID', 503, 'Invalid mirror row.')
        const { _mirror_id: rid, ...row } = entry as Record<string, Json>
        if (typeof rid !== 'number' || !Number.isSafeInteger(rid)) fail('EVENT_LOG_INVALID', 503, 'Invalid mirror row identity.')
        const existing = rows.get(rid)
        if (existing !== undefined) this.#stateBytes -= existing.bytes
        if (Object.keys(row).length === 0) {
          rows.delete(rid)
        } else {
          const normalized = table === 'context_items' ? { rowid: rid, ...row } : row
          const bytes = Buffer.byteLength(JSON.stringify(normalized))
          this.#stateBytes += bytes
          if (this.#stateBytes > maximumStateBytes) fail('EVENT_LOG_LIMIT', 503, 'The Event Log state exceeds its decoded byte limit.')
          rows.set(rid, { row: normalized, bytes })
        }
      }
    }
  }

  snapshot(record: EventRecord): EventRecord {
    if (!record.format) return record
    const state = Object.fromEntries([...this.tables].map(([table, rows]) => [table, [...rows].sort(([a], [b]) => a - b).map(([, entry]) => entry.row)]))
    return { ...record, state }
  }
}

/** Bounded collection for callers that need history; startup and rebuild use streaming consumers. */
export async function readEventLog(path: string, maximumBytes = MAX_EVENT_RECORD_BYTES): Promise<readonly EventRecord[]> {
  const records: EventRecord[] = []
  let retained = 0
  const replay = new RowReplay()
  await visitEventLog(path, (record, bytes) => {
    replay.apply(record, maximumBytes)
    const snapshot = replay.snapshot(record)
    retained += record.format ? replay.stateBytes + 128 : bytes
    if (retained > maximumBytes) fail('EVENT_LOG_LIMIT', 503, 'The requested Event Log history exceeds the decoded limit.')
    records.push(snapshot)
  })
  return records
}

export async function readLatestEventLog(path: string): Promise<EventRecord | undefined> {
  let latest: EventRecord | undefined
  const replay = new RowReplay()
  await visitEventLog(path, record => { replay.apply(record); latest = record })
  return latest && replay.snapshot(latest)
}

/** Explicit offline recovery creates a new file and retains only the verified complete-record prefix. */
export async function repairEventLog(source: string, destination: string): Promise<{ records: number; revision: number; incompleteTail: boolean }> {
  await mkdir(dirname(resolve(destination)), { recursive: true })
  const output = await open(destination, 'wx', 0o600)
  let completed = false
  try {
    await output.writeFile(LOG_MAGIC)
    let records = 0
    let revision = 0
    const result = await visitEventLog(source, async record => {
      await output.writeFile(encodeLogBlocks(Buffer.from(`${JSON.stringify(record)}\n`)))
      records++
      revision = record.revision
    }, true)
    if (records === 0) fail('EVENT_LOG_INVALID', 503, 'The Event Log has no complete verified record to recover.')
    await output.sync()
    completed = true
    return { records, revision, incompleteTail: result.incompleteTail }
  } finally {
    await output.close()
    if (!completed) await unlink(destination)
  }
}

async function visitEventLog(path: string, consume: (record: EventRecord, bytes: number) => void | Promise<void>, allowIncompleteTail = false): Promise<{ hash: string | null; incompleteTail: boolean }> {
  let previous: string | null = null
  let hasRowBaseline = false
  let fragments: Buffer[] = []
  let recordBytes = 0
  const source = await scanCompressedLog(path, async chunk => {
    let offset = 0
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset)
      const end = newline === -1 ? chunk.length : newline + 1
      const fragment = chunk.subarray(offset, end)
      recordBytes += fragment.length
      if (recordBytes > MAX_EVENT_RECORD_BYTES) fail('EVENT_LOG_LIMIT', 503, 'An Event Log record exceeds the 256 MiB decoded limit.')
      fragments.push(fragment)
      if (newline !== -1) {
        let value: EventRecord
        try {
          const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(fragments, recordBytes))
          const parsed: unknown = JSON.parse(text)
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('Invalid record')
          const candidate = parsed as Partial<Omit<EventRecord, 'format'>> & { format?: unknown }
          if (candidate.format !== undefined && candidate.format !== 'rows-base-v1' && candidate.format !== 'rows-delta-v1') throw new Error('Unknown mirror format')
          if (typeof candidate.revision !== 'number' || !Number.isSafeInteger(candidate.revision) || candidate.revision < 0 ||
              typeof candidate.occurred_at !== 'string' || typeof candidate.hash !== 'string' ||
              (candidate.previous_hash !== null && typeof candidate.previous_hash !== 'string') || !Object.hasOwn(candidate, 'state')) throw new Error('Invalid record')
          value = candidate as EventRecord
        } catch { fail('EVENT_LOG_INVALID', 503, 'The Event Log contains an invalid record.') }
        if (value.format === 'rows-delta-v1' && !hasRowBaseline) fail('EVENT_LOG_INVALID', 503, 'Missing mirror baseline.')
        hasRowBaseline = value.format !== undefined
        const base = { revision: value.revision, occurred_at: value.occurred_at, previous_hash: value.previous_hash, state: value.state, ...(value.format && { format: value.format }) }
        if (value.previous_hash !== previous || value.hash !== hash(base as unknown as Json)) fail('EVENT_LOG_INVALID', 503, 'The Event Log hash chain is invalid.')
        await consume(value, recordBytes)
        previous = value.hash
        fragments = []
        recordBytes = 0
      }
      offset = end
    }
  })
  const incompleteTail = source.incompleteTail || recordBytes !== 0
  if (incompleteTail && !allowIncompleteTail) fail('EVENT_LOG_INVALID', 503, 'The Event Log has an incomplete final record. Use storage:repair to recover into a new file.')
  return { hash: previous, incompleteTail }
}

function hash(value: Json): string {
  return createHash('sha256').update(canonicalize(value)).digest('hex')
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}
