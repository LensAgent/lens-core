import { randomUUID, createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { rename } from 'node:fs/promises'
import { beginStorageAccess } from '../store/file-activity.js'
import { dirname } from 'node:path'
import { appendCompressedLogSync } from '../store/compressed-log.js'

/** Core-reported transport evidence. Never implies a headquarters gateway receipt. */
export class ModelAuditLog {
  #failed = false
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

  append(event: Readonly<Record<string, unknown>>): void {
    if (this.#failed || this.#closing !== undefined) throw new Error('Model audit storage is unavailable.')
    try {
      const record = { ...event, schema_version: 1, source: 'core_reported', segment_id: this.segmentId,
        sequence: this.#sequence + 1, recorded_at: new Date().toISOString(), previous_hash: this.#previous }
      const hash = sha256(JSON.stringify(record))
      appendCompressedLogSync(this.path, Buffer.from(`${JSON.stringify({ ...record, hash })}\n`))
      this.#previous = hash
      this.#sequence += 1
    } catch (error) {
      this.#failed = true
      throw error
    }
  }

  async #seal(): Promise<void> {
    const finish = beginStorageAccess(this.path)
    const finishSealed = beginStorageAccess(this.sealedPath)
    try { await rename(this.path, this.sealedPath) } finally { finish(); finishSealed() }
  }

  close(): Promise<void> {
    this.#closing ??= this.#sequence === 0 || this.#failed ? Promise.resolve() : this.#seal()
    return this.#closing
  }
}

export function sha256(value: string): string { return createHash('sha256').update(value).digest('hex') }
