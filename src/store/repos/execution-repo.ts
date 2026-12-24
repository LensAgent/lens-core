import { contextToolCalls } from '../../core/context-boundaries.js'
import { digest, id, json, jsonRecord, now } from '../../core/codec.js'
import { fail, type EntityRef, type Json, type ModelMessage, type ModelResponse, type Page } from '../../core/domain.js'
import { webActivity } from '../../core/web-activity.js'
import { policyPrompt } from '../../runtime/policy.js'
import { tokenSlice } from '../../runtime/tokenizer.js'
import type { AutoReviewResult, ReviewContext } from '../../contracts/review.js'
import type { RunAuthority } from '../../contracts/authorization.js'
import { decodeJson, decodeText, encodeJson, encodeText } from '../compression.js'
import { STATE_TABLES } from '../schema.js'
import {
  authorityJson,
  doc,
  eventLogFailed,
  isJsonObject,
  limitedAuthority,
  owned,
  policyAnswer,
  rawJson,
  refs,
  storedAuthority,
  stringField,
  strings,
  validateAnswer
} from '../row-codec.js'
import type { StoreKernel } from '../store-kernel.js'
import type { Document, IngressCommand, PageOptions, Row } from '../types.js'

export class ExecutionRepo {
  #ingressRetentionError: string | null = null
  #attemptRetentionError: string | null = null

  constructor(readonly k: StoreKernel) {}

  recover(): readonly EntityRef[] {
    const interrupted: EntityRef[] = []
    const transaction = this.k.database.transaction(() => {
      const timestamp = now()
      const compactionRunIds = new Set(this.k.all(`
        SELECT DISTINCT r.id FROM model_attempts ma
        JOIN steps s ON s.id = ma.step_id
        JOIN runs r ON r.id = s.run_id
        WHERE ma.kind = 'compaction' AND ma.state IN ('PREPARED', 'RUNNING')
      `).map((row) => String(row.id)))
      const interruptedAgentIds = new Set([
        ...this.k.all("SELECT DISTINCT agent_id FROM runs WHERE state != 'TERMINAL'").map((row) => String(row.agent_id)),
        ...this.k.all("SELECT id AS agent_id FROM agents WHERE state IN ('RUNNING', 'WAITING')").map((row) => String(row.agent_id))
      ])
      const attempts = this.k.all("SELECT id FROM model_attempts WHERE state IN ('PREPARED', 'RUNNING')")
      for (const row of attempts) interrupted.push({ type: 'model_attempt', id: String(row.id) })
      this.k.prepare("UPDATE model_attempts SET state = 'TERMINAL', outcome = 'interrupted', error_code = 'PROCESS_INTERRUPTED', updated_at = ? WHERE state IN ('PREPARED', 'RUNNING')").run(timestamp)

      for (const row of this.k.all("SELECT agent_id FROM agent_idle_compactions WHERE state = 'running'")) {
        interrupted.push({ type: 'agent', id: String(row.agent_id) })
      }
      this.k.prepare(`UPDATE agent_idle_compactions AS i SET state = 'interrupted', revision = revision + 1,
        last_finished_at = ?, last_error_code = 'PROCESS_INTERRUPTED', updated_at = ?,
        last_attempt_id = (SELECT m.id FROM model_attempts m WHERE m.agent_id = i.agent_id AND m.kind = 'compaction'
          AND m.context_revision = i.last_context_revision AND m.created_at >= i.last_started_at ORDER BY m.sequence DESC LIMIT 1)
        WHERE state = 'running'`).run(timestamp, timestamp)

      interrupted.push(...this.#materializeInterruptedCalls(timestamp))
      for (const row of this.k.all("SELECT * FROM calls WHERE state != 'TERMINAL'")) {
        interrupted.push(...this.k.interruptCall(row, row.state === 'RUNNING' ? 'PROCESS_INTERRUPTED' : 'RECOVERY_CANCELLED', 'Execution stopped when the process exited; the Call will not be resumed.', timestamp))
      }

      interrupted.push(...this.k.recoverResultContext(timestamp))

      const ledgerSteps = this.k.all("SELECT DISTINCT s.id, r.agent_id FROM steps s JOIN runs r ON r.id = s.run_id JOIN calls c ON c.step_id = s.id WHERE s.state IN ('RUNNING', 'WAITING')")
      for (const row of ledgerSteps) {
        const stepId = String(row.id)
        const agentId = String(row.agent_id)
        const entries = this.k.all('SELECT c.id, c.capability_id, c.call_ordinal, c.outcome, c.outcome_unknown, r.content_json, r.error_code FROM calls c LEFT JOIN results r ON r.call_id = c.id WHERE c.step_id = ? ORDER BY c.call_ordinal, c.id', stepId)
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
        this.k.prepare('INSERT INTO side_effect_ledgers(id, step_id, content, created_at) VALUES (?, ?, ?, ?)').run(ledgerId, stepId, encodeText(content), timestamp)
        this.k.insertContextMessage(agentId, 'system', content, ids, timestamp, 'ledger')
        interrupted.push({ type: 'side_effect_ledger', id: ledgerId }, { type: 'context_item', id: ids.contextId })
      }

      const steps = this.k.all("SELECT id, run_id FROM steps WHERE state IN ('RUNNING', 'WAITING')")
      const updateStep = this.k.prepare("UPDATE steps SET state = 'TERMINAL', outcome = ?, error_code = ?, updated_at = ? WHERE id = ?")
      for (const row of steps) {
        const stepId = String(row.id)
        const compactionFailed = compactionRunIds.has(String(row.run_id))
        interrupted.push({ type: 'step', id: stepId })
        updateStep.run(compactionFailed ? 'failed' : 'interrupted', compactionFailed ? 'COMPACTION_FAILED' : 'PROCESS_INTERRUPTED', timestamp, stepId)
      }
      const openTurnGroups = this.k.all("SELECT id FROM context_turn_groups WHERE state = 'OPEN'")
      if (openTurnGroups.length > 0) {
        this.k.prepare("UPDATE context_turn_groups SET state = 'ABORTED', revision = revision + 1, completed_at = ? WHERE state = 'OPEN'").run(timestamp)
        for (const row of openTurnGroups) interrupted.push({ type: 'turn_group', id: String(row.id) })
      }

      const runs = this.k.all("SELECT id FROM runs WHERE state != 'TERMINAL'")
      const updateRun = this.k.prepare("UPDATE runs SET state = 'TERMINAL', outcome = ?, error_code = ?, revision = revision + 1, updated_at = ? WHERE id = ?")
      for (const row of runs) {
        const runId = String(row.id)
        const compactionFailed = compactionRunIds.has(runId)
        interrupted.push({ type: 'run', id: runId })
        updateRun.run(compactionFailed ? 'failed' : 'interrupted', compactionFailed ? 'COMPACTION_FAILED' : 'PROCESS_INTERRUPTED', timestamp, runId)
      }
      const updateAgent = this.k.prepare("UPDATE agents SET state = 'IDLE', revision = revision + 1, updated_at = ? WHERE id = ?")
      for (const agentId of interruptedAgentIds) {
        updateAgent.run(timestamp, agentId)
        interrupted.push({ type: 'agent', id: agentId })
      }

      if (interrupted.length > 0) this.k.prepare('UPDATE instance SET state_revision = state_revision + 1 WHERE id = 1').run()
      const snapshot = interrupted.length === 0
        ? undefined
        : this.k.eventLog?.failed
          ? (this.k.mirror?.clear(), undefined)
          : this.k.mirror?.capture()
      return { stateRevision: this.k.stateRevision(), snapshot }
    })
    const result = transaction()
    if (result.snapshot !== undefined) this.k.eventLog?.appendSnapshot(result.stateRevision, result.snapshot.rows, result.snapshot.format)
    this.k.observe(interrupted)
    return interrupted
  }

  #materializeInterruptedCalls(timestamp: string): readonly EntityRef[] {
    const changes: EntityRef[] = []
    for (const batch of this.k.all("SELECT * FROM context_items WHERE kind = 'tool_calls' AND visible = 1 AND locked = 0")) {
      const metadata = jsonRecord(decodeJson(batch.metadata_json))
      if (typeof metadata?.source_step_id !== 'string') continue
      const step = this.k.prepare(`SELECT s.*, t.project_id FROM steps s JOIN runs r ON r.id = s.run_id
        JOIN agents a ON a.id = r.agent_id JOIN tasks t ON t.id = a.task_id
        WHERE s.id = ? AND s.state IN ('RUNNING', 'WAITING') AND r.agent_id = ? AND s.turn_group_id = ?`)
        .get(metadata.source_step_id, batch.agent_id, batch.turn_group_id) as Row | undefined
      if (step === undefined) continue
      for (const [ordinal, tool] of contextToolCalls(decodeText(batch.content)).entries()) {
        if (this.k.count('SELECT COUNT(*) AS count FROM calls WHERE step_id = ? AND provider_call_id = ? AND parent_call_id IS NULL', step.id, tool.id) > 0) continue
        const callId = id('call')
        this.k.prepare(`INSERT INTO calls(id, project_id, workspace_id, agent_id, step_id, source, capability_id, provider_call_id, call_ordinal, input_json, effect, state, outcome_unknown, revision, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 'llm', ?, ?, ?, zstd_encode_text('{}'), 'full', 'QUEUED', 0, 0, ?, ?)`)
          .run(callId, step.project_id, this.k.defaultWorkspace(String(step.project_id)).id, batch.agent_id, step.id, tool.name, tool.id, ordinal, timestamp, timestamp)
        changes.push(...this.k.interruptCall(this.k.require('calls', callId), 'PROCESS_INTERRUPTED', 'Execution was interrupted before a Call was recorded; no automatic retry will occur.', timestamp))
      }
    }
    return changes
  }

  listRuns(projectId: string, agentId: string, options: PageOptions): Page<Document> {
    this.k.ownedAgent(agentId, projectId)
    const page = this.k.page('SELECT * FROM runs WHERE agent_id = ?', [agentId], options)
    return { ...page, items: page.items.map((run) => this.k.runSummary(run)) }
  }

  runDetail(projectId: string, runId: string): Document {
    const row = this.k.require('runs', runId)
    const agentId = String(row.agent_id)
    const agent = this.k.getAgent(projectId, agentId)
    const activeStep = this.k.prepare("SELECT id FROM steps WHERE run_id = ? AND state <> 'TERMINAL' ORDER BY created_at DESC, id DESC LIMIT 1").get(runId) as Row | undefined
    const run = this.k.runSummary(doc(row))
    return {
      run,
      agent_id: agentId,
      session: this.k.agentRuntime(agent),
      active_step_id: activeStep === undefined ? null : String(activeStep.id),
      error: typeof run.error_code === 'string'
        ? { code: run.error_code, message: typeof run.error_message === 'string' ? run.error_message : run.error_code }
        : null,
      state_revision: String(this.k.stateRevision())
    }
  }

  rejectReadyRun(projectId: string, runId: string, errorCode: string, message: string): void {
    const existing = this.k.getRun(projectId, runId)
    if (existing.state !== 'READY') return
    const agentId = stringField(existing.agent_id)
    this.k.write(projectId, refs(['run', runId], ['agent', agentId]), () => {
      const timestamp = now()
      const updated = this.k.prepare("UPDATE runs SET state = 'TERMINAL', outcome = 'failed', error_code = ?, error_message = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND state = 'READY'")
        .run(errorCode, encodeText(message), timestamp, runId)
      if (updated.changes === 1) {
        this.k.prepare("UPDATE agents SET state = 'IDLE', revision = revision + 1, updated_at = ? WHERE id = ?").run(timestamp, agentId)
      }
    })
  }

  authorityTargets(clientId: string): { readonly agents: readonly { projectId: string; agentId: string }[]; readonly calls: readonly { projectId: string; callId: string }[] } {
    const agents = this.k.all(`SELECT r.authorization_json, a.id AS agent_id, t.project_id FROM runs r
      JOIN agents a ON a.id = r.agent_id JOIN tasks t ON t.id = a.task_id WHERE r.state != 'TERMINAL'`)
      .filter(row => storedAuthority(decodeJson(row.authorization_json))?.clientId === clientId)
      .map(row => ({ projectId: String(row.project_id), agentId: String(row.agent_id) }))
    const calls = this.k.all("SELECT id, project_id, authorization_json FROM calls WHERE state != 'TERMINAL'")
      .filter(row => storedAuthority(decodeJson(row.authorization_json))?.clientId === clientId)
      .map(row => ({ projectId: String(row.project_id), callId: String(row.id) }))
    return { agents, calls }
  }

  getRunGoal(projectId: string, runId: string): Document {
    const run = this.k.require('runs', runId)
    this.k.ownedAgent(String(run.agent_id), projectId)
    const ids = strings(decodeJson(run.goal_message_ids_json))
    if (ids.length > 0) {
      const messages = ids.map((messageId) => this.k.getMessage(projectId, messageId))
      return { message_ids: ids, content: messages.map((message) => stringField(message.content)).join('\n\n') }
    }
    const context = this.k.prepare('SELECT * FROM context_items WHERE agent_id = ? AND visible = 1 ORDER BY ordinal DESC LIMIT 1').get(run.agent_id) as Row | undefined
    return context === undefined ? { content: '' } : doc(context)
  }

  retryAgent(projectId: string, agentId: string, authorization?: RunAuthority, expected?: { id: string; revision: number }): Document {
    this.k.ownedAgent(agentId, projectId)
    const runId = id('run')
    return this.k.write(projectId, refs(['run', runId]), () => {
      const previous = this.k.prepare("SELECT * FROM runs WHERE agent_id = ? AND state = 'TERMINAL' ORDER BY created_at DESC, id DESC LIMIT 1").get(agentId) as Row | undefined
      if (previous === undefined) fail('RUN_NOT_FOUND', 404, 'The Agent has no terminal Run to retry.')
      if (expected !== undefined && (previous.id !== expected.id || previous.revision !== expected.revision)) {
        fail('RUN_STATE_CONFLICT', 409, 'The latest Run changed before retry.')
      }
      if (!this.k.retryableFailure(doc(previous))) fail('RUN_NOT_RETRYABLE', 409, 'The latest Run cannot be retried.')
      if (this.k.activeRunId(agentId) !== undefined) fail('AGENT_BUSY', 409, 'The Agent already has an active Run.')
      const previousAuthority = storedAuthority(decodeJson(previous.authorization_json))
      if (previousAuthority && !authorization) fail('AUTHORITY_REQUIRED', 403, 'Retry requires current Run authorization.')
      const retryAuthority = limitedAuthority(authorization, previousAuthority)
      const timestamp = now()
      const initialStepPending = this.k.count('SELECT COUNT(*) AS count FROM pending_messages WHERE agent_id = ?', agentId) === 0 ? 1 : 0
      this.k.prepare(`INSERT INTO runs(id, agent_id, authorization_json, goal_message_ids_json, initial_step_pending, state, outcome, error_code, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'READY', NULL, NULL, 0, ?, ?)`)
        .run(runId, agentId, encodeJson(authorityJson(retryAuthority)), decodeText(previous.goal_message_ids_json), initialStepPending, timestamp, timestamp)
      return this.k.getRun(projectId, runId)
    })
  }

  claimRun(projectId: string, agentId: string): { readonly run: Document; readonly step: Document; readonly pending: readonly Document[] } | null {
    this.k.ownedAgent(agentId, projectId)
    const ready = this.k.prepare(`
      SELECT * FROM runs WHERE agent_id = ? AND state = 'READY'
      AND (initial_step_pending = 1 OR EXISTS (SELECT 1 FROM pending_messages WHERE pending_messages.agent_id = runs.agent_id))
      ORDER BY created_at, id LIMIT 1
    `).get(agentId) as Row | undefined
    if (ready === undefined) return null
    const runId = String(ready.id)
    const stepId = id('step')
    const pending = this.k.all('SELECT * FROM pending_messages WHERE agent_id = ? ORDER BY ordinal, id', agentId)
    const changes = [...refs(['run', runId], ['step', stepId], ['agent', agentId])]
    return this.k.write(projectId, changes, () => {
      const timestamp = now()
      const turnGroupId = id('turn')
      this.k.insertTurnGroup(turnGroupId, agentId, 'turn', 'OPEN', timestamp)
      changes.push({ type: 'turn_group', id: turnGroupId }, ...this.k.appendPendingContext(agentId, turnGroupId, pending, timestamp))
      const goals = strings(decodeJson(ready.goal_message_ids_json))
      const goalMessageIds = [...new Set([...goals, ...pending.map((entry) => String(entry.message_id))])]
      const update = this.k.prepare("UPDATE runs SET state = 'RUNNING', goal_message_ids_json = ?, initial_step_pending = 0, revision = revision + 1, updated_at = ? WHERE id = ? AND state = 'READY'")
        .run(encodeJson(goalMessageIds), timestamp, runId)
      if (update.changes !== 1) fail('RUN_STATE_CONFLICT', 409, 'The Run is no longer ready.')
      const ordinal = this.k.nextOrdinal('steps', 'run_id', runId)
      this.k.prepare("INSERT INTO steps(id, run_id, turn_group_id, ordinal, state, outcome, error_code, created_at, updated_at) VALUES (?, ?, ?, ?, 'RUNNING', NULL, NULL, ?, ?)")
        .run(stepId, runId, turnGroupId, ordinal, timestamp, timestamp)
      this.k.prepare("UPDATE agents SET state = 'RUNNING', revision = revision + 1, updated_at = ? WHERE id = ?").run(timestamp, agentId)
      return { run: this.k.getRun(projectId, runId), step: doc(this.k.require('steps', stepId)), pending: pending.map(doc) }
    })
  }

  consumePending(projectId: string, pendingId: string): void {
    this.k.write(projectId, refs(['pending_message', pendingId]), () => {
      const pending = this.k.require('pending_messages', pendingId)
      this.k.ownedAgent(String(pending.agent_id), projectId)
      this.k.prepare('DELETE FROM pending_messages WHERE id = ?').run(pendingId)
    })
  }

  restorePending(projectId: string, pending: Document): Document {
    const pendingId = stringField(pending.id)
    const agentId = stringField(pending.agent_id)
    return this.k.write(projectId, refs(['pending_message', pendingId]), () => {
      this.k.ownedAgent(agentId, projectId)
      const existing = this.k.prepare('SELECT * FROM pending_messages WHERE id = ?').get(pendingId) as Row | undefined
      if (existing !== undefined) return doc(existing)
      const rows = this.k.all('SELECT id, ordinal FROM pending_messages WHERE agent_id = ? ORDER BY ordinal DESC', agentId)
      const shift = this.k.prepare('UPDATE pending_messages SET ordinal = ordinal + 1, revision = revision + 1, updated_at = ? WHERE id = ?')
      const timestamp = now()
      for (const row of rows) shift.run(timestamp, row.id)
      this.k.prepare('INSERT INTO pending_messages(id, agent_id, message_id, source_agent_id, content, ordinal, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)')
        .run(pendingId, agentId, stringField(pending.message_id), pending.source_agent_id ?? null, encodeText(stringField(pending.content)), Number(pending.revision ?? 0) + 1, stringField(pending.created_at), timestamp)
      return doc(this.k.require('pending_messages', pendingId))
    })
  }

  consumePendingForStep(projectId: string, stepId: string): readonly Document[] {
    const step = this.k.getStep(projectId, stepId)
    const run = this.k.getRun(projectId, stringField(step.run_id))
    const agentId = stringField(run.agent_id)
    const pending = this.k.all('SELECT * FROM pending_messages WHERE agent_id = ? ORDER BY ordinal, id', agentId)
    if (pending.length === 0) return []
    const changes = [...refs(['agent', agentId], ['run', stringField(run.id)], ...pending.map(entry => ['pending_message', String(entry.id)] as const))]
    return this.k.write(projectId, changes, () => {
      if (step.state === 'TERMINAL' || run.state === 'TERMINAL') fail('RUN_STATE_CONFLICT', 409, 'The Run no longer accepts pending input.')
      this.k.assertContext(agentId, false)
      const timestamp = now()
      changes.push(...this.k.appendPendingContext(agentId, stringField(step.turn_group_id), pending, timestamp))
      const goals = [...new Set([...strings(run.goal_message_ids ?? []), ...pending.map(entry => String(entry.message_id))])]
      this.k.prepare('UPDATE runs SET goal_message_ids_json = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(encodeJson(goals), timestamp, run.id)
      const remove = this.k.prepare('DELETE FROM pending_messages WHERE id = ?')
      for (const entry of pending) remove.run(entry.id)
      return pending.map(doc)
    })
  }

  listSteps(projectId: string, runId: string, options: PageOptions): Page<Document> {
    this.k.getRun(projectId, runId)
    return this.k.page('SELECT * FROM steps WHERE run_id = ?', [runId], options, 'ordinal DESC, id DESC')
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
    return this.k.write(projectId, refs(['model_attempt', attemptId]), () => {
      this.k.ownedAgent(input.agentId, projectId)
      if (input.stepId !== null) this.k.getStep(projectId, input.stepId)
      const sequence = this.k.count('SELECT COUNT(*) AS count FROM model_attempts WHERE agent_id = ? AND kind = ?', input.agentId, input.kind)
      this.k.prepare(`INSERT INTO model_attempts(id, agent_id, step_id, kind, sequence, model, state, outcome, profile_id, profile_version, profile_digest, config_digest, context_revision, request_digest, request_json, preparation_json, usage_json, error_code, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'PREPARED', NULL, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`)
        .run(attemptId, input.agentId, input.stepId, input.kind, sequence, input.model, input.profileId, input.profileVersion, input.profileDigest, input.configDigest, input.contextRevision, digest(input.request), encodeJson(input.request), encodeJson(input.preparation), timestamp, timestamp)
      const statement = this.k.prepare('INSERT INTO attempt_capabilities(attempt_id, ordinal, capability_id, schema_json) VALUES (?, ?, ?, ?)')
      input.capabilities.forEach((entry, ordinal) => statement.run(attemptId, ordinal, entry.id, encodeJson(entry.schema)))
      return this.k.getAttempt(projectId, attemptId)
    })
  }

  listAttempts(projectId: string, field: 'agent_id' | 'step_id', ownerId: string, options: PageOptions): Page<Document> {
    if (field === 'agent_id') this.k.ownedAgent(ownerId, projectId)
    else this.k.getStep(projectId, ownerId)
    return this.k.page(`SELECT * FROM model_attempts WHERE ${field} = ?`, [ownerId], options, 'rowid DESC')
  }

  latestModelAttempt(projectId: string, agentId: string, kind?: 'agent' | 'compaction', model?: string): Document | null {
    this.k.ownedAgent(agentId, projectId)
    const row = this.k.prepare(`SELECT * FROM model_attempts WHERE agent_id = ? AND state != 'PREPARED' ${kind === undefined ? '' : 'AND kind = ?'} ${model === undefined ? '' : 'AND model = ?'} ORDER BY rowid DESC LIMIT 1`)
      .get(agentId, ...(kind === undefined ? [] : [kind]), ...(model === undefined ? [] : [model])) as Row | undefined
    return row === undefined ? null : doc(row)
  }

  modelAttemptInputs(projectId: string, agentId: string, model: string): { readonly request: Json; readonly preparation: Json } {
    this.k.ownedAgent(agentId, projectId)
    const latest = this.k.prepare("SELECT preparation_json FROM model_attempts WHERE agent_id = ? AND state != 'PREPARED' ORDER BY rowid DESC LIMIT 1").get(agentId) as Row | undefined
    const baseline = this.k.prepare("SELECT request_json FROM model_attempts WHERE agent_id = ? AND kind = 'agent' AND model = ? AND state != 'PREPARED' ORDER BY rowid DESC LIMIT 1").get(agentId, model) as Row | undefined
    return { request: baseline === undefined ? null : decodeJson(baseline.request_json), preparation: latest === undefined ? null : decodeJson(latest.preparation_json) }
  }

  cacheUsage(projectId: string, agentId: string): Document {
    this.k.ownedAgent(agentId, projectId)
    const row = this.k.one(`WITH usage AS MATERIALIZED (SELECT zstd_decode_text(usage_json) AS body FROM model_attempts WHERE agent_id = ?)
      SELECT COUNT(*) AS attempts,
      SUM(CASE WHEN json_type(body, '$.cache_read_tokens') = 'integer' THEN 1 ELSE 0 END) AS reported_attempts,
      SUM(CASE WHEN json_type(body, '$.cache_read_tokens') = 'integer' THEN json_extract(body, '$.input_tokens') ELSE 0 END) AS reported_input_tokens,
      SUM(json_extract(body, '$.cache_read_tokens')) AS cache_read_tokens,
      SUM(json_extract(body, '$.cache_write_tokens')) AS cache_write_tokens,
      SUM(json_extract(body, '$.uncached_input_tokens')) AS uncached_input_tokens
      FROM usage`, agentId)
    const denominator = Number(row.reported_input_tokens ?? 0)
    const latest = this.k.prepare("SELECT preparation_json FROM model_attempts WHERE agent_id = ? AND state != 'PREPARED' ORDER BY rowid DESC LIMIT 1").get(agentId) as Row | undefined
    const preparation = latest === undefined ? null : decodeJson(latest.preparation_json)
    const plan = isJsonObject(preparation) && isJsonObject(preparation.cache_plan) ? preparation.cache_plan : null
    return {
      ...doc(row), unknown_attempts: Number(row.attempts) - Number(row.reported_attempts ?? 0),
      reported_hit_ratio: denominator > 0 ? Number(row.cache_read_tokens) / denominator : null,
      latest_attempt_mode: typeof plan?.mode === 'string' ? plan.mode : null,
      latest_attempt_status: typeof plan?.status === 'string' ? plan.status : null,
      latest_attempt_hints_applied: typeof plan?.hintsApplied === 'boolean' ? plan.hintsApplied : null
    }
  }

  transitionAttempt(projectId: string, attemptId: string, from: string, to: string, outcome: string | null = null, usage: Json | null = null, errorCode: string | null = null, observation: Json | null = null): Document {
    return this.k.write(projectId, refs(['model_attempt', attemptId]), () => {
      const current = this.k.require('model_attempts', attemptId)
      this.k.ownedAgent(String(current.agent_id), projectId)
      const result = this.k.prepare('UPDATE model_attempts SET state = ?, outcome = ?, usage_json = ?, error_code = ?, updated_at = ?, observation_json = COALESCE(?, observation_json) WHERE id = ? AND state = ?')
        .run(to, outcome, usage === null ? null : encodeJson(usage), errorCode, now(), observation === null ? null : encodeJson(observation), attemptId, from)
      if (result.changes !== 1) fail('ATTEMPT_STATE_CONFLICT', 409, 'The ModelAttempt state changed.')
      return this.k.getAttempt(projectId, attemptId)
    })
  }

  recordToolOrdinal(projectId: string, attemptId: string, ordinal: number, providerToolId: string | null, complete: boolean): void {
    this.k.write(projectId, refs(['model_attempt', attemptId]), () => {
      const row = this.k.require('model_attempts', attemptId)
      this.k.ownedAgent(String(row.agent_id), projectId)
      this.k.prepare('INSERT INTO attempt_tool_ordinals(attempt_id, ordinal, provider_tool_id, complete) VALUES (?, ?, ?, ?) ON CONFLICT(attempt_id, ordinal) DO UPDATE SET provider_tool_id = excluded.provider_tool_id, complete = excluded.complete')
        .run(attemptId, ordinal, providerToolId, complete ? 1 : 0)
    })
  }

  detachCall(projectId: string, callId: string): Document {
    return this.k.write(projectId, refs(['call', callId]), () => {
      this.k.callRow(projectId, callId)
      this.k.prepare("UPDATE calls SET delivery = 'background', revision = revision + 1 WHERE project_id = ? AND id = ? AND state != 'TERMINAL'")
        .run(projectId, callId)
      return this.k.getCall(projectId, callId)
    })
  }

  terminalById(projectId: string, agentId: string, workspaceId: string, terminalId: string): Document | undefined {
    const row = this.k.prepare(`SELECT c.id, c.policy, r.terminal_archive_json AS archive_json
      FROM calls c LEFT JOIN results r ON r.call_id = c.id
      WHERE c.project_id = ? AND c.agent_id = ? AND c.workspace_id = ? AND c.terminal_id = ?`)
      .get(projectId, agentId, workspaceId, terminalId) as Row | undefined
    return row ? doc(row) : undefined
  }

  terminalArchiveTarget(projectId: string, agentId: string, callId: string): Document | undefined {
    const row = this.k.prepare(`SELECT c.terminal_id, c.input_json, r.id AS result_id, r.terminal_archive_json AS archive_json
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
    const intervals = Array.isArray(archive.read_ranges) ? archive.read_ranges as number[][] : []
    let cursor = archive.unread_offset
    const pending: number[][] = []
    for (const pair of [...intervals, [start, end]].sort((a, b) => Number(a[0]) - Number(b[0]))) {
      const lower = Number(pair[0]), upper = Number(pair[1])
      if (lower <= cursor) cursor = Math.max(cursor, upper)
      else pending.push(pair)
    }
    const resultId = stringField(target.result_id)
    this.k.write(projectId, [...refs(['result', resultId])], () => {
      this.k.prepare('UPDATE results SET terminal_archive_json = ? WHERE id = ?')
        .run(encodeJson({ ...archive, unread_offset: cursor, read_ranges: pending }), resultId)
    })
  }

  archiveTerminal(projectId: string, agentId: string, callId: string, summary: Document, artifacts: readonly string[]): boolean {
    const target = this.terminalArchiveTarget(projectId, agentId, callId)
    if (!target || target.terminal_id !== summary.terminal_id || jsonRecord(target.archive)?.running === false) return false
    const resultId = stringField(target.result_id)
    const changes = [...refs(['result', resultId], ['call', callId])]
    const done = summary.running !== true
    this.k.write(projectId, changes, () => {
      const link = this.k.prepare('INSERT OR IGNORE INTO result_artifacts(result_id, artifact_id) VALUES (?, ?)')
      for (const artifactId of artifacts) {
        this.k.getArtifact(projectId, artifactId)
        link.run(resultId, artifactId)
      }
      this.k.prepare('UPDATE results SET terminal_archive_json = ?, archive_pending = ?, capture = ? WHERE id = ?')
        .run(encodeJson({ ...summary, command: tokenSlice(stringField(target.command), 256, false) }),
          done ? 1 : 0, done ? 'complete' : 'partial', resultId)
      if (done && !this.k.activeRunId(agentId)) this.k.deliverCallEvents(projectId, agentId, changes)
    })
    return true
  }

  createPartition(projectId: string, stepId: string, mode: 'parallel' | 'serial'): Document {
    const partitionId = id('partition')
    return this.k.write(projectId, refs(['call_partition', partitionId]), () => {
      this.k.getStep(projectId, stepId)
      const ordinal = this.k.nextOrdinal('call_partitions', 'step_id', stepId)
      this.k.prepare('INSERT INTO call_partitions(id, step_id, ordinal, mode, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(partitionId, stepId, ordinal, mode, now())
      return doc(this.k.require('call_partitions', partitionId))
    })
  }

  listPartitions(projectId: string, stepId: string, options: PageOptions): Page<Document> {
    this.k.getStep(projectId, stepId)
    return this.k.page('SELECT * FROM call_partitions WHERE step_id = ?', [stepId], options, 'ordinal ASC, id ASC')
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
    const replay = input.ingress === undefined ? null : this.k.ingressReplay(input.ingress)
    if (replay !== null) return replay
    const callId = id('call')
    const timestamp = now()
    return this.k.write(projectId, refs(['call', callId]), () => {
      this.k.getWorkspace(projectId, input.workspaceId)
      if (!input.agentId) fail('AGENT_REQUIRED', 400, 'A Call requires an Agent.')
      if (this.k.isSideQuestion(projectId, input.agentId)) fail('SIDE_QUESTION_TOOL_FORBIDDEN', 403, 'Side questions cannot create Calls.')
      if (input.stepId !== undefined) {
        const step = this.k.getStep(projectId, input.stepId)
        const run = this.k.getRun(projectId, stringField(step.run_id))
        if (run.agent_id !== input.agentId) fail('CALL_AGENT_INVALID', 409, 'The Call must belong to its Step’s Agent.')
      }
      if (input.attemptId !== undefined && this.k.getAttempt(projectId, input.attemptId).agent_id !== input.agentId) {
        fail('CALL_AGENT_INVALID', 409, 'The Call must belong to its model attempt’s Agent.')
      }
      if (input.parentCallId !== undefined && this.k.callRow(projectId, input.parentCallId).agent_id !== input.agentId) {
        fail('CALL_AGENT_INVALID', 409, 'The Call must belong to its parent’s Agent.')
      }
      const inherited = input.parentCallId !== undefined ? this.k.callAuthority(projectId, input.parentCallId)
        : input.stepId !== undefined ? this.k.stepAuthority(projectId, input.stepId) : undefined
      const authorization = limitedAuthority(inherited, input.authorization ?? input.ingress?.authorization)
      const terminalId = input.capabilityId === 'terminal_command_run' ? id('terminal') : null
      this.k.prepare(`INSERT INTO calls(id, project_id, workspace_id, agent_id, step_id, attempt_id, partition_id, parent_call_id, source, capability_id, provider_call_id, call_ordinal, input_json, continuation_json, authorization_json, terminal_id, effect, policy, state, wait_reason, outcome, outcome_unknown, auto_review_passed, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, 0, ?, ?)`)
        .run(callId, projectId, input.workspaceId, input.agentId, input.stepId ?? null, input.attemptId ?? null, input.partitionId ?? null, input.parentCallId ?? null, input.source, input.capabilityId, input.providerCallId ?? null, input.callOrdinal ?? null, encodeJson(input.arguments), encodeJson(input.prompt === undefined ? {} : { prompt: input.prompt }), encodeJson(authorityJson(authorization)), terminalId, input.effect, input.policy ?? null, input.state, input.waitReason ?? null, input.autoReviewPassed === undefined ? null : input.autoReviewPassed ? 1 : 0, timestamp, timestamp)
      const call = this.k.getCall(projectId, callId)
      if (input.ingress !== undefined) this.k.recordIngress(projectId, input.ingress, call)
      return call
    })
  }

  callSummary(projectId: string, callId: string): Document {
    const call = this.k.callRow(projectId, callId)
    return this.k.callSummaries([call])[0] ?? call
  }

  callDetail(projectId: string, callId: string): Document {
    const call = this.k.callRow(projectId, callId)
    const result = this.k.prepare('SELECT id FROM results WHERE call_id = ?').get(callId) as Row | undefined
    const summary = this.k.callSummaries([call])[0] ?? {}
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

  listCalls(projectId: string, options: PageOptions, filters: { readonly stepId?: string; readonly state?: string } = {}): Page<Document> {
    this.k.requireProject(projectId)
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
    const page = this.k.page(`SELECT * FROM calls WHERE ${clauses.join(' AND ')}`, parameters, options)
    return { ...page, items: this.k.callSummaries(page.items) }
  }

  activeCallIds(projectId: string, agentId: string): readonly string[] {
    this.k.ownedAgent(agentId, projectId)
    return this.k.all("SELECT id FROM calls WHERE project_id = ? AND agent_id = ? AND state != 'TERMINAL' ORDER BY created_at", projectId, agentId)
      .map((row) => String(row.id))
  }

  hasActiveRuntimeObjects(projectId: string): boolean {
    this.k.requireProject(projectId)
    return this.k.count("SELECT COUNT(*) AS count FROM runs r JOIN agents a ON a.id = r.agent_id JOIN tasks t ON t.id = a.task_id WHERE t.project_id = ? AND r.state != 'TERMINAL'", projectId) > 0
      || this.k.count("SELECT COUNT(*) AS count FROM calls WHERE project_id = ? AND state != 'TERMINAL'", projectId) > 0
  }

  decideCall(projectId: string, callId: string, decision: 'approve' | 'reject' | 'cancel', expectedRevision?: number): { readonly call: Document; readonly result: Document | null } {
    const changes = [...refs(['call', callId])]
    return this.k.write(projectId, changes, () => {
      const current = this.k.require('calls', callId)
      owned(current, 'project_id', projectId)
      if (expectedRevision !== undefined) this.k.expect(current, expectedRevision)
      const state = String(current.state)
      if (decision !== 'cancel') {
        const prompt = jsonRecord(jsonRecord(doc(current).continuation)?.prompt)
        if (state !== 'WAITING' || current.wait_reason !== 'user_input' || prompt?.kind !== 'policy_approval') {
          fail('CALL_STATE_CONFLICT', 409, 'The Call is not waiting for a policy decision.')
        }
      }
      if (decision === 'approve') {
        this.k.prepare("UPDATE calls SET state = 'QUEUED', wait_reason = NULL, continuation_json = zstd_encode_text('{}'), revision = revision + 1, updated_at = ? WHERE id = ?").run(now(), callId)
        return { call: this.k.getCall(projectId, callId), result: null }
      }
      if (state === 'TERMINAL') fail('CALL_STATE_CONFLICT', 409, 'The Call is already terminal.')
      const resultId = id('result')
      const timestamp = now()
      this.k.prepare("UPDATE calls SET state = 'TERMINAL', wait_reason = NULL, outcome = 'cancelled', outcome_unknown = CASE WHEN state = 'RUNNING' THEN 1 ELSE 0 END, revision = revision + 1, updated_at = ? WHERE id = ?")
        .run(timestamp, callId)
      this.k.prepare("INSERT INTO results(id, call_id, outcome, content_json, error_code, error_message, created_at) VALUES (?, ?, ?, zstd_encode_text('{}'), ?, ?, ?)")
        .run(resultId, callId, 'cancelled', decision === 'reject' ? 'CALL_REJECTED' : 'CALL_CANCELLED', encodeText(decision === 'reject' ? 'The user rejected the Call.' : 'The user cancelled the Call.'), timestamp)
      this.k.idleCallEvents(current, changes)
      return { call: this.k.getCall(projectId, callId), result: doc(this.k.require('results', resultId)) }
    })
  }

  answerCall(projectId: string, callId: string, expectedRevision: number, answer: Json): { readonly call: Document; readonly result: Document | null } {
    const changes = [...refs(['call', callId])]
    return this.k.write(projectId, changes, () => {
      const current = this.k.require('calls', callId)
      owned(current, 'project_id', projectId)
      this.k.expect(current, expectedRevision)
      if (current.state !== 'WAITING' || current.wait_reason !== 'user_input') fail('CALL_STATE_CONFLICT', 409, 'The Call is not waiting for user input.')
      const continuation = jsonRecord(doc(current).continuation)
      const prompt = continuation?.prompt
      validateAnswer(jsonRecord(prompt), answer)
      if (jsonRecord(prompt)?.kind === 'policy_approval' && policyAnswer(answer) === 'reject') {
        const resultId = id('result')
        const timestamp = now()
        this.k.prepare("UPDATE calls SET state = 'TERMINAL', wait_reason = NULL, outcome = 'cancelled', revision = revision + 1, updated_at = ? WHERE id = ?").run(timestamp, callId)
        this.k.prepare("INSERT INTO results(id, call_id, outcome, content_json, error_code, error_message, created_at) VALUES (?, ?, 'cancelled', zstd_encode_text('{}'), 'CALL_REJECTED', zstd_encode_text('The user rejected the Call.'), ?)")
          .run(resultId, callId, timestamp)
        this.k.idleCallEvents(current, changes)
        return { call: this.k.getCall(projectId, callId), result: doc(this.k.require('results', resultId)) }
      }
      const nextContinuation = jsonRecord(prompt)?.kind === 'policy_approval' ? {} : { ...continuation, answer }
      this.k.prepare("UPDATE calls SET continuation_json = ?, state = 'QUEUED', wait_reason = NULL, revision = revision + 1, updated_at = ? WHERE id = ?")
        .run(encodeJson(nextContinuation), now(), callId)
      return { call: this.k.getCall(projectId, callId), result: null }
    })
  }

  reviewCall(projectId: string, callId: string, review: AutoReviewResult): Document {
    return this.k.write(projectId, refs(['call', callId]), () => {
      const current = this.k.require('calls', callId)
      owned(current, 'project_id', projectId)
      if (current.state !== 'WAITING' || current.wait_reason !== 'policy_review') fail('CALL_STATE_CONFLICT', 409, 'The Call is not waiting for policy review.')
      const approved = review.status === 'reviewed' && review.outcome === 'allow'
      this.k.prepare('UPDATE calls SET continuation_json = ?, state = ?, wait_reason = ?, auto_review_passed = ?, auto_review_json = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(approved ? encodeJson({}) : encodeJson({ prompt: policyPrompt(String(current.capability_id), review.rationale) }), approved ? 'QUEUED' : 'WAITING', approved ? null : 'user_input', review.status === 'failed' ? null : approved ? 1 : 0, encodeJson(review), now(), callId)
      return this.k.getCall(projectId, callId)
    })
  }

  autoReviewContext(projectId: string, agentId: string): ReviewContext {
    this.k.ownedAgent(agentId, projectId)
    const authorization: Document[] = []
    let currentId: string | null = agentId
    const visited = new Set<string>()
    while (currentId !== null) {
      if (visited.has(currentId)) break
      visited.add(currentId)
      authorization.push(...this.k.all(`WITH decoded AS (
        SELECT m.id, m.agent_id, m.content, m.created_at, m.rowid AS sequence,
          zstd_decode_text(m.metadata_json) AS meta
        FROM messages m WHERE m.agent_id = ? AND m.role = 'user' AND m.source_agent_id IS NULL
      )
      SELECT d.id, d.agent_id, d.content, d.created_at, d.sequence,
        COALESCE(json_extract(d.meta, '$.ingress_origin'), 'unknown') AS ingress_origin
      FROM decoded d
      WHERE (d.meta IS NULL OR json_extract(d.meta, '$.ingress_origin') = 'user')
        AND (EXISTS (SELECT 1 FROM pending_messages p WHERE p.message_id = d.id)
          OR EXISTS (SELECT 1 FROM context_items ci JOIN context_turn_groups g ON g.id = ci.turn_group_id
            WHERE ci.source_id = d.id AND ci.kind = 'message' AND g.state != 'ABORTED'))
      ORDER BY d.sequence`, currentId).map(doc))
      const parent = this.k.prepare('SELECT parent_agent_id FROM agents WHERE id = ?').get(currentId) as Row | undefined
      currentId = typeof parent?.parent_agent_id === 'string' ? parent.parent_agent_id : null
    }
    authorization.sort((a, b) => Number(a.sequence) - Number(b.sequence))
    const evidence = this.k.all(`WITH recent AS (
      SELECT ci.role, ci.kind, ci.tool_name, zstd_decode_text(ci.content) AS body, ci.ordinal
      FROM context_items ci JOIN context_turn_groups g ON g.id = ci.turn_group_id
      WHERE ci.agent_id = ? AND ci.visible = 1 AND g.state != 'ABORTED'
      ORDER BY ci.ordinal DESC LIMIT 12
    )
    SELECT role, kind, tool_name, substr(body, 1, 1000) AS excerpt,
      CASE WHEN length(body) > 1000 THEN 1 ELSE 0 END AS truncated
    FROM recent ORDER BY ordinal ASC`, agentId).map(doc)
    return { authorization, workspacePaths: this.k.projectWorkspacePaths(projectId, stringField(this.k.defaultWorkspace(projectId).id)), evidence }
  }

  interruptCall(projectId: string, callId: string, errorCode: string, message: string): Document {
    const changes: EntityRef[] = []
    return this.k.write(projectId, changes, () => {
      const call = this.k.require('calls', callId)
      owned(call, 'project_id', projectId)
      changes.push(...this.k.interruptCall(call, errorCode, message, now()))
      return this.k.getCall(projectId, callId)
    })
  }

  interruptProjectCalls(projectId: string): void {
    const changes: EntityRef[] = []
    this.k.write(projectId, changes, () => {
      const timestamp = now()
      for (const call of this.k.all("SELECT * FROM calls WHERE project_id = ? AND state != 'TERMINAL'", projectId)) {
        changes.push(...this.k.interruptCall(call, 'PROCESS_INTERRUPTED', 'The runtime stopped; this Call will not be resumed.', timestamp))
      }
    })
  }

  callAdmission(projectId: string, callId: string): 'ready' | 'blocked' | 'inactive' {
    return this.#callAdmission(projectId, this.k.callRow(projectId, callId))
  }

  #callAdmission(projectId: string, call: Document): 'ready' | 'blocked' | 'inactive' {
    if (call.state !== 'QUEUED') return 'inactive'
    if (typeof call.parent_call_id === 'string') {
      const parent = this.k.callRow(projectId, call.parent_call_id)
      if (parent.state !== 'RUNNING' && call.delivery !== 'background') fail('CALL_PARENT_INACTIVE', 409, 'The parent Call is no longer running.')
      if (call.source !== 'program' || parent.capability_id !== 'programmatic_tool_run' ||
        typeof call.agent_id !== 'string' || typeof call.step_id !== 'string' || typeof call.attempt_id !== 'string' ||
        parent.agent_id !== call.agent_id || parent.step_id !== call.step_id || parent.attempt_id !== call.attempt_id) {
        fail('CALL_PARENT_INVALID', 409, 'The nested Call does not belong to its program parent.')
      }
      const frozen = this.k.prepare('SELECT 1 FROM attempt_capabilities WHERE attempt_id = ? AND capability_id = ?')
        .get(call.attempt_id, call.capability_id)
      if (frozen === undefined) fail('CAPABILITY_NOT_LOADED', 403, 'The nested Capability is outside the frozen model attempt.')
      const selected = jsonRecord(parent.input)?.capabilityIds
      if (Array.isArray(selected) && !selected.includes(call.capability_id ?? null)) {
        fail('CAPABILITY_NOT_LOADED', 403, 'The nested Capability is outside the parent program selection.')
      }
      return 'ready'
    }
    if (typeof call.partition_id !== 'string') return 'ready'
    const partition = this.k.require('call_partitions', call.partition_id)
    if (partition.step_id !== call.step_id) fail('CALL_PARTITION_INVALID', 409, 'The Call does not belong to its partition Step.')
    const predecessor = this.k.prepare(`SELECT 1 FROM calls c JOIN call_partitions p ON p.id = c.partition_id
      WHERE p.step_id = ? AND p.ordinal < ? AND c.parent_call_id IS NULL
      AND c.attempt_id IS ? AND c.delivery = 'foreground' AND c.state != 'TERMINAL' LIMIT 1`)
      .get(partition.step_id, partition.ordinal, call.attempt_id ?? null)
    return predecessor === undefined ? 'ready' : 'blocked'
  }

  startCall(projectId: string, callId: string, validate?: (call: Document) => void): Document {
    return this.k.write(projectId, refs(['call', callId]), () => {
      const call = this.k.callRow(projectId, callId)
      const admission = this.#callAdmission(projectId, call)
      if (admission === 'blocked') fail('CALL_BLOCKED', 409, 'An earlier top-level partition has not finished.')
      if (admission === 'inactive') fail('CALL_STATE_CONFLICT', 409, 'The Call is not queued.')
      validate?.(call)
      const result = this.k.prepare("UPDATE calls SET state = 'RUNNING', revision = revision + 1, updated_at = ? WHERE id = ? AND state = 'QUEUED'").run(now(), callId)
      if (result.changes !== 1) fail('CALL_STATE_CONFLICT', 409, 'The Call is not queued.')
      return this.k.getCall(projectId, callId)
    })
  }

  failQueuedCall(projectId: string, callId: string, errorCode: string, errorMessage: string | null, content: Json = {}): { readonly call: Document; readonly result: Document } {
    const resultId = id('result')
    const timestamp = now()
    const changes = [...refs(['call', callId], ['result', resultId])]
    return this.k.write(projectId, changes, () => {
      const call = this.k.callRow(projectId, callId)
      const update = this.k.prepare(`UPDATE calls SET state = 'TERMINAL', outcome = 'failed', wait_reason = NULL,
        outcome_unknown = 0, revision = revision + 1, updated_at = ? WHERE id = ? AND state = 'QUEUED'`).run(timestamp, callId)
      if (update.changes !== 1) fail('CALL_STATE_CONFLICT', 409, 'Only a queued Call can fail without executing.')
      this.k.prepare(`INSERT INTO results(id, call_id, outcome, content_json, error_code, error_message, created_at)
        VALUES (?, ?, 'failed', ?, ?, ?, ?)`).run(resultId, callId, encodeJson(content), errorCode, errorMessage === null ? null : encodeText(errorMessage), timestamp)
      this.k.idleCallEvents(call, changes)
      return { call: this.k.getCall(projectId, callId), result: doc(this.k.require('results', resultId)) }
    })
  }

  waitCall(projectId: string, callId: string, prompt: Json): Document {
    return this.k.write(projectId, refs(['call', callId]), () => {
      const current = this.k.require('calls', callId)
      owned(current, 'project_id', projectId)
      if (current.state !== 'RUNNING') fail('CALL_STATE_CONFLICT', 409, 'Only a running Call can request user input.')
      this.k.prepare("UPDATE calls SET state = 'WAITING', wait_reason = 'user_input', continuation_json = ?, revision = revision + 1, updated_at = ? WHERE id = ?")
        .run(encodeJson({ prompt }), now(), callId)
      return this.k.getCall(projectId, callId)
    })
  }

  completeCall(projectId: string, callId: string, outcome: string, content: Json, errorCode: string | null = null, errorMessage: string | null = null, artifacts: readonly string[] = [], truncated = false, capture: 'complete' | 'partial' | 'unknown' = 'unknown', stored: 'full' | 'unknown' = 'unknown'): { readonly call: Document; readonly result: Document } {
    const resultId = id('result')
    const timestamp = now()
    const changes = [...refs(['call', callId], ['result', resultId])]
    return this.k.write(projectId, changes, () => {
      const call = this.k.callRow(projectId, callId)
      const update = this.k.prepare("UPDATE calls SET state = 'TERMINAL', outcome = ?, outcome_unknown = 0, revision = revision + 1, updated_at = ? WHERE id = ? AND state = 'RUNNING'")
        .run(outcome, timestamp, callId)
      if (update.changes !== 1) fail('CALL_STATE_CONFLICT', 409, 'The Call is not running.')
      this.k.prepare('INSERT INTO results(id, call_id, outcome, content_json, truncated, capture, stored, error_code, error_message, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(resultId, callId, outcome, encodeJson(content), truncated ? 1 : 0, capture, stored, errorCode, errorMessage === null ? null : encodeText(errorMessage), timestamp)
      const link = this.k.prepare('INSERT INTO result_artifacts(result_id, artifact_id) VALUES (?, ?)')
      for (const artifactId of artifacts) link.run(resultId, artifactId)
      this.k.idleCallEvents(call, changes)
      return { call: this.k.getCall(projectId, callId), result: doc(this.k.require('results', resultId)) }
    })
  }

  includeResult(projectId: string, resultId: string, agentId: string, expectedContextRevision: number): Document {
    const result = this.k.getResult(projectId, resultId)
    const call = this.k.require('calls', stringField(result.call_id))
    const contextId = id('context')
    const turnGroupId = id('turn')
    const timestamp = now()
    return this.k.write(projectId, refs(['turn_group', turnGroupId], ['context_item', contextId], ['agent', agentId]), () => {
      this.k.ownedAgent(agentId, projectId)
      if (Number(this.k.one('SELECT context_revision FROM agents WHERE id = ?', agentId).context_revision) !== expectedContextRevision) {
        fail('REVISION_CONFLICT', 409, 'The Context changed before this command was applied.')
      }
      const ordinal = this.k.nextOrdinal('context_items', 'agent_id', agentId)
      this.k.insertTurnGroup(turnGroupId, agentId, 'included', 'COMPLETE', timestamp)
      this.k.prepare(`INSERT INTO context_items(id, agent_id, turn_group_id, turn_group_ordinal, kind, source_id, role, content, ordinal, visible, locked, revision, created_at, updated_at) VALUES (?, ?, ?, 0, 'result', ?, 'tool', ?, ?, 1, 0, 0, ?, ?)`)
        .run(contextId, agentId, turnGroupId, resultId, encodeText(this.k.resultContextContent(call, result)), ordinal, timestamp, timestamp)
      this.k.touchContext(agentId)
      return this.k.getContextItem(projectId, contextId)
    })
  }

  appendModelResponse(projectId: string, agentId: string, stepId: string, text: string, calls: NonNullable<ModelMessage['toolCalls']>, response: ModelResponse): Document {
    const messageId = id('message')
    const contextId = id('context')
    const timestamp = now()
    const metadata = encodeJson({ source_step_id: stepId, model_response: response as unknown as Json })
    return this.k.write(projectId, refs(['message', messageId], ['context_item', contextId]), () => {
      this.k.ownedAgent(agentId, projectId)
      const turnGroupId = stringField(this.k.getStep(projectId, stepId).turn_group_id)
      this.k.prepare("INSERT INTO messages(id, agent_id, source_agent_id, role, content, metadata_json, created_at) VALUES (?, ?, NULL, 'assistant', ?, ?, ?)")
        .run(messageId, agentId, encodeText(text), metadata, timestamp)
      const hasCalls = calls.length > 0
      this.k.prepare(`INSERT INTO context_items(id, agent_id, turn_group_id, turn_group_ordinal, kind, source_id, role, content, ordinal, visible, locked, revision, created_at, updated_at, metadata_json) VALUES (?, ?, ?, ?, ?, ?, 'assistant', ?, ?, 1, 0, 0, ?, ?, ?)`)
        .run(contextId, agentId, turnGroupId, this.k.nextOrdinal('context_items', 'turn_group_id', turnGroupId), hasCalls ? 'tool_calls' : 'message', hasCalls ? contextId : messageId, hasCalls ? encodeJson(calls as unknown as Json) : encodeText(text),
          this.k.nextOrdinal('context_items', 'agent_id', agentId), timestamp, timestamp, metadata)
      this.k.touchContext(agentId)
      return this.k.getContextItem(projectId, contextId)
    })
  }

  appendAssistantMessage(projectId: string, agentId: string, stepId: string, content: string): Document {
    const messageId = id('message')
    const contextId = id('context')
    const timestamp = now()
    return this.k.write(projectId, refs(['message', messageId], ['context_item', contextId]), () => {
      this.k.ownedAgent(agentId, projectId)
      const turnGroupId = stringField(this.k.getStep(projectId, stepId).turn_group_id)
      const encoded = encodeText(content)
      this.k.prepare("INSERT INTO messages(id, agent_id, source_agent_id, role, content, metadata_json, created_at) VALUES (?, ?, NULL, 'assistant', ?, NULL, ?)")
        .run(messageId, agentId, encoded, timestamp)
      const ordinal = this.k.nextOrdinal('context_items', 'agent_id', agentId)
      const groupOrdinal = this.k.nextOrdinal('context_items', 'turn_group_id', turnGroupId)
      this.k.prepare(`INSERT INTO context_items(id, agent_id, turn_group_id, turn_group_ordinal, kind, source_id, role, content, ordinal, visible, locked, revision, created_at, updated_at) VALUES (?, ?, ?, ?, 'message', ?, 'assistant', ?, ?, 1, 0, 0, ?, ?)`)
        .run(contextId, agentId, turnGroupId, groupOrdinal, messageId, encoded, ordinal, timestamp, timestamp)
      this.k.touchContext(agentId)
      return this.k.getMessage(projectId, messageId)
    })
  }

  appendToolCalls(projectId: string, agentId: string, stepId: string, calls: readonly { readonly id: string; readonly name: string; readonly arguments: Json }[]): Document {
    const contextId = id('context')
    const timestamp = now()
    return this.k.write(projectId, refs(['context_item', contextId]), () => {
      this.k.ownedAgent(agentId, projectId)
      const turnGroupId = stringField(this.k.getStep(projectId, stepId).turn_group_id)
      const ordinal = this.k.nextOrdinal('context_items', 'agent_id', agentId)
      const groupOrdinal = this.k.nextOrdinal('context_items', 'turn_group_id', turnGroupId)
      this.k.prepare(`INSERT INTO context_items(id, agent_id, turn_group_id, turn_group_ordinal, kind, source_id, role, content, metadata_json, ordinal, visible, locked, revision, created_at, updated_at) VALUES (?, ?, ?, ?, 'tool_calls', ?, 'assistant', ?, ?, ?, 1, 0, 0, ?, ?)`)
        .run(contextId, agentId, turnGroupId, groupOrdinal, contextId, encodeJson(calls), encodeJson({ source_step_id: stepId }), ordinal, timestamp, timestamp)
      this.k.touchContext(agentId)
      return this.k.getContextItem(projectId, contextId)
    })
  }

  finishStep(projectId: string, stepId: string, outcome: string, errorCode: string | null = null, errorMessage: string | null = null): { readonly step: Document; readonly run: Document; readonly agent: Document } {
    const initialStep = this.k.require('steps', stepId)
    const runId = String(initialStep.run_id)
    const initialRun = this.k.require('runs', runId)
    const agentId = String(initialRun.agent_id)
    this.k.ownedAgent(agentId, projectId)
    if (initialStep.state === 'TERMINAL') {
      return { step: this.k.getStep(projectId, stepId), run: this.k.getRun(projectId, runId), agent: this.k.getAgent(projectId, agentId) }
    }
    const changes: EntityRef[] = [...refs(['step', stepId], ['run', runId], ['agent', agentId])]
    return this.k.write(projectId, changes, () => {
      const step = this.k.require('steps', stepId)
      const run = this.k.require('runs', runId)
      this.k.ownedAgent(agentId, projectId)
      const timestamp = now()
      const stepUpdated = this.k.prepare("UPDATE steps SET state = 'TERMINAL', outcome = ?, error_code = ?, error_message = ?, updated_at = ? WHERE id = ? AND state != 'TERMINAL'")
        .run(outcome, errorCode, errorMessage === null ? null : encodeText(errorMessage), timestamp, stepId)
      if (stepUpdated.changes === 0) {
        return { step: this.k.getStep(projectId, stepId), run: this.k.getRun(projectId, runId), agent: this.k.getAgent(projectId, agentId) }
      }
      const hasPending = this.k.count('SELECT COUNT(*) AS count FROM pending_messages WHERE agent_id = ?', agentId) > 0
      for (const call of this.k.all("SELECT c.* FROM calls c JOIN steps s ON s.id = c.step_id WHERE s.run_id = ? AND c.state != 'TERMINAL'", runId)) {
        if (this.k.isBackground(projectId, doc(call))) continue
        changes.push(...this.k.interruptCall(call, errorCode ?? 'RUN_ENDED', errorMessage ?? 'The Run ended before this Call completed.', timestamp))
      }
      changes.push(...this.k.recoverResultContext(timestamp, agentId))
      const continueRun = outcome === 'success' && hasPending
      this.k.prepare("UPDATE runs SET state = ?, outcome = ?, error_code = ?, error_message = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND state != 'TERMINAL'")
        .run(continueRun ? 'READY' : 'TERMINAL', continueRun ? null : outcome, continueRun ? null : errorCode, continueRun || errorMessage === null ? null : encodeText(errorMessage), timestamp, runId)
      if (outcome === 'failed' && run.state !== 'TERMINAL' && hasPending) {
        const consumed = new Set(strings(decodeJson(run.goal_message_ids_json)))
        const freshInput = this.k.all('SELECT message_id FROM pending_messages WHERE agent_id = ?', agentId)
          .some(message => !consumed.has(String(message.message_id)))
        if (freshInput) {
          const nextRunId = id('run')
          this.k.prepare(`INSERT INTO runs(id, agent_id, authorization_json, goal_message_ids_json, state, outcome, error_code, revision, created_at, updated_at) VALUES (?, ?, ?, zstd_encode_text('[]'), 'READY', NULL, NULL, 0, ?, ?)`)
            .run(nextRunId, agentId, run.authorization_json === null ? null : decodeText(run.authorization_json), timestamp, timestamp)
          changes.push({ type: 'run', id: nextRunId })
        }
      }
      this.k.prepare("UPDATE agents SET state = 'IDLE', revision = revision + 1, updated_at = ? WHERE id = ? AND NOT EXISTS (SELECT 1 FROM runs WHERE agent_id = ? AND state = 'RUNNING')")
        .run(timestamp, agentId, agentId)
      this.k.prepare("UPDATE context_turn_groups SET state = ?, revision = revision + 1, completed_at = ? WHERE id = ? AND state = 'OPEN'")
        .run(outcome === 'success' ? 'COMPLETE' : 'ABORTED', timestamp, step.turn_group_id)
      this.k.deliverCallEvents(projectId, agentId, changes)
      return { step: this.k.getStep(projectId, stepId), run: this.k.getRun(projectId, runId), agent: this.k.getAgent(projectId, agentId) }
    })
  }

  continueRun(projectId: string, stepId: string): Document {
    const initialStep = this.k.require('steps', stepId)
    const runId = String(initialStep.run_id)
    const initialRun = this.k.require('runs', runId)
    this.k.ownedAgent(String(initialRun.agent_id), projectId)
    const nextStepId = id('step')
    const changes: EntityRef[] = [...refs(['step', stepId], ['step', nextStepId], ['run', runId])]
    return this.k.write(projectId, changes, () => {
      const step = this.k.require('steps', stepId)
      const timestamp = now()
      const update = this.k.prepare("UPDATE steps SET state = 'TERMINAL', outcome = 'success', updated_at = ? WHERE id = ? AND state != 'TERMINAL'")
        .run(timestamp, stepId)
      if (update.changes !== 1) fail('STEP_STATE_CONFLICT', 409, 'The Step is already terminal.')
      const ordinal = this.k.nextOrdinal('steps', 'run_id', runId)
      this.k.prepare("INSERT INTO steps(id, run_id, turn_group_id, ordinal, state, outcome, error_code, created_at, updated_at) VALUES (?, ?, ?, ?, 'RUNNING', NULL, NULL, ?, ?)")
        .run(nextStepId, runId, step.turn_group_id, ordinal, timestamp, timestamp)
      this.k.prepare("UPDATE runs SET state = 'RUNNING', revision = revision + 1, updated_at = ? WHERE id = ? AND state != 'TERMINAL'").run(timestamp, runId)
      return doc(this.k.require('steps', nextStepId))
    })
  }

  yieldResults(projectId: string, agentId: string, callIds: readonly string[]): readonly Document[] {
    const timestamp = now()
    const changes: EntityRef[] = []
    return this.k.write(projectId, changes, () => {
      this.k.ownedAgent(agentId, projectId)
      const rows = callIds.map((callId) => {
        const call = this.k.require('calls', callId)
        owned(call, 'agent_id', agentId)
        if (call.delivery === 'background') return { call, result: { id: callId } as Row }
        if (call.state !== 'TERMINAL') fail('CALL_STATE_CONFLICT', 409, 'All Calls must be terminal before Result Yield.')
        const result = this.k.prepare('SELECT * FROM results WHERE call_id = ?').get(callId) as Row | undefined
        if (result === undefined) fail('RESULT_NOT_FOUND', 503, 'A terminal Call has no Result.')
        changes.push({ type: 'result', id: String(result.id) })
        return { call, result }
      }).sort((left, right) => Number(left.call.call_ordinal ?? 0) - Number(right.call.call_ordinal ?? 0))
      const yielded: Document[] = []
      for (const { call, result } of rows) {
        if (typeof call.provider_call_id !== 'string') fail('DATABASE_CORRUPT', 503, 'An LLM Call has no Provider Call ID.')
        if (typeof call.step_id !== 'string') fail('DATABASE_CORRUPT', 503, 'An LLM Call has no Step.')
        if (this.k.count("SELECT COUNT(*) AS count FROM context_items WHERE agent_id = ? AND kind = 'result' AND source_id = ? AND tool_call_id IS NOT NULL", agentId, result.id) > 0) continue
        const turnGroupId = String(this.k.require('steps', call.step_id).turn_group_id)
        this.k.insertResultContext(agentId, turnGroupId, call, result, timestamp,
          this.k.nextOrdinal('context_items', 'agent_id', agentId), this.k.nextOrdinal('context_items', 'turn_group_id', turnGroupId))
        yielded.push({ ...doc(result), tool_call_id: call.provider_call_id, tool_name: String(call.capability_id) })
      }
      this.k.touchContext(agentId)
      return yielded
    })
  }

  cancelAgent(projectId: string, agentId: string, includeBackground = true, source?: string): readonly Document[] {
    const changes: EntityRef[] = [...refs(['agent', agentId])]
    return this.k.write(projectId, changes, () => {
      this.k.ownedAgent(agentId, projectId)
      for (const row of this.k.all("SELECT id FROM runs WHERE agent_id = ? AND state != 'TERMINAL'", agentId)) {
        changes.push({ type: 'run', id: String(row.id) })
      }
      const timestamp = now()
      this.k.prepare("UPDATE model_attempts SET state = 'TERMINAL', outcome = 'cancelled', error_code = 'USER_CANCELLED', updated_at = ? WHERE agent_id = ? AND state != 'TERMINAL'").run(timestamp, agentId)
      for (const call of this.k.all("SELECT * FROM calls WHERE agent_id = ? AND state != 'TERMINAL'", agentId)) {
        if (!includeBackground && this.k.isBackground(projectId, doc(call))) continue
        changes.push(...this.k.interruptCall(call, 'CALL_CANCELLED', 'The Agent was stopped; this Call will not be resumed.', timestamp))
      }
      changes.push(...this.k.recoverResultContext(timestamp, agentId))
      this.k.prepare("UPDATE steps SET state = 'TERMINAL', outcome = 'cancelled', error_code = 'USER_CANCELLED', updated_at = ? WHERE run_id IN (SELECT id FROM runs WHERE agent_id = ?) AND state != 'TERMINAL'").run(timestamp, agentId)
      this.k.prepare("UPDATE runs SET state = 'TERMINAL', outcome = 'cancelled', error_code = 'USER_CANCELLED', revision = revision + 1, updated_at = ? WHERE agent_id = ? AND state != 'TERMINAL'").run(timestamp, agentId)
      this.k.prepare("UPDATE agents SET state = 'IDLE', revision = revision + 1, updated_at = ? WHERE id = ?").run(timestamp, agentId)
      this.k.prepare("UPDATE context_turn_groups SET state = 'ABORTED', revision = revision + 1, completed_at = ? WHERE agent_id = ? AND state = 'OPEN'").run(timestamp, agentId)
      if (source && changes.some(change => change.type === 'run')) {
        const ids = { messageId: id('message'), contextId: id('context'), turnGroupId: id('turn') }
        this.k.insertContextMessage(agentId, 'system', JSON.stringify({
          interrupted_by: source, cancel_background: includeBackground,
          message: 'Run interrupted. Do not automatically resume interrupted operations.'
        }), ids, timestamp, 'ledger')
        changes.push({ type: 'context_item', id: ids.contextId })
      }
      return this.k.all('SELECT * FROM runs WHERE agent_id = ? ORDER BY created_at DESC', agentId).map(doc)
    })
  }

  runTimeline(projectId: string, runId: string, options: PageOptions): Page<Document> {
    this.k.getRun(projectId, runId)
    return this.k.page(`
      SELECT 'step' AS entity_type, id, created_at, state, outcome, error_code FROM steps WHERE run_id = ?
      UNION ALL
      SELECT 'call' AS entity_type, c.id, c.created_at, c.state, c.outcome, NULL AS error_code
      FROM calls c JOIN steps s ON s.id = c.step_id WHERE s.run_id = ?
    `, [runId, runId], options, 'created_at ASC, id ASC')
  }

  stepOutput(projectId: string, stepId: string): Document {
    const step = this.k.getStep(projectId, stepId)
    const attempt = this.k.prepare("SELECT id, state, outcome FROM model_attempts WHERE step_id = ? AND kind = 'agent' ORDER BY rowid DESC LIMIT 1").get(stepId) as Row | undefined
    const messageRow = this.k.prepare(`WITH candidates AS (
      SELECT m.rowid AS rid FROM messages m JOIN runs r ON r.agent_id = m.agent_id
      WHERE r.id = ? AND m.role = 'assistant' AND json_extract(zstd_decode_text(m.metadata_json), '$.source_step_id') = ?
      UNION ALL SELECT m.rowid FROM context_items c JOIN messages m ON m.id = c.source_id JOIN runs r ON r.agent_id = m.agent_id
      WHERE c.turn_group_id = ? AND c.kind = 'message' AND m.role = 'assistant' AND r.id = ?)
      SELECT * FROM messages WHERE rowid = (SELECT MAX(rid) FROM candidates)`)
      .get(step.run_id, stepId, step.turn_group_id, step.run_id) as Row | undefined
    const message = messageRow === undefined ? null : doc(messageRow)
    const response = message === null ? undefined : (message.metadata as { model_response?: ModelResponse } | null)?.model_response
    const thinking = response?.content.filter(part => part.type === 'reasoning').map(part => part.text).join('') ?? ''
    const calls = this.k.all('SELECT * FROM calls WHERE step_id = ? ORDER BY call_ordinal, id', stepId).map(doc)
    const results = this.k.all('SELECT r.* FROM results r JOIN calls c ON c.id = r.call_id WHERE c.step_id = ? ORDER BY c.call_ordinal, c.id', stepId).map(doc)
    return {
      calls, results, step_id: stepId, attempt_id: attempt === undefined ? null : String(attempt.id),
      attempt_state: attempt === undefined ? null : String(attempt.state),
      attempt_outcome: (attempt?.outcome as string | null | undefined) ?? null,
      assistant_message_id: message?.id ?? null, text: message?.content ?? '', thinking,
      web: webActivity(response),
      incomplete: message === null,
      stream_closed: attempt === undefined ? step.state === 'TERMINAL' : attempt.state === 'TERMINAL',
      last_persisted_stream_sequence: null, attempt_revision: null, step_revision: null,
      source: message === null ? 'none' : 'assistant_message'
    }
  }

  storageStats(idempotencyResponseDays = 30, attemptRequestDays = 30, attemptRequestMinPerAgent = 100): Document {
    const pageCount = Number(this.k.one('PRAGMA page_count').page_count)
    const pageSize = Number(this.k.one('PRAGMA page_size').page_size)
    const tables = ['projects', 'workspaces', 'tasks', 'sessions', 'agents', 'messages', 'runs', 'steps', 'model_attempts', 'calls', 'results', 'artifacts', 'context_items']
    return {
      bytes: pageCount * pageSize,
      ingress_responses: {
        retention_days: idempotencyResponseDays,
        pruned: this.k.count('SELECT COUNT(*) AS count FROM ingress_requests WHERE response_pruned_at IS NOT NULL'),
        last_error: this.#ingressRetentionError ?? (eventLogFailed(this.k.eventLog) ? 'EVENT_LOG_UNAVAILABLE' : null)
      },
      attempt_requests: {
        retention_days: attemptRequestDays,
        minimum_per_agent: attemptRequestMinPerAgent,
        pruned: this.k.count("SELECT COUNT(*) AS count FROM model_attempts WHERE request_snapshot_state = 'pruned'"),
        last_error: this.#attemptRetentionError ?? (eventLogFailed(this.k.eventLog) ? 'EVENT_LOG_UNAVAILABLE' : null)
      },
      tables: Object.fromEntries(tables.map((table) => [table, this.k.count(`SELECT COUNT(*) AS count FROM ${table}`)]))
    }
  }

  exportState(): Json {
    return Object.fromEntries(STATE_TABLES.map((table) => [table,
      this.k.all(`SELECT ${table === 'context_items' ? 'rowid, *' : '*'} FROM ${table} ORDER BY rowid`).map((row) => rawJson(table, row))
    ]))
  }

  pruneIngressResponses(before: string, batchRows = 32): number {
    try {
      const count = this.#commitRetention(() => {
        const rows = this.k.all(`SELECT client_id, key FROM ingress_requests
          WHERE response_pruned_at IS NULL AND created_at < ? ORDER BY created_at, client_id, key LIMIT ?`, before, batchRows)
        const update = this.k.prepare(`UPDATE ingress_requests SET response_json = ?, response_pruned_at = ?
          WHERE client_id = ? AND key = ? AND response_pruned_at IS NULL`)
        const timestamp = now()
        let updated = 0
        for (const row of rows) updated += update.run(encodeJson(null), timestamp, row.client_id, row.key).changes
        return updated
      })
      this.#ingressRetentionError = null
      return count
    } catch (error) {
      this.#ingressRetentionError = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
        ? error.code : 'INGRESS_RETENTION_FAILED'
      throw error
    }
  }

  pruneAttemptRequests(before: string, minimumPerAgent = 100, batchRows = 64): number {
    try {
      const count = this.#commitRetention(() => {
        const rows = this.k.all(`SELECT m.rowid AS storage_rowid FROM model_attempts m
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
        const update = this.k.prepare(`UPDATE model_attempts SET request_json = NULL,
          request_snapshot_state = 'pruned', request_snapshot_pruned_at = ?
          WHERE rowid = ? AND state = 'TERMINAL' AND request_snapshot_state = 'present'`)
        const timestamp = now()
        let updated = 0
        for (const row of rows) updated += update.run(timestamp, row.storage_rowid).changes
        return updated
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
    if (eventLogFailed(this.k.eventLog)) fail('EVENT_LOG_UNAVAILABLE', 503, 'Retention is paused because the Event Log is unavailable.')
    const transaction = this.k.database.transaction(() => {
      const count = command()
      return { count, revision: this.k.stateRevision(), snapshot: count === 0 ? undefined : this.k.mirror?.capture() }
    })
    const result = transaction()
    if (result.snapshot !== undefined) this.k.eventLog?.appendSnapshot(result.revision, result.snapshot.rows, result.snapshot.format)
    if (eventLogFailed(this.k.eventLog)) fail('EVENT_LOG_UNAVAILABLE', 503, 'Retention was committed but its Event Log snapshot failed.')
    return result.count
  }
}
