import { createHash } from 'node:crypto'
import { appendFile, mkdir, open, readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { canonicalize } from 'json-canonicalize'
import { now } from '../core/codec.js'
import { fail, type Json } from '../core/domain.js'

interface EventRecord {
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

  constructor(root: string, path: string, readonly fsync: boolean) {
    this.path = resolve(root, path)
  }

  get failed(): boolean {
    return this.#error !== undefined
  }

  async load(): Promise<void> {
    const records = await readEventLog(this.path).catch((error: unknown) => {
      if (isMissing(error)) return []
      throw error
    })
    this.#hash = records.at(-1)?.hash ?? null
  }

  append(revision: number, state: Json): void {
    if (this.failed) return
    this.#tail = this.#tail.then(async () => {
      if (this.failed) return
      const base = { revision, occurred_at: now(), previous_hash: this.#hash, state }
      const record: EventRecord = { ...base, hash: hash(base as unknown as Json) }
      await mkdir(dirname(this.path), { recursive: true })
      await appendFile(this.path, `${JSON.stringify(record)}\n`, 'utf8')
      if (this.fsync) {
        const file = await open(this.path, 'r+')
        try {
          await file.sync()
        } finally {
          await file.close()
        }
      }
      this.#hash = record.hash
    }).catch((error: unknown) => {
      // A failed append may have written only part of a record. Do not extend that chain.
      this.#error = error instanceof Error ? error : new Error(String(error))
    })
  }

  async close(): Promise<void> {
    await this.#tail
    if (this.#error !== undefined) throw this.#error
  }
}

export async function readEventLog(path: string): Promise<readonly EventRecord[]> {
  const source = await readFile(path, 'utf8')
  const records: EventRecord[] = []
  let previous: string | null = null
  for (const line of source.split(/\r?\n/).filter(Boolean)) {
    const value = JSON.parse(line) as EventRecord
    const base = { revision: value.revision, occurred_at: value.occurred_at, previous_hash: value.previous_hash, state: value.state }
    if (value.previous_hash !== previous || value.hash !== hash(base as unknown as Json)) fail('EVENT_LOG_INVALID', 503, 'The Event Log hash chain is invalid.')
    records.push(value)
    previous = value.hash
  }
  return records
}

function hash(value: Json): string {
  return createHash('sha256').update(canonicalize(value)).digest('hex')
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}
