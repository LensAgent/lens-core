import { assertContextBoundaries, assertContextTransition, boundaryMessages, contextToolCalls } from '../../core/context-boundaries.js'
import { digest, id, json, now } from '../../core/codec.js'
import { activeContextItems } from '../../core/context.js'
import { fail, type EntityRef, type Json, type Page } from '../../core/domain.js'
import { estimateTokens } from '../../runtime/tokenizer.js'
import { authorityAllows, type RunAuthority } from '../../contracts/authorization.js'
import { decodeText, encodeJson, encodeText } from '../compression.js'
import {
  CONTEXT_WITH_GROUP,
  doc,
  messageIdsForWrite,
  messageIngressResponse,
  messageRefs,
  owned,
  refs,
  stringField,
  strings,
  turnEffectClassification
} from '../row-codec.js'
import type { StoreKernel } from '../store-kernel.js'
import type { AgentDelivery, Document, IngressCommand, PageOptions, Row } from '../types.js'

const MAX_HISTORY_SEARCH_SCAN_ROWS = 5000
const MAX_HISTORY_SEARCH_SCAN_BYTES = 16 * 1024 * 1024

export class MessageContextRepo {
  constructor(readonly k: StoreKernel) {}

  enqueueMessage(projectId: string, agentId: string, content: string, sourceAgentId?: string, ingress?: IngressCommand): { readonly message: Document; readonly pending: Document; readonly run: Document } {
    const replay = ingress === undefined ? null : this.k.ingressReplay(ingress)
    if (replay !== null) return messageIngressResponse(replay)
    const ids = messageIdsForWrite(this.k.activeRunId(agentId))
    const timestamp = now()
    return this.k.write(projectId, refs(...messageRefs(ids)), () => {
      const authorization = sourceAgentId === undefined ? ingress?.authorization : this.k.inheritAgentAuthority(projectId, sourceAgentId, ingress?.authorization)
      const response = this.k.insertQueuedMessage(projectId, agentId, content, sourceAgentId, ids, timestamp, false, authorization)
      if (ingress !== undefined) this.k.recordIngress(projectId, ingress, response)
      return response
    })
  }

  enqueueSubagentMessage(projectId: string, parentAgentId: string, targetAgentId: string, content: string, ingress: IngressCommand): Document {
    const replay = this.k.ingressReplay(ingress)
    if (replay !== null) return replay
    const ids = messageIdsForWrite(this.k.activeRunId(targetAgentId))
    return this.k.write(projectId, refs(...messageRefs(ids)), () => {
      this.k.ownedAgent(parentAgentId, projectId)
      const response = this.k.insertQueuedMessage(projectId, targetAgentId, content, parentAgentId, ids, now(), false,
        this.k.inheritAgentAuthority(projectId, parentAgentId, ingress.authorization))
      this.k.recordIngress(projectId, ingress, response)
      return response
    })
  }

  sendAgentMessages(projectId: string, sourceAgentId: string, agentIds: readonly string[], content: string, authorization?: RunAuthority): { readonly deliveries: readonly AgentDelivery[] } {
    if (agentIds.length === 0 || new Set(agentIds).size !== agentIds.length || content.length === 0) {
      fail('INVALID_INPUT', 400, 'A message requires non-empty content and distinct recipient Agent IDs.')
    }
    this.k.ownedAgent(sourceAgentId, projectId)
    authorization = this.k.inheritAgentAuthority(projectId, sourceAgentId, authorization)
    const targets = agentIds.map(agentId => {
      const agent = this.k.require('agents', agentId)
      const task = this.k.require('tasks', String(agent.task_id))
      if (authorization !== undefined && !authorityAllows(authorization, 'run.start', String(task.project_id))) {
        fail('PERMISSION_DENIED', 403, 'The recipient Project is outside the caller authorization.')
      }
      return {
        agentId, projectId: String(task.project_id), sessionId: String(agent.session_id),
        createsContext: agent.state === 'IDLE' || agent.state === 'STOPPED', ids: messageIdsForWrite(this.k.activeRunId(agentId))
      }
    })
    const changes = targets.flatMap(target => messageRefs(target.ids).filter(([type]) => target.createsContext || (type !== 'context_item' && type !== 'turn_group')))
    return this.k.write(projectId, refs(...changes), () => {
      const timestamp = now()
      return {
        deliveries: targets.map(target => {
          const queued = this.k.insertQueuedMessage(target.projectId, target.agentId, content, sourceAgentId, target.ids, timestamp, true, authorization)
          return {
            agent_id: target.agentId, session_id: target.sessionId, project_id: target.projectId,
            message_id: stringField(queued.message.id), run_id: stringField(queued.run.id), wake_requested: true
          }
        })
      }
    })
  }

  #agentAnswer(agentId: string, runId: string): Document | null {
    const answer = this.k.prepare(`SELECT m.id, m.content FROM messages m JOIN context_items ci ON ci.source_id = m.id AND ci.kind = 'message'
      WHERE ci.agent_id = ? AND m.role = 'assistant' AND m.source_agent_id IS NULL
      AND ci.turn_group_id IN (SELECT turn_group_id FROM steps WHERE run_id = ?)
      ORDER BY ci.ordinal DESC LIMIT 1`).get(agentId, runId) as Row | undefined
    return answer ? doc(answer) : null
  }

  async waitForEvents<T>(projectIds: readonly string[], read: () => T | undefined, signal: AbortSignal, waitMs?: number): Promise<T | undefined> {
    const error = new Error('Wait elapsed')
    try {
      return await this.k.events.waitFor(projectIds, read, signal, waitMs !== undefined && waitMs > 0 ? { ms: waitMs, error } : undefined)
    } catch (cause) {
      if (cause === error) return undefined
      throw cause
    }
  }

  async waitForAgents(projectId: string, sourceAgentId: string, input: {
    readonly agent_ids: readonly string[]; readonly mode?: string; readonly event?: string; readonly cursor?: string; readonly timeout_ms?: number
  }, signal: AbortSignal, authorization?: RunAuthority): Promise<Document> {
    this.k.ownedAgent(sourceAgentId, projectId)
    const ids = [...input.agent_ids].sort()
    if (!ids.length || ids.includes(sourceAgentId) || new Set(ids).size !== ids.length) fail('SUBAGENT_TARGET_INVALID', 400, 'Specify distinct Agents other than yourself.')
    const authority = this.k.inheritAgentAuthority(projectId, sourceAgentId, authorization)
    const projects = new Set([projectId])
    for (const targetId of ids) {
      const agent = this.k.require('agents', targetId)
      const owner = String(this.k.require('tasks', String(agent.task_id)).project_id)
      if (authority && !authorityAllows(authority, 'project.read', owner)) fail('PERMISSION_DENIED', 403, 'The Agent is outside the caller authorization.')
      projects.add(owner)
    }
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
      offsets = ids.map(targetId => [0, Number((this.k.prepare('SELECT rowid FROM runs WHERE agent_id = ? ORDER BY rowid DESC LIMIT 1 OFFSET 1').get(targetId) as Row | undefined)?.rowid ?? 0)])
    }
    const read = (timeout = false): Document | undefined => {
      const events: Document[] = []
      let ready = 0
      const next = ids.map((targetId, i) => {
        const count = events.length
        let [message, run] = offsets[i] ?? [0, 0]
        if (input.event !== 'result') {
          for (const row of this.k.all(`SELECT rowid, id, content FROM messages WHERE agent_id = ? AND source_agent_id = ? AND rowid > ?
            AND COALESCE(json_extract(zstd_decode_text(metadata_json), '$.context_copy'), 0) = 0
            AND json_extract(zstd_decode_text(metadata_json), '$.pending_cancelled_at') IS NULL ORDER BY rowid`, sourceAgentId, targetId, message)) {
            events.push({ agent_id: targetId, type: 'message', message: doc({ id: row.id, content: row.content }) })
            message = Number(row.rowid)
          }
        }
        if (input.event !== 'message') {
          for (const row of this.k.all(`SELECT rowid, id, state, outcome, error_code FROM runs
            WHERE agent_id = ? AND rowid > ? ORDER BY rowid`, targetId, run)) {
            if (row.state !== 'TERMINAL') break
            events.push({
              agent_id: targetId, type: 'result',
              run: { id: String(row.id), outcome: String(row.outcome), error_code: typeof row.error_code === 'string' ? row.error_code : null },
              message: this.#agentAnswer(targetId, String(row.id))
            })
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
    this.k.ownedAgent(agentId, projectId)
    return this.k.page('SELECT * FROM pending_messages WHERE agent_id = ?', [agentId], options, 'ordinal ASC, id ASC')
  }

  getPending(projectId: string, pendingId: string): Document {
    const row = this.k.require('pending_messages', pendingId)
    this.k.ownedAgent(String(row.agent_id), projectId)
    return doc(row)
  }

  updatePending(projectId: string, pendingId: string, expectedRevision: number, content: string): Document {
    const initial = this.k.require('pending_messages', pendingId)
    const initialAgentId = String(initial.agent_id)
    this.k.ownedAgent(initialAgentId, projectId)
    const willTouchContext = this.k.prepare("SELECT 1 FROM context_items WHERE agent_id = ? AND kind = 'message' AND source_id = ?")
      .get(initialAgentId, initial.message_id) !== undefined
    const changes: EntityRef[] = [...refs(['pending_message', pendingId], ...(willTouchContext ? [['agent', initialAgentId] as const] : []))]
    return this.k.write(projectId, changes, () => {
      const current = this.k.require('pending_messages', pendingId)
      const agentId = String(current.agent_id)
      this.k.ownedAgent(agentId, projectId)
      this.k.expect(current, expectedRevision)
      const timestamp = now()
      const encoded = encodeText(content)
      this.k.prepare('UPDATE pending_messages SET content = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(encoded, timestamp, pendingId)
      this.k.prepare('UPDATE messages SET content = ? WHERE id = ?').run(encoded, current.message_id)
      const updated = this.k.prepare(`UPDATE context_items SET content = ?, revision = revision + 1, updated_at = ? WHERE agent_id = ? AND kind = 'message' AND source_id = ?`)
        .run(encoded, timestamp, agentId, current.message_id)
      if (updated.changes > 0) {
        this.k.touchContext(agentId)
        if (!willTouchContext) changes.push({ type: 'agent', id: agentId })
      }
      return this.getPending(projectId, pendingId)
    })
  }

  deletePending(projectId: string, pendingId: string, expectedRevision: number): void {
    const initial = this.k.require('pending_messages', pendingId)
    const initialAgentId = String(initial.agent_id)
    this.k.ownedAgent(initialAgentId, projectId)
    const hasContext = this.k.prepare("SELECT 1 FROM context_items WHERE agent_id = ? AND kind = 'message' AND source_id = ?")
      .get(initialAgentId, initial.message_id) !== undefined
    const cancelsReadyRun = this.k.count('SELECT COUNT(*) AS count FROM pending_messages WHERE agent_id = ?', initialAgentId) === 1
      && this.k.prepare("SELECT 1 FROM runs WHERE agent_id = ? AND state = 'READY' AND initial_step_pending = 0").get(initialAgentId) !== undefined
    const willTouchAgent = hasContext || cancelsReadyRun
    const changes: EntityRef[] = [...refs(['pending_message', pendingId], ...(willTouchAgent ? [['agent', initialAgentId] as const] : []))]
    this.k.write(projectId, changes, () => {
      const current = this.k.require('pending_messages', pendingId)
      const agentId = String(current.agent_id)
      this.k.ownedAgent(agentId, projectId)
      this.k.expect(current, expectedRevision)
      const timestamp = now()
      this.k.prepare(`UPDATE context_turn_groups SET state = 'ABORTED', revision = revision + 1, completed_at = ? WHERE id IN (SELECT turn_group_id FROM context_items WHERE agent_id = ? AND kind = 'message' AND source_id = ?) AND state = 'OPEN'`)
        .run(timestamp, agentId, current.message_id)
      // A message queued during a running step may never have a Context item.
      this.k.prepare(`UPDATE messages SET metadata_json = zstd_encode_text(
        json_set(zstd_decode_text(COALESCE(metadata_json, '{}')), '$.pending_cancelled_at', ?)) WHERE id = ?`)
        .run(timestamp, current.message_id)
      this.k.prepare('DELETE FROM pending_messages WHERE id = ?').run(pendingId)
      const updated = this.k.prepare(`UPDATE context_items SET visible = 0, revision = revision + 1, updated_at = ? WHERE agent_id = ? AND kind = 'message' AND source_id = ?`)
        .run(timestamp, agentId, current.message_id)
      let touchedAgent = false
      if (updated.changes > 0) {
        this.k.touchContext(agentId)
        touchedAgent = true
      }
      if (this.k.count('SELECT COUNT(*) AS count FROM pending_messages WHERE agent_id = ?', agentId) === 0) {
        const cancelled = this.k.prepare(`UPDATE runs SET state = 'TERMINAL', outcome = 'cancelled', error_code = 'PENDING_DELETED', revision = revision + 1, updated_at = ? WHERE agent_id = ? AND state = 'READY' AND initial_step_pending = 0`)
          .run(timestamp, agentId)
        if (cancelled.changes > 0) touchedAgent = true
      }
      if (touchedAgent && !willTouchAgent) changes.push({ type: 'agent', id: agentId })
    })
  }

  reorderPending(projectId: string, agentId: string, ids: readonly string[]): readonly Document[] {
    return this.k.write(projectId, ids.map((entry) => ({ type: 'pending_message', id: entry })), () => {
      this.k.ownedAgent(agentId, projectId)
      const rows = this.k.all('SELECT id FROM pending_messages WHERE agent_id = ? ORDER BY ordinal', agentId).map((row) => String(row.id))
      if (rows.length !== ids.length || new Set(ids).size !== ids.length || rows.some((entry) => !ids.includes(entry))) {
        fail('PENDING_SET_MISMATCH', 409, 'The pending Message set changed.')
      }
      const timestamp = now()
      const park = this.k.prepare('UPDATE pending_messages SET ordinal = ? WHERE id = ?')
      const place = this.k.prepare('UPDATE pending_messages SET ordinal = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
      const offset = this.k.nextOrdinal('pending_messages', 'agent_id', agentId)
      ids.forEach((entry, ordinal) => park.run(ordinal + offset, entry))
      ids.forEach((entry, ordinal) => place.run(ordinal, timestamp, entry))
      return this.k.all('SELECT * FROM pending_messages WHERE agent_id = ? ORDER BY ordinal', agentId).map(doc)
    })
  }

  findArtifact(projectId: string, sha256: string, name: string, mediaType: string): Document | undefined {
    const row = this.k.prepare('SELECT * FROM artifacts WHERE project_id = ? AND sha256 = ? AND name = ? AND media_type = ?')
      .get(projectId, sha256, name, mediaType) as Row | undefined
    return row === undefined ? undefined : doc(row)
  }

  createArtifact(projectId: string, input: { readonly name: string; readonly mediaType: string; readonly relativePath: string; readonly sha256: string; readonly sizeBytes: number }): Document {
    const existing = this.findArtifact(projectId, input.sha256, input.name, input.mediaType)
    if (existing !== undefined) return existing
    const artifactId = id('artifact')
    return this.k.write(projectId, refs(['artifact', artifactId]), () => {
      this.k.requireProject(projectId)
      this.k.prepare('INSERT INTO artifacts(id, project_id, name, media_type, relative_path, sha256, size_bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(artifactId, projectId, input.name, input.mediaType, input.relativePath, input.sha256, input.sizeBytes, now())
      return this.k.getArtifact(projectId, artifactId)
    })
  }

  getAgentArtifact(projectId: string, agentId: string, artifactId: string): Document {
    this.k.ownedAgent(agentId, projectId)
    const artifact = this.k.getArtifact(projectId, artifactId)
    const captures = this.k.all(`SELECT DISTINCT r.capture FROM results r JOIN result_artifacts ra ON ra.result_id = r.id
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
    const row = this.k.prepare(`SELECT ci.id FROM results r JOIN calls c ON c.id = r.call_id
      JOIN context_items ci ON ci.agent_id = c.agent_id AND ci.kind = 'result' AND ci.source_id = r.id
      WHERE r.id = ? AND c.project_id = ? AND ci.visible = 1 ORDER BY ci.ordinal LIMIT 1`).get(resultId, projectId) as Row | undefined
    return row === undefined ? undefined : String(row.id)
  }

  readHistoryItem(projectId: string, agentId: string, contextId: string): Document {
    this.k.ownedAgent(agentId, projectId)
    const row = this.k.prepare(`SELECT ci.*, CASE WHEN co.instructions IS NULL THEN zstd_decode_text(ci.content)
      ELSE zstd_decode_text(co.instructions) || char(10) || char(10) || zstd_decode_text(ci.content) END AS content
      , a.session_id, a.task_id, a.name AS agent_name, a.parent_agent_id
      FROM context_items ci JOIN agents a ON a.id = ci.agent_id JOIN tasks t ON t.id = a.task_id
      LEFT JOIN context_overrides co ON co.agent_id = ci.agent_id
      AND co.target_kind = ci.kind AND co.target_id = ci.source_id
      WHERE ci.id = ? AND t.project_id = ? AND ci.visible = 1`).get(contextId, projectId) as Row | undefined
    if (row === undefined) fail('HISTORY_NOT_ACCESSIBLE', 404, 'History item is not visible in this Project.')
    this.k.temperature.touch(`task:${String(row.task_id)}`)
    return doc(row)
  }

  searchHistory(projectId: string, agentId: string, query: string, after: number, limit: number,
    scope: { readonly agent_id?: string; readonly session_id?: string; readonly task_id?: string; readonly after_context_item_id?: string } = {}): Document {
    this.k.ownedAgent(agentId, projectId)
    if (scope.agent_id !== undefined) this.k.ownedAgent(scope.agent_id, projectId)
    if (scope.session_id !== undefined) this.k.getSession(projectId, scope.session_id)
    if (scope.task_id !== undefined) this.k.ownedTask(scope.task_id, projectId)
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
      const owner = this.k.one('SELECT created_at FROM agents WHERE id = ?', stringField(cursor.agent_id))
      filters.push('(a.created_at, a.id, ci.ordinal) > (?, ?, ?)')
      parameters.push(String(owner.created_at), stringField(cursor.agent_id), Number(cursor.ordinal))
    }
    const candidates = this.k.prepare(`SELECT ci.id AS context_item_id, ci.source_id, ci.agent_id, a.session_id, a.task_id,
      a.name AS agent_name, a.parent_agent_id, ci.ordinal, ci.role, ci.kind, ci.locked, ci.revision
      FROM context_items ci JOIN agents a ON a.id = ci.agent_id JOIN tasks t ON t.id = a.task_id
      WHERE ${filters.join(' AND ')} ORDER BY a.created_at, a.id, ci.ordinal`)
    const preview = this.k.prepare(`WITH decoded AS MATERIALIZED (
      SELECT CASE WHEN co.instructions IS NULL THEN zstd_decode_text(ci.content)
        ELSE zstd_decode_text(co.instructions) || char(10) || char(10) || zstd_decode_text(ci.content) END AS body
      FROM context_items ci LEFT JOIN context_overrides co ON co.agent_id = ci.agent_id
        AND co.target_kind = ci.kind AND co.target_id = ci.source_id WHERE ci.id = ?)
      SELECT COALESCE(octet_length(body), 0) AS body_bytes,
        CASE WHEN ? = '' OR instr(body, ?) > 0 THEN substr(body, max(1, instr(body, ?) - 50), 160) END AS snippet
      FROM decoded`)
    const rows: Row[] = []
    let scannedRows = 0
    let scannedBytes = 0
    let budgetExhausted = false
    let lastScanned: Row | undefined
    for (const row of candidates.iterate(...parameters) as Iterable<Row>) {
      if (scannedRows >= MAX_HISTORY_SEARCH_SCAN_ROWS || scannedBytes >= MAX_HISTORY_SEARCH_SCAN_BYTES) {
        budgetExhausted = true
        break
      }
      lastScanned = row
      scannedRows++
      const hit = preview.get(row.context_item_id, query, query, query) as Row | undefined
      scannedBytes += Number(hit?.body_bytes ?? 0)
      if (hit !== undefined && typeof hit.snippet === 'string') {
        rows.push({ ...row, snippet: hit.snippet })
      }
      if (rows.length > limit) break
    }
    const hasMore = rows.length > limit || budgetExhausted
    const matches = rows.slice(0, limit).map(doc)
    for (const taskScope of new Set(matches.map(row => `task:${stringField(row.task_id)}`))) this.k.temperature.touch(taskScope)
    const cursorItem = rows.length > limit ? matches.at(-1) : budgetExhausted && lastScanned !== undefined ? doc(lastScanned) : undefined
    return {
      matches, has_more: hasMore,
      next_after_context_item_id: hasMore ? cursorItem?.context_item_id ?? null : null,
      next_after_ordinal: hasMore && scope.agent_id !== undefined ? cursorItem?.ordinal ?? null : null
    }
  }

  listArtifacts(projectId: string, options: PageOptions): Page<Document> {
    this.k.requireProject(projectId)
    return this.k.page('SELECT * FROM artifacts WHERE project_id = ?', [projectId], options, 'created_at DESC, id DESC')
  }

  listContext(projectId: string, agentId: string, options: PageOptions, direction: 'forward' | 'backward' = 'forward'): Page<Document> {
    this.k.ownedAgent(agentId, projectId)
    const order = direction === 'backward' ? 'c.ordinal DESC, c.id DESC' : 'c.ordinal ASC, c.id ASC'
    return this.k.page(`${CONTEXT_WITH_GROUP} WHERE c.agent_id = ?`, [agentId], options, order)
  }

  contextSource(projectId: string, agentId: string, completedOnly = false): {
    readonly workspaces: readonly Document[]
    readonly agent: Document
    readonly items: readonly Document[]
    readonly workingItems: readonly Document[]
    readonly unsettledItemIds: readonly string[]
    readonly todo: Document | null
    readonly overrides: readonly Document[]
    readonly capabilities: readonly Document[]
  } {
    const agent = this.k.getAgent(projectId, agentId)
    const items = this.k.all(`SELECT * FROM context_items WHERE agent_id = ? AND visible = 1 ${completedOnly ? "AND turn_group_id IN (SELECT id FROM context_turn_groups WHERE state = 'COMPLETE')" : ''} ORDER BY ordinal, id`, agentId).map(doc)
    const ids = new Set(items.map((item) => item.id))
    return {
      agent,
      workspaces: this.k.listWorkspaces(projectId),
      items,
      todo: this.k.getTodo(projectId, agentId),
      unsettledItemIds: this.k.unsettledContextItems(agentId),
      workingItems: this.k.workingItems(agentId).filter((item) => ids.has(item.id)),
      overrides: this.k.all('SELECT * FROM context_overrides WHERE agent_id = ? ORDER BY created_at, id', agentId).map(doc),
      capabilities: this.k.listCapabilities(projectId, agentId).filter((entry) => entry.loaded === true)
    }
  }

  workingContext(projectId: string, agentId: string): Document {
    this.k.ownedAgent(agentId, projectId)
    const state = this.k.prepare('SELECT * FROM working_contexts WHERE agent_id = ?').get(agentId) as Row | undefined
    return { ...(state === undefined ? {} : doc(state)), items: this.k.workingItems(agentId) }
  }

  saveWorkingContext(projectId: string, agentId: string, sourceRevision: number, edits: readonly { readonly id: string; readonly content: string }[], messages: Json, prefixes: Json, requestFrame: Json): void {
    const state = this.workingContext(projectId, agentId)
    const messageJson = json(messages)
    if (edits.length === 0 && json(state.messages ?? null) === messageJson && json(state.request_frame ?? null) === json(requestFrame)) return
    this.k.write(projectId, refs(['agent', agentId]), () => {
      const current = this.k.one('SELECT context_revision FROM agents WHERE id = ?', agentId)
      if (Number(current.context_revision) !== sourceRevision) fail('REVISION_CONFLICT', 409, 'Context changed before Working Context publication.')
      const update = this.k.prepare('UPDATE working_context_items SET content = ?, snipped = 1 WHERE agent_id = ? AND context_item_id = ?')
      for (const edit of edits) {
        if (update.run(encodeText(edit.content), agentId, edit.id).changes !== 1) fail('CONTEXT_ITEM_CONFLICT', 409, 'A Working Context source is no longer active.')
      }
      this.k.prepare('UPDATE working_contexts SET revision = revision + 1, digest = ?, messages_json = ?, prefixes_json = ?, request_frame_json = ?, updated_at = ? WHERE agent_id = ?')
        .run(digest({ items: this.k.workingItems(agentId), prefixes }), encodeText(messageJson), encodeJson(prefixes), encodeJson(requestFrame), now(), agentId)
    })
  }

  compactionSources(projectId: string, contextItemId: string): Document {
    this.k.getContextItem(projectId, contextItemId)
    const row = this.k.prepare('SELECT * FROM context_compactions WHERE context_item_id = ?').get(contextItemId) as Row | undefined
    if (row === undefined) return { context_item_id: contextItemId, covered_item_ids: [], coverage_known: false }
    const record = doc(row)
    const coveredIds = strings(record.covered_item_ids ?? [])
    if (coveredIds.length === 0) return { ...record, coverage_known: true, items: [] }
    const fetched = this.k.all(
      `${CONTEXT_WITH_GROUP} JOIN agents a ON a.id = c.agent_id JOIN tasks t ON t.id = a.task_id
       WHERE c.id IN (SELECT value FROM json_each(?)) AND t.project_id = ?`,
      JSON.stringify(coveredIds), projectId
    ).map(doc)
    const byId = new Map(fetched.map(item => [stringField(item.id), item]))
    const items = coveredIds.map(itemId => {
      const found = byId.get(itemId)
      if (found === undefined) fail('CONTEXTITEM_NOT_FOUND', 404, 'The requested resource does not exist.')
      return found
    })
    return { ...record, coverage_known: true, items }
  }

  updateTodo(projectId: string, agentId: string, items: Json): Document {
    const current = this.k.getTodo(projectId, agentId)
    if (current !== null && digest(current.items ?? []) === digest(items)) return current
    return this.k.write(projectId, refs(['agent_todo', agentId]), () => {
      this.k.ownedAgent(agentId, projectId)
      this.k.prepare('INSERT INTO agent_todos(agent_id, items_json, revision, updated_at) VALUES (?, ?, 0, ?) ON CONFLICT(agent_id) DO UPDATE SET items_json = excluded.items_json, revision = agent_todos.revision + 1, updated_at = excluded.updated_at')
        .run(agentId, encodeJson(items), now())
      this.k.touchContext(agentId)
      return doc(this.k.one('SELECT * FROM agent_todos WHERE agent_id = ?', agentId))
    })
  }

  appendRuntimeContext(projectId: string, agentId: string, content: string, blocks: Json, expectedRevision: number, shellScope: string | null): void {
    this.k.write(projectId, refs(['agent', agentId]), () => {
      this.k.ownedAgent(agentId, projectId)
      if (Number(this.k.one('SELECT context_revision FROM agents WHERE id = ?', agentId).context_revision) !== expectedRevision) {
        fail('REVISION_CONFLICT', 409, 'Context changed before environment capture.')
      }
      this.k.insertStandaloneContextMessage(agentId, 'user', content, 'message', now(), {
        purpose: 'runtime_context', blocks, ...(shellScope === null ? {} : { shell_scope: shellScope })
      })
    })
  }

  syncTodoReminder(projectId: string, agentId: string): void {
    if (!this.k.listCapabilities(projectId, agentId).some(entry => entry.capability_id === 'todo_update' && entry.loaded === true)) return
    const state = this.k.prepare('SELECT * FROM todo_reminder_state WHERE agent_id = ?').get(agentId) as Row | undefined
    const cursor = Number(state?.last_context_rowid ?? 0)
    const added = this.k.all(`SELECT ci.*, ci.rowid AS context_rowid, COALESCE(w.content, ci.content) AS content
      FROM context_items ci LEFT JOIN working_context_items w ON w.context_item_id = ci.id
      WHERE ci.agent_id = ? AND ci.rowid > ? ORDER BY ci.rowid`, agentId, cursor)
    let pending = Number(state?.pending_tokens ?? 0)
    for (const item of added.map(doc)) {
      const metadata = item.metadata as Document | null | undefined
      if (item.visible !== true || item.locked === true || item.kind === 'compaction' || item.role === 'system' || metadata?.purpose === 'todo_reminder' || metadata?.purpose === 'runtime_context') continue
      pending += estimateTokens(json(boundaryMessages([item]).map((message) => ({
        role: message.role, content: message.content, ...(message.toolCalls === undefined ? {} : { toolCalls: message.toolCalls })
      })) as unknown as Json)).expected
    }
    let due = false
    if (pending >= 50000) {
      const source = this.contextSource(projectId, agentId)
      const messages = boundaryMessages(activeContextItems(source.items))
      const boundaries = assertContextBoundaries(messages, { allowOpenTail: true, unsettledItemIds: source.unsettledItemIds })
      due = boundaries.legalCuts.at(-1) === messages.length
    }
    if (added.length === 0 && !due) return
    this.k.write(projectId, refs(['agent', agentId]), () => {
      if (due) {
        const items = (this.k.getTodo(projectId, agentId)?.items ?? []) as Document[]
        const counts = new Map<string, number>()
        for (const item of items) {
          const status = typeof item.status === 'string' ? item.status : ''
          counts.set(status, (counts.get(status) ?? 0) + 1)
        }
        const progress = Array.from(counts, ([status, count]) => `${count} ${status}`).join(', ') || 'empty'
        this.k.insertStandaloneContextMessage(agentId, 'user',
          `Current todo (${progress}). Check whether it matches your progress. If unchanged, continue working without re-reading it. If it changed, use todo_update.`,
          'message', now(), { purpose: 'todo_reminder' })
        pending %= 50000
      }
      const latest = this.k.one('SELECT COALESCE(MAX(rowid), 0) AS cursor FROM context_items WHERE agent_id = ?', agentId)
      this.k.prepare(`INSERT INTO todo_reminder_state(agent_id, last_context_rowid, pending_tokens) VALUES (?, ?, ?)
        ON CONFLICT(agent_id) DO UPDATE SET last_context_rowid = excluded.last_context_rowid, pending_tokens = excluded.pending_tokens`)
        .run(agentId, Number(latest.cursor), pending)
    })
  }

  syncSkillInstructions(projectId: string, agentId: string, skills: readonly { readonly capabilityId: string; readonly instructions: string }[]): void {
    if (skills.length === 0) return
    this.k.ownedAgent(agentId, projectId)
    const prompts = new Map(skills.map((skill) => [skill.capabilityId, skill.instructions]))
    const snapshots = new Set(this.k.all(`SELECT json_extract(zstd_decode_text(metadata_json), '$.capability_id') AS capability_id FROM context_items
      WHERE agent_id = ? AND kind = 'message' AND role = 'system' AND json_extract(zstd_decode_text(metadata_json), '$.purpose') = 'skill'
      AND json_extract(zstd_decode_text(metadata_json), '$.active') IS NOT 0`, agentId).map((row) => String(row.capability_id)))
    const additions = this.k.all('SELECT capability_id FROM capability_loads WHERE agent_id = ? ORDER BY rowid', agentId)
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
    this.k.write(projectId, refs(['agent', agentId]), () => {
      for (const { capabilityId, instructions } of additions) {
        this.k.insertStandaloneContextMessage(agentId, 'system', instructions, 'message', now(),
          { purpose: 'skill', capability_id: capabilityId, content_digest: digest(instructions) })
      }
    })
  }

  updateContextItem(projectId: string, contextItemId: string, expectedRevision: number, content: string): Document {
    const initial = this.k.require('context_items', contextItemId)
    const agentId = String(initial.agent_id)
    this.k.ownedAgent(agentId, projectId)
    return this.k.write(projectId, refs(['context_item', contextItemId], ['agent', agentId]), () => {
      const current = this.k.require('context_items', contextItemId)
      this.k.ownedAgent(String(current.agent_id), projectId)
      this.k.expect(current, expectedRevision)
      if (Number(current.locked) === 1) fail('CONTEXT_LOCKED', 409, 'The ContextItem is before the latest Compaction boundary.')
      if (current.kind === 'tool_calls') {
        const identity = (text: string): string => json(contextToolCalls(text).map(({ id: callId, name }) => ({ id: callId, name })))
        if (identity(decodeText(current.content)) !== identity(content)) fail('CONTEXT_BOUNDARY_INVALID', 409, 'Editing a tool batch cannot change its call identities or members.')
      }
      const before = this.k.assertContext(agentId)
      const timestamp = now()
      this.k.prepare('UPDATE context_items SET content = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(encodeText(content), timestamp, contextItemId)
      assertContextTransition(before, this.k.assertContext(agentId), this.k.unsettledContextItems(agentId))
      this.k.touchContext(agentId)
      return this.k.getContextItem(projectId, contextItemId)
    })
  }

  setContextVisibility(projectId: string, agentId: string, turnGroupIds: readonly string[], visible: boolean, expectedContextRevision: number): readonly Document[] {
    if (turnGroupIds.length === 0) {
      this.k.ownedAgent(agentId, projectId)
      if (Number(this.k.one('SELECT context_revision FROM agents WHERE id = ?', agentId).context_revision) !== expectedContextRevision) {
        fail('REVISION_CONFLICT', 409, 'The Context changed before this command was applied.')
      }
      return []
    }
    return this.k.write(projectId, [...turnGroupIds.map((entry) => ({ type: 'turn_group', id: entry })), { type: 'agent', id: agentId }], () => {
      this.k.ownedAgent(agentId, projectId)
      const before = this.k.assertContext(agentId)
      if (Number(this.k.one('SELECT context_revision FROM agents WHERE id = ?', agentId).context_revision) !== expectedContextRevision) {
        fail('REVISION_CONFLICT', 409, 'The Context changed before this command was applied.')
      }
      const selected = new Set(turnGroupIds)
      const selection = this.k.all('SELECT * FROM context_items WHERE agent_id = ? ORDER BY ordinal, id', agentId).map(doc)
        .filter((item) => selected.has(stringField(item.turn_group_id)))
      assertContextBoundaries(boundaryMessages(selection), { unsettledItemIds: this.k.unsettledContextItems(agentId) })
      const statement = this.k.prepare('UPDATE context_items SET visible = ?, revision = revision + 1, updated_at = ? WHERE turn_group_id = ? AND agent_id = ? AND locked = 0')
      const timestamp = now()
      for (const groupId of turnGroupIds) {
        const group = this.k.require('context_turn_groups', groupId)
        if (group.agent_id !== agentId || group.state !== 'COMPLETE') fail('CONTEXT_GROUP_INVALID', 409, 'A complete TurnGroup is required.')
        const expected = this.k.count('SELECT COUNT(*) AS count FROM context_items WHERE turn_group_id = ?', groupId)
        if (statement.run(visible ? 1 : 0, timestamp, groupId, agentId).changes !== expected) fail('CONTEXT_ITEM_CONFLICT', 409, 'A locked TurnGroup cannot change visibility.')
      }
      assertContextTransition(before, this.k.assertContext(agentId), this.k.unsettledContextItems(agentId))
      this.k.touchContext(agentId)
      return this.k.all('SELECT * FROM context_items WHERE turn_group_id IN (SELECT value FROM json_each(?)) ORDER BY ordinal', JSON.stringify(turnGroupIds)).map(doc)
    })
  }

  reorderContext(projectId: string, agentId: string, turnGroupIds: readonly string[], expectedContextRevision: number): readonly Document[] {
    return this.k.write(projectId, [...turnGroupIds.map((entry) => ({ type: 'turn_group', id: entry })), { type: 'agent', id: agentId }], () => {
      this.k.ownedAgent(agentId, projectId)
      const before = this.k.assertContext(agentId)
      if (Number(this.k.one('SELECT context_revision FROM agents WHERE id = ?', agentId).context_revision) !== expectedContextRevision) {
        fail('REVISION_CONFLICT', 409, 'The Context changed before this command was applied.')
      }
      const current = this.k.all(`SELECT g.id FROM context_turn_groups g WHERE g.agent_id = ? AND g.state = 'COMPLETE' AND NOT EXISTS (SELECT 1 FROM context_items i WHERE i.turn_group_id = g.id AND i.locked = 1) ORDER BY g.ordinal`, agentId).map((row) => String(row.id))
      if (current.length !== turnGroupIds.length || current.some((entry) => !turnGroupIds.includes(entry)) || new Set(turnGroupIds).size !== turnGroupIds.length) {
        fail('CONTEXT_SET_MISMATCH', 409, 'The complete unlocked TurnGroup order is required.')
      }
      const movable = new Set(current)
      const slots = this.k.all('SELECT ordinal, turn_group_id FROM context_items WHERE agent_id = ? ORDER BY ordinal', agentId)
        .map((row, position) => ({ group: String(row.turn_group_id), ordinal: Number(row.ordinal), position }))
        .filter(row => movable.has(row.group))
      const groupSlots = this.k.all('SELECT id, ordinal FROM context_turn_groups WHERE agent_id = ? ORDER BY ordinal', agentId)
        .filter((row) => movable.has(String(row.id))).map((row) => Number(row.ordinal))
      const offset = this.k.nextOrdinal('context_items', 'agent_id', agentId)
      const move = this.k.prepare('UPDATE context_items SET ordinal = ordinal + ? WHERE turn_group_id = ?')
      for (const groupId of turnGroupIds) move.run(offset, groupId)
      const moveGroup = this.k.prepare('UPDATE context_turn_groups SET ordinal = ordinal + ? WHERE id = ?')
      const groupOffset = this.k.nextOrdinal('context_turn_groups', 'agent_id', agentId)
      for (const groupId of turnGroupIds) moveGroup.run(groupOffset, groupId)
      const updateItem = this.k.prepare('UPDATE context_items SET ordinal = ?, updated_at = ? WHERE id = ?')
      const updateGroup = this.k.prepare('UPDATE context_turn_groups SET ordinal = ?, revision = revision + 1 WHERE id = ?')
      const timestamp = now()
      let slot = 0
      for (const [index, groupId] of turnGroupIds.entries()) {
        updateGroup.run(groupSlots[index], groupId)
        const items = this.k.all('SELECT id FROM context_items WHERE turn_group_id = ? ORDER BY turn_group_ordinal', groupId)
        let previousPosition: number | undefined
        for (const row of items) {
          const target = slots[slot]
          if (!target || (previousPosition !== undefined && target.position !== previousPosition + 1)) {
            fail('CONTEXT_BOUNDARY_INVALID', 409, 'A reordered TurnGroup cannot span a locked Context boundary.')
          }
          previousPosition = target.position
          updateItem.run(target.ordinal, timestamp, row.id)
          slot += 1
        }
      }
      assertContextTransition(before, this.k.assertContext(agentId), this.k.unsettledContextItems(agentId))
      this.k.touchContext(agentId)
      return this.k.all('SELECT * FROM context_items WHERE agent_id = ? ORDER BY ordinal', agentId).map(doc)
    })
  }

  listOverrides(projectId: string, agentId: string, options: PageOptions): Page<Document> {
    this.k.ownedAgent(agentId, projectId)
    return this.k.page('SELECT * FROM context_overrides WHERE agent_id = ?', [agentId], options)
  }

  getOverride(projectId: string, overrideId: string): Document {
    const row = this.k.require('context_overrides', overrideId)
    this.k.ownedAgent(String(row.agent_id), projectId)
    return doc(row)
  }

  createOverride(projectId: string, agentId: string, targetKind: string, targetId: string, instructions: string, expectedContextRevision?: number): Document {
    const overrideId = id('override')
    const timestamp = now()
    return this.k.write(projectId, refs(['context_override', overrideId], ['agent', agentId]), () => {
      const agent = this.k.getAgent(projectId, agentId)
      if (expectedContextRevision !== undefined) {
        if (agent.context_revision !== expectedContextRevision) fail('REVISION_CONFLICT', 409, 'The Context changed before the override was created.')
        const available = targetKind === 'agent' && targetId === agentId || (targetKind === 'message' || targetKind === 'result')
          && activeContextItems(this.k.all('SELECT id, kind, role, source_id, visible, locked FROM context_items WHERE agent_id = ? AND visible = 1 ORDER BY ordinal, id', agentId).map(doc))
            .some(item => item.kind === targetKind && item.source_id === targetId)
        if (!available) fail('CONTEXT_OVERRIDE_TARGET_INVALID', 409, 'The selected target is not active in this Agent Context.')
      }
      if (this.k.prepare('SELECT 1 FROM context_overrides WHERE agent_id = ? AND target_kind = ? AND target_id = ?').get(agentId, targetKind, targetId) !== undefined) {
        fail('CONTEXT_OVERRIDE_EXISTS', 409, 'An override already exists for this target; edit it instead.')
      }
      this.k.prepare('INSERT INTO context_overrides(id, agent_id, target_kind, target_id, instructions, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)')
        .run(overrideId, agentId, targetKind, targetId, encodeText(instructions), timestamp, timestamp)
      this.k.touchContext(agentId)
      return this.getOverride(projectId, overrideId)
    })
  }

  updateOverride(projectId: string, overrideId: string, expectedRevision: number, instructions: string): Document {
    const initial = this.k.require('context_overrides', overrideId)
    const agentId = String(initial.agent_id)
    this.k.ownedAgent(agentId, projectId)
    return this.k.write(projectId, refs(['context_override', overrideId], ['agent', agentId]), () => {
      const current = this.k.require('context_overrides', overrideId)
      this.k.ownedAgent(String(current.agent_id), projectId)
      this.k.expect(current, expectedRevision)
      this.k.prepare('UPDATE context_overrides SET instructions = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(encodeText(instructions), now(), overrideId)
      this.k.touchContext(agentId)
      return this.getOverride(projectId, overrideId)
    })
  }

  deleteOverride(projectId: string, overrideId: string, expectedRevision: number): void {
    const initial = this.k.require('context_overrides', overrideId)
    const agentId = String(initial.agent_id)
    this.k.ownedAgent(agentId, projectId)
    this.k.write(projectId, refs(['context_override', overrideId], ['agent', agentId]), () => {
      const current = this.k.require('context_overrides', overrideId)
      this.k.ownedAgent(String(current.agent_id), projectId)
      this.k.expect(current, expectedRevision)
      this.k.prepare('DELETE FROM context_overrides WHERE id = ?').run(overrideId)
      this.k.touchContext(agentId)
    })
  }

  listTurnGroups(projectId: string, agentId: string, options: PageOptions): Page<Document> {
    this.k.ownedAgent(agentId, projectId)
    return this.k.page('SELECT * FROM context_turn_groups WHERE agent_id = ?', [agentId], options, 'ordinal ASC, id ASC')
  }

  turnSideEffects(projectId: string, agentId: string, turnGroupId: string, options: PageOptions): Document {
    const agent = this.k.getAgent(projectId, agentId)
    const group = this.k.require('context_turn_groups', turnGroupId)
    owned(group, 'agent_id', agentId)
    const steps = this.k.count('SELECT COUNT(*) AS count FROM steps WHERE turn_group_id = ?', turnGroupId)
    const batches = this.k.count("SELECT COUNT(*) AS count FROM context_items WHERE turn_group_id = ? AND kind = 'tool_calls'", turnGroupId)
    const calls = this.k.page(`SELECT c.id AS call_id, c.workspace_id, c.capability_id, c.effect, c.state, c.outcome,
      c.outcome_unknown, c.parent_call_id, c.revision, s.ordinal AS step_ordinal
      FROM calls c JOIN steps s ON s.id = c.step_id
      WHERE c.project_id = ? AND c.agent_id = ? AND s.turn_group_id = ? AND c.effect != 'read_only'`,
    [projectId, agentId, turnGroupId], options, 's.ordinal DESC, c.created_at DESC, c.id DESC')
    return {
      turn_group_id: turnGroupId, group_state: String(group.state), group_kind: String(group.kind),
      context_revision: agent.context_revision ?? null, active_run: this.k.activeRunId(agentId) !== undefined,
      inventory: steps === 0 && batches > 0 ? 'unlinked_context' : 'recorded_calls',
      items: calls.items.map(call => ({ ...call, classification: turnEffectClassification(call) })),
      next_cursor: calls.nextCursor, collection_revision: calls.collectionRevision
    }
  }

  listProjectionDecisions(projectId: string, agentId: string, options: PageOptions): Page<Document> {
    this.k.ownedAgent(agentId, projectId)
    return this.k.page('SELECT * FROM projection_decisions WHERE agent_id = ?', [agentId], options, 'created_at DESC, id DESC')
  }

  resetProjection(projectId: string, agentId: string, expectedContextRevision: number, stages?: readonly string[]): Document {
    return this.k.write(projectId, refs(['agent', agentId]), () => {
      const agent = this.k.getAgent(projectId, agentId)
      if (agent.context_revision !== expectedContextRevision) fail('REVISION_CONFLICT', 409, 'The Context changed before this command was applied.')
      if (stages?.some((stage) => stage !== 'snip')) fail('VALIDATION_ERROR', 400, 'Only the snip projection can be reset.')
      if (stages === undefined || stages.includes('snip')) {
        this.k.prepare("DELETE FROM projection_decisions WHERE agent_id = ? AND stage = 'snip'").run(agentId)
        this.k.prepare('UPDATE working_context_items SET content = (SELECT zstd_decode_text(content) FROM context_items WHERE id = context_item_id), snipped = 0 WHERE agent_id = ? AND snipped = 1').run(agentId)
        this.k.touchContext(agentId)
      }
      return { agent_id: agentId, context_revision: Number(this.k.one('SELECT context_revision FROM agents WHERE id = ?', agentId).context_revision) }
    })
  }

  appendProjectionDecision(projectId: string, agentId: string, attemptId: string | null, stage: string, sourceTokens: number, projectedTokens: number, details: Json): Document {
    const decisionId = id('projection')
    return this.k.write(projectId, refs(['projection_decision', decisionId]), () => {
      this.k.ownedAgent(agentId, projectId)
      this.k.prepare('INSERT INTO projection_decisions(id, agent_id, attempt_id, stage, source_tokens, projected_tokens, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(decisionId, agentId, attemptId, stage, sourceTokens, projectedTokens, encodeJson(details), now())
      return doc(this.k.require('projection_decisions', decisionId))
    })
  }

  compactContext(projectId: string, agentId: string, summary: string, coveredItemIds: readonly string[], expectedContextRevision: number, focus?: string, expectedAgentRevision?: number): Document {
    const contextId = id('context')
    const turnGroupId = id('turn')
    const timestamp = now()
    return this.k.write(projectId, refs(['turn_group', turnGroupId], ['context_item', contextId], ['agent', agentId]), () => {
      const agent = this.k.getAgent(projectId, agentId)
      if (agent.context_revision !== expectedContextRevision) fail('REVISION_CONFLICT', 409, 'Context changed while Compaction was running.')
      if (expectedAgentRevision !== undefined && agent.revision !== expectedAgentRevision) fail('REVISION_CONFLICT', 409, 'Agent state changed while Compaction was running.')
      if (summary.trim().length === 0 || coveredItemIds.length === 0) fail('COMPACTION_INVALID', 422, 'Compaction requires a nonempty summary and source range.')
      const active = activeContextItems(this.k.all('SELECT * FROM context_items WHERE agent_id = ? ORDER BY ordinal', agentId).map(doc))
        .filter((item) => !(item.kind === 'message' && item.role === 'system'))
      const covered = active.slice(0, coveredItemIds.length)
      if (covered.length !== coveredItemIds.length || covered.some((item, index) => item.id !== coveredItemIds[index])) fail('CONTEXT_SET_MISMATCH', 409, 'Compaction must cover an active history prefix.')
      const boundaries = assertContextBoundaries(boundaryMessages(active), { allowOpenTail: true, unsettledItemIds: this.k.unsettledContextItems(agentId) })
      if (!boundaries.legalCuts.includes(coveredItemIds.length)) fail('CONTEXT_BOUNDARY_INVALID', 409, 'Compaction cannot split or cover an unfinished protocol group.', { legal_cuts: boundaries.legalCuts })
      const firstRetained = active[coveredItemIds.length]
      const ordinal = firstRetained === undefined ? Math.max(...covered.map((item) => Number(item.ordinal))) + 1 : Number(firstRetained.ordinal)
      const lock = this.k.prepare('UPDATE context_items SET locked = 1, revision = revision + 1, updated_at = ? WHERE id = ?')
      for (const itemId of coveredItemIds) lock.run(timestamp, itemId)
      const todo = (this.k.getTodo(projectId, agentId)?.items ?? []) as Document[]
      const snapshot = todo.length ? '\n\nCurrent todo at compaction\n' + todo.map((item, index) => {
        const status = typeof item.status === 'string' ? item.status : ''
        const content = typeof item.content === 'string' ? item.content : ''
        return `${index + 1}. [${status}] ${content}`
      }).join('\n') : ''
      const shift = this.k.prepare('UPDATE context_items SET ordinal = ordinal + 1 WHERE id = ?')
      for (const row of this.k.all('SELECT id FROM context_items WHERE agent_id = ? AND ordinal >= ? ORDER BY ordinal DESC', agentId, ordinal)) shift.run(row.id)
      this.k.insertTurnGroup(turnGroupId, agentId, 'compaction', 'COMPLETE', timestamp)
      this.k.prepare(`INSERT INTO context_items(id, agent_id, turn_group_id, turn_group_ordinal, kind, source_id, role, content, ordinal, visible, locked, revision, created_at, updated_at) VALUES (?, ?, ?, 0, 'compaction', ?, 'assistant', ?, ?, 1, 0, 0, ?, ?)`)
        .run(contextId, agentId, turnGroupId, contextId, encodeText(summary + snapshot), ordinal, timestamp, timestamp)
      this.k.prepare('INSERT INTO context_compactions(context_item_id, source_revision, covered_item_ids_json, focus) VALUES (?, ?, ?, ?)')
        .run(contextId, expectedContextRevision, encodeJson(coveredItemIds), focus === undefined ? null : encodeText(focus))
      this.k.prepare('DELETE FROM working_context_items WHERE agent_id = ?').run(agentId)
      this.k.touchContext(agentId)
      return this.k.getContextItem(projectId, contextId)
    })
  }

  forkContext(projectId: string, sourceAgentId: string, targetAgentId: string, throughOrdinal: number): readonly Document[] {
    return this.k.write(projectId, refs(['agent', targetAgentId]), () => {
      this.k.ownedAgent(sourceAgentId, projectId)
      this.k.ownedAgent(targetAgentId, projectId)
      return this.k.copyContextRange(sourceAgentId, targetAgentId, throughOrdinal, now())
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
    const changes: EntityRef[] = [...refs(['agent', targetAgentId])]
    return this.k.write(projectId, changes, () => {
      const source = this.k.getAgent(projectId, sourceAgentId)
      if (source.context_revision !== input.expectedContextRevision) fail('FORK_SOURCE_CHANGED', 409, 'The source Context changed before Fork.')
      const boundary = this.k.require('context_turn_groups', input.throughTurnGroupId)
      if (boundary.agent_id !== sourceAgentId || boundary.state !== 'COMPLETE') fail('CONTEXT_GROUP_INVALID', 409, 'Context Fork requires a complete source TurnGroup.')
      if (this.k.count('SELECT COUNT(*) AS count FROM context_items WHERE turn_group_id = ? AND locked = 0', input.throughTurnGroupId) === 0) fail('CONTEXT_LOCKED', 409, 'The Context Fork boundary is locked.')
      const throughOrdinal = Number(this.k.one('SELECT MAX(ordinal) AS ordinal FROM context_items WHERE turn_group_id = ?', input.throughTurnGroupId).ordinal)
      const taskId = stringField(source.task_id)
      const timestamp = now()
      const parentAgentId = source.parent_agent_id === null ? undefined : stringField(source.parent_agent_id)
      let sessionId = stringField(source.session_id)
      if (parentAgentId === undefined) {
        sessionId = id('session')
        this.k.prepare('INSERT INTO sessions(id, task_id, title, archived_at, revision, created_at, updated_at) VALUES (?, ?, ?, NULL, 0, ?, ?)')
          .run(sessionId, taskId, input.name, timestamp, timestamp)
        changes.push({ type: 'session', id: sessionId })
      }
      const capabilities = Object.fromEntries(this.k.all('SELECT capability_id, policy FROM capability_assignments WHERE agent_id = ?', sourceAgentId).map((row) => [String(row.capability_id), String(row.policy)]))
      const loadedCapabilities = this.k.all('SELECT capability_id FROM capability_loads WHERE agent_id = ?', sourceAgentId).map((row) => String(row.capability_id))
      this.k.insertAgent(projectId, targetAgentId, {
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
      this.k.copyContextRange(sourceAgentId, targetAgentId, throughOrdinal, timestamp)
      return this.k.getAgent(projectId, targetAgentId)
    })
  }
}
