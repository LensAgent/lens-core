import { randomUUID, createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { rename } from 'node:fs/promises'
import { beginStorageAccess } from '../store/file-activity.js'
import { dirname } from 'node:path'
import { appendCompressedLog } from '../store/compressed-log.js'

/** Core-reported transport evidence. Never implies a headquarters gateway receipt. */
export class ModelAuditLog {
  #failure: Error | undefined
  #tail: Promise<void> = Promise.resolve()
  #sequence = 0
  #previous: string | null = null
  #closing: Promise<void> | undefined
  readonly segmentId = randomUUID()
  readonly sealedPath: string

  constructor(readonly path: string) {
    if (!path.endsWith('.active.zlog')) throw new Error('An active audit segment must use the .active.zlog suffix.')
    this.sealedPath = path.replace(/\.active\.zlog$/u, '.zlog')
    mkdirSync(dirname(path), { recursive: true })
  }

  /** Callers await durable acknowledgement before proceeding to the next model event. */
  append(event: Readonly<Record<string, unknown>>): Promise<void> {
    if (this.#failure !== undefined) return Promise.reject(this.#failure)
    if (this.#closing !== undefined) return Promise.reject(new Error('Model audit storage is closed.'))
    const operation = this.#tail.then(async () => {
      if (this.#failure !== undefined) throw this.#failure
      const record = { ...event, schema_version: 1, source: 'core_reported', segment_id: this.segmentId,
        sequence: this.#sequence + 1, recorded_at: new Date().toISOString(), previous_hash: this.#previous }
      const hash = sha256(JSON.stringify(record))
      await appendCompressedLog(this.path, Buffer.from(`${JSON.stringify({ ...record, hash })}\n`), true)
      this.#previous = hash
      this.#sequence += 1
    }).catch((error: unknown) => {
      this.#failure = error instanceof Error ? error : new Error('Model audit storage failed.', { cause: error })
      throw this.#failure
    })
    this.#tail = operation.catch(() => {})
    return operation
  }

  async #seal(): Promise<void> {
    const finish = beginStorageAccess(this.path)
    const finishSealed = beginStorageAccess(this.sealedPath)
    try { await rename(this.path, this.sealedPath) } finally { finish(); finishSealed() }
  }

  close(): Promise<void> {
    this.#closing ??= this.#tail.then(async () => {
      if (this.#failure !== undefined) throw this.#failure
      if (this.#sequence > 0) await this.#seal()
    })
    return this.#closing
  }
}

export function sha256(value: string): string { return createHash('sha256').update(value).digest('hex') }
