import { assertContextBoundaries, boundaryMessages } from '../../core/context-boundaries.js'
import { id, now } from '../../core/codec.js'
import { activeContextItems } from '../../core/context.js'
import { fail, type Page } from '../../core/domain.js'
import { authorityAllows, type RunAuthority } from '../../contracts/authorization.js'
import { decodeJson, encodeJson, encodeText } from '../compression.js'
import {
  attentionItems,
  authorityJson,
  dedupeById,
  doc,
  messageIdsForWrite,
  messageRefs,
  owned,
  refs,
  SNAPSHOT_RUN_LIMIT,
  storedAuthority,
  stringField
} from '../row-codec.js'
import type { StoreKernel } from '../store-kernel.js'
import type { AgentCreate, Document, IdleCompactionCandidate, IngressCommand, PageOptions, Row } from '../types.js'

export class SessionRepo {
  constructor(readonly k: StoreKernel) {}

  listSessions(projectId: string, taskId: string, options: PageOptions, archived = false): Page<Document> {
    this.k.ownedTask(taskId, projectId)
    const page = this.k.page('SELECT * FROM sessions WHERE task_id = ? AND (? = 1 OR archived_at IS NULL)', [taskId, archived ? 1 : 0], options)
    return { ...page, items: page.items.map((session) => this.k.sessionSummary(session, projectId)) }
  }

  listHarnessSessions(authorization?: RunAuthority): Document {
    if (authorization && !authorization.permissions.includes('project.read')) return { sessions: [] }
    const projects = authorization && !authorization.projectIds.includes('*') ? authorization.projectIds : undefined
    const sessions = this.k.all(`SELECT s.id AS session_id, s.title, t.project_id, p.name AS project_name, s.task_id, t.title AS task_title,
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
    const source = this.k.getAgent(projectId, sourceAgentId)
    const session = this.k.require('sessions', sessionId ?? stringField(source.session_id))
    const task = this.k.require('tasks', String(session.task_id))
    if (authorization !== undefined && !authorityAllows(authorization, 'project.read', String(task.project_id))) {
      fail('PERMISSION_DENIED', 403, 'The Session is outside the caller authorization.')
    }
    const rows = this.k.all('SELECT id, name, parent_agent_id, state, model, model_reasoning_effort, updated_at FROM agents WHERE session_id = ? ORDER BY created_at, id', session.id)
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
      const run = this.k.prepare('SELECT id, state, updated_at FROM runs WHERE agent_id = ? ORDER BY rowid DESC LIMIT 1').get(agentId) as Row | undefined
      const phase = run ? this.k.runPhase(doc(run)) : 'IDLE'
      const tools = this.k.all(`SELECT id, capability_id, state, wait_reason, updated_at FROM calls
        WHERE agent_id = ? AND state != 'TERMINAL' ORDER BY rowid`, agentId)
      const latest = this.k.prepare("SELECT id, outcome, updated_at FROM runs WHERE agent_id = ? AND state = 'TERMINAL' ORDER BY rowid DESC LIMIT 1").get(agentId) as Row | undefined
      const answer = latest ? this.#agentAnswer(agentId, String(latest.id)) : null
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
    return {
      session_id: String(session.id), project_id: String(task.project_id), task_id: String(task.id),
      root_agent_ids: roots.map(row => String(row.id)), agents
    }
  }

  #agentAnswer(agentId: string, runId: string): Document | null {
    const answer = this.k.prepare(`SELECT m.id, m.content FROM messages m JOIN context_items ci ON ci.source_id = m.id AND ci.kind = 'message'
      WHERE ci.agent_id = ? AND m.role = 'assistant' AND m.source_agent_id IS NULL
      AND ci.turn_group_id IN (SELECT turn_group_id FROM steps WHERE run_id = ?)
      ORDER BY ci.ordinal DESC LIMIT 1`).get(agentId, runId) as Row | undefined
    return answer ? doc(answer) : null
  }

  sessionDetail(projectId: string, sessionId: string): Document {
    const session = this.k.getSession(projectId, sessionId)
    const rootAgentId = session.root_agent_id
    const rootAgent = typeof rootAgentId === 'string' ? this.k.getAgent(projectId, rootAgentId) : null
    return {
      session,
      root_agent: rootAgent,
      runtime: rootAgent === null ? null : this.k.agentRuntime(rootAgent),
      active_run: rootAgent === null ? null : this.k.activeRun(stringField(rootAgent.id)),
      state_revision: String(this.k.stateRevision())
    }
  }

  agentDetail(projectId: string, agentId: string): Document {
    const agent = this.k.getAgent(projectId, agentId)
    return {
      agent,
      session: this.k.agentRuntime(agent),
      active_run: this.k.activeRun(agentId)
    }
  }

  idleCompactionStatus(projectId: string, agentId: string): Document {
    this.k.ownedAgent(agentId, projectId)
    const row = this.k.prepare('SELECT * FROM agent_idle_compactions WHERE agent_id = ?').get(agentId) as Row | undefined
    const attemptId = typeof row?.last_attempt_id === 'string' ? row.last_attempt_id : null
    const attempt = attemptId === null ? null : this.k.getAttempt(projectId, attemptId)
    return {
      agent_id: agentId, enabled: row?.enabled === 1, state: typeof row?.state === 'string' ? row.state : 'disabled',
      revision: typeof row?.revision === 'number' ? row.revision : 0,
      last_context_revision: typeof row?.last_context_revision === 'number' ? row.last_context_revision : null,
      last_started_at: typeof row?.last_started_at === 'string' ? row.last_started_at : null,
      last_finished_at: typeof row?.last_finished_at === 'string' ? row.last_finished_at : null,
      last_error_code: typeof row?.last_error_code === 'string' ? row.last_error_code : null,
      last_attempt_id: attemptId, last_attempt_usage: attempt?.usage ?? null
    }
  }

  setIdleCompaction(projectId: string, agentId: string, enabled: boolean, expectedRevision: number, authorization: RunAuthority | undefined): Document {
    this.k.ownedAgent(agentId, projectId)
    if (enabled && (authorization === undefined || !authorityAllows(authorization, 'run.start', projectId))) {
      fail('AUTHORITY_REQUIRED', 403, 'Idle Compaction requires an explicit originating authorization.')
    }
    return this.k.write(projectId, refs(['agent', agentId]), () => {
      const current = this.k.prepare('SELECT * FROM agent_idle_compactions WHERE agent_id = ?').get(agentId) as Row | undefined
      if (Number(current?.revision ?? 0) !== expectedRevision) fail('REVISION_CONFLICT', 409, 'Idle Compaction settings changed.')
      if (enabled && current?.state === 'running') fail('COMPACTION_IN_PROGRESS', 409, 'Wait for the current Compaction to finish.')
      const timestamp = now()
      this.k.prepare(`INSERT INTO agent_idle_compactions(agent_id, enabled, authorization_json, state, revision, updated_at)
        VALUES (?, ?, ?, ?, 1, ?)
        ON CONFLICT(agent_id) DO UPDATE SET enabled = excluded.enabled, authorization_json = excluded.authorization_json,
          state = excluded.state, revision = agent_idle_compactions.revision + 1, updated_at = excluded.updated_at`)
        .run(agentId, enabled ? 1 : 0, enabled ? encodeJson(authorityJson(authorization)) : null, enabled ? 'waiting' : 'disabled', timestamp)
      return this.idleCompactionStatus(projectId, agentId)
    })
  }

  idleCompactionCandidates(before: string, afterAgentId: string, limit: number): readonly IdleCompactionCandidate[] {
    const rows = this.k.all(`SELECT a.id AS agent_id, t.project_id, i.authorization_json, i.revision AS settings_revision FROM agent_idle_compactions i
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
    return this.k.write(projectId, refs(['agent', agentId]), () => {
      const candidate = this.k.prepare(`SELECT a.id FROM agent_idle_compactions i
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
      this.k.prepare(`UPDATE agent_idle_compactions SET state = 'running', revision = revision + 1,
        last_context_revision = ?, last_started_at = ?, last_finished_at = NULL, last_error_code = NULL,
        last_attempt_id = NULL, updated_at = ? WHERE agent_id = ?`).run(contextRevision, timestamp, timestamp, agentId)
      return this.idleCompactionStatus(projectId, agentId)
    })
  }

  assertIdleCompactionClaim(projectId: string, agentId: string, revision: number, contextRevision: number, agentRevision: number): void {
    const candidate = this.k.prepare(`SELECT a.id FROM agent_idle_compactions i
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
    this.k.ownedAgent(agentId, projectId)
    const current = this.k.prepare('SELECT revision, state FROM agent_idle_compactions WHERE agent_id = ?').get(agentId) as Row | undefined
    if (current?.state !== 'running' || current.revision !== revision) return
    this.k.write(projectId, refs(['agent', agentId]), () => {
      const timestamp = now()
      const invalidAuthority = errorCode === 'AUTHORIZATION_REVOKED' || errorCode === 'PERMISSION_DENIED' || errorCode === 'AUTHORITY_REQUIRED'
      this.k.prepare(`UPDATE agent_idle_compactions SET state = ?, revision = revision + 1,
        last_finished_at = ?, last_error_code = ?, last_attempt_id = ?, updated_at = ?,
        enabled = CASE WHEN ? = 1 THEN 0 ELSE enabled END,
        authorization_json = CASE WHEN ? = 1 THEN NULL ELSE authorization_json END
        WHERE agent_id = ? AND revision = ? AND state = 'running'`)
        .run(state, timestamp, errorCode, attemptId, timestamp, invalidAuthority ? 1 : 0, invalidAuthority ? 1 : 0, agentId, revision)
    })
  }

  rejectIdleCompactionAuthority(projectId: string, agentId: string, revision: number, errorCode: string): void {
    this.k.ownedAgent(agentId, projectId)
    const current = this.k.prepare('SELECT revision, enabled FROM agent_idle_compactions WHERE agent_id = ?').get(agentId) as Row | undefined
    if (current?.enabled !== 1 || current.revision !== revision) return
    this.k.write(projectId, refs(['agent', agentId]), () => {
      this.k.prepare(`UPDATE agent_idle_compactions SET enabled = 0, authorization_json = NULL, state = 'failed',
        revision = revision + 1, last_error_code = ?, updated_at = ? WHERE agent_id = ? AND revision = ?`)
        .run(errorCode, now(), agentId, revision)
    })
  }

  failIdleCompactionBeforeDispatch(projectId: string, agentId: string, revision: number, errorCode: string): void {
    this.k.ownedAgent(agentId, projectId)
    const current = this.k.prepare('SELECT revision, enabled, state FROM agent_idle_compactions WHERE agent_id = ?').get(agentId) as Row | undefined
    if (current?.enabled !== 1 || current.revision !== revision || current.state === 'running') return
    this.k.write(projectId, refs(['agent', agentId]), () => {
      const timestamp = now()
      this.k.prepare(`UPDATE agent_idle_compactions SET state = 'failed', revision = revision + 1,
        last_context_revision = (SELECT context_revision FROM agents WHERE id = ?), last_started_at = NULL,
        last_finished_at = ?, last_error_code = ?, last_attempt_id = NULL, updated_at = ?
        WHERE agent_id = ? AND revision = ? AND enabled = 1 AND state != 'running'`)
        .run(agentId, timestamp, errorCode, timestamp, agentId, revision)
    })
  }

  createSession(projectId: string, taskId: string, title: string, ingress?: IngressCommand): Document {
    const replay = ingress === undefined ? null : this.k.ingressReplay(ingress)
    if (replay !== null) return replay
    const sessionId = id('session')
    const timestamp = now()
    return this.k.write(projectId, refs(['session', sessionId]), () => {
      const task = this.k.require('tasks', taskId)
      owned(task, 'project_id', projectId)
      if (task.archived_at !== null) fail('TASK_ARCHIVED', 409, 'The Task is archived.')
      this.k.prepare('INSERT INTO sessions(id, task_id, title, archived_at, revision, created_at, updated_at) VALUES (?, ?, ?, NULL, 0, ?, ?)')
        .run(sessionId, taskId, title, timestamp, timestamp)
      const session = this.k.getSession(projectId, sessionId)
      if (ingress !== undefined) this.k.recordIngress(projectId, ingress, session)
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
    const replay = this.k.ingressReplay(input.ingress)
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
    return this.k.write(projectId, refs(...changes), () => {
      const task = this.k.require('tasks', input.taskId)
      owned(task, 'project_id', projectId)
      if (task.archived_at !== null) fail('TASK_ARCHIVED', 409, 'The Task is archived.')
      const timestamp = now()
      this.k.prepare('INSERT INTO sessions(id, task_id, title, archived_at, revision, created_at, updated_at) VALUES (?, ?, ?, NULL, 0, ?, ?)')
        .run(sessionId, input.taskId, input.title, timestamp, timestamp)
      this.k.insertAgent(projectId, agentId, {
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
        this.k.insertContextMessage(agentId, 'system', input.initialPrompt, promptIds, timestamp, 'included', {
          purpose: 'initial_prompt', prompt_source: input.initialPromptSource ?? 'request', prompt_version: input.initialPromptVersion ?? null
        })
      }
      const queued = messageIds === null || input.initialMessage === undefined
        ? null
        : this.k.insertQueuedMessage(projectId, agentId, input.initialMessage, undefined, messageIds, timestamp, false, input.ingress.authorization)
      const response: Document = {
        session: this.k.getSession(projectId, sessionId),
        agent: this.k.getAgent(projectId, agentId),
        assignment: this.k.listCapabilities(projectId, agentId),
        run: queued?.run ?? null
      }
      this.k.recordIngress(projectId, input.ingress, response)
      return response
    })
  }

  createSideQuestion(projectId: string, sourceAgentId: string, question: string, ingress: IngressCommand): Document {
    const replay = this.k.ingressReplay(ingress)
    if (replay !== null) return replay
    const sessionId = id('session')
    const agentId = id('agent')
    const ids = messageIdsForWrite()
    return this.k.write(projectId, refs(['agent', sourceAgentId], ['session', sessionId], ['agent', agentId], ...messageRefs(ids)), () => {
      const source = this.k.getAgent(projectId, sourceAgentId)
      const taskId = stringField(source.task_id)
      const task = this.k.getTask(projectId, taskId)
      const sourceSession = this.k.getSession(projectId, stringField(source.session_id))
      if (task.archived_at !== null || sourceSession.archived_at !== null) fail('SESSION_ARCHIVED', 409, 'The source Session or Task is archived.')
      const authorization = this.k.inheritAgentAuthority(projectId, sourceAgentId, ingress.authorization)
      if (authorization === undefined || !authorityAllows(authorization, 'run.start', projectId)) fail('AUTHORITY_REQUIRED', 403, 'A side question requires Run authorization.')
      const items = activeContextItems(this.k.workingItems(sourceAgentId))
      const boundaries = assertContextBoundaries(boundaryMessages(items), { allowOpenTail: true, unsettledItemIds: this.k.unsettledContextItems(sourceAgentId) })
      const selected = items.slice(0, boundaries.legalCuts.at(-1) ?? 0)
      const boundary = selected.at(-1)
      const timestamp = now()
      this.k.prepare('INSERT INTO sessions(id, task_id, title, archived_at, revision, created_at, updated_at) VALUES (?, ?, ?, NULL, 0, ?, ?)')
        .run(sessionId, taskId, 'Side question', timestamp, timestamp)
      this.k.insertAgent(projectId, agentId, {
        taskId, sessionId, name: 'Side question', model: stringField(source.model),
        modelReasoningEffort: stringField(source.model_reasoning_effort), policyPreset: stringField(source.policy_preset),
        capabilities: {}, loadedCapabilities: []
      }, timestamp)
      if (boundary !== undefined) {
        const throughOrdinal = selected.reduce((maximum, item) => Math.max(maximum, Number(item.ordinal)), 0)
        this.k.copyContextRange(sourceAgentId, agentId, throughOrdinal, timestamp, selected.map(item => stringField(item.id)), true)
      }
      this.k.insertQueuedMessage(projectId, agentId, question, undefined, ids, timestamp, false, authorization)
      this.k.prepare(`INSERT INTO side_questions(agent_id, source_agent_id, source_context_revision, source_turn_group_id, run_id, question_message_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(agentId, sourceAgentId, Number(source.context_revision), boundary?.turn_group_id ?? null, ids.runId, ids.messageId, timestamp)
      const response = this.getSideQuestion(projectId, sourceAgentId, agentId)
      this.k.recordIngress(projectId, ingress, response)
      return response
    })
  }

  listSideQuestions(projectId: string, sourceAgentId: string): Document {
    this.k.ownedAgent(sourceAgentId, projectId)
    const rows = this.k.all(`SELECT sq.agent_id, a.session_id, sq.run_id, sq.source_context_revision,
      sq.source_turn_group_id, sq.created_at, q.content AS question_content,
      r.state, r.outcome, r.error_code,
      (SELECT m.content FROM context_items ci JOIN steps s ON s.turn_group_id = ci.turn_group_id
        JOIN messages m ON m.id = ci.source_id
        WHERE ci.agent_id = sq.agent_id AND s.run_id = sq.run_id AND ci.kind = 'message' AND ci.role = 'assistant'
        ORDER BY ci.ordinal DESC LIMIT 1) AS answer_content
      FROM side_questions sq
      JOIN agents a ON a.id = sq.agent_id
      JOIN runs r ON r.id = sq.run_id
      JOIN messages q ON q.id = sq.question_message_id
      WHERE sq.source_agent_id = ?
      ORDER BY sq.created_at DESC, sq.agent_id DESC LIMIT 51`, sourceAgentId)
    return {
      items: rows.slice(0, 50).map(row => this.#sideQuestionDoc(row)),
      truncated: rows.length > 50
    }
  }

  getSideQuestion(projectId: string, sourceAgentId: string, agentId: string): Document {
    this.k.ownedAgent(sourceAgentId, projectId)
    const row = this.k.prepare(`SELECT sq.agent_id, a.session_id, sq.run_id, sq.source_context_revision,
      sq.source_turn_group_id, sq.created_at, q.content AS question_content,
      r.state, r.outcome, r.error_code,
      (SELECT m.content FROM context_items ci JOIN steps s ON s.turn_group_id = ci.turn_group_id
        JOIN messages m ON m.id = ci.source_id
        WHERE ci.agent_id = sq.agent_id AND s.run_id = sq.run_id AND ci.kind = 'message' AND ci.role = 'assistant'
        ORDER BY ci.ordinal DESC LIMIT 1) AS answer_content
      FROM side_questions sq
      JOIN agents a ON a.id = sq.agent_id
      JOIN runs r ON r.id = sq.run_id
      JOIN messages q ON q.id = sq.question_message_id
      WHERE sq.source_agent_id = ? AND sq.agent_id = ?`).get(sourceAgentId, agentId) as Row | undefined
    if (row === undefined) fail('SIDE_QUESTION_NOT_FOUND', 404, 'The side question does not exist for this Agent.')
    return this.#sideQuestionDoc(row)
  }

  #sideQuestionDoc(row: Row): Document {
    const parsed = doc({
      content: row.question_content,
      ...(row.answer_content === null || row.answer_content === undefined ? {} : { answer: row.answer_content })
    })
    return {
      agent_id: String(row.agent_id),
      session_id: typeof row.session_id === 'string' ? row.session_id : null,
      run_id: String(row.run_id),
      source_context_revision: Number(row.source_context_revision),
      source_turn_group_id: typeof row.source_turn_group_id === 'string' ? row.source_turn_group_id : null,
      question: typeof parsed.content === 'string' ? parsed.content : '',
      answer: typeof parsed.answer === 'string' ? parsed.answer : null,
      state: typeof row.state === 'string' ? row.state : null,
      outcome: typeof row.outcome === 'string' ? row.outcome : null,
      error_code: typeof row.error_code === 'string' ? row.error_code : null,
      created_at: String(row.created_at)
    }
  }

  includeSideQuestion(projectId: string, sourceAgentId: string, agentId: string, ingress: IngressCommand): Document {
    const replay = this.k.ingressReplay(ingress)
    if (replay !== null) return replay
    const question = this.getSideQuestion(projectId, sourceAgentId, agentId)
    if (question.state !== 'TERMINAL' || question.outcome !== 'success' || typeof question.answer !== 'string' || question.answer.length === 0) {
      fail('SIDE_QUESTION_NOT_READY', 409, 'The side question has no completed answer to include.')
    }
    const content = `Side question:\n${stringField(question.question)}\n\nAnswer:\n${question.answer}`
    const ids = messageIdsForWrite(this.k.activeRunId(sourceAgentId))
    const timestamp = now()
    return this.k.write(projectId, refs(...messageRefs(ids)), () => {
      const response = this.k.insertQueuedMessage(projectId, sourceAgentId, content, undefined, ids, timestamp, false, ingress.authorization)
      this.k.recordIngress(projectId, ingress, response)
      return response
    })
  }

  updateSession(projectId: string, sessionId: string, expectedRevision: number, title: string): Document {
    return this.k.write(projectId, refs(['session', sessionId]), () => {
      const current = this.k.require('sessions', sessionId)
      this.k.ownedTask(String(current.task_id), projectId)
      this.k.expect(current, expectedRevision)
      this.k.prepare('UPDATE sessions SET title = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(title, now(), sessionId)
      return this.k.getSession(projectId, sessionId)
    })
  }

  archiveSession(projectId: string, sessionId: string, expectedRevision: number, archived: boolean): Document {
    return this.k.write(projectId, refs(['session', sessionId]), () => {
      const current = this.k.require('sessions', sessionId)
      this.k.ownedTask(String(current.task_id), projectId)
      this.k.expect(current, expectedRevision)
      if (archived && this.k.count(`SELECT COUNT(*) AS count FROM runs r JOIN agents a ON a.id = r.agent_id WHERE a.session_id = ? AND r.state != 'TERMINAL'`, sessionId) > 0) {
        fail('SESSION_BUSY', 409, 'The Session has active Runs.')
      }
      this.k.prepare('UPDATE sessions SET archived_at = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(archived ? now() : null, now(), sessionId)
      return this.k.getSession(projectId, sessionId)
    })
  }

  sessionSnapshot(projectId: string, sessionId: string): Document {
    const session = this.k.getSession(projectId, sessionId)
    const agents = this.listAgents(projectId, 'session_id', sessionId)
    const agentIds = agents.map((entry) => stringField(entry.id))
    const runs = this.#recentRuns(agentIds).map((run) => this.k.runSummary(run))
    const runIds = runs.map((run) => stringField(run.id))
    const steps = this.#in('steps', 'run_id', runIds, 'ordinal').map((step) => this.k.stepRuntime(step))
    const stepIds = steps.map((step) => stringField(step.step_id))
    const activeCalls = agentIds.length === 0 ? [] : this.k.all(
      "SELECT * FROM calls WHERE agent_id IN (SELECT value FROM json_each(?)) AND state != 'TERMINAL' ORDER BY updated_at DESC",
      JSON.stringify(agentIds)
    ).map(doc)
    const calls = this.k.callSummaries(dedupeById([
      ...this.#in('calls', 'step_id', stepIds, 'call_ordinal'),
      ...activeCalls
    ]))
    return {
      state_revision: String(this.k.stateRevision()),
      session,
      agents,
      agent_sessions: agents.map((agent) => this.k.agentRuntime(agent)),
      pending_messages: this.#in('pending_messages', 'agent_id', agentIds, 'ordinal'),
      runs,
      steps,
      model_attempts: this.#in('model_attempts', 'step_id', stepIds, 'sequence'),
      partitions: this.#in('call_partitions', 'step_id', stepIds, 'ordinal'),
      calls,
      attention: attentionItems(calls)
    }
  }

  #recentRuns(agentIds: readonly string[]): readonly Document[] {
    if (agentIds.length === 0) return []
    return this.k.all(
      `SELECT r.*, CASE WHEN m.id IS NOT NULL THEN substr(zstd_decode_text(m.content), 1, 96) END AS goal_preview
       FROM runs r LEFT JOIN messages m ON m.agent_id = r.agent_id
         AND m.id = json_extract(zstd_decode_text(r.goal_message_ids_json), '$[0]')
       WHERE r.agent_id IN (SELECT value FROM json_each(?)) ORDER BY r.created_at DESC, r.id DESC LIMIT ?`,
      JSON.stringify(agentIds),
      SNAPSHOT_RUN_LIMIT
    ).map(doc).reverse()
  }

  #in(table: string, column: string, keys: readonly string[], order: string): readonly Document[] {
    if (keys.length === 0) return []
    return this.k.all(
      `SELECT * FROM ${table} WHERE ${column} IN (SELECT value FROM json_each(?)) ORDER BY ${order}, id`,
      JSON.stringify(keys)
    ).map(doc)
  }

  sessionTimeline(projectId: string, sessionId: string, options: PageOptions): Page<Document> {
    this.k.getSession(projectId, sessionId)
    return this.k.page(`
      WITH decoded_messages AS (
        SELECT m.id, m.created_at, m.role, m.content, zstd_decode_text(m.content) AS body,
          zstd_decode_text(m.metadata_json) AS meta,
          a.id AS agent_id, a.name AS agent_name, a.parent_agent_id
        FROM messages m JOIN agents a ON a.id = m.agent_id WHERE a.session_id = ?
      )
      SELECT 'message' AS entity_type, d.id AS id, d.created_at AS created_at, d.role AS state, d.content,
        d.agent_id, d.agent_name, d.parent_agent_id,
        CASE WHEN d.role = 'user' THEN CASE
          WHEN json_extract(COALESCE(d.meta, '{}'), '$.pending_cancelled_at') IS NOT NULL THEN 'cancelled'
          WHEN EXISTS (SELECT 1 FROM pending_messages p WHERE p.agent_id = d.agent_id AND p.message_id = d.id) THEN 'queued'
        END END AS pending_status,
        CASE WHEN d.role = 'user' AND json_extract(d.meta, '$.purpose') = 'runtime_context'
          THEN 'runtime_context' END AS purpose,
        CASE WHEN d.role = 'assistant' AND d.body = '' THEN (
          SELECT json_group_array(json_extract(part.value, '$.toolName'))
          FROM json_each(d.meta, '$.model_response.content') part
          WHERE json_extract(part.value, '$.type') = 'tool-call'
        ) END AS tool_names_json
      FROM decoded_messages d
      UNION ALL
      SELECT 'run' AS entity_type, r.id, r.created_at, r.state, NULL AS content, a.id, a.name, a.parent_agent_id, NULL, NULL, NULL
      FROM runs r JOIN agents a ON a.id = r.agent_id WHERE a.session_id = ?
    `, [sessionId, sessionId], options, 'created_at DESC, id DESC')
  }

  listAgents(projectId: string, field: 'task_id' | 'session_id', ownerId: string): readonly Document[] {
    if (field === 'task_id') this.k.ownedTask(ownerId, projectId)
    else this.k.getSession(projectId, ownerId)
    return this.k.all(`SELECT * FROM agents WHERE ${field} = ? ORDER BY created_at, id`, ownerId).map((row) => this.k.agent(row))
  }

  createAgent(projectId: string, input: AgentCreate): Document {
    const agentId = id('agent')
    const timestamp = now()
    return this.k.write(projectId, refs(['agent', agentId]), () => this.k.insertAgent(projectId, agentId, input, timestamp))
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
    const replay = input.ingress === undefined ? null : this.k.ingressReplay(input.ingress)
    if (replay !== null) return replay
    if (input.forkContext === 'none' && input.initialPrompt === undefined && input.initialMessage === undefined) {
      fail('SUBAGENT_INPUT_REQUIRED', 422, 'A Subagent without forked Context requires initial input.')
    }
    if (input.forkContext === 'compact' && input.compactSummary === undefined) fail('COMPACTION_FAILED', 502, 'Compact Subagent creation requires a summary.')
    const parent = this.k.getAgent(projectId, parentAgentId)
    const authorization = this.k.inheritAgentAuthority(projectId, parentAgentId, input.authorization ?? input.ingress?.authorization)
    const agentId = id('agent')
    const queuedIds = input.initialMessage === undefined ? null : messageIdsForWrite()
    const initialRunId = queuedIds === null ? id('run') : null
    const changes: (readonly [string, string])[] = [
      ['agent', agentId],
      ...(initialRunId === null ? [] : [['run', initialRunId] as const]),
      ...(queuedIds === null ? [] : messageRefs(queuedIds))
    ]
    return this.k.write(projectId, refs(...changes), () => {
      if (input.expectedParentContextRevision !== undefined && this.k.getAgent(projectId, parentAgentId).context_revision !== input.expectedParentContextRevision) {
        fail('REVISION_CONFLICT', 409, 'Parent Context changed while preparing the Subagent.')
      }
      const timestamp = now()
      this.k.insertAgent(projectId, agentId, {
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
        const working = this.k.workingItems(parentAgentId)
        if (working.length > 0) this.k.copyContextRange(parentAgentId, agentId, Math.max(...working.map((item) => Number(item.ordinal))), timestamp, undefined, true)
      } else if (input.forkContext === 'compact' && input.compactSummary !== undefined) {
        this.k.insertStandaloneContextMessage(agentId, 'assistant', input.compactSummary, 'compaction', timestamp)
        const checkpoint = this.k.one("SELECT id FROM context_items WHERE agent_id = ? AND kind = 'compaction'", agentId)
        this.k.prepare('INSERT INTO context_compactions(context_item_id, source_revision, covered_item_ids_json, focus) VALUES (?, ?, ?, ?)')
          .run(checkpoint.id, Number(parent.context_revision), encodeJson(input.compactCoveredItemIds ?? []), input.compactFocus === undefined ? null : encodeText(input.compactFocus))
        const retained = input.compactRetainedItemIds ?? []
        if (retained.length > 0) {
          let through = 0
          for (const itemId of retained) {
            const item = this.k.require('context_items', itemId)
            if (String(item.agent_id) !== parentAgentId) fail('CONTEXT_ITEM_CONFLICT', 409, 'Retained Context item does not belong to the parent Agent.')
            through = Math.max(through, Number(item.ordinal))
          }
          this.k.copyContextRange(parentAgentId, agentId, through, timestamp, retained)
        }
      }
      if (input.initialPrompt !== undefined) this.k.insertStandaloneContextMessage(agentId, 'system', input.initialPrompt, 'message', timestamp, { purpose: 'initial_prompt' })
      const queued = queuedIds === null || input.initialMessage === undefined
        ? null
        : this.k.insertQueuedMessage(projectId, agentId, input.initialMessage, parentAgentId, queuedIds, timestamp, false, authorization)
      let run = queued?.run
      if (run === undefined) {
        this.k.prepare(`INSERT INTO runs(id, agent_id, authorization_json, goal_message_ids_json, initial_step_pending, state, outcome, error_code, revision, created_at, updated_at) VALUES (?, ?, ?, zstd_encode_text('[]'), 1, 'READY', NULL, NULL, 0, ?, ?)`)
          .run(initialRunId, agentId, encodeJson(authorityJson(authorization)), timestamp, timestamp)
        run = doc(this.k.require('runs', String(initialRunId)))
      } else {
        this.k.prepare('UPDATE runs SET initial_step_pending = 1, revision = revision + 1, updated_at = ? WHERE id = ?')
          .run(timestamp, run.id)
        run = doc(this.k.require('runs', stringField(run.id)))
      }
      const response: Document = { agent: this.k.getAgent(projectId, agentId), message: queued?.message ?? null, pending: queued?.pending ?? null, run }
      if (input.ingress !== undefined) this.k.recordIngress(projectId, input.ingress, response)
      return response
    })
  }

  updateAgent(projectId: string, agentId: string, expectedRevision: number, input: { readonly name: string; readonly model: string; readonly modelReasoningEffort: string; readonly policyPreset: string }): Document {
    return this.k.write(projectId, refs(['agent', agentId]), () => {
      const current = this.k.require('agents', agentId)
      this.k.ownedTask(String(current.task_id), projectId)
      this.k.expect(current, expectedRevision)
      if (String(current.state) !== 'IDLE') fail('AGENT_BUSY', 409, 'The Agent must be idle before its configuration changes.')
      this.k.prepare('UPDATE agents SET name = ?, model = ?, model_reasoning_effort = ?, policy_preset = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(input.name, input.model, input.modelReasoningEffort, input.policyPreset, now(), agentId)
      return this.k.getAgent(projectId, agentId)
    })
  }

  setAgentState(projectId: string, agentId: string, state: string): Document {
    return this.k.write(projectId, refs(['agent', agentId]), () => {
      this.k.ownedAgent(agentId, projectId)
      this.k.prepare('UPDATE agents SET state = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(state, now(), agentId)
      return this.k.getAgent(projectId, agentId)
    })
  }

  activeAttemptCapabilities(projectId: string, agentId: string): { readonly attemptId: string; readonly capabilityIds: readonly string[] } | null {
    this.k.ownedAgent(agentId, projectId)
    const attempt = this.k.prepare("SELECT id FROM model_attempts WHERE agent_id = ? AND kind = 'agent' AND state IN ('PREPARED', 'RUNNING') ORDER BY rowid DESC LIMIT 1").get(agentId) as Row | undefined
    if (attempt === undefined) return null
    const attemptId = String(attempt.id)
    return { attemptId, capabilityIds: this.k.all('SELECT capability_id FROM attempt_capabilities WHERE attempt_id = ? ORDER BY ordinal', attemptId).map(row => String(row.capability_id)) }
  }

  skillSnapshotDigests(projectId: string): readonly Document[] {
    this.k.requireProject(projectId)
    return this.k.all(`WITH snapshots AS MATERIALIZED (
      SELECT c.agent_id, zstd_decode_text(c.metadata_json) AS metadata
      FROM context_items c JOIN agents a ON a.id = c.agent_id JOIN tasks t ON t.id = a.task_id
      WHERE t.project_id = ? AND c.kind = 'message' AND c.role = 'system')
      SELECT DISTINCT s.agent_id, l.capability_id, json_extract(s.metadata, '$.content_digest') AS content_digest
      FROM snapshots s JOIN capability_loads l ON l.agent_id = s.agent_id AND l.capability_id = json_extract(s.metadata, '$.capability_id')
      WHERE json_extract(s.metadata, '$.purpose') = 'skill' AND json_extract(s.metadata, '$.active') IS NOT 0`, projectId).map(doc)
  }

  getCapabilityAssignment(projectId: string, agentId: string, capabilityId: string): Document {
    this.k.ownedAgent(agentId, projectId)
    const row = this.k.prepare(`
      SELECT a.capability_id, a.policy, CASE WHEN l.capability_id IS NULL THEN 0 ELSE 1 END AS loaded
      FROM capability_assignments a
      LEFT JOIN capability_loads l ON l.agent_id = a.agent_id AND l.capability_id = a.capability_id
      WHERE a.agent_id = ? AND a.capability_id = ?
    `).get(agentId, capabilityId) as Row | undefined
    if (row === undefined) fail('CAPABILITY_NOT_ASSIGNED', 403, 'The Capability is not assigned to the Agent.')
    return doc(row)
  }

  replaceCapabilities(projectId: string, agentId: string, capabilities: Readonly<Record<string, string>>, loadedCapabilities: readonly string[]): readonly Document[] {
    return this.k.write(projectId, refs(['agent', agentId]), () => {
      const agent = this.k.require('agents', agentId)
      this.k.ownedTask(String(agent.task_id), projectId)
      for (const capabilityId of Object.keys(capabilities)) this.k.assertSkillEnabled(projectId, capabilityId)
      if (String(agent.state) !== 'IDLE') fail('AGENT_BUSY', 409, 'Capability assignment can only change while the Agent is idle.')
      const parentCapabilities = agent.parent_agent_id === null
        ? null
        : new Set(this.k.all('SELECT capability_id FROM capability_assignments WHERE agent_id = ?', agent.parent_agent_id).map((row) => String(row.capability_id)))
      const previousLoads = this.k.all('SELECT capability_id, loaded_at FROM capability_loads WHERE agent_id = ? ORDER BY rowid', agentId)
      const assigned = new Set(Object.keys(capabilities).filter((capabilityId) => parentCapabilities === null || parentCapabilities.has(capabilityId)))
      const loaded = new Set(loadedCapabilities.filter((capabilityId) => assigned.has(capabilityId)))
      this.k.deactivateSkillInstructions(agentId, previousLoads.map((entry) => String(entry.capability_id)).filter((capabilityId) => !loaded.has(capabilityId)))
      this.k.prepare('DELETE FROM capability_assignments WHERE agent_id = ?').run(agentId)
      const assign = this.k.prepare('INSERT INTO capability_assignments(agent_id, capability_id, policy, assigned_at) VALUES (?, ?, ?, ?)')
      const load = this.k.prepare('INSERT INTO capability_loads(agent_id, capability_id, loaded_at) VALUES (?, ?, ?)')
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
      return this.k.listCapabilities(projectId, agentId)
    })
  }

  setCapabilityLoaded(projectId: string, agentId: string, capabilityId: string, loaded: boolean): readonly Document[] {
    return this.k.write(projectId, refs(['agent', agentId]), () => {
      const agent = this.k.require('agents', agentId)
      this.k.ownedTask(String(agent.task_id), projectId)
      if (loaded) this.k.assertSkillEnabled(projectId, capabilityId)
      if (String(agent.state) !== 'IDLE') fail('AGENT_BUSY', 409, 'Capabilities can only load while the Agent is idle.')
      const assignment = this.k.prepare('SELECT 1 FROM capability_assignments WHERE agent_id = ? AND capability_id = ?').get(agentId, capabilityId)
      if (assignment === undefined) fail('CAPABILITY_NOT_ASSIGNED', 409, 'The Capability is not assigned to the Agent.')
      if (loaded) this.k.prepare('INSERT OR IGNORE INTO capability_loads(agent_id, capability_id, loaded_at) VALUES (?, ?, ?)').run(agentId, capabilityId, now())
      else {
        this.k.prepare('DELETE FROM capability_loads WHERE agent_id = ? AND capability_id = ?').run(agentId, capabilityId)
        this.k.deactivateSkillInstructions(agentId, [capabilityId])
      }
      return this.k.listCapabilities(projectId, agentId)
    })
  }

  loadCapabilities(projectId: string, agentId: string, capabilities: Readonly<Record<string, string>>): readonly Document[] {
    return this.k.write(projectId, Object.keys(capabilities).map((capabilityId) => ({ type: 'capability_assignment', id: `${agentId}:${capabilityId}` })), () => {
      this.k.ownedAgent(agentId, projectId)
      const timestamp = now()
      const load = this.k.prepare('INSERT OR IGNORE INTO capability_loads(agent_id, capability_id, loaded_at) VALUES (?, ?, ?)')
      const check = this.k.prepare('SELECT 1 FROM capability_assignments WHERE agent_id = ? AND capability_id = ?')
      for (const capabilityId of Object.keys(capabilities)) {
        this.k.assertSkillEnabled(projectId, capabilityId)
        if (check.get(agentId, capabilityId) === undefined) fail('CAPABILITY_NOT_ASSIGNED', 403, 'The Capability is not assigned to the Agent.')
        load.run(agentId, capabilityId, timestamp)
      }
      return this.k.listCapabilities(projectId, agentId)
    })
  }
}
