import type { Observability } from '../runtime/observability.js'
import { assertContextBoundaries, boundaryMessages, contextToolCalls } from '../core/context-boundaries.js'
import { digest, id, json, jsonRecord, now } from '../core/codec.js'
import { fail, type ChangedEntity, type ChangeSet, type EntityRef, type Json, type ModelResponse, type Page, type ResultEnvelope } from '../core/domain.js'
import type { EventBus } from '../runtime/events.js'
import { estimateTokens, tokenSlice } from '../runtime/tokenizer.js'
import { isWaitTool } from '../runtime/time.js'
import { backgroundReceipt } from '../core/call-receipt.js'
import { activeContextItems } from '../core/context.js'
import { webActivity } from '../core/web-activity.js'
import type { RunAuthority } from '../contracts/authorization.js'
import type { Sqlite, SqliteStatement } from './database.js'
import { EventLogCapture } from './event-log-capture.js'
import type { EventLog } from './event-log.js'
import { decodeJson, decodeText, encodeJson, encodeText } from './compression.js'
import { projectResult } from './projections/result.js'
import { StorageTemperature } from './storage-temperature.js'
import {
  authorityJson,
  CONTEXT_WITH_GROUP,
  decodeCursor,
  doc,
  encodeCursor,
  ENTITY_META_COLUMNS,
  ids,
  ingressResultReference,
  isJsonObject,
  limitedAuthority,
  optionalScopeId,
  owned,
  OWNERSHIP,
  projectIdOf,
  readRouteFor,
  refs,
  SCOPE_PARENT,
  storedAuthority,
  stringField,
  strings,
  TABLE_BY_ENTITY
} from './row-codec.js'
import type { AgentCreate, Document, IngressCommand, MessageIds, PageOptions, Row, StorageMaintenanceOptions } from './types.js'

const STATEMENT_CACHE_LIMIT = 512

export class StoreKernel {
  readonly database: Sqlite
  readonly events: EventBus
  readonly eventLog: EventLog | undefined
  readonly mirror: EventLogCapture | undefined
  readonly observability: Observability | undefined
  readonly temperature: StorageTemperature
  // Runtime eviction must not discard in-memory Agent state. Never include it in the database or event log.
  readonly programStates = new Map<string, Map<string, string>>()

  readonly #originalPrepare: unknown
  readonly #statements = new Map<string, SqliteStatement>()
  #batchChanges: EntityRef[] | undefined

  constructor(database: Sqlite, events: EventBus, eventLog?: EventLog, observability?: Observability, storage: StorageMaintenanceOptions = {}) {
    this.database = database
    this.events = events
    this.eventLog = eventLog
    this.mirror = eventLog && new EventLogCapture(database)
    this.observability = observability
    this.#originalPrepare = Reflect.get(database, 'prepare')
    this.temperature = new StorageTemperature(
      database,
      sql => this.prepare(sql),
      () => Reflect.get(this.database, 'prepare') !== this.#originalPrepare,
      this.mirror,
      observability,
      storage
    )
    this.database.transaction(() => {
      for (const row of this.all('SELECT id FROM agents')) this.syncWorkingContext(String(row.id))
    })()
    this.temperature.finishInit()
  }

  prepare(sql: string): SqliteStatement {
    // Respect dynamic instrumentation (e.g. test spies on db.prepare).
    if (Reflect.get(this.database, 'prepare') !== this.#originalPrepare) return this.database.prepare(sql)
    let statement = this.#statements.get(sql)
    if (statement === undefined) {
      statement = this.database.prepare(sql)
      if (this.#statements.size >= STATEMENT_CACHE_LIMIT) {
        const oldest = this.#statements.keys().next().value
        if (oldest !== undefined) this.#statements.delete(oldest)
      }
      this.#statements.set(sql, statement)
    }
    return statement
  }

  async close(): Promise<void> {
    this.programStates.clear()
    this.#statements.clear()
    try {
      await this.temperature.close()
    } finally {
      try { await this.eventLog?.close() } finally { this.database.close() }
    }
  }

  stateRevision(): number {
    return Number(this.one('SELECT state_revision FROM instance WHERE id = 1').state_revision)
  }

  commitBatch(projectId: string, command: () => readonly string[]): readonly string[] {
    const changes: EntityRef[] = []
    return this.write(projectId, changes, () => {
      this.#batchChanges = changes
      try { return command() } finally { this.#batchChanges = undefined }
    })
  }

  write<T>(projectId: string, changes: readonly EntityRef[], command: () => T): T {
    if (this.#batchChanges !== undefined) {
      const value = command()
      this.#batchChanges.push(...changes)
      return value
    }
    const previous = this.observability === undefined ? new Map<string, string>() : this.observationStates(changes)
    const before = new Map(changes.map((entry) => [`${entry.type}:${entry.id}`, this.describeChange(entry)]))
    const transaction = this.database.transaction(() => {
      const value = command()
      this.prepare('UPDATE instance SET state_revision = state_revision + 1 WHERE id = 1').run()
      const snapshot = this.eventLog?.failed
        ? (this.mirror?.clear(), undefined)
        : this.mirror?.capture()
      return { value, stateRevision: this.stateRevision(), snapshot }
    })
    const result = transaction()
    if (result.snapshot !== undefined) this.eventLog?.appendSnapshot(result.stateRevision, result.snapshot.rows, result.snapshot.format)
    // Resolved after the transaction commits: the owner and revision are read from the state the
    // subscriber is about to see, and an entity that is gone is reported as deleted.
    const change: ChangeSet = {
      projectId,
      stateRevision: result.stateRevision,
      changes: changes.flatMap((entry) => {
        const current = this.describeChange(entry)
        const prior = before.get(`${entry.type}:${entry.id}`)
        if (current.change === 'deleted' && prior?.change === 'deleted') return []
        return current.change === 'deleted' && prior !== undefined ? { ...prior, change: 'deleted' as const, revision: null } : current
      })
    }
    // Only release state after committed deletions, including bulk archival purges.
    if (this.programStates.size && change.changes.some(entry =>
      (entry.type === 'task' && entry.change === 'deleted') || entry.type === 'maintenance')) {
      const exists = this.prepare('SELECT 1 FROM agents WHERE id = ?')
      for (const [agentId, state] of this.programStates) {
        if (exists.get(agentId)) continue
        state.clear()
        this.programStates.delete(agentId)
      }
    }
    const scopes = new Set(change.changes.map(entry => typeof entry.task_id === 'string' ? `task:${entry.task_id}` : `project:${projectId}`))
    for (const scope of scopes) this.temperature.touch(scope)
    // Agent messages may update several Projects atomically; each subscriber sees only its scope.
    const projects = new Map<string, ChangedEntity[]>()
    for (const entry of change.changes) {
      const owner = entry.project_id ?? projectId
      const entries = projects.get(owner) ?? []
      entries.push(entry)
      projects.set(owner, entries)
    }
    if (projects.size === 0) projects.set(projectId, [])
    for (const [owner, entries] of projects) this.events.publish({ ...change, projectId: owner, changes: entries })
    this.observe(changes, previous)
    return result.value
  }

  observationStates(changes: readonly EntityRef[]): Map<string, string> {
    const values = new Map<string, string>()
    for (const entry of changes) {
      if (!['call', 'run', 'agent'].includes(entry.type)) continue
      const row = this.prepare(`SELECT state, ${entry.type === 'agent' ? 'NULL' : 'outcome'} AS outcome FROM ${entry.type}s WHERE id = ?`).get(entry.id) as Row | undefined
      if (row !== undefined) values.set(`${entry.type}:${entry.id}`, `${String(row.state)}:${String(row.outcome)}`)
    }
    return values
  }

  observe(changes: readonly EntityRef[], previous = new Map<string, string>()): void {
    if (this.observability === undefined) return
    const seen = new Set<string>()
    for (const entry of changes) {
      const key = `${entry.type}:${entry.id}`
      if (seen.has(key) || !['call', 'run', 'agent'].includes(entry.type)) continue
      seen.add(key)
      const cols = entry.type === 'call'
        ? 'project_id, agent_id, state, outcome, outcome_unknown'
        : entry.type === 'run'
          ? 'agent_id, state, outcome, error_code'
          : 'state'
      const row = this.prepare(`SELECT ${cols} FROM ${entry.type}s WHERE id = ?`).get(entry.id) as Row | undefined
      if (row === undefined || previous.get(key) === `${String(row.state)}:${typeof row.outcome === 'string' ? row.outcome : 'null'}`) continue
      const result = entry.type === 'call' ? this.prepare('SELECT error_code FROM results WHERE call_id = ?').get(entry.id) as Row | undefined : undefined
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

  describeChange(entry: EntityRef): ChangedEntity {
    const owner = OWNERSHIP[entry.type]
    const table = TABLE_BY_ENTITY[entry.type]
    const columns = ENTITY_META_COLUMNS[entry.type] ?? 'id'
    const row = table === undefined
      ? undefined
      : this.prepare(`SELECT ${columns} FROM ${table} WHERE ${entry.type === 'agent_todo' ? 'agent_id' : 'id'} = ?`).get(entry.id) as Row | undefined
    const ownerId = owner === undefined || row === undefined ? null : row[owner.column]
    return {
      type: entry.type,
      id: entry.id,
      entity_type: entry.type,
      entity_id: entry.id,
      owner_id: typeof ownerId === 'string' ? ownerId : null,
      read_route: readRouteFor(entry.type, entry.id, row),
      revision: typeof row?.revision === 'number' ? row.revision : null,
      change: row === undefined && table !== undefined ? 'deleted' : 'updated',
      ...this.#changeScope(entry.type, row)
    }
  }

  #changeScope(type: string, row: Row | undefined): Readonly<Record<string, string>> {
    if (row === undefined) return {}
    const agentId = this.#scopeAgentId(type, row)
    const agent = agentId === null
      ? undefined
      : this.prepare('SELECT task_id, session_id FROM agents WHERE id = ?').get(agentId) as Row | undefined
    const sessionId = type === 'session' ? optionalScopeId(row.id) : optionalScopeId(agent?.session_id)
    const taskId = type === 'task'
      ? optionalScopeId(row.id)
      : type === 'session' ? optionalScopeId(row.task_id) : optionalScopeId(agent?.task_id)
    const projectId = type === 'project'
      ? optionalScopeId(row.id)
      : projectIdOf(row) ?? (taskId === undefined ? undefined : optionalScopeId((this.prepare('SELECT project_id FROM tasks WHERE id = ?').get(taskId) as Row | undefined)?.project_id))
    return {
      ...(agentId === null ? {} : { agent_id: agentId }),
      ...(sessionId === undefined ? {} : { session_id: sessionId }),
      ...(taskId === undefined ? {} : { task_id: taskId }),
      ...(projectId === undefined ? {} : { project_id: projectId })
    }
  }

  #scopeAgentId(type: string, row: Row): string | null {
    if (type === 'agent') return typeof row.id === 'string' ? row.id : null
    if (typeof row.agent_id === 'string') return row.agent_id
    const parent = SCOPE_PARENT[type]
    if (parent === undefined) return null
    const parentId = row[parent.column]
    if (typeof parentId !== 'string') return null
    const parentRow = this.prepare(`SELECT ${parent.select} FROM ${parent.table} WHERE id = ?`).get(parentId) as Row | undefined
    return parentRow === undefined ? null : this.#scopeAgentId(parent.type, parentRow)
  }

  activeProject(projectId: string): void {
    const row = this.prepare('SELECT archived_at FROM projects WHERE id = ?').get(projectId) as Row | undefined
    if (row === undefined) fail('PROJECT_NOT_FOUND', 404, 'The requested resource does not exist.')
    this.temperature.touch(`project:${projectId}`)
    if (row.archived_at !== null) fail('PROJECT_ARCHIVED', 409, 'The Project is archived.')
  }

  requireProject(projectId: string): void {
    const row = this.prepare('SELECT id FROM projects WHERE id = ?').get(projectId) as Row | undefined
    if (row === undefined) fail('PROJECT_NOT_FOUND', 404, 'The requested resource does not exist.')
    this.temperature.touch(`project:${projectId}`)
  }

  ownedTask(taskId: string, projectId: string): void {
    const row = this.prepare('SELECT project_id FROM tasks WHERE id = ?').get(taskId) as Row | undefined
    if (row === undefined) fail('TASK_NOT_FOUND', 404, 'The requested resource does not exist.')
    owned(row, 'project_id', projectId)
    this.temperature.touch(`task:${taskId}`)
  }

  ownedAgent(agentId: string, projectId: string): void {
    const row = this.prepare('SELECT a.task_id, t.project_id FROM agents a JOIN tasks t ON t.id = a.task_id WHERE a.id = ?').get(agentId) as Row | undefined
    if (row === undefined) fail('AGENT_NOT_FOUND', 404, 'The requested resource does not exist.')
    owned(row, 'project_id', projectId)
    this.temperature.touch(`task:${String(row.task_id)}`)
  }

  expect(row: Row, revision: number): void {
    if (Number(row.revision) !== revision) fail('REVISION_CONFLICT', 409, 'The resource changed before this command was applied.')
  }

  require(table: string, entityId: string): Row {
    const row = this.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(entityId) as Row | undefined
    if (row === undefined) fail(`${table.replaceAll('_', '').replace(/s$/, '').toUpperCase()}_NOT_FOUND`, 404, 'The requested resource does not exist.')
    const scope = this.temperature.scopeFor(table, row)
    if (scope !== undefined) this.temperature.touch(scope)
    return row
  }

  one(sql: string, ...parameters: readonly unknown[]): Row {
    const row = this.prepare(sql).get(...parameters) as Row | undefined
    if (row === undefined) fail('DATABASE_CORRUPT', 503, 'An expected database row is missing.')
    return row
  }

  all(sql: string, ...parameters: readonly unknown[]): Row[] {
    return this.prepare(sql).all(...parameters) as Row[]
  }

  count(sql: string, ...parameters: readonly unknown[]): number {
    return Number(this.one(sql, ...parameters).count)
  }

  nextOrdinal(table: string, field: string, ownerId: string): number {
    return Number(this.one(`SELECT COALESCE(MAX(ordinal), -1) + 1 AS ordinal FROM ${table} WHERE ${field} = ?`, ownerId).ordinal)
  }

  page(sql: string, parameters: readonly unknown[], options: PageOptions, order = 'updated_at DESC, id DESC'): Page<Document> {
    if (!Number.isSafeInteger(options.limit) || options.limit < 1) {
      fail('INVALID_INPUT', 400, 'Page limit must be a positive integer.')
    }
    const revision = this.stateRevision()
    const scope = digest({ sql, parameters: parameters as Json[], order })
    const offset = decodeCursor(options.cursor, revision, scope)
    const rows = this.all(`${sql} ORDER BY ${order} LIMIT ? OFFSET ?`, ...parameters, options.limit + 1, offset)
    const items = rows.slice(0, options.limit).map(doc)
    return { items, nextCursor: rows.length > options.limit ? encodeCursor(offset + options.limit, revision, scope) : null, collectionRevision: revision }
  }

  byId(table: string, column: string, keys: readonly string[], select = '*'): ReadonlyMap<string, Document> {
    if (keys.length === 0) return new Map()
    const rows = this.all(`SELECT ${select} FROM ${table} WHERE ${column} IN (SELECT value FROM json_each(?))`, JSON.stringify(keys))
    return new Map(rows.map((row) => [String(row[column]), doc(row)]))
  }

  ingressReplay(input: IngressCommand): Document | null {
    const row = this.prepare('SELECT operation, request_digest, response_json, scope_key, response_pruned_at, result_reference_json FROM ingress_requests WHERE client_id = ? AND key = ?')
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
    this.temperature.touch(String(row.scope_key))
    const value = decodeJson(row.response_json)
    if (!isJsonObject(value)) fail('DATABASE_CORRUPT', 503, 'An ingress response is invalid.')
    return value
  }

  recordIngress(projectId: string, input: IngressCommand, response: Json): void {
    let scope: string | undefined
    if (isJsonObject(response)) {
      scope = this.temperature.scopeFor('', response)
      for (const value of Object.values(response)) {
        if (scope?.startsWith('task:')) break
        if (isJsonObject(value)) scope = this.temperature.scopeFor('', value) ?? scope
      }
    }
    scope ??= `project:${projectId}`
    this.temperature.touch(scope)
    this.prepare('INSERT INTO ingress_requests(client_id, key, operation, request_digest, response_json, result_reference_json, created_at, scope_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(input.clientId, input.key, input.operation, input.digest, encodeJson(response), encodeJson(ingressResultReference(projectId, input.operation, response)), now(), scope)
  }

  // --- Shared Entity Readers & Domain Primitives ---

  getProject(projectId: string): Document {
    return doc(this.require('projects', projectId))
  }

  workspace(row: Row): Document {
    const paths = this.all('SELECT path FROM workspace_paths WHERE workspace_id = ? ORDER BY ordinal', String(row.id)).map((entry) => String(entry.path))
    const value = { ...doc(row) }
    delete value.executor_ref
    return { ...value, executor_id: typeof row.executor_ref === 'string' ? row.executor_ref : String(row.executor_id), paths }
  }

  replaceWorkspacePaths(workspaceId: string, paths: readonly string[]): void {
    this.prepare('DELETE FROM workspace_paths WHERE workspace_id = ?').run(workspaceId)
    const insert = this.prepare('INSERT INTO workspace_paths(workspace_id, ordinal, path) VALUES (?, ?, ?)')
    paths.forEach((path, ordinal) => insert.run(workspaceId, ordinal, path))
  }

  listWorkspaces(projectId: string): readonly Document[] {
    this.requireProject(projectId)
    return this.all('SELECT * FROM workspaces WHERE project_id = ? ORDER BY is_default DESC, name, id', projectId).map((row) => this.workspace(row))
  }

  defaultWorkspace(projectId: string): Document {
    this.requireProject(projectId)
    return this.workspace(this.one('SELECT * FROM workspaces WHERE project_id = ? AND is_default = 1', projectId))
  }

  getWorkspace(projectId: string, workspaceId: string): Document {
    const row = this.require('workspaces', workspaceId)
    owned(row, 'project_id', projectId)
    return this.workspace(row)
  }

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

  taskWorkspaceIds(taskIds: readonly string[]): ReadonlyMap<string, string[]> {
    const result = new Map<string, string[]>()
    if (taskIds.length === 0) return result
    const rows = this.all(
      `SELECT t.id AS task_id, w.id AS workspace_id FROM tasks t JOIN workspaces w ON w.project_id = t.project_id WHERE t.id IN (SELECT value FROM json_each(?)) ORDER BY w.is_default DESC, w.created_at, w.id`,
      JSON.stringify(taskIds)
    )
    for (const row of rows) {
      const key = String(row.task_id)
      const existing = result.get(key)
      if (existing === undefined) result.set(key, [String(row.workspace_id)])
      else existing.push(String(row.workspace_id))
    }
    return result
  }

  getTask(projectId: string, taskId: string): Document {
    const row = this.require('tasks', taskId)
    owned(row, 'project_id', projectId)
    const value = doc(row)
    return {
      ...value,
      workspace_ids: this.taskWorkspaceIds([taskId]).get(taskId) ?? [],
      purge_after: value.purge_after ?? null
    }
  }

  getSession(projectId: string, sessionId: string): Document {
    const row = this.require('sessions', sessionId)
    this.ownedTask(String(row.task_id), projectId)
    return this.sessionSummary(doc(row), projectId)
  }

  sessionSummary(session: Document, projectId: string): Document {
    const sessionId = stringField(session.id)
    const rootAgent = this.prepare(
      'SELECT id FROM agents WHERE session_id = ? AND parent_agent_id IS NULL ORDER BY created_at, id LIMIT 1'
    ).get(sessionId) as Row | undefined
    const liveRuns = this.all("SELECT r.id, r.state FROM runs r JOIN agents a ON a.id = r.agent_id WHERE a.session_id = ? AND r.state != 'TERMINAL'", sessionId)
    const phases = liveRuns.map(run => this.runPhase(doc(run)))
    const waiting = phases.filter(phase => phase === 'WAITING_USER').length
    const running = phases.filter(phase => phase !== 'WAITING_USER' && phase !== 'QUEUED').length
    const latest = this.prepare(
      `SELECT r.outcome FROM runs r JOIN agents a ON a.id = r.agent_id
       WHERE a.session_id = ? AND r.state = 'TERMINAL'
       ORDER BY r.created_at DESC, r.id DESC LIMIT 1`
    ).get(sessionId) as Row | undefined
    const outcome = latest === undefined ? null : String(latest.outcome)
    return {
      ...session,
      project_id: projectId,
      root_agent_id: rootAgent === undefined ? null : String(rootAgent.id),
      active_run_count: liveRuns.length,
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

  agent(row: Row): Document {
    const agentId = String(row.id)
    const children = this.all('SELECT id FROM agents WHERE parent_agent_id = ? ORDER BY created_at, id', agentId).map((entry) => String(entry.id))
    const owner = this.prepare('SELECT project_id FROM tasks WHERE id = ?').get(String(row.task_id)) as Row | undefined
    return {
      ...doc(row),
      project_id: owner === undefined ? null : String(owner.project_id),
      aggregate_session_id: typeof row.session_id === 'string' ? row.session_id : null,
      model_reference: typeof row.model === 'string' ? row.model : null,
      is_subagent: row.parent_agent_id !== null,
      subagent_list: children
    }
  }

  getAgent(projectId: string, agentId: string): Document {
    const row = this.require('agents', agentId)
    this.ownedTask(String(row.task_id), projectId)
    return this.agent(row)
  }

  agentRuntime(agent: Document): Document {
    const agentId = stringField(agent.id)
    const working = this.prepare('SELECT revision, digest FROM working_contexts WHERE agent_id = ?').get(agentId) as Row | undefined
    const pending = this.one('SELECT COUNT(*) AS count, MAX(ordinal) AS high FROM pending_messages WHERE agent_id = ?', agentId)
    return {
      session_id: agent.session_id ?? null,
      agent_session_id: agentId,
      agent_id: agentId,
      context_revision: agent.context_revision ?? 0,
      context_high_water: this.count('SELECT COUNT(*) AS count FROM context_items WHERE agent_id = ?', agentId),
      pending_seq_high_water: Number(pending.high ?? 0),
      pending_revision: Number(pending.count ?? 0),
      work_context_revision: working === undefined ? null : Number(working.revision),
      work_context_digest: working === undefined ? null : String(working.digest),
      request_context_frame_digest: null,
      token_estimate: null
    }
  }

  assertSubagentDepth(projectId: string, parentAgentId: string): void {
    let parentRow = this.prepare('SELECT a.parent_agent_id, t.project_id FROM agents a JOIN tasks t ON t.id = a.task_id WHERE a.id = ?').get(parentAgentId) as Row | undefined
    if (parentRow === undefined) fail('AGENT_NOT_FOUND', 404, 'The requested resource does not exist.')
    owned(parentRow, 'project_id', projectId)
    const visited = new Set([parentAgentId])
    let parentDepth = 0
    while (typeof parentRow.parent_agent_id === 'string') {
      const nextId = parentRow.parent_agent_id
      if (visited.has(nextId)) fail('DATABASE_CORRUPT', 503, 'The Agent parent chain contains a cycle.')
      visited.add(nextId)
      parentRow = this.prepare('SELECT a.parent_agent_id, t.project_id FROM agents a JOIN tasks t ON t.id = a.task_id WHERE a.id = ?').get(nextId) as Row | undefined
      if (parentRow === undefined) fail('AGENT_NOT_FOUND', 404, 'The requested resource does not exist.')
      owned(parentRow, 'project_id', projectId)
      parentDepth += 1
    }
    const maxDepth = Number(this.require('projects', projectId).max_subagent_depth)
    const requestedDepth = parentDepth + 1
    if (requestedDepth > maxDepth) fail('SUBAGENT_DEPTH_EXCEEDED', 409,
      `Parent depth ${parentDepth}; requested Subagent depth ${requestedDepth} exceeds this Project's maximum of ${maxDepth}.`,
      { parent_depth: parentDepth, requested_depth: requestedDepth, max_depth: maxDepth })
  }

  isSkillDisabled(projectId: string, capabilityId: string): boolean {
    return capabilityId.startsWith('skill:') && this.prepare('SELECT 1 FROM project_disabled_skills WHERE project_id = ? AND capability_id = ?')
      .get(projectId, capabilityId) !== undefined
  }

  assertSkillEnabled(projectId: string, capabilityId: string): void {
    if (this.isSkillDisabled(projectId, capabilityId)) fail('SKILL_DISABLED', 403, `Skill ${capabilityId} is disabled for this Project.`)
  }

  deactivateSkillInstructions(agentId: string, capabilityIds: readonly string[]): void {
    if (capabilityIds.length === 0) return
    const update = this.prepare(`UPDATE context_items SET visible = 0, metadata_json = zstd_encode_text(json_set(zstd_decode_text(metadata_json), '$.active', json('false'))),
      revision = revision + 1, updated_at = ? WHERE agent_id = ? AND json_extract(zstd_decode_text(metadata_json), '$.purpose') = 'skill'
      AND json_extract(zstd_decode_text(metadata_json), '$.capability_id') = ? AND json_extract(zstd_decode_text(metadata_json), '$.active') IS NOT 0`)
    let changed = false
    const timestamp = now()
    for (const capabilityId of capabilityIds) changed = update.run(timestamp, agentId, capabilityId).changes > 0 || changed
    if (changed) this.touchContext(agentId)
  }

  listCapabilities(projectId: string, agentId: string): readonly Document[] {
    this.ownedAgent(agentId, projectId)
    return this.all(`
      SELECT a.capability_id, a.policy, CASE WHEN l.capability_id IS NULL THEN 0 ELSE 1 END AS loaded
      FROM capability_assignments a
      LEFT JOIN capability_loads l ON l.agent_id = a.agent_id AND l.capability_id = a.capability_id
      WHERE a.agent_id = ? ORDER BY a.capability_id
    `, agentId).map(doc)
  }

  isSideQuestion(projectId: string, agentId: string): boolean {
    this.ownedAgent(agentId, projectId)
    return this.prepare('SELECT 1 FROM side_questions WHERE agent_id = ?').get(agentId) !== undefined
  }

  insertAgent(projectId: string, agentId: string, input: AgentCreate, timestamp: string): Document {
    const task = this.require('tasks', input.taskId)
    owned(task, 'project_id', projectId)
    for (const capabilityId of Object.keys(input.capabilities)) this.assertSkillEnabled(projectId, capabilityId)
    const session = this.require('sessions', input.sessionId)
    if (String(session.task_id) !== input.taskId) fail('SESSION_NOT_FOUND', 404, 'The Session does not belong to the Task.')
    let parentCapabilities: ReadonlySet<string> | null = null
    if (input.parentAgentId !== undefined) {
      const parent = this.require('agents', input.parentAgentId)
      if (String(parent.task_id) !== input.taskId || String(parent.session_id) !== input.sessionId) {
        fail('AGENT_NOT_FOUND', 404, 'The parent Agent does not belong to the Session.')
      }
      this.assertSubagentDepth(projectId, input.parentAgentId)
      parentCapabilities = new Set(this.all('SELECT capability_id FROM capability_assignments WHERE agent_id = ?', input.parentAgentId).map((row) => String(row.capability_id)))
    }
    this.prepare(`INSERT INTO agents(id, task_id, session_id, parent_agent_id, name, state, model, model_reasoning_effort, policy_preset, context_revision, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'IDLE', ?, ?, ?, 0, 0, ?, ?)`)
      .run(agentId, input.taskId, input.sessionId, input.parentAgentId ?? null, input.name, input.model, input.modelReasoningEffort, input.policyPreset, timestamp, timestamp)
    const assign = this.prepare('INSERT INTO capability_assignments(agent_id, capability_id, policy, assigned_at) VALUES (?, ?, ?, ?)')
    const load = this.prepare('INSERT INTO capability_loads(agent_id, capability_id, loaded_at) VALUES (?, ?, ?)')
    for (const [capabilityId, policy] of Object.entries(input.capabilities)) {
      if (parentCapabilities !== null && !parentCapabilities.has(capabilityId)) continue
      assign.run(agentId, capabilityId, policy, timestamp)
    }
    for (const capabilityId of new Set(input.loadedCapabilities)) {
      if (input.capabilities[capabilityId] === undefined || parentCapabilities !== null && !parentCapabilities.has(capabilityId)) continue
      load.run(agentId, capabilityId, timestamp)
    }
    this.syncWorkingContext(agentId)
    return this.getAgent(projectId, agentId)
  }

  message(message: Document): Document {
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

  getMessage(projectId: string, messageId: string): Document {
    const row = this.require('messages', messageId)
    this.ownedAgent(String(row.agent_id), projectId)
    return this.message(doc(row))
  }

  getContextItem(projectId: string, contextItemId: string): Document {
    const row = this.require('context_items', contextItemId)
    this.ownedAgent(String(row.agent_id), projectId)
    return doc(this.one(`${CONTEXT_WITH_GROUP} WHERE c.id = ?`, contextItemId))
  }

  getArtifact(projectId: string, artifactId: string): Document {
    const row = this.require('artifacts', artifactId)
    owned(row, 'project_id', projectId)
    return doc(row)
  }

  getAttempt(projectId: string, attemptId: string): Document {
    const row = this.require('model_attempts', attemptId)
    this.ownedAgent(String(row.agent_id), projectId)
    return { ...doc(row), capabilities: this.all('SELECT ordinal, capability_id, schema_json FROM attempt_capabilities WHERE attempt_id = ? ORDER BY ordinal', attemptId).map(doc) }
  }

  getTodo(projectId: string, agentId: string): Document | null {
    this.ownedAgent(agentId, projectId)
    const row = this.prepare('SELECT * FROM agent_todos WHERE agent_id = ?').get(agentId) as Row | undefined
    return row === undefined ? null : doc(row)
  }

  activeRunId(agentId: string): string | undefined {
    const row = this.prepare(`SELECT id FROM runs WHERE agent_id = ? AND state != 'TERMINAL'`).get(agentId) as Row | undefined
    return row === undefined ? undefined : String(row.id)
  }

  activeRun(agentId: string): Document | null {
    const row = this.prepare(
      `SELECT * FROM runs WHERE agent_id = ? AND state <> 'TERMINAL' ORDER BY created_at DESC, id DESC LIMIT 1`
    ).get(agentId) as Row | undefined
    return row === undefined ? null : this.runSummary(doc(row))
  }

  retryableFailure(run: Document): boolean {
    if (run.outcome !== 'failed') return false
    if (run.error_code === 'COMPACTION_FAILED') return true
    if (run.error_code !== 'MODEL_STREAM_FAILED' && run.error_code !== 'MODEL_CREDENTIAL_MISSING') return false
    // Reuse the existing goal, never re-enqueue it or replay a Run that dispatched tools.
    return this.prepare(`SELECT 1 FROM steps s JOIN calls c ON c.step_id = s.id WHERE s.run_id = ? LIMIT 1`).get(run.id) === undefined
  }

  runPhase(run: Document): string {
    if (run.state === 'TERMINAL') return 'TERMINAL'
    if (run.state === 'READY') return 'QUEUED'
    const step = this.prepare("SELECT id, state FROM steps WHERE run_id = ? AND state != 'TERMINAL' ORDER BY ordinal DESC LIMIT 1").get(run.id) as Row | undefined
    return step === undefined ? 'PREPARING' : this.stepPhase(doc(step))
  }

  stepPhase(step: Document): string {
    if (step.state === 'TERMINAL') return 'TERMINAL'
    if (this.count("SELECT COUNT(*) AS count FROM model_attempts WHERE step_id = ? AND state IN ('PREPARED', 'RUNNING')", step.id) > 0) return 'MODEL_STREAMING'
    const calls = this.all("SELECT id, parent_call_id, state, wait_reason FROM calls WHERE step_id = ? AND state != 'TERMINAL'", step.id)
    // A program waiting on a nested prompt is suspended. Independent tools may still be running.
    const waitingParents = new Set(calls.filter(call => call.state === 'WAITING' && call.wait_reason === 'user_input').map(call => call.parent_call_id))
    if (calls.some(call => call.state === 'RUNNING' && !waitingParents.has(call.id))) return 'TOOLS_RUNNING'
    if (calls.some(call => call.state === 'WAITING' && call.wait_reason === 'policy_review')) return 'POLICY_REVIEW'
    if (calls.some(call => call.state === 'WAITING')) return 'WAITING_USER'
    if (calls.some(call => call.state === 'QUEUED')) return 'TOOLS_QUEUED'
    return 'PREPARING'
  }

  runSummary(run: Document): Document {
    const state = stringField(run.state)
    const outcome = typeof run.outcome === 'string' ? run.outcome : null
    const terminal: Readonly<Record<string, string>> = {
      success: 'COMPLETED', failed: 'FAILED', cancelled: 'CANCELLED', interrupted: 'INTERRUPTED'
    }
    const phase = this.runPhase(run)
    return {
      ...run,
      run_id: run.id ?? null,
      session_id: run.agent_id ?? null,
      agent_session_id: run.agent_id ?? null,
      retry_of_run_id: run.retry_of_run_id ?? null,
      retryable: this.retryableFailure(run),
      initial_step_pending: run.initial_step_pending === true,
      tool_continuation_pending: false,
      phase,
      status: state === 'TERMINAL' && outcome !== null ? terminal[outcome] ?? 'FAILED' : phase === 'WAITING_USER' ? 'WAITING' : state,
      started_at: run.started_at ?? null,
      ended_at: run.ended_at ?? null,
      error_code: run.error_code ?? null
    }
  }

  stepRuntime(step: Document): Document {
    const state = step.state ?? null
    const phase = this.stepPhase(step)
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
      status: state === 'TERMINAL' ? terminal[outcome ?? ''] ?? 'FAILED' : phase,
      phase,
      stream_closed: phase !== 'MODEL_STREAMING',
      reactive_compaction_attempted: false,
      assistant_message_id: null,
      ended_at: null,
      error_code: step.error_code ?? null,
      revision: null
    }
  }

  getRun(projectId: string, runId: string): Document {
    const row = this.require('runs', runId)
    this.ownedAgent(String(row.agent_id), projectId)
    return this.runSummary(doc(row))
  }

  getStep(projectId: string, stepId: string): Document {
    const row = this.require('steps', stepId)
    const run = this.require('runs', String(row.run_id))
    this.ownedAgent(String(run.agent_id), projectId)
    return doc(row)
  }

  runAuthority(projectId: string, runId: string): RunAuthority | undefined {
    const row = this.require('runs', runId)
    this.ownedAgent(String(row.agent_id), projectId)
    return storedAuthority(decodeJson(row.authorization_json))
  }

  stepAuthority(projectId: string, stepId: string): RunAuthority | undefined {
    return this.runAuthority(projectId, stringField(this.getStep(projectId, stepId).run_id))
  }

  activeRunAuthority(projectId: string, agentId: string): RunAuthority | undefined {
    this.ownedAgent(agentId, projectId)
    const runId = this.activeRunId(agentId)
    return runId === undefined ? undefined : this.runAuthority(projectId, runId)
  }

  inheritAgentAuthority(projectId: string, agentId: string, authorization?: RunAuthority): RunAuthority | undefined {
    return limitedAuthority(authorization, this.activeRunAuthority(projectId, agentId))
  }

  callAuthority(projectId: string, callId: string): RunAuthority | undefined {
    return storedAuthority(this.callRow(projectId, callId).authorization)
  }

  callRow(projectId: string, callId: string): Document {
    const row = this.require('calls', callId)
    owned(row, 'project_id', projectId)
    return doc(row)
  }

  getCall(projectId: string, callId: string): Document {
    const call = this.callRow(projectId, callId)
    const result = this.prepare('SELECT * FROM results WHERE call_id = ?').get(callId) as Row | undefined
    return { ...call, result: result === undefined ? null : doc(result) }
  }

  callSummaries(calls: readonly Document[]): readonly Document[] {
    const partitions = this.byId('call_partitions', 'id', ids(calls, 'partition_id'), 'id, ordinal, mode')
    const results = this.byId('results', 'call_id', ids(calls, 'id'), 'call_id, error_code')
    return calls.map((call) => {
      const partition = typeof call.partition_id === 'string' ? partitions.get(call.partition_id) ?? null : null
      const result = typeof call.id === 'string' ? results.get(call.id) ?? null : null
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
        capability_id: call.capability_id ?? null,
        policy_value: call.policy ?? null,
        effect_scope: call.effect ?? null,
        parent_call_id: call.parent_call_id ?? null,
        state: call.state ?? null,
        wait_reason: call.wait_reason ?? null,
        auto_review_passed: call.auto_review_passed ?? null,
        auto_review: call.auto_review ?? null,
        user_prompt: jsonRecord(jsonRecord(call.continuation)?.prompt),
        outcome: call.outcome ?? null,
        outcome_unknown: call.outcome_unknown === true,
        error_code: result?.error_code ?? null,
        revision: call.revision ?? null,
        created_at: call.created_at ?? null,
        updated_at: call.updated_at ?? null
      }
    })
  }

  isBackground(projectId: string, call: Document): boolean {
    return call.delivery === 'background' || (typeof call.parent_call_id === 'string' &&
      this.callRow(projectId, call.parent_call_id).delivery === 'background')
  }

  getResult(projectId: string, resultId: string): Document {
    const row = this.require('results', resultId)
    const call = this.require('calls', String(row.call_id))
    owned(call, 'project_id', projectId)
    const artifacts = this.all(`SELECT a.* FROM artifacts a JOIN result_artifacts ra ON ra.artifact_id = a.id WHERE ra.result_id = ? ORDER BY ra.rowid`, resultId).map(doc)
    return { ...doc(row), artifacts }
  }

  resultDocument(projectId: string, resultId: string): Document {
    return projectResult(this.getResult(projectId, resultId))
  }

  // A completion must never queue input or start a Run.
  idleCallEvents(call: Row, changes: EntityRef[]): void {
    if (call.delivery === 'background' && typeof call.agent_id === 'string' && !this.activeRunId(call.agent_id)) {
      this.deliverCallEvents(String(call.project_id), call.agent_id, changes)
    }
  }

  deliverCallEvents(projectId: string, agentId: string, changes?: EntityRef[]): void {
    const rows = this.all(`SELECT c.id, c.capability_id, c.outcome, r.id AS result_id, r.content_json, r.error_code, r.error_message, r.terminal_archive_json, r.archive_pending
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
      this.insertContextMessage(agentId, 'user', JSON.stringify({ tool_events: events }), ids, now(), 'ledger',
        { tool_result_ids: rows.map(row => String(row.result_id)) })
      const clearArchive = this.prepare('UPDATE results SET archive_pending = 0 WHERE id = ?')
      const markNotified = this.prepare("UPDATE calls SET delivery = 'notified' WHERE id = ?")
      for (const row of rows) {
        if (row.archive_pending === 1) clearArchive.run(row.result_id)
        markNotified.run(row.id)
      }
    }
    if (!changes) return this.write(projectId, entries, insert)
    changes.push(...entries)
    insert()
  }

  interruptCall(call: Row, errorCode: string, message: string, timestamp: string): readonly EntityRef[] {
    if (call.state === 'TERMINAL') return []
    const running = call.state === 'RUNNING'
    const outcome = errorCode === 'CALL_CANCELLED' || !running ? 'cancelled' : 'interrupted'
    const detail = running ? `${message} External side effects may already have occurred.` : message
    this.prepare("UPDATE calls SET state = 'TERMINAL', wait_reason = NULL, outcome = ?, outcome_unknown = ?, revision = revision + 1, updated_at = ? WHERE id = ?")
      .run(outcome, running ? 1 : 0, timestamp, call.id)
    const resultId = id('result')
    this.prepare('INSERT OR IGNORE INTO results(id, call_id, outcome, content_json, error_code, error_message, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(resultId, call.id, outcome, encodeJson({ error_code: errorCode, error_message: detail, outcome_unknown: running }), errorCode, encodeText(detail), timestamp)
    const changes = [...refs(['call', String(call.id)], ['result', resultId])]
    this.idleCallEvents(call, changes)
    return changes
  }

  resultContextContent(call: Row, result: Document): string {
    const artifacts = this.all('SELECT artifact_id FROM result_artifacts WHERE result_id = ? ORDER BY artifact_id', result.id).map((row) => String(row.artifact_id))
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

  insertResultContext(agentId: string, turnGroupId: string, call: Row, result: Row, timestamp: string, ordinal: number, groupOrdinal: number): string {
    const contextId = id('context')
    const content = call.delivery === 'background'
      ? JSON.stringify(backgroundReceipt(doc(call)))
      : this.resultContextContent(call, doc(result))
    this.prepare(`INSERT INTO context_items(id, agent_id, turn_group_id, turn_group_ordinal, kind, source_id, role, content, tool_call_id, tool_name, ordinal, visible, locked, revision, created_at, updated_at) VALUES (?, ?, ?, ?, 'result', ?, 'tool', ?, ?, ?, ?, 1, 0, 0, ?, ?)`)
      .run(contextId, agentId, turnGroupId, groupOrdinal, String(result.id), encodeText(content), call.provider_call_id, String(call.capability_id), ordinal, timestamp, timestamp)
    return contextId
  }

  recoverResultContext(timestamp: string, onlyAgentId?: string): readonly EntityRef[] {
    const changes: EntityRef[] = []
    const touched = new Set<string>()
    const batches = onlyAgentId === undefined
      ? this.all(`SELECT i.id FROM context_items i WHERE i.kind = 'tool_calls' AND i.visible = 1 AND i.locked = 0
        AND EXISTS (SELECT 1 FROM calls c JOIN steps s ON s.id = c.step_id JOIN results r ON r.call_id = c.id
          WHERE c.agent_id = i.agent_id AND s.turn_group_id = i.turn_group_id AND c.source = 'llm' AND c.state = 'TERMINAL'
          AND NOT EXISTS (SELECT 1 FROM context_items response WHERE response.agent_id = i.agent_id AND response.kind = 'result'
            AND response.source_id = r.id AND response.tool_call_id IS NOT NULL)) ORDER BY i.agent_id, i.ordinal`)
      : this.all(`SELECT i.id FROM context_items i WHERE i.agent_id = ? AND i.kind = 'tool_calls' AND i.visible = 1 AND i.locked = 0
        AND EXISTS (SELECT 1 FROM calls c JOIN steps s ON s.id = c.step_id JOIN results r ON r.call_id = c.id
          WHERE c.agent_id = i.agent_id AND s.turn_group_id = i.turn_group_id AND c.source = 'llm' AND c.state = 'TERMINAL'
          AND NOT EXISTS (SELECT 1 FROM context_items response WHERE response.agent_id = i.agent_id AND response.kind = 'result'
            AND response.source_id = r.id AND response.tool_call_id IS NOT NULL)) ORDER BY i.ordinal`, onlyAgentId)
    for (const { id: batchId } of batches) {
      // Earlier insertions can move this batch; always use current ordinals.
      const batch = this.require('context_items', String(batchId))
      const agentId = String(batch.agent_id)
      const groupId = String(batch.turn_group_id)
      const tools = contextToolCalls(decodeText(batch.content))
      const toolIds = new Set(tools.map((tool) => tool.id))
      const following = this.all('SELECT * FROM context_items WHERE agent_id = ? AND ordinal > ? ORDER BY ordinal', agentId, batch.ordinal)
      const existing: Row[] = []
      for (const item of following) {
        if (item.kind !== 'result' || item.turn_group_id !== groupId || !toolIds.has(String(item.tool_call_id))) break
        existing.push(item)
      }
      const present = new Set(existing.map((item) => String(item.tool_call_id)))
      if (tools.every((tool) => present.has(tool.id))) continue
      const metadata = jsonRecord(decodeJson(batch.metadata_json))
      const stepId = metadata?.source_step_id
      if (typeof stepId !== 'string') continue
      const last = existing.at(-1) ?? batch
      let ordinal = Number(last.ordinal) + 1
      let groupOrdinal = Number(last.turn_group_ordinal) + 1
      const shift = this.prepare('UPDATE context_items SET ordinal = ordinal + 1 WHERE id = ?')
      const shiftGroup = this.prepare('UPDATE context_items SET turn_group_ordinal = turn_group_ordinal + 1 WHERE id = ?')
      for (const tool of tools) {
        if (present.has(tool.id)) continue
        const candidates = this.all(`SELECT c.* FROM calls c JOIN steps s ON s.id = c.step_id
          WHERE c.agent_id = ? AND s.turn_group_id = ? AND c.source = 'llm' AND c.parent_call_id IS NULL
          AND c.provider_call_id = ? AND c.capability_id = ? AND c.step_id = ?`,
        agentId, groupId, tool.id, tool.name, stepId)
        if (candidates.length !== 1) continue
        const call = candidates[0] as Row
        if (call.state !== 'TERMINAL') continue
        const result = this.prepare('SELECT * FROM results WHERE call_id = ?').get(call.id) as Row | undefined
        if (result === undefined) continue
        // A copied/hidden/already projected response must never be resurrected or duplicated.
        if (this.count("SELECT COUNT(*) AS count FROM context_items WHERE agent_id = ? AND kind = 'result' AND source_id = ? AND tool_call_id IS NOT NULL", agentId, result.id) > 0) continue
        for (const item of this.all('SELECT id FROM context_items WHERE agent_id = ? AND ordinal >= ? ORDER BY ordinal DESC', agentId, ordinal)) shift.run(item.id)
        for (const item of this.all('SELECT id FROM context_items WHERE turn_group_id = ? AND turn_group_ordinal >= ? ORDER BY turn_group_ordinal DESC', groupId, groupOrdinal)) shiftGroup.run(item.id)
        const contextId = this.insertResultContext(agentId, groupId, call, result, timestamp, ordinal++, groupOrdinal++)
        changes.push({ type: 'context_item', id: contextId })
        touched.add(agentId)
      }
    }
    for (const agentId of touched) {
      this.touchContext(agentId)
      changes.push({ type: 'agent', id: agentId })
    }
    return changes
  }

  // --- Context & Messaging Primitives ---

  insertTurnGroup(idValue: string, agentId: string, kind: string, state: 'OPEN' | 'COMPLETE' | 'ABORTED', timestamp: string): void {
    const ordinal = this.nextOrdinal('context_turn_groups', 'agent_id', agentId)
    this.prepare(`INSERT INTO context_turn_groups(id, agent_id, ordinal, kind, state, revision, created_at, completed_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)`)
      .run(idValue, agentId, ordinal, kind, state, timestamp, state === 'OPEN' ? null : timestamp)
  }

  insertContextMessage(
    agentId: string,
    role: 'system' | 'user',
    content: string,
    messageIds: { readonly messageId: string; readonly contextId: string; readonly turnGroupId: string },
    timestamp: string,
    groupKind: 'included' | 'ledger' = 'included',
    metadata: Json | null = null
  ): void {
    const encodedMetadata = metadata === null ? null : encodeJson(metadata)
    const encodedContent = encodeText(content)
    this.prepare(`INSERT INTO messages(id, agent_id, source_agent_id, role, content, metadata_json, created_at) VALUES (?, ?, NULL, ?, ?, ?, ?)`)
      .run(messageIds.messageId, agentId, role, encodedContent, encodedMetadata, timestamp)
    this.insertTurnGroup(messageIds.turnGroupId, agentId, groupKind, 'COMPLETE', timestamp)
    const ordinal = this.nextOrdinal('context_items', 'agent_id', agentId)
    this.prepare(`INSERT INTO context_items(id, agent_id, turn_group_id, turn_group_ordinal, kind, source_id, role, content, ordinal, visible, locked, revision, created_at, updated_at, metadata_json) VALUES (?, ?, ?, 0, 'message', ?, ?, ?, ?, 1, 0, 0, ?, ?, ?)`)
      .run(messageIds.contextId, agentId, messageIds.turnGroupId, messageIds.messageId, role, encodedContent, ordinal, timestamp, timestamp, encodedMetadata)
    this.touchContext(agentId)
  }

  insertStandaloneContextMessage(agentId: string, role: 'system' | 'user' | 'assistant', content: string, kind: 'message' | 'compaction', timestamp: string, metadata: Json | null = null): void {
    const messageId = id('message')
    const turnGroupId = id('turn')
    const contextId = id('context')
    const encodedContent = encodeText(content)
    const encodedMetadata = metadata === null ? null : encodeJson(metadata)
    this.prepare(`INSERT INTO messages(id, agent_id, source_agent_id, role, content, metadata_json, created_at) VALUES (?, ?, NULL, ?, ?, ?, ?)`)
      .run(messageId, agentId, role, encodedContent, encodedMetadata, timestamp)
    this.insertTurnGroup(turnGroupId, agentId, kind === 'compaction' ? 'compaction' : 'turn', 'COMPLETE', timestamp)
    this.prepare(`INSERT INTO context_items(id, agent_id, turn_group_id, turn_group_ordinal, kind, source_id, role, content, ordinal, visible, locked, revision, created_at, updated_at, metadata_json) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, 1, 0, 0, ?, ?, ?)`)
      .run(contextId, agentId, turnGroupId, kind, messageId, role, encodedContent, this.nextOrdinal('context_items', 'agent_id', agentId), timestamp, timestamp, encodedMetadata)
    this.touchContext(agentId)
  }

  insertQueuedMessage(
    projectId: string,
    agentId: string,
    content: string,
    sourceAgentId: string | undefined,
    messageIds: MessageIds,
    timestamp: string,
    allowCrossSession = false,
    authorization?: RunAuthority
  ): { readonly message: Document; readonly pending: Document; readonly run: Document } {
    const agent = this.require('agents', agentId)
    this.ownedTask(String(agent.task_id), projectId)
    const active = this.prepare(`SELECT id FROM runs WHERE id = ? AND agent_id = ? AND state != 'TERMINAL'`).get(messageIds.runId, agentId)
    let sourceSessionId: string | undefined
    if (sourceAgentId !== undefined) {
      const source = this.require('agents', sourceAgentId)
      sourceSessionId = String(source.session_id)
      if (!allowCrossSession) {
        this.ownedTask(String(source.task_id), projectId)
        if (source.session_id !== agent.session_id) fail('AGENT_NOT_FOUND', 404, 'Cross-Agent Messages must remain inside one Session.')
      }
    }
    const metadata = encodeJson({
      ingress_origin: sourceAgentId === undefined ? 'user' : 'agent',
      authorization: authorityJson(authorization),
      ...(sourceAgentId === undefined ? {} : { source_agent_id: sourceAgentId, source_session_id: sourceSessionId as string })
    })
    const encodedContent = encodeText(content)
    const pendingOrdinal = this.nextOrdinal('pending_messages', 'agent_id', agentId)
    this.prepare(`INSERT INTO messages(id, agent_id, source_agent_id, role, content, metadata_json, created_at) VALUES (?, ?, ?, 'user', ?, ?, ?)`)
      .run(messageIds.messageId, agentId, sourceAgentId ?? null, encodedContent, metadata, timestamp)
    this.prepare(`INSERT INTO pending_messages(id, agent_id, message_id, source_agent_id, content, ordinal, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`)
      .run(messageIds.pendingId, agentId, messageIds.messageId, sourceAgentId ?? null, encodedContent, pendingOrdinal, timestamp, timestamp)
    if (agent.state === 'IDLE' || agent.state === 'STOPPED') {
      this.insertTurnGroup(messageIds.turnGroupId, agentId, 'turn', 'OPEN', timestamp)
      this.prepare(`INSERT INTO context_items(id, agent_id, turn_group_id, turn_group_ordinal, kind, source_id, role, content, ordinal, visible, locked, revision, created_at, updated_at, metadata_json) VALUES (?, ?, ?, 0, 'message', ?, 'user', ?, ?, 1, 0, 0, ?, ?, ?)`)
        .run(messageIds.contextId, agentId, messageIds.turnGroupId, messageIds.messageId, encodedContent, this.nextOrdinal('context_items', 'agent_id', agentId), timestamp, timestamp, metadata)
      this.touchContext(agentId)
    }
    if (active === undefined) {
      this.prepare(`INSERT INTO runs(id, agent_id, authorization_json, goal_message_ids_json, state, outcome, error_code, revision, created_at, updated_at) VALUES (?, ?, ?, zstd_encode_text('[]'), 'READY', NULL, NULL, 0, ?, ?)`)
        .run(messageIds.runId, agentId, encodeJson(authorityJson(authorization)), timestamp, timestamp)
    }
    return {
      message: this.getMessage(projectId, messageIds.messageId),
      pending: doc(this.require('pending_messages', messageIds.pendingId)),
      run: doc(this.require('runs', messageIds.runId))
    }
  }

  appendPendingContext(agentId: string, turnGroupId: string, pending: readonly Row[], timestamp: string): readonly EntityRef[] {
    const changes: EntityRef[] = []
    for (const entry of pending) {
      const item = this.prepare(`SELECT id, turn_group_id FROM context_items WHERE agent_id = ? AND kind = 'message' AND source_id = ?`).get(agentId, entry.message_id) as Row | undefined
      // claimRun has already placed its initial batch in this group and queue order.
      if (item?.turn_group_id === turnGroupId) continue
      const contextId = item === undefined ? id('context') : String(item.id)
      const ordinal = this.nextOrdinal('context_items', 'agent_id', agentId)
      const groupOrdinal = this.nextOrdinal('context_items', 'turn_group_id', turnGroupId)
      if (item === undefined) {
        const message = this.require('messages', String(entry.message_id))
        this.prepare(`INSERT INTO context_items(id, agent_id, turn_group_id, turn_group_ordinal, kind, source_id, role, content, ordinal, visible, locked, revision, created_at, updated_at, metadata_json) VALUES (?, ?, ?, ?, 'message', ?, 'user', ?, ?, 1, 0, 0, ?, ?, ?)`)
          .run(contextId, agentId, turnGroupId, groupOrdinal, entry.message_id, decodeText(entry.content), ordinal, timestamp, timestamp, message.metadata_json === null ? null : decodeText(message.metadata_json))
      } else {
        this.prepare('UPDATE context_items SET turn_group_id = ?, turn_group_ordinal = ?, ordinal = ?, visible = 1, revision = revision + 1, updated_at = ? WHERE id = ?')
          .run(turnGroupId, groupOrdinal, ordinal, timestamp, item.id)
        if (this.count('SELECT COUNT(*) AS count FROM context_items WHERE turn_group_id = ?', item.turn_group_id) === 0) {
          this.prepare('DELETE FROM context_turn_groups WHERE id = ? AND NOT EXISTS (SELECT 1 FROM steps WHERE turn_group_id = ?)').run(item.turn_group_id, item.turn_group_id)
          changes.push({ type: 'turn_group', id: String(item.turn_group_id) })
        }
      }
      changes.push({ type: 'context_item', id: contextId })
    }
    if (changes.length > 0) this.touchContext(agentId)
    return changes
  }

  unsettledContextItems(agentId: string): readonly string[] {
    // Follow Result -> Call provenance, including copied results in forked histories.
    return this.all(`SELECT i.id FROM context_items i LEFT JOIN results r ON r.id = i.source_id
      LEFT JOIN calls c ON c.id = COALESCE(r.call_id, i.source_id) WHERE i.agent_id = ? AND i.kind = 'result'
      AND i.tool_call_id IS NOT NULL AND (c.id IS NULL OR (c.state != 'TERMINAL' AND c.delivery = 'foreground')
        OR c.provider_call_id IS NULL OR c.provider_call_id != i.tool_call_id OR c.capability_id != i.tool_name)`, agentId).map((row) => String(row.id))
  }

  assertContext(agentId: string, allowOpenTail = true): ReturnType<typeof boundaryMessages> {
    const items = activeContextItems(this.all('SELECT * FROM context_items WHERE agent_id = ? ORDER BY ordinal, id', agentId).map(doc))
    const messages = boundaryMessages(items)
    assertContextBoundaries(messages, { allowOpenTail, unsettledItemIds: this.unsettledContextItems(agentId) })
    return messages
  }

  touchContext(agentId: string): void {
    this.prepare('UPDATE agents SET context_revision = context_revision + 1, revision = revision + 1, updated_at = ? WHERE id = ?')
      .run(now(), agentId)
    this.syncWorkingContext(agentId)
  }

  workingItems(agentId: string): readonly Document[] {
    return this.all(`SELECT c.*, w.content AS content, w.snipped AS snipped FROM working_context_items w
      JOIN context_items c ON c.id = w.context_item_id WHERE w.agent_id = ? ORDER BY c.ordinal, c.id`, agentId).map(doc)
  }

  syncWorkingContext(agentId: string): void {
    const sourceRevision = Number(this.one('SELECT context_revision FROM agents WHERE id = ?', agentId).context_revision)
    const current = this.prepare('SELECT source_revision, prefixes_json FROM working_contexts WHERE agent_id = ?').get(agentId) as Row | undefined
    if (this.temperature.initializing && current?.source_revision === sourceRevision) return
    // Only scalar metadata is needed to determine active context items; avoids decoding payload blobs.
    const active = activeContextItems(this.all('SELECT id, kind, role, visible, locked FROM context_items WHERE agent_id = ? ORDER BY ordinal, id', agentId).map(doc))
    const activeIds = new Set(active.map((item) => stringField(item.id)))
    const remove = this.prepare('DELETE FROM working_context_items WHERE context_item_id = ?')
    for (const row of this.all('SELECT context_item_id FROM working_context_items WHERE agent_id = ?', agentId)) {
      if (!activeIds.has(String(row.context_item_id))) remove.run(row.context_item_id)
    }
    const upsert = this.prepare(`INSERT INTO working_context_items(context_item_id, agent_id, source_revision, content)
      SELECT id, agent_id, revision, zstd_decode_text(content) FROM context_items WHERE id = ?
      ON CONFLICT(context_item_id) DO UPDATE SET source_revision = excluded.source_revision, content = excluded.content, snipped = 0
      WHERE working_context_items.source_revision != excluded.source_revision`)
    for (const item of active) upsert.run(item.id)
    if (current?.source_revision === sourceRevision) return
    this.prepare(`INSERT INTO working_contexts(agent_id, source_revision, revision, digest, prefixes_json, updated_at) VALUES (?, ?, 0, ?, zstd_encode_text('[]'), ?)
      ON CONFLICT(agent_id) DO UPDATE SET source_revision = excluded.source_revision, revision = working_contexts.revision + 1,
      digest = excluded.digest, messages_json = NULL, request_frame_json = NULL, updated_at = excluded.updated_at`)
      .run(agentId, sourceRevision, digest({ items: this.workingItems(agentId), prefixes: current === undefined ? [] : decodeJson(current.prefixes_json) }), now())
  }

  copyContextRange(sourceAgentId: string, targetAgentId: string, throughOrdinal: number, timestamp: string, selectedIds?: readonly string[], working = false): readonly Document[] {
    // Copy archived Full Context too, so checkpoint provenance survives independently of the parent.
    const selected = selectedIds === undefined ? undefined : new Set(selectedIds)
    let source = (working
      ? this.all(`SELECT c.*, w.content AS content, w.snipped AS snipped FROM working_context_items w
          JOIN context_items c ON c.id = w.context_item_id WHERE w.agent_id = ? AND c.ordinal <= ? AND c.visible = 1 ORDER BY c.ordinal`, sourceAgentId, throughOrdinal)
      : this.all('SELECT * FROM context_items WHERE agent_id = ? AND ordinal <= ? AND visible = 1 ORDER BY ordinal', sourceAgentId, throughOrdinal))
      .filter((row) => selected === undefined || selected.has(String(row.id)))
    if (source.length === 0 || Number(source.at(-1)?.ordinal) !== throughOrdinal) fail('CONTEXT_GROUP_INVALID', 409, 'The Context fork boundary does not exist.')
    const lastGroupId = String(source.at(-1)?.turn_group_id)
    if (!working && this.count('SELECT COUNT(*) AS count FROM context_items WHERE turn_group_id = ? AND ordinal > ?', lastGroupId, throughOrdinal) !== 0) fail('CONTEXT_GROUP_INVALID', 409, 'Context Fork must end at a complete TurnGroup boundary.')
    const active = activeContextItems(source.map(doc))
    const boundaries = assertContextBoundaries(boundaryMessages(active), { allowOpenTail: working, unsettledItemIds: this.unsettledContextItems(sourceAgentId) })
    if (working) {
      // The child inherits observations, never the parent's live execution obligations.
      const unfinished = new Set(boundaries.protectedRanges.filter((range) => !range.complete)
        .flatMap((range) => active.slice(range.start, range.end).map((row) => stringField(row.id))))
      const overrides = new Map(this.all('SELECT target_kind, target_id, instructions FROM context_overrides WHERE agent_id = ?', sourceAgentId)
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
      if (instructions !== undefined) this.insertStandaloneContextMessage(targetAgentId, 'system', instructions, 'message', timestamp)
    }
    const groupIds = new Map<string, string>()
    for (const sourceGroupId of new Set(source.map((row) => String(row.turn_group_id)))) {
      const group = this.require('context_turn_groups', sourceGroupId)
      // A failed earlier turn is settled history. It cannot itself be the fork boundary.
      const abortedHistory = !working && group.state === 'ABORTED' && sourceGroupId !== lastGroupId
      if (!working && group.state !== 'COMPLETE' && !abortedHistory) fail('CONTEXT_GROUP_INVALID', 409, 'Context Fork requires a complete boundary and no open turns.')
      const targetGroupId = id('turn')
      groupIds.set(sourceGroupId, targetGroupId)
      this.insertTurnGroup(targetGroupId, targetAgentId, String(group.kind), abortedHistory ? 'ABORTED' : 'COMPLETE', timestamp)
    }
    const insert = this.prepare(`INSERT INTO context_items(id, agent_id, turn_group_id, turn_group_ordinal, kind, source_id, role, content, tool_call_id, tool_name, ordinal, visible, locked, revision, created_at, updated_at, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`)
    const insertMessage = this.prepare(`INSERT INTO messages(id, agent_id, source_agent_id, role, content, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    const selectCoverage = this.prepare('SELECT * FROM context_compactions WHERE context_item_id = ?')
    const insertCoverage = this.prepare('INSERT INTO context_compactions(context_item_id, source_revision, covered_item_ids_json, focus) VALUES (?, ?, ?, ?)')
    const contextIds = new Map(source.map((row) => [String(row.id), id('context')]))
    let ordinal = this.nextOrdinal('context_items', 'agent_id', targetAgentId)
    for (const row of source) {
      const contextId = contextIds.get(String(row.id)) as string
      let sourceId = String(row.source_id)
      if (row.kind === 'message') {
        const messageId = id('message')
        insertMessage.run(messageId, targetAgentId, sourceAgentId, row.role, decodeText(row.content), encodeJson({
          ingress_origin: 'agent', context_copy: true,
          ...(row.metadata_json !== null && jsonRecord(decodeJson(row.metadata_json))?.purpose === 'runtime_context' ? { purpose: 'runtime_context' } : {})
        }), timestamp)
        sourceId = messageId
      } else if (row.kind !== 'result') sourceId = contextId
      const targetGroupId = groupIds.get(String(row.turn_group_id))
      if (targetGroupId === undefined) fail('DATABASE_CORRUPT', 503, 'A Context TurnGroup mapping is missing.')
      insert.run(contextId, targetAgentId, targetGroupId, row.turn_group_ordinal, row.kind, sourceId, row.role, decodeText(row.content), row.tool_call_id, row.tool_name, ordinal, row.visible, row.locked, timestamp, timestamp, row.metadata_json === null ? null : decodeText(row.metadata_json))
      const coverage = selectCoverage.get(row.id) as Row | undefined
      if (coverage !== undefined) {
        const coveredIds = strings(decodeJson(coverage.covered_item_ids_json)).map((itemId) => contextIds.get(itemId) ?? itemId)
        insertCoverage.run(contextId, 0, encodeJson(coveredIds), coverage.focus === null ? null : decodeText(coverage.focus))
      }
      ordinal += 1
    }
    this.assertContext(targetAgentId, false)
    if (working) {
      this.syncWorkingContext(targetAgentId)
      const markSnipped = this.prepare('UPDATE working_context_items SET snipped = 1 WHERE context_item_id = ?')
      for (const row of source) {
        if (Number(row.snipped) === 1) markSnipped.run(contextIds.get(String(row.id)))
      }
    }
    this.touchContext(targetAgentId)
    return this.all('SELECT * FROM context_items WHERE agent_id = ? ORDER BY ordinal', targetAgentId).map(doc)
  }
}
