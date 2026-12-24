import { id, jsonRecord } from '../core/codec.js'
import { fail, type EntityRef, type Json } from '../core/domain.js'
import { ACCESS_PERMISSIONS, intersectProjects, type RunAuthority } from '../contracts/authorization.js'
import { decodeJson, decodeText } from './compression.js'
import type { EventLog } from './event-log.js'
import { PAYLOAD_COLUMNS } from './schema.js'
import type { Document, MessageIds, Row } from './types.js'

export const CONTEXT_WITH_GROUP = `SELECT c.*, c.id AS context_item_id,
  (SELECT state FROM context_turn_groups WHERE id = c.turn_group_id) AS turn_group_state,
  EXISTS(SELECT 1 FROM context_items AS grouped WHERE grouped.turn_group_id = c.turn_group_id AND grouped.locked = 1) AS turn_group_locked
  FROM context_items AS c`

/**
 * How many Runs a Session Snapshot carries. Read on every panel poll, so it is a window rather than the
 * Session's whole history; the paged Run Route is where the rest lives.
 */
export const SNAPSHOT_RUN_LIMIT = 50

const textPayloads = new Set(Object.values(PAYLOAD_COLUMNS).flat().filter(column => !column.endsWith('_json')))

const booleans = new Set([
  'is_default', 'visible', 'locked', 'turn_group_locked', 'complete',
  'loaded', 'truncated', 'snipped', 'outcome_unknown', 'auto_review_passed', 'initial_step_pending'
])

/** The table each published entity type lives in, used to resolve its owner and revision. */
export const TABLE_BY_ENTITY: Readonly<Record<string, string | undefined>> = {
  project: 'projects', workspace: 'workspaces', task: 'tasks', session: 'sessions', agent: 'agents',
  pending_message: 'pending_messages', run: 'runs', step: 'steps', model_attempt: 'model_attempts',
  call: 'calls', message: 'messages', context_item: 'context_items',
  context_override: 'context_overrides', result: 'results', artifact: 'artifacts',
  call_partition: 'call_partitions', turn_group: 'context_turn_groups', projection_decision: 'projection_decisions',
  agent_todo: 'agent_todos', side_effect_ledger: 'side_effect_ledgers'
}

/** Lightweight scalar columns queried for change invalidation (never reads payload blobs). */
export const ENTITY_META_COLUMNS: Readonly<Record<string, string | undefined>> = {
  project: 'id, revision',
  workspace: 'id, project_id, revision',
  task: 'id, project_id, revision',
  session: 'id, task_id, revision',
  agent: 'id, task_id, session_id, revision',
  pending_message: 'id, agent_id, revision',
  run: 'id, agent_id, revision',
  step: 'id, run_id',
  model_attempt: 'id, agent_id, step_id',
  call: 'id, project_id, agent_id, step_id, revision',
  message: 'id, agent_id',
  context_item: 'id, agent_id, revision',
  context_override: 'id, agent_id, revision',
  result: 'id, call_id',
  artifact: 'id, project_id',
  call_partition: 'id, step_id',
  turn_group: 'id, agent_id, revision',
  projection_decision: 'id, agent_id',
  agent_todo: 'agent_id, revision',
  side_effect_ledger: 'id, step_id'
}

/** The column naming each entity's owner, which a subscriber uses to refresh the owning view. */
export const OWNERSHIP: Readonly<Record<string, { readonly column: string } | undefined>> = {
  workspace: { column: 'project_id' }, task: { column: 'project_id' }, session: { column: 'task_id' },
  agent: { column: 'session_id' }, pending_message: { column: 'agent_id' }, run: { column: 'agent_id' },
  step: { column: 'run_id' }, model_attempt: { column: 'step_id' }, call: { column: 'step_id' },
  message: { column: 'agent_id' }, context_item: { column: 'agent_id' },
  context_override: { column: 'agent_id' }, result: { column: 'call_id' }, artifact: { column: 'project_id' },
  call_partition: { column: 'step_id' }, turn_group: { column: 'agent_id' }, projection_decision: { column: 'agent_id' },
  agent_todo: { column: 'agent_id' }, side_effect_ledger: { column: 'step_id' }
}

/**
 * The one row to hop through to reach an Agent, for the entities that do not carry `agent_id`
 * themselves. Everything else either has the column or has no Agent at all.
 */
export const SCOPE_PARENT: Readonly<Record<string, { readonly type: string; readonly table: string; readonly column: string; readonly select: string } | undefined>> = {
  step: { type: 'run', table: 'runs', column: 'run_id', select: 'id, agent_id' },
  call_partition: { type: 'step', table: 'steps', column: 'step_id', select: 'id, run_id' },
  side_effect_ledger: { type: 'step', table: 'steps', column: 'step_id', select: 'id, run_id' },
  result: { type: 'call', table: 'calls', column: 'call_id', select: 'id, agent_id' }
}

/** The Route a subscriber re-reads for a changed entity. */
export function readRouteFor(type: string, entityId: string, row?: Row): string {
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

export function doc(row: Row): Document {
  const result: Record<string, Json> = {}
  for (const [key, stored] of Object.entries(row)) {
    const value = !key.endsWith('_json') && stored !== null && (stored instanceof Uint8Array || textPayloads.has(key)) ? decodeText(stored) : stored
    if (key.endsWith('_json')) {
      result[key.slice(0, -5)] = decodeJson(stored)
    } else if (key === 'auto_review_passed' && value === null) {
      result[key] = null
    } else if (booleans.has(key)) {
      result[key] = Number(value) === 1
    } else if (value === null || typeof value === 'string' || typeof value === 'number') {
      result[key] = value
    } else {
      fail('DATABASE_CORRUPT', 503, 'A stored row contains an unsupported value.')
    }
  }
  return result
}

export function rawJson(table: string, row: Row): Json {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => {
    if (value !== null && PAYLOAD_COLUMNS[table]?.includes(key)) return [key, decodeText(value)]
    if (value === null || typeof value === 'string' || typeof value === 'number') return [key, value]
    fail('DATABASE_CORRUPT', 503, 'A database row cannot be exported.')
  }))
}

export function turnEffectClassification(call: Document): string {
  if (call.state !== 'TERMINAL') return 'pending'
  if (call.outcome_unknown === true || call.outcome !== 'success') return 'unknown'
  if (call.capability_id === 'programmatic_tool_run') return 'coordinator'
  if (call.effect === 'workspace_write' && typeof call.capability_id === 'string'
    && ['edit_file', 'patch_file'].includes(call.capability_id)) return 'file_candidate'
  return 'other_effect'
}

/** The distinct non-null string values of one field across a page of documents. */
export function ids(documents: readonly Document[], field: string): readonly string[] {
  return [...new Set(documents.map((entry) => entry[field]).filter((value): value is string => typeof value === 'string'))]
}

export function projectIdOf(row: Row | undefined): string | undefined {
  return typeof row?.project_id === 'string' ? row.project_id : undefined
}

export function optionalScopeId(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export function dedupeById(documents: readonly Document[]): readonly Document[] {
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
export function attentionItems(calls: readonly Document[]): readonly Document[] {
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
 * Turns a duplicate Workspace name into the rejection it is. `WORKSPACE_NAME_INVALID` is the closest
 * documented code -- 07 lists no duplicate-name code -- so the message carries the detail.
 */
export function uniqueName(name: string, write: () => void): void {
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

export function refs(...entries: readonly (readonly [string, string])[]): readonly EntityRef[] {
  return entries.map(([type, entryId]) => ({ type, id: entryId }))
}

export function messageIdsForWrite(runId = id('run')): MessageIds {
  return {
    messageId: id('message'),
    pendingId: id('pending'),
    runId,
    contextId: id('context'),
    turnGroupId: id('turn')
  }
}

export function messageRefs(messageIds: MessageIds): readonly (readonly [string, string])[] {
  return [
    ['message', messageIds.messageId],
    ['pending_message', messageIds.pendingId],
    ['run', messageIds.runId],
    ['turn_group', messageIds.turnGroupId],
    ['context_item', messageIds.contextId]
  ]
}

export function owned(row: Row, field: string, expected: string): void {
  if (String(row[field]) !== expected) fail('PROJECT_NOT_FOUND', 404, 'The requested resource does not belong to the Project.')
}

export function encodeCursor(offset: number, revision: number, scope: string): string {
  return Buffer.from(JSON.stringify({ offset, revision, scope })).toString('base64url')
}

export function decodeCursor(cursor: string | undefined, revision: number, scope: string): number {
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

export function validateAnswer(prompt: Readonly<Record<string, Json>> | null, answer: Json): void {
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

export function policyAnswer(value: Json): 'approve' | 'reject' | null {
  const selected = typeof value === 'string' ? value : jsonRecord(value)?.decision
  return selected === 'approve' || selected === 'reject' ? selected : null
}

export function ingressResultReference(projectId: string, operation: string, response: Json): Json {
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

export function eventLogFailed(eventLog: EventLog | undefined): boolean {
  return eventLog?.failed === true
}

export function stringField(value: Json | undefined): string {
  if (typeof value !== 'string') fail('DATABASE_CORRUPT', 503, 'A stored string field is invalid.')
  return value
}

export function strings(value: Json): readonly string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) fail('DATABASE_CORRUPT', 503, 'A stored string list is invalid.')
  return value as readonly string[]
}

export function messageIngressResponse(value: Document): { readonly message: Document; readonly pending: Document; readonly run: Document } {
  return {
    message: documentField(value.message),
    pending: documentField(value.pending),
    run: documentField(value.run)
  }
}

export function documentField(value: Json | undefined): Document {
  if (!isJsonObject(value)) fail('DATABASE_CORRUPT', 503, 'An ingress response field is invalid.')
  return value
}

export function isJsonObject(value: Json | undefined): value is Document {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function authorityJson(authority: RunAuthority | undefined): Json {
  return authority === undefined ? null : {
    clientId: authority.clientId, authEpoch: authority.authEpoch, policyRevision: authority.policyRevision,
    permissions: authority.permissions, projectIds: authority.projectIds
  }
}

export function storedAuthority(value: Json | undefined): RunAuthority | undefined {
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

export function limitedAuthority(authority: RunAuthority | undefined, ceiling: RunAuthority | undefined): RunAuthority | undefined {
  if (authority === undefined) return ceiling
  if (ceiling === undefined) return authority
  return {
    ...authority,
    permissions: authority.permissions.filter(permission => ceiling.permissions.includes(permission)),
    projectIds: intersectProjects(authority.projectIds, ceiling.projectIds)
  }
}
