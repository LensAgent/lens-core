import {
  closeSync,
  existsSync,
  ftruncateSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  writeSync
} from 'node:fs'
import { dirname, resolve } from 'node:path'
import { canonicalJson, digestJson, now } from '../../shared/codec.js'

export type EncodedSqlValue =
  | null
  | boolean
  | number
  | string
  | { readonly type: 'bigint'; readonly value: string }
  | { readonly type: 'buffer'; readonly value: string }
  | { readonly type: 'undefined' }
  | { readonly type: 'array'; readonly value: readonly EncodedSqlValue[] }
  | { readonly type: 'object'; readonly value: Readonly<Record<string, EncodedSqlValue>> }

export interface CapturedSqlStatement {
  readonly sql: string
  readonly parameters: readonly EncodedSqlValue[]
}

export interface SqliteEventLogRecord {
  readonly version: 1
  readonly kind: 'sqlite.transaction'
  readonly event_id: string
  readonly transaction_id: string
  readonly state_revision: string | null
  readonly occurred_at: string
  readonly statements: readonly CapturedSqlStatement[]
  readonly previous_digest: string | null
  readonly digest: string
}

interface SqliteEventLogBody {
  readonly version: 1
  readonly kind: 'sqlite.transaction'
  readonly event_id: string
  readonly transaction_id: string
  readonly state_revision: string | null
  readonly occurred_at: string
  readonly statements: readonly CapturedSqlStatement[]
  readonly previous_digest: string | null
}

export function encodeSqlParameters(parameters: readonly unknown[]): readonly EncodedSqlValue[] {
  return parameters.map(encodeSqlValue)
}

export function decodeSqlParameters(parameters: readonly EncodedSqlValue[]): readonly unknown[] {
  return parameters.map(decodeSqlValue)
}

function encodeSqlValue(value: unknown): EncodedSqlValue {
  if (value === null) return null
  if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') return value
  if (typeof value === 'bigint') return { type: 'bigint', value: value.toString() }
  if (value === undefined) return { type: 'undefined' }
  if (value instanceof Uint8Array) {
    return { type: 'buffer', value: Buffer.from(value).toString('base64') }
  }
  if (Array.isArray(value)) return { type: 'array', value: value.map(encodeSqlValue) }
  if (typeof value === 'object') {
    const record: Record<string, EncodedSqlValue> = {}
    for (const [key, entry] of Object.entries(value)) record[key] = encodeSqlValue(entry)
    return { type: 'object', value: record }
  }
  throw new TypeError(`Unsupported SQLite parameter type: ${typeof value}`)
}

function decodeSqlValue(value: EncodedSqlValue): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return value
  }
  if (value.type === 'bigint') return BigInt(value.value)
  if (value.type === 'buffer') return Buffer.from(value.value, 'base64')
  if (value.type === 'undefined') return undefined
  if (value.type === 'array') return value.value.map(decodeSqlValue)
  const record: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value.value)) record[key] = decodeSqlValue(entry)
  return record
}

export interface SqliteEventLogOptions {
  readonly path: string
  readonly fsync?: boolean
}

export class SqliteEventLog {
  readonly #path: string
  readonly #fsync: boolean
  #lastDigest: string | null | undefined

  constructor(options: SqliteEventLogOptions) {
    this.#path = resolve(options.path)
    this.#fsync = options.fsync === true
  }

  get path(): string {
    return this.#path
  }

  append(input: {
    readonly transactionId: string
    readonly stateRevision: string | null
    readonly statements: readonly CapturedSqlStatement[]
  }): SqliteEventLogRecord {
    if (input.statements.length === 0) {
      throw new Error('Cannot append an empty SQLite transaction event.')
    }
    const body: SqliteEventLogBody = {
      version: 1,
      kind: 'sqlite.transaction',
      event_id: `${input.transactionId}:${input.stateRevision ?? 'none'}`,
      transaction_id: input.transactionId,
      state_revision: input.stateRevision,
      occurred_at: now(),
      statements: input.statements,
      previous_digest: this.lastDigest()
    }
    const record: SqliteEventLogRecord = {
      ...body,
      digest: digestJson(body)
    }
    const line = `${canonicalJson(record)}\n`
    mkdirSync(dirname(this.#path), { recursive: true })
    truncateIncompleteTail(this.#path)
    const descriptor = openSync(this.#path, 'a')
    try {
      writeSync(descriptor, line, undefined, 'utf8')
      if (this.#fsync) fsyncSync(descriptor)
      this.#lastDigest = record.digest
      return record
    } catch (error) {
      // A write or fsync may fail after the kernel accepted the complete line.
      // Force the next append to inspect the file instead of trusting stale state.
      this.#lastDigest = undefined
      throw error
    } finally {
      closeSync(descriptor)
    }
  }

  read(): readonly SqliteEventLogRecord[] {
    if (!existsSync(this.#path)) return []
    const content = readFileSync(this.#path, 'utf8')
    const complete = content.endsWith('\n') ? content : content.slice(0, content.lastIndexOf('\n') + 1)
    const records: SqliteEventLogRecord[] = []
    let previousDigest: string | null = null
    for (const line of complete.split('\n')) {
      if (line.length === 0) continue
      const parsed: unknown = JSON.parse(line)
      const record = asRecord(parsed)
      if (record === null || record.version !== 1 || record.kind !== 'sqlite.transaction'
        || typeof record.event_id !== 'string' || typeof record.transaction_id !== 'string'
        || (record.state_revision !== null && typeof record.state_revision !== 'string')
        || typeof record.occurred_at !== 'string' || !Array.isArray(record.statements)
        || (record.previous_digest !== null && typeof record.previous_digest !== 'string')
        || typeof record.digest !== 'string') {
        throw new Error('The SQLite Event Log contains an invalid record.')
      }
      const body: SqliteEventLogBody = {
        version: 1,
        kind: 'sqlite.transaction',
        event_id: record.event_id,
        transaction_id: record.transaction_id,
        state_revision: record.state_revision,
        occurred_at: record.occurred_at,
        statements: record.statements.map(parseStatement),
        previous_digest: record.previous_digest
      }
      if (body.previous_digest !== previousDigest || digestJson(body) !== record.digest) {
        throw new Error('The SQLite Event Log hash chain is invalid.')
      }
      records.push({ ...body, digest: record.digest })
      previousDigest = record.digest
    }
    this.#lastDigest = previousDigest
    return records
  }

  lastDigest(): string | null {
    if (this.#lastDigest !== undefined) return this.#lastDigest
    this.#lastDigest = readLastDigest(this.#path)
    return this.#lastDigest
  }
}

function readLastDigest(path: string): string | null {
  if (!existsSync(path)) return null
  const descriptor = openSync(path, 'r')
  try {
    const size = statSync(path).size
    if (size === 0) return null
    const chunkSize = 64 * 1024
    let position = size
    let suffix = ''
    let skipTrailingPartial = false
    const lastByte = Buffer.alloc(1)
    readSync(descriptor, lastByte, 0, 1, size - 1)
    skipTrailingPartial = lastByte[0] !== 10
    while (position > 0) {
      const length = Math.min(chunkSize, position)
      position -= length
      const buffer = Buffer.allocUnsafe(length)
      readSync(descriptor, buffer, 0, length, position)
      suffix = buffer.toString('utf8') + suffix
      const lines = suffix.split('\n')
      const prefix = position > 0 ? lines.shift() ?? '' : ''
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        const line = lines[index]
        if (line === undefined || line.length === 0) continue
        if (skipTrailingPartial) {
          skipTrailingPartial = false
          continue
        }
        const record = asRecord(JSON.parse(line))
        if (record === null || typeof record.digest !== 'string') {
          throw new Error('The SQLite Event Log tail is invalid.')
        }
        return record.digest
      }
      suffix = prefix
    }
    return null
  } finally {
    closeSync(descriptor)
  }
}

function truncateIncompleteTail(path: string): void {
  if (!existsSync(path)) return
  const size = statSync(path).size
  if (size === 0) return
  const descriptor = openSync(path, 'r+')
  try {
    const lastByte = Buffer.alloc(1)
    readSync(descriptor, lastByte, 0, 1, size - 1)
    if (lastByte[0] === 10) return
    const chunkSize = 64 * 1024
    let position = size
    while (position > 0) {
      const length = Math.min(chunkSize, position)
      position -= length
      const buffer = Buffer.allocUnsafe(length)
      readSync(descriptor, buffer, 0, length, position)
      for (let index = buffer.length - 1; index >= 0; index -= 1) {
        if (buffer[index] === 10) {
          ftruncateSync(descriptor, position + index + 1)
          return
        }
      }
    }
    ftruncateSync(descriptor, 0)
  } finally {
    closeSync(descriptor)
  }
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : null
}

function parseStatement(value: unknown): CapturedSqlStatement {
  const record = asRecord(value)
  if (record === null || typeof record.sql !== 'string' || record.sql.trim().length === 0
    || !Array.isArray(record.parameters)) {
    throw new Error('The SQLite Event Log contains an invalid SQL statement.')
  }
  return {
    sql: record.sql,
    parameters: record.parameters.map(parseEncodedSqlValue)
  }
}

function parseEncodedSqlValue(value: unknown): EncodedSqlValue {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('The SQLite Event Log contains a non-finite number.')
    return value
  }
  const record = asRecord(value)
  if (record === null || typeof record.type !== 'string') {
    throw new Error('The SQLite Event Log contains an invalid SQL parameter.')
  }
  if (record.type === 'bigint' || record.type === 'buffer') {
    if (typeof record.value !== 'string') throw new Error('The SQLite Event Log parameter value is invalid.')
    return { type: record.type, value: record.value }
  }
  if (record.type === 'undefined') return { type: 'undefined' }
  if (record.type === 'array') {
    if (!Array.isArray(record.value)) throw new Error('The SQLite Event Log array parameter is invalid.')
    return { type: 'array', value: record.value.map(parseEncodedSqlValue) }
  }
  if (record.type === 'object') {
    const object = asRecord(record.value)
    if (object === null) throw new Error('The SQLite Event Log object parameter is invalid.')
    const parsed: Record<string, EncodedSqlValue> = {}
    for (const [key, entry] of Object.entries(object)) parsed[key] = parseEncodedSqlValue(entry)
    return { type: 'object', value: parsed }
  }
  throw new Error('The SQLite Event Log parameter type is invalid.')
}

export interface ReplayDatabase {
  transaction<T>(work: () => T): () => T
  prepare(sql: string): { run(...parameters: readonly unknown[]): unknown }
}

export function replaySqliteEventLog(
  database: ReplayDatabase,
  records: readonly SqliteEventLogRecord[]
): number {
  let applied = 0
  const prepared = new Map<string, { run(...parameters: readonly unknown[]): unknown }>()
  for (const record of records) {
    const transaction = database.transaction(() => {
      for (const statement of record.statements) {
        const preparedStatement = prepared.get(statement.sql) ?? database.prepare(statement.sql)
        prepared.set(statement.sql, preparedStatement)
        preparedStatement.run(...decodeSqlParameters(statement.parameters))
      }
      applied += 1
    })
    transaction()
  }
  return applied
}
