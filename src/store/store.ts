import type { Observability } from '../runtime/observability.js'
import { assertContextBoundaries, assertContextTransition, boundaryMessages, contextToolCalls } from '../core/context-boundaries.js'
import { digest, id, json, jsonRecord, now } from '../core/codec.js'
import { fail, type ChangedEntity, type ChangeSet, type EntityRef, type Json, type ModelMessage, type ModelResponse, type Page, type ResultEnvelope } from '../core/domain.js'
import type { EventBus } from '../runtime/events.js'
import { estimateTokens, tokenSlice } from '../runtime/tokenizer.js'
import { policyPrompt } from '../runtime/policy.js'
import { isWaitTool } from '../runtime/time.js'
import { backgroundReceipt } from '../core/call-receipt.js'
import { activeContextItems } from '../core/context.js'
import type { Sqlite } from './database.js'
import type { AutoReviewResult, ReviewContext } from '../contracts/review.js'
import { EventLogCapture } from './event-log-capture.js'
import type { EventLog } from './event-log.js'
import { compressBytesAsync, decompressBytesAsync, decodeJson, decodeText, encodeJson, encodeText, MAX_DATABASE_PAYLOAD_BYTES } from './compression.js'
import { PAYLOAD_COLUMNS, STATE_TABLES } from './schema.js'
import { webActivity } from '../core/web-activity.js'
import { ACCESS_PERMISSIONS, authorityAllows, intersectProjects, type RunAuthority } from '../contracts/authorization.js'
import { runtimeSnapshotRows } from './projections/runtime-snapshot.js'
import { projectResult } from './projections/result.js'

type Row = Readonly<Record<string, unknown>>
export type Document = Readonly<Record<string, Json>>

const CONTEXT_WITH_GROUP = `SELECT c.*, c.id AS context_item_id,
  (SELECT state FROM context_turn_groups WHERE id = c.turn_group_id) AS turn_group_state,
  EXISTS(SELECT 1 FROM context_items AS grouped WHERE grouped.turn_group_id = c.turn_group_id AND grouped.locked = 1) AS turn_group_locked
  FROM context_items AS c`

/** A checked cleanup target, scoped to the Workspace bindings observed before network I/O. */
export interface ScopedCleanupIdentity {
  readonly stateId: string
  readonly workspaceBindings: Readonly<Record<string, string>>
}
export type CleanupIdentity = string | ScopedCleanupIdentity

export interface StorageMaintenanceOptions {
  readonly idleMs?: number
  /** Set to zero to drive maintenance explicitly, for deterministic tests. */
  readonly intervalMs?: number
  readonly batchRows?: number
  readonly now?: () => number
  readonly compress?: (bytes: Uint8Array) => Promise<Buffer>
}

interface StorageCursor { field: number; rowid: number }
interface StorageActivity { readonly time: number; readonly generation: number }

interface PageOptions {
  readonly cursor?: string
  readonly limit: number
}

interface AgentCreate {
  readonly taskId: string
  readonly sessionId: string
  readonly parentAgentId?: string
  readonly name: string
  readonly model: string
  readonly modelReasoningEffort: string
  readonly policyPreset: string
  readonly capabilities: Readonly<Record<string, string>>
  readonly loadedCapabilities: readonly string[]
}

interface MessageIds {
  readonly messageId: string
  readonly pendingId: string
  readonly runId: string
  readonly contextId: string
  readonly turnGroupId: string
}

export interface IngressCommand {
  readonly clientId: string
  readonly key: string
  readonly operation: string
  readonly digest: string
  readonly authorization?: RunAuthority
}

export interface IdleCompactionCandidate {
  readonly projectId: string
  readonly agentId: string
  readonly settingsRevision: number
  readonly authorization: RunAuthority
}

type AgentDelivery = {
  readonly agent_id: string
  readonly session_id: string
  readonly project_id: string
  readonly message_id: string
  readonly run_id: string
  readonly wake_requested: boolean
}

export class Store {
  readonly #database: Sqlite
  readonly #events: EventBus
  readonly #eventLog: EventLog | undefined
  readonly #mirror: EventLogCapture | undefined
  #batchChanges: EntityRef[] | undefined
  readonly #clock: () => number
  readonly #startedAt: number
  readonly #idleMs: number
  readonly #batchRows: number
  readonly #compress: (bytes: Uint8Array) => Promise<Buffer>
  readonly #activity = new Map<string, StorageActivity>()
  readonly #warming = new Map<string, StorageCursor>()
  readonly #cooling: StorageCursor = { field: 0, rowid: 0 }
  #maintenanceTimer: ReturnType<typeof setInterval> | undefined
  #maintenanceImmediate: ReturnType<typeof setImmediate> | undefined
  #maintenanceJob: Promise<{ cooled: number; warmed: number }> | undefined
  #maintenanceError: string | null = null
  #ingressRetentionError: string | null = null
  #attemptRetentionError: string | null = null
  #checkpointPending = false
  #initializing = true
  #closed = false

  // Runtime eviction must not discard in-memory Agent state. Never include it in the database or event log.
  readonly #programStates = new Map<string, Map<string, string>>()

  programState(projectId: string, agentId: string): Map<string, string> {
    this.#ownedAgent(agentId, projectId)
    let state = this.#programStates.get(agentId)
    if (!state) {
      state = new Map()
      this.#programStates.set(agentId, state)
    }
    return state
  }

  /** Publish a group of synchronous mutations as one revision. */
  commitBatch(projectId: string, command: () => readonly string[]): readonly string[] {
    const changes: EntityRef[] = []
    return this.#write(projectId, changes, () => {
      this.#batchChanges = changes
      try { return command() } finally { this.#batchChanges = undefined }
    })
  }

  constructor(database: Sqlite, events: EventBus, eventLog?: EventLog, readonly observability?: Observability, storage: StorageMaintenanceOptions = {}) {
    this.#database = database
    this.#events = events
    this.#eventLog = eventLog
    this.#mirror = eventLog && new EventLogCapture(database)
    this.#clock = storage.now ?? Date.now
    this.#startedAt = this.#clock()
    this.#idleMs = storage.idleMs ?? 30 * 60 * 1000
    this.#batchRows = storage.batchRows ?? 32
    this.#compress = storage.compress ?? compressBytesAsync
    const interval = storage.intervalMs ?? 60 * 1000
    if (!Number.isSafeInteger(this.#idleMs) || this.#idleMs < 0 || !Number.isSafeInteger(interval) || interval < 0 ||
        !Number.isSafeInteger(this.#batchRows) || this.#batchRows < 1 || this.#batchRows > 1024) throw new RangeError('Invalid storage maintenance options.')
    this.#database.transaction(() => {
      const migrated = new Set(this.#all("SELECT DISTINCT agent_id FROM context_items WHERE kind = 'compaction' AND role != 'assistant'").map((row) => String(row.agent_id)))
      if (migrated.size > 0) {
        const timestamp = now()
        this.#database.prepare(`UPDATE messages SET role = 'assistant' WHERE id IN (SELECT source_id FROM context_items WHERE kind = 'compaction')`).run()
        this.#database.prepare(`UPDATE context_items SET role = 'assistant', revision = revision + 1, updated_at = ? WHERE kind = 'compaction' AND role != 'assistant'`).run(timestamp)
        this.#database.prepare('UPDATE instance SET state_revision = state_revision + 1 WHERE id = 1').run()
      }
      for (const row of this.#all('SELECT id FROM agents')) {
        const agentId = String(row.id)
        if (migrated.has(agentId)) this.#touchContext(agentId)
        else this.#syncWorkingContext(agentId)
      }
    })()
    this.#initializing = false
    if (interval > 0) {
      this.#maintenanceTimer = setInterval(() => { this.#runStorageMaintenance() }, interval)
      this.#maintenanceTimer.unref()
    }
  }

  async close(): Promise<void> {
    this.#closed = true
    this.#programStates.clear()
    clearInterval(this.#maintenanceTimer)
    clearImmediate(this.#maintenanceImmediate)
    try {
      await this.#maintenanceJob
    } finally {
      try { await this.#eventLog?.close() } finally { this.#database.close() }
    }
  }

  storageMaintenanceStatus(): Document {
    return { running: this.#maintenanceJob !== undefined, warming_scopes: this.#warming.size, tracked_scopes: this.#activity.size, last_error: this.#maintenanceError, idle_ms: this.#idleMs }
  }

  /** One bounded batch; physical changes do not publish business revisions or events. */
  maintainStorage(): Promise<{ cooled: number; warmed: number }> {
    if (this.#closed) return Promise.resolve({ cooled: 0, warmed: 0 })
    this.#maintenanceJob ??= this.#maintainStorage().then(result => {
      this.#maintenanceError = null
      return result
    }, (error: unknown) => {
      this.#maintenanceError = error instanceof Error ? error.message : String(error)
      this.observability?.increment('storage_maintenance_failures')
      throw error
    }).finally(() => {
      this.#maintenanceJob = undefined
      if (this.#warming.size > 0 && this.#maintenanceError === null) this.#scheduleStorageMaintenance()
    })
    return this.#maintenanceJob
  }

  async #maintainStorage(): Promise<{ cooled: number; warmed: number }> {
    const result = { cooled: 0, warmed: 0 }
    let scanned = 0
    let bytes = 0
    while (!this.#closed && scanned < this.#batchRows * 4 && result.cooled + result.warmed < this.#batchRows && bytes < 8 * 1024 * 1024) {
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
        this.#database.prepare('DELETE FROM storage_cold_scopes WHERE scope = ?').run(warm[0])
        continue
      }
      const encoding = warm === undefined ? 'text' : 'blob'
      const source = `${field.table} p ${field.joins}`
      const previousRowid = cursor.rowid
      const row = this.#database.prepare(`SELECT p.rowid AS storage_rowid, ${field.scope} AS storage_scope FROM ${source}
        WHERE p.rowid > ? AND typeof(p.${field.column}) = ? ${warm === undefined ? '' : `AND (${field.scope}) = ?`} ORDER BY p.rowid LIMIT 1`)
        .get(cursor.rowid, encoding, ...(warm === undefined ? [] : [warm[0]])) as Row | undefined
      scanned++
      if (row === undefined) { cursor.field++; cursor.rowid = 0; continue }
      cursor.rowid = Number(row.storage_rowid)
      const scope = String(row.storage_scope)
      const activity = this.#activity.get(scope) ?? { time: this.#startedAt, generation: 0 }
      if (warm === undefined && this.#clock() - activity.time < this.#idleMs) continue
      const current = this.#database.prepare(`SELECT ${field.column} AS payload FROM ${field.table} WHERE rowid = ?`).get(cursor.rowid) as Row | undefined
      const expected = current?.payload
      if (warm === undefined ? typeof expected !== 'string' : !(expected instanceof Uint8Array)) continue
      let replacement: string | Buffer
      if (typeof expected === 'string') {
        const input = Buffer.from(encodeText(expected), 'utf8')
        bytes += input.length
        replacement = await this.#compress(input)
      } else {
        bytes += (expected as Uint8Array).byteLength
        replacement = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
          .decode(await decompressBytesAsync(expected as Uint8Array, MAX_DATABASE_PAYLOAD_BYTES))
        bytes += Buffer.byteLength(replacement)
      }
      const latest = this.#activity.get(scope) ?? { time: this.#startedAt, generation: 0 }
      // close() may run while native compression/decompression is awaiting its callback.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      if (this.#closed) break
      if (latest.generation !== activity.generation) {
        if (warm !== undefined) cursor.rowid = previousRowid
        continue
      }
      if (warm === undefined && this.#clock() - latest.time < this.#idleMs) continue
      const update = this.#database.transaction(() => {
        const changed = this.#database.prepare(`UPDATE ${field.table} SET ${field.column} = ? WHERE rowid = ? AND ${field.column} IS ?
        AND rowid IN (SELECT p.rowid FROM ${source} WHERE (${field.scope}) = ?)`)
        .run(replacement, cursor.rowid, expected, scope).changes
        if (changed !== 0 && warm === undefined) this.#database.prepare('INSERT OR IGNORE INTO storage_cold_scopes(scope) VALUES (?)').run(scope)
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
    if (!this.#closed && this.#checkpointPending) {
      if (freePages > 0) this.#database.pragma('incremental_vacuum(64)')
      // Readers may pin WAL pages. PASSIVE never waits for them; future batches retry reclamation.
      const checkpoint = this.#database.pragma('wal_checkpoint(PASSIVE)') as readonly { readonly log: number; readonly checkpointed: number }[]
      this.#checkpointPending = checkpoint.some(entry => entry.checkpointed < entry.log)
    }
    return result
  }

  #runStorageMaintenance(): void {
    void this.maintainStorage().then(result => {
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

  #touchStorage(scope: string): void {
    if (this.#initializing || this.#closed) return
    const previous = this.#activity.get(scope)
    this.#activity.set(scope, { time: this.#clock(), generation: (previous?.generation ?? 0) + 1 })
    if (this.#database.prepare('SELECT 1 FROM storage_cold_scopes WHERE scope = ?').get(scope) !== undefined) {
      if (!this.#warming.has(scope)) this.#warming.set(scope, { field: 0, rowid: 0 })
      this.#scheduleStorageMaintenance()
    }
  }

  #storageScope(table: string, row: Row): string | undefined {
    if (table === 'projects') return `project:${String(row.id)}`
    if (table === 'tasks') return `task:${String(row.id)}`
    if (typeof row.task_id === 'string') return `task:${row.task_id}`
    if (typeof row.agent_id === 'string') {
      const agent = this.#database.prepare('SELECT task_id FROM agents WHERE id = ?').get(row.agent_id) as Row | undefined
      if (typeof agent?.task_id === 'string') return `task:${agent.task_id}`
    }
    for (const [column, parent] of [['call_id', 'calls'], ['run_id', 'runs'], ['step_id', 'steps'], ['attempt_id', 'model_attempts']] as const) {
      if (typeof row[column] !== 'string') continue
      const value = this.#database.prepare(`SELECT * FROM ${parent} WHERE id = ?`).get(row[column]) as Row | undefined
      if (value !== undefined) return this.#storageScope(parent, value)
    }
    return typeof row.project_id === 'string' ? `project:${row.project_id}` : undefined
  }

  instance(): Document {
    return doc(this.#one('SELECT * FROM instance WHERE id = 1'))
  }

  stateRevision(): number {
    return Number(this.#one('SELECT state_revision FROM instance WHERE id = 1').state_revision)
  }

  ingressReplay(input: IngressCommand): Document | null {
    return this.#ingressReplay(input)
  }

  recover(): readonly EntityRef[] {
    const interrupted: EntityRef[] = []
    const transaction = this.#database.transaction(() => {
      const timestamp = now()
      const compactionRunIds = new Set(this.#all(`
        SELECT DISTINCT r.id FROM model_attempts ma
        JOIN steps s ON s.id = ma.step_id
        JOIN runs r ON r.id = s.run_id
        WHERE ma.kind = 'compaction' AND ma.state IN ('PREPARED', 'RUNNING')
      `).map((row) => String(row.id)))
      const interruptedAgentIds = new Set(this.#all(`SELECT DISTINCT agent_id FROM runs WHERE state != 'TERMINAL'`).map((row) => String(row.agent_id)))
      const attempts = this.#all("SELECT id FROM model_attempts WHERE state IN ('PREPARED', 'RUNNING')")
      for (const row of attempts) interrupted.push({ type: 'model_attempt', id: String(row.id) })
      this.#database.prepare(`UPDATE model_attempts SET state = 'TERMINAL', outcome = 'interrupted', error_code = 'PROCESS_INTERRUPTED', updated_at = ? WHERE state IN ('PREPARED', 'RUNNING')`).run(timestamp)

      for (const row of this.#all("SELECT agent_id FROM agent_idle_compactions WHERE state = 'running'")) {
        interrupted.push({ type: 'agent', id: String(row.agent_id) })
      }
      this.#database.prepare(`UPDATE agent_idle_compactions AS i SET state = 'interrupted', revision = revision + 1,
        last_finished_at = ?, last_error_code = 'PROCESS_INTERRUPTED', updated_at = ?,
        last_attempt_id = (SELECT m.id FROM model_attempts m WHERE m.agent_id = i.agent_id AND m.kind = 'compaction'
          AND m.context_revision = i.last_context_revision AND m.created_at >= i.last_started_at ORDER BY m.sequence DESC LIMIT 1)
        WHERE state = 'running'`).run(timestamp, timestamp)

      interrupted.push(...this.#materializeInterruptedCalls(timestamp))
      for (const row of this.#all("SELECT * FROM calls WHERE state != 'TERMINAL'")) {
        interrupted.push(...this.#interruptCall(row, row.state === 'RUNNING' ? 'PROCESS_INTERRUPTED' : 'RECOVERY_CANCELLED', 'Execution stopped when the process exited; the Call will not be resumed.', timestamp))
      }

      interrupted.push(...this.#recoverResultContext(timestamp))

      const ledgerSteps = this.#all(`SELECT DISTINCT s.id, r.agent_id FROM steps s JOIN runs r ON r.id = s.run_id JOIN calls c ON c.step_id = s.id WHERE s.state IN ('RUNNING', 'WAITING')`)
      for (const row of ledgerSteps) {
        const stepId = String(row.id)
        const agentId = String(row.agent_id)
        const entries = this.#all(`SELECT c.id, c.capability_id, c.call_ordinal, c.outcome, c.outcome_unknown, r.content_json, r.error_code FROM calls c LEFT JOIN results r ON r.call_id = c.id WHERE c.step_id = ? ORDER BY c.call_ordinal, c.id`, stepId)
          .map((entry) => ({
            call_id: String(entry.id),
            capability_id: String(entry.capability_id),
            call_ordinal: Number(entry.call_ordinal),
            outcome: typeof entry.outcome === 'string' ? entry.outcome : null,
            outcome_unknown: Number(entry.outcome_unknown) === 1,
            content: decodeJson(entry.content_json),
            error_code: typeof entry.error_code === 'string' ? entry.error_code : null
          }))
        const content = json({ version: 'failed-attempt-side-effect-ledger-v1', step_id: stepId, calls: entries })
        const ledgerId = id('ledger')
        const ids = { messageId: id('message'), contextId: id('context'), turnGroupId: id('turn') }
        this.#database.prepare('INSERT INTO side_effect_ledgers(id, step_id, content, created_at) VALUES (?, ?, ?, ?)').run(ledgerId, stepId, encodeText(content), timestamp)
        this.#insertContextMessage(agentId, 'system', content, ids, timestamp, 'ledger')
        interrupted.push({ type: 'side_effect_ledger', id: ledgerId }, { type: 'context_item', id: ids.contextId })
      }

      const steps = this.#all("SELECT id FROM steps WHERE state IN ('RUNNING', 'WAITING')")
      for (const row of steps) {
        const stepId = String(row.id)
        const runId = String(this.#require('steps', stepId).run_id)
        const compactionFailed = compactionRunIds.has(runId)
        interrupted.push({ type: 'step', id: stepId })
        this.#database.prepare(`UPDATE steps SET state = 'TERMINAL', outcome = ?, error_code = ?, updated_at = ? WHERE id = ?`)
          .run(compactionFailed ? 'failed' : 'interrupted', compactionFailed ? 'COMPACTION_FAILED' : 'PROCESS_INTERRUPTED', timestamp, stepId)
      }
      this.#database.prepare(`UPDATE context_turn_groups SET state = 'ABORTED', revision = revision + 1, completed_at = ? WHERE state = 'OPEN'`).run(timestamp)

      const runs = this.#all("SELECT id FROM runs WHERE state != 'TERMINAL'")
      for (const row of runs) {
        const runId = String(row.id)
        const compactionFailed = compactionRunIds.has(runId)
        interrupted.push({ type: 'run', id: runId })
        this.#database.prepare(`UPDATE runs SET state = 'TERMINAL', outcome = ?, error_code = ?, revision = revision + 1, updated_at = ? WHERE id = ?`)
          .run(compactionFailed ? 'failed' : 'interrupted', compactionFailed ? 'COMPACTION_FAILED' : 'PROCESS_INTERRUPTED', timestamp, runId)
      }
      for (const agentId of interruptedAgentIds) {
        this.#database.prepare(`UPDATE agents SET state = 'IDLE', revision = revision + 1, updated_at = ? WHERE id = ?`).run(timestamp, agentId)
        interrupted.push({ type: 'agent', id: agentId })
      }

      if (interrupted.length > 0) this.#database.prepare('UPDATE instance SET state_revision = state_revision + 1 WHERE id = 1').run()
    })
    transaction()
    this.#observe(interrupted)
    return interrupted
  }

  /**
   * 02A `ProjectPageQuery.archive`: `active` hides archived Projects, `archived` shows only those,
   * `all` shows both. The Route previously read a differently spelled parameter, so the documented
   * one silently had no effect and archived Projects were unreachable through the API.
   */
  listProjects(options: PageOptions, archive: 'active' | 'archived' | 'all' = 'active'): Page<Document> {
    const clause = archive === 'all' ? '1 = 1' : archive === 'archived' ? 'archived_at IS NOT NULL' : 'archived_at IS NULL'
    return this.#page(`SELECT * FROM projects WHERE ${clause}`, [], options)
  }

  defaultProject(): Document | null {
    const row = this.#database.prepare(`SELECT * FROM projects WHERE archived_at IS NULL ORDER BY created_at, id LIMIT 1`).get() as Row | undefined
    return row === undefined ? null : doc(row)
  }

  getProject(projectId: string): Document {
    return doc(this.#require('projects', projectId))
  }

  getProviderModelCatalog(providerId: string): Document | null {
    const row = this.#database.prepare('SELECT * FROM provider_model_catalogs WHERE provider_id = ?').get(providerId) as Row | undefined
    return row === undefined ? null : doc(row)
  }

  saveProviderModelCatalog(projectId: string, providerId: string, adapter: string, configDigest: string,
    modelIds: readonly string[], expectedRevision: number | null): Document {
    return this.#write(projectId, [], () => {
      const current = this.getProviderModelCatalog(providerId)
      if ((current === null ? null : current.revision) !== expectedRevision) {
        fail('MODEL_CATALOG_REFRESH_CONFLICT', 409, 'The Provider model catalog changed during refresh.')
      }
      const revision = expectedRevision === null ? 0 : expectedRevision + 1
      this.#database.prepare(`INSERT INTO provider_model_catalogs(provider_id, config_digest, adapter, content_digest, model_ids_json, revision, fetched_at)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(provider_id) DO UPDATE SET config_digest = excluded.config_digest,
          adapter = excluded.adapter, content_digest = excluded.content_digest, model_ids_json = excluded.model_ids_json,
          revision = excluded.revision, fetched_at = excluded.fetched_at`)
        .run(providerId, configDigest, adapter, digest({ provider_id: providerId, model_ids: modelIds }), JSON.stringify(modelIds), revision, now())
      return this.getProviderModelCatalog(providerId) as Document
    })
  }

  getCommunityModelCatalog(providerId: string): Document | null {
    const row = this.#database.prepare('SELECT * FROM community_model_catalogs WHERE provider_id = ?').get(providerId) as Row | undefined
    return row === undefined ? null : doc(row)
  }

  saveCommunityModelCatalog(projectId: string, providerId: string, sourceProviderId: string, configDigest: string,
    models: readonly { readonly model_id: string; readonly context_window_tokens: number; readonly source_updated_at: string | null }[],
    expectedRevision: number | null): Document {
    return this.#write(projectId, [], () => {
      const current = this.getCommunityModelCatalog(providerId)
      if ((current === null ? null : current.revision) !== expectedRevision) {
        fail('MODEL_CATALOG_REFRESH_CONFLICT', 409, 'The community model catalog changed during refresh.')
      }
      const revision = expectedRevision === null ? 0 : expectedRevision + 1
      this.#database.prepare(`INSERT INTO community_model_catalogs(provider_id, source_provider_id, config_digest, content_digest, models_json, revision, fetched_at)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(provider_id) DO UPDATE SET source_provider_id = excluded.source_provider_id,
          config_digest = excluded.config_digest, content_digest = excluded.content_digest, models_json = excluded.models_json,
          revision = excluded.revision, fetched_at = excluded.fetched_at`)
        .run(providerId, sourceProviderId, configDigest, digest({ provider_id: sourceProviderId, models }), JSON.stringify(models), revision, now())
      return this.getCommunityModelCatalog(providerId) as Document
    })
  }

  createProject(name: string, paths: readonly string[], executorId: string = 'remote'): Document {
    const projectId = id('project')
    const workspaceId = id('workspace')
    const timestamp = now()
    return this.#write(projectId, refs(['project', projectId], ['workspace', workspaceId]), () => {
      this.#database.prepare(`INSERT INTO projects(id, name, archived_at, revision, created_at, updated_at) VALUES (?, ?, NULL, 0, ?, ?)`)
        .run(projectId, name, timestamp, timestamp)
      this.#database.prepare(`INSERT INTO workspaces(id, project_id, name, is_default, revision, created_at, updated_at) VALUES (?, ?, 'Default', 1, 0, ?, ?)`)
        .run(workspaceId, projectId, timestamp, timestamp)
      this.#replaceWorkspacePaths(workspaceId, paths)
      this.#database.prepare('UPDATE workspaces SET executor_ref = ? WHERE id = ?').run(executorId, workspaceId)
      return this.getProject(projectId)
    })
  }

  updateProject(projectId: string, expectedRevision: number, name: string, maxSubagentDepth?: number): Document {
    if (maxSubagentDepth !== undefined && (!Number.isSafeInteger(maxSubagentDepth) || maxSubagentDepth < 0)) {
      fail('INVALID_INPUT', 400, 'max_subagent_depth must be a non-negative integer.')
    }
    return this.#write(projectId, refs(['project', projectId]), () => {
      this.#expect(this.#require('projects', projectId), expectedRevision)
      this.#database.prepare('UPDATE projects SET name = ?, max_subagent_depth = COALESCE(?, max_subagent_depth), revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(name, maxSubagentDepth ?? null, now(), projectId)
      return this.getProject(projectId)
    })
  }

  assertSubagentDepth(projectId: string, parentAgentId: string): void {
    let parent = this.getAgent(projectId, parentAgentId)
    const visited = new Set([parentAgentId])
    let parentDepth = 0
    while (typeof parent.parent_agent_id === 'string') {
      if (visited.has(parent.parent_agent_id)) fail('DATABASE_CORRUPT', 503, 'The Agent parent chain contains a cycle.')
      visited.add(parent.parent_agent_id)
      parent = this.getAgent(projectId, parent.parent_agent_id)
      parentDepth += 1
    }
    const maxDepth = Number(this.#require('projects', projectId).max_subagent_depth)
    const requestedDepth = parentDepth + 1
    if (requestedDepth > maxDepth) fail('SUBAGENT_DEPTH_EXCEEDED', 409,
      `Parent depth ${parentDepth}; requested Subagent depth ${requestedDepth} exceeds this Project's maximum of ${maxDepth}.`,
      { parent_depth: parentDepth, requested_depth: requestedDepth, max_depth: maxDepth })
  }

  disabledSkills(projectId: string): readonly string[] {
    this.getProject(projectId)
    return this.#all('SELECT capability_id FROM project_disabled_skills WHERE project_id = ? ORDER BY capability_id', projectId)
      .map(row => String(row.capability_id))
  }

  isSkillDisabled(projectId: string, capabilityId: string): boolean {
    return capabilityId.startsWith('skill:') && this.#database.prepare('SELECT 1 FROM project_disabled_skills WHERE project_id = ? AND capability_id = ?')
      .get(projectId, capabilityId) !== undefined
  }

  assertSkillEnabled(projectId: string, capabilityId: string): void {
    if (this.isSkillDisabled(projectId, capabilityId)) fail('SKILL_DISABLED', 403, `Skill ${capabilityId} is disabled for this Project.`)
  }

  replaceDisabledSkills(projectId: string, expectedRevision: number, capabilityIds: readonly string[]): Document {
    if (new Set(capabilityIds).size !== capabilityIds.length || capabilityIds.some(id => !/^skill:[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(id))) {
      fail('INVALID_INPUT', 400, 'disabled_skill_ids must contain distinct Skill capability IDs.')
    }
    this.getProject(projectId)
    const agents = this.#all('SELECT a.id FROM agents a JOIN tasks t ON t.id = a.task_id WHERE t.project_id = ?', projectId)
      .map(row => String(row.id))
    return this.#write(projectId, refs(['project', projectId], ...agents.map(agentId => ['agent', agentId] as const)), () => {
      this.#expect(this.#require('projects', projectId), expectedRevision)
      this.#database.prepare('DELETE FROM project_disabled_skills WHERE project_id = ?').run(projectId)
      const insert = this.#database.prepare('INSERT INTO project_disabled_skills(project_id, capability_id) VALUES (?, ?)')
      const unassign = this.#database.prepare('DELETE FROM capability_assignments WHERE agent_id = ? AND capability_id = ?')
      for (const capabilityId of capabilityIds) insert.run(projectId, capabilityId)
      for (const agentId of agents) {
        this.#deactivateSkillInstructions(agentId, capabilityIds)
        for (const capabilityId of capabilityIds) unassign.run(agentId, capabilityId)
      }
      this.#database.prepare('UPDATE projects SET revision = revision + 1, updated_at = ? WHERE id = ?').run(now(), projectId)
      return { project_revision: Number(this.#require('projects', projectId).revision), disabled_skill_ids: this.disabledSkills(projectId) }
    })
  }

  archiveProject(projectId: string, expectedRevision: number, archived: boolean): Document {
    return this.#write(projectId, refs(['project', projectId]), () => {
      this.#expect(this.#require('projects', projectId), expectedRevision)
      if (archived && this.#count(`SELECT COUNT(*) AS count FROM calls WHERE project_id = ? AND state IN ('WAITING', 'QUEUED', 'RUNNING')`, projectId) > 0) {
        fail('PROJECT_BUSY', 409, 'The Project has active Calls.')
      }
      this.#database.prepare('UPDATE projects SET archived_at = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(archived ? now() : null, now(), projectId)
      return this.getProject(projectId)
    })
  }

  listWorkspaces(projectId: string): readonly Document[] {
    this.#require('projects', projectId)
    return this.#all('SELECT * FROM workspaces WHERE project_id = ? ORDER BY is_default DESC, name, id', projectId).map((row) => this.#workspace(row))
  }

  /**
   * The ordered folder set a Call may reach: every Workspace on the bound Executor in the Project, with the Call's own
   * Workspace first.
   *
   * The bound Workspace leads because the first path is the primary one that relative paths resolve
   * against, so relative paths keep the Call's execution root while the rest of the Project becomes
   * readable. Paths are deduplicated: the same folder may appear in more than one Workspace, and a
   * repeated root would make the Executor walk it twice.
   */
  projectWorkspacePaths(projectId: string, workspaceId: string): readonly string[] {
    const bound = this.getWorkspace(projectId, workspaceId)
    const ordered = [bound, ...this.listWorkspaces(projectId).filter((workspace) => workspace.id !== bound.id && workspace.executor_id === bound.executor_id)]
    const seen = new Set<string>()
    const paths: string[] = []
    for (const workspace of ordered) {
      const value = workspace.paths
      if (!Array.isArray(value)) continue
      for (const entry of value) {
        if (typeof entry !== 'string' || seen.has(entry)) continue
        seen.add(entry)
        paths.push(entry)
      }
    }
    return paths
  }

  defaultWorkspace(projectId: string): Document {
    this.getProject(projectId)
    const row = this.#one('SELECT * FROM workspaces WHERE project_id = ? AND is_default = 1', projectId)
    return this.#workspace(row)
  }

  getWorkspace(projectId: string, workspaceId: string): Document {
    const row = this.#require('workspaces', workspaceId)
    owned(row, 'project_id', projectId)
    return this.#workspace(row)
  }

  createWorkspace(projectId: string, name: string, paths: readonly string[], makeDefault: boolean, executorId: string = 'remote'): Document {
    const workspaceId = id('workspace')
    const timestamp = now()
    return this.#write(projectId, refs(['workspace', workspaceId]), () => {
      this.#activeProject(projectId)
      if (makeDefault) this.#database.prepare('UPDATE workspaces SET is_default = 0 WHERE project_id = ?').run(projectId)
      // `UNIQUE(project_id, name)` is a rejected input, not a storage failure. Left to escape it
      // surfaced as INTERNAL_ERROR 500 marked retryable, which told the caller to repeat a request
      // that can never succeed and blamed the Server for the client's name.
      uniqueName(name, () => {
        this.#database.prepare(`INSERT INTO workspaces(id, project_id, name, is_default, revision, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)`)
          .run(workspaceId, projectId, name, makeDefault ? 1 : 0, timestamp, timestamp)
      })
      this.#replaceWorkspacePaths(workspaceId, paths)
      this.#database.prepare('UPDATE workspaces SET executor_ref = ? WHERE id = ?').run(executorId, workspaceId)
      return this.getWorkspace(projectId, workspaceId)
    })
  }

  updateWorkspace(projectId: string, workspaceId: string, expectedRevision: number, name: string, paths: readonly string[], makeDefault: boolean): Document {
    return this.#write(projectId, refs(['workspace', workspaceId]), () => {
      const current = this.#require('workspaces', workspaceId)
      owned(current, 'project_id', projectId)
      this.#expect(current, expectedRevision)
      if (!makeDefault && Number(current.is_default) === 1) fail('DEFAULT_WORKSPACE_REQUIRED', 409, 'Select another default Workspace first.')
      if (makeDefault) this.#database.prepare('UPDATE workspaces SET is_default = 0 WHERE project_id = ?').run(projectId)
      uniqueName(name, () => {
        this.#database.prepare(`UPDATE workspaces SET name = ?, is_default = ?, revision = revision + 1, updated_at = ? WHERE id = ?`)
          .run(name, makeDefault ? 1 : 0, now(), workspaceId)
      })
      this.#replaceWorkspacePaths(workspaceId, paths)
      return this.getWorkspace(projectId, workspaceId)
    })
  }

  deleteWorkspace(projectId: string, workspaceId: string, expectedRevision: number): void {
    this.#write(projectId, refs(['workspace', workspaceId]), () => {
      const current = this.#require('workspaces', workspaceId)
      owned(current, 'project_id', projectId)
      this.#expect(current, expectedRevision)
      if (Number(current.is_default) === 1) fail('DEFAULT_WORKSPACE_REQUIRED', 409, 'The default Workspace cannot be deleted.')
      const calls = this.#count('SELECT COUNT(*) AS count FROM calls WHERE workspace_id = ?', workspaceId)
      if (calls > 0) fail('WORKSPACE_NOT_DELETABLE', 409, `The Workspace is referenced by ${calls} Call${calls === 1 ? '' : 's'} in history.`)
      this.#database.prepare('DELETE FROM workspaces WHERE id = ?').run(workspaceId)
    })
  }

  listTasks(projectId: string, options: PageOptions, archived = false): Page<Document> {
    this.#require('projects', projectId)
    const page = this.#page(`SELECT * FROM tasks WHERE project_id = ? AND (? = 1 OR archived_at IS NULL)`, [projectId, archived ? 1 : 0], options)
    const workspaces = this.#taskWorkspaceIds(page.items.map((task) => stringField(task.id)))
    return {
      ...page,
      items: page.items.map((task) => ({
        ...task,
        workspace_ids: workspaces.get(stringField(task.id)) ?? [],
        // Documented as nullable; retention has no per-Task column, so it is always absent today.
        purge_after: task.purge_after ?? null
      }))
    }
  }

  listAllTasks(projectId: string, options: PageOptions, archived = false): Page<Document> {
    return this.listTasks(projectId, options, archived)
  }

  getTask(projectId: string, taskId: string): Document {
    const row = this.#require('tasks', taskId)
    owned(row, 'project_id', projectId)
    return {
      ...doc(row),
      workspace_ids: this.#taskWorkspaceIds([taskId]).get(taskId) ?? [],
      purge_after: doc(row).purge_after ?? null
    }
  }

  /**
   * A Project's Task/Session totals. `Page` carries no total, so without this a client had to walk
   * every page to show a count.
   */
  projectDetail(projectId: string): Document {
    const project = this.getProject(projectId)
    return {
      project,
      task_count: this.#count('SELECT COUNT(*) AS count FROM tasks WHERE project_id = ?', projectId),
      active_task_count: this.#count('SELECT COUNT(*) AS count FROM tasks WHERE project_id = ? AND archived_at IS NULL', projectId),
      session_count: this.#count('SELECT COUNT(*) AS count FROM sessions s JOIN tasks t ON t.id = s.task_id WHERE t.project_id = ?', projectId)
    }
  }

  /**
   * 02A `TaskDetail`. The Route returned a bare `TaskSummary`, so a client reading `task.title`
   * dereferenced `undefined` and the view crashed. Counts are derived, not stored.
   */
  taskDetail(projectId: string, taskId: string): Document {
    const task = this.getTask(projectId, taskId)
    return {
      task,
      root_agent_count: this.#count('SELECT COUNT(*) AS count FROM agents WHERE task_id = ? AND parent_agent_id IS NULL', taskId),
      total_agent_count: this.#count('SELECT COUNT(*) AS count FROM agents WHERE task_id = ?', taskId),
      active_run_count: this.#count(
        `SELECT COUNT(*) AS count FROM runs r JOIN agents a ON a.id = r.agent_id
         WHERE a.task_id = ? AND r.state <> 'TERMINAL'`,
        taskId
      )
    }
  }

  createTask(projectId: string, title: string): Document {
    const taskId = id('task')
    const timestamp = now()
    return this.#write(projectId, refs(['task', taskId]), () => {
      this.#activeProject(projectId)
      this.#database.prepare(`INSERT INTO tasks(id, project_id, title, archived_at, revision, created_at, updated_at) VALUES (?, ?, ?, NULL, 0, ?, ?)`)
        .run(taskId, projectId, title, timestamp, timestamp)
      return this.getTask(projectId, taskId)
    })
  }

  updateTask(projectId: string, taskId: string, expectedRevision: number, title: string): Document {
    return this.#write(projectId, refs(['task', taskId]), () => {
      const current = this.#require('tasks', taskId)
      owned(current, 'project_id', projectId)
      this.#expect(current, expectedRevision)
      this.#database.prepare('UPDATE tasks SET title = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(title, now(), taskId)
      return this.getTask(projectId, taskId)
    })
  }

  archiveTask(projectId: string, taskId: string, expectedRevision: number, archived: boolean): Document {
    return this.#write(projectId, refs(['task', taskId]), () => {
      const current = this.#require('tasks', taskId)
      owned(current, 'project_id', projectId)
      this.#expect(current, expectedRevision)
      if (archived && this.#count(`SELECT COUNT(*) AS count FROM runs r JOIN agents a ON a.id = r.agent_id WHERE a.task_id = ? AND r.state != 'TERMINAL'`, taskId) > 0) {
        fail('TASK_BUSY', 409, 'The Task has active Runs.')
      }
      this.#database.prepare('UPDATE tasks SET archived_at = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(archived ? now() : null, now(), taskId)
      return this.getTask(projectId, taskId)
    })
  }

  deleteTask(projectId: string, taskId: string, expectedRevision: number, executorStateId: CleanupIdentity): Document {
    return this.#write(projectId, refs(['task', taskId]), () => {
      const current = this.#require('tasks', taskId)
      owned(current, 'project_id', projectId)
      this.#expect(current, expectedRevision)
      if (current.archived_at === null) fail('TASK_NOT_ARCHIVED', 409, 'Archive the Task before deleting it.')
      return this.#purgeTaskRows(projectId, [taskId], executorStateId)
    })
  }

  listSessions(projectId: string, taskId: string, options: PageOptions, archived = false): Page<Document> {
    this.getTask(projectId, taskId)
    const page = this.#page(`SELECT * FROM sessions WHERE task_id = ? AND (? = 1 OR archived_at IS NULL)`, [taskId, archived ? 1 : 0], options)
    return { ...page, items: page.items.map((session) => this.#sessionSummary(session, projectId)) }
  }

  listHarnessSessions(authorization?: RunAuthority): Document {
    if (authorization && !authorization.permissions.includes('project.read')) return { sessions: [] }
    const projects = authorization && !authorization.projectIds.includes('*') ? authorization.projectIds : undefined
    const sessions = this.#all(`SELECT s.id AS session_id, s.title, t.project_id, p.name AS project_name, s.task_id, t.title AS task_title,
      (SELECT a.id FROM agents a WHERE a.session_id = s.id AND a.parent_agent_id IS NULL ORDER BY a.created_at, a.id LIMIT 1) AS root_agent_id,
      MAX(s.updated_at, COALESCE((SELECT MAX(MAX(a.updated_at,
        COALESCE((SELECT MAX(created_at) FROM messages WHERE agent_id = a.id), ''),
        COALESCE((SELECT MAX(updated_at) FROM calls WHERE agent_id = a.id), ''),
        COALESCE((SELECT MAX(updated_at) FROM model_attempts WHERE agent_id = a.id), ''),
        COALESCE((SELECT MAX(MAX(r.updated_at, COALESCE((SELECT MAX(updated_at) FROM steps WHERE run_id = r.id), '')))
          FROM runs r WHERE r.agent_id = a.id), '')))
        FROM agents a WHERE a.session_id = s.id), '')) AS last_activity_at,
      (s.archived_at IS NOT NULL OR t.archived_at IS NOT NULL OR p.archived_at IS NOT NULL) AS archived
      FROM sessions s JOIN tasks t ON t.id = s.task_id JOIN projects p ON p.id = t.project_id
      ${projects ? 'WHERE t.project_id IN (SELECT value FROM json_each(?))' : ''}
      ORDER BY last_activity_at DESC, s.id DESC`, ...(projects ? [JSON.stringify(projects)] : []))
    return { sessions: sessions.map(row => ({ ...doc(row), archived: row.archived === 1 })) }
  }

  listSessionAgents(projectId: string, sourceAgentId: string, sessionId?: string, authorization?: RunAuthority): Document {
    const source = this.getAgent(projectId, sourceAgentId)
    const session = this.#require('sessions', sessionId ?? stringField(source.session_id))
    const task = this.#require('tasks', String(session.task_id))
    if (authorization !== undefined && !authorityAllows(authorization, 'project.read', String(task.project_id))) fail('PERMISSION_DENIED', 403, 'The Session is outside the caller authorization.')
    const rows = this.#all('SELECT id, name, parent_agent_id, state, model, model_reasoning_effort, updated_at FROM agents WHERE session_id = ? ORDER BY created_at, id', session.id)
    const children = new Map<string | null, Row[]>()
    for (const row of rows) {
      const parent = typeof row.parent_agent_id === 'string' ? row.parent_agent_id : null
      const group = children.get(parent) ?? []
      group.push(row)
      children.set(parent, group)
    }
    const roots = children.get(null) ?? []
    const pending = roots.map(row => ({ row, depth: 0 })).reverse()
    const agents: Document[] = []
    while (pending.length > 0) {
      const entry = pending.pop()
      if (entry === undefined) break
      const { row, depth } = entry
      const agentId = String(row.id)
      const run = this.#all('SELECT * FROM runs WHERE agent_id = ? ORDER BY rowid DESC LIMIT 1', agentId)[0]
      const phase = run ? this.#runPhase(doc(run)) : 'IDLE'
      const tools = this.#all(`SELECT id, capability_id, state, wait_reason, updated_at FROM calls
        WHERE agent_id = ? AND state != 'TERMINAL' ORDER BY rowid`, agentId)
      const latest = this.#all("SELECT id, outcome, updated_at FROM runs WHERE agent_id = ? AND state = 'TERMINAL' ORDER BY rowid DESC LIMIT 1", agentId)[0]
      const answer = latest && this.#agentAnswer(agentId, String(latest.id))
      const waitReason = phase === 'MODEL_STREAMING' ? 'model'
        : tools.some(tool => tool.wait_reason === 'policy_review') ? 'approval'
        : tools.some(tool => tool.wait_reason === 'user_input') ? 'user_input'
        : tools.some(tool => tool.capability_id === 'wait_agents') ? 'agent'
        : tools.length ? 'tool' : null
      agents.push({
        agent_id: agentId, name: String(row.name), parent_agent_id: typeof row.parent_agent_id === 'string' ? row.parent_agent_id : null,
        state: String(row.state), depth, role: row.parent_agent_id === null ? 'agent' : 'subagent',
        model: String(row.model), model_reasoning_effort: String(row.model_reasoning_effort), task: String(task.title),
        run_id: run ? String(run.id) : null, phase, wait_reason: waitReason,
        current_tools: tools.map(tool => ({ call_id: String(tool.id), capability_id: String(tool.capability_id), state: String(tool.state) })),
        last_activity_at: [String(row.updated_at), run ? String(run.updated_at) : '', ...tools.map(tool => String(tool.updated_at))].sort().at(-1) ?? '',
        last_result: latest ? { run_id: String(latest.id), outcome: String(latest.outcome), text: typeof answer?.content === 'string' ? answer.content.slice(0, 512) : '' } : null
      })
      pending.push(...(children.get(String(row.id)) ?? []).map(child => ({ row: child, depth: depth + 1 })).reverse())
    }
    return { session_id: String(session.id), project_id: String(task.project_id), task_id: String(task.id),
      root_agent_ids: roots.map(row => String(row.id)), agents }
  }

  getSession(projectId: string, sessionId: string): Document {
    const row = this.#require('sessions', sessionId)
    this.#ownedTask(String(row.task_id), projectId)
    return this.#sessionSummary(doc(row), projectId)
  }

  /**
   * 02A `SessionSummary`. The stored row holds only title, timestamps and revision; `project_id`,
   * `root_agent_id`, `active_run_count` and `status` are derived. They were absent from the wire
   * entirely, so the rail showed every Session as "Ready" and its live indicator never lit.
   */
  #sessionSummary(session: Document, projectId: string): Document {
    const sessionId = stringField(session.id)
    const rootAgent = this.#all(
      'SELECT id FROM agents WHERE session_id = ? AND parent_agent_id IS NULL ORDER BY created_at, id LIMIT 1',
      sessionId
    )[0]
    const phases = this.#all("SELECT r.* FROM runs r JOIN agents a ON a.id = r.agent_id WHERE a.session_id = ? AND r.state != 'TERMINAL'", sessionId)
      .map(run => this.#runPhase(doc(run)))
    const waiting = phases.filter(phase => phase === 'WAITING_USER').length
    const running = phases.filter(phase => phase !== 'WAITING_USER' && phase !== 'QUEUED').length
    const pending = this.#count(
      `SELECT COUNT(*) AS count FROM runs r JOIN agents a ON a.id = r.agent_id
       WHERE a.session_id = ? AND r.state <> 'TERMINAL'`,
      sessionId
    )
    // The outcome of the most recent Run, not a count of every Run that ever failed. Counting made the
    // status permanent: one failed Run pinned a Session to `failed` for the rest of its life, however
    // many successful Runs followed, because a count of past failures never goes down. A status badge
    // answers "what happened last", so that is what this reads.
    //
    // A cancelled last Run reports `ready`: the user stopped it deliberately, which is neither a
    // failure nor a completion, and the Session is ready for the next message. `interrupted` does
    // report `failed` -- nothing chose that, the Run was cut off.
    const latest = this.#all(
      `SELECT r.outcome FROM runs r JOIN agents a ON a.id = r.agent_id
       WHERE a.session_id = ? AND r.state = 'TERMINAL'
       ORDER BY r.created_at DESC, r.id DESC LIMIT 1`,
      sessionId
    )[0]
    const outcome = latest === undefined ? null : String(latest.outcome)
    return {
      ...session,
      project_id: projectId,
      root_agent_id: rootAgent === undefined ? null : String(rootAgent.id),
      active_run_count: pending,
      status: session.archived_at !== null
        ? 'archived'
        : running > 0
          ? 'running'
          : waiting > 0
            ? 'waiting'
            : outcome === 'failed' || outcome === 'interrupted'
              ? 'failed'
              : outcome === 'success'
                ? 'completed'
                : 'ready'
    }
  }

  /**
   * 02A `SessionDetail`. The Route returned a bare `SessionSummary`, so `root_agent` was absent and
   * a client reading the active Agent's Workspace dereferenced `undefined`.
   */
  sessionDetail(projectId: string, sessionId: string): Document {
    const session = this.getSession(projectId, sessionId)
    const rootAgentId = session.root_agent_id
    const rootAgent = typeof rootAgentId === 'string' ? this.getAgent(projectId, rootAgentId) : null
    return {
      session,
      root_agent: rootAgent,
      runtime: rootAgent === null ? null : this.#agentRuntime(rootAgent),
      active_run: rootAgent === null ? null : this.#activeRun(stringField(rootAgent.id)),
      state_revision: String(this.stateRevision())
    }
  }

  /** 02A `AgentDetail`. */
  agentDetail(projectId: string, agentId: string): Document {
    const agent = this.getAgent(projectId, agentId)
    return {
      agent,
      session: this.#agentRuntime(agent),
      active_run: this.#activeRun(agentId)
    }
  }

  idleCompactionStatus(projectId: string, agentId: string): Document {
    this.getAgent(projectId, agentId)
    const row = this.#database.prepare('SELECT * FROM agent_idle_compactions WHERE agent_id = ?').get(agentId) as Row | undefined
    const attemptId = typeof row?.last_attempt_id === 'string' ? row.last_attempt_id : null
    const attempt = attemptId === null ? null : this.getAttempt(projectId, attemptId)
    return { agent_id: agentId, enabled: row?.enabled === 1, state: typeof row?.state === 'string' ? row.state : 'disabled',
      revision: typeof row?.revision === 'number' ? row.revision : 0,
      last_context_revision: typeof row?.last_context_revision === 'number' ? row.last_context_revision : null,
      last_started_at: typeof row?.last_started_at === 'string' ? row.last_started_at : null,
      last_finished_at: typeof row?.last_finished_at === 'string' ? row.last_finished_at : null,
      last_error_code: typeof row?.last_error_code === 'string' ? row.last_error_code : null,
      last_attempt_id: attemptId, last_attempt_usage: attempt?.usage ?? null }
  }

  setIdleCompaction(projectId: string, agentId: string, enabled: boolean, expectedRevision: number, authorization: RunAuthority | undefined): Document {
    this.getAgent(projectId, agentId)
    if (enabled && (authorization === undefined || !authorityAllows(authorization, 'run.start', projectId))) {
      fail('AUTHORITY_REQUIRED', 403, 'Idle Compaction requires an explicit originating authorization.')
    }
    return this.#write(projectId, refs(['agent', agentId]), () => {
      const current = this.#database.prepare('SELECT * FROM agent_idle_compactions WHERE agent_id = ?').get(agentId) as Row | undefined
      if (Number(current?.revision ?? 0) !== expectedRevision) fail('REVISION_CONFLICT', 409, 'Idle Compaction settings changed.')
      if (enabled && current?.state === 'running') fail('COMPACTION_IN_PROGRESS', 409, 'Wait for the current Compaction to finish.')
      const timestamp = now()
      this.#database.prepare(`INSERT INTO agent_idle_compactions(agent_id, enabled, authorization_json, state, revision, updated_at)
        VALUES (?, ?, ?, ?, 1, ?)
        ON CONFLICT(agent_id) DO UPDATE SET enabled = excluded.enabled, authorization_json = excluded.authorization_json,
          state = excluded.state, revision = agent_idle_compactions.revision + 1, updated_at = excluded.updated_at`)
        .run(agentId, enabled ? 1 : 0, enabled ? encodeJson(authorityJson(authorization)) : null, enabled ? 'waiting' : 'disabled', timestamp)
      return this.idleCompactionStatus(projectId, agentId)
    })
  }

  idleCompactionCandidates(before: string, afterAgentId: string, limit: number): readonly IdleCompactionCandidate[] {
    const rows = this.#all(`SELECT a.id AS agent_id, t.project_id, i.authorization_json, i.revision AS settings_revision FROM agent_idle_compactions i
      JOIN agents a ON a.id = i.agent_id JOIN tasks t ON t.id = a.task_id JOIN projects p ON p.id = t.project_id
      JOIN sessions s ON s.id = a.session_id
      WHERE i.enabled = 1 AND i.state != 'running' AND a.state = 'IDLE' AND a.updated_at <= ? AND a.id > ?
        AND p.archived_at IS NULL AND t.archived_at IS NULL AND s.archived_at IS NULL
        AND (i.last_context_revision IS NULL OR i.last_context_revision != a.context_revision)
        AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.agent_id = a.id AND r.state != 'TERMINAL')
        AND NOT EXISTS (SELECT 1 FROM calls c WHERE c.agent_id = a.id AND c.state != 'TERMINAL')
        AND NOT EXISTS (SELECT 1 FROM pending_messages m WHERE m.agent_id = a.id)
      ORDER BY a.id LIMIT ?`, before, afterAgentId, limit)
    return rows.map(row => {
      const authorization = storedAuthority(decodeJson(row.authorization_json))
      if (authorization === undefined) fail('DATABASE_CORRUPT', 503, 'An enabled idle Compaction has no authorization.')
      return { projectId: String(row.project_id), agentId: String(row.agent_id), settingsRevision: Number(row.settings_revision), authorization }
    })
  }

  claimIdleCompaction(projectId: string, agentId: string, contextRevision: number, agentRevision: number, settingsRevision: number, before: string): Document {
    return this.#write(projectId, refs(['agent', agentId]), () => {
      const candidate = this.#database.prepare(`SELECT a.id FROM agent_idle_compactions i
        JOIN agents a ON a.id = i.agent_id JOIN tasks t ON t.id = a.task_id JOIN projects p ON p.id = t.project_id
        JOIN sessions s ON s.id = a.session_id
        WHERE a.id = ? AND t.project_id = ? AND i.enabled = 1 AND i.state != 'running' AND a.state = 'IDLE'
          AND a.context_revision = ? AND a.revision = ? AND i.revision = ? AND a.updated_at <= ?
          AND p.archived_at IS NULL AND t.archived_at IS NULL AND s.archived_at IS NULL
          AND (i.last_context_revision IS NULL OR i.last_context_revision != a.context_revision)
          AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.agent_id = a.id AND r.state != 'TERMINAL')
          AND NOT EXISTS (SELECT 1 FROM calls c WHERE c.agent_id = a.id AND c.state != 'TERMINAL')
          AND NOT EXISTS (SELECT 1 FROM pending_messages m WHERE m.agent_id = a.id)`).get(agentId, projectId, contextRevision, agentRevision, settingsRevision, before)
      if (candidate === undefined) fail('IDLE_COMPACTION_STALE', 409, 'The Agent is no longer eligible for idle Compaction.')
      const timestamp = now()
      this.#database.prepare(`UPDATE agent_idle_compactions SET state = 'running', revision = revision + 1,
        last_context_revision = ?, last_started_at = ?, last_finished_at = NULL, last_error_code = NULL,
        last_attempt_id = NULL, updated_at = ? WHERE agent_id = ?`).run(contextRevision, timestamp, timestamp, agentId)
      return this.idleCompactionStatus(projectId, agentId)
    })
  }

  async flushEventLog(): Promise<void> {
    try { await this.#eventLog?.flush() }
    catch { fail('EVENT_LOG_UNAVAILABLE', 503, 'The Event Log snapshot could not be written.') }
  }

  assertIdleCompactionClaim(projectId: string, agentId: string, revision: number, contextRevision: number, agentRevision: number): void {
    const candidate = this.#database.prepare(`SELECT a.id FROM agent_idle_compactions i
      JOIN agents a ON a.id = i.agent_id JOIN tasks t ON t.id = a.task_id JOIN projects p ON p.id = t.project_id
      JOIN sessions s ON s.id = a.session_id
      WHERE a.id = ? AND t.project_id = ? AND i.enabled = 1 AND i.state = 'running' AND i.revision = ?
        AND a.state = 'IDLE' AND a.context_revision = ? AND a.revision = ?
        AND p.archived_at IS NULL AND t.archived_at IS NULL AND s.archived_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.agent_id = a.id AND r.state != 'TERMINAL')
        AND NOT EXISTS (SELECT 1 FROM calls c WHERE c.agent_id = a.id AND c.state != 'TERMINAL')
        AND NOT EXISTS (SELECT 1 FROM pending_messages m WHERE m.agent_id = a.id)`)
      .get(agentId, projectId, revision, contextRevision, agentRevision)
    if (candidate === undefined) fail('IDLE_COMPACTION_STALE', 409, 'The Agent is no longer eligible for idle Compaction.')
  }

  finishIdleCompaction(projectId: string, agentId: string, revision: number, state: 'succeeded' | 'failed' | 'superseded', errorCode: string | null, attemptId: string | null): void {
    const current = this.#database.prepare('SELECT revision, state FROM agent_idle_compactions WHERE agent_id = ?').get(agentId) as Row | undefined
    if (current?.state !== 'running' || current.revision !== revision) return
    this.#write(projectId, refs(['agent', agentId]), () => {
      const timestamp = now()
      const invalidAuthority = errorCode === 'AUTHORIZATION_REVOKED' || errorCode === 'PERMISSION_DENIED' || errorCode === 'AUTHORITY_REQUIRED'
      this.#database.prepare(`UPDATE agent_idle_compactions SET state = ?, revision = revision + 1,
        last_finished_at = ?, last_error_code = ?, last_attempt_id = ?, updated_at = ?,
        enabled = CASE WHEN ? = 1 THEN 0 ELSE enabled END,
        authorization_json = CASE WHEN ? = 1 THEN NULL ELSE authorization_json END
        WHERE agent_id = ? AND revision = ? AND state = 'running'`)
        .run(state, timestamp, errorCode, attemptId, timestamp, invalidAuthority ? 1 : 0, invalidAuthority ? 1 : 0, agentId, revision)
    })
  }

  rejectIdleCompactionAuthority(projectId: string, agentId: string, revision: number, errorCode: string): void {
    const current = this.#database.prepare('SELECT revision, enabled FROM agent_idle_compactions WHERE agent_id = ?').get(agentId) as Row | undefined
    if (current?.enabled !== 1 || current.revision !== revision) return
    this.#write(projectId, refs(['agent', agentId]), () => {
      this.#database.prepare(`UPDATE agent_idle_compactions SET enabled = 0, authorization_json = NULL, state = 'failed',
        revision = revision + 1, last_error_code = ?, updated_at = ? WHERE agent_id = ? AND revision = ?`)
        .run(errorCode, now(), agentId, revision)
    })
  }

  failIdleCompactionBeforeDispatch(projectId: string, agentId: string, revision: number, errorCode: string): void {
    const current = this.#database.prepare('SELECT revision, enabled, state FROM agent_idle_compactions WHERE agent_id = ?').get(agentId) as Row | undefined
    if (current?.enabled !== 1 || current.revision !== revision || current.state === 'running') return
    this.#write(projectId, refs(['agent', agentId]), () => {
      const timestamp = now()
      this.#database.prepare(`UPDATE agent_idle_compactions SET state = 'failed', revision = revision + 1,
        last_context_revision = (SELECT context_revision FROM agents WHERE id = ?), last_started_at = NULL,
        last_finished_at = ?, last_error_code = ?, last_attempt_id = NULL, updated_at = ?
        WHERE agent_id = ? AND revision = ? AND enabled = 1 AND state != 'running'`)
        .run(agentId, timestamp, errorCode, timestamp, agentId, revision)
    })
  }

  /**
   * 02A `AgentSessionRuntimeSummary`. Source and Working Context revisions are independent.
   */
  #agentRuntime(agent: Document): Document {
    const agentId = stringField(agent.id)
    const working = this.#database.prepare('SELECT revision, digest FROM working_contexts WHERE agent_id = ?').get(agentId) as Row | undefined
    const pending = this.#all('SELECT COUNT(*) AS count, MAX(ordinal) AS high FROM pending_messages WHERE agent_id = ?', agentId)[0]
    return {
      session_id: agent.session_id ?? null,
      agent_session_id: agentId,
      agent_id: agentId,
      context_revision: agent.context_revision ?? 0,
      context_high_water: this.#count('SELECT COUNT(*) AS count FROM context_items WHERE agent_id = ?', agentId),
      pending_seq_high_water: Number(pending?.high ?? 0),
      pending_revision: Number(pending?.count ?? 0),
      work_context_revision: working === undefined ? null : Number(working.revision),
      work_context_digest: working === undefined ? null : String(working.digest),
      request_context_frame_digest: null,
      token_estimate: null
    }
  }

  /** The newest run for an Agent that has not reached `TERMINAL`, as 02A `RunSummary`. */
  #activeRun(agentId: string): Document | null {
    const row = this.#all(
      `SELECT * FROM runs WHERE agent_id = ? AND state <> 'TERMINAL' ORDER BY created_at DESC, id DESC LIMIT 1`,
      agentId
    )[0]
    return row === undefined ? null : this.#runSummary(doc(row))
  }

  /**
   * 02A `RunSummary`. The stored row keeps `state` and `outcome` separate; `status` is the single
   * documented projection of the two, and clients switch on it.
   */
  #runSummary(run: Document): Document {
    const state = stringField(run.state)
    const outcome = typeof run.outcome === 'string' ? run.outcome : null
    const terminal: Readonly<Record<string, string>> = {
      success: 'COMPLETED', failed: 'FAILED', cancelled: 'CANCELLED', interrupted: 'INTERRUPTED'
    }
    return {
      ...run,
      run_id: run.id ?? null,
      session_id: run.agent_id ?? null,
      agent_session_id: run.agent_id ?? null,
      retry_of_run_id: run.retry_of_run_id ?? null,
      retryable: this.#retryableFailure(run),
      initial_step_pending: run.initial_step_pending === true,
      tool_continuation_pending: false,
      phase: this.#runPhase(run),
      status: state === 'TERMINAL' && outcome !== null ? terminal[outcome] ?? 'FAILED' : this.#runPhase(run) === 'WAITING_USER' ? 'WAITING' : state,
      started_at: run.started_at ?? null,
      ended_at: run.ended_at ?? null,
      error_code: run.error_code ?? null
    }
  }

  createSession(projectId: string, taskId: string, title: string, ingress?: IngressCommand): Document {
    const replay = ingress === undefined ? null : this.#ingressReplay(ingress)
    if (replay !== null) return replay
    const sessionId = id('session')
    const timestamp = now()
    return this.#write(projectId, refs(['session', sessionId]), () => {
      const task = this.#require('tasks', taskId)
      owned(task, 'project_id', projectId)
      if (task.archived_at !== null) fail('TASK_ARCHIVED', 409, 'The Task is archived.')
      this.#database.prepare(`INSERT INTO sessions(id, task_id, title, archived_at, revision, created_at, updated_at) VALUES (?, ?, ?, NULL, 0, ?, ?)`)
        .run(sessionId, taskId, title, timestamp, timestamp)
      const session = this.getSession(projectId, sessionId)
      if (ingress !== undefined) this.#recordIngress(projectId, ingress, session)
      return session
    })
  }

  createSessionWithAgent(projectId: string, input: {
    readonly taskId: string
    readonly title: string
    readonly agentName: string
    readonly model: string
    readonly modelReasoningEffort: string
    readonly policyPreset: string
    readonly capabilities: Readonly<Record<string, string>>
    readonly loadedCapabilities: readonly string[]
    readonly initialPrompt?: string
    readonly initialPromptSource?: 'config' | 'request'
    readonly initialPromptVersion?: number
    readonly initialMessage?: string
    readonly ingress: IngressCommand
  }): Document {
    const replay = this.#ingressReplay(input.ingress)
    if (replay !== null) return replay
    const sessionId = id('session')
    const agentId = id('agent')
    const promptIds = input.initialPrompt === undefined ? null : { messageId: id('message'), contextId: id('context'), turnGroupId: id('turn') }
    const messageIds = input.initialMessage === undefined ? null : messageIdsForWrite()
    const changes: (readonly [string, string])[] = [
      ['session', sessionId],
      ['agent', agentId],
      ...(promptIds === null ? [] : [
        ['message', promptIds.messageId] as const,
        ['turn_group', promptIds.turnGroupId] as const,
        ['context_item', promptIds.contextId] as const
      ]),
      ...(messageIds === null ? [] : messageRefs(messageIds))
    ]
    return this.#write(projectId, refs(...changes), () => {
      const task = this.#require('tasks', input.taskId)
      owned(task, 'project_id', projectId)
      if (task.archived_at !== null) fail('TASK_ARCHIVED', 409, 'The Task is archived.')
      const timestamp = now()
      this.#database.prepare(`INSERT INTO sessions(id, task_id, title, archived_at, revision, created_at, updated_at) VALUES (?, ?, ?, NULL, 0, ?, ?)`)
        .run(sessionId, input.taskId, input.title, timestamp, timestamp)
      this.#insertAgent(projectId, agentId, {
        taskId: input.taskId,
        sessionId,
        name: input.agentName,
        model: input.model,
        modelReasoningEffort: input.modelReasoningEffort,
        policyPreset: input.policyPreset,
        capabilities: input.capabilities,
        loadedCapabilities: input.loadedCapabilities
      }, timestamp)
      if (promptIds !== null && input.initialPrompt !== undefined) {
        this.#insertContextMessage(agentId, 'system', input.initialPrompt, promptIds, timestamp, 'included', {
          purpose: 'initial_prompt', prompt_source: input.initialPromptSource ?? 'request', prompt_version: input.initialPromptVersion ?? null
        })
      }
      const queued = messageIds === null || input.initialMessage === undefined
        ? null
        : this.#insertQueuedMessage(projectId, agentId, input.initialMessage, undefined, messageIds, timestamp, false, input.ingress.authorization)
      const response: Document = {
        session: this.getSession(projectId, sessionId),
        agent: this.getAgent(projectId, agentId),
        assignment: this.listCapabilities(projectId, agentId),
        run: queued?.run ?? null
      }
      this.#recordIngress(projectId, input.ingress, response)
      return response
    })
  }

  createSideQuestion(projectId: string, sourceAgentId: string, question: string, ingress: IngressCommand): Document {
    const replay = this.#ingressReplay(ingress)
    if (replay !== null) return replay
    const sessionId = id('session')
    const agentId = id('agent')
    const ids = messageIdsForWrite()
    return this.#write(projectId, refs(['agent', sourceAgentId], ['session', sessionId], ['agent', agentId], ...messageRefs(ids)), () => {
      const source = this.getAgent(projectId, sourceAgentId)
      const taskId = stringField(source.task_id)
      const task = this.getTask(projectId, taskId)
      const sourceSession = this.getSession(projectId, stringField(source.session_id))
      if (task.archived_at !== null || sourceSession.archived_at !== null) fail('SESSION_ARCHIVED', 409, 'The source Session or Task is archived.')
      const authorization = this.inheritAgentAuthority(projectId, sourceAgentId, ingress.authorization)
      if (authorization === undefined || !authorityAllows(authorization, 'run.start', projectId)) fail('AUTHORITY_REQUIRED', 403, 'A side question requires Run authorization.')
      const items = activeContextItems(this.#workingItems(sourceAgentId))
      const boundaries = assertContextBoundaries(boundaryMessages(items), { allowOpenTail: true, unsettledItemIds: this.#unsettledContextItems(sourceAgentId) })
      const selected = items.slice(0, boundaries.legalCuts.at(-1) ?? 0)
      const boundary = selected.at(-1)
      const timestamp = now()
      this.#database.prepare('INSERT INTO sessions(id, task_id, title, archived_at, revision, created_at, updated_at) VALUES (?, ?, ?, NULL, 0, ?, ?)')
        .run(sessionId, taskId, 'Side question', timestamp, timestamp)
      this.#insertAgent(projectId, agentId, {
        taskId, sessionId, name: 'Side question', model: stringField(source.model),
        modelReasoningEffort: stringField(source.model_reasoning_effort), policyPreset: stringField(source.policy_preset),
        capabilities: {}, loadedCapabilities: []
      }, timestamp)
      if (boundary !== undefined) {
        const throughOrdinal = selected.reduce((maximum, item) => Math.max(maximum, Number(item.ordinal)), 0)
        this.#copyContextRange(sourceAgentId, agentId, throughOrdinal, timestamp, selected.map(item => stringField(item.id)), true)
      }
      this.#insertQueuedMessage(projectId, agentId, question, undefined, ids, timestamp, false, authorization)
      this.#database.prepare(`INSERT INTO side_questions(agent_id, source_agent_id, source_context_revision, source_turn_group_id, run_id, question_message_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(agentId, sourceAgentId, Number(source.context_revision), boundary?.turn_group_id ?? null, ids.runId, ids.messageId, timestamp)
      const response = this.getSideQuestion(projectId, sourceAgentId, agentId)
      this.#recordIngress(projectId, ingress, response)
      return response
    })
  }

  isSideQuestion(projectId: string, agentId: string): boolean {
    this.getAgent(projectId, agentId)
    return this.#database.prepare('SELECT 1 FROM side_questions WHERE agent_id = ?').get(agentId) !== undefined
  }

  listSideQuestions(projectId: string, sourceAgentId: string): Document {
    this.getAgent(projectId, sourceAgentId)
    const rows = this.#all('SELECT agent_id FROM side_questions WHERE source_agent_id = ? ORDER BY created_at DESC, agent_id DESC LIMIT 51', sourceAgentId)
    return { items: rows.slice(0, 50).map(row => this.getSideQuestion(projectId, sourceAgentId, String(row.agent_id))), truncated: rows.length > 50 }
  }

  getSideQuestion(projectId: string, sourceAgentId: string, agentId: string): Document {
    this.getAgent(projectId, sourceAgentId)
    const row = this.#database.prepare('SELECT * FROM side_questions WHERE source_agent_id = ? AND agent_id = ?').get(sourceAgentId, agentId) as Row | undefined
    if (row === undefined) fail('SIDE_QUESTION_NOT_FOUND', 404, 'The side question does not exist for this Agent.')
    const agent = this.getAgent(projectId, agentId)
    const run = this.getRun(projectId, String(row.run_id))
    const question = this.getMessage(projectId, String(row.question_message_id))
    const answer = this.#database.prepare(`SELECT ci.source_id FROM context_items ci JOIN steps s ON s.turn_group_id = ci.turn_group_id
      WHERE ci.agent_id = ? AND s.run_id = ? AND ci.kind = 'message' AND ci.role = 'assistant' ORDER BY ci.ordinal DESC LIMIT 1`)
      .get(agentId, row.run_id) as Row | undefined
    return { agent_id: agentId, session_id: agent.session_id ?? null, run_id: row.run_id as string,
      source_context_revision: Number(row.source_context_revision), source_turn_group_id: typeof row.source_turn_group_id === 'string' ? row.source_turn_group_id : null,
      question: stringField(question.body_text), answer: answer === undefined ? null : this.getMessage(projectId, String(answer.source_id)).body_text ?? null,
      state: run.state ?? null, outcome: run.outcome ?? null, error_code: run.error_code ?? null, created_at: row.created_at as string }
  }

  includeSideQuestion(projectId: string, sourceAgentId: string, agentId: string, ingress: IngressCommand): Document {
    const replay = this.#ingressReplay(ingress)
    if (replay !== null) return replay
    const question = this.getSideQuestion(projectId, sourceAgentId, agentId)
    if (question.state !== 'TERMINAL' || question.outcome !== 'success' || typeof question.answer !== 'string' || question.answer.length === 0) {
      fail('SIDE_QUESTION_NOT_READY', 409, 'The side question has no completed answer to include.')
    }
    return this.enqueueMessage(projectId, sourceAgentId, `Side question:\n${stringField(question.question)}\n\nAnswer:\n${question.answer}`, undefined, ingress)
  }

  updateSession(projectId: string, sessionId: string, expectedRevision: number, title: string): Document {
    return this.#write(projectId, refs(['session', sessionId]), () => {
      const current = this.#require('sessions', sessionId)
      this.#ownedTask(String(current.task_id), projectId)
      this.#expect(current, expectedRevision)
      this.#database.prepare('UPDATE sessions SET title = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(title, now(), sessionId)
      return this.getSession(projectId, sessionId)
    })
  }

  archiveSession(projectId: string, sessionId: string, expectedRevision: number, archived: boolean): Document {
    return this.#write(projectId, refs(['session', sessionId]), () => {
      const current = this.#require('sessions', sessionId)
      this.#ownedTask(String(current.task_id), projectId)
      this.#expect(current, expectedRevision)
      if (archived && this.#count(`SELECT COUNT(*) AS count FROM runs r JOIN agents a ON a.id = r.agent_id WHERE a.session_id = ? AND r.state != 'TERMINAL'`, sessionId) > 0) {
        fail('SESSION_BUSY', 409, 'The Session has active Runs.')
      }
      this.#database.prepare('UPDATE sessions SET archived_at = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(archived ? now() : null, now(), sessionId)
      return this.getSession(projectId, sessionId)
    })
  }

  /**
   * 02A `SessionSnapshot`, bounded to the Session's live objects per 07 §163. It answered five fields
   * of the thirteen and named the revision `revision` instead of `state_revision`, so the Trace tab
   * read `snapshot.steps` and the Runs tab read `snapshot.agent_sessions` off `undefined` -- both threw
   * during render, and with one boundary around the whole workbench that blanked the window.
   *
   * `messages` and `context_items` are still absent. 07 §163 bounds this to non-terminal run objects
   * and names neither, and a Session's transcript is unbounded and already paged by its own Routes;
   * sending it on every panel poll would be the opposite of a bounded read. Returning `[]` instead
   * would be worse than omitting them -- it would assert there are none.
   */
  sessionSnapshot(projectId: string, sessionId: string): Document {
    const session = this.getSession(projectId, sessionId)
    const agents = this.listAgents(projectId, 'session_id', sessionId)
    const agentIds = agents.map((entry) => stringField(entry.id))
    // The Snapshot feeds the Session side panel, which renders the same `RunSummary` and `CallSummary`
    // the paged Routes return -- so it projects them the same way. Raw rows here meant that panel read
    // `requested_capability` and `status` off records that never carried either.
    //
    // The window is the most recent Runs, not the non-terminal ones. 07 §163 requires this read to be
    // bounded and reserves *non-terminal only* for the global Snapshot; bounding a Session's own
    // Snapshot the same way made the Trace and Runs tabs empty for every Session that had finished,
    // which is almost all of them -- a Session with four Runs reported none. A most-recent-N window is
    // bounded and is the thing those tabs exist to show.
    const runs = this.#recentRuns(agentIds).map((run) => this.#runSummary(run))
    const runIds = runs.map((run) => stringField(run.id))
    const steps = this.#in('steps', 'run_id', runIds, 'ordinal').map((step) => this.#stepRuntime(step))
    const stepIds = steps.map((step) => stringField(step.step_id))
    // Calls of the windowed Steps, plus any Call still waiting: a Call that needs the user must surface
    // even when its Step has aged out of the window.
    const calls = this.#callSummaries(dedupeById([
      ...this.#in('calls', 'step_id', stepIds, 'call_ordinal'),
      ...agentIds.flatMap((agentId) => this.#all(
        'SELECT * FROM calls WHERE agent_id = ? AND state != \'TERMINAL\' ORDER BY updated_at DESC', agentId
      ).map(doc))
    ]))
    return {
      state_revision: String(this.stateRevision()),
      session,
      agents,
      agent_sessions: agents.map((agent) => this.#agentRuntime(agent)),
      pending_messages: this.#in('pending_messages', 'agent_id', agentIds, 'ordinal'),
      runs,
      steps,
      model_attempts: this.#in('model_attempts', 'step_id', stepIds, 'sequence'),
      partitions: this.#in('call_partitions', 'step_id', stepIds, 'ordinal'),
      calls,
      attention: attentionItems(calls)
    }
  }

  /**
   * 02A `StepRuntimeSummary`. `status` is the documented projection of `state`/`outcome`, the same
   * split `RunSummary.status` makes. `stream_closed` has no column and is derived: a Step is still
   * streaming only while it is `RUNNING`. `reactive_compaction_attempted`, `assistant_message_id` and
   * `ended_at` have no storage at all, so they report `false`/`null` rather than a fabricated value,
   * and `revision` is null because `steps` carries no revision column to report.
   */
  #runPhase(run: Document): string {
    if (run.state === 'TERMINAL') return 'TERMINAL'
    if (run.state === 'READY') return 'QUEUED'
    const step = this.#database.prepare("SELECT * FROM steps WHERE run_id = ? AND state != 'TERMINAL' ORDER BY ordinal DESC LIMIT 1").get(run.id) as Row | undefined
    return step === undefined ? 'PREPARING' : this.#stepPhase(doc(step))
  }

  #stepPhase(step: Document): string {
    if (step.state === 'TERMINAL') return 'TERMINAL'
    if (this.#count("SELECT COUNT(*) AS count FROM model_attempts WHERE step_id = ? AND state IN ('PREPARED', 'RUNNING')", step.id) > 0) return 'MODEL_STREAMING'
    const calls = this.#all("SELECT id, parent_call_id, state, wait_reason FROM calls WHERE step_id = ? AND state != 'TERMINAL'", step.id)
    // A program waiting on a nested prompt is suspended. Independent tools may still be running.
    const waitingParents = new Set(calls.filter(call => call.state === 'WAITING' && call.wait_reason === 'user_input').map(call => call.parent_call_id))
    if (calls.some(call => call.state === 'RUNNING' && !waitingParents.has(call.id))) return 'TOOLS_RUNNING'
    if (calls.some(call => call.state === 'WAITING' && call.wait_reason === 'policy_review')) return 'POLICY_REVIEW'
    if (calls.some(call => call.state === 'WAITING')) return 'WAITING_USER'
    if (calls.some(call => call.state === 'QUEUED')) return 'TOOLS_QUEUED'
    return 'PREPARING'
  }

  #stepRuntime(step: Document): Document {
    const state = step.state ?? null
    const phase = this.#stepPhase(step)
    const outcome = typeof step.outcome === 'string' ? step.outcome : null
    const terminal: Readonly<Record<string, string>> = {
      success: 'COMPLETED', failed: 'FAILED', cancelled: 'CANCELLED', interrupted: 'INTERRUPTED'
    }
    return {
      ...step,
      step_id: step.id ?? null,
      run_id: step.run_id ?? null,
      step_ordinal: step.ordinal ?? 0,
      state,
      outcome,
      status: state === 'TERMINAL'
        ? terminal[outcome ?? ''] ?? 'FAILED'
        : phase,
      phase,
      stream_closed: phase !== 'MODEL_STREAMING',
      reactive_compaction_attempted: false,
      assistant_message_id: null,
      ended_at: null,
      error_code: step.error_code ?? null,
      revision: null
    }
  }

  /**
   * The Session's most recent Runs, oldest first so the panel can number Steps in order. Bounded by
   * `SNAPSHOT_RUN_LIMIT`: a Session can accumulate Runs without limit, and this is read on every panel
   * poll, so the whole history cannot be the answer. Older Runs remain on the paged Route.
   */
  #recentRuns(agentIds: readonly string[]): readonly Document[] {
    if (agentIds.length === 0) return []
    const placeholders = agentIds.map(() => '?').join(', ')
    return this.#all(
      `SELECT r.*, CASE WHEN m.id IS NOT NULL THEN substr(zstd_decode_text(m.content), 1, 96) END AS goal_preview
       FROM runs r LEFT JOIN messages m ON m.agent_id = r.agent_id
         AND m.id = json_extract(zstd_decode_text(r.goal_message_ids_json), '$[0]')
       WHERE r.agent_id IN (${placeholders}) ORDER BY r.created_at DESC, r.id DESC LIMIT ?`,
      ...agentIds,
      SNAPSHOT_RUN_LIMIT
    ).map(doc).reverse()
  }

  /** Rows of one table whose `column` is in `keys`, ordered by `order` then `id`. */
  #in(table: string, column: string, keys: readonly string[], order: string): readonly Document[] {
    if (keys.length === 0) return []
    return this.#all(
      `SELECT * FROM ${table} WHERE ${column} IN (${keys.map(() => '?').join(', ')}) ORDER BY ${order}, id`,
      ...keys
    ).map(doc)
  }

  sessionTimeline(projectId: string, sessionId: string, options: PageOptions): Page<Document> {
    this.getSession(projectId, sessionId)
    return this.#page(`
      SELECT 'message' AS entity_type, m.id AS id, m.created_at AS created_at, m.role AS state, m.content,
        a.id AS agent_id, a.name AS agent_name, a.parent_agent_id,
        CASE WHEN m.role = 'user' THEN CASE
          WHEN json_extract(zstd_decode_text(COALESCE(m.metadata_json, '{}')), '$.pending_cancelled_at') IS NOT NULL THEN 'cancelled'
          WHEN EXISTS (SELECT 1 FROM pending_messages p WHERE p.agent_id = a.id AND p.message_id = m.id) THEN 'queued'
        END END AS pending_status,
        CASE WHEN m.role = 'user' AND json_extract(zstd_decode_text(m.metadata_json), '$.purpose') = 'runtime_context'
          THEN 'runtime_context' END AS purpose,
        CASE WHEN m.role = 'assistant' AND zstd_decode_text(m.content) = '' THEN (
          SELECT json_group_array(json_extract(part.value, '$.toolName'))
          FROM json_each(zstd_decode_text(m.metadata_json), '$.model_response.content') part
          WHERE json_extract(part.value, '$.type') = 'tool-call'
        ) END AS tool_names_json
      FROM messages m JOIN agents a ON a.id = m.agent_id WHERE a.session_id = ?
      UNION ALL
      SELECT 'run' AS entity_type, r.id, r.created_at, r.state, NULL AS content, a.id, a.name, a.parent_agent_id, NULL, NULL, NULL
      FROM runs r JOIN agents a ON a.id = r.agent_id WHERE a.session_id = ?
    `, [sessionId, sessionId], options, 'created_at DESC, id DESC')
  }

  listAgents(projectId: string, field: 'task_id' | 'session_id', ownerId: string): readonly Document[] {
    if (field === 'task_id') this.getTask(projectId, ownerId)
    else this.getSession(projectId, ownerId)
    return this.#all(`SELECT * FROM agents WHERE ${field} = ? ORDER BY created_at, id`, ownerId).map((row) => this.#agent(row))
  }

  getAgent(projectId: string, agentId: string): Document {
    const row = this.#require('agents', agentId)
    this.#ownedTask(String(row.task_id), projectId)
    return this.#agent(row)
  }

  createAgent(projectId: string, input: AgentCreate): Document {
    const agentId = id('agent')
    const timestamp = now()
    return this.#write(projectId, refs(['agent', agentId]), () => {
      return this.#insertAgent(projectId, agentId, input, timestamp)
    })
  }

  createSubagent(projectId: string, parentAgentId: string, input: {
    readonly name: string
    readonly model: string
    readonly modelReasoningEffort: string
    readonly policyPreset: string
    readonly capabilities: Readonly<Record<string, string>>
    readonly loadedCapabilities: readonly string[]
    readonly forkContext: 'full' | 'compact' | 'none'
    readonly compactSummary?: string
    readonly compactCoveredItemIds?: readonly string[]
    readonly compactRetainedItemIds?: readonly string[]
    readonly compactFocus?: string
    readonly expectedParentContextRevision?: number
    readonly initialPrompt?: string
    readonly initialMessage?: string
    readonly ingress?: IngressCommand
    readonly authorization?: RunAuthority
  }): Document {
    const replay = input.ingress === undefined ? null : this.#ingressReplay(input.ingress)
    if (replay !== null) return replay
    if (input.forkContext === 'none' && input.initialPrompt === undefined && input.initialMessage === undefined) {
      fail('SUBAGENT_INPUT_REQUIRED', 422, 'A Subagent without forked Context requires initial input.')
    }
    if (input.forkContext === 'compact' && input.compactSummary === undefined) fail('COMPACTION_FAILED', 502, 'Compact Subagent creation requires a summary.')
    const parent = this.getAgent(projectId, parentAgentId)
    const authorization = this.inheritAgentAuthority(projectId, parentAgentId, input.authorization ?? input.ingress?.authorization)
    const agentId = id('agent')
    const queuedIds = input.initialMessage === undefined ? null : messageIdsForWrite()
    const initialRunId = queuedIds === null ? id('run') : null
    const changes: (readonly [string, string])[] = [
      ['agent', agentId],
      ...(initialRunId === null ? [] : [['run', initialRunId] as const]),
      ...(queuedIds === null ? [] : messageRefs(queuedIds))
    ]
    return this.#write(projectId, refs(...changes), () => {
      if (input.expectedParentContextRevision !== undefined && this.getAgent(projectId, parentAgentId).context_revision !== input.expectedParentContextRevision) fail('REVISION_CONFLICT', 409, 'Parent Context changed while preparing the Subagent.')
      const timestamp = now()
      this.#insertAgent(projectId, agentId, {
        taskId: stringField(parent.task_id),
        sessionId: stringField(parent.session_id),
        parentAgentId,
        name: input.name,
        model: input.model,
        modelReasoningEffort: input.modelReasoningEffort,
        policyPreset: input.policyPreset,
        capabilities: input.capabilities,
        loadedCapabilities: input.loadedCapabilities
      }, timestamp)
      if (input.forkContext === 'full') {
        const working = this.#workingItems(parentAgentId)
        if (working.length > 0) this.#copyContextRange(parentAgentId, agentId, Math.max(...working.map((item) => Number(item.ordinal))), timestamp, undefined, true)
      } else if (input.forkContext === 'compact' && input.compactSummary !== undefined) {
        this.#insertStandaloneContextMessage(agentId, 'assistant', input.compactSummary, 'compaction', timestamp)
        const checkpoint = this.#one("SELECT id FROM context_items WHERE agent_id = ? AND kind = 'compaction'", agentId)
        this.#database.prepare('INSERT INTO context_compactions(context_item_id, source_revision, covered_item_ids_json, focus) VALUES (?, ?, ?, ?)')
          .run(checkpoint.id, Number(parent.context_revision), encodeJson(input.compactCoveredItemIds ?? []), input.compactFocus === undefined ? null : encodeText(input.compactFocus))
        const retained = input.compactRetainedItemIds ?? []
        if (retained.length > 0) {
          const through = Math.max(...retained.map((itemId) => Number(this.#require('context_items', itemId).ordinal)))
          this.#copyContextRange(parentAgentId, agentId, through, timestamp, retained)
        }
      }
      if (input.initialPrompt !== undefined) this.#insertStandaloneContextMessage(agentId, 'system', input.initialPrompt, 'message', timestamp, { purpose: 'initial_prompt' })
      const queued = queuedIds === null || input.initialMessage === undefined
        ? null
        : this.#insertQueuedMessage(projectId, agentId, input.initialMessage, parentAgentId, queuedIds, timestamp, false, authorization)
      let run = queued?.run
      if (run === undefined) {
        this.#database.prepare(`INSERT INTO runs(id, agent_id, authorization_json, goal_message_ids_json, initial_step_pending, state, outcome, error_code, revision, created_at, updated_at) VALUES (?, ?, ?, zstd_encode_text('[]'), 1, 'READY', NULL, NULL, 0, ?, ?)`)
          .run(initialRunId, agentId, encodeJson(authorityJson(authorization)), timestamp, timestamp)
        run = doc(this.#require('runs', String(initialRunId)))
      } else {
        this.#database.prepare('UPDATE runs SET initial_step_pending = 1, revision = revision + 1, updated_at = ? WHERE id = ?')
          .run(timestamp, run.id)
        run = doc(this.#require('runs', stringField(run.id)))
      }
      const response: Document = { agent: this.getAgent(projectId, agentId), message: queued?.message ?? null, pending: queued?.pending ?? null, run }
      if (input.ingress !== undefined) this.#recordIngress(projectId, input.ingress, response)
      return response
    })
  }

  updateAgent(projectId: string, agentId: string, expectedRevision: number, input: { readonly name: string; readonly model: string; readonly modelReasoningEffort: string; readonly policyPreset: string }): Document {
    return this.#write(projectId, refs(['agent', agentId]), () => {
      const current = this.#require('agents', agentId)
      this.#ownedTask(String(current.task_id), projectId)
      this.#expect(current, expectedRevision)
      if (String(current.state) !== 'IDLE') fail('AGENT_BUSY', 409, 'The Agent must be idle before its configuration changes.')
      this.#database.prepare('UPDATE agents SET name = ?, model = ?, model_reasoning_effort = ?, policy_preset = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(input.name, input.model, input.modelReasoningEffort, input.policyPreset, now(), agentId)
      return this.getAgent(projectId, agentId)
    })
  }

  setAgentState(projectId: string, agentId: string, state: string): Document {
    return this.#write(projectId, refs(['agent', agentId]), () => {
      this.getAgent(projectId, agentId)
      this.#database.prepare('UPDATE agents SET state = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(state, now(), agentId)
      return this.getAgent(projectId, agentId)
    })
  }

  getMessage(projectId: string, messageId: string): Document {
    const row = this.#require('messages', messageId)
    this.#ownedAgent(String(row.agent_id), projectId)
    return this.#message(doc(row))
  }

  /**
   * 02A `MessageDocument`. The column is `content` but the documented body field is `body_text`,
   * which is what a client renders, so message bodies arrived under a name nobody reads. `origin`
   * distinguishes a model turn from a user turn and from one Agent writing to another; it is
   * derived from the role and `source_agent_id` rather than stored.
   */
  #message(message: Document): Document {
    const role = stringField(message.role)
    const fromAgent = typeof message.source_agent_id === 'string'
    const response = (message.metadata as { model_response?: ModelResponse } | null)?.model_response
    return {
      ...message,
      body_text: typeof message.content === 'string' ? message.content : '',
      web: webActivity(response),
      origin: isJsonObject(message.metadata) && message.metadata.purpose === 'runtime_context' ? 'system'
        : fromAgent ? 'agent' : role === 'assistant' ? 'llm' : role === 'system' ? 'system' : role === 'tool' ? 'agent' : 'user',
      origin_agent_id: typeof message.source_agent_id === 'string' ? message.source_agent_id : null,
      // No column carries structured model output yet; `null` says so rather than reusing metadata.
      structured: null
    }
  }

  enqueueMessage(projectId: string, agentId: string, content: string, sourceAgentId?: string, ingress?: IngressCommand): { readonly message: Document; readonly pending: Document; readonly run: Document } {
    const replay = ingress === undefined ? null : this.#ingressReplay(ingress)
    if (replay !== null) return messageIngressResponse(replay)
    const ids = messageIdsForWrite(this.#activeRunId(agentId))
    const timestamp = now()
    return this.#write(projectId, refs(...messageRefs(ids)), () => {
      const authorization = sourceAgentId === undefined ? ingress?.authorization : this.inheritAgentAuthority(projectId, sourceAgentId, ingress?.authorization)
      const response = this.#insertQueuedMessage(projectId, agentId, content, sourceAgentId, ids, timestamp, false, authorization)
      if (ingress !== undefined) this.#recordIngress(projectId, ingress, response)
      return response
    })
  }

  enqueueSubagentMessage(projectId: string, parentAgentId: string, targetAgentId: string, content: string, ingress: IngressCommand): Document {
    const replay = this.#ingressReplay(ingress)
    if (replay !== null) return replay
    const ids = messageIdsForWrite(this.#activeRunId(targetAgentId))
    return this.#write(projectId, refs(...messageRefs(ids)), () => {
      this.#ownedAgent(parentAgentId, projectId)
      const response = this.#insertQueuedMessage(projectId, targetAgentId, content, parentAgentId, ids, now(), false,
        this.inheritAgentAuthority(projectId, parentAgentId, ingress.authorization))
      this.#recordIngress(projectId, ingress, response)
      return response
    })
  }

  sendAgentMessages(projectId: string, sourceAgentId: string, agentIds: readonly string[], content: string, authorization?: RunAuthority): { readonly deliveries: readonly AgentDelivery[] } {
    if (agentIds.length === 0 || new Set(agentIds).size !== agentIds.length || content.length === 0) {
      fail('INVALID_INPUT', 400, 'A message requires non-empty content and distinct recipient Agent IDs.')
    }
    this.getAgent(projectId, sourceAgentId)
    authorization = this.inheritAgentAuthority(projectId, sourceAgentId, authorization)
    const targets = agentIds.map(agentId => {
      const agent = this.#require('agents', agentId)
      const task = this.#require('tasks', String(agent.task_id))
      if (authorization !== undefined && !authorityAllows(authorization, 'run.start', String(task.project_id))) fail('PERMISSION_DENIED', 403, 'The recipient Project is outside the caller authorization.')
      return { agentId, projectId: String(task.project_id), sessionId: String(agent.session_id),
        createsContext: agent.state === 'IDLE' || agent.state === 'STOPPED', ids: messageIdsForWrite(this.#activeRunId(agentId)) }
    })
    const changes = targets.flatMap(target => messageRefs(target.ids).filter(([type]) => target.createsContext || (type !== 'context_item' && type !== 'turn_group')))
    return this.#write(projectId, refs(...changes), () => {
      const timestamp = now()
      const response = {
        deliveries: targets.map(target => {
          const queued = this.#insertQueuedMessage(target.projectId, target.agentId, content, sourceAgentId, target.ids, timestamp, true, authorization)
          return { agent_id: target.agentId, session_id: target.sessionId, project_id: target.projectId,
            message_id: stringField(queued.message.id), run_id: stringField(queued.run.id), wake_requested: true }
        })
      }
      return response
    })
  }

  #agentAnswer(agentId: string, runId: string): Document | null {
    const answer = this.#all(`SELECT m.id, m.content FROM messages m JOIN context_items ci ON ci.source_id = m.id AND ci.kind = 'message'
      WHERE ci.agent_id = ? AND m.role = 'assistant' AND m.source_agent_id IS NULL
      AND ci.turn_group_id IN (SELECT turn_group_id FROM steps WHERE run_id = ?)
      ORDER BY ci.ordinal DESC LIMIT 1`, agentId, runId)[0]
    return answer ? doc(answer) : null
  }

  async waitForAgents(projectId: string, sourceAgentId: string, input: {
    readonly agent_ids: readonly string[]; readonly mode?: string; readonly event?: string; readonly cursor?: string; readonly timeout_ms?: number
  }, signal: AbortSignal, authorization?: RunAuthority): Promise<Document> {
    this.getAgent(projectId, sourceAgentId)
    const ids = [...input.agent_ids].sort()
    if (!ids.length || ids.includes(sourceAgentId) || new Set(ids).size !== ids.length) fail('SUBAGENT_TARGET_INVALID', 400, 'Specify distinct Agents other than yourself.')
    const authority = this.inheritAgentAuthority(projectId, sourceAgentId, authorization)
    const projects = new Set([projectId])
    for (const id of ids) {
      const agent = this.#require('agents', id)
      const owner = String(this.#require('tasks', String(agent.task_id)).project_id)
      if (authority && !authorityAllows(authority, 'project.read', owner)) fail('PERMISSION_DENIED', 403, 'The Agent is outside the caller authorization.')
      projects.add(owner)
    }
    // Independent high-water marks: a Run can finish after newer Runs on other Agents.
    const scope = digest([sourceAgentId, ids, input.event ?? 'both'])
    let offsets: number[][]
    if (input.cursor !== undefined) {
      try {
        const value: unknown = JSON.parse(Buffer.from(input.cursor, 'base64url').toString())
        if (!Array.isArray(value) || value[0] !== scope || !Array.isArray(value[1]) || value[1].length !== ids.length ||
          !value[1].every(pair => Array.isArray(pair) && pair.length === 2 && pair.every(n => Number.isSafeInteger(n) && n >= 0))) throw new Error()
        offsets = value[1] as number[][]
      } catch { fail('INVALID_INPUT', 400, 'The wait cursor must match the caller, targets and event filter.') }
    } else {
      // A fresh wait observes the latest Run, then every new one. Older completions
      // must not satisfy a wait for an Agent that has already started another task.
      offsets = ids.map(id => [0, Number(this.#all('SELECT rowid FROM runs WHERE agent_id = ? ORDER BY rowid DESC LIMIT 1 OFFSET 1', id)[0]?.rowid ?? 0)])
    }
    const read = (timeout = false): Document | undefined => {
      const events: Document[] = []
      let ready = 0
      const next = ids.map((id, i) => {
        const count = events.length
        let [message, run] = offsets[i] ?? [0, 0]
        if (input.event !== 'result') {
          for (const row of this.#all(`SELECT rowid, id, content FROM messages WHERE agent_id = ? AND source_agent_id = ? AND rowid > ?
            AND COALESCE(json_extract(zstd_decode_text(metadata_json), '$.context_copy'), 0) = 0
            AND json_extract(zstd_decode_text(metadata_json), '$.pending_cancelled_at') IS NULL ORDER BY rowid`, sourceAgentId, id, message)) {
            events.push({ agent_id: id, type: 'message', message: doc({ id: row.id, content: row.content }) })
            message = Number(row.rowid)
          }
        }
        if (input.event !== 'message') {
          for (const row of this.#all(`SELECT rowid, id, state, outcome, error_code FROM runs
            WHERE agent_id = ? AND rowid > ? ORDER BY rowid`, id, run)) {
            if (row.state !== 'TERMINAL') break
            events.push({ agent_id: id, type: 'result', run: { id: String(row.id), outcome: String(row.outcome),
              error_code: typeof row.error_code === 'string' ? row.error_code : null }, message: this.#agentAnswer(id, String(row.id)) })
            run = Number(row.rowid)
          }
        }
        if (events.length > count) ready++
        return [message, run]
      })
      if (!timeout && ready < (input.mode === 'all' ? ids.length : 1)) return undefined
      return { status: timeout ? 'timeout' : 'ready', events, cursor: Buffer.from(JSON.stringify([scope, next])).toString('base64url') }
    }
    return await this.waitForEvents([...projects], read, signal, input.timeout_ms) ?? read(true) as Document
  }

  listPending(projectId: string, agentId: string, options: PageOptions): Page<Document> {
    this.getAgent(projectId, agentId)
    return this.#page('SELECT * FROM pending_messages WHERE agent_id = ?', [agentId], options, 'ordinal ASC, id ASC')
  }

  getPending(projectId: string, pendingId: string): Document {
    const row = this.#require('pending_messages', pendingId)
    this.#ownedAgent(String(row.agent_id), projectId)
    return doc(row)
  }

  updatePending(projectId: string, pendingId: string, expectedRevision: number, content: string): Document {
    const current = this.#require('pending_messages', pendingId)
    const agentId = String(current.agent_id)
    return this.#write(projectId, refs(['pending_message', pendingId]), () => {
      this.#ownedAgent(agentId, projectId)
      this.#expect(current, expectedRevision)
      this.#database.prepare('UPDATE pending_messages SET content = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(encodeText(content), now(), pendingId)
      this.#database.prepare('UPDATE messages SET content = ? WHERE id = ?').run(encodeText(content), current.message_id)
      const updated = this.#database.prepare(`UPDATE context_items SET content = ?, revision = revision + 1, updated_at = ? WHERE agent_id = ? AND kind = 'message' AND source_id = ?`)
        .run(encodeText(content), now(), agentId, current.message_id)
      if (updated.changes > 0) this.#touchContext(agentId)
      return this.getPending(projectId, pendingId)
    })
  }

  deletePending(projectId: string, pendingId: string, expectedRevision: number): void {
    const current = this.#require('pending_messages', pendingId)
    const agentId = String(current.agent_id)
    this.#write(projectId, refs(['pending_message', pendingId]), () => {
      this.#ownedAgent(agentId, projectId)
      this.#expect(current, expectedRevision)
      const timestamp = now()
      this.#database.prepare(`UPDATE context_turn_groups SET state = 'ABORTED', revision = revision + 1, completed_at = ? WHERE id IN (SELECT turn_group_id FROM context_items WHERE agent_id = ? AND kind = 'message' AND source_id = ?) AND state = 'OPEN'`)
        .run(timestamp, agentId, current.message_id)
      // A message queued during a running step may never have a Context item.
      this.#database.prepare(`UPDATE messages SET metadata_json = zstd_encode_text(
        json_set(zstd_decode_text(COALESCE(metadata_json, '{}')), '$.pending_cancelled_at', ?)) WHERE id = ?`)
        .run(timestamp, current.message_id)
      this.#database.prepare('DELETE FROM pending_messages WHERE id = ?').run(pendingId)
      const updated = this.#database.prepare(`UPDATE context_items SET visible = 0, revision = revision + 1, updated_at = ? WHERE agent_id = ? AND kind = 'message' AND source_id = ?`)
        .run(timestamp, agentId, current.message_id)
      if (updated.changes > 0) this.#touchContext(agentId)
      if (this.#count('SELECT COUNT(*) AS count FROM pending_messages WHERE agent_id = ?', agentId) === 0) {
        this.#database.prepare(`UPDATE runs SET state = 'TERMINAL', outcome = 'cancelled', error_code = 'PENDING_DELETED', revision = revision + 1, updated_at = ? WHERE agent_id = ? AND state = 'READY' AND initial_step_pending = 0`)
          .run(timestamp, agentId)
      }
    })
  }

  reorderPending(projectId: string, agentId: string, ids: readonly string[]): readonly Document[] {
    return this.#write(projectId, ids.map((entry) => ({ type: 'pending_message', id: entry })), () => {
      this.getAgent(projectId, agentId)
      const rows = this.#all('SELECT id FROM pending_messages WHERE agent_id = ? ORDER BY ordinal', agentId).map((row) => String(row.id))
      if (rows.length !== ids.length || rows.some((entry) => !ids.includes(entry))) fail('PENDING_SET_MISMATCH', 409, 'The pending Message set changed.')
      const temporary = this.#database.prepare('UPDATE pending_messages SET ordinal = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
      const offset = this.#nextOrdinal('pending_messages', 'agent_id', agentId)
      ids.forEach((entry, ordinal) => temporary.run(ordinal + offset, now(), entry))
      ids.forEach((entry, ordinal) => temporary.run(ordinal, now(), entry))
      return this.#all('SELECT * FROM pending_messages WHERE agent_id = ? ORDER BY ordinal', agentId).map(doc)
    })
  }

  listCapabilities(projectId: string, agentId: string): readonly Document[] {
    this.getAgent(projectId, agentId)
    return this.#all(`
      SELECT a.capability_id, a.policy, CASE WHEN l.capability_id IS NULL THEN 0 ELSE 1 END AS loaded
      FROM capability_assignments a
      LEFT JOIN capability_loads l ON l.agent_id = a.agent_id AND l.capability_id = a.capability_id
      WHERE a.agent_id = ? ORDER BY a.capability_id
    `, agentId).map(doc)
  }

  activeAttemptCapabilities(projectId: string, agentId: string): { readonly attemptId: string; readonly capabilityIds: readonly string[] } | null {
    this.getAgent(projectId, agentId)
    const attempt = this.#database.prepare("SELECT id FROM model_attempts WHERE agent_id = ? AND kind = 'agent' AND state IN ('PREPARED', 'RUNNING') ORDER BY rowid DESC LIMIT 1").get(agentId) as Row | undefined
    if (attempt === undefined) return null
    const attemptId = String(attempt.id)
    return { attemptId, capabilityIds: this.#all('SELECT capability_id FROM attempt_capabilities WHERE attempt_id = ? ORDER BY ordinal', attemptId).map(row => String(row.capability_id)) }
  }

  skillSnapshotDigests(projectId: string): readonly Document[] {
    this.getProject(projectId)
    return this.#all(`WITH snapshots AS MATERIALIZED (
      SELECT c.agent_id, zstd_decode_text(c.metadata_json) AS metadata
      FROM context_items c JOIN agents a ON a.id = c.agent_id JOIN tasks t ON t.id = a.task_id
      WHERE t.project_id = ? AND c.kind = 'message' AND c.role = 'system')
      SELECT DISTINCT s.agent_id, l.capability_id, json_extract(s.metadata, '$.content_digest') AS content_digest
      FROM snapshots s JOIN capability_loads l ON l.agent_id = s.agent_id AND l.capability_id = json_extract(s.metadata, '$.capability_id')
      WHERE json_extract(s.metadata, '$.purpose') = 'skill' AND json_extract(s.metadata, '$.active') IS NOT 0`, projectId).map(doc)
  }

  getCapabilityAssignment(projectId: string, agentId: string, capabilityId: string): Document {
    this.getAgent(projectId, agentId)
    const row = this.#database.prepare(`
      SELECT a.capability_id, a.policy, CASE WHEN l.capability_id IS NULL THEN 0 ELSE 1 END AS loaded
      FROM capability_assignments a
      LEFT JOIN capability_loads l ON l.agent_id = a.agent_id AND l.capability_id = a.capability_id
      WHERE a.agent_id = ? AND a.capability_id = ?
    `).get(agentId, capabilityId) as Row | undefined
    if (row === undefined) fail('CAPABILITY_NOT_ASSIGNED', 403, 'The Capability is not assigned to the Agent.')
    return doc(row)
  }

  replaceCapabilities(projectId: string, agentId: string, capabilities: Readonly<Record<string, string>>, loadedCapabilities: readonly string[]): readonly Document[] {
    return this.#write(projectId, refs(['agent', agentId]), () => {
      const agent = this.#require('agents', agentId)
      this.#ownedTask(String(agent.task_id), projectId)
      for (const capabilityId of Object.keys(capabilities)) this.assertSkillEnabled(projectId, capabilityId)
      if (String(agent.state) !== 'IDLE') fail('AGENT_BUSY', 409, 'Capability assignment can only change while the Agent is idle.')
      const parentCapabilities = agent.parent_agent_id === null
        ? null
        : new Set(this.#all('SELECT capability_id FROM capability_assignments WHERE agent_id = ?', agent.parent_agent_id).map((row) => String(row.capability_id)))
      const previousLoads = this.#all('SELECT capability_id, loaded_at FROM capability_loads WHERE agent_id = ? ORDER BY rowid', agentId)
      const assigned = new Set(Object.keys(capabilities).filter((capabilityId) => parentCapabilities === null || parentCapabilities.has(capabilityId)))
      const loaded = new Set(loadedCapabilities.filter((capabilityId) => assigned.has(capabilityId)))
      this.#deactivateSkillInstructions(agentId, previousLoads.map((entry) => String(entry.capability_id)).filter((capabilityId) => !loaded.has(capabilityId)))
      this.#database.prepare('DELETE FROM capability_assignments WHERE agent_id = ?').run(agentId)
      const assign = this.#database.prepare('INSERT INTO capability_assignments(agent_id, capability_id, policy, assigned_at) VALUES (?, ?, ?, ?)')
      const load = this.#database.prepare('INSERT INTO capability_loads(agent_id, capability_id, loaded_at) VALUES (?, ?, ?)')
      const timestamp = now()
      for (const [capabilityId, policy] of Object.entries(capabilities)) {
        if (!assigned.has(capabilityId)) continue
        assign.run(agentId, capabilityId, policy, timestamp)
      }
      for (const previous of previousLoads) {
        const capabilityId = String(previous.capability_id)
        if (loaded.delete(capabilityId)) load.run(agentId, capabilityId, previous.loaded_at)
      }
      for (const capabilityId of loaded) load.run(agentId, capabilityId, timestamp)
      return this.listCapabilities(projectId, agentId)
    })
  }

  setCapabilityLoaded(projectId: string, agentId: string, capabilityId: string, loaded: boolean): readonly Document[] {
    return this.#write(projectId, refs(['agent', agentId]), () => {
      const agent = this.#require('agents', agentId)
      this.#ownedTask(String(agent.task_id), projectId)
      if (loaded) this.assertSkillEnabled(projectId, capabilityId)
      if (String(agent.state) !== 'IDLE') fail('AGENT_BUSY', 409, 'Capabilities can only load while the Agent is idle.')
      const assignment = this.#database.prepare('SELECT 1 FROM capability_assignments WHERE agent_id = ? AND capability_id = ?').get(agentId, capabilityId)
      if (assignment === undefined) fail('CAPABILITY_NOT_ASSIGNED', 409, 'The Capability is not assigned to the Agent.')
      if (loaded) this.#database.prepare('INSERT OR IGNORE INTO capability_loads(agent_id, capability_id, loaded_at) VALUES (?, ?, ?)').run(agentId, capabilityId, now())
      else {
        this.#database.prepare('DELETE FROM capability_loads WHERE agent_id = ? AND capability_id = ?').run(agentId, capabilityId)
        this.#deactivateSkillInstructions(agentId, [capabilityId])
      }
      return this.listCapabilities(projectId, agentId)
    })
  }

  loadCapabilities(projectId: string, agentId: string, capabilities: Readonly<Record<string, string>>): readonly Document[] {
    return this.#write(projectId, Object.keys(capabilities).map((capabilityId) => ({ type: 'capability_assignment', id: `${agentId}:${capabilityId}` })), () => {
      this.getAgent(projectId, agentId)
      const timestamp = now()
      const load = this.#database.prepare('INSERT OR IGNORE INTO capability_loads(agent_id, capability_id, loaded_at) VALUES (?, ?, ?)')
      for (const capabilityId of Object.keys(capabilities)) {
        this.assertSkillEnabled(projectId, capabilityId)
        if (this.#database.prepare('SELECT 1 FROM capability_assignments WHERE agent_id = ? AND capability_id = ?').get(agentId, capabilityId) === undefined) {
          fail('CAPABILITY_NOT_ASSIGNED', 403, 'The Capability is not assigned to the Agent.')
        }
        load.run(agentId, capabilityId, timestamp)
      }
      return this.listCapabilities(projectId, agentId)
    })
  }

  listRuns(projectId: string, agentId: string, options: PageOptions): Page<Document> {
    this.getAgent(projectId, agentId)
    const page = this.#page('SELECT * FROM runs WHERE agent_id = ?', [agentId], options)
    return { ...page, items: page.items.map((run) => this.#runSummary(run)) }
  }

  /** 02A `RunDetail`. */
  runDetail(projectId: string, runId: string): Document {
    const row = this.#require('runs', runId)
    const agentId = String(row.agent_id)
    this.#ownedAgent(agentId, projectId)
    const agent = this.getAgent(projectId, agentId)
    const activeStep = this.#all(
      `SELECT id FROM steps WHERE run_id = ? AND state <> 'TERMINAL' ORDER BY created_at DESC, id DESC LIMIT 1`,
      runId
    )[0]
    const run = this.#runSummary(doc(row))
    return {
      run,
      agent_id: agentId,
      session: this.#agentRuntime(agent),
      active_step_id: activeStep === undefined ? null : String(activeStep.id),
      error: typeof run.error_code === 'string'
        ? { code: run.error_code, message: typeof run.error_message === 'string' ? run.error_message : run.error_code }
        : null,
      state_revision: String(this.stateRevision())
    }
  }

  getRun(projectId: string, runId: string): Document {
    const row = this.#require('runs', runId)
    this.#ownedAgent(String(row.agent_id), projectId)
    return this.#runSummary(doc(row))
  }

  runAuthority(projectId: string, runId: string): RunAuthority | undefined {
    const row = this.#require('runs', runId)
    this.#ownedAgent(String(row.agent_id), projectId)
    return storedAuthority(decodeJson(row.authorization_json))
  }

  stepAuthority(projectId: string, stepId: string): RunAuthority | undefined {
    return this.runAuthority(projectId, stringField(this.getStep(projectId, stepId).run_id))
  }

  activeRunAuthority(projectId: string, agentId: string): RunAuthority | undefined {
    this.getAgent(projectId, agentId)
    const runId = this.#activeRunId(agentId)
    return runId === undefined ? undefined : this.runAuthority(projectId, runId)
  }

  inheritAgentAuthority(projectId: string, agentId: string, authorization?: RunAuthority): RunAuthority | undefined {
    return inheritAuthority(this.activeRunAuthority(projectId, agentId), authorization)
  }

  rejectReadyRun(projectId: string, runId: string, errorCode: string, message: string): void {
    const run = this.getRun(projectId, runId)
    if (run.state !== 'READY') return
    this.#write(projectId, refs(['run', runId], ['agent', stringField(run.agent_id)]), () => {
      const timestamp = now()
      this.#database.prepare("UPDATE runs SET state = 'TERMINAL', outcome = 'failed', error_code = ?, error_message = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND state = 'READY'")
        .run(errorCode, encodeText(message), timestamp, runId)
      this.#database.prepare("UPDATE agents SET state = 'IDLE', revision = revision + 1, updated_at = ? WHERE id = ?").run(timestamp, run.agent_id)
    })
  }

  callAuthority(projectId: string, callId: string): RunAuthority | undefined {
    return storedAuthority(this.getCall(projectId, callId).authorization)
  }

  /** Active work to stop when a paired principal is revoked or its scope changes. */
  authorityTargets(clientId: string): { readonly agents: readonly { projectId: string; agentId: string }[]; readonly calls: readonly { projectId: string; callId: string }[] } {
    const agents = this.#all(`SELECT r.authorization_json, a.id AS agent_id, t.project_id FROM runs r
      JOIN agents a ON a.id = r.agent_id JOIN tasks t ON t.id = a.task_id WHERE r.state != 'TERMINAL'`)
      .filter(row => storedAuthority(decodeJson(row.authorization_json))?.clientId === clientId)
      .map(row => ({ projectId: String(row.project_id), agentId: String(row.agent_id) }))
    const calls = this.#all("SELECT id, project_id, authorization_json FROM calls WHERE state != 'TERMINAL'")
      .filter(row => storedAuthority(decodeJson(row.authorization_json))?.clientId === clientId)
      .map(row => ({ projectId: String(row.project_id), callId: String(row.id) }))
    return { agents, calls }
  }

  getRunGoal(projectId: string, runId: string): Document {
    const run = this.#require('runs', runId)
    this.#ownedAgent(String(run.agent_id), projectId)
    const ids = strings(decodeJson(run.goal_message_ids_json))
    if (ids.length > 0) {
      const messages = ids.map((messageId) => this.getMessage(projectId, messageId))
      return { message_ids: ids, content: messages.map((message) => stringField(message.content)).join('\n\n') }
    }
    const context = this.#database.prepare('SELECT * FROM context_items WHERE agent_id = ? AND visible = 1 ORDER BY ordinal DESC LIMIT 1').get(run.agent_id) as Row | undefined
    return context === undefined ? { content: '' } : doc(context)
  }

  #retryableFailure(run: Document): boolean {
    if (run.outcome !== 'failed') return false
    if (run.error_code === 'COMPACTION_FAILED') return true
    if (run.error_code !== 'MODEL_STREAM_FAILED' && run.error_code !== 'MODEL_CREDENTIAL_MISSING') return false
    // Reuse the existing goal, never re-enqueue it or replay a Run that dispatched tools.
    return this.#database.prepare(`SELECT 1 FROM steps s JOIN calls c ON c.step_id = s.id
      WHERE s.run_id = ? LIMIT 1`).get(run.id) === undefined
  }

  retryAgent(projectId: string, agentId: string, authorization?: RunAuthority, expected?: { id: string; revision: number }): Document {
    const previous = this.#database.prepare(`SELECT * FROM runs WHERE agent_id = ? AND state = 'TERMINAL' ORDER BY created_at DESC, id DESC LIMIT 1`).get(agentId) as Row | undefined
    if (previous === undefined) fail('RUN_NOT_FOUND', 404, 'The Agent has no terminal Run to retry.')
    this.getAgent(projectId, agentId)
    if (expected !== undefined && (previous.id !== expected.id || previous.revision !== expected.revision)) {
      fail('RUN_STATE_CONFLICT', 409, 'The latest Run changed before retry.')
    }
    if (!this.#retryableFailure(doc(previous))) fail('RUN_NOT_RETRYABLE', 409, 'The latest Run cannot be retried.')
    if (this.#activeRunId(agentId) !== undefined) fail('AGENT_BUSY', 409, 'The Agent already has an active Run.')
    const previousAuthority = storedAuthority(decodeJson(previous.authorization_json))
    assertSameAuthority(previousAuthority, authorization)
    this.#assertPendingAuthority(this.#all('SELECT * FROM pending_messages WHERE agent_id = ?', agentId), previousAuthority)
    const runId = id('run')
    const timestamp = now()
    return this.#write(projectId, refs(['run', runId]), () => {
      const initialStepPending = this.#count('SELECT COUNT(*) AS count FROM pending_messages WHERE agent_id = ?', agentId) === 0 ? 1 : 0
      this.#database.prepare(`INSERT INTO runs(id, agent_id, authorization_json, goal_message_ids_json, initial_step_pending, state, outcome, error_code, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'READY', NULL, NULL, 0, ?, ?)`)
        .run(runId, agentId, previous.authorization_json === null ? null : decodeText(previous.authorization_json), decodeText(previous.goal_message_ids_json), initialStepPending, timestamp, timestamp)
      return this.getRun(projectId, runId)
    })
  }

  claimRun(projectId: string, agentId: string): { readonly run: Document; readonly step: Document; readonly pending: readonly Document[] } | null {
    const ready = this.#database.prepare(`
      SELECT * FROM runs WHERE agent_id = ? AND state = 'READY'
      AND (initial_step_pending = 1 OR EXISTS (SELECT 1 FROM pending_messages WHERE pending_messages.agent_id = runs.agent_id))
      ORDER BY created_at, id LIMIT 1
    `).get(agentId) as Row | undefined
    if (ready === undefined) return null
    const runId = String(ready.id)
    const stepId = id('step')
    const pending = this.#all('SELECT * FROM pending_messages WHERE agent_id = ? ORDER BY ordinal, id', agentId)
    this.#assertPendingAuthority(pending, storedAuthority(decodeJson(ready.authorization_json)))
    const changes = [...refs(['run', runId], ['step', stepId], ['agent', agentId])]
    return this.#write(projectId, changes, () => {
      const timestamp = now()
      const turnGroupId = id('turn')
      this.#insertTurnGroup(turnGroupId, agentId, 'turn', 'OPEN', timestamp)
      changes.push({ type: 'turn_group', id: turnGroupId }, ...this.#appendPendingContext(agentId, turnGroupId, pending, timestamp))
      const goals = strings(decodeJson(ready.goal_message_ids_json))
      const goalMessageIds = [...new Set([...goals, ...pending.map((entry) => String(entry.message_id))])]
      const update = this.#database.prepare(`UPDATE runs SET state = 'RUNNING', goal_message_ids_json = ?, initial_step_pending = 0, revision = revision + 1, updated_at = ? WHERE id = ? AND state = 'READY'`)
        .run(encodeJson(goalMessageIds), timestamp, runId)
      if (update.changes !== 1) fail('RUN_STATE_CONFLICT', 409, 'The Run is no longer ready.')
      const ordinal = this.#nextOrdinal('steps', 'run_id', runId)
      this.#database.prepare(`INSERT INTO steps(id, run_id, turn_group_id, ordinal, state, outcome, error_code, created_at, updated_at) VALUES (?, ?, ?, ?, 'RUNNING', NULL, NULL, ?, ?)`)
        .run(stepId, runId, turnGroupId, ordinal, timestamp, timestamp)
      this.#database.prepare(`UPDATE agents SET state = 'RUNNING', revision = revision + 1, updated_at = ? WHERE id = ?`).run(timestamp, agentId)
      return { run: this.getRun(projectId, runId), step: doc(this.#require('steps', stepId)), pending: pending.map(doc) }
    })
  }

  consumePending(projectId: string, pendingId: string): void {
    const pending = this.#require('pending_messages', pendingId)
    const agentId = String(pending.agent_id)
    this.#write(projectId, refs(['pending_message', pendingId]), () => {
      this.#ownedAgent(agentId, projectId)
      this.#database.prepare('DELETE FROM pending_messages WHERE id = ?').run(pendingId)
    })
  }

  restorePending(projectId: string, pending: Document): Document {
    const pendingId = stringField(pending.id)
    const agentId = stringField(pending.agent_id)
    return this.#write(projectId, refs(['pending_message', pendingId]), () => {
      this.#ownedAgent(agentId, projectId)
      const existing = this.#database.prepare('SELECT * FROM pending_messages WHERE id = ?').get(pendingId) as Row | undefined
      if (existing !== undefined) return doc(existing)
      const rows = this.#all('SELECT id, ordinal FROM pending_messages WHERE agent_id = ? ORDER BY ordinal DESC', agentId)
      const shift = this.#database.prepare('UPDATE pending_messages SET ordinal = ordinal + 1, revision = revision + 1, updated_at = ? WHERE id = ?')
      const timestamp = now()
      for (const row of rows) shift.run(timestamp, row.id)
      this.#database.prepare(`INSERT INTO pending_messages(id, agent_id, message_id, source_agent_id, content, ordinal, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`)
        .run(pendingId, agentId, stringField(pending.message_id), pending.source_agent_id ?? null, encodeText(stringField(pending.content)), Number(pending.revision ?? 0) + 1, stringField(pending.created_at), timestamp)
      return doc(this.#require('pending_messages', pendingId))
    })
  }

  getStep(projectId: string, stepId: string): Document {
    const row = this.#require('steps', stepId)
    const run = this.#require('runs', String(row.run_id))
    this.#ownedAgent(String(run.agent_id), projectId)
    return doc(row)
  }

  listSteps(projectId: string, runId: string, options: PageOptions): Page<Document> {
    this.getRun(projectId, runId)
    return this.#page('SELECT * FROM steps WHERE run_id = ?', [runId], options, 'ordinal DESC, id DESC')
  }

  createAttempt(projectId: string, input: {
    readonly agentId: string
    readonly stepId: string | null
    readonly kind: 'agent' | 'compaction'
    readonly model: string
    readonly profileId: string
    readonly profileVersion: number
    readonly profileDigest: string
    readonly configDigest: string
    readonly contextRevision: number
    readonly request: Json
    readonly preparation: Json
    readonly capabilities: readonly { readonly id: string; readonly schema: Json }[]
  }): Document {
    const attemptId = id('attempt')
    const timestamp = now()
    return this.#write(projectId, refs(['model_attempt', attemptId]), () => {
      const agent = this.#require('agents', input.agentId)
      this.#ownedTask(String(agent.task_id), projectId)
      if (input.stepId !== null) this.getStep(projectId, input.stepId)
      const sequence = this.#count('SELECT COUNT(*) AS count FROM model_attempts WHERE agent_id = ? AND kind = ?', input.agentId, input.kind)
      this.#database.prepare(`INSERT INTO model_attempts(id, agent_id, step_id, kind, sequence, model, state, outcome, profile_id, profile_version, profile_digest, config_digest, context_revision, request_digest, preparation_json, usage_json, error_code, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'PREPARED', NULL, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`)
        .run(attemptId, input.agentId, input.stepId, input.kind, sequence, input.model, input.profileId, input.profileVersion, input.profileDigest, input.configDigest, input.contextRevision, digest(input.request), encodeJson(input.preparation), timestamp, timestamp)
      this.#database.prepare('UPDATE model_attempts SET request_json = ? WHERE id = ?').run(encodeJson(input.request), attemptId)
      const statement = this.#database.prepare('INSERT INTO attempt_capabilities(attempt_id, ordinal, capability_id, schema_json) VALUES (?, ?, ?, ?)')
      input.capabilities.forEach((entry, ordinal) => statement.run(attemptId, ordinal, entry.id, encodeJson(entry.schema)))
      return this.getAttempt(projectId, attemptId)
    })
  }

  getAttempt(projectId: string, attemptId: string): Document {
    const row = this.#require('model_attempts', attemptId)
    this.#ownedAgent(String(row.agent_id), projectId)
    return { ...doc(row), capabilities: this.#all('SELECT ordinal, capability_id, schema_json FROM attempt_capabilities WHERE attempt_id = ? ORDER BY ordinal', attemptId).map(doc) }
  }

  listAttempts(projectId: string, field: 'agent_id' | 'step_id', ownerId: string, options: PageOptions): Page<Document> {
    if (field === 'agent_id') this.getAgent(projectId, ownerId)
    else this.getStep(projectId, ownerId)
    return this.#page(`SELECT * FROM model_attempts WHERE ${field} = ?`, [ownerId], options, 'rowid DESC')
  }

  latestModelAttempt(projectId: string, agentId: string, kind?: 'agent' | 'compaction', model?: string): Document | null {
    this.getAgent(projectId, agentId)
    const row = this.#database.prepare(`SELECT * FROM model_attempts WHERE agent_id = ? AND state != 'PREPARED' ${kind === undefined ? '' : 'AND kind = ?'} ${model === undefined ? '' : 'AND model = ?'} ORDER BY rowid DESC LIMIT 1`)
      .get(agentId, ...(kind === undefined ? [] : [kind]), ...(model === undefined ? [] : [model])) as Row | undefined
    return row === undefined ? null : doc(row)
  }

  /** Latest diagnostics and same-model baseline have different ordering/filter semantics. */
  modelAttemptInputs(projectId: string, agentId: string, model: string): { readonly request: Json; readonly preparation: Json } {
    this.getAgent(projectId, agentId)
    const latest = this.#database.prepare("SELECT preparation_json FROM model_attempts WHERE agent_id = ? AND state != 'PREPARED' ORDER BY rowid DESC LIMIT 1").get(agentId) as Row | undefined
    const baseline = this.#database.prepare("SELECT request_json FROM model_attempts WHERE agent_id = ? AND kind = 'agent' AND model = ? AND state != 'PREPARED' ORDER BY rowid DESC LIMIT 1").get(agentId, model) as Row | undefined
    return { request: baseline === undefined ? null : decodeJson(baseline.request_json), preparation: latest === undefined ? null : decodeJson(latest.preparation_json) }
  }

  cacheUsage(projectId: string, agentId: string): Document {
    this.getAgent(projectId, agentId)
    const row = this.#one(`WITH usage AS MATERIALIZED (SELECT zstd_decode_text(usage_json) AS body FROM model_attempts WHERE agent_id = ?)
      SELECT COUNT(*) AS attempts,
      SUM(CASE WHEN json_type(body, '$.cache_read_tokens') = 'integer' THEN 1 ELSE 0 END) AS reported_attempts,
      SUM(CASE WHEN json_type(body, '$.cache_read_tokens') = 'integer' THEN json_extract(body, '$.input_tokens') ELSE 0 END) AS reported_input_tokens,
      SUM(json_extract(body, '$.cache_read_tokens')) AS cache_read_tokens,
      SUM(json_extract(body, '$.cache_write_tokens')) AS cache_write_tokens,
      SUM(json_extract(body, '$.uncached_input_tokens')) AS uncached_input_tokens
      FROM usage`, agentId)
    const denominator = Number(row.reported_input_tokens ?? 0)
    const latest = this.#database.prepare("SELECT preparation_json FROM model_attempts WHERE agent_id = ? AND state != 'PREPARED' ORDER BY rowid DESC LIMIT 1").get(agentId) as Row | undefined
    const preparation = latest === undefined ? null : decodeJson(latest.preparation_json)
    const plan = isJsonObject(preparation) && isJsonObject(preparation.cache_plan) ? preparation.cache_plan : null
    return { ...doc(row), unknown_attempts: Number(row.attempts) - Number(row.reported_attempts ?? 0),
      reported_hit_ratio: denominator > 0 ? Number(row.cache_read_tokens) / denominator : null,
      latest_attempt_mode: typeof plan?.mode === 'string' ? plan.mode : null,
      latest_attempt_status: typeof plan?.status === 'string' ? plan.status : null,
      latest_attempt_hints_applied: typeof plan?.hintsApplied === 'boolean' ? plan.hintsApplied : null }
  }

  transitionAttempt(projectId: string, attemptId: string, from: string, to: string, outcome: string | null = null, usage: Json | null = null, errorCode: string | null = null, observation: Json | null = null): Document {
    return this.#write(projectId, refs(['model_attempt', attemptId]), () => {
      const current = this.#require('model_attempts', attemptId)
      this.#ownedAgent(String(current.agent_id), projectId)
      const result = this.#database.prepare('UPDATE model_attempts SET state = ?, outcome = ?, usage_json = ?, error_code = ?, updated_at = ? WHERE id = ? AND state = ?')
        .run(to, outcome, usage === null ? null : encodeJson(usage), errorCode, now(), attemptId, from)
      if (result.changes !== 1) fail('ATTEMPT_STATE_CONFLICT', 409, 'The ModelAttempt state changed.')
      if (observation !== null) this.#database.prepare('UPDATE model_attempts SET observation_json = ? WHERE id = ?').run(encodeJson(observation), attemptId)
      return this.getAttempt(projectId, attemptId)
    })
  }

  recordToolOrdinal(projectId: string, attemptId: string, ordinal: number, providerToolId: string | null, complete: boolean): void {
    this.#write(projectId, refs(['model_attempt', attemptId]), () => {
      this.getAttempt(projectId, attemptId)
      this.#database.prepare(`INSERT INTO attempt_tool_ordinals(attempt_id, ordinal, provider_tool_id, complete) VALUES (?, ?, ?, ?) ON CONFLICT(attempt_id, ordinal) DO UPDATE SET provider_tool_id = excluded.provider_tool_id, complete = excluded.complete`)
        .run(attemptId, ordinal, providerToolId, complete ? 1 : 0)
    })
  }

  async waitForEvents<T>(projectIds: readonly string[], read: () => T | undefined, signal: AbortSignal, waitMs?: number): Promise<T | undefined> {
    const error = new Error('Wait elapsed')
    try {
      return await this.#events.waitFor(projectIds, read, signal, waitMs !== undefined && waitMs > 0 ? { ms: waitMs, error } : undefined)
    } catch (cause) {
      if (cause === error) return undefined
      throw cause
    }
  }

  detachCall(projectId: string, callId: string): Document {
    return this.#write(projectId, refs(['call', callId]), () => {
      this.#database.prepare("UPDATE calls SET delivery = 'background', revision = revision + 1 WHERE project_id = ? AND id = ? AND state != 'TERMINAL'")
        .run(projectId, callId)
      return this.getCall(projectId, callId)
    })
  }

  isBackground(projectId: string, call: Document): boolean {
    return call.delivery === 'background' || (typeof call.parent_call_id === 'string' &&
      this.#callRow(projectId, call.parent_call_id).delivery === 'background')
  }

  // A completion must never queue input or start a Run.
  #idleCallEvents(call: Row, changes: EntityRef[]): void {
    if (call.delivery === 'background' && typeof call.agent_id === 'string' && !this.#activeRunId(call.agent_id)) {
      this.#deliverCallEvents(String(call.project_id), call.agent_id, changes)
    }
  }

  terminalById(projectId: string, agentId: string, workspaceId: string, terminalId: string): Document | undefined {
    const row = this.#database.prepare(`SELECT c.id, c.policy, r.terminal_archive_json AS archive_json
      FROM calls c LEFT JOIN results r ON r.call_id = c.id
      WHERE c.project_id = ? AND c.agent_id = ? AND c.workspace_id = ? AND c.terminal_id = ?`)
      .get(projectId, agentId, workspaceId, terminalId) as Row | undefined
    return row ? doc(row) : undefined
  }

  terminalArchiveTarget(projectId: string, agentId: string, callId: string): Document | undefined {
    const row = this.#database.prepare(`SELECT c.terminal_id, c.input_json, r.id AS result_id, r.terminal_archive_json AS archive_json
      FROM calls c JOIN results r ON r.call_id = c.id
      WHERE c.project_id = ? AND c.agent_id = ? AND c.id = ? AND c.capability_id = 'terminal_command_run'`)
      .get(projectId, agentId, callId) as Row | undefined
    if (!row) return
    const command = jsonRecord(decodeJson(row.input_json))?.command
    if (typeof command === 'string') return { ...doc(row), command }
  }

  markArchivedTerminalRead(projectId: string, agentId: string, callId: string, start: number, end: number): void {
    const target = this.terminalArchiveTarget(projectId, agentId, callId)
    const archive = jsonRecord(target?.archive)
    if (!target || !archive || archive.running || typeof archive.unread_offset !== 'number') return
    const intervals = (Array.isArray(archive.read_ranges) ? archive.read_ranges as number[][] : [])
    let cursor = archive.unread_offset
    const pending: number[][] = []
    for (const pair of [...intervals, [start, end]].sort((a, b) => Number(a[0]) - Number(b[0]))) {
      const lower = Number(pair[0]), upper = Number(pair[1])
      if (lower <= cursor) cursor = Math.max(cursor, upper)
      else pending.push(pair)
    }
    const resultId = stringField(target.result_id)
    this.#write(projectId, [...refs(['result', resultId])], () => {
      this.#database.prepare('UPDATE results SET terminal_archive_json = ? WHERE id = ?')
        .run(encodeJson({ ...archive, unread_offset: cursor, read_ranges: pending }), resultId)
    })
  }

  archiveTerminal(projectId: string, agentId: string, callId: string, summary: Document, artifacts: readonly string[]): boolean {
    const target = this.terminalArchiveTarget(projectId, agentId, callId)
    if (!target || target.terminal_id !== summary.terminal_id || jsonRecord(target.archive)?.running === false) return false
    const resultId = stringField(target.result_id)
    const changes = [...refs(['result', resultId], ['call', callId])]
    const done = !summary.running
    this.#write(projectId, changes, () => {
      const link = this.#database.prepare('INSERT OR IGNORE INTO result_artifacts(result_id, artifact_id) VALUES (?, ?)')
      for (const artifactId of artifacts) {
        this.getArtifact(projectId, artifactId)
        link.run(resultId, artifactId)
      }
      this.#database.prepare('UPDATE results SET terminal_archive_json = ?, archive_pending = ?, capture = ? WHERE id = ?')
        .run(encodeJson({ ...summary, command: tokenSlice(stringField(target.command), 256, false) }),
          done ? 1 : 0, done ? 'complete' : 'partial', resultId)
      if (done && !this.#activeRunId(agentId)) this.#deliverCallEvents(projectId, agentId, changes)
    })
    return true
  }

  deliverCallEvents(projectId: string, agentId: string): void {
    this.#deliverCallEvents(projectId, agentId)
  }

  #deliverCallEvents(projectId: string, agentId: string, changes?: EntityRef[]): void {
    const rows = this.#all(`SELECT c.id, c.capability_id, c.outcome, r.id AS result_id, r.content_json, r.error_code, r.error_message, r.terminal_archive_json, r.archive_pending
      FROM calls c JOIN results r ON r.call_id = c.id WHERE c.agent_id = ? AND c.project_id = ?
      AND (r.archive_pending = 1 OR c.delivery = 'background' OR (c.delivery = 'foreground' AND c.outcome IN ('interrupted','cancelled')))
      ORDER BY r.created_at, r.rowid`, agentId, projectId)
    if (!rows.length) return
    const events = rows.map(row => {
      const result = this.resultDocument(projectId, String(row.result_id))
      const summary = row.archive_pending === 1 ? jsonRecord(decodeJson(row.terminal_archive_json)) : undefined
      const content = summary ? { terminal_id: summary.terminal_id, command: summary.command, exit_code: summary.exit_code,
        signal: summary.signal, total_bytes: summary.total_bytes, duration_ms: summary.duration_ms } : decodeJson(row.content_json)
      const body = typeof content === 'string' ? content : JSON.stringify(content)
      const tokens = estimateTokens(body).expected
      return { call_id: row.id, capability_id: row.capability_id, outcome: row.outcome, result_id: row.result_id,
        artifact_ids: result.artifact_ids, error_code: row.error_code, error_message: row.error_message === null ? null : decodeText(row.error_message),
        ...(tokens <= 2000 ? { content } : { preview: tokenSlice(body, 256, false), estimated_tokens: tokens, size_bytes: Buffer.byteLength(body) }) }
    })
    const ids = { messageId: id('message'), contextId: id('context'), turnGroupId: id('turn') }
    const entries = refs(['agent', agentId], ['context_item', ids.contextId])
    const insert = (): void => {
      this.#insertContextMessage(agentId, 'user', JSON.stringify({ tool_events: events }), ids, now(), 'ledger',
        { tool_result_ids: rows.map(row => String(row.result_id)) })
      for (const row of rows) {
        if (row.archive_pending === 1) this.#database.prepare('UPDATE results SET archive_pending = 0 WHERE id = ?').run(row.result_id)
        this.#database.prepare("UPDATE calls SET delivery = 'notified' WHERE id = ?").run(row.id)
      }
    }
    if (!changes) return this.#write(projectId, entries, insert)
    changes.push(...entries)
    insert()
  }

  createPartition(projectId: string, stepId: string, mode: 'parallel' | 'serial'): Document {
    const partitionId = id('partition')
    return this.#write(projectId, refs(['call_partition', partitionId]), () => {
      this.getStep(projectId, stepId)
      const ordinal = this.#nextOrdinal('call_partitions', 'step_id', stepId)
      this.#database.prepare('INSERT INTO call_partitions(id, step_id, ordinal, mode, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(partitionId, stepId, ordinal, mode, now())
      return doc(this.#require('call_partitions', partitionId))
    })
  }

  listPartitions(projectId: string, stepId: string, options: PageOptions): Page<Document> {
    this.getStep(projectId, stepId)
    return this.#page('SELECT * FROM call_partitions WHERE step_id = ?', [stepId], options, 'ordinal ASC, id ASC')
  }

  createCall(projectId: string, input: {
    readonly workspaceId: string
    readonly agentId: string
    readonly stepId?: string
    readonly attemptId?: string
    readonly partitionId?: string
    readonly parentCallId?: string
    readonly source: 'user' | 'llm' | 'program'
    readonly capabilityId: string
    readonly providerCallId?: string
    readonly callOrdinal?: number
    readonly arguments: Json
    readonly prompt?: Json
    readonly effect: string
    readonly policy?: string
    readonly state: 'WAITING' | 'QUEUED'
    readonly waitReason?: string
    readonly autoReviewPassed?: boolean
    readonly ingress?: IngressCommand
    readonly authorization?: RunAuthority
  }): Document {
    const replay = input.ingress === undefined ? null : this.#ingressReplay(input.ingress)
    if (replay !== null) return replay
    const callId = id('call')
    const timestamp = now()
    return this.#write(projectId, refs(['call', callId]), () => {
      this.getWorkspace(projectId, input.workspaceId)
      if (!input.agentId) fail('AGENT_REQUIRED', 400, 'A Call requires an Agent.')
      if (this.isSideQuestion(projectId, input.agentId)) fail('SIDE_QUESTION_TOOL_FORBIDDEN', 403, 'Side questions cannot create Calls.')
      if (input.stepId !== undefined) {
        const step = this.getStep(projectId, input.stepId)
        const run = this.getRun(projectId, stringField(step.run_id))
        if (run.agent_id !== input.agentId) fail('CALL_AGENT_INVALID', 409, 'The Call must belong to its Step’s Agent.')
      }
      if (input.attemptId !== undefined && this.getAttempt(projectId, input.attemptId).agent_id !== input.agentId) {
        fail('CALL_AGENT_INVALID', 409, 'The Call must belong to its model attempt’s Agent.')
      }
      if (input.parentCallId !== undefined && this.#callRow(projectId, input.parentCallId).agent_id !== input.agentId) {
        fail('CALL_AGENT_INVALID', 409, 'The Call must belong to its parent’s Agent.')
      }
      const inherited = input.parentCallId !== undefined ? this.callAuthority(projectId, input.parentCallId)
        : input.stepId !== undefined ? this.stepAuthority(projectId, input.stepId) : undefined
      const authorization = inheritAuthority(inherited, input.authorization ?? input.ingress?.authorization)
      this.#database.prepare(`INSERT INTO calls(id, project_id, workspace_id, agent_id, step_id, attempt_id, partition_id, parent_call_id, source, capability_id, provider_call_id, call_ordinal, input_json, continuation_json, effect, policy, state, wait_reason, outcome, outcome_unknown, auto_review_passed, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, 0, ?, ?)`)
        .run(callId, projectId, input.workspaceId, input.agentId, input.stepId ?? null, input.attemptId ?? null, input.partitionId ?? null, input.parentCallId ?? null, input.source, input.capabilityId, input.providerCallId ?? null, input.callOrdinal ?? null, encodeJson(input.arguments), encodeJson(input.prompt === undefined ? {} : { prompt: input.prompt }), input.effect, input.policy ?? null, input.state, input.waitReason ?? null, input.autoReviewPassed === undefined ? null : input.autoReviewPassed ? 1 : 0, timestamp, timestamp)
      // Reserve the terminal before queueing so even an immediate receipt identifies it.
      const terminalId = input.capabilityId === 'terminal_command_run' ? id('terminal') : null
      this.#database.prepare('UPDATE calls SET authorization_json = ?, terminal_id = ? WHERE id = ?')
        .run(encodeJson(authorityJson(authorization)), terminalId, callId)
      const call = this.getCall(projectId, callId)
      if (input.ingress !== undefined) this.#recordIngress(projectId, input.ingress, call)
      return call
    })
  }

  /**
   * The stored Call row plus its Result, as the Runtime reads it: flat, physical column names,
   * `state` and `outcome` separate. Every scheduling and dispatch path in `src/runtime` switches on
   * this shape, so it is deliberately not the documented wire shape -- see `callDetail` and
   * `callSummary` for those.
   */
  getCall(projectId: string, callId: string): Document {
    const call = this.#callRow(projectId, callId)
    const result = this.#database.prepare('SELECT * FROM results WHERE call_id = ?').get(callId) as Row | undefined
    return { ...call, result: result === undefined ? null : doc(result) }
  }

  #callRow(projectId: string, callId: string): Document {
    const row = this.#require('calls', callId)
    owned(row, 'project_id', projectId)
    return doc(row)
  }

  /** 02A `CallSummary` for one Call. */
  callSummary(projectId: string, callId: string): Document {
    const call = this.#callRow(projectId, callId)
    return this.#callSummaries([call])[0] ?? call
  }

  /**
   * 02A `CallDetail`. `concurrency` is absent rather than invented: resource claims live only in the
   * in-process scheduler (`runtime/scheduler.ts`) and are never persisted, so the Store cannot say
   * whether a Call was judged concurrency-safe. Reporting `{ safe: true, claims: [] }` would be a
   * claim no code made.
   */
  callDetail(projectId: string, callId: string): Document {
    const call = this.#callRow(projectId, callId)
    const result = this.#database.prepare('SELECT id FROM results WHERE call_id = ?').get(callId) as Row | undefined
    const summary = this.#callSummaries([call])[0] ?? {}
    return {
      id: call.id ?? null,
      call_id: call.id ?? null,
      summary,
      provider_call_id: call.provider_call_id ?? null,
      arguments: call.input ?? null,
      user_prompt: summary.user_prompt ?? null,
      result_id: result === undefined ? null : String(result.id),
      agent_id: call.agent_id ?? null
    }
  }

  /**
   * 02A `CallSummary`. The stored row uses physical column names and splits the lifecycle across
   * `state`, `wait_reason` and `outcome`; the documented Summary renames `effect`/`policy` to
   * `effect_scope`/`policy_value` and adds `legacy_state` as the single projection older clients
   * switch on. `arguments` is deliberately not here -- it belongs to `CallDetail`, and a page of a
   * hundred Calls carrying every argument object is payload nothing listing them reads.
   *
   * `requested_capability` and `capability_id` are one column: nothing records a
   * requested-but-unresolved Capability, so both project the stored value instead of one of them
   * guessing. `yielded_at` has no column at all, so it stays null and `legacy_state` never reports
   * `YIELDED`.
   */
  #callSummary(call: Document, partition: Document | null, result: Document | null): Document {
    const capability = call.capability_id ?? null
    return {
      id: call.id ?? null,
      call_id: call.id ?? null,
      project_id: call.project_id ?? null,
      source: call.source ?? null,
      workspace_id: call.workspace_id ?? null,
      agent_id: call.agent_id ?? null,
      step_id: call.step_id ?? null,
      attempt_id: call.attempt_id ?? null,
      partition_id: call.partition_id ?? null,
      partition_ordinal: partition?.ordinal ?? null,
      partition_kind: partition?.mode ?? null,
      call_ordinal: call.call_ordinal ?? null,
      requested_capability: capability,
      capability_id: capability,
      policy_value: call.policy ?? null,
      effect_scope: call.effect ?? null,
      parent_call_id: call.parent_call_id ?? null,
      state: call.state ?? null,
      wait_reason: call.wait_reason ?? null,
      legacy_state: legacyCallState(call),
      auto_review_passed: call.auto_review_passed ?? null,
      auto_review: call.auto_review ?? null,
      user_prompt: jsonRecord(jsonRecord(call.continuation)?.prompt),
      outcome: call.outcome ?? null,
      outcome_unknown: call.outcome_unknown === true,
      yielded_at: null,
      error_code: result?.error_code ?? null,
      revision: call.revision ?? null,
      created_at: call.created_at ?? null,
      updated_at: call.updated_at ?? null
    }
  }

  /**
   * Two queries for a whole page rather than two per Call: `partition_ordinal`/`partition_kind` live
   * on `call_partitions` and `error_code` on `results`, and both are documented `CallSummary` fields.
   */
  #callSummaries(calls: readonly Document[]): readonly Document[] {
    const partitions = this.#byId('call_partitions', 'id', ids(calls, 'partition_id'))
    const results = this.#byId('results', 'call_id', ids(calls, 'id'))
    return calls.map((call) => this.#callSummary(
      call,
      typeof call.partition_id === 'string' ? partitions.get(call.partition_id) ?? null : null,
      typeof call.id === 'string' ? results.get(call.id) ?? null : null
    ))
  }

  #byId(table: string, column: string, keys: readonly string[]): ReadonlyMap<string, Document> {
    if (keys.length === 0) return new Map()
    const rows = this.#all(`SELECT * FROM ${table} WHERE ${column} IN (${keys.map(() => '?').join(', ')})`, ...keys)
    return new Map(rows.map((row) => [String(row[column]), doc(row)]))
  }

  listCalls(projectId: string, options: PageOptions, filters: { readonly stepId?: string; readonly state?: string } = {}): Page<Document> {
    this.getProject(projectId)
    const clauses = ['project_id = ?']
    const parameters: unknown[] = [projectId]
    if (filters.stepId !== undefined) {
      clauses.push('step_id = ?')
      parameters.push(filters.stepId)
    }
    if (filters.state !== undefined) {
      clauses.push('state = ?')
      parameters.push(filters.state)
    }
    const page = this.#page(`SELECT * FROM calls WHERE ${clauses.join(' AND ')}`, parameters, options)
    return { ...page, items: this.#callSummaries(page.items) }
  }

  activeCallIds(projectId: string, agentId: string): readonly string[] {
    this.getAgent(projectId, agentId)
    return this.#all(`SELECT id FROM calls WHERE project_id = ? AND agent_id = ? AND state != 'TERMINAL' ORDER BY created_at`, projectId, agentId)
      .map((row) => String(row.id))
  }

  hasActiveRuntimeObjects(projectId: string): boolean {
    this.getProject(projectId)
    return this.#count(`SELECT COUNT(*) AS count FROM runs r JOIN agents a ON a.id = r.agent_id JOIN tasks t ON t.id = a.task_id WHERE t.project_id = ? AND r.state != 'TERMINAL'`, projectId) > 0
      || this.#count(`SELECT COUNT(*) AS count FROM calls WHERE project_id = ? AND state != 'TERMINAL'`, projectId) > 0
  }

  decideCall(projectId: string, callId: string, decision: 'approve' | 'reject' | 'cancel', expectedRevision?: number): { readonly call: Document; readonly result: Document | null } {
    const changes = [...refs(['call', callId])]
    return this.#write(projectId, changes, () => {
      const current = this.#require('calls', callId)
      owned(current, 'project_id', projectId)
      if (expectedRevision !== undefined) this.#expect(current, expectedRevision)
      const state = String(current.state)
      if (decision !== 'cancel') {
        const prompt = jsonRecord(jsonRecord(doc(current).continuation)?.prompt)
        if (state !== 'WAITING' || current.wait_reason !== 'user_input' || prompt?.kind !== 'policy_approval') {
          fail('CALL_STATE_CONFLICT', 409, 'The Call is not waiting for a policy decision.')
        }
      }
      if (decision === 'approve') {
        this.#database.prepare(`UPDATE calls SET state = 'QUEUED', wait_reason = NULL, continuation_json = zstd_encode_text('{}'), revision = revision + 1, updated_at = ? WHERE id = ?`).run(now(), callId)
        return { call: this.getCall(projectId, callId), result: null }
      }
      if (state === 'TERMINAL') fail('CALL_STATE_CONFLICT', 409, 'The Call is already terminal.')
      const resultId = id('result')
      const timestamp = now()
      this.#database.prepare(`UPDATE calls SET state = 'TERMINAL', wait_reason = NULL, outcome = 'cancelled', outcome_unknown = CASE WHEN state = 'RUNNING' THEN 1 ELSE 0 END, revision = revision + 1, updated_at = ? WHERE id = ?`)
        .run(timestamp, callId)
      this.#database.prepare(`INSERT INTO results(id, call_id, outcome, content_json, error_code, error_message, created_at) VALUES (?, ?, ?, zstd_encode_text('{}'), ?, ?, ?)`)
        .run(resultId, callId, 'cancelled', decision === 'reject' ? 'CALL_REJECTED' : 'CALL_CANCELLED', encodeText(decision === 'reject' ? 'The user rejected the Call.' : 'The user cancelled the Call.'), timestamp)
      this.#idleCallEvents(current, changes)
      return { call: this.getCall(projectId, callId), result: doc(this.#require('results', resultId)) }
    })
  }

  answerCall(projectId: string, callId: string, expectedRevision: number, answer: Json): { readonly call: Document; readonly result: Document | null } {
    const changes = [...refs(['call', callId])]
    return this.#write(projectId, changes, () => {
      const current = this.#require('calls', callId)
      owned(current, 'project_id', projectId)
      this.#expect(current, expectedRevision)
      if (current.state !== 'WAITING' || current.wait_reason !== 'user_input') fail('CALL_STATE_CONFLICT', 409, 'The Call is not waiting for user input.')
      const continuation = jsonRecord(doc(current).continuation)
      const prompt = continuation?.prompt
      validateAnswer(jsonRecord(prompt), answer)
      if (jsonRecord(prompt)?.kind === 'policy_approval' && policyAnswer(answer) === 'reject') {
        const resultId = id('result')
        const timestamp = now()
        this.#database.prepare(`UPDATE calls SET state = 'TERMINAL', wait_reason = NULL, outcome = 'cancelled', revision = revision + 1, updated_at = ? WHERE id = ?`).run(timestamp, callId)
        this.#database.prepare(`INSERT INTO results(id, call_id, outcome, content_json, error_code, error_message, created_at) VALUES (?, ?, 'cancelled', zstd_encode_text('{}'), 'CALL_REJECTED', zstd_encode_text('The user rejected the Call.'), ?)`)
          .run(resultId, callId, timestamp)
        this.#idleCallEvents(current, changes)
        return { call: this.getCall(projectId, callId), result: doc(this.#require('results', resultId)) }
      }
      const nextContinuation = jsonRecord(prompt)?.kind === 'policy_approval' ? {} : { ...continuation, answer }
      this.#database.prepare(`UPDATE calls SET continuation_json = ?, state = 'QUEUED', wait_reason = NULL, revision = revision + 1, updated_at = ? WHERE id = ?`)
        .run(encodeJson(nextContinuation), now(), callId)
      return { call: this.getCall(projectId, callId), result: null }
    })
  }

  reviewCall(projectId: string, callId: string, review: AutoReviewResult): Document {
    return this.#write(projectId, refs(['call', callId]), () => {
      const current = this.#require('calls', callId)
      owned(current, 'project_id', projectId)
      if (current.state !== 'WAITING' || current.wait_reason !== 'policy_review') fail('CALL_STATE_CONFLICT', 409, 'The Call is not waiting for policy review.')
      const approved = review.status === 'reviewed' && review.outcome === 'allow'
      this.#database.prepare(`UPDATE calls SET continuation_json = ?, state = ?, wait_reason = ?, auto_review_passed = ?, auto_review_json = ?, revision = revision + 1, updated_at = ? WHERE id = ?`)
        .run(approved ? encodeJson({}) : encodeJson({ prompt: policyPrompt(String(current.capability_id), review.rationale) }), approved ? 'QUEUED' : 'WAITING', approved ? null : 'user_input', review.status === 'failed' ? null : approved ? 1 : 0, encodeJson(review), now(), callId)
      return this.getCall(projectId, callId)
    })
  }

  autoReviewContext(projectId: string, agentId: string): ReviewContext {
    const agent = this.getAgent(projectId, agentId)
    const authorization: Document[] = []
    let ancestor: Document | null = agent
    while (ancestor !== null) {
      // Read original messages, including compacted ones. Copied/delegated text and deleted
      // pending messages must not turn into user permission merely because their role is user.
      authorization.push(...this.#all(`SELECT m.id, m.agent_id, m.content, m.created_at, m.rowid AS sequence,
        COALESCE(json_extract(zstd_decode_text(m.metadata_json), '$.ingress_origin'), 'unknown') AS ingress_origin
        FROM messages m WHERE m.agent_id = ? AND m.role = 'user' AND m.source_agent_id IS NULL
        AND (m.metadata_json IS NULL OR json_extract(zstd_decode_text(m.metadata_json), '$.ingress_origin') = 'user')
        AND (EXISTS (SELECT 1 FROM pending_messages p WHERE p.message_id = m.id)
          OR EXISTS (SELECT 1 FROM context_items ci JOIN context_turn_groups g ON g.id = ci.turn_group_id
            WHERE ci.source_id = m.id AND ci.kind = 'message' AND g.state != 'ABORTED'))
        ORDER BY m.rowid`, stringField(ancestor.id)).map(doc))
      ancestor = typeof ancestor.parent_agent_id === 'string' ? this.getAgent(projectId, ancestor.parent_agent_id) : null
    }
    authorization.sort((a, b) => Number(a.sequence) - Number(b.sequence))
    const evidence = this.#all(`SELECT ci.role, ci.kind, ci.tool_name,
      substr(zstd_decode_text(ci.content), 1, 1000) AS excerpt, CASE WHEN length(zstd_decode_text(ci.content)) > 1000 THEN 1 ELSE 0 END AS truncated
      FROM context_items ci JOIN context_turn_groups g ON g.id = ci.turn_group_id
      WHERE ci.agent_id = ? AND ci.visible = 1 AND g.state != 'ABORTED'
      ORDER BY ci.ordinal DESC LIMIT 12`, agentId).map(doc).reverse()
    return { authorization, workspacePaths: this.projectWorkspacePaths(projectId, stringField(this.defaultWorkspace(projectId).id)), evidence }
  }

  consumePendingForStep(projectId: string, stepId: string): readonly Document[] {
    const step = this.getStep(projectId, stepId)
    const run = this.getRun(projectId, stringField(step.run_id))
    const agentId = stringField(run.agent_id)
    const pending = this.#all('SELECT * FROM pending_messages WHERE agent_id = ? ORDER BY ordinal, id', agentId)
    if (pending.length === 0) return []
    this.#assertPendingAuthority(pending, this.runAuthority(projectId, stringField(run.id)))
    const changes = [...refs(['agent', agentId], ['run', stringField(run.id)], ...pending.map(entry => ['pending_message', String(entry.id)] as const))]
    return this.#write(projectId, changes, () => {
      if (step.state === 'TERMINAL' || run.state === 'TERMINAL') fail('RUN_STATE_CONFLICT', 409, 'The Run no longer accepts pending input.')
      this.#assertContext(agentId, false)
      const timestamp = now()
      changes.push(...this.#appendPendingContext(agentId, stringField(step.turn_group_id), pending, timestamp))
      const goals = [...new Set([...strings(run.goal_message_ids ?? []), ...pending.map(entry => String(entry.message_id))])]
      this.#database.prepare('UPDATE runs SET goal_message_ids_json = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(encodeJson(goals), timestamp, run.id)
      const remove = this.#database.prepare('DELETE FROM pending_messages WHERE id = ?')
      for (const entry of pending) remove.run(entry.id)
      return pending.map(doc)
    })
  }

  #appendPendingContext(agentId: string, turnGroupId: string, pending: readonly Row[], timestamp: string): readonly EntityRef[] {
    const changes: EntityRef[] = []
    for (const entry of pending) {
      const item = this.#database.prepare(`SELECT * FROM context_items WHERE agent_id = ? AND kind = 'message' AND source_id = ?`).get(agentId, entry.message_id) as Row | undefined
      // claimRun has already placed its initial batch in this group and queue order.
      if (item?.turn_group_id === turnGroupId) continue
      const contextId = item === undefined ? id('context') : String(item.id)
      const ordinal = this.#nextOrdinal('context_items', 'agent_id', agentId)
      const groupOrdinal = this.#nextOrdinal('context_items', 'turn_group_id', turnGroupId)
      if (item === undefined) {
        const message = this.#require('messages', String(entry.message_id))
        this.#database.prepare(`INSERT INTO context_items(id, agent_id, turn_group_id, turn_group_ordinal, kind, source_id, role, content, ordinal, visible, locked, revision, created_at, updated_at, metadata_json) VALUES (?, ?, ?, ?, 'message', ?, 'user', ?, ?, 1, 0, 0, ?, ?, ?)`)
          .run(contextId, agentId, turnGroupId, groupOrdinal, entry.message_id, decodeText(entry.content), ordinal, timestamp, timestamp, message.metadata_json === null ? null : decodeText(message.metadata_json))
      } else {
        this.#database.prepare('UPDATE context_items SET turn_group_id = ?, turn_group_ordinal = ?, ordinal = ?, visible = 1, revision = revision + 1, updated_at = ? WHERE id = ?')
          .run(turnGroupId, groupOrdinal, ordinal, timestamp, item.id)
        if (this.#count('SELECT COUNT(*) AS count FROM context_items WHERE turn_group_id = ?', item.turn_group_id) === 0) {
          this.#database.prepare('DELETE FROM context_turn_groups WHERE id = ? AND NOT EXISTS (SELECT 1 FROM steps WHERE turn_group_id = ?)').run(item.turn_group_id, item.turn_group_id)
          changes.push({ type: 'turn_group', id: String(item.turn_group_id) })
        }
      }
      changes.push({ type: 'context_item', id: contextId })
    }
    if (changes.length > 0) this.#touchContext(agentId)
    return changes
  }

  interruptCall(projectId: string, callId: string, errorCode: string, message: string): Document {
    const changes: EntityRef[] = []
    return this.#write(projectId, changes, () => {
      const call = this.#require('calls', callId)
      owned(call, 'project_id', projectId)
      changes.push(...this.#interruptCall(call, errorCode, message, now()))
      return this.getCall(projectId, callId)
    })
  }

  interruptProjectCalls(projectId: string): void {
    const changes: EntityRef[] = []
    this.#write(projectId, changes, () => {
      for (const call of this.#all("SELECT * FROM calls WHERE project_id = ? AND state != 'TERMINAL'", projectId)) {
        changes.push(...this.#interruptCall(call, 'PROCESS_INTERRUPTED', 'The runtime stopped; this Call will not be resumed.', now()))
      }
    })
  }

  #interruptCall(call: Row, errorCode: string, message: string, timestamp: string): readonly EntityRef[] {
    if (call.state === 'TERMINAL') return []
    const running = call.state === 'RUNNING'
    const outcome = errorCode === 'CALL_CANCELLED' || !running ? 'cancelled' : 'interrupted'
    const detail = running ? `${message} External side effects may already have occurred.` : message
    this.#database.prepare("UPDATE calls SET state = 'TERMINAL', wait_reason = NULL, outcome = ?, outcome_unknown = ?, revision = revision + 1, updated_at = ? WHERE id = ?")
      .run(outcome, running ? 1 : 0, timestamp, call.id)
    const resultId = id('result')
    this.#database.prepare('INSERT OR IGNORE INTO results(id, call_id, outcome, content_json, error_code, error_message, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(resultId, call.id, outcome, encodeJson({ error_code: errorCode, error_message: detail, outcome_unknown: running }), errorCode, encodeText(detail), timestamp)
    const changes = [...refs(['call', String(call.id)], ['result', resultId])]
    this.#idleCallEvents(call, changes)
    return changes
  }

  callAdmission(projectId: string, callId: string): 'ready' | 'blocked' | 'inactive' {
    return this.#callAdmission(projectId, this.#callRow(projectId, callId))
  }

  #callAdmission(projectId: string, call: Document): 'ready' | 'blocked' | 'inactive' {
    if (call.state !== 'QUEUED') return 'inactive'
    if (typeof call.parent_call_id === 'string') {
      const parent = this.#callRow(projectId, call.parent_call_id)
      if (parent.state !== 'RUNNING' && call.delivery !== 'background') fail('CALL_PARENT_INACTIVE', 409, 'The parent Call is no longer running.')
      if (call.source !== 'program' || parent.capability_id !== 'programmatic_tool_run' ||
        typeof call.agent_id !== 'string' || typeof call.step_id !== 'string' || typeof call.attempt_id !== 'string' ||
        parent.agent_id !== call.agent_id || parent.step_id !== call.step_id || parent.attempt_id !== call.attempt_id) {
        fail('CALL_PARENT_INVALID', 409, 'The nested Call does not belong to its program parent.')
      }
      const frozen = this.#database.prepare('SELECT 1 FROM attempt_capabilities WHERE attempt_id = ? AND capability_id = ?')
        .get(call.attempt_id, call.capability_id)
      if (frozen === undefined) fail('CAPABILITY_NOT_LOADED', 403, 'The nested Capability is outside the frozen model attempt.')
      const selected = jsonRecord(parent.input)?.capabilityIds
      if (Array.isArray(selected) && !selected.includes(call.capability_id ?? null)) {
        fail('CAPABILITY_NOT_LOADED', 403, 'The nested Capability is outside the parent program selection.')
      }
      // Program dependencies are inside the parent; its unfinished top-level batch cannot gate a child.
      return 'ready'
    }
    if (typeof call.partition_id !== 'string') return 'ready'
    const partition = this.#require('call_partitions', call.partition_id)
    if (partition.step_id !== call.step_id) fail('CALL_PARTITION_INVALID', 409, 'The Call does not belong to its partition Step.')
    const predecessor = this.#database.prepare(`SELECT 1 FROM calls c JOIN call_partitions p ON p.id = c.partition_id
      WHERE p.step_id = ? AND p.ordinal < ? AND c.parent_call_id IS NULL
      AND c.attempt_id IS ? AND c.delivery = 'foreground' AND c.state != 'TERMINAL' LIMIT 1`)
      .get(partition.step_id, partition.ordinal, call.attempt_id ?? null)
    return predecessor === undefined ? 'ready' : 'blocked'
  }

  startCall(projectId: string, callId: string, validate?: (call: Document) => void): Document {
    return this.#write(projectId, refs(['call', callId]), () => {
      const call = this.#callRow(projectId, callId)
      const admission = this.#callAdmission(projectId, call)
      if (admission === 'blocked') fail('CALL_BLOCKED', 409, 'An earlier top-level partition has not finished.')
      if (admission === 'inactive') fail('CALL_STATE_CONFLICT', 409, 'The Call is not queued.')
      validate?.(call)
      const result = this.#database.prepare(`UPDATE calls SET state = 'RUNNING', revision = revision + 1, updated_at = ? WHERE id = ? AND state = 'QUEUED'`).run(now(), callId)
      if (result.changes !== 1) fail('CALL_STATE_CONFLICT', 409, 'The Call is not queued.')
      return this.getCall(projectId, callId)
    })
  }

  failQueuedCall(projectId: string, callId: string, errorCode: string, errorMessage: string | null, content: Json = {}): { readonly call: Document; readonly result: Document } {
    const resultId = id('result')
    const timestamp = now()
    const changes = [...refs(['call', callId], ['result', resultId])]
    return this.#write(projectId, changes, () => {
      const call = this.#callRow(projectId, callId)
      const update = this.#database.prepare(`UPDATE calls SET state = 'TERMINAL', outcome = 'failed', wait_reason = NULL,
        outcome_unknown = 0, revision = revision + 1, updated_at = ? WHERE id = ? AND state = 'QUEUED'`).run(timestamp, callId)
      if (update.changes !== 1) fail('CALL_STATE_CONFLICT', 409, 'Only a queued Call can fail without executing.')
      this.#database.prepare(`INSERT INTO results(id, call_id, outcome, content_json, error_code, error_message, created_at)
        VALUES (?, ?, 'failed', ?, ?, ?, ?)`).run(resultId, callId, encodeJson(content), errorCode, errorMessage === null ? null : encodeText(errorMessage), timestamp)
      this.#idleCallEvents(call, changes)
      return { call: this.getCall(projectId, callId), result: doc(this.#require('results', resultId)) }
    })
  }

  waitCall(projectId: string, callId: string, prompt: Json): Document {
    return this.#write(projectId, refs(['call', callId]), () => {
      const current = this.#require('calls', callId)
      owned(current, 'project_id', projectId)
      if (current.state !== 'RUNNING') fail('CALL_STATE_CONFLICT', 409, 'Only a running Call can request user input.')
      this.#database.prepare(`UPDATE calls SET state = 'WAITING', wait_reason = 'user_input', continuation_json = ?, revision = revision + 1, updated_at = ? WHERE id = ?`)
        .run(encodeJson({ prompt }), now(), callId)
      return this.getCall(projectId, callId)
    })
  }

  completeCall(projectId: string, callId: string, outcome: string, content: Json, errorCode: string | null = null, errorMessage: string | null = null, artifacts: readonly string[] = [], truncated = false, capture: 'complete' | 'partial' | 'unknown' = 'unknown', stored: 'full' | 'unknown' = 'unknown'): { readonly call: Document; readonly result: Document } {
    const resultId = id('result')
    const timestamp = now()
    const changes = [...refs(['call', callId], ['result', resultId])]
    return this.#write(projectId, changes, () => {
      const call = this.#callRow(projectId, callId)
      const update = this.#database.prepare(`UPDATE calls SET state = 'TERMINAL', outcome = ?, outcome_unknown = 0, revision = revision + 1, updated_at = ? WHERE id = ? AND state = 'RUNNING'`)
        .run(outcome, timestamp, callId)
      if (update.changes !== 1) fail('CALL_STATE_CONFLICT', 409, 'The Call is not running.')
      this.#database.prepare(`INSERT INTO results(id, call_id, outcome, content_json, truncated, error_code, error_message, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(resultId, callId, outcome, encodeJson(content), truncated ? 1 : 0, errorCode, errorMessage === null ? null : encodeText(errorMessage), timestamp)
      this.#database.prepare('UPDATE results SET capture = ?, stored = ? WHERE id = ?').run(capture, stored, resultId)
      const link = this.#database.prepare('INSERT INTO result_artifacts(result_id, artifact_id) VALUES (?, ?)')
      for (const artifactId of artifacts) link.run(resultId, artifactId)
      this.#idleCallEvents(call, changes)
      return { call: this.getCall(projectId, callId), result: doc(this.#require('results', resultId)) }
    })
  }

  /**
   * The stored Result plus its full Artifact rows, as `includeResult` reads it when it copies a
   * Result into a Context. Not the wire shape -- see `resultDocument`.
   */
  getResult(projectId: string, resultId: string): Document {
    const row = this.#require('results', resultId)
    const call = this.#require('calls', String(row.call_id))
    owned(call, 'project_id', projectId)
    const artifacts = this.#all(`SELECT a.* FROM artifacts a JOIN result_artifacts ra ON ra.artifact_id = a.id WHERE ra.result_id = ? ORDER BY ra.rowid`, resultId).map(doc)
    return { ...doc(row), artifacts }
  }

  /**
   * 02A `ResultDocument`. One `content_json` column becomes `text` or `structured` according to its
   * JSON type. Short results retain their original type; long non-PTC results carry a text preview
   * and full-body Artifact. Earlier results may have null content with only an Artifact reference.
   * Clients reading the full large Result use `artifact_ids` and ART-01.
   *
   * `error_code` stays off the wire here because the documented shape does not carry it; a failed
   * Call reports its code on `CallSummary.error_code`.
   */
  resultDocument(projectId: string, resultId: string): Document {
    return projectResult(this.getResult(projectId, resultId))
  }

  includeResult(projectId: string, resultId: string, agentId: string, expectedContextRevision: number): Document {
    const result = this.getResult(projectId, resultId)
    const call = this.#require('calls', stringField(result.call_id))
    const contextId = id('context')
    const turnGroupId = id('turn')
    const timestamp = now()
    return this.#write(projectId, refs(['turn_group', turnGroupId], ['context_item', contextId]), () => {
      const agent = this.getAgent(projectId, agentId)
      if (agent.context_revision !== expectedContextRevision) fail('REVISION_CONFLICT', 409, 'The Context changed before this command was applied.')
      const ordinal = this.#nextOrdinal('context_items', 'agent_id', agentId)
      this.#insertTurnGroup(turnGroupId, agentId, 'included', 'COMPLETE', timestamp)
      this.#database.prepare(`INSERT INTO context_items(id, agent_id, turn_group_id, turn_group_ordinal, kind, source_id, role, content, ordinal, visible, locked, revision, created_at, updated_at) VALUES (?, ?, ?, 0, 'result', ?, 'tool', ?, ?, 1, 0, 0, ?, ?)`)
        .run(contextId, agentId, turnGroupId, resultId, encodeText(this.#resultContextContent(call, result)), ordinal, timestamp, timestamp)
      this.#touchContext(agentId)
      return this.getContextItem(projectId, contextId)
    })
  }

  findArtifact(projectId: string, sha256: string, name: string, mediaType: string): Document | undefined {
    const row = this.#database.prepare('SELECT * FROM artifacts WHERE project_id = ? AND sha256 = ? AND name = ? AND media_type = ?')
      .get(projectId, sha256, name, mediaType) as Row | undefined
    return row === undefined ? undefined : doc(row)
  }

  createArtifact(projectId: string, input: { readonly name: string; readonly mediaType: string; readonly relativePath: string; readonly sha256: string; readonly sizeBytes: number }): Document {
    const existing = this.findArtifact(projectId, input.sha256, input.name, input.mediaType)
    if (existing !== undefined) return existing
    const artifactId = id('artifact')
    return this.#write(projectId, refs(['artifact', artifactId]), () => {
      this.getProject(projectId)
      this.#database.prepare(`INSERT INTO artifacts(id, project_id, name, media_type, relative_path, sha256, size_bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(artifactId, projectId, input.name, input.mediaType, input.relativePath, input.sha256, input.sizeBytes, now())
      return this.getArtifact(projectId, artifactId)
    })
  }

  getArtifact(projectId: string, artifactId: string): Document {
    const row = this.#require('artifacts', artifactId)
    owned(row, 'project_id', projectId)
    return doc(row)
  }

  getAgentArtifact(projectId: string, agentId: string, artifactId: string): Document {
    this.getAgent(projectId, agentId)
    const artifact = this.getArtifact(projectId, artifactId)
    const captures = this.#all(`SELECT DISTINCT r.capture FROM results r JOIN result_artifacts ra ON ra.result_id = r.id
      WHERE ra.artifact_id = ? AND EXISTS (
        SELECT 1 FROM context_items ci WHERE ci.agent_id = ? AND ci.visible = 1 AND (
          (ci.kind = 'result' AND ci.source_id = r.id) OR
          (ci.kind = 'message' AND ci.metadata_json IS NOT NULL AND r.id IN (
            SELECT value FROM json_each(zstd_decode_text(ci.metadata_json), '$.tool_result_ids')
          ))
        )
      )`, artifactId, agentId).map(row => row.capture)
    if (!captures.length) fail('ARTIFACT_NOT_ACCESSIBLE', 404, 'Artifact is not referenced by this Agent visible history.')
    return { ...artifact, capture: captures.includes('partial') ? 'partial' : captures.includes('unknown') ? 'unknown' : 'complete' }
  }

  visibleResultOrigin(projectId: string, resultId: string): string | undefined {
    const row = this.#database.prepare(`SELECT ci.id FROM results r JOIN calls c ON c.id = r.call_id
      JOIN context_items ci ON ci.agent_id = c.agent_id AND ci.kind = 'result' AND ci.source_id = r.id
      WHERE r.id = ? AND c.project_id = ? AND ci.visible = 1 ORDER BY ci.ordinal LIMIT 1`).get(resultId, projectId) as Row | undefined
    return row === undefined ? undefined : String(row.id)
  }

  readHistoryItem(projectId: string, agentId: string, contextId: string): Document {
    this.getAgent(projectId, agentId)
    const row = this.#database.prepare(`SELECT ci.*, CASE WHEN co.instructions IS NULL THEN zstd_decode_text(ci.content)
      ELSE zstd_decode_text(co.instructions) || char(10) || char(10) || zstd_decode_text(ci.content) END AS content
      , a.session_id, a.task_id, a.name AS agent_name, a.parent_agent_id
      FROM context_items ci JOIN agents a ON a.id = ci.agent_id JOIN tasks t ON t.id = a.task_id
      LEFT JOIN context_overrides co ON co.agent_id = ci.agent_id
      AND co.target_kind = ci.kind AND co.target_id = ci.source_id
      WHERE ci.id = ? AND t.project_id = ? AND ci.visible = 1`).get(contextId, projectId) as Row | undefined
    if (row === undefined) fail('HISTORY_NOT_ACCESSIBLE', 404, 'History item is not visible in this Project.')
    this.#touchStorage(`task:${String(row.task_id)}`)
    return doc(row)
  }

  searchHistory(projectId: string, agentId: string, query: string, after: number, limit: number,
    scope: { readonly agent_id?: string; readonly session_id?: string; readonly task_id?: string; readonly after_context_item_id?: string } = {}): Document {
    this.getAgent(projectId, agentId)
    if (scope.agent_id !== undefined) this.getAgent(projectId, scope.agent_id)
    if (scope.session_id !== undefined) this.getSession(projectId, scope.session_id)
    if (scope.task_id !== undefined) this.getTask(projectId, scope.task_id)
    const filters = ['t.project_id = ?', 'ci.visible = 1', 'ci.ordinal > ?']
    const parameters: (string | number)[] = [projectId, after]
    for (const field of ['agent_id', 'session_id', 'task_id'] as const) {
      const value = scope[field]
      if (value === undefined) continue
      filters.push(`${field === 'agent_id' ? 'ci' : 'a'}.${field} = ?`)
      parameters.push(value)
    }
    if (scope.after_context_item_id !== undefined) {
      const cursor = this.readHistoryItem(projectId, agentId, scope.after_context_item_id)
      for (const field of ['agent_id', 'session_id', 'task_id'] as const) {
        if (scope[field] !== undefined && scope[field] !== cursor[field]) fail('INVALID_INPUT', 400, 'History continuation must use the same scope.')
      }
      const owner = this.getAgent(projectId, stringField(cursor.agent_id))
      filters.push('(a.created_at, a.id, ci.ordinal) > (?, ?, ?)')
      parameters.push(stringField(owner.created_at), stringField(cursor.agent_id), Number(cursor.ordinal))
    }
    const candidates = this.#database.prepare(`SELECT ci.id AS context_item_id, ci.source_id, ci.agent_id, a.session_id, a.task_id,
      a.name AS agent_name, a.parent_agent_id, ci.ordinal, ci.role, ci.kind, ci.locked, ci.revision
      FROM context_items ci JOIN agents a ON a.id = ci.agent_id JOIN tasks t ON t.id = a.task_id
      WHERE ${filters.join(' AND ')} ORDER BY a.created_at, a.id, ci.ordinal`)
    const preview = this.#database.prepare(`WITH decoded AS MATERIALIZED (
      SELECT CASE WHEN co.instructions IS NULL THEN zstd_decode_text(ci.content)
        ELSE zstd_decode_text(co.instructions) || char(10) || char(10) || zstd_decode_text(ci.content) END AS body
      FROM context_items ci LEFT JOIN context_overrides co ON co.agent_id = ci.agent_id
        AND co.target_kind = ci.kind AND co.target_id = ci.source_id WHERE ci.id = ?)
      SELECT substr(body, max(1, instr(body, ?) - 50), 160) AS snippet FROM decoded WHERE ? = '' OR instr(body, ?) > 0`)
    const rows: Row[] = []
    for (const row of candidates.iterate(...parameters) as Iterable<Row>) {
      const hit = preview.get(row.context_item_id, query, query, query) as Row | undefined
      if (hit) rows.push({ ...row, ...hit })
      if (rows.length > limit) break
    }
    const matches = rows.slice(0, limit).map(doc)
    for (const scope of new Set(matches.map(row => `task:${stringField(row.task_id)}`))) this.#touchStorage(scope)
    return { matches, has_more: rows.length > limit,
      next_after_context_item_id: rows.length > limit ? matches.at(-1)?.context_item_id ?? null : null,
      next_after_ordinal: rows.length > limit && scope.agent_id !== undefined ? matches.at(-1)?.ordinal ?? null : null }
  }

  listArtifacts(projectId: string, options: PageOptions): Page<Document> {
    this.getProject(projectId)
    // Explicit order: the shared pager defaults to `updated_at`, which this table does not have
    // (see schema.ts), so the default made every request fail with a SQLite error surfaced as 500.
    return this.#page('SELECT * FROM artifacts WHERE project_id = ?', [projectId], options, 'created_at DESC, id DESC')
  }

  /**
   * 02A `ContextPageQuery.direction`. `backward` walks from the newest item towards the oldest,
   * which is what a transcript needs: the first page is the latest turn, and paging loads history.
   * `forward` walks in ordinal order for an audit view. The parameter was ignored and every caller
   * got ordinal order, so the chat rendered its newest turn first and, past one page, would have
   * paged away from the conversation instead of into its history.
   */
  listContext(projectId: string, agentId: string, options: PageOptions, direction: 'forward' | 'backward' = 'forward'): Page<Document> {
    this.getAgent(projectId, agentId)
    const order = direction === 'backward' ? 'c.ordinal DESC, c.id DESC' : 'c.ordinal ASC, c.id ASC'
    return this.#page(`${CONTEXT_WITH_GROUP} WHERE c.agent_id = ?`, [agentId], options, order)
  }

  contextSource(projectId: string, agentId: string, completedOnly = false): { readonly workspaces: readonly Document[]; readonly agent: Document; readonly items: readonly Document[]; readonly workingItems: readonly Document[]; readonly unsettledItemIds: readonly string[]; readonly todo: Document | null; readonly overrides: readonly Document[]; readonly capabilities: readonly Document[] } {
    const items = this.#all(`SELECT * FROM context_items WHERE agent_id = ? AND visible = 1 ${completedOnly ? "AND turn_group_id IN (SELECT id FROM context_turn_groups WHERE state = 'COMPLETE')" : ''} ORDER BY ordinal, id`, agentId).map(doc)
    const ids = new Set(items.map((item) => item.id))
    return {
      agent: this.getAgent(projectId, agentId),
      workspaces: this.listWorkspaces(projectId),
      items,
      todo: this.getTodo(projectId, agentId),
      unsettledItemIds: this.#unsettledContextItems(agentId),
      workingItems: this.#workingItems(agentId).filter((item) => ids.has(item.id)),
      overrides: this.#all('SELECT * FROM context_overrides WHERE agent_id = ? ORDER BY created_at, id', agentId).map(doc),
      capabilities: this.listCapabilities(projectId, agentId).filter((entry) => entry.loaded === true)
    }
  }

  workingContext(projectId: string, agentId: string): Document {
    this.getAgent(projectId, agentId)
    const state = this.#database.prepare('SELECT * FROM working_contexts WHERE agent_id = ?').get(agentId) as Row | undefined
    return { ...(state === undefined ? {} : doc(state)), items: this.#workingItems(agentId) }
  }

  saveWorkingContext(projectId: string, agentId: string, sourceRevision: number, edits: readonly { readonly id: string; readonly content: string }[], messages: Json, prefixes: Json, requestFrame: Json): void {
    const state = this.workingContext(projectId, agentId)
    const messageJson = json(messages)
    if (edits.length === 0 && json(state.messages ?? null) === messageJson && json(state.request_frame ?? null) === json(requestFrame)) return
    this.#write(projectId, refs(['agent', agentId]), () => {
      if (this.getAgent(projectId, agentId).context_revision !== sourceRevision) fail('REVISION_CONFLICT', 409, 'Context changed before Working Context publication.')
      const update = this.#database.prepare('UPDATE working_context_items SET content = ?, snipped = 1 WHERE agent_id = ? AND context_item_id = ?')
      for (const edit of edits) {
        if (update.run(encodeText(edit.content), agentId, edit.id).changes !== 1) fail('CONTEXT_ITEM_CONFLICT', 409, 'A Working Context source is no longer active.')
      }
      this.#database.prepare('UPDATE working_contexts SET revision = revision + 1, digest = ?, messages_json = ?, prefixes_json = ?, request_frame_json = ?, updated_at = ? WHERE agent_id = ?')
        .run(digest({ items: this.#workingItems(agentId), prefixes }), encodeText(messageJson), encodeJson(prefixes), encodeJson(requestFrame), now(), agentId)
    })
  }

  compactionSources(projectId: string, contextItemId: string): Document {
    this.getContextItem(projectId, contextItemId)
    const row = this.#database.prepare('SELECT * FROM context_compactions WHERE context_item_id = ?').get(contextItemId) as Row | undefined
    if (row === undefined) return { context_item_id: contextItemId, covered_item_ids: [], coverage_known: false }
    const record = doc(row)
    return { ...record, coverage_known: true, items: strings(record.covered_item_ids ?? []).map((itemId) => this.getContextItem(projectId, itemId)) }
  }

  getTodo(projectId: string, agentId: string): Document | null {
    this.getAgent(projectId, agentId)
    const row = this.#database.prepare('SELECT * FROM agent_todos WHERE agent_id = ?').get(agentId) as Row | undefined
    return row === undefined ? null : doc(row)
  }

  updateTodo(projectId: string, agentId: string, items: Json): Document {
    const current = this.getTodo(projectId, agentId)
    if (current !== null && digest(current.items ?? []) === digest(items)) return current
    return this.#write(projectId, refs(['agent_todo', agentId]), () => {
      this.getAgent(projectId, agentId)
      this.#database.prepare(`INSERT INTO agent_todos(agent_id, items_json, revision, updated_at) VALUES (?, ?, 0, ?) ON CONFLICT(agent_id) DO UPDATE SET items_json = excluded.items_json, revision = agent_todos.revision + 1, updated_at = excluded.updated_at`)
        .run(agentId, encodeJson(items), now())
      this.#touchContext(agentId)
      return doc(this.#one('SELECT * FROM agent_todos WHERE agent_id = ?', agentId))
    })
  }

  appendRuntimeContext(projectId: string, agentId: string, content: string, blocks: Json, expectedRevision: number, shellScope: string | null): void {
    this.#write(projectId, refs(['agent', agentId]), () => {
      if (this.getAgent(projectId, agentId).context_revision !== expectedRevision) fail('REVISION_CONFLICT', 409, 'Context changed before environment capture.')
      this.#insertStandaloneContextMessage(agentId, 'user', content, 'message', now(), { purpose: 'runtime_context', blocks, ...(shellScope === null ? {} : { shell_scope: shellScope }) })
    })
  }

  syncTodoReminder(projectId: string, agentId: string): void {
    if (!this.listCapabilities(projectId, agentId).some(entry => entry.capability_id === 'todo_update' && entry.loaded === true)) return
    const state = this.#database.prepare('SELECT * FROM todo_reminder_state WHERE agent_id = ?').get(agentId) as Row | undefined
    const cursor = Number(state?.last_context_rowid ?? 0)
    // Count each newly projected payload once. Compact/Snip/retries must not reset or
    // increase the cadence; locked original history remains available across restart.
    const added = this.#all(`SELECT ci.*, ci.rowid AS context_rowid, COALESCE(w.content, ci.content) AS content
      FROM context_items ci LEFT JOIN working_context_items w ON w.context_item_id = ci.id
      WHERE ci.agent_id = ? AND ci.rowid > ? ORDER BY ci.rowid`, agentId, cursor)
    let pending = Number(state?.pending_tokens ?? 0)
    for (const item of added.map(doc)) {
      const metadata = item.metadata as Document | null | undefined
      if (item.visible !== true || item.locked === true || item.kind === 'compaction' || item.role === 'system' || metadata?.purpose === 'todo_reminder' || metadata?.purpose === 'runtime_context') continue
      pending += estimateTokens(json(boundaryMessages([item]).map((message) => ({ role: message.role, content: message.content, ...(message.toolCalls === undefined ? {} : { toolCalls: message.toolCalls }) })) as unknown as Json)).expected
    }
    let due = false
    if (pending >= 50000) {
      const source = this.contextSource(projectId, agentId)
      const messages = boundaryMessages(activeContextItems(source.items))
      const boundaries = assertContextBoundaries(messages, { allowOpenTail: true, unsettledItemIds: source.unsettledItemIds })
      due = boundaries.legalCuts.at(-1) === messages.length
    }
    if (added.length === 0 && !due) return
    this.#write(projectId, refs(['agent', agentId]), () => {
      if (due) {
        const items = (this.getTodo(projectId, agentId)?.items ?? []) as Document[]
        const counts = new Map<string, number>()
        for (const item of items) {
          const status = String(item.status)
          counts.set(status, (counts.get(status) ?? 0) + 1)
        }
        const progress = Array.from(counts, ([status, count]) => count + ' ' + status).join(', ') || 'empty'
        this.#insertStandaloneContextMessage(agentId, 'user',
          'Current todo (' + progress + '). Check whether it matches your progress. If unchanged, continue working without re-reading it. If it changed, use todo_update.',
          'message', now(), { purpose: 'todo_reminder' })
        pending %= 50000
      }
      const latest = this.#one('SELECT COALESCE(MAX(rowid), 0) AS cursor FROM context_items WHERE agent_id = ?', agentId)
      this.#database.prepare(`INSERT INTO todo_reminder_state(agent_id, last_context_rowid, pending_tokens) VALUES (?, ?, ?)
        ON CONFLICT(agent_id) DO UPDATE SET last_context_rowid = excluded.last_context_rowid, pending_tokens = excluded.pending_tokens`)
        .run(agentId, Number(latest.cursor), pending)
    })
  }

  /** Materialize each load once, after the complete tool-result batch, in load order. */
  syncSkillInstructions(projectId: string, agentId: string, skills: readonly { readonly capabilityId: string; readonly instructions: string }[]): void {
    if (skills.length === 0) return
    this.getAgent(projectId, agentId)
    const prompts = new Map(skills.map((skill) => [skill.capabilityId, skill.instructions]))
    // Hidden snapshots still count: a user Context edit must not cause an automatic reload.
    const snapshots = new Set(this.#all(`SELECT json_extract(zstd_decode_text(metadata_json), '$.capability_id') AS capability_id FROM context_items
      WHERE agent_id = ? AND kind = 'message' AND role = 'system' AND json_extract(zstd_decode_text(metadata_json), '$.purpose') = 'skill'
      AND json_extract(zstd_decode_text(metadata_json), '$.active') IS NOT 0`, agentId).map((row) => String(row.capability_id)))
    const additions = this.#all('SELECT capability_id FROM capability_loads WHERE agent_id = ? ORDER BY rowid', agentId)
      .flatMap((entry) => {
        const capabilityId = String(entry.capability_id)
        const instructions = prompts.get(capabilityId)
        return snapshots.has(capabilityId) || instructions === undefined ? [] : [{ capabilityId, instructions }]
      })
    if (additions.length === 0) return
    const source = this.contextSource(projectId, agentId)
    const messages = boundaryMessages(activeContextItems(source.items))
    const boundaries = assertContextBoundaries(messages, { allowOpenTail: true, unsettledItemIds: source.unsettledItemIds })
    if (boundaries.legalCuts.at(-1) !== messages.length) return
    this.#write(projectId, refs(['agent', agentId]), () => {
      for (const { capabilityId, instructions } of additions) {
        this.#insertStandaloneContextMessage(agentId, 'system', instructions, 'message', now(),
          { purpose: 'skill', capability_id: capabilityId, content_digest: digest(instructions) })
      }
    })
  }

  getContextItem(projectId: string, contextItemId: string): Document {
    const row = this.#require('context_items', contextItemId)
    this.#ownedAgent(String(row.agent_id), projectId)
    return doc(this.#one(`${CONTEXT_WITH_GROUP} WHERE c.id = ?`, contextItemId))
  }

  updateContextItem(projectId: string, contextItemId: string, expectedRevision: number, content: string): Document {
    const current = this.#require('context_items', contextItemId)
    const agentId = String(current.agent_id)
    return this.#write(projectId, refs(['context_item', contextItemId], ['agent', agentId]), () => {
      this.#ownedAgent(agentId, projectId)
      this.#expect(current, expectedRevision)
      if (Number(current.locked) === 1) fail('CONTEXT_LOCKED', 409, 'The ContextItem is before the latest Compaction boundary.')
      if (current.kind === 'tool_calls') {
        const identity = (text: string): string => json(contextToolCalls(text).map(({ id, name }) => ({ id, name })))
        if (identity(decodeText(current.content)) !== identity(content)) fail('CONTEXT_BOUNDARY_INVALID', 409, 'Editing a tool batch cannot change its call identities or members.')
      }
      const before = this.#assertContext(agentId)
      const timestamp = now()
      this.#database.prepare('UPDATE context_items SET content = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(encodeText(content), timestamp, contextItemId)
      assertContextTransition(before, this.#assertContext(agentId), this.#unsettledContextItems(agentId))
      this.#touchContext(agentId)
      return this.getContextItem(projectId, contextItemId)
    })
  }

  setContextVisibility(projectId: string, agentId: string, turnGroupIds: readonly string[], visible: boolean, expectedContextRevision: number): readonly Document[] {
    return this.#write(projectId, turnGroupIds.map((entry) => ({ type: 'turn_group', id: entry })), () => {
      const agent = this.getAgent(projectId, agentId)
      const before = this.#assertContext(agentId)
      if (agent.context_revision !== expectedContextRevision) fail('REVISION_CONFLICT', 409, 'The Context changed before this command was applied.')
      const selected = new Set(turnGroupIds)
      const selection = this.#all('SELECT * FROM context_items WHERE agent_id = ? ORDER BY ordinal, id', agentId).map(doc)
        .filter((item) => selected.has(stringField(item.turn_group_id)))
      assertContextBoundaries(boundaryMessages(selection), { unsettledItemIds: this.#unsettledContextItems(agentId) })
      const statement = this.#database.prepare(`UPDATE context_items SET visible = ?, revision = revision + 1, updated_at = ? WHERE turn_group_id = ? AND agent_id = ? AND locked = 0`)
      for (const groupId of turnGroupIds) {
        const group = this.#require('context_turn_groups', groupId)
        if (group.agent_id !== agentId || group.state !== 'COMPLETE') fail('CONTEXT_GROUP_INVALID', 409, 'A complete TurnGroup is required.')
        const expected = this.#count('SELECT COUNT(*) AS count FROM context_items WHERE turn_group_id = ?', groupId)
        if (statement.run(visible ? 1 : 0, now(), groupId, agentId).changes !== expected) fail('CONTEXT_ITEM_CONFLICT', 409, 'A locked TurnGroup cannot change visibility.')
      }
      assertContextTransition(before, this.#assertContext(agentId), this.#unsettledContextItems(agentId))
      this.#touchContext(agentId)
      return this.#all(`SELECT * FROM context_items WHERE turn_group_id IN (${turnGroupIds.map(() => '?').join(',')}) ORDER BY ordinal`, ...turnGroupIds).map(doc)
    })
  }

  reorderContext(projectId: string, agentId: string, turnGroupIds: readonly string[], expectedContextRevision: number): readonly Document[] {
    return this.#write(projectId, turnGroupIds.map((entry) => ({ type: 'turn_group', id: entry })), () => {
      const agent = this.getAgent(projectId, agentId)
      const before = this.#assertContext(agentId)
      if (agent.context_revision !== expectedContextRevision) fail('REVISION_CONFLICT', 409, 'The Context changed before this command was applied.')
      const current = this.#all(`SELECT g.id FROM context_turn_groups g WHERE g.agent_id = ? AND g.state = 'COMPLETE' AND NOT EXISTS (SELECT 1 FROM context_items i WHERE i.turn_group_id = g.id AND i.locked = 1) ORDER BY g.ordinal`, agentId).map((row) => String(row.id))
      if (current.length !== turnGroupIds.length || current.some((entry) => !turnGroupIds.includes(entry)) || new Set(turnGroupIds).size !== turnGroupIds.length) fail('CONTEXT_SET_MISMATCH', 409, 'The complete unlocked TurnGroup order is required.')
      // A Compact boundary may split a TurnGroup. Reuse only movable slots, leaving archived
      // rows and the retained part of a partially locked group in place.
      const movable = new Set(current)
      const slots = this.#all('SELECT ordinal, turn_group_id FROM context_items WHERE agent_id = ? ORDER BY ordinal', agentId)
        .map((row, position) => ({ group: String(row.turn_group_id), ordinal: Number(row.ordinal), position }))
        .filter(row => movable.has(row.group))
      const groupSlots = this.#all('SELECT id, ordinal FROM context_turn_groups WHERE agent_id = ? ORDER BY ordinal', agentId)
        .filter((row) => movable.has(String(row.id))).map((row) => Number(row.ordinal))
      const offset = this.#nextOrdinal('context_items', 'agent_id', agentId)
      const move = this.#database.prepare('UPDATE context_items SET ordinal = ordinal + ? WHERE turn_group_id = ?')
      for (const groupId of turnGroupIds) move.run(offset, groupId)
      const moveGroup = this.#database.prepare('UPDATE context_turn_groups SET ordinal = ordinal + ? WHERE id = ?')
      const groupOffset = this.#nextOrdinal('context_turn_groups', 'agent_id', agentId)
      for (const groupId of turnGroupIds) moveGroup.run(groupOffset, groupId)
      const updateItem = this.#database.prepare('UPDATE context_items SET ordinal = ?, updated_at = ? WHERE id = ?')
      const updateGroup = this.#database.prepare('UPDATE context_turn_groups SET ordinal = ?, revision = revision + 1 WHERE id = ?')
      let slot = 0
      for (const [index, groupId] of turnGroupIds.entries()) {
        updateGroup.run(groupSlots[index], groupId)
        const items = this.#all('SELECT id FROM context_items WHERE turn_group_id = ? ORDER BY turn_group_ordinal', groupId)
        let previousPosition: number | undefined
        for (const row of items) {
          const target = slots[slot]
          if (!target || (previousPosition !== undefined && target.position !== previousPosition + 1)) {
            fail('CONTEXT_BOUNDARY_INVALID', 409, 'A reordered TurnGroup cannot span a locked Context boundary.')
          }
          previousPosition = target.position
          updateItem.run(target.ordinal, now(), row.id)
          slot += 1
        }
      }
      assertContextTransition(before, this.#assertContext(agentId), this.#unsettledContextItems(agentId))
      this.#touchContext(agentId)
      return this.#all('SELECT * FROM context_items WHERE agent_id = ? ORDER BY ordinal', agentId).map(doc)
    })
  }

  listOverrides(projectId: string, agentId: string, options: PageOptions): Page<Document> {
    this.getAgent(projectId, agentId)
    return this.#page('SELECT * FROM context_overrides WHERE agent_id = ?', [agentId], options)
  }

  getOverride(projectId: string, overrideId: string): Document {
    const row = this.#require('context_overrides', overrideId)
    this.#ownedAgent(String(row.agent_id), projectId)
    return doc(row)
  }

  createOverride(projectId: string, agentId: string, targetKind: string, targetId: string, instructions: string, expectedContextRevision?: number): Document {
    const overrideId = id('override')
    const timestamp = now()
    return this.#write(projectId, refs(['context_override', overrideId], ['agent', agentId]), () => {
      const agent = this.getAgent(projectId, agentId)
      if (expectedContextRevision !== undefined) {
        if (agent.context_revision !== expectedContextRevision) fail('REVISION_CONFLICT', 409, 'The Context changed before the override was created.')
        const available = targetKind === 'agent' && targetId === agentId || (targetKind === 'message' || targetKind === 'result')
          && activeContextItems(this.contextSource(projectId, agentId).items).some(item => item.kind === targetKind && item.source_id === targetId)
        if (!available) fail('CONTEXT_OVERRIDE_TARGET_INVALID', 409, 'The selected target is not active in this Agent Context.')
      }
      if (this.#database.prepare('SELECT 1 FROM context_overrides WHERE agent_id = ? AND target_kind = ? AND target_id = ?').get(agentId, targetKind, targetId) !== undefined) {
        fail('CONTEXT_OVERRIDE_EXISTS', 409, 'An override already exists for this target; edit it instead.')
      }
      this.#database.prepare(`INSERT INTO context_overrides(id, agent_id, target_kind, target_id, instructions, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)`)
        .run(overrideId, agentId, targetKind, targetId, encodeText(instructions), timestamp, timestamp)
      this.#touchContext(agentId)
      return this.getOverride(projectId, overrideId)
    })
  }

  updateOverride(projectId: string, overrideId: string, expectedRevision: number, instructions: string): Document {
    const current = this.#require('context_overrides', overrideId)
    const agentId = String(current.agent_id)
    return this.#write(projectId, refs(['context_override', overrideId], ['agent', agentId]), () => {
      this.#ownedAgent(agentId, projectId)
      this.#expect(current, expectedRevision)
      this.#database.prepare('UPDATE context_overrides SET instructions = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(encodeText(instructions), now(), overrideId)
      this.#touchContext(agentId)
      return this.getOverride(projectId, overrideId)
    })
  }

  deleteOverride(projectId: string, overrideId: string, expectedRevision: number): void {
    const current = this.#require('context_overrides', overrideId)
    const agentId = String(current.agent_id)
    this.#write(projectId, refs(['context_override', overrideId], ['agent', agentId]), () => {
      this.#ownedAgent(agentId, projectId)
      this.#expect(current, expectedRevision)
      this.#database.prepare('DELETE FROM context_overrides WHERE id = ?').run(overrideId)
      this.#touchContext(agentId)
    })
  }

  listTurnGroups(projectId: string, agentId: string, options: PageOptions): Page<Document> {
    this.getAgent(projectId, agentId)
    return this.#page('SELECT * FROM context_turn_groups WHERE agent_id = ?', [agentId], options, 'ordinal ASC, id ASC')
  }

  turnSideEffects(projectId: string, agentId: string, turnGroupId: string, options: PageOptions): Document {
    const agent = this.getAgent(projectId, agentId)
    const group = this.#require('context_turn_groups', turnGroupId)
    owned(group, 'agent_id', agentId)
    const steps = this.#count('SELECT COUNT(*) AS count FROM steps WHERE turn_group_id = ?', turnGroupId)
    const batches = this.#count("SELECT COUNT(*) AS count FROM context_items WHERE turn_group_id = ? AND kind = 'tool_calls'", turnGroupId)
    const calls = this.#page(`SELECT c.id AS call_id, c.workspace_id, c.capability_id, c.effect, c.state, c.outcome,
      c.outcome_unknown, c.parent_call_id, c.revision, s.ordinal AS step_ordinal
      FROM calls c JOIN steps s ON s.id = c.step_id
      WHERE c.project_id = ? AND c.agent_id = ? AND s.turn_group_id = ? AND c.effect != 'read_only'`,
    [projectId, agentId, turnGroupId], options, 's.ordinal DESC, c.created_at DESC, c.id DESC')
    return {
      turn_group_id: turnGroupId, group_state: String(group.state), group_kind: String(group.kind),
      context_revision: agent.context_revision ?? null, active_run: this.#activeRunId(agentId) !== undefined,
      inventory: steps === 0 && batches > 0 ? 'unlinked_context' : 'recorded_calls',
      items: calls.items.map(call => ({ ...call, classification: turnEffectClassification(call) })),
      next_cursor: calls.nextCursor, collection_revision: calls.collectionRevision
    }
  }

  listProjectionDecisions(projectId: string, agentId: string, options: PageOptions): Page<Document> {
    this.getAgent(projectId, agentId)
    return this.#page('SELECT * FROM projection_decisions WHERE agent_id = ?', [agentId], options, 'created_at DESC, id DESC')
  }

  resetProjection(projectId: string, agentId: string, expectedContextRevision: number, stages?: readonly string[]): Document {
    return this.#write(projectId, refs(['agent', agentId]), () => {
      const agent = this.getAgent(projectId, agentId)
      if (agent.context_revision !== expectedContextRevision) fail('REVISION_CONFLICT', 409, 'The Context changed before this command was applied.')
      if (stages?.some((stage) => stage !== 'snip')) fail('VALIDATION_ERROR', 400, 'Only the snip projection can be reset.')
      if (stages === undefined || stages.includes('snip')) {
        this.#database.prepare("DELETE FROM projection_decisions WHERE agent_id = ? AND stage = 'snip'").run(agentId)
        this.#database.prepare(`UPDATE working_context_items SET content = (SELECT zstd_decode_text(content) FROM context_items WHERE id = context_item_id), snipped = 0 WHERE agent_id = ? AND snipped = 1`).run(agentId)
        this.#touchContext(agentId)
      }
      return { agent_id: agentId, context_revision: Number(this.getAgent(projectId, agentId).context_revision) }
    })
  }

  appendProjectionDecision(projectId: string, agentId: string, attemptId: string | null, stage: string, sourceTokens: number, projectedTokens: number, details: Json): Document {
    const decisionId = id('projection')
    return this.#write(projectId, refs(['projection_decision', decisionId]), () => {
      this.getAgent(projectId, agentId)
      this.#database.prepare(`INSERT INTO projection_decisions(id, agent_id, attempt_id, stage, source_tokens, projected_tokens, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(decisionId, agentId, attemptId, stage, sourceTokens, projectedTokens, encodeJson(details), now())
      return doc(this.#require('projection_decisions', decisionId))
    })
  }

  compactContext(projectId: string, agentId: string, summary: string, coveredItemIds: readonly string[], expectedContextRevision: number, focus?: string, expectedAgentRevision?: number): Document {
    const contextId = id('context')
    const turnGroupId = id('turn')
    const timestamp = now()
    return this.#write(projectId, refs(['turn_group', turnGroupId], ['context_item', contextId], ['agent', agentId]), () => {
      const agent = this.getAgent(projectId, agentId)
      if (agent.context_revision !== expectedContextRevision) fail('REVISION_CONFLICT', 409, 'Context changed while Compaction was running.')
      if (expectedAgentRevision !== undefined && agent.revision !== expectedAgentRevision) fail('REVISION_CONFLICT', 409, 'Agent state changed while Compaction was running.')
      if (summary.trim().length === 0 || coveredItemIds.length === 0) fail('COMPACTION_INVALID', 422, 'Compaction requires a nonempty summary and source range.')
      const active = activeContextItems(this.#all('SELECT * FROM context_items WHERE agent_id = ? ORDER BY ordinal', agentId).map(doc))
        .filter((item) => !(item.kind === 'message' && item.role === 'system'))
      const covered = active.slice(0, coveredItemIds.length)
      if (covered.length !== coveredItemIds.length || covered.some((item, index) => item.id !== coveredItemIds[index])) fail('CONTEXT_SET_MISMATCH', 409, 'Compaction must cover an active history prefix.')
      const boundaries = assertContextBoundaries(boundaryMessages(active), { allowOpenTail: true, unsettledItemIds: this.#unsettledContextItems(agentId) })
      if (!boundaries.legalCuts.includes(coveredItemIds.length)) fail('CONTEXT_BOUNDARY_INVALID', 409, 'Compaction cannot split or cover an unfinished protocol group.', { legal_cuts: boundaries.legalCuts })
      const firstRetained = active[coveredItemIds.length]
      const ordinal = firstRetained === undefined ? Math.max(...covered.map((item) => Number(item.ordinal))) + 1 : Number(firstRetained.ordinal)
      const lock = this.#database.prepare('UPDATE context_items SET locked = 1, revision = revision + 1, updated_at = ? WHERE id = ?')
      for (const itemId of coveredItemIds) lock.run(timestamp, itemId)
      // Insert at the cutoff, before the retained tail. Descending moves respect the unique ordinal.
      const todo = (this.getTodo(projectId, agentId)?.items ?? []) as Document[]
      const snapshot = todo.length ? '\n\nCurrent todo at compaction\n' + todo.map((item, index) =>
        (index + 1) + '. [' + String(item.status) + '] ' + String(item.content)).join('\n') : ''
      const shift = this.#database.prepare('UPDATE context_items SET ordinal = ordinal + 1 WHERE id = ?')
      for (const row of this.#all('SELECT id FROM context_items WHERE agent_id = ? AND ordinal >= ? ORDER BY ordinal DESC', agentId, ordinal)) shift.run(row.id)
      this.#insertTurnGroup(turnGroupId, agentId, 'compaction', 'COMPLETE', timestamp)
      this.#database.prepare(`INSERT INTO context_items(id, agent_id, turn_group_id, turn_group_ordinal, kind, source_id, role, content, ordinal, visible, locked, revision, created_at, updated_at) VALUES (?, ?, ?, 0, 'compaction', ?, 'assistant', ?, ?, 1, 0, 0, ?, ?)`)
        .run(contextId, agentId, turnGroupId, contextId, encodeText(summary + snapshot), ordinal, timestamp, timestamp)
      this.#database.prepare('INSERT INTO context_compactions(context_item_id, source_revision, covered_item_ids_json, focus) VALUES (?, ?, ?, ?)')
        .run(contextId, expectedContextRevision, encodeJson(coveredItemIds), focus === undefined ? null : encodeText(focus))
      this.#database.prepare('DELETE FROM working_context_items WHERE agent_id = ?').run(agentId)
      this.#touchContext(agentId)
      return this.getContextItem(projectId, contextId)
    })
  }

  forkContext(projectId: string, sourceAgentId: string, targetAgentId: string, throughOrdinal: number): readonly Document[] {
    return this.#write(projectId, refs(['agent', targetAgentId]), () => {
      this.getAgent(projectId, sourceAgentId)
      this.getAgent(projectId, targetAgentId)
      return this.#copyContextRange(sourceAgentId, targetAgentId, throughOrdinal, now())
    })
  }

  createContextFork(projectId: string, sourceAgentId: string, input: {
    readonly throughTurnGroupId: string
    readonly expectedContextRevision: number
    readonly name: string
    readonly model: string
    readonly modelReasoningEffort: string
  }): Document {
    const targetAgentId = id('agent')
    return this.#write(projectId, refs(['agent', targetAgentId]), () => {
      const source = this.getAgent(projectId, sourceAgentId)
      if (source.context_revision !== input.expectedContextRevision) fail('FORK_SOURCE_CHANGED', 409, 'The source Context changed before Fork.')
      const boundary = this.#require('context_turn_groups', input.throughTurnGroupId)
      if (boundary.agent_id !== sourceAgentId || boundary.state !== 'COMPLETE') fail('CONTEXT_GROUP_INVALID', 409, 'Context Fork requires a complete source TurnGroup.')
      if (this.#count('SELECT COUNT(*) AS count FROM context_items WHERE turn_group_id = ? AND locked = 0', input.throughTurnGroupId) === 0) fail('CONTEXT_LOCKED', 409, 'The Context Fork boundary is locked.')
      const throughOrdinal = Number(this.#one('SELECT MAX(ordinal) AS ordinal FROM context_items WHERE turn_group_id = ?', input.throughTurnGroupId).ordinal)
      const taskId = stringField(source.task_id)
      const timestamp = now()
      const parentAgentId = source.parent_agent_id === null ? undefined : stringField(source.parent_agent_id)
      let sessionId = stringField(source.session_id)
      if (parentAgentId === undefined) {
        sessionId = id('session')
        this.#database.prepare(`INSERT INTO sessions(id, task_id, title, archived_at, revision, created_at, updated_at) VALUES (?, ?, ?, NULL, 0, ?, ?)`)
          .run(sessionId, taskId, input.name, timestamp, timestamp)
      }
      const capabilities = Object.fromEntries(this.#all('SELECT capability_id, policy FROM capability_assignments WHERE agent_id = ?', sourceAgentId).map((row) => [String(row.capability_id), String(row.policy)]))
      const loadedCapabilities = this.#all('SELECT capability_id FROM capability_loads WHERE agent_id = ?', sourceAgentId).map((row) => String(row.capability_id))
      this.#insertAgent(projectId, targetAgentId, {
        taskId,
        sessionId,
        ...(parentAgentId === undefined ? {} : { parentAgentId }),
        name: input.name,
        model: input.model,
        modelReasoningEffort: input.modelReasoningEffort,
        policyPreset: stringField(source.policy_preset),
        capabilities,
        loadedCapabilities
      }, timestamp)
      this.#copyContextRange(sourceAgentId, targetAgentId, throughOrdinal, timestamp)
      return this.getAgent(projectId, targetAgentId)
    })
  }

  /** Persist one completed Provider response atomically with its tool batch. */
  appendModelResponse(projectId: string, agentId: string, stepId: string, text: string, calls: NonNullable<ModelMessage['toolCalls']>, response: ModelResponse): Document {
    const messageId = id('message')
    const contextId = id('context')
    const timestamp = now()
    const metadata = encodeJson({ source_step_id: stepId, model_response: response as unknown as Json })
    return this.#write(projectId, refs(['message', messageId], ['context_item', contextId]), () => {
      this.getAgent(projectId, agentId)
      const turnGroupId = stringField(this.getStep(projectId, stepId).turn_group_id)
      // Display text remains separate from protocol blocks; one Context item keeps the
      // reasoning, text and tool calls indivisible at Compact/Fork boundaries.
      this.#database.prepare(`INSERT INTO messages(id, agent_id, source_agent_id, role, content, metadata_json, created_at) VALUES (?, ?, NULL, 'assistant', ?, ?, ?)`)
        .run(messageId, agentId, encodeText(text), metadata, timestamp)
      const hasCalls = calls.length > 0
      this.#database.prepare(`INSERT INTO context_items(id, agent_id, turn_group_id, turn_group_ordinal, kind, source_id, role, content, ordinal, visible, locked, revision, created_at, updated_at, metadata_json) VALUES (?, ?, ?, ?, ?, ?, 'assistant', ?, ?, 1, 0, 0, ?, ?, ?)`)
        .run(contextId, agentId, turnGroupId, this.#nextOrdinal('context_items', 'turn_group_id', turnGroupId), hasCalls ? 'tool_calls' : 'message', hasCalls ? contextId : messageId, hasCalls ? encodeJson(calls as unknown as Json) : encodeText(text),
          this.#nextOrdinal('context_items', 'agent_id', agentId), timestamp, timestamp, metadata)
      this.#touchContext(agentId)
      return this.getContextItem(projectId, contextId)
    })
  }

  appendAssistantMessage(projectId: string, agentId: string, stepId: string, content: string): Document {
    const messageId = id('message')
    const contextId = id('context')
    const timestamp = now()
    return this.#write(projectId, refs(['message', messageId], ['context_item', contextId]), () => {
      this.getAgent(projectId, agentId)
      const turnGroupId = stringField(this.getStep(projectId, stepId).turn_group_id)
      this.#database.prepare(`INSERT INTO messages(id, agent_id, source_agent_id, role, content, metadata_json, created_at) VALUES (?, ?, NULL, 'assistant', ?, NULL, ?)`)
        .run(messageId, agentId, encodeText(content), timestamp)
      const ordinal = this.#nextOrdinal('context_items', 'agent_id', agentId)
      const groupOrdinal = this.#nextOrdinal('context_items', 'turn_group_id', turnGroupId)
      this.#database.prepare(`INSERT INTO context_items(id, agent_id, turn_group_id, turn_group_ordinal, kind, source_id, role, content, ordinal, visible, locked, revision, created_at, updated_at) VALUES (?, ?, ?, ?, 'message', ?, 'assistant', ?, ?, 1, 0, 0, ?, ?)`)
        .run(contextId, agentId, turnGroupId, groupOrdinal, messageId, encodeText(content), ordinal, timestamp, timestamp)
      this.#touchContext(agentId)
      return this.getMessage(projectId, messageId)
    })
  }

  appendToolCalls(projectId: string, agentId: string, stepId: string, calls: readonly { readonly id: string; readonly name: string; readonly arguments: Json }[]): Document {
    const contextId = id('context')
    const timestamp = now()
    return this.#write(projectId, refs(['context_item', contextId]), () => {
      this.getAgent(projectId, agentId)
      const turnGroupId = stringField(this.getStep(projectId, stepId).turn_group_id)
      const ordinal = this.#nextOrdinal('context_items', 'agent_id', agentId)
      const groupOrdinal = this.#nextOrdinal('context_items', 'turn_group_id', turnGroupId)
      this.#database.prepare(`INSERT INTO context_items(id, agent_id, turn_group_id, turn_group_ordinal, kind, source_id, role, content, ordinal, visible, locked, revision, created_at, updated_at) VALUES (?, ?, ?, ?, 'tool_calls', ?, 'assistant', ?, ?, 1, 0, 0, ?, ?)`)
        .run(contextId, agentId, turnGroupId, groupOrdinal, contextId, encodeJson(calls), ordinal, timestamp, timestamp)
      this.#database.prepare('UPDATE context_items SET metadata_json = ? WHERE id = ?').run(encodeJson({ source_step_id: stepId }), contextId)
      this.#touchContext(agentId)
      return this.getContextItem(projectId, contextId)
    })
  }

  /**
   * `errorMessage` is what the failure actually said. `error_code` alone made a Provider rejection, a TLS
   * fault and a malformed Tool block all read as one `RUNTIME_FAILED` with nothing to act on.
   */
  finishStep(projectId: string, stepId: string, outcome: string, errorCode: string | null = null, errorMessage: string | null = null): { readonly step: Document; readonly run: Document; readonly agent: Document } {
    const step = this.#require('steps', stepId)
    const runId = String(step.run_id)
    const run = this.#require('runs', runId)
    const agentId = String(run.agent_id)
    const changes = [...refs(['step', stepId], ['run', runId], ['agent', agentId])]
    return this.#write(projectId, changes, () => {
      const timestamp = now()
      this.#database.prepare(`UPDATE steps SET state = 'TERMINAL', outcome = ?, error_code = ?, error_message = ?, updated_at = ? WHERE id = ? AND state != 'TERMINAL'`)
        .run(outcome, errorCode, errorMessage === null ? null : encodeText(errorMessage), timestamp, stepId)
      const hasPending = this.#count('SELECT COUNT(*) AS count FROM pending_messages WHERE agent_id = ?', agentId) > 0
      for (const call of this.#all("SELECT c.* FROM calls c JOIN steps s ON s.id = c.step_id WHERE s.run_id = ? AND c.state != 'TERMINAL'", runId)) {
        if (this.isBackground(projectId, doc(call))) continue
        changes.push(...this.#interruptCall(call, errorCode ?? 'RUN_ENDED', errorMessage ?? 'The Run ended before this Call completed.', timestamp))
      }
      changes.push(...this.#recoverResultContext(timestamp, agentId))
      const continueRun = outcome === 'success' && hasPending
      this.#database.prepare(`UPDATE runs SET state = ?, outcome = ?, error_code = ?, error_message = ?, revision = revision + 1, updated_at = ? WHERE id = ?`)
        .run(continueRun ? 'READY' : 'TERMINAL', continueRun ? null : outcome, continueRun ? null : errorCode, continueRun || errorMessage === null ? null : encodeText(errorMessage), timestamp, runId)
      if (outcome === 'failed' && run.state !== 'TERMINAL' && hasPending) {
        const consumed = new Set(strings(decodeJson(run.goal_message_ids_json)))
        const freshInput = this.#all('SELECT message_id FROM pending_messages WHERE agent_id = ?', agentId)
          .some(message => !consumed.has(String(message.message_id)))
        // Restored input from a failed compaction is not a new execution request.
        // Only input not consumed by this Run can schedule a fresh Run; old Calls stay terminal.
        if (freshInput) {
          const nextRunId = id('run')
          this.#database.prepare(`INSERT INTO runs(id, agent_id, authorization_json, goal_message_ids_json, state, outcome, error_code, revision, created_at, updated_at) VALUES (?, ?, ?, zstd_encode_text('[]'), 'READY', NULL, NULL, 0, ?, ?)`)
            .run(nextRunId, agentId, run.authorization_json === null ? null : decodeText(run.authorization_json), timestamp, timestamp)
          changes.push({ type: 'run', id: nextRunId })
        }
      }
      this.#database.prepare(`UPDATE agents SET state = 'IDLE', revision = revision + 1, updated_at = ? WHERE id = ?`)
        .run(timestamp, agentId)
      this.#database.prepare(`UPDATE context_turn_groups SET state = ?, revision = revision + 1, completed_at = ? WHERE id = ? AND state = 'OPEN'`)
        .run(outcome === 'success' ? 'COMPLETE' : 'ABORTED', timestamp, step.turn_group_id)
      this.#deliverCallEvents(projectId, agentId, changes)
      return { step: this.getStep(projectId, stepId), run: this.getRun(projectId, runId), agent: this.getAgent(projectId, agentId) }
    })
  }

  continueRun(projectId: string, stepId: string): Document {
    const step = this.#require('steps', stepId)
    const runId = String(step.run_id)
    const run = this.#require('runs', runId)
    const nextStepId = id('step')
    return this.#write(projectId, refs(['step', stepId], ['step', nextStepId], ['run', runId]), () => {
      const timestamp = now()
      const update = this.#database.prepare(`UPDATE steps SET state = 'TERMINAL', outcome = 'success', updated_at = ? WHERE id = ? AND state != 'TERMINAL'`)
        .run(timestamp, stepId)
      if (update.changes !== 1) fail('STEP_STATE_CONFLICT', 409, 'The Step is already terminal.')
      const ordinal = this.#nextOrdinal('steps', 'run_id', runId)
      this.#database.prepare(`INSERT INTO steps(id, run_id, turn_group_id, ordinal, state, outcome, error_code, created_at, updated_at) VALUES (?, ?, ?, ?, 'RUNNING', NULL, NULL, ?, ?)`)
        .run(nextStepId, runId, step.turn_group_id, ordinal, timestamp, timestamp)
      this.#database.prepare(`UPDATE runs SET state = 'RUNNING', revision = revision + 1, updated_at = ? WHERE id = ?`).run(timestamp, runId)
      this.#ownedAgent(String(run.agent_id), projectId)
      return doc(this.#require('steps', nextStepId))
    })
  }

  yieldResults(projectId: string, agentId: string, callIds: readonly string[]): readonly Document[] {
    const timestamp = now()
    const changes: EntityRef[] = []
    return this.#write(projectId, changes, () => {
      this.getAgent(projectId, agentId)
      const rows = callIds.map((callId) => {
        const call = this.#require('calls', callId)
        owned(call, 'agent_id', agentId)
        if (call.delivery === 'background') return { call, result: { id: callId } as Row }
        if (call.state !== 'TERMINAL') fail('CALL_STATE_CONFLICT', 409, 'All Calls must be terminal before Result Yield.')
        const result = this.#database.prepare('SELECT * FROM results WHERE call_id = ?').get(callId) as Row | undefined
        if (result === undefined) fail('RESULT_NOT_FOUND', 503, 'A terminal Call has no Result.')
        changes.push({ type: 'result', id: String(result.id) })
        return { call, result }
      }).sort((left, right) => Number(left.call.call_ordinal ?? 0) - Number(right.call.call_ordinal ?? 0))
      const yielded: Document[] = []
      for (const { call, result } of rows) {
        if (typeof call.provider_call_id !== 'string') fail('DATABASE_CORRUPT', 503, 'An LLM Call has no Provider Call ID.')
        if (typeof call.step_id !== 'string') fail('DATABASE_CORRUPT', 503, 'An LLM Call has no Step.')
        if (this.#count("SELECT COUNT(*) AS count FROM context_items WHERE agent_id = ? AND kind = 'result' AND source_id = ? AND tool_call_id IS NOT NULL", agentId, result.id) > 0) continue
        const turnGroupId = String(this.#require('steps', call.step_id).turn_group_id)
        this.#insertResultContext(agentId, turnGroupId, call, result, timestamp,
          this.#nextOrdinal('context_items', 'agent_id', agentId), this.#nextOrdinal('context_items', 'turn_group_id', turnGroupId))
        yielded.push({ ...doc(result), tool_call_id: call.provider_call_id, tool_name: String(call.capability_id) })
      }
      this.#touchContext(agentId)
      return yielded
    })
  }

  #insertResultContext(agentId: string, turnGroupId: string, call: Row, result: Row, timestamp: string, ordinal: number, groupOrdinal: number): string {
    const contextId = id('context')
    const content = call.delivery === 'background'
      ? JSON.stringify(backgroundReceipt(doc(call)))
      : this.#resultContextContent(call, doc(result))
    this.#database.prepare(`INSERT INTO context_items(id, agent_id, turn_group_id, turn_group_ordinal, kind, source_id, role, content, tool_call_id, tool_name, ordinal, visible, locked, revision, created_at, updated_at) VALUES (?, ?, ?, ?, 'result', ?, 'tool', ?, ?, ?, ?, 1, 0, 0, ?, ?)`)
      .run(contextId, agentId, turnGroupId, groupOrdinal, String(result.id), encodeText(content), call.provider_call_id, String(call.capability_id), ordinal, timestamp, timestamp)
    return contextId
  }

  // Old partial batches may have persisted tool IDs but no Call. Create only an
  // interrupted fact anchored to the recorded Step; never schedule these tools.
  #materializeInterruptedCalls(timestamp: string): readonly EntityRef[] {
    const changes: EntityRef[] = []
    for (const batch of this.#all("SELECT * FROM context_items WHERE kind = 'tool_calls' AND visible = 1 AND locked = 0")) {
      const metadata = jsonRecord(decodeJson(batch.metadata_json))
      if (typeof metadata?.source_step_id !== 'string') continue
      const step = this.#database.prepare('SELECT s.*, t.project_id FROM steps s JOIN runs r ON r.id = s.run_id JOIN agents a ON a.id = r.agent_id JOIN tasks t ON t.id = a.task_id WHERE s.id = ? AND r.agent_id = ? AND s.turn_group_id = ?').get(metadata.source_step_id, batch.agent_id, batch.turn_group_id) as Row | undefined
      if (step === undefined) continue
      for (const [ordinal, tool] of contextToolCalls(decodeText(batch.content)).entries()) {
        if (this.#count('SELECT COUNT(*) AS count FROM calls WHERE step_id = ? AND provider_call_id = ? AND parent_call_id IS NULL', step.id, tool.id) > 0) continue
        const callId = id('call')
        this.#database.prepare(`INSERT INTO calls(id, project_id, workspace_id, agent_id, step_id, source, capability_id, provider_call_id, call_ordinal, input_json, effect, state, outcome_unknown, revision, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 'llm', ?, ?, ?, zstd_encode_text('{}'), 'full', 'QUEUED', 0, 0, ?, ?)`)
          .run(callId, step.project_id, this.defaultWorkspace(String(step.project_id)).id, batch.agent_id, step.id, tool.name, tool.id, ordinal, timestamp, timestamp)
        changes.push(...this.#interruptCall(this.#require('calls', callId), 'PROCESS_INTERRUPTED', 'Execution was interrupted before a Call was recorded; no automatic retry will occur.', timestamp))
      }
    }
    return changes
  }

  #recoverResultContext(timestamp: string, onlyAgentId?: string): readonly EntityRef[] {
    const changes: EntityRef[] = []
    const touched = new Set<string>()
    const batches = this.#all(`SELECT i.id FROM context_items i WHERE i.kind = 'tool_calls' AND i.visible = 1 AND i.locked = 0
      AND EXISTS (SELECT 1 FROM calls c JOIN steps s ON s.id = c.step_id JOIN results r ON r.call_id = c.id
        WHERE c.agent_id = i.agent_id AND s.turn_group_id = i.turn_group_id AND c.source = 'llm' AND c.state = 'TERMINAL'
        AND NOT EXISTS (SELECT 1 FROM context_items response WHERE response.agent_id = i.agent_id AND response.kind = 'result'
          AND response.source_id = r.id AND response.tool_call_id IS NOT NULL)) ORDER BY i.agent_id, i.ordinal`)
    for (const { id: batchId } of batches) {
      // Earlier insertions can move this batch; always use current ordinals.
      const batch = this.#require('context_items', String(batchId))
      const agentId = String(batch.agent_id)
      if (onlyAgentId !== undefined && agentId !== onlyAgentId) continue
      const groupId = String(batch.turn_group_id)
      const tools = contextToolCalls(decodeText(batch.content))
      const toolIds = new Set(tools.map((tool) => tool.id))
      const following = this.#all('SELECT * FROM context_items WHERE agent_id = ? AND ordinal > ? ORDER BY ordinal', agentId, batch.ordinal)
      const existing: Row[] = []
      for (const item of following) {
        if (item.kind !== 'result' || item.turn_group_id !== groupId || !toolIds.has(String(item.tool_call_id))) break
        existing.push(item)
      }
      const present = new Set(existing.map((item) => String(item.tool_call_id)))
      if (tools.every((tool) => present.has(tool.id))) continue
      const metadata = jsonRecord(decodeJson(batch.metadata_json))
      let stepId = typeof metadata?.source_step_id === 'string' ? metadata.source_step_id : undefined
      if (stepId === undefined && existing.length > 0) {
        const steps = new Set(existing.flatMap((item) => this.#all('SELECT c.step_id FROM results r JOIN calls c ON c.id = r.call_id WHERE r.id = ? AND c.agent_id = ?', item.source_id, agentId).map((row) => String(row.step_id))))
        if (steps.size === 1) stepId = [...steps][0]
      }
      const last = existing.at(-1) ?? batch
      let ordinal = Number(last.ordinal) + 1
      let groupOrdinal = Number(last.turn_group_ordinal) + 1
      for (const tool of tools) {
        if (present.has(tool.id)) continue
        // Legacy batches without an explicit Step or an existing Result anchor must
        // have an unambiguous batch identity within this TurnGroup.
        if (stepId === undefined) {
          const owners = this.#all("SELECT content FROM context_items WHERE agent_id = ? AND turn_group_id = ? AND kind = 'tool_calls'", agentId, groupId)
            .filter((row) => contextToolCalls(decodeText(row.content)).some((entry) => entry.id === tool.id))
          if (owners.length !== 1) continue
        }
        const candidates = this.#all(`SELECT c.* FROM calls c JOIN steps s ON s.id = c.step_id
          WHERE c.agent_id = ? AND s.turn_group_id = ? AND c.source = 'llm' AND c.parent_call_id IS NULL
          AND c.provider_call_id = ? AND c.capability_id = ? ${stepId === undefined ? '' : 'AND c.step_id = ?'}`,
        agentId, groupId, tool.id, tool.name, ...(stepId === undefined ? [] : [stepId]))
        if (candidates.length !== 1) continue
        const call = candidates[0] as Row
        if (call.state !== 'TERMINAL') continue
        const result = this.#database.prepare('SELECT * FROM results WHERE call_id = ?').get(call.id) as Row | undefined
        if (result === undefined) continue
        // A copied/hidden/already projected response must never be resurrected or duplicated.
        if (this.#count("SELECT COUNT(*) AS count FROM context_items WHERE agent_id = ? AND kind = 'result' AND source_id = ? AND tool_call_id IS NOT NULL", agentId, result.id) > 0) continue
        const shift = this.#database.prepare('UPDATE context_items SET ordinal = ordinal + 1 WHERE id = ?')
        for (const item of this.#all('SELECT id FROM context_items WHERE agent_id = ? AND ordinal >= ? ORDER BY ordinal DESC', agentId, ordinal)) shift.run(item.id)
        const shiftGroup = this.#database.prepare('UPDATE context_items SET turn_group_ordinal = turn_group_ordinal + 1 WHERE id = ?')
        for (const item of this.#all('SELECT id FROM context_items WHERE turn_group_id = ? AND turn_group_ordinal >= ? ORDER BY turn_group_ordinal DESC', groupId, groupOrdinal)) shiftGroup.run(item.id)
        const contextId = this.#insertResultContext(agentId, groupId, call, result, timestamp, ordinal++, groupOrdinal++)
        changes.push({ type: 'context_item', id: contextId })
        touched.add(agentId)
      }
    }
    for (const agentId of touched) {
      this.#touchContext(agentId)
      changes.push({ type: 'agent', id: agentId })
    }
    return changes
  }

  #resultContextContent(call: Row, result: Document): string {
    const artifacts = this.#all('SELECT artifact_id FROM result_artifacts WHERE result_id = ? ORDER BY artifact_id', result.id).map((row) => String(row.artifact_id))
    const view = { content: result.content ?? null, artifacts, truncated: result.truncated === true }
    // PTC roots retain their existing protocol result; nested program results are not auto-yielded.
    if (call.source === 'program' || call.capability_id === 'programmatic_tool_run') return json(view)
    if (['terminal_command_run', 'terminal_read', 'terminal_interact'].includes(String(call.capability_id))) {
      const terminal = jsonRecord(view.content)
      if (terminal && typeof terminal.output === 'string' && typeof terminal.terminal_id === 'string') {
        const state = terminal.running ? stringField(terminal.state)
          : terminal.signal ? 'signal ' + stringField(terminal.signal) : 'exit ' + String(Number(terminal.exit_code))
        const more = terminal.has_more ? ', next_offset=' + String(Number(terminal.next_offset)) : ''
        const history = terminal.over_limit && Number(terminal.offset) > 0 ? ', earlier bytes: read offset=0' : ''
        const label = '[' + terminal.terminal_id + ' ' + state + more + history + ']'
        if (terminal.view === 'screenshot') return json({ content: label, artifacts })
        return label + (terminal.output ? '\n' + terminal.output : '') +
          (typeof terminal.raw_base64 === 'string' ? '\n[base64] ' + terminal.raw_base64 : '')
      }
    }
    const envelope: Omit<ResultEnvelope, 'call_id'> = {
      result_id: stringField(result.id),
      outcome: stringField(result.outcome),
      outcome_unknown: Number(call.outcome_unknown) === 1,
      error_code: result.error_code === null ? null : stringField(result.error_code),
      error_message: result.error_message === null ? null : stringField(result.error_message),
      ...view,
      payload: { capture: result.capture === 'complete' || result.capture === 'partial' ? result.capture : 'unknown', stored: result.stored === 'full' ? 'full' : 'unknown', view: result.truncated === true ? 'preview' : 'full' }
    }
    return json(isWaitTool(call.capability_id) ? envelope : { ...envelope, call_id: String(call.id) })
  }

  cancelAgent(projectId: string, agentId: string, includeBackground = true, source?: string): readonly Document[] {
    const changes = [...refs(['agent', agentId]), ...this.#all("SELECT id FROM runs WHERE agent_id = ? AND state != 'TERMINAL'", agentId).map(row => ({ type: 'run', id: String(row.id) }))]
    return this.#write(projectId, changes, () => {
      this.getAgent(projectId, agentId)
      const timestamp = now()
      this.#database.prepare(`UPDATE model_attempts SET state = 'TERMINAL', outcome = 'cancelled', error_code = 'USER_CANCELLED', updated_at = ? WHERE agent_id = ? AND state != 'TERMINAL'`).run(timestamp, agentId)
      for (const call of this.#all("SELECT * FROM calls WHERE agent_id = ? AND state != 'TERMINAL'", agentId)) {
        if (!includeBackground && this.isBackground(projectId, doc(call))) continue
        changes.push(...this.#interruptCall(call, 'CALL_CANCELLED', 'The Agent was stopped; this Call will not be resumed.', timestamp))
      }
      changes.push(...this.#recoverResultContext(timestamp, agentId))
      this.#database.prepare(`UPDATE steps SET state = 'TERMINAL', outcome = 'cancelled', error_code = 'USER_CANCELLED', updated_at = ? WHERE run_id IN (SELECT id FROM runs WHERE agent_id = ?) AND state != 'TERMINAL'`).run(timestamp, agentId)
      this.#database.prepare(`UPDATE runs SET state = 'TERMINAL', outcome = 'cancelled', error_code = 'USER_CANCELLED', revision = revision + 1, updated_at = ? WHERE agent_id = ? AND state != 'TERMINAL'`).run(timestamp, agentId)
      this.#database.prepare(`UPDATE agents SET state = 'IDLE', revision = revision + 1, updated_at = ? WHERE id = ?`).run(timestamp, agentId)
      this.#database.prepare(`UPDATE context_turn_groups SET state = 'ABORTED', revision = revision + 1, completed_at = ? WHERE agent_id = ? AND state = 'OPEN'`).run(timestamp, agentId)
      if (source && changes.some(change => change.type === 'run')) {
        const ids = { messageId: id('message'), contextId: id('context'), turnGroupId: id('turn') }
        this.#insertContextMessage(agentId, 'system', JSON.stringify({ interrupted_by: source, cancel_background: includeBackground,
          message: 'Run interrupted. Do not automatically resume interrupted operations.' }), ids, timestamp, 'ledger')
        changes.push({ type: 'context_item', id: ids.contextId })
      }
      return this.#all('SELECT * FROM runs WHERE agent_id = ? ORDER BY created_at DESC', agentId).map(doc)
    })
  }

  runTimeline(projectId: string, runId: string, options: PageOptions): Page<Document> {
    this.getRun(projectId, runId)
    return this.#page(`
      SELECT 'step' AS entity_type, id, created_at, state, outcome, error_code FROM steps WHERE run_id = ?
      UNION ALL
      SELECT 'call' AS entity_type, c.id, c.created_at, c.state, c.outcome, NULL AS error_code
      FROM calls c JOIN steps s ON s.id = c.step_id WHERE s.run_id = ?
    `, [runId, runId], options, 'created_at ASC, id ASC')
  }

  stepOutput(projectId: string, stepId: string): Document {
    const step = this.getStep(projectId, stepId)
    const attempt = this.#database.prepare("SELECT id, state, outcome FROM model_attempts WHERE step_id = ? AND kind = 'agent' ORDER BY rowid DESC LIMIT 1").get(stepId) as Row | undefined
    const messageRow = this.#database.prepare(`WITH candidates AS (
      SELECT m.rowid AS rid FROM messages m JOIN runs r ON r.agent_id = m.agent_id
      WHERE r.id = ? AND m.role = 'assistant' AND json_extract(zstd_decode_text(m.metadata_json), '$.source_step_id') = ?
      UNION ALL SELECT m.rowid FROM context_items c JOIN messages m ON m.id = c.source_id JOIN runs r ON r.agent_id = m.agent_id
      WHERE c.turn_group_id = ? AND c.kind = 'message' AND m.role = 'assistant' AND r.id = ?)
      SELECT * FROM messages WHERE rowid = (SELECT MAX(rid) FROM candidates)`)
      .get(step.run_id, stepId, step.turn_group_id, step.run_id) as Row | undefined
    const message = messageRow === undefined ? null : doc(messageRow)
    const response = message === null ? undefined : (message.metadata as { model_response?: ModelResponse } | null)?.model_response
    const thinking = response?.content.filter(part => part.type === 'reasoning').map(part => part.text).join('') ?? ''
    const calls = this.#all('SELECT * FROM calls WHERE step_id = ? ORDER BY call_ordinal, id', stepId).map(doc)
    const results = this.#all('SELECT r.* FROM results r JOIN calls c ON c.id = r.call_id WHERE c.step_id = ? ORDER BY c.call_ordinal, c.id', stepId).map(doc)
    return {
      calls, results, step_id: stepId, attempt_id: attempt === undefined ? null : String(attempt.id),
      attempt_state: attempt === undefined ? null : String(attempt.state),
      attempt_outcome: (attempt?.outcome as string | null | undefined) ?? null,
      assistant_message_id: message?.id ?? null, text: message?.content ?? '', thinking,
      web: webActivity(response),
      incomplete: message === null,
      stream_closed: attempt === undefined ? step.state === 'TERMINAL' : attempt.state === 'TERMINAL',
      // Streaming deltas and entity revisions are not persisted for these rows.
      last_persisted_stream_sequence: null, attempt_revision: null, step_revision: null,
      source: message === null ? 'none' : 'assistant_message'
    }
  }

  storageStats(idempotencyResponseDays = 30, attemptRequestDays = 30, attemptRequestMinPerAgent = 100): Document {
    const pageCount = Number(this.#one('PRAGMA page_count').page_count)
    const pageSize = Number(this.#one('PRAGMA page_size').page_size)
    const tables = ['projects', 'workspaces', 'tasks', 'sessions', 'agents', 'messages', 'runs', 'steps', 'model_attempts', 'calls', 'results', 'artifacts', 'context_items']
    return {
      bytes: pageCount * pageSize,
      ingress_responses: {
        retention_days: idempotencyResponseDays,
        pruned: this.#count('SELECT COUNT(*) AS count FROM ingress_requests WHERE response_pruned_at IS NOT NULL'),
        last_error: this.#ingressRetentionError ?? (eventLogFailed(this.#eventLog) ? 'EVENT_LOG_UNAVAILABLE' : null)
      },
      attempt_requests: {
        retention_days: attemptRequestDays,
        minimum_per_agent: attemptRequestMinPerAgent,
        pruned: this.#count("SELECT COUNT(*) AS count FROM model_attempts WHERE request_snapshot_state = 'pruned'"),
        last_error: this.#attemptRetentionError ?? (eventLogFailed(this.#eventLog) ? 'EVENT_LOG_UNAVAILABLE' : null)
      },
      tables: Object.fromEntries(tables.map((table) => [table, this.#count(`SELECT COUNT(*) AS count FROM ${table}`)]))
    }
  }

  exportState(): Json {
    return Object.fromEntries(STATE_TABLES.map((table) => [table,
      this.#all(`SELECT ${table === 'context_items' ? 'rowid, *' : '*'} FROM ${table} ORDER BY rowid`).map((row) => rawJson(table, row))
    ]))
  }

  purgeArchived(projectId: string, before: string, executorStateId: CleanupIdentity): Document {
    return this.#write(projectId, refs(['maintenance', projectId]), () => {
      const tasks = this.#all('SELECT id FROM tasks WHERE project_id = ? AND archived_at IS NOT NULL AND archived_at < ?', projectId, before).map((row) => String(row.id))
      return { purged_tasks: tasks.length, ...this.#purgeTaskRows(projectId, tasks, executorStateId) }
    })
  }

  pendingPurges(projectId: string): readonly Document[] {
    this.getProject(projectId)
    return this.#all('SELECT * FROM purge_cleanups WHERE project_id = ? ORDER BY created_at, id', projectId).map(doc)
  }

  completePurge(projectId: string, cleanupId: string): void {
    this.#write(projectId, refs(['maintenance', projectId]), () => {
      this.#database.prepare('DELETE FROM purge_cleanups WHERE project_id = ? AND id = ?').run(projectId, cleanupId)
    })
  }

  artifactPathReferenced(relativePath: string): boolean {
    return this.#count('SELECT COUNT(*) AS count FROM artifacts WHERE relative_path = ?', relativePath) > 0
  }

  snapshot(projectId: string, maxEntities: number): Document {
    const project = this.getProject(projectId)
    const rows = runtimeSnapshotRows(this.#database, projectId, maxEntities)
    return {
      revision: this.stateRevision(), project,
      workspaces: rows.workspaces.map(row => this.#workspace(row)), tasks: rows.tasks.map(doc),
      sessions: rows.sessions.map(doc), agents: rows.agents.map(row => this.#agent(row)),
      runs: rows.runs.map(doc), calls: rows.calls.map(doc)
    }
  }

  /** Remove response bodies in a bounded transaction without deleting deduplication records. */
  pruneIngressResponses(before: string, batchRows = 32): number {
    try {
      const count = this.#commitRetention(() => {
        const rows = this.#all(`SELECT client_id, key FROM ingress_requests
          WHERE response_pruned_at IS NULL AND created_at < ? ORDER BY created_at, client_id, key LIMIT ?`, before, batchRows)
        const update = this.#database.prepare(`UPDATE ingress_requests SET response_json = ?, response_pruned_at = ?
          WHERE client_id = ? AND key = ? AND response_pruned_at IS NULL`)
        const timestamp = now()
        let count = 0
        for (const row of rows) count += update.run(encodeJson(null), timestamp, row.client_id, row.key).changes
        return count
      })
      this.#ingressRetentionError = null
      return count
    } catch (error) {
      this.#ingressRetentionError = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
        ? error.code : 'INGRESS_RETENTION_FAILED'
      throw error
    }
  }

  /** Keep recent attempts and the exact rows used for current model comparisons. */
  pruneAttemptRequests(before: string, minimumPerAgent = 100, batchRows = 64): number {
    try {
      const count = this.#commitRetention(() => {
        const rows = this.#all(`SELECT m.rowid AS storage_rowid FROM model_attempts m
          WHERE m.request_snapshot_state = 'present' AND m.request_json IS NOT NULL
            AND m.state = 'TERMINAL' AND m.updated_at < ?
            AND m.rowid < COALESCE((SELECT recent.rowid FROM model_attempts recent
              WHERE recent.agent_id = m.agent_id ORDER BY recent.rowid DESC LIMIT 1 OFFSET ?), 0)
            AND m.rowid != (SELECT latest.rowid FROM model_attempts latest
              WHERE latest.agent_id = m.agent_id AND latest.state != 'PREPARED' ORDER BY latest.rowid DESC LIMIT 1)
            AND (m.kind != 'agent' OR m.rowid != (SELECT baseline.rowid FROM model_attempts baseline
              WHERE baseline.agent_id = m.agent_id AND baseline.kind = 'agent' AND baseline.model = m.model
                AND baseline.state != 'PREPARED' ORDER BY baseline.rowid DESC LIMIT 1))
            AND NOT EXISTS (SELECT 1 FROM calls c WHERE c.attempt_id = m.id AND c.state != 'TERMINAL')
            AND NOT EXISTS (SELECT 1 FROM steps s JOIN runs r ON r.id = s.run_id WHERE s.id = m.step_id AND r.state != 'TERMINAL')
          ORDER BY m.updated_at, m.rowid LIMIT ?`, before, minimumPerAgent - 1, batchRows)
        const update = this.#database.prepare(`UPDATE model_attempts SET request_json = NULL,
          request_snapshot_state = 'pruned', request_snapshot_pruned_at = ?
          WHERE rowid = ? AND state = 'TERMINAL' AND request_snapshot_state = 'present'`)
        const timestamp = now()
        let count = 0
        for (const row of rows) count += update.run(timestamp, row.storage_rowid).changes
        return count
      })
      this.#attemptRetentionError = null
      return count
    } catch (error) {
      this.#attemptRetentionError = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
        ? error.code : 'ATTEMPT_RETENTION_FAILED'
      throw error
    }
  }

  #commitRetention(command: () => number): number {
    if (eventLogFailed(this.#eventLog)) fail('EVENT_LOG_UNAVAILABLE', 503, 'Retention is paused because the Event Log is unavailable.')
    const transaction = this.#database.transaction(() => {
      const count = command()
      return { count, revision: this.stateRevision(), snapshot: count === 0 ? undefined : this.#mirror?.capture() }
    })
    const result = transaction()
    if (result.snapshot !== undefined) this.#eventLog?.appendSnapshot(result.revision, result.snapshot.rows, result.snapshot.format)
    if (eventLogFailed(this.#eventLog)) fail('EVENT_LOG_UNAVAILABLE', 503, 'Retention was committed but its Event Log snapshot failed.')
    return result.count
  }

  #ingressReplay(input: IngressCommand): Document | null {
    const row = this.#database.prepare('SELECT operation, request_digest, response_json, scope_key, response_pruned_at, result_reference_json FROM ingress_requests WHERE client_id = ? AND key = ?')
      .get(input.clientId, input.key) as Row | undefined
    if (row === undefined) return null
    if (row.operation !== input.operation || row.request_digest !== input.digest) {
      fail('IDEMPOTENCY_CONFLICT', 409, 'The Idempotency-Key was already used for a different request.')
    }
    if (row.response_pruned_at !== null) {
      if (typeof row.response_pruned_at !== 'string') fail('DATABASE_CORRUPT', 503, 'Ingress retention metadata is invalid.')
      const reference = row.result_reference_json === null ? null : decodeJson(row.result_reference_json)
      if (reference !== null && !isJsonObject(reference)) fail('DATABASE_CORRUPT', 503, 'An ingress result reference is invalid.')
      fail('IDEMPOTENCY_EXPIRED', 410, 'The original request may already have succeeded. Check its result before submitting a new request.', {
        response_pruned_at: row.response_pruned_at,
        result_reference: reference ?? { scope_key: typeof row.scope_key === 'string' ? row.scope_key : null }
      })
    }
    this.#touchStorage(String(row.scope_key))
    const value = decodeJson(row.response_json)
    if (!isJsonObject(value)) fail('DATABASE_CORRUPT', 503, 'An ingress response is invalid.')
    return value
  }

  #recordIngress(projectId: string, input: IngressCommand, response: Json): void {
    let scope: string | undefined
    if (isJsonObject(response)) {
      scope = this.#storageScope('', response)
      for (const value of Object.values(response)) {
        if (scope?.startsWith('task:')) break
        if (isJsonObject(value)) scope = this.#storageScope('', value) ?? scope
      }
    }
    scope ??= `project:${projectId}`
    this.#touchStorage(scope)
    this.#database.prepare('INSERT INTO ingress_requests(client_id, key, operation, request_digest, response_json, result_reference_json, created_at, scope_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(input.clientId, input.key, input.operation, input.digest, encodeJson(response), encodeJson(ingressResultReference(projectId, input.operation, response)), now(), scope)
  }

  #observationStates(changes: readonly EntityRef[]): Map<string, string> {
    const values = new Map<string, string>()
    for (const entry of changes) {
      if (!['call', 'run', 'agent'].includes(entry.type)) continue
      const row = this.#database.prepare(`SELECT state, ${entry.type === 'agent' ? 'NULL' : 'outcome'} AS outcome FROM ${entry.type}s WHERE id = ?`).get(entry.id) as Row | undefined
      if (row !== undefined) values.set(`${entry.type}:${entry.id}`, `${String(row.state)}:${String(row.outcome)}`)
    }
    return values
  }

  #observe(changes: readonly EntityRef[], previous = new Map<string, string>()): void {
    if (this.observability === undefined) return
    const seen = new Set<string>()
    for (const entry of changes) {
      const key = `${entry.type}:${entry.id}`
      if (seen.has(key) || !['call', 'run', 'agent'].includes(entry.type)) continue
      seen.add(key)
      const row = this.#database.prepare(`SELECT * FROM ${entry.type}s WHERE id = ?`).get(entry.id) as Row | undefined
      if (row === undefined || previous.get(key) === `${String(row.state)}:${typeof row.outcome === 'string' ? row.outcome : 'null'}`) continue
      const result = entry.type === 'call' ? this.#database.prepare('SELECT error_code FROM results WHERE call_id = ?').get(entry.id) as Row | undefined : undefined
      this.observability.record(entry.type === 'call' ? 'call' : 'agent', entry.type, String(row.outcome ?? row.state).toLowerCase(), 0, {
        [`${entry.type}_id`]: entry.id,
        project_id: typeof row.project_id === 'string' ? row.project_id : null,
        agent_id: entry.type === 'agent' ? entry.id : typeof row.agent_id === 'string' ? row.agent_id : null,
        state: String(row.state), outcome: typeof row.outcome === 'string' ? row.outcome : null,
        error_code: typeof result?.error_code === 'string' ? result.error_code : typeof row.error_code === 'string' ? row.error_code : null,
        outcome_unknown: row.outcome_unknown === 1
      })
    }
  }

  #write<T>(projectId: string, changes: readonly EntityRef[], command: () => T): T {
    if (this.#batchChanges !== undefined) {
      this.#batchChanges.push(...changes)
      return command()
    }
    const previous = this.observability === undefined ? new Map<string, string>() : this.#observationStates(changes)
    const before = new Map(changes.map((entry) => [`${entry.type}:${entry.id}`, this.#describeChange(entry)]))
    const transaction = this.#database.transaction(() => {
      const value = command()
      this.#database.prepare('UPDATE instance SET state_revision = state_revision + 1 WHERE id = 1').run()
      return { value, stateRevision: this.stateRevision(), snapshot: this.#eventLog?.failed ? undefined : this.#mirror?.capture() }
    })
    const result = transaction()
    if (result.snapshot !== undefined) this.#eventLog?.appendSnapshot(result.stateRevision, result.snapshot.rows, result.snapshot.format)
    // Resolved after the transaction commits: the owner and revision are read from the state the
    // subscriber is about to see, and an entity that is gone is reported as deleted.
    const change: ChangeSet = {
      projectId,
      stateRevision: result.stateRevision,
      changes: changes.flatMap((entry) => {
        const current = this.#describeChange(entry)
        const prior = before.get(`${entry.type}:${entry.id}`)
        if (current.change === 'deleted' && prior?.change === 'deleted') return []
        return current.change === 'deleted' && prior !== undefined ? { ...prior, change: 'deleted' as const, revision: null } : current
      })
    }
    // Only release state after committed deletions, including bulk archival purges.
    if (this.#programStates.size && change.changes.some(entry =>
      (entry.type === 'task' && entry.change === 'deleted') || entry.type === 'maintenance')) {
      const exists = this.#database.prepare('SELECT 1 FROM agents WHERE id = ?')
      for (const [agentId, state] of this.#programStates) {
        if (exists.get(agentId)) continue
        state.clear()
        this.#programStates.delete(agentId)
      }
    }
    const scopes = new Set(change.changes.map(entry => typeof entry.task_id === 'string' ? `task:${entry.task_id}` : `project:${projectId}`))
    for (const scope of scopes) this.#touchStorage(scope)
    // Agent messages may update several Projects atomically; each subscriber sees only its scope.
    const projects = new Map<string, ChangedEntity[]>()
    for (const entry of change.changes) {
      const owner = entry.project_id ?? projectId
      const entries = projects.get(owner) ?? []
      entries.push(entry)
      projects.set(owner, entries)
    }
    if (projects.size === 0) projects.set(projectId, [])
    for (const [owner, entries] of projects) this.#events.publish({ ...change, projectId: owner, changes: entries })
    this.#observe(changes, previous)
    return result.value
  }

  /**
   * 07 `ChangedEntityRef`. The event carried only `{ type, id }`, so `read_route` was undefined and
   * a subscriber had nothing to re-read -- live invalidation could not work at all -- while the
   * absent `owner_id` threw inside the subscriber's handler and stopped the stream outright.
   *
   * `change` distinguishes `deleted` from `updated` by whether the row survived the transaction.
   * `created` is not distinguished: nothing records it, and a subscriber re-reads either way.
   */
  #describeChange(entry: EntityRef): ChangedEntity {
    const owner = OWNERSHIP[entry.type]
    const row = TABLE_BY_ENTITY[entry.type] === undefined
      ? undefined
      : this.#all(`SELECT * FROM ${TABLE_BY_ENTITY[entry.type] ?? ''} WHERE ${entry.type === 'agent_todo' ? 'agent_id' : 'id'} = ?`, entry.id)[0]
    const ownerId = owner === undefined || row === undefined ? null : row[owner.column]
    return {
      type: entry.type,
      id: entry.id,
      entity_type: entry.type,
      entity_id: entry.id,
      owner_id: typeof ownerId === 'string' ? ownerId : null,
      read_route: readRouteFor(entry.type, entry.id, row),
      revision: typeof row?.revision === 'number' ? row.revision : null,
      change: row === undefined && TABLE_BY_ENTITY[entry.type] !== undefined ? 'deleted' : 'updated',
      ...this.#changeScope(entry.type, row)
    }
  }

  /**
   * The 07 §4.2 invalidation scope: `project_id`, `task_id`, aggregate `session_id` and `agent_id`,
   * derived from Canonical State. Only `project_id` was published, so a subscriber could invalidate
   * the row that changed and nothing that is computed from it -- a Run reaching `TERMINAL` refreshed
   * the Run Routes while `SessionSummary.status` and `active_run_count`, both derived from Runs, kept
   * whatever they last said.
   *
   * These fields are invalidation scope, not ownership: they say what to re-read. A Direct Call has no
   * Agent, Task or Project, and 07 requires omitting the fields there rather than inventing one, which
   * is why every branch here can come back empty.
   */
  #changeScope(type: string, row: Row | undefined): Readonly<Record<string, string>> {
    if (row === undefined) return {}
    const agentId = this.#scopeAgentId(type, row)
    const agent = agentId === null
      ? undefined
      : this.#all('SELECT task_id, session_id FROM agents WHERE id = ?', agentId)[0]
    const sessionId = type === 'session' ? optionalScopeId(row.id) : optionalScopeId(agent?.session_id)
    const taskId = type === 'task'
      ? optionalScopeId(row.id)
      : type === 'session' ? optionalScopeId(row.task_id) : optionalScopeId(agent?.task_id)
    const projectId = type === 'project'
      ? optionalScopeId(row.id)
      : projectIdOf(row) ?? (taskId === undefined ? undefined : optionalScopeId(this.#all('SELECT project_id FROM tasks WHERE id = ?', taskId)[0]?.project_id))
    return {
      ...(agentId === null ? {} : { agent_id: agentId }),
      ...(sessionId === undefined ? {} : { session_id: sessionId }),
      ...(taskId === undefined ? {} : { task_id: taskId }),
      ...(projectId === undefined ? {} : { project_id: projectId })
    }
  }

  /**
   * The Agent a changed row belongs to. Most rows carry `agent_id` outright; a Step, Partition or
   * Result needs one hop first, and the walk is at most three rows deep.
   */
  #scopeAgentId(type: string, row: Row): string | null {
    if (type === 'agent') return typeof row.id === 'string' ? row.id : null
    if (typeof row.agent_id === 'string') return row.agent_id
    const parent = SCOPE_PARENT[type]
    if (parent === undefined) return null
    const parentId = row[parent.column]
    if (typeof parentId !== 'string') return null
    const parentRow = this.#all(`SELECT * FROM ${parent.table} WHERE id = ?`, parentId)[0]
    return parentRow === undefined ? null : this.#scopeAgentId(parent.type, parentRow)
  }

  #insertAgent(projectId: string, agentId: string, input: AgentCreate, timestamp: string): Document {
    const task = this.#require('tasks', input.taskId)
    owned(task, 'project_id', projectId)
    for (const capabilityId of Object.keys(input.capabilities)) this.assertSkillEnabled(projectId, capabilityId)
    const session = this.#require('sessions', input.sessionId)
    if (String(session.task_id) !== input.taskId) fail('SESSION_NOT_FOUND', 404, 'The Session does not belong to the Task.')
    let parentCapabilities: ReadonlySet<string> | null = null
    if (input.parentAgentId !== undefined) {
      const parent = this.#require('agents', input.parentAgentId)
      if (String(parent.task_id) !== input.taskId || String(parent.session_id) !== input.sessionId) {
        fail('AGENT_NOT_FOUND', 404, 'The parent Agent does not belong to the Session.')
      }
      this.assertSubagentDepth(projectId, input.parentAgentId)
      parentCapabilities = new Set(this.#all('SELECT capability_id FROM capability_assignments WHERE agent_id = ?', input.parentAgentId).map((row) => String(row.capability_id)))
    }
    this.#database.prepare(`INSERT INTO agents(id, task_id, session_id, parent_agent_id, name, state, model, model_reasoning_effort, policy_preset, context_revision, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'IDLE', ?, ?, ?, 0, 0, ?, ?)`)
      .run(agentId, input.taskId, input.sessionId, input.parentAgentId ?? null, input.name, input.model, input.modelReasoningEffort, input.policyPreset, timestamp, timestamp)
    const assign = this.#database.prepare('INSERT INTO capability_assignments(agent_id, capability_id, policy, assigned_at) VALUES (?, ?, ?, ?)')
    const load = this.#database.prepare('INSERT INTO capability_loads(agent_id, capability_id, loaded_at) VALUES (?, ?, ?)')
    for (const [capabilityId, policy] of Object.entries(input.capabilities)) {
      if (parentCapabilities !== null && !parentCapabilities.has(capabilityId)) continue
      assign.run(agentId, capabilityId, policy, timestamp)
    }
    for (const capabilityId of new Set(input.loadedCapabilities)) {
      if (input.capabilities[capabilityId] === undefined || parentCapabilities !== null && !parentCapabilities.has(capabilityId)) continue
      load.run(agentId, capabilityId, timestamp)
    }
    this.#syncWorkingContext(agentId)
    return this.getAgent(projectId, agentId)
  }

  #copyContextRange(sourceAgentId: string, targetAgentId: string, throughOrdinal: number, timestamp: string, selectedIds?: readonly string[], working = false): readonly Document[] {
    // Copy archived Full Context too, so checkpoint provenance survives independently of the parent.
    const selected = selectedIds === undefined ? undefined : new Set(selectedIds)
    let source = (working
      ? this.#all(`SELECT c.*, w.content AS content, w.snipped AS snipped FROM working_context_items w
          JOIN context_items c ON c.id = w.context_item_id WHERE w.agent_id = ? AND c.ordinal <= ? AND c.visible = 1 ORDER BY c.ordinal`, sourceAgentId, throughOrdinal)
      : this.#all('SELECT * FROM context_items WHERE agent_id = ? AND ordinal <= ? AND visible = 1 ORDER BY ordinal', sourceAgentId, throughOrdinal))
      .filter((row) => selected === undefined || selected.has(String(row.id)))
    if (source.length === 0 || Number(source.at(-1)?.ordinal) !== throughOrdinal) fail('CONTEXT_GROUP_INVALID', 409, 'The Context fork boundary does not exist.')
    const lastGroupId = String(source.at(-1)?.turn_group_id)
    if (!working && this.#count('SELECT COUNT(*) AS count FROM context_items WHERE turn_group_id = ? AND ordinal > ?', lastGroupId, throughOrdinal) !== 0) fail('CONTEXT_GROUP_INVALID', 409, 'Context Fork must end at a complete TurnGroup boundary.')
    const active = activeContextItems(source.map(doc))
    const boundaries = assertContextBoundaries(boundaryMessages(active), { allowOpenTail: working, unsettledItemIds: this.#unsettledContextItems(sourceAgentId) })
    if (working) {
      // The child inherits observations, never the parent's live execution obligations.
      const unfinished = new Set(boundaries.protectedRanges.filter((range) => !range.complete)
        .flatMap((range) => active.slice(range.start, range.end).map((row) => stringField(row.id))))
      const overrides = new Map(this.#all('SELECT target_kind, target_id, instructions FROM context_overrides WHERE agent_id = ?', sourceAgentId)
        .map((row) => [`${String(row.target_kind)}:${String(row.target_id)}`, decodeText(row.instructions)]))
      source = source.map((row) => {
        const override = overrides.get(`${String(row.kind)}:${String(row.source_id)}`)
        const content = override === undefined ? row.content : encodeText(`${override}\n\n${decodeText(row.content)}`)
        if (!unfinished.has(String(row.id))) return { ...row, content }
        if (row.kind === 'tool_calls') {
          const metadata = { ...jsonRecord(decodeJson(row.metadata_json)) }
          delete metadata.model_response
          return { ...row, kind: 'message', role: 'assistant', content: encodeText(`Unfinished parent tool calls at fork time (historical evidence, not requests to execute):\n${decodeText(row.content)}`), tool_call_id: null, tool_name: null, metadata_json: encodeJson(metadata) }
        }
        return { ...row, content, tool_call_id: null, tool_name: null }
      })
      const instructions = overrides.get(`agent:${sourceAgentId}`)
      if (instructions !== undefined) this.#insertStandaloneContextMessage(targetAgentId, 'system', instructions, 'message', timestamp)
    }
    const groupIds = new Map<string, string>()
    for (const sourceGroupId of new Set(source.map((row) => String(row.turn_group_id)))) {
      const group = this.#require('context_turn_groups', sourceGroupId)
      // A failed earlier turn is settled history. It cannot itself be the fork boundary.
      const abortedHistory = !working && group.state === 'ABORTED' && sourceGroupId !== lastGroupId
      if (!working && group.state !== 'COMPLETE' && !abortedHistory) fail('CONTEXT_GROUP_INVALID', 409, 'Context Fork requires a complete boundary and no open turns.')
      const targetGroupId = id('turn')
      groupIds.set(sourceGroupId, targetGroupId)
      this.#insertTurnGroup(targetGroupId, targetAgentId, String(group.kind), abortedHistory ? 'ABORTED' : 'COMPLETE', timestamp)
    }
    const insert = this.#database.prepare(`INSERT INTO context_items(id, agent_id, turn_group_id, turn_group_ordinal, kind, source_id, role, content, tool_call_id, tool_name, ordinal, visible, locked, revision, created_at, updated_at, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`)
    const contextIds = new Map(source.map((row) => [String(row.id), id('context')]))
    let ordinal = this.#nextOrdinal('context_items', 'agent_id', targetAgentId)
    for (const row of source) {
      const contextId = contextIds.get(String(row.id)) as string
      let sourceId = String(row.source_id)
      if (row.kind === 'message') {
        const messageId = id('message')
        this.#database.prepare(`INSERT INTO messages(id, agent_id, source_agent_id, role, content, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(messageId, targetAgentId, sourceAgentId, row.role, decodeText(row.content), encodeJson({
            ingress_origin: 'agent', context_copy: true,
            ...(row.metadata_json !== null && jsonRecord(decodeJson(row.metadata_json))?.purpose === 'runtime_context' ? { purpose: 'runtime_context' } : {})
          }), timestamp)
        sourceId = messageId
      } else if (row.kind !== 'result') sourceId = contextId
      const targetGroupId = groupIds.get(String(row.turn_group_id))
      if (targetGroupId === undefined) fail('DATABASE_CORRUPT', 503, 'A Context TurnGroup mapping is missing.')
      insert.run(contextId, targetAgentId, targetGroupId, row.turn_group_ordinal, row.kind, sourceId, row.role, decodeText(row.content), row.tool_call_id, row.tool_name, ordinal, row.visible, row.locked, timestamp, timestamp, row.metadata_json === null ? null : decodeText(row.metadata_json))
      const coverage = this.#database.prepare('SELECT * FROM context_compactions WHERE context_item_id = ?').get(row.id) as Row | undefined
      if (coverage !== undefined) {
        const coveredIds = strings(decodeJson(coverage.covered_item_ids_json)).map((itemId) => contextIds.get(itemId) ?? itemId)
        this.#database.prepare('INSERT INTO context_compactions(context_item_id, source_revision, covered_item_ids_json, focus) VALUES (?, ?, ?, ?)')
          .run(contextId, 0, encodeJson(coveredIds), coverage.focus === null ? null : decodeText(coverage.focus))
      }
      ordinal += 1
    }
    this.#assertContext(targetAgentId, false)
    if (working) {
      this.#syncWorkingContext(targetAgentId)
      for (const row of source) {
        if (Number(row.snipped) === 1) this.#database.prepare('UPDATE working_context_items SET snipped = 1 WHERE context_item_id = ?').run(contextIds.get(String(row.id)))
      }
    }
    this.#touchContext(targetAgentId)
    return this.#all('SELECT * FROM context_items WHERE agent_id = ? ORDER BY ordinal', targetAgentId).map(doc)
  }

  #deactivateSkillInstructions(agentId: string, capabilityIds: readonly string[]): void {
    const update = this.#database.prepare(`UPDATE context_items SET visible = 0, metadata_json = zstd_encode_text(json_set(zstd_decode_text(metadata_json), '$.active', json('false'))),
      revision = revision + 1, updated_at = ? WHERE agent_id = ? AND json_extract(zstd_decode_text(metadata_json), '$.purpose') = 'skill'
      AND json_extract(zstd_decode_text(metadata_json), '$.capability_id') = ? AND json_extract(zstd_decode_text(metadata_json), '$.active') IS NOT 0`)
    let changed = false
    for (const capabilityId of capabilityIds) changed = update.run(now(), agentId, capabilityId).changes > 0 || changed
    if (changed) this.#touchContext(agentId)
  }

  #insertStandaloneContextMessage(agentId: string, role: 'system' | 'user' | 'assistant', content: string, kind: 'message' | 'compaction', timestamp: string, metadata: Json | null = null): void {
    const messageId = id('message')
    const turnGroupId = id('turn')
    const contextId = id('context')
    this.#database.prepare(`INSERT INTO messages(id, agent_id, source_agent_id, role, content, metadata_json, created_at) VALUES (?, ?, NULL, ?, ?, ?, ?)`)
      .run(messageId, agentId, role, encodeText(content), metadata === null ? null : encodeJson(metadata), timestamp)
    this.#insertTurnGroup(turnGroupId, agentId, kind === 'compaction' ? 'compaction' : 'turn', 'COMPLETE', timestamp)
    this.#database.prepare(`INSERT INTO context_items(id, agent_id, turn_group_id, turn_group_ordinal, kind, source_id, role, content, ordinal, visible, locked, revision, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, 1, 0, 0, ?, ?)`)
      .run(contextId, agentId, turnGroupId, kind, messageId, role, encodeText(content), this.#nextOrdinal('context_items', 'agent_id', agentId), timestamp, timestamp)
    if (metadata !== null) this.#database.prepare('UPDATE context_items SET metadata_json = ? WHERE id = ?').run(encodeJson(metadata), contextId)
    this.#touchContext(agentId)
  }

  // Returns what the caller still has to clean up outside the transaction: Artifact files on disk,
  // and the Calls whose file history the Executor is still holding. Neither can happen in here --
  // Store transactions do no file or network I/O.
  #purgeTaskRows(projectId: string, taskIds: readonly string[], executorIdentity: CleanupIdentity): { readonly orphaned_artifact_paths: readonly string[]; readonly purged_calls: readonly Json[]; readonly cleanup_id: string | null } {
    for (const taskId of taskIds) {
      const references = this.#count(`SELECT COUNT(*) AS count FROM context_items ci JOIN agents target ON target.id = ci.agent_id WHERE ci.kind = 'result' AND target.task_id != ? AND ci.source_id IN (SELECT r.id FROM results r JOIN calls c ON c.id = r.call_id WHERE c.agent_id IN (SELECT id FROM agents WHERE task_id = ?))`, taskId, taskId)
      if (references > 0) fail('TASK_REFERENCED', 409, 'The archived Task has cross-Task Result references.')
    }
    const placeholders = taskIds.map(() => '?').join(',') || "''"
    const purgedCalls = this.#all(`SELECT id, workspace_id FROM calls WHERE agent_id IN (SELECT id FROM agents WHERE task_id IN (${placeholders}))`, ...taskIds)
      .map((row) => ({ call_id: String(row.id), workspace_id: String(row.workspace_id) }))
    const workspaceIds = [...new Set(purgedCalls.map(call => call.workspace_id))]
    const executorStateId = typeof executorIdentity === 'string' ? executorIdentity : executorIdentity.stateId
    if (purgedCalls.length > 0 && !executorStateId) fail('EXECUTOR_IDENTITY_REQUIRED', 503, 'Executor state identity is required before purge.', { workspace_ids: workspaceIds })
    if (typeof executorIdentity !== 'string' && (Object.keys(executorIdentity.workspaceBindings).length !== workspaceIds.length
      || workspaceIds.some(workspaceId => this.getWorkspace(projectId, workspaceId).executor_id !== executorIdentity.workspaceBindings[workspaceId]))) {
      fail('EXECUTOR_STATE_CHANGED', 409, 'The cleanup Workspace bindings changed before purge; no Task was purged.')
    }
    const candidateArtifacts = this.#all(`
      SELECT DISTINCT a.id, a.relative_path FROM artifacts a WHERE a.id IN (
        SELECT ra.artifact_id FROM result_artifacts ra JOIN results r ON r.id = ra.result_id JOIN calls c ON c.id = r.call_id JOIN agents owner ON owner.id = c.agent_id WHERE owner.task_id IN (${placeholders})
      )
    `, ...taskIds)
    this.#database.prepare(`DELETE FROM calls WHERE agent_id IN (SELECT id FROM agents WHERE task_id IN (${placeholders}))`).run(...taskIds)
    const removeTask = this.#database.prepare('DELETE FROM tasks WHERE id = ?')
    for (const taskId of taskIds) removeTask.run(taskId)
    const orphanedPaths = new Set<string>()
    for (const artifact of candidateArtifacts) {
      const artifactId = String(artifact.id)
      const linked = this.#count('SELECT COUNT(*) AS count FROM result_artifacts WHERE artifact_id = ?', artifactId)
      const overridden = this.#count(`SELECT COUNT(*) AS count FROM context_overrides WHERE target_kind = 'artifact' AND target_id = ?`, artifactId)
      if (linked !== 0 || overridden !== 0) continue
      const relativePath = String(artifact.relative_path)
      this.#database.prepare('DELETE FROM artifacts WHERE id = ?').run(artifactId)
      if (this.#count('SELECT COUNT(*) AS count FROM artifacts WHERE relative_path = ?', relativePath) === 0) orphanedPaths.add(relativePath)
    }
    const payload = { orphaned_artifact_paths: [...orphanedPaths], purged_calls: purgedCalls }
    const cleanupId = orphanedPaths.size > 0 || purgedCalls.length > 0 ? id('purge') : null
    if (cleanupId !== null) {
      this.#database.prepare('INSERT INTO purge_cleanups(id, project_id, executor_state_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(cleanupId, projectId, executorStateId, encodeJson(payload), now())
    }
    return { ...payload, cleanup_id: cleanupId }
  }

  #insertContextMessage(
    agentId: string,
    role: 'system' | 'user',
    content: string,
    ids: { readonly messageId: string; readonly contextId: string; readonly turnGroupId: string },
    timestamp: string,
    groupKind: 'included' | 'ledger' = 'included',
    metadata: Json | null = null
  ): void {
    this.#database.prepare(`INSERT INTO messages(id, agent_id, source_agent_id, role, content, metadata_json, created_at) VALUES (?, ?, NULL, ?, ?, ?, ?)`)
      .run(ids.messageId, agentId, role, encodeText(content), metadata === null ? null : encodeJson(metadata), timestamp)
    this.#insertTurnGroup(ids.turnGroupId, agentId, groupKind, 'COMPLETE', timestamp)
    const ordinal = this.#nextOrdinal('context_items', 'agent_id', agentId)
    this.#database.prepare(`INSERT INTO context_items(id, agent_id, turn_group_id, turn_group_ordinal, kind, source_id, role, content, ordinal, visible, locked, revision, created_at, updated_at, metadata_json) VALUES (?, ?, ?, 0, 'message', ?, ?, ?, ?, 1, 0, 0, ?, ?, ?)`)
      .run(ids.contextId, agentId, ids.turnGroupId, ids.messageId, role, encodeText(content), ordinal, timestamp, timestamp, metadata === null ? null : encodeJson(metadata))
    this.#touchContext(agentId)
  }

  #insertQueuedMessage(
    projectId: string,
    agentId: string,
    content: string,
    sourceAgentId: string | undefined,
    ids: MessageIds,
    timestamp: string,
    allowCrossSession = false,
    authorization?: RunAuthority
  ): { readonly message: Document; readonly pending: Document; readonly run: Document } {
    const agent = this.#require('agents', agentId)
    this.#ownedTask(String(agent.task_id), projectId)
    const active = this.#database.prepare(`SELECT * FROM runs WHERE id = ? AND agent_id = ? AND state != 'TERMINAL'`).get(ids.runId, agentId) as Row | undefined
    if (active !== undefined) assertSameAuthority(storedAuthority(decodeJson(active.authorization_json)), authorization)
    this.#assertPendingAuthority(this.#all('SELECT message_id FROM pending_messages WHERE agent_id = ?', agentId), authorization)
    let sourceSessionId: string | undefined
    if (sourceAgentId !== undefined) {
      const source = this.#require('agents', sourceAgentId)
      sourceSessionId = String(source.session_id)
      if (!allowCrossSession) {
        this.#ownedTask(String(source.task_id), projectId)
        if (source.session_id !== agent.session_id) fail('AGENT_NOT_FOUND', 404, 'Cross-Agent Messages must remain inside one Session.')
      }
    }
    const metadata = encodeJson({ ingress_origin: sourceAgentId === undefined ? 'user' : 'agent', authorization: authorityJson(authorization),
      ...(sourceAgentId === undefined ? {} : { source_agent_id: sourceAgentId, source_session_id: sourceSessionId as string }) })
    const pendingOrdinal = this.#nextOrdinal('pending_messages', 'agent_id', agentId)
    this.#database.prepare(`INSERT INTO messages(id, agent_id, source_agent_id, role, content, metadata_json, created_at) VALUES (?, ?, ?, 'user', ?, ?, ?)`)
      .run(ids.messageId, agentId, sourceAgentId ?? null, encodeText(content), metadata, timestamp)
    this.#database.prepare(`INSERT INTO pending_messages(id, agent_id, message_id, source_agent_id, content, ordinal, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`)
      .run(ids.pendingId, agentId, ids.messageId, sourceAgentId ?? null, encodeText(content), pendingOrdinal, timestamp, timestamp)
    if (agent.state === 'IDLE' || agent.state === 'STOPPED') {
      this.#insertTurnGroup(ids.turnGroupId, agentId, 'turn', 'OPEN', timestamp)
      this.#database.prepare(`INSERT INTO context_items(id, agent_id, turn_group_id, turn_group_ordinal, kind, source_id, role, content, ordinal, visible, locked, revision, created_at, updated_at, metadata_json) VALUES (?, ?, ?, 0, 'message', ?, 'user', ?, ?, 1, 0, 0, ?, ?, ?)`)
        .run(ids.contextId, agentId, ids.turnGroupId, ids.messageId, encodeText(content), this.#nextOrdinal('context_items', 'agent_id', agentId), timestamp, timestamp, metadata)
      this.#touchContext(agentId)
    }
    if (active === undefined) {
      this.#database.prepare(`INSERT INTO runs(id, agent_id, authorization_json, goal_message_ids_json, state, outcome, error_code, revision, created_at, updated_at) VALUES (?, ?, ?, zstd_encode_text('[]'), 'READY', NULL, NULL, 0, ?, ?)`)
        .run(ids.runId, agentId, encodeJson(authorityJson(authorization)), timestamp, timestamp)
    }
    return {
      message: this.getMessage(projectId, ids.messageId),
      pending: doc(this.#require('pending_messages', ids.pendingId)),
      run: doc(this.#require('runs', ids.runId))
    }
  }

  #activeRunId(agentId: string): string | undefined {
    const row = this.#database.prepare(`SELECT id FROM runs WHERE agent_id = ? AND state != 'TERMINAL'`).get(agentId) as Row | undefined
    return row === undefined ? undefined : String(row.id)
  }

  #assertPendingAuthority(pending: readonly Row[], authorization: RunAuthority | undefined): void {
    for (const entry of pending) {
      const metadata = decodeJson(this.#require('messages', String(entry.message_id)).metadata_json)
      assertSameAuthority(isJsonObject(metadata) ? storedAuthority(metadata.authorization) : undefined, authorization)
    }
  }

  #workspace(row: Row): Document {
    const paths = this.#all('SELECT path FROM workspace_paths WHERE workspace_id = ? ORDER BY ordinal', String(row.id)).map((entry) => String(entry.path))
    const value = { ...doc(row) }
    delete value.executor_ref
    return { ...value, executor_id: typeof row.executor_ref === 'string' ? row.executor_ref : String(row.executor_id), paths }
  }

  workspaceOwner(workspaceId: string): { readonly projectId: string } {
    return { projectId: String(this.#require('workspaces', workspaceId).project_id) }
  }

  /**
   * 02A `AgentSummary`. `is_subagent` and `subagent_list` are derived rather than stored, per the
   * architecture. `project_id`, `aggregate_session_id` and `model_reference` were absent from the
   * wire: the column is named `model`, and the other two live one join away, so a client reading
   * the documented names saw nothing.
   */
  #agent(row: Row): Document {
    const agentId = String(row.id)
    const children = this.#all('SELECT id FROM agents WHERE parent_agent_id = ? ORDER BY created_at, id', agentId).map((entry) => String(entry.id))
    const owner = this.#all('SELECT project_id FROM tasks WHERE id = ?', String(row.task_id))[0]
    return {
      ...doc(row),
      project_id: owner === undefined ? null : String(owner.project_id),
      aggregate_session_id: typeof row.session_id === 'string' ? row.session_id : null,
      model_reference: typeof row.model === 'string' ? row.model : null,
      is_subagent: row.parent_agent_id !== null,
      subagent_list: children
    }
  }

  #replaceWorkspacePaths(workspaceId: string, paths: readonly string[]): void {
    this.#database.prepare('DELETE FROM workspace_paths WHERE workspace_id = ?').run(workspaceId)
    const insert = this.#database.prepare('INSERT INTO workspace_paths(workspace_id, ordinal, path) VALUES (?, ?, ?)')
    paths.forEach((path, ordinal) => insert.run(workspaceId, ordinal, path))
  }

  #insertTurnGroup(idValue: string, agentId: string, kind: string, state: 'OPEN' | 'COMPLETE' | 'ABORTED', timestamp: string): void {
    const ordinal = this.#nextOrdinal('context_turn_groups', 'agent_id', agentId)
    this.#database.prepare(`INSERT INTO context_turn_groups(id, agent_id, ordinal, kind, state, revision, created_at, completed_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)`)
      .run(idValue, agentId, ordinal, kind, state, timestamp, state === 'OPEN' ? null : timestamp)
  }

  #unsettledContextItems(agentId: string): readonly string[] {
    // Follow Result -> Call provenance, including copied results in forked histories.
    return this.#all(`SELECT i.id FROM context_items i LEFT JOIN results r ON r.id = i.source_id
      LEFT JOIN calls c ON c.id = COALESCE(r.call_id, i.source_id) WHERE i.agent_id = ? AND i.kind = 'result'
      AND i.tool_call_id IS NOT NULL AND (c.id IS NULL OR (c.state != 'TERMINAL' AND c.delivery = 'foreground')
        OR c.provider_call_id IS NULL OR c.provider_call_id != i.tool_call_id OR c.capability_id != i.tool_name)`, agentId).map((row) => String(row.id))
  }

  #assertContext(agentId: string, allowOpenTail = true): ReturnType<typeof boundaryMessages> {
    const items = activeContextItems(this.#all('SELECT * FROM context_items WHERE agent_id = ? ORDER BY ordinal, id', agentId).map(doc))
    const messages = boundaryMessages(items)
    assertContextBoundaries(messages, { allowOpenTail, unsettledItemIds: this.#unsettledContextItems(agentId) })
    return messages
  }

  #touchContext(agentId: string): void {
    this.#database.prepare('UPDATE agents SET context_revision = context_revision + 1, revision = revision + 1, updated_at = ? WHERE id = ?')
      .run(now(), agentId)
    this.#syncWorkingContext(agentId)
  }

  #workingItems(agentId: string): readonly Document[] {
    return this.#all(`SELECT c.*, w.content AS content, w.snipped AS snipped FROM working_context_items w
      JOIN context_items c ON c.id = w.context_item_id WHERE w.agent_id = ? ORDER BY c.ordinal, c.id`, agentId).map(doc)
  }

  #syncWorkingContext(agentId: string): void {
    const sourceRevision = Number(this.#require('agents', agentId).context_revision)
    const current = this.#database.prepare('SELECT source_revision, prefixes_json FROM working_contexts WHERE agent_id = ?').get(agentId) as Row | undefined
    if (this.#initializing && current?.source_revision === sourceRevision) return
    const active = activeContextItems(this.#all('SELECT * FROM context_items WHERE agent_id = ? ORDER BY ordinal, id', agentId).map(doc))
    const ids = new Set(active.map((item) => stringField(item.id)))
    const remove = this.#database.prepare('DELETE FROM working_context_items WHERE context_item_id = ?')
    for (const row of this.#all('SELECT context_item_id FROM working_context_items WHERE agent_id = ?', agentId)) {
      if (!ids.has(String(row.context_item_id))) remove.run(row.context_item_id)
    }
    const upsert = this.#database.prepare(`INSERT INTO working_context_items(context_item_id, agent_id, source_revision, content)
      SELECT id, agent_id, revision, zstd_decode_text(content) FROM context_items WHERE id = ?
      ON CONFLICT(context_item_id) DO UPDATE SET source_revision = excluded.source_revision, content = excluded.content, snipped = 0
      WHERE working_context_items.source_revision != excluded.source_revision`)
    for (const item of active) upsert.run(item.id)
    if (current?.source_revision === sourceRevision) return
    this.#database.prepare(`INSERT INTO working_contexts(agent_id, source_revision, revision, digest, prefixes_json, updated_at) VALUES (?, ?, 0, ?, zstd_encode_text('[]'), ?)
      ON CONFLICT(agent_id) DO UPDATE SET source_revision = excluded.source_revision, revision = working_contexts.revision + 1,
      digest = excluded.digest, messages_json = NULL, request_frame_json = NULL, updated_at = excluded.updated_at`)
      .run(agentId, sourceRevision, digest({ items: this.#workingItems(agentId), prefixes: current === undefined ? [] : decodeJson(current.prefixes_json) }), now())
  }

  #activeProject(projectId: string): void {
    if (this.#require('projects', projectId).archived_at !== null) fail('PROJECT_ARCHIVED', 409, 'The Project is archived.')
  }

  #ownedTask(taskId: string, projectId: string): void {
    owned(this.#require('tasks', taskId), 'project_id', projectId)
  }

  #ownedAgent(agentId: string, projectId: string): void {
    this.#ownedTask(String(this.#require('agents', agentId).task_id), projectId)
  }

  #expect(row: Row, revision: number): void {
    if (Number(row.revision) !== revision) fail('REVISION_CONFLICT', 409, 'The resource changed before this command was applied.')
  }

  #require(table: string, entityId: string): Row {
    const row = this.#database.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(entityId) as Row | undefined
    if (row === undefined) fail(`${table.replaceAll('_', '').replace(/s$/, '').toUpperCase()}_NOT_FOUND`, 404, 'The requested resource does not exist.')
    const scope = this.#storageScope(table, row)
    if (scope !== undefined) this.#touchStorage(scope)
    return row
  }

  #one(sql: string, ...parameters: readonly unknown[]): Row {
    const row = this.#database.prepare(sql).get(...parameters) as Row | undefined
    if (row === undefined) fail('DATABASE_CORRUPT', 503, 'An expected database row is missing.')
    return row
  }

  /** Project Workspaces inherited by each Task, resolved in one query for the page. */
  #taskWorkspaceIds(taskIds: readonly string[]): ReadonlyMap<string, string[]> {
    const result = new Map<string, string[]>()
    if (taskIds.length === 0) return result
    const rows = this.#all(
      `SELECT t.id AS task_id, w.id AS workspace_id FROM tasks t JOIN workspaces w ON w.project_id = t.project_id WHERE t.id IN (${taskIds.map(() => '?').join(', ')}) ORDER BY w.is_default DESC, w.created_at, w.id`,
      ...taskIds
    )
    for (const row of rows) {
      const key = String(row.task_id)
      const existing = result.get(key)
      if (existing === undefined) result.set(key, [String(row.workspace_id)])
      else existing.push(String(row.workspace_id))
    }
    return result
  }

  #all(sql: string, ...parameters: readonly unknown[]): Row[] {
    return this.#database.prepare(sql).all(...parameters) as Row[]
  }

  #count(sql: string, ...parameters: readonly unknown[]): number {
    return Number(this.#one(sql, ...parameters).count)
  }

  #nextOrdinal(table: string, field: string, ownerId: string): number {
    return Number(this.#one(`SELECT COALESCE(MAX(ordinal), -1) + 1 AS ordinal FROM ${table} WHERE ${field} = ?`, ownerId).ordinal)
  }

  #page(sql: string, parameters: readonly unknown[], options: PageOptions, order = 'updated_at DESC, id DESC'): Page<Document> {
    const revision = this.stateRevision()
    const scope = digest({ sql, parameters: parameters as Json[], order })
    const offset = decodeCursor(options.cursor, revision, scope)
    const rows = this.#all(`${sql} ORDER BY ${order} LIMIT ? OFFSET ?`, ...parameters, options.limit + 1, offset)
    const items = rows.slice(0, options.limit).map(doc)
    return { items, nextCursor: rows.length > options.limit ? encodeCursor(offset + options.limit, revision, scope) : null, collectionRevision: revision }
  }
}

function turnEffectClassification(call: Document): string {
  if (call.state !== 'TERMINAL') return 'pending'
  if (call.outcome_unknown === true || call.outcome !== 'success') return 'unknown'
  if (call.capability_id === 'programmatic_tool_run') return 'coordinator'
  if (call.effect === 'workspace_write' && typeof call.capability_id === 'string'
    && ['edit_file', 'patch_file'].includes(call.capability_id)) return 'file_candidate'
  return 'other_effect'
}

/**
 * The `CallSummary.legacy_state` projection of the canonical `state`/`wait_reason` pair, per 02A §287.
 * `YIELDED` is unreachable: nothing stores a yielded flag or timestamp, so a terminal Call reports
 * `COMPLETED` regardless of outcome, exactly as the physical column allows.
 */
function legacyCallState(call: Document): string {
  const state = call.state
  if (state === 'WAITING') return call.wait_reason === 'user_input' ? 'WAITING_USER' : 'WAITING_REVIEW'
  if (state === 'RUNNING') return 'EXECUTING'
  if (state === 'TERMINAL') return 'COMPLETED'
  return 'QUEUED'
}

/** The distinct non-null string values of one field across a page of documents. */
function ids(documents: readonly Document[], field: string): readonly string[] {
  return [...new Set(documents.map((entry) => entry[field]).filter((value): value is string => typeof value === 'string'))]
}

function doc(row: Row): Document {
  const result: Record<string, Json> = {}
  for (const [key, stored] of Object.entries(row)) {
    const value = !key.endsWith('_json') && stored !== null && (stored instanceof Uint8Array || textPayloads.has(key)) ? decodeText(stored) : stored
    if (key.endsWith('_json')) {
      result[key.slice(0, -5)] = decodeJson(stored)
    }
    else if (key === 'auto_review_passed' && value === null) result[key] = null
    else if (booleans.has(key)) result[key] = Number(value) === 1
    else if (value === null || typeof value === 'string' || typeof value === 'number') result[key] = value
    else fail('DATABASE_CORRUPT', 503, 'A stored row contains an unsupported value.')
  }
  return result
}

const textPayloads = new Set(Object.values(PAYLOAD_COLUMNS).flat().filter(column => !column.endsWith('_json')))

const booleans = new Set(['is_default', 'visible', 'locked', 'turn_group_locked', 'complete', 'loaded', 'truncated', 'snipped', 'outcome_unknown', 'auto_review_passed', 'initial_step_pending', 'existed_before'])

/** The table each published entity type lives in, used to resolve its owner and revision. */
const TABLE_BY_ENTITY: Readonly<Record<string, string | undefined>> = {
  project: 'projects', workspace: 'workspaces', task: 'tasks', session: 'sessions', agent: 'agents',
  pending_message: 'pending_messages', run: 'runs', step: 'steps', model_attempt: 'model_attempts',
  call: 'calls', message: 'messages', context_item: 'context_items',
  context_override: 'context_overrides', result: 'results', artifact: 'artifacts',
  call_partition: 'call_partitions', turn_group: 'context_turn_groups', projection_decision: 'projection_decisions',
  agent_todo: 'agent_todos', side_effect_ledger: 'side_effect_ledgers'
}

/** The column naming each entity's owner, which a subscriber uses to refresh the owning view. */
const OWNERSHIP: Readonly<Record<string, { readonly column: string } | undefined>> = {
  workspace: { column: 'project_id' }, task: { column: 'project_id' }, session: { column: 'task_id' },
  agent: { column: 'session_id' }, pending_message: { column: 'agent_id' }, run: { column: 'agent_id' },
  step: { column: 'run_id' }, model_attempt: { column: 'step_id' }, call: { column: 'step_id' },
  message: { column: 'agent_id' }, context_item: { column: 'agent_id' },
  context_override: { column: 'agent_id' }, result: { column: 'call_id' }, artifact: { column: 'project_id' },
  call_partition: { column: 'step_id' }, turn_group: { column: 'agent_id' }, projection_decision: { column: 'agent_id' },
  agent_todo: { column: 'agent_id' }, side_effect_ledger: { column: 'step_id' }
}

/** The Route a subscriber re-reads for a changed entity. */
function readRouteFor(type: string, entityId: string, row?: Row): string {
  if (row === undefined && ['workspace', 'call_partition', 'turn_group', 'projection_decision', 'side_effect_ledger'].includes(type)) return '/api/v1/snapshot'
  const routes: Readonly<Record<string, string | undefined>> = {
    project: `/api/v1/projects/${entityId}`,
    workspace: `/api/v1/projects/${String(row?.project_id)}/workspaces`,
    call_partition: `/api/v1/steps/${String(row?.step_id)}/partitions`,
    turn_group: `/api/v1/agents/${String(row?.agent_id)}/context/turn-groups`,
    projection_decision: `/api/v1/agents/${String(row?.agent_id)}/context/projection/decisions`,
    agent_todo: `/api/v1/agents/${entityId}/todos`,
    side_effect_ledger: `/api/v1/steps/${String(row?.step_id)}`,
    maintenance: '/api/v1/snapshot',
    task: `/api/v1/tasks/${entityId}`,
    session: `/api/v1/sessions/${entityId}`,
    agent: `/api/v1/agents/${entityId}`,
    pending_message: `/api/v1/pending-messages/${entityId}`,
    run: `/api/v1/runs/${entityId}`,
    step: `/api/v1/steps/${entityId}`,
    model_attempt: `/api/v1/model-attempts/${entityId}`,
    call: `/api/v1/calls/${entityId}`,
    message: `/api/v1/messages/${entityId}`,
    context_item: `/api/v1/context/${entityId}`,
    context_override: `/api/v1/context-overrides/${entityId}`,
    result: `/api/v1/results/${entityId}`,
    artifact: `/api/v1/artifacts/${entityId}/metadata`
  }
  return routes[type] ?? `/api/v1/${type}/${entityId}`
}

function projectIdOf(row: Row | undefined): string | undefined {
  return typeof row?.project_id === 'string' ? row.project_id : undefined
}

function optionalScopeId(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/**
 * How many Runs a Session Snapshot carries. Read on every panel poll, so it is a window rather than the
 * Session's whole history; the paged Run Route is where the rest lives.
 */
const SNAPSHOT_RUN_LIMIT = 50

function dedupeById(documents: readonly Document[]): readonly Document[] {
  const byId = new Map<string, Document>()
  for (const entry of documents) {
    if (typeof entry.id === 'string' && !byId.has(entry.id)) byId.set(entry.id, entry)
  }
  return [...byId.values()]
}

/**
 * 02A `AttentionItem` for the Session Snapshot: the Calls that cannot progress without the user.
 * Derived rather than stored -- `attention.required` is an event, and a client that reconnects after
 * one was emitted still has to be able to see what is waiting.
 */
function attentionItems(calls: readonly Document[]): readonly Document[] {
  return calls
    .filter((call) => call.state === 'WAITING')
    .map((call) => ({
      code: call.wait_reason === 'user_input' ? 'CALL_WAITING_USER' : 'CALL_WAITING_REVIEW',
      entity_type: 'call',
      entity_id: call.call_id ?? null,
      agent_id: call.agent_id ?? null
    }))
}

/**
 * The one row to hop through to reach an Agent, for the entities that do not carry `agent_id`
 * themselves. Everything else either has the column or has no Agent at all.
 */
const SCOPE_PARENT: Readonly<Record<string, { readonly type: string; readonly table: string; readonly column: string } | undefined>> = {
  step: { type: 'run', table: 'runs', column: 'run_id' },
  call_partition: { type: 'step', table: 'steps', column: 'step_id' },
  side_effect_ledger: { type: 'step', table: 'steps', column: 'step_id' },
  result: { type: 'call', table: 'calls', column: 'call_id' }
}

/**
 * Turns a duplicate Workspace name into the rejection it is. `WORKSPACE_NAME_INVALID` is the closest
 * documented code -- 07 lists no duplicate-name code -- so the message carries the detail.
 */
function uniqueName(name: string, write: () => void): void {
  try {
    write()
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
    if (code === 'SQLITE_CONSTRAINT_UNIQUE') {
      fail('WORKSPACE_NAME_INVALID', 422, `A Workspace named ${name} already exists in this Project.`)
    }
    throw error
  }
}

function refs(...entries: readonly (readonly [string, string])[]): readonly EntityRef[] {
  return entries.map(([type, entryId]) => ({ type, id: entryId }))
}

function messageIdsForWrite(runId = id('run')): MessageIds {
  return {
    messageId: id('message'),
    pendingId: id('pending'),
    runId,
    contextId: id('context'),
    turnGroupId: id('turn')
  }
}

function messageRefs(ids: MessageIds): readonly (readonly [string, string])[] {
  return [
    ['message', ids.messageId],
    ['pending_message', ids.pendingId],
    ['run', ids.runId],
    ['turn_group', ids.turnGroupId],
    ['context_item', ids.contextId]
  ]
}

function owned(row: Row, field: string, expected: string): void {
  if (String(row[field]) !== expected) fail('PROJECT_NOT_FOUND', 404, 'The requested resource does not belong to the Project.')
}

function encodeCursor(offset: number, revision: number, scope: string): string {
  return Buffer.from(JSON.stringify({ offset, revision, scope })).toString('base64url')
}

function decodeCursor(cursor: string | undefined, revision: number, scope: string): number {
  if (cursor === undefined) return 0
  let value: unknown
  try { value = JSON.parse(Buffer.from(cursor, 'base64url').toString()) } catch { fail('CURSOR_INVALID', 400, 'The cursor is invalid.') }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail('CURSOR_INVALID', 400, 'The cursor is invalid.')
  const parsed = value as Readonly<Record<string, unknown>>
  if (!Number.isSafeInteger(parsed.offset) || typeof parsed.offset !== 'number' || parsed.offset < 0 || typeof parsed.revision !== 'number' || typeof parsed.scope !== 'string') fail('CURSOR_INVALID', 400, 'The cursor is invalid.')
  if (parsed.scope !== scope) fail('CURSOR_INVALID', 400, 'The cursor belongs to another collection.')
  if (parsed.revision !== revision) fail('PAGE_REVISION_CONFLICT', 409, 'The paged collection changed.')
  return parsed.offset
}

function validateAnswer(prompt: Readonly<Record<string, Json>> | null, answer: Json): void {
  if (answer === null) fail('USER_INPUT_INVALID', 422, 'A user answer is required.')
  if (prompt?.kind === 'policy_approval') {
    if (policyAnswer(answer) === null) fail('USER_INPUT_INVALID', 422, 'The policy answer must approve or reject the Call.')
    return
  }
  if (prompt?.kind === 'mcp_input_required') {
    if (jsonRecord(answer) === null) fail('USER_INPUT_INVALID', 422, 'MCP input responses must be an object.')
    return
  }
  if (prompt?.kind !== 'question') return
  const answers = Array.isArray(answer) ? answer : [answer]
  if (answers.length === 0 || (Array.isArray(answer) && prompt.multi_select !== true)) fail('USER_INPUT_INVALID', 422, 'The question accepts a non-empty answer of the configured shape.')
  const options: string[] = []
  if (Array.isArray(prompt.options)) {
    for (const entry of prompt.options as readonly Json[]) {
      const value = jsonRecord(entry)?.value
      if (typeof value === 'string') options.push(value)
    }
  }
  if (prompt.allow_freeform === false && answers.some((entry) => typeof entry !== 'string' || !options.includes(entry))) {
    fail('USER_INPUT_INVALID', 422, 'The answer is not one of the configured options.')
  }
}

function policyAnswer(value: Json): 'approve' | 'reject' | null {
  const selected = typeof value === 'string' ? value : jsonRecord(value)?.decision
  return selected === 'approve' || selected === 'reject' ? selected : null
}

function ingressResultReference(projectId: string, operation: string, response: Json): Json {
  const reference: Record<string, Json> = { project_id: projectId }
  const value = jsonRecord(response)
  if (value === null) return reference
  const direct = operation === 'session.create' ? 'session' : operation === 'call.create' ? 'call' : undefined
  if (direct !== undefined && typeof value.id === 'string') reference[`${direct}_id`] = value.id
  for (const name of ['session', 'agent', 'message', 'pending', 'run', 'call']) {
    const nested = jsonRecord(value[name])
    if (typeof nested?.id === 'string') reference[`${name}_id`] = nested.id
  }
  return reference
}

function eventLogFailed(eventLog: EventLog | undefined): boolean {
  return eventLog?.failed === true
}

function stringField(value: Json | undefined): string {
  if (typeof value !== 'string') fail('DATABASE_CORRUPT', 503, 'A stored string field is invalid.')
  return value
}

function strings(value: Json): readonly string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) fail('DATABASE_CORRUPT', 503, 'A stored string list is invalid.')
  return value as readonly string[]
}

function messageIngressResponse(value: Document): { readonly message: Document; readonly pending: Document; readonly run: Document } {
  return {
    message: documentField(value.message),
    pending: documentField(value.pending),
    run: documentField(value.run)
  }
}

function documentField(value: Json | undefined): Document {
  if (!isJsonObject(value)) fail('DATABASE_CORRUPT', 503, 'An ingress response field is invalid.')
  return value
}

function isJsonObject(value: Json | undefined): value is Document {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function authorityJson(authority: RunAuthority | undefined): Json {
  return authority === undefined ? null : {
    clientId: authority.clientId, authEpoch: authority.authEpoch, policyRevision: authority.policyRevision,
    permissions: authority.permissions, projectIds: authority.projectIds
  }
}

function storedAuthority(value: Json | undefined): RunAuthority | undefined {
  if (value === undefined || value === null) return undefined
  if (!isJsonObject(value) || typeof value.clientId !== 'string' || value.clientId.length === 0
    || typeof value.authEpoch !== 'number' || !Number.isSafeInteger(value.authEpoch) || value.authEpoch < 0
    || typeof value.policyRevision !== 'number' || !Number.isSafeInteger(value.policyRevision) || value.policyRevision < 0
    || !Array.isArray(value.permissions) || value.permissions.some(permission => typeof permission !== 'string' || !(ACCESS_PERMISSIONS as readonly string[]).includes(permission))
    || !Array.isArray(value.projectIds) || value.projectIds.some(project => typeof project !== 'string' || project.length === 0)) {
    fail('DATABASE_CORRUPT', 503, 'A stored execution authority is invalid.')
  }
  return value as unknown as RunAuthority
}

function assertSameAuthority(left: RunAuthority | undefined, right: RunAuthority | undefined): void {
  const normalized = (value: RunAuthority | undefined): Json => value === undefined ? null : {
    clientId: value.clientId, authEpoch: value.authEpoch,
    permissions: [...value.permissions].sort(), projectIds: [...value.projectIds].sort()
  }
  if (digest(normalized(left)) !== digest(normalized(right))) {
    fail('RUN_AUTHORITY_CONFLICT', 409, 'Pending input and an active Run must have the same originating authority. Finish or cancel that work and clear incompatible pending input first.')
  }
}

function inheritAuthority(parent: RunAuthority | undefined, authorization: RunAuthority | undefined): RunAuthority | undefined {
  if (parent === undefined) return authorization
  if (authorization === undefined) return parent
  if (parent.clientId !== authorization.clientId || parent.authEpoch !== authorization.authEpoch) {
    fail('RUN_AUTHORITY_CONFLICT', 409, 'Derived work must retain its originating principal.')
  }
  return { ...authorization, permissions: parent.permissions.filter(permission => authorization.permissions.includes(permission)),
    projectIds: intersectProjects(parent.projectIds, authorization.projectIds) }
}

function rawJson(table: string, row: Row): Json {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => {
    if (value !== null && PAYLOAD_COLUMNS[table]?.includes(key)) return [key, decodeText(value)]
    if (value === null || typeof value === 'string' || typeof value === 'number') return [key, value]
    fail('DATABASE_CORRUPT', 503, 'A database row cannot be exported.')
  }))
}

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
