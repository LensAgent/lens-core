import { beginStorageAccess } from '../store/file-activity.js'
import { mkdir, readdir, rename, stat, unlink } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { now } from '../core/codec.js'
import { randomUUID } from 'node:crypto'
import type { Json } from '../core/domain.js'
import type { HarnessConfig } from '../config/schema.js'
import { appendCompressedLog, assertCompressedLogFile, scanCompressedLog } from '../store/compressed-log.js'

export interface RuntimeRecord {
  readonly sequence: number
  readonly occurred_at: string
  readonly component: string
  readonly operation: string
  readonly outcome: string
  readonly duration_ms: number
  readonly fields: Readonly<Record<string, Json>>
}

export class Observability {
  readonly #logs: RuntimeRecord[] = []
  readonly #traces: RuntimeRecord[] = []
  readonly #agentOps: RuntimeRecord[] = []
  readonly #metrics = new Map<string, number>()
  readonly #capacity: number
  readonly #root: string
  readonly #logConfig: NonNullable<HarnessConfig['observability']>['logs']
  #sequence = 0
  #writeTail: Promise<void> = Promise.resolve()
  #nextRetentionAt = 0
  #checkTail = true
  #queuedRecords = 0
  #queuedBytes = 0
  #lastWriteError: string | null = null
  #lastWarningAt = 0
  #closed = false

  constructor(root: string, config: HarnessConfig['observability']) {
    this.#root = root
    this.#capacity = config?.traces?.capacity ?? 2048
    this.#logConfig = config?.logs
  }

  record(component: string, operation: string, outcome: string, durationMs: number, fields: Readonly<Record<string, Json>> = {}): void {
    const record: RuntimeRecord = {
      sequence: ++this.#sequence,
      occurred_at: now(),
      component: component.slice(0, 128),
      operation: operation.slice(0, 256),
      outcome: outcome.slice(0, 128),
      duration_ms: durationMs,
      fields: safeFields(fields)
    }
    this.#push(this.#logs, record)
    this.#push(this.#traces, record)
    if (component === 'agent' || component === 'call') this.#push(this.#agentOps, record)
    this.increment(`${component}_${operation}_${outcome}`)
    if (this.#logConfig?.enabled === true && !this.#closed) {
      const bytes = Buffer.byteLength(JSON.stringify(record))
      if (this.#queuedRecords >= (this.#logConfig.maxQueuedRecords ?? 1024) || this.#queuedBytes + bytes > (this.#logConfig.maxQueuedBytes ?? 4194304)) {
        this.increment('log_records_dropped')
        return
      }
      this.#queuedRecords++
      this.#queuedBytes += bytes
      this.#writeTail = this.#writeTail.then(() => this.#write(record)).catch((error: unknown) => {
        this.#checkTail = true
        this.#lastWriteError = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code.slice(0, 64) : 'LOG_WRITE_FAILED'
        this.increment('log_write_failures')
        if (Date.now() - this.#lastWarningAt > 60000) {
          this.#lastWarningAt = Date.now()
          process.stderr.write('Lens observability: log sink failed; see runtime diagnostics.\n')
        }
      }).finally(() => { this.#queuedRecords--; this.#queuedBytes -= bytes })
    }
  }

  increment(name: string, amount = 1): void {
    const key = metricName(name).slice(0, 128)
    if (!this.#metrics.has(key) && this.#metrics.size >= 1024) {
      this.#metrics.set('metric_series_dropped', (this.#metrics.get('metric_series_dropped') ?? 0) + 1)
      return
    }
    this.#metrics.set(key, (this.#metrics.get(key) ?? 0) + amount)
  }

  status(): Readonly<Record<string, Json>> {
    return { queued_records: this.#queuedRecords, queued_bytes: this.#queuedBytes, last_write_error: this.#lastWriteError, metric_series: this.#metrics.size }
  }

  logs(limit: number): readonly RuntimeRecord[] {
    return this.#logs.slice(-limit)
  }

  traces(limit: number): readonly RuntimeRecord[] {
    return this.#traces.slice(-limit)
  }

  agentOps(limit: number): readonly RuntimeRecord[] {
    return this.#agentOps.slice(-limit)
  }

  metrics(): string {
    return [...this.#metrics.entries()].sort(([left], [right]) => left.localeCompare(right))
      .map(([name, value]) => `# TYPE lens_${name} counter\nlens_${name} ${value}`)
      .join('\n') + '\n'
  }

  async close(): Promise<void> {
    this.#closed = true
    await this.#writeTail
  }

  #push(target: RuntimeRecord[], record: RuntimeRecord): void {
    target.push(record)
    if (target.length > this.#capacity) target.splice(0, target.length - this.#capacity)
  }

  async #write(record: RuntimeRecord): Promise<void> {
    const config = this.#logConfig
    if (config === undefined) return
    const path = resolve(this.#root, config.path)
    const finishes = [beginStorageAccess(path)]
    try {
    await mkdir(dirname(path), { recursive: true })
    if (this.#checkTail) {
      try {
        const checked = await scanCompressedLog(path, () => {})
        if (checked.incompleteTail) {
          // Preserve torn evidence; never append a new frame into the unfinished old frame.
          await rename(path, `${path}.${randomUUID()}.incomplete`)
          this.increment('log_tails_quarantined')
        }
      } catch (error) { if (!missing(error)) throw error }
      this.#checkTail = false
    }
    if (Date.now() >= this.#nextRetentionAt) {
      await pruneLogs(path, config.retentionDays)
      this.#nextRetentionAt = Date.now() + 60 * 60 * 1000
    }
    const size = await stat(path).then((entry) => entry.size, (error: unknown) => { if (missing(error)) return 0; throw error })
    if (size >= config.maxFileBytes) {
      for (let index = 1; index < config.maxFiles; index++) finishes.push(beginStorageAccess(`${path}.${index}`))
      if (config.maxFiles === 1) await allowMissing(unlink(path))
      else await allowMissing(unlink(`${path}.${config.maxFiles - 1}`))
      for (let index = config.maxFiles - 2; index >= 1; index -= 1) {
        await allowMissing(rename(`${path}.${index}`, `${path}.${index + 1}`))
      }
      if (config.maxFiles > 1) {
        await allowMissing(rename(path, `${path}.1`))
      }
    }
    await appendCompressedLog(path, Buffer.from(`${JSON.stringify(record)}\n`))
    } finally { for (const finish of finishes) finish() }
  }
}

async function pruneLogs(path: string, retentionDays: number): Promise<void> {
  const threshold = Date.now() - retentionDays * 86400000
  const directory = dirname(path)
  const name = basename(path)
  for (const entry of await readdir(directory)) {
    if (entry !== name && !(entry.startsWith(`${name}.`) && /^\d+$/u.test(entry.slice(name.length + 1)))) continue
    const candidate = resolve(directory, entry)
    await allowMissing(assertCompressedLogFile(candidate))
    const modified = await stat(candidate).then((value) => value.mtimeMs, (error: unknown) => { if (missing(error)) return Date.now(); throw error })
    if (modified < threshold) await allowMissing(unlink(candidate))
  }
}

function metricName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_]/g, '_')
}

// Operational records contain identifiers and bounded status facts, never request bodies.
function safeFields(fields: Readonly<Record<string, Json>>): Readonly<Record<string, Json>> {
  const allowed = new Set(['project_id', 'requested_project_id', 'agent_id', 'call_id', 'run_id', 'step_id', 'state', 'outcome', 'outcome_unknown', 'error_code', 'error_name', 'status', 'reason', 'grace_ms', 'interrupted', 'server_id'])
  return Object.fromEntries(Object.entries(fields).filter(([key, value]) => allowed.has(key) && (value === null || typeof value !== 'object')).map(([key, value]) => [key, typeof value === 'string' ? value.slice(0, 256) : value]))
}

function missing(error: unknown): boolean { return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT' }
async function allowMissing(operation: Promise<void>): Promise<void> {
  try { await operation } catch (error) { if (!missing(error)) throw error }
}
