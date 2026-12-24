import type { Observability } from '../runtime/observability.js'
import { compressBytesAsync, decompressBytesAsync, encodeText, MAX_DATABASE_PAYLOAD_BYTES } from './compression.js'
import type { Sqlite, SqliteStatement } from './database.js'
import type { EventLogCapture } from './event-log-capture.js'
import { PAYLOAD_COLUMNS } from './schema.js'
import type { Document, Row, StorageActivity, StorageCursor, StorageMaintenanceOptions } from './types.js'

const agentOwner = { joins: 'JOIN agents a ON a.id = p.agent_id', scope: "'task:' || a.task_id" }
const callOwner = { joins: 'LEFT JOIN agents a ON a.id = p.agent_id', scope: "COALESCE('task:' || a.task_id, 'project:' || p.project_id)" }
const STORAGE_OWNERS: Readonly<Record<string, { readonly joins: string; readonly scope: string }>> = {
  messages: agentOwner, pending_messages: agentOwner, runs: agentOwner, model_attempts: agentOwner,
  context_items: agentOwner, context_overrides: agentOwner, working_context_items: agentOwner,
  working_contexts: agentOwner, projection_decisions: agentOwner, agent_todos: agentOwner, agent_idle_compactions: agentOwner,
  steps: { joins: 'JOIN runs r ON r.id = p.run_id JOIN agents a ON a.id = r.agent_id', scope: "'task:' || a.task_id" },
  attempt_capabilities: { joins: 'JOIN model_attempts m ON m.id = p.attempt_id JOIN agents a ON a.id = m.agent_id', scope: "'task:' || a.task_id" },
  calls: callOwner,
  results: { joins: 'JOIN calls c ON c.id = p.call_id LEFT JOIN agents a ON a.id = c.agent_id', scope: "COALESCE('task:' || a.task_id, 'project:' || c.project_id)" },
  context_compactions: { joins: 'JOIN context_items i ON i.id = p.context_item_id JOIN agents a ON a.id = i.agent_id', scope: "'task:' || a.task_id" },
  side_effect_ledgers: { joins: 'JOIN steps s ON s.id = p.step_id JOIN runs r ON r.id = s.run_id JOIN agents a ON a.id = r.agent_id', scope: "'task:' || a.task_id" },
  ingress_requests: { joins: '', scope: 'p.scope_key' },
  purge_cleanups: { joins: '', scope: "'project:' || p.project_id" }
}

const STORAGE_FIELDS = Object.entries(PAYLOAD_COLUMNS).flatMap(([table, columns]) => {
  const owner = STORAGE_OWNERS[table]
  if (owner === undefined) throw new Error(`Missing storage ownership for ${table}.`)
  return columns.map(column => ({ table, column, ...owner }))
})

const SCOPE_PARENT_SELECT: Readonly<Record<string, string>> = {
  calls: 'project_id, agent_id',
  runs: 'agent_id',
  steps: 'run_id',
  model_attempts: 'agent_id'
}

export class StorageTemperature {
  readonly #database: Sqlite
  readonly #prepare: (sql: string) => SqliteStatement
  readonly #isPrepareHooked: () => boolean
  readonly #mirror: EventLogCapture | undefined
  readonly #observability: Observability | undefined
  readonly #clock: () => number
  readonly #startedAt: number
  readonly #idleMs: number
  readonly #batchRows: number
  readonly #compress: (bytes: Uint8Array) => Promise<Buffer>
  readonly #activity = new Map<string, StorageActivity>()
  readonly #warming = new Map<string, StorageCursor>()
  readonly #coldScopes = new Map<string, boolean>()
  readonly #cooling: StorageCursor = { field: 0, rowid: 0 }
  #maintenanceTimer: ReturnType<typeof setInterval> | undefined
  #maintenanceImmediate: ReturnType<typeof setImmediate> | undefined
  #maintenanceJob: Promise<{ cooled: number; warmed: number }> | undefined
  #maintenanceError: string | null = null
  #checkpointPending = false
  #initializing = true
  #closed = false

  constructor(
    database: Sqlite,
    prepare: (sql: string) => SqliteStatement,
    isPrepareHooked: () => boolean,
    mirror: EventLogCapture | undefined,
    observability: Observability | undefined,
    storage: StorageMaintenanceOptions = {}
  ) {
    this.#database = database
    this.#prepare = prepare
    this.#isPrepareHooked = isPrepareHooked
    this.#mirror = mirror
    this.#observability = observability
    this.#clock = storage.now ?? Date.now
    this.#startedAt = this.#clock()
    this.#idleMs = storage.idleMs ?? 30 * 60 * 1000
    this.#batchRows = storage.batchRows ?? 32
    this.#compress = storage.compress ?? compressBytesAsync
    const interval = storage.intervalMs ?? 60 * 1000
    if (!Number.isSafeInteger(this.#idleMs) || this.#idleMs < 0 || !Number.isSafeInteger(interval) || interval < 0 ||
        !Number.isSafeInteger(this.#batchRows) || this.#batchRows < 1 || this.#batchRows > 1024) {
      throw new RangeError('Invalid storage maintenance options.')
    }
    if (interval > 0) {
      this.#maintenanceTimer = setInterval(() => { this.#runStorageMaintenance() }, interval)
      this.#maintenanceTimer.unref()
    }
  }

  finishInit(): void {
    this.#initializing = false
  }

  get initializing(): boolean {
    return this.#initializing
  }

  async close(): Promise<void> {
    this.#closed = true
    clearInterval(this.#maintenanceTimer)
    clearImmediate(this.#maintenanceImmediate)
    await this.#maintenanceJob
  }

  status(): Document {
    return {
      running: this.#maintenanceJob !== undefined,
      warming_scopes: this.#warming.size,
      tracked_scopes: this.#activity.size,
      last_error: this.#maintenanceError,
      idle_ms: this.#idleMs
    }
  }

  dropScope(scope: string): void {
    this.#activity.delete(scope)
    this.#warming.delete(scope)
    this.#coldScopes.delete(scope)
    this.#prepare('DELETE FROM storage_cold_scopes WHERE scope = ?').run(scope)
  }

  /** One bounded batch; physical changes do not publish business revisions or events. */
  maintain(): Promise<{ cooled: number; warmed: number }> {
    if (this.#closed) return Promise.resolve({ cooled: 0, warmed: 0 })
    this.#maintenanceJob ??= this.#maintainStorage().then(result => {
      this.#maintenanceError = null
      return result
    }, (error: unknown) => {
      this.#maintenanceError = error instanceof Error ? error.message : String(error)
      this.#observability?.increment('storage_maintenance_failures')
      throw error
    }).finally(() => {
      this.#maintenanceJob = undefined
      if (this.#warming.size > 0 && this.#maintenanceError === null) this.#scheduleStorageMaintenance()
    })
    return this.#maintenanceJob
  }

  touch(scope: string): void {
    if (this.#initializing || this.#closed) return
    const previous = this.#activity.get(scope)
    this.#activity.set(scope, { time: this.#clock(), generation: (previous?.generation ?? 0) + 1 })
    let cold = this.#coldScopes.get(scope)
    if (cold === undefined || this.#isPrepareHooked()) {
      cold = this.#prepare('SELECT 1 FROM storage_cold_scopes WHERE scope = ?').get(scope) !== undefined
      this.#coldScopes.set(scope, cold)
    }
    if (cold) {
      if (!this.#warming.has(scope)) this.#warming.set(scope, { field: 0, rowid: 0 })
      this.#scheduleStorageMaintenance()
    }
  }

  scopeFor(table: string, row: Row): string | undefined {
    if (table === 'projects') return `project:${String(row.id)}`
    if (table === 'tasks') return `task:${String(row.id)}`
    if (typeof row.task_id === 'string') return `task:${row.task_id}`
    if (typeof row.agent_id === 'string') {
      const agent = this.#prepare('SELECT task_id FROM agents WHERE id = ?').get(row.agent_id) as Row | undefined
      if (typeof agent?.task_id === 'string') return `task:${agent.task_id}`
    }
    for (const [column, parent] of [['call_id', 'calls'], ['run_id', 'runs'], ['step_id', 'steps'], ['attempt_id', 'model_attempts']] as const) {
      if (typeof row[column] !== 'string') continue
      const columns = SCOPE_PARENT_SELECT[parent] ?? 'id'
      const value = this.#prepare(`SELECT ${columns} FROM ${parent} WHERE id = ?`).get(row[column]) as Row | undefined
      if (value !== undefined) return this.scopeFor(parent, value)
    }
    return typeof row.project_id === 'string' ? `project:${row.project_id}` : undefined
  }

  async #maintainStorage(): Promise<{ cooled: number; warmed: number }> {
    const result = { cooled: 0, warmed: 0 }
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    let scanned = 0
    let bytes = 0
    const isClosed = (): boolean => this.#closed
    while (!isClosed() && scanned < this.#batchRows * 4 && result.cooled + result.warmed < this.#batchRows && bytes < 8 * 1024 * 1024) {
      const warm = this.#warming.entries().next().value
      const cursor = warm?.[1] ?? this.#cooling
      const field = STORAGE_FIELDS[cursor.field]
      if (field === undefined) {
        cursor.field = 0
        cursor.rowid = 0
        if (warm === undefined) {
          // Expired activity has the same eligibility as the process-start fallback; retain only live leases.
          for (const [scope, active] of this.#activity) if (!this.#warming.has(scope) && this.#clock() - active.time >= this.#idleMs) this.#activity.delete(scope)
          break
        }
        this.#warming.delete(warm[0])
        this.#coldScopes.set(warm[0], false)
        this.#prepare('DELETE FROM storage_cold_scopes WHERE scope = ?').run(warm[0])
        continue
      }
      const encoding = warm === undefined ? 'text' : 'blob'
      const source = `${field.table} p ${field.joins}`
      const row = this.#prepare(`SELECT p.rowid AS storage_rowid, ${field.scope} AS storage_scope FROM ${source}
        WHERE p.rowid > ? AND typeof(p.${field.column}) = ? ${warm === undefined ? '' : `AND (${field.scope}) = ?`} ORDER BY p.rowid LIMIT 1`)
        .get(cursor.rowid, encoding, ...(warm === undefined ? [] : [warm[0]])) as Row | undefined
      scanned++
      if (row === undefined) { cursor.field++; cursor.rowid = 0; continue }
      cursor.rowid = Number(row.storage_rowid)
      const scope = String(row.storage_scope)
      const activity = this.#activity.get(scope) ?? { time: this.#startedAt, generation: 0 }
      if (warm === undefined && this.#clock() - activity.time < this.#idleMs) continue
      const current = this.#prepare(`SELECT ${field.column} AS payload FROM ${field.table} WHERE rowid = ?`).get(cursor.rowid) as Row | undefined
      const expected = current?.payload
      if (warm === undefined ? typeof expected !== 'string' : !(expected instanceof Uint8Array)) continue
      let replacement: string | Buffer
      if (typeof expected === 'string') {
        const input = Buffer.from(encodeText(expected), 'utf8')
        bytes += input.length
        replacement = await this.#compress(input)
      } else if (expected instanceof Uint8Array) {
        bytes += expected.byteLength
        replacement = decoder.decode(await decompressBytesAsync(expected, MAX_DATABASE_PAYLOAD_BYTES))
        bytes += Buffer.byteLength(replacement)
      } else {
        continue
      }
      if (isClosed()) break
      const latest = this.#activity.get(scope) ?? { time: this.#startedAt, generation: 0 }
      // During cooling, any concurrent read/write bumps generation and cancels cooling.
      // During warming, concurrent reads also bump generation; let the SQLite CAS (`WHERE column IS ?`)
      // guard against concurrent writes so active readers never starve warming in a livelock.
      if (warm === undefined && (latest.generation !== activity.generation || this.#clock() - latest.time < this.#idleMs)) continue
      const update = this.#database.transaction(() => {
        const changed = this.#prepare(`UPDATE ${field.table} SET ${field.column} = ? WHERE rowid = ? AND ${field.column} IS ?
        AND rowid IN (SELECT p.rowid FROM ${source} WHERE (${field.scope}) = ?)`)
          .run(replacement, cursor.rowid, expected, scope).changes
        if (changed !== 0 && warm === undefined) {
          this.#prepare('INSERT OR IGNORE INTO storage_cold_scopes(scope) VALUES (?)').run(scope)
          this.#coldScopes.set(scope, true)
        }
        return changed
      })
      const changed = this.#mirror ? this.#mirror.physicalUpdate(() => update()) : update()
      if (changed !== 0) {
        if (warm === undefined) result.cooled++
        else result.warmed++
      }
    }
    const freePages = Number(this.#database.pragma('freelist_count', { simple: true }))
    this.#checkpointPending ||= result.cooled + result.warmed > 0 || freePages > 0
    if (!isClosed() && this.#checkpointPending) {
      if (freePages > 0) this.#database.pragma('incremental_vacuum(64)')
      // Readers may pin WAL pages. PASSIVE never waits for them; future batches retry reclamation.
      const checkpoint = this.#database.pragma('wal_checkpoint(PASSIVE)') as readonly { readonly log: number; readonly checkpointed: number }[]
      this.#checkpointPending = checkpoint.some(entry => entry.checkpointed < entry.log)
    }
    return result
  }

  #runStorageMaintenance(): void {
    void this.maintain().then(result => {
      if (result.cooled + result.warmed > 0) this.#scheduleStorageMaintenance()
    }).catch(() => {})
  }

  #scheduleStorageMaintenance(): void {
    if (this.#closed || this.#maintenanceImmediate !== undefined) return
    this.#maintenanceImmediate = setImmediate(() => {
      this.#maintenanceImmediate = undefined
      this.#runStorageMaintenance()
    })
    this.#maintenanceImmediate.unref()
  }
}
