import { appendFile, mkdir, readdir, rename, stat, unlink } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { now } from '../core/codec.js'
import type { Json } from '../core/domain.js'
import type { HarnessConfig } from '../config/schema.js'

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
  #retentionChecked = false

  constructor(root: string, config: HarnessConfig['observability']) {
    this.#root = root
    this.#capacity = config?.traces?.capacity ?? 2048
    this.#logConfig = config?.logs
  }

  record(component: string, operation: string, outcome: string, durationMs: number, fields: Readonly<Record<string, Json>> = {}): void {
    const record: RuntimeRecord = {
      sequence: ++this.#sequence,
      occurred_at: now(),
      component,
      operation,
      outcome,
      duration_ms: durationMs,
      fields
    }
    this.#push(this.#logs, record)
    this.#push(this.#traces, record)
    if (component === 'agent' || component === 'call') this.#push(this.#agentOps, record)
    this.increment(`${component}_${operation}_${outcome}`)
    if (this.#logConfig?.enabled === true) {
      this.#writeTail = this.#writeTail.then(() => this.#write(record)).catch(() => undefined)
    }
  }

  increment(name: string, amount = 1): void {
    this.#metrics.set(metricName(name), (this.#metrics.get(metricName(name)) ?? 0) + amount)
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
    await mkdir(dirname(path), { recursive: true })
    if (!this.#retentionChecked) {
      this.#retentionChecked = true
      await pruneLogs(path, config.retentionDays)
    }
    const size = await stat(path).then((entry) => entry.size, () => 0)
    if (size >= config.maxFileBytes) {
      if (config.maxFiles === 1) await unlink(path).catch(() => undefined)
      else await unlink(`${path}.${config.maxFiles - 1}`).catch(() => undefined)
      for (let index = config.maxFiles - 2; index >= 1; index -= 1) {
        await rename(`${path}.${index}`, `${path}.${index + 1}`).catch(() => undefined)
      }
      if (config.maxFiles > 1) await rename(path, `${path}.1`).catch(() => undefined)
    }
    await appendFile(path, `${JSON.stringify(record)}\n`, 'utf8')
  }
}

async function pruneLogs(path: string, retentionDays: number): Promise<void> {
  const threshold = Date.now() - retentionDays * 86400000
  const directory = dirname(path)
  const name = basename(path)
  for (const entry of await readdir(directory).catch(() => [])) {
    if (entry !== name && !entry.startsWith(`${name}.`)) continue
    const candidate = resolve(directory, entry)
    const modified = await stat(candidate).then((value) => value.mtimeMs, () => Date.now())
    if (modified < threshold) await unlink(candidate).catch(() => undefined)
  }
}

function metricName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_]/g, '_')
}
