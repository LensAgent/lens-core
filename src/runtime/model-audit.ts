import { randomUUID, createHash } from 'node:crypto'
import { mkdirSync, openSync, writeFileSync, fsyncSync, closeSync } from 'node:fs'
import { dirname } from 'node:path'

/** Core-reported transport evidence. Never implies a headquarters gateway receipt. */
export class ModelAuditLog {
  #failed = false
  #sequence = 0
  #previous: string | null = null
  readonly segmentId = randomUUID()

  constructor(readonly path: string) { mkdirSync(dirname(path), { recursive: true }) }

  append(event: Readonly<Record<string, unknown>>): void {
    if (this.#failed) throw new Error('Model audit storage is unavailable.')
    try {
      const record = { ...event, schema_version: 1, source: 'core_reported', segment_id: this.segmentId,
        sequence: this.#sequence + 1, recorded_at: new Date().toISOString(), previous_hash: this.#previous }
      const hash = sha256(JSON.stringify(record))
      const file = openSync(this.path, 'a', 0o600)
      try { writeFileSync(file, `${JSON.stringify({ ...record, hash })}\n`); fsyncSync(file) }
      finally { closeSync(file) }
      this.#previous = hash
      this.#sequence += 1
    } catch (error) {
      this.#failed = true
      throw error
    }
  }
}

export function sha256(value: string): string { return createHash('sha256').update(value).digest('hex') }
