import { isAbsolute, resolve } from 'node:path'
import {
  isModelReference,
  lensError,
  type CapabilityCatalogEntry,
  type CapabilityDefinition,
  type CallState,
  type CallWaitReason,
  type ChangedEntityRef,
  type ConcurrencyAnalysis,
  type Page,
  type RunOutcome,
  type RunState
} from '../../../../../packages/contracts/src/index.js'
import {
  canonicalJson,
  containsAsciiControl,
  createId,
  digestBytes,
  digestJson,
  now,
  parseStringArray
} from '../../shared/codec.js'
import { compileJsonSchema } from '../../shared/json-schema.js'
import { Mutex } from '../../shared/mutex.js'
import type { EventPublisher } from '../events/event-bus.js'
import { ArtifactCoordinator } from '../execution/artifact-coordinator.js'
import type { MetricsRegistry } from '../observability/metrics.js'
import { tryWriteLog, type StructuredLogRecorder } from '../observability/structured-log.js'
import {
  buildContextSource,
  buildProviderNeutralUnits,
  compactionProjectionDigest,
  deriveWorkContextSourceDigest,
  defaultContextBuildSettings,
  prepareWorkContext,
  projectedSegments,
  toTokenEstimateDocument,
  type ContextBuildSettings,
  type ContextItemSource,
  type MessagePartSource,
  type ProjectedProviderNeutralSegment,
  type OverrideInput,
  type ProviderNeutralSegment
} from '../context/builder.js'
import type { ProjectionDecision } from '../context/projection.js'
import { takeCapturedMutations, type SqliteDatabase } from './database.js'
import type { CapturedSqlStatement, SqliteEventLog } from './event-log.js'

type Row = Readonly<Record<string, unknown>>

interface WriteResult<T> {
  readonly value: T
  readonly changes: readonly ChangedEntityRef[]
  readonly collectionKeys?: readonly string[]
}

interface AttemptLedgerRefs {
  readonly messageId: string
  readonly turnGroupId: string
  readonly contextItemId: string
  readonly created: boolean
}

interface PartialAttemptMessageRefs {
  readonly messageId: string
  readonly contextItemId: string | null
  readonly created: boolean
}

interface WorkContextProjectionCacheEntry {
  readonly key: string
  readonly sourceSegments: readonly ProviderNeutralSegment[]
  readonly workSegments: readonly ProviderNeutralSegment[]
}

export interface AgentDefaults {
  readonly model: string
  readonly modelReasoningEffort: string
  readonly policyPreset: string
}

interface CreateAgentInput {
  readonly taskId: string
  readonly parentAgentId?: string | null
  readonly workspaceId?: string | null
  readonly name: string
  readonly initialPrompt?: string
  readonly initialMessage?: string
  readonly createReadyRun?: boolean
  readonly defaults: AgentDefaults
  readonly definitions: readonly DefinitionSnapshot[]
}

interface CreateSessionInput {
  readonly taskId: string
  readonly name: string
  readonly workspaceId?: string | null
  readonly initialPrompt?: string
  readonly initialMessage?: string
  readonly defaults: AgentDefaults
  readonly definitions: readonly DefinitionSnapshot[]
}

export interface FrontendSessionCreation {
  readonly response: Readonly<Record<string, unknown>>
  readonly replayed: boolean
}

export interface WorkspaceCreateInput {
  readonly projectId: string
  readonly name: string
  readonly paths: readonly string[]
  readonly isDefault?: boolean
}

export interface WorkspaceUpdateInput {
  readonly projectId: string
  readonly workspaceId: string
  readonly expectedRevision: number
  readonly name: string
  readonly paths: readonly string[]
}

export interface ProjectBootstrapInput {
  readonly projectId: string
  readonly name: string
  readonly initialWorkspacePaths: readonly string[]
  readonly archivedAt: string | null
  readonly createdAt: string
  readonly updatedAt: string
}

export type WorkspacePageWindow = StorePageWindow

export interface DefinitionSnapshot {
  readonly definition: CapabilityDefinition
  readonly definitionJson: string
  readonly definitionDigest: string
  readonly catalogEntry: CapabilityCatalogEntry
}

export interface AttemptPreparation {
  readonly sourceDigest: string
  readonly profileId: string
  readonly profileVersion: number
  readonly profileDigest: string
  readonly providerRequestDigest: string
  readonly preparationDigest: string
  readonly metadata: Readonly<Record<string, unknown>>
  readonly toolOrderDigest?: string
}

export interface ContextBuildSourceOptions {
  readonly configDigest: string
  readonly registryDigest: string
  readonly settings: ContextBuildSettings
}

export interface ExecutiveSourceSnapshot {
  readonly supplementalEvidence: readonly {
    readonly id: string
    readonly kind: 'ModelAttempt' | 'ProjectReceipt'
    readonly source: {
      readonly id: string
      readonly ids: readonly string[]
      readonly version: string
      readonly digest: string
    }
    readonly outcomeUnknown: boolean
    readonly digest: string
  }[]
  readonly subagents: readonly {
    readonly agentId: string
    readonly activeRunIds: readonly string[]
    readonly source: {
      readonly id: string
      readonly ids: readonly string[]
      readonly version: string
      readonly digest: string
    }
    readonly digest: string
  }[]
  readonly previousProgress: {
    readonly evidenceSetDigest: string
    readonly zeroGainStreak: number
  } | null
}

export type StoreCursorKey = readonly (string | number | null)[]

export interface StorePageWindow {
  readonly limit: number
  readonly after?: StoreCursorKey
  readonly expectedCollectionRevision?: string
}

export type TerminalOutcome = Exclude<RunOutcome, null>
export type CallWaitReasonValue = Exclude<CallWaitReason, null>

export interface RunPageFilter {
  readonly state?: RunState
  readonly outcome?: TerminalOutcome
}

export interface CallPageFilter {
  readonly projectId?: string
  readonly source?: 'user' | 'llm'
  readonly state?: CallState
  readonly waitReason?: CallWaitReasonValue
  readonly outcome?: TerminalOutcome
  readonly yielded?: boolean
}

export interface SessionTimelineFilter {
  readonly agentId?: string
  readonly role?: 'system' | 'user' | 'assistant' | 'tool'
  readonly query?: string
}

export interface ArtifactPageFilter {
  readonly projectId?: string
  readonly taskId?: string
  readonly sessionId?: string
  readonly agentId?: string
  readonly producerCallId?: string
  readonly mediaType?: string
  readonly ownership?: 'owned' | 'direct' | 'all'
}

export interface StoreWindowedPage<T> extends Page<T> {
  readonly has_more: boolean
}

export interface CancelRunResult {
  readonly run: Readonly<Record<string, unknown>>
  readonly activeAttemptIds: readonly string[]
  readonly executingCallIds: readonly string[]
  readonly autoReviewCallIds: readonly string[]
}

export interface FailModelStreamResult {
  readonly executingCallIds: readonly string[]
  readonly autoReviewCallIds: readonly string[]
}

export interface FrontendIngress {
  readonly clientId: string
  readonly route: string
  readonly requestId: string
  readonly requestDigest: string
}

export interface RunTimelineWindow {
  readonly steps: StorePageWindow
  readonly calls?: StorePageWindow
  readonly includeCalls: boolean
}

export class LensStore {
  readonly #writeMutex = new Mutex()
  readonly #contextLocks = new Map<string, Mutex>()
  readonly #frontendIngressLocks = new Map<string, Mutex>()
  readonly #workContextProjectionCache = new Map<string, WorkContextProjectionCacheEntry[]>()
  readonly #artifacts: ArtifactCoordinator
  readonly #logs: StructuredLogRecorder | undefined
  readonly #eventLog: SqliteEventLog | undefined
  readonly #metrics: MetricsRegistry | undefined

  constructor(
    readonly database: SqliteDatabase,
    readonly events: EventPublisher,
    artifacts?: ArtifactCoordinator,
    logs?: StructuredLogRecorder,
    eventLog?: SqliteEventLog,
    metrics?: MetricsRegistry
  ) {
    this.#artifacts = artifacts ?? new ArtifactCoordinator()
    this.#logs = logs
    this.#eventLog = eventLog
    this.#metrics = metrics
    const revision = this.database.prepare(
      'SELECT state_revision FROM instance_state WHERE singleton_id = 1'
    ).pluck().get() as number
    this.events.updateCommittedRevision(BigInt(revision))
  }

  close(): void {
    this.#workContextProjectionCache.clear()
    this.database.close()
  }

  get stateRevision(): string {
    return String(this.#stateRevision())
  }

  async bootstrapProject(input: ProjectBootstrapInput): Promise<void> {
    assertWorkspacePaths(input.initialWorkspacePaths)
    const current = this.database.prepare(
      'SELECT * FROM projects ORDER BY created_at, project_id LIMIT 1'
    ).get() as Row | undefined
    if (current === undefined) throw lensError('PROJECT_NOT_FOUND', 'The Project database is not initialized.', 503)
    const currentId = stringField(current, 'project_id')
    const currentDefault = this.database.prepare(`
      SELECT * FROM workspaces WHERE project_id = ? AND is_default = 1
    `).get(currentId) as Row | undefined
    if (currentDefault === undefined) {
      throw lensError('STORE_CONSTRAINT_FAILED', 'The Project has no default Workspace.', 503)
    }
    const currentDefaultId = stringField(currentDefault, 'workspace_id')
    const currentPaths = this.database.prepare(`
      SELECT path FROM workspace_paths WHERE workspace_id = ? ORDER BY path_ordinal
    `).pluck().all(currentDefaultId) as string[]
    const needsIdBinding = currentId !== input.projectId
    const needsInitialPaths = currentPaths.length === 0 || (currentPaths.length === 1 && currentPaths[0] === '.')
    const hasUnboundAgent = this.database.prepare(
      'SELECT 1 FROM agents WHERE workspace_id IS NULL LIMIT 1'
    ).get() !== undefined
    if (!needsIdBinding && !needsInitialPaths && !hasUnboundAgent) return

    await this.#write(() => {
      let project = this.#requireProject(currentId)
      if (currentId !== input.projectId) {
        const existing = this.database.prepare('SELECT 1 FROM projects WHERE project_id = ?').get(input.projectId)
        if (existing !== undefined) {
          throw lensError('STORE_CONSTRAINT_FAILED', 'The Project database is bound to another Project.', 503)
        }
        this.database.prepare(`
          INSERT INTO projects(project_id, name, root, archived_at, created_at, updated_at, revision)
          SELECT ?, ?, root, ?, ?, ?, revision
          FROM projects WHERE project_id = ?
        `).run(
          input.projectId,
          input.name,
          input.archivedAt,
          input.createdAt,
          input.updatedAt,
          currentId
        )
        this.database.prepare('UPDATE tasks SET project_id = ? WHERE project_id = ?').run(input.projectId, currentId)
        this.database.prepare('UPDATE sessions SET project_id = ? WHERE project_id = ?').run(input.projectId, currentId)
        this.database.prepare('UPDATE workspaces SET project_id = ? WHERE project_id = ?').run(input.projectId, currentId)
        this.database.prepare('DELETE FROM projects WHERE project_id = ?').run(currentId)
        project = this.#requireProject(input.projectId)
      }
      const defaultWorkspace = this.database.prepare(`
        SELECT * FROM workspaces WHERE project_id = ? AND is_default = 1
      `).get(input.projectId) as Row | undefined
      if (defaultWorkspace === undefined) {
        throw lensError('STORE_CONSTRAINT_FAILED', 'The Project has no default Workspace.', 503)
      }
      const defaultWorkspaceId = stringField(defaultWorkspace, 'workspace_id')
      const paths = this.database.prepare(`
        SELECT path FROM workspace_paths WHERE workspace_id = ? ORDER BY path_ordinal
      `).pluck().all(defaultWorkspaceId) as string[]
      if (paths.length === 0 || (paths.length === 1 && paths[0] === '.')) {
        this.#replaceWorkspacePaths(defaultWorkspaceId, input.initialWorkspacePaths, now())
      }
      this.database.prepare(`
        UPDATE agents SET workspace_id = ? WHERE workspace_id IS NULL
      `).run(defaultWorkspaceId)
      project = this.#requireProject(input.projectId)
      return {
        value: undefined,
        changes: [entity('project', input.projectId, null, `/api/v1/projects/${input.projectId}`, numberField(project, 'revision'), 'updated')]
      }
    })
  }

  /**
   * Ensure a Project row and its default Workspace exist in the shared Store.
   * Existing legacy default data is normalized by bootstrapProject(); new
   * Projects must never get a separate database or Store actor.
   */
  async ensureProject(input: ProjectBootstrapInput): Promise<{ readonly created: boolean }> {
    assertWorkspacePaths(input.initialWorkspacePaths)
    return this.#write<{ readonly created: boolean }>(() => {
      const existing = this.database.prepare(
        'SELECT project_id FROM projects WHERE project_id = ?'
      ).get(input.projectId)
      if (existing !== undefined) return { value: { created: false }, changes: [] }
      const workspaceId = `workspace:${input.projectId}`
      this.database.prepare(`
        INSERT INTO projects(project_id, name, root, archived_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        input.projectId,
        input.name,
        input.initialWorkspacePaths[0] ?? '.',
        input.archivedAt,
        input.createdAt,
        input.updatedAt
      )
      this.database.prepare(`
        INSERT INTO workspaces(workspace_id, project_id, name, is_default, created_at, updated_at)
        VALUES (?, ?, ?, 1, ?, ?)
      `).run(workspaceId, input.projectId, input.name, input.createdAt, input.updatedAt)
      const insertPath = this.database.prepare(`
        INSERT INTO workspace_paths(workspace_path_id, workspace_id, path, path_ordinal, created_at)
        VALUES (?, ?, ?, ?, ?)
      `)
      input.initialWorkspacePaths.forEach((path, ordinal) => {
        insertPath.run(createId('workspace-path'), workspaceId, path, ordinal, input.createdAt)
      })
      return {
        value: { created: true },
        changes: [
          entity('project', input.projectId, null, `/api/v1/projects/${input.projectId}`, 0, 'created'),
          entity('workspace', workspaceId, input.projectId,
            `/api/v1/projects/${input.projectId}/workspaces/${workspaceId}`, 0, 'created')
        ],
        collectionKeys: ['projects', `project:${input.projectId}:workspaces`]
      }
    })
  }

  async removeProjectIfEmpty(projectId: string): Promise<boolean> {
    return this.#write(() => {
      if (projectId === 'project:default') return { value: false, changes: [] }
      const project = this.database.prepare(
        'SELECT * FROM projects WHERE project_id = ?'
      ).get(projectId) as Row | undefined
      if (project === undefined) return { value: false, changes: [] }
      const hasOwnedData = this.database.prepare(`
        SELECT 1 FROM tasks WHERE project_id = ?
        UNION ALL
        SELECT 1 FROM sessions WHERE project_id = ?
        UNION ALL
        SELECT 1 FROM calls c
        JOIN workspaces w ON w.workspace_id = c.workspace_id
        WHERE w.project_id = ?
        LIMIT 1
      `).get(projectId, projectId, projectId)
      if (hasOwnedData !== undefined) return { value: false, changes: [] }
      const workspaces = this.database.prepare(
        'SELECT workspace_id FROM workspaces WHERE project_id = ? ORDER BY workspace_id'
      ).pluck().all(projectId) as string[]
      this.database.prepare('DELETE FROM projects WHERE project_id = ?').run(projectId)
      return {
        value: true,
        changes: [
          ...workspaces.map((workspaceId) => entity(
            'workspace', workspaceId, projectId,
            `/api/v1/projects/${projectId}/workspaces/${workspaceId}`, null, 'deleted',
            { project_id: projectId }
          )),
          entity('project', projectId, null, `/api/v1/projects/${projectId}`, numberField(project, 'revision') + 1, 'deleted',
            { project_id: projectId })
        ],
        collectionKeys: ['projects', `project:${projectId}:workspaces`]
      }
    })
  }

  workspacePage(
    projectId: string,
    window?: WorkspacePageWindow
  ): StoreWindowedPage<Row> {
    const transaction = this.database.transaction(() => {
      this.#requireProject(projectId)
      const after = pairCursor(window?.after, 'string', 'string')
      const keyset = after === null ? '' : 'AND (created_at > ? OR (created_at = ? AND workspace_id > ?))'
      const parameters: Array<string | number> = [projectId]
      if (after !== null) parameters.push(after[0], after[0], after[1])
      const revision = this.#collectionRevision(`project:${projectId}:workspaces`)
      assertPageRevision(revision, window)
      const rows = this.database.prepare(`
        SELECT * FROM workspaces WHERE project_id = ? ${keyset}
        ORDER BY created_at, workspace_id LIMIT ?
      `).all(...parameters, sqlPageLimit(window)) as Row[]
      return finishWindowedPage(rows, revision, window, (row) => this.#workspaceDocument(row))
    })
    return transaction()
  }

  workspaceDetail(projectId: string, workspaceId: string): Row {
    return this.#workspaceDocument(this.#requireWorkspaceInProject(projectId, workspaceId))
  }

  async createWorkspace(input: WorkspaceCreateInput): Promise<Row> {
    assertWorkspaceName(input.name)
    assertWorkspacePaths(input.paths)
    return this.#write(() => {
      const project = this.#requireProject(input.projectId)
      this.#ensureProjectActive(project)
      const workspaceId = createId('workspace')
      const timestamp = now()
      const isDefault = input.isDefault === true
      const previousDefault = isDefault ? this.#defaultWorkspace(input.projectId) : null
      if (previousDefault !== null) this.#ensureWorkspaceIdle(stringField(previousDefault, 'workspace_id'))
      if (isDefault) {
        this.database.prepare('UPDATE workspaces SET is_default = 0 WHERE project_id = ?').run(input.projectId)
      }
      this.database.prepare(`
        INSERT INTO workspaces(workspace_id, project_id, name, is_default, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(workspaceId, input.projectId, input.name, isDefault ? 1 : 0, timestamp, timestamp)
      this.#replaceWorkspacePaths(workspaceId, input.paths, timestamp)
      return {
        value: this.#workspaceDocument(this.#requireWorkspace(workspaceId)),
        changes: [entity('workspace', workspaceId, input.projectId, `/api/v1/projects/${input.projectId}/workspaces/${workspaceId}`, 0, 'created')],
        collectionKeys: [`project:${input.projectId}:workspaces`]
      }
    })
  }

  async updateWorkspace(input: WorkspaceUpdateInput): Promise<Row> {
    assertWorkspaceName(input.name)
    assertWorkspacePaths(input.paths)
    return this.#write(() => {
      const workspace = this.#requireWorkspaceInProject(input.projectId, input.workspaceId)
      this.#expectRevision(workspace, input.expectedRevision)
      const project = this.#requireProject(input.projectId)
      this.#ensureProjectActive(project)
      this.#ensureWorkspaceIdle(input.workspaceId)
      const timestamp = now()
      this.database.prepare(`
        UPDATE workspaces SET name = ?, updated_at = ?, revision = revision + 1
        WHERE workspace_id = ?
      `).run(input.name, timestamp, input.workspaceId)
      this.#replaceWorkspacePaths(input.workspaceId, input.paths, timestamp)
      const updated = this.#requireWorkspace(input.workspaceId)
      return {
        value: this.#workspaceDocument(updated),
        changes: [entity('workspace', input.workspaceId, input.projectId,
          `/api/v1/projects/${input.projectId}/workspaces/${input.workspaceId}`,
          numberField(updated, 'revision'), 'updated')],
        collectionKeys: [`project:${input.projectId}:workspaces`]
      }
    })
  }

  async deleteWorkspace(input: {
    readonly projectId: string
    readonly workspaceId: string
    readonly expectedRevision: number
  }): Promise<Row> {
    return this.#write(() => {
      const workspace = this.#requireWorkspaceInProject(input.projectId, input.workspaceId)
      this.#expectRevision(workspace, input.expectedRevision)
      const project = this.#requireProject(input.projectId)
      this.#ensureProjectActive(project)
      if (numberField(workspace, 'is_default') === 1) {
        throw lensError('WORKSPACE_NOT_DELETABLE', 'The Project default Workspace cannot be deleted.', 409)
      }
      this.#ensureWorkspaceIdle(input.workspaceId)
      const assigned = this.database.prepare('SELECT 1 FROM agents WHERE workspace_id = ? LIMIT 1').get(input.workspaceId)
      if (assigned !== undefined) {
        throw lensError('WORKSPACE_NOT_DELETABLE', 'The Workspace is assigned to an Agent.', 409)
      }
      const referencedByDirectCall = this.database.prepare(`
        SELECT 1 FROM calls
        WHERE source = 'user' AND workspace_id = ?
        LIMIT 1
      `).get(input.workspaceId)
      if (referencedByDirectCall !== undefined) {
        throw lensError('WORKSPACE_NOT_DELETABLE', 'The Workspace is referenced by Direct Call history.', 409)
      }
      this.database.prepare('DELETE FROM workspaces WHERE workspace_id = ?').run(input.workspaceId)
      return {
        value: { workspace_id: input.workspaceId, project_id: input.projectId, deleted: true },
        changes: [entity('workspace', input.workspaceId, input.projectId,
          `/api/v1/projects/${input.projectId}/workspaces/${input.workspaceId}`, input.expectedRevision + 1, 'deleted')],
        collectionKeys: [`project:${input.projectId}:workspaces`]
      }
    })
  }

  workspacePathsForProject(projectId: string): readonly string[] {
    const workspace = this.#defaultWorkspace(projectId)
    return this.#workspacePaths(stringField(workspace, 'workspace_id'))
  }

  resolveWorkspaceForProject(projectId: string, workspaceId?: string): {
    readonly workspaceId: string
    readonly paths: readonly string[]
  } {
    const workspace = workspaceId === undefined
      ? this.#defaultWorkspace(projectId)
      : this.#requireWorkspaceInProject(projectId, workspaceId)
    const resolvedWorkspaceId = stringField(workspace, 'workspace_id')
    return { workspaceId: resolvedWorkspaceId, paths: this.#workspacePaths(resolvedWorkspaceId) }
  }

  workspacePathsForAgent(agentId: string): readonly string[] {
    const agent = this.#requireAgent(agentId)
    const projectId = stringField(this.#requireTask(stringField(agent, 'task_id')), 'project_id')
    const workspaceId = nullableField(agent, 'workspace_id')
    if (workspaceId !== null) {
      const workspace = this.#requireWorkspaceInProject(projectId, workspaceId)
      return this.#workspacePaths(stringField(workspace, 'workspace_id'))
    }
    return this.workspacePathsForProject(projectId)
  }

  contextItemDetail(contextItemId: string): Row {
    const item = this.database.prepare(
      'SELECT * FROM context_items WHERE context_item_id = ?'
    ).get(contextItemId) as Row | undefined
    if (item === undefined) throw lensError('CONTEXT_ITEM_NOT_FOUND', 'Context Item not found.', 404)
    return this.#contextItemDetail(item)
  }

  contextItemsBatch(contextItemIds: readonly string[]): Row {
    return this.database.transaction(() => {
      const items = contextItemIds.map((id) => this.database.prepare(
        'SELECT * FROM context_items WHERE context_item_id = ?'
      ).get(id) as Row | undefined)
      const itemMap = new Map(items.flatMap((item) => item === undefined ? [] : [[
        stringField(item, 'context_item_id'), this.#contextItemDetail(item)
      ] as const]))
      return batchReadResponse(
        contextItemIds,
        (id) => itemMap.get(id) ?? null,
        this.#stateRevision()
      )
    })()
  }

  messagesBatch(messageIds: readonly string[]): Row {
    return this.database.transaction(() => {
      const messageMap = new Map(messageIds.flatMap((id) => {
        const row = this.database.prepare('SELECT * FROM messages WHERE message_id = ?').get(id) as Row | undefined
        return row === undefined ? [] : [[id, messageDocument(row)] as const]
      }))
      return batchReadResponse(messageIds, (id) => messageMap.get(id) ?? null, this.#stateRevision())
    })()
  }

  resultsBatch(resultIds: readonly string[]): Row {
    return this.database.transaction(() => {
      const resultMap = new Map(resultIds.flatMap((id) => {
        const row = this.database.prepare('SELECT * FROM results WHERE result_id = ?').get(id) as Row | undefined
        return row === undefined ? [] : [[id, this.resultDocument(id)] as const]
      }))
      return batchReadResponse(resultIds, (id) => resultMap.get(id) ?? null, this.#stateRevision())
    })()
  }

  callsBatch(callIds: readonly string[]): Row {
    return this.database.transaction(() => {
      const callMap = new Map(callIds.flatMap((id) => {
        const row = this.database.prepare('SELECT call_id FROM calls WHERE call_id = ?').get(id) as Row | undefined
        return row === undefined ? [] : [[id, this.callDetail(id)] as const]
      }))
      return batchReadResponse(callIds, (id) => callMap.get(id) ?? null, this.#stateRevision())
    })()
  }

  runDetail(runId: string): Row {
    const transaction = this.database.transaction(() => this.#runDetailRead(runId))
    return transaction()
  }

  stepDetail(stepId: string): Row {
    const transaction = this.database.transaction(() => this.#stepDetailRead(stepId))
    return transaction()
  }

  stepOutput(stepId: string): Row {
    const transaction = this.database.transaction(() => {
      const step = this.#requireStep(stepId)
      const attempts = this.database.prepare(`
        SELECT * FROM model_attempts WHERE step_id = ? ORDER BY attempt_ordinal DESC, attempt_id DESC
      `).all(stepId) as Row[]
      const assistantMessageId = nullableField(step, 'assistant_message_id')
      const assistant = assistantMessageId === null ? null : this.database.prepare(
        'SELECT * FROM messages WHERE message_id = ?'
      ).get(assistantMessageId) as Row | undefined ?? null
      const assistantAttemptId = assistant === null || assistant.structured_json === null
        ? null
        : attemptIdFromStructured(JSON.parse(stringField(assistant, 'structured_json')))
      const attempt = (assistantAttemptId === null ? undefined : attempts.find((row) =>
        stringField(row, 'attempt_id') === assistantAttemptId)) ?? attempts[0]
      if (assistant !== null) {
        const structured = assistant.structured_json === null
          ? null
          : parseJsonValue(stringField(assistant, 'structured_json'))
        const incomplete = isRecordValue(structured) && structured.incomplete === true
        return {
          step_id: stepId,
          attempt_id: attempt === undefined ? assistantAttemptId : stringField(attempt, 'attempt_id'),
          assistant_message_id: assistantMessageId,
          text: stringField(assistant, 'body_text'),
          thinking: thinkingFromStructured(structured),
          incomplete,
          stream_closed: numberField(step, 'stream_closed') === 1,
          last_persisted_stream_sequence: null,
          attempt_revision: attempt === undefined ? 0 : numberField(attempt, 'revision'),
          step_revision: numberField(step, 'revision'),
          source: incomplete ? 'partial_attempt' : 'assistant_message'
        }
      }
      if (attempt !== undefined) {
        const output = parseOptionalJsonRecord(nullableField(attempt, 'output_json'))
        if (output !== null && (typeof output.text === 'string' || typeof output.thinking === 'string')) {
          return {
            step_id: stepId,
            attempt_id: stringField(attempt, 'attempt_id'),
            assistant_message_id: null,
            text: typeof output.text === 'string' ? output.text : '',
            thinking: typeof output.thinking === 'string' ? output.thinking : '',
            incomplete: output.incomplete !== false,
            stream_closed: numberField(step, 'stream_closed') === 1,
            last_persisted_stream_sequence: null,
            attempt_revision: numberField(attempt, 'revision'),
            step_revision: numberField(step, 'revision'),
            source: 'partial_attempt'
          }
        }
      }
      return {
        step_id: stepId,
        attempt_id: attempt === undefined ? null : stringField(attempt, 'attempt_id'),
        assistant_message_id: null,
        text: '',
        thinking: '',
        incomplete: false,
        stream_closed: numberField(step, 'stream_closed') === 1,
        last_persisted_stream_sequence: null,
        attempt_revision: attempt === undefined ? 0 : numberField(attempt, 'revision'),
        step_revision: numberField(step, 'revision'),
        source: 'none'
      }
    })
    return transaction()
  }

  runTimeline(
    runId: string,
    stepsWindow: StorePageWindow,
    callsWindow: StorePageWindow | undefined,
    includeCalls: boolean
  ): Row {
    const transaction = this.database.transaction(() => {
      const steps = this.#stepsPageRead(runId, stepsWindow)
      const details = steps.items.map((item) => this.#stepDetailRead(String(item.step_id)))
      const attempts = this.database.prepare(`
        SELECT m.* FROM model_attempts m
        JOIN steps s ON s.step_id = m.step_id
        WHERE s.run_id = ? AND m.state IN ('PREPARED', 'RUNNING')
        ORDER BY m.attempt_ordinal, m.attempt_id
      `).all(runId) as Row[]
      const calls = includeCalls
        ? this.#runCallsPageRead(runId, callsWindow)
        : null
      return {
        run: this.#runDetailRead(runId),
        steps: { ...steps, items: details },
        current_attempts: attempts.map(attemptSummary),
        calls,
        state_revision: String(this.#stateRevision())
      }
    })
    return transaction()
  }

  #runDetailRead(runId: string): Row {
    const run = this.#requireRun(runId)
    const session = this.#requireSession(stringField(run, 'session_id'))
    const agentId = stringField(session, 'agent_id')
    const active = this.database.prepare(`
      SELECT step_id FROM steps
      WHERE run_id = ? AND state IN ('RUNNING', 'WAITING')
      ORDER BY step_ordinal DESC, step_id DESC LIMIT 1
    `).pluck().get(runId) as string | undefined
    return {
      run: runSummary(run),
      agent_id: agentId,
      session: sessionSummary(session),
      active_step_id: active ?? null,
      error: errorDocument(nullableField(run, 'error_code'), 'Run'),
      state_revision: String(this.#stateRevision())
    }
  }

  #stepDetailRead(stepId: string): Row {
    const step = this.#requireStep(stepId)
    const run = this.#requireRun(stringField(step, 'run_id'))
    const attempts = this.database.prepare(`
      SELECT * FROM model_attempts WHERE step_id = ? ORDER BY attempt_ordinal, attempt_id
    `).all(stepId) as Row[]
    const partitions = this.database.prepare(`
      SELECT * FROM call_partitions WHERE step_id = ? ORDER BY partition_ordinal, partition_id
    `).all(stepId) as Row[]
    const calls = this.database.prepare(`
      SELECT c.*, p.partition_ordinal, p.kind AS partition_kind
      FROM calls c LEFT JOIN call_partitions p ON p.partition_id = c.partition_id
      WHERE c.step_id = ? ORDER BY c.call_ordinal, c.call_id
    `).all(stepId) as Row[]
    return {
      step: stepHistorySummary(step),
      run: runSummary(run),
      attempts: attempts.map(attemptSummary),
      partitions: partitions.map(partitionSummary),
      calls: calls.map(callSummary),
      goal_message_ids: parseStringArray(stringField(step, 'goal_message_ids_json')),
      assistant_message_id: nullableField(step, 'assistant_message_id'),
      stream_closed: numberField(step, 'stream_closed') === 1,
      error: errorDocument(nullableField(step, 'error_code'), 'Step'),
      state_revision: String(this.#stateRevision())
    }
  }

  #stepsPageRead(runId: string, window?: StorePageWindow): StoreWindowedPage<Row> {
    this.#requireRun(runId)
    const parameters: Array<string | number> = [runId]
    const after = pairCursor(window?.after, 'number', 'string')
    const keyset = after === null ? '' : 'AND (step_ordinal > ? OR (step_ordinal = ? AND step_id > ?))'
    if (after !== null) parameters.push(after[0], after[0], after[1])
    const revision = this.#collectionRevision(`run:${runId}:steps`)
    assertPageRevision(revision, window)
    const rows = this.database.prepare(`
      SELECT * FROM steps WHERE run_id = ? ${keyset} ORDER BY step_ordinal, step_id LIMIT ?
    `).all(...parameters, sqlPageLimit(window)) as Row[]
    return finishWindowedPage(rows, revision, window, stepHistorySummary)
  }

  #runCallsPageRead(runId: string, window?: StorePageWindow): StoreWindowedPage<Row> {
    this.#requireRun(runId)
    const after = runCallCursor(window?.after)
    const keyset = after === null ? '' : `AND (
      s.step_ordinal > ?
      OR (s.step_ordinal = ? AND c.call_ordinal > ?)
      OR (s.step_ordinal = ? AND c.call_ordinal = ? AND c.call_id > ?)
    )`
    const parameters: Array<string | number> = [runId]
    if (after !== null) {
      parameters.push(after[0], after[0], after[1], after[0], after[1], after[2])
    }
    const revision = this.#collectionRevision(`run:${runId}:calls`)
    assertPageRevision(revision, window)
    const rows = this.database.prepare(`
      SELECT c.*, s.step_ordinal, p.partition_ordinal, p.kind AS partition_kind
      FROM calls c
      JOIN steps s ON s.step_id = c.step_id
      LEFT JOIN call_partitions p ON p.partition_id = c.partition_id
      WHERE s.run_id = ? ${keyset}
      ORDER BY s.step_ordinal, c.call_ordinal, c.call_id LIMIT ?
    `).all(...parameters, sqlPageLimit(window)) as Row[]
    return finishWindowedPage(rows, revision, window, callSummary)
  }

  frontendReplay(input: FrontendIngress): unknown {
    const row = this.database.prepare(`
      SELECT request_digest, response_json
      FROM frontend_ingress_requests
      WHERE client_id = ? AND route = ? AND request_id = ?
    `).get(input.clientId, input.route, input.requestId) as Row | undefined
    if (row === undefined) return null
    if (stringField(row, 'request_digest') !== input.requestDigest) {
      throw lensError(
        frontendRequestConflictCode(input.route),
        'The request key is bound to different content.',
        409
      )
    }
    return parseJsonValue(stringField(row, 'response_json'))
  }

  async saveFrontendReplay(input: FrontendIngress, response: unknown, taskId?: string): Promise<void> {
    await this.#writeMutex.runExclusive(() => {
      const transaction = this.database.transaction(() => {
        const existing = this.database.prepare(`
          SELECT request_digest FROM frontend_ingress_requests
          WHERE client_id = ? AND route = ? AND request_id = ?
        `).get(input.clientId, input.route, input.requestId) as Row | undefined
        if (existing !== undefined) {
          if (stringField(existing, 'request_digest') !== input.requestDigest) {
            throw lensError(
              frontendRequestConflictCode(input.route),
              'The request key is bound to different content.',
              409
            )
          }
          return false
        }
        this.database.prepare(`
          INSERT INTO frontend_ingress_requests(
            client_id, route, request_id, request_digest, task_id, response_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          input.clientId,
          input.route,
          input.requestId,
          input.requestDigest,
          taskId ?? null,
          canonicalJson(response),
          now()
        )
        return true
      })()
      if (transaction) this.#appendEventLog(takeCapturedMutations(this.database), null)
    })
  }

  async withFrontendIngressLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    const lock = this.#frontendIngressLocks.get(key) ?? new Mutex()
    this.#frontendIngressLocks.set(key, lock)
    return lock.runExclusive(work)
  }

  #frontendReplayValue(input: FrontendIngress): unknown {
    const row = this.database.prepare(`
      SELECT request_digest, response_json
      FROM frontend_ingress_requests
      WHERE client_id = ? AND route = ? AND request_id = ?
    `).get(input.clientId, input.route, input.requestId) as Row | undefined
    if (row === undefined) return null
    if (stringField(row, 'request_digest') !== input.requestDigest) {
      throw lensError(
        frontendRequestConflictCode(input.route),
        'The request key is bound to different content.',
        409
      )
    }
    return parseJsonValue(stringField(row, 'response_json'))
  }

  #insertFrontendReplay(input: FrontendIngress, response: unknown, taskId?: string): void {
    this.database.prepare(`
      INSERT INTO frontend_ingress_requests(
        client_id, route, request_id, request_digest, task_id, response_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.clientId,
      input.route,
      input.requestId,
      input.requestDigest,
      taskId ?? null,
      canonicalJson(response),
      now()
    )
  }

  runtimeOperationSummary(projectId?: string): Row {
    const activeAttempts = this.database.prepare(`
      SELECT attempts.attempt_id FROM model_attempts AS attempts
      JOIN agent_sessions ON agent_sessions.session_id = attempts.session_id
      JOIN agents ON agents.agent_id = agent_sessions.agent_id
      JOIN tasks ON tasks.task_id = agents.task_id
      WHERE attempts.state IN ('PREPARED', 'RUNNING')
        ${projectId === undefined ? '' : 'AND tasks.project_id = ?'}
      ORDER BY attempts.created_at, attempts.attempt_id
    `).pluck().all(...(projectId === undefined ? [] : [projectId])) as string[]
    const activeCalls = this.database.prepare(`
      SELECT calls.call_id FROM calls
      WHERE calls.lifecycle_state IN ('WAITING', 'QUEUED', 'RUNNING')
        AND (${projectId === undefined ? '1 = 1' : `COALESCE(
          (SELECT project_id FROM workspaces WHERE workspace_id = calls.workspace_id),
          (SELECT project_id FROM sessions WHERE session_id = calls.session_id),
          (SELECT task.project_id FROM steps
            JOIN runs ON runs.run_id = steps.run_id
            JOIN agent_sessions AS runtime ON runtime.session_id = runs.session_id
            JOIN agents ON agents.agent_id = runtime.agent_id
            JOIN tasks AS task ON task.task_id = agents.task_id
            WHERE steps.step_id = calls.step_id)
        ) = ?`})
      ORDER BY calls.created_at, calls.call_id
    `).pluck().all(...(projectId === undefined ? [] : [projectId])) as string[]
    return {
      active_attempt_ids: activeAttempts,
      active_call_ids: activeCalls
    }
  }

  storageEntityCounts(): Readonly<Record<string, string>> {
    const tables = [
      'projects', 'workspaces', 'workspace_paths', 'sessions', 'tasks', 'agents', 'agent_sessions', 'messages', 'pending_messages', 'runs', 'steps',
      'model_attempts', 'call_partitions', 'calls', 'results', 'artifacts', 'context_turn_groups',
      'context_items', 'context_overrides', 'projection_decisions', 'agent_assigned_capabilities',
      'agent_loaded_capabilities', 'agent_plans', 'frontend_ingress_requests'
    ] as const
    const counts: Record<string, string> = {}
    for (const table of tables) {
      const count = this.database.prepare(`SELECT count(*) FROM ${table}`).pluck().get() as number
      counts[table] = String(count)
    }
    return counts
  }

  artifactStorageSummary(): Readonly<{ readonly referencedCount: string }> {
    const count = this.database.prepare('SELECT count(*) FROM artifacts').pluck().get() as number
    return { referencedCount: String(count) }
  }

  async storageStats(artifactRoot?: string): Promise<Row> {
    const pageCount = Number(this.database.pragma('page_count', { simple: true }))
    const pageSize = Number(this.database.pragma('page_size', { simple: true }))
    const artifact = this.database.prepare(`
      SELECT count(*) AS file_count, coalesce(sum(byte_length), 0) AS bytes
      FROM artifacts
    `).get() as Row
    const referenced = this.database.prepare(
      'SELECT count(DISTINCT artifact_id) AS referenced_count FROM result_artifacts'
    ).get() as Row
    const files = artifactRoot === undefined
      ? {
          fileCount: numberField(artifact, 'file_count'),
          pendingCount: this.#artifacts.pendingPaths().length,
          bytes: numberField(artifact, 'bytes')
        }
      : await this.#artifacts.stats(artifactRoot)
    return {
      database_size_bytes: String(Math.max(0, pageCount * pageSize)),
      database_entity_counts: this.storageEntityCounts(),
      artifact_file_count: String(files.fileCount),
      artifact_referenced_count: String(numberField(referenced, 'referenced_count')),
      artifact_pending_count: String(files.pendingCount),
      artifact_bytes: String(files.bytes)
    }
  }

  projectPage(
    archive: 'active' | 'archived' | 'all' = 'active',
    window?: StorePageWindow
  ): StoreWindowedPage<Row> {
    const transaction = this.database.transaction(() => {
      const clauses = archive === 'active' ? ['archived_at IS NULL']
        : archive === 'archived' ? ['archived_at IS NOT NULL'] : []
      const parameters: Array<string | number> = []
      const after = pairCursor(window?.after, 'string', 'string')
      if (after !== null) {
        clauses.push('(created_at > ? OR (created_at = ? AND project_id > ?))')
        parameters.push(after[0], after[0], after[1])
      }
      const where = clauses.length === 0 ? '' : `WHERE ${clauses.join(' AND ')}`
      const revision = this.#collectionRevision('projects')
      assertPageRevision(revision, window)
      const rows = this.database.prepare(`
        SELECT * FROM projects ${where} ORDER BY created_at, project_id LIMIT ?
      `).all(...parameters, sqlPageLimit(window)) as Row[]
      return finishWindowedPage(rows, revision, window, projectSummary)
    })
    return transaction()
  }

  projectDetail(projectId: string): Row {
    const project = this.#requireProject(projectId)
    const counts = this.database.prepare(`
      SELECT count(*) AS task_count,
        sum(CASE WHEN archived_at IS NULL THEN 1 ELSE 0 END) AS active_task_count,
        (SELECT count(*) FROM sessions WHERE project_id = ?) AS session_count
      FROM tasks WHERE project_id = ?
    `).get(projectId, projectId) as Row
    return {
      project: projectSummary(project),
      task_count: numberField(counts, 'task_count'),
      active_task_count: Number(counts.active_task_count ?? 0),
      session_count: numberField(counts, 'session_count')
    }
  }

  projectTasksPage(
    projectId: string,
    archive: 'active' | 'archived' | 'all' = 'active',
    window?: StorePageWindow
  ): StoreWindowedPage<Row> {
    const transaction = this.database.transaction(() => {
      this.#requireProject(projectId)
      const clauses = ['project_id = ?']
      const parameters: Array<string | number> = [projectId]
      if (archive === 'active') clauses.push('archived_at IS NULL')
      if (archive === 'archived') clauses.push('archived_at IS NOT NULL')
      const after = pairCursor(window?.after, 'string', 'string')
      if (after !== null) {
        clauses.push('(created_at > ? OR (created_at = ? AND task_id > ?))')
        parameters.push(after[0], after[0], after[1])
      }
      const revision = this.#collectionRevision(`project:${projectId}:tasks`)
      assertPageRevision(revision, window)
      const rows = this.database.prepare(`
        SELECT * FROM tasks WHERE ${clauses.join(' AND ')}
        ORDER BY created_at, task_id LIMIT ?
      `).all(...parameters, sqlPageLimit(window)) as Row[]
      return finishWindowedPage(rows, revision, window, taskSummary)
    })
    return transaction()
  }

  async updateProject(projectId: string, expectedRevision: number, name: string): Promise<Row> {
    assertNonEmptyMutationField(name, 'Project name')
    return this.#write(() => {
      const project = this.#requireProject(projectId)
      this.#ensureProjectActive(project)
      this.#expectRevision(project, expectedRevision)
      const timestamp = now()
      this.database.prepare(`
        UPDATE projects SET name = ?, updated_at = ?, revision = revision + 1
        WHERE project_id = ?
      `).run(name, timestamp, projectId)
      return {
        value: projectSummary(this.#requireProject(projectId)),
        changes: [entity('project', projectId, null, `/api/v1/projects/${projectId}`, expectedRevision + 1, 'updated')],
        collectionKeys: ['projects']
      }
    })
  }

  async archiveProject(projectId: string, expectedRevision: number): Promise<Row> {
    return this.#write(() => {
      const project = this.#requireProject(projectId)
      this.#expectRevision(project, expectedRevision)
      if (project.archived_at !== null) {
        throw lensError('PROJECT_ARCHIVED', 'The Project is already archived.', 409)
      }
      const activeTask = this.database.prepare(`
        SELECT 1 FROM tasks WHERE project_id = ? AND archived_at IS NULL LIMIT 1
      `).get(projectId)
      if (activeTask !== undefined) {
        throw lensError('PROJECT_NOT_ARCHIVABLE', 'The Project has active Tasks.', 409)
      }
      const activeRuntime = this.database.prepare(`
        SELECT 1
        FROM agents AS a
        JOIN agent_sessions AS runtime ON runtime.agent_id = a.agent_id
        WHERE a.session_id IN (SELECT session_id FROM sessions WHERE project_id = ?)
          AND (
            EXISTS (SELECT 1 FROM runs WHERE session_id = runtime.session_id AND state IN ('READY','RUNNING','WAITING'))
            OR EXISTS (SELECT 1 FROM model_attempts WHERE session_id = runtime.session_id AND state IN ('PREPARED','RUNNING'))
            OR EXISTS (SELECT 1 FROM pending_messages WHERE session_id = runtime.session_id)
            OR EXISTS (
              SELECT 1 FROM calls AS c
              JOIN steps AS st ON st.step_id = c.step_id
              JOIN runs AS r ON r.run_id = st.run_id
              WHERE r.session_id = runtime.session_id
                AND c.lifecycle_state IN ('WAITING','QUEUED','RUNNING')
            )
          )
        LIMIT 1
      `).get(projectId)
      if (activeRuntime !== undefined) {
        throw lensError('PROJECT_NOT_ARCHIVABLE', 'The Project still has active runtime objects.', 409)
      }
      const timestamp = now()
      this.database.prepare(`
        UPDATE projects SET archived_at = ?, updated_at = ?, revision = revision + 1
        WHERE project_id = ?
      `).run(timestamp, timestamp, projectId)
      return {
        value: projectSummary(this.#requireProject(projectId)),
        changes: [entity('project', projectId, null, `/api/v1/projects/${projectId}`, expectedRevision + 1, 'updated')],
        collectionKeys: ['projects']
      }
    })
  }

  async restoreProject(projectId: string, expectedRevision: number): Promise<Row> {
    return this.#write(() => {
      const project = this.#requireProject(projectId)
      this.#expectRevision(project, expectedRevision)
      if (project.archived_at === null) {
        throw lensError('REVISION_CONFLICT', 'The Project is not archived.', 409)
      }
      const timestamp = now()
      this.database.prepare(`
        UPDATE projects SET archived_at = NULL, updated_at = ?, revision = revision + 1
        WHERE project_id = ?
      `).run(timestamp, projectId)
      return {
        value: projectSummary(this.#requireProject(projectId)),
        changes: [entity('project', projectId, null, `/api/v1/projects/${projectId}`, expectedRevision + 1, 'updated')],
        collectionKeys: ['projects']
      }
    })
  }

  async createSession(input: CreateSessionInput): Promise<Row> {
    this.#assertCreateAgentInput(input)
    return this.#write(() => this.#createSessionWrite(input))
  }

  async createSessionFromFrontend(
    input: CreateSessionInput & {
      readonly frontendReplay: FrontendIngress
      readonly beforeCreate?: () => void
    }
  ): Promise<FrontendSessionCreation> {
    this.#assertCreateAgentInput(input)
    return this.#write<FrontendSessionCreation>(() => {
      const replay = this.#frontendReplayValue(input.frontendReplay)
      if (replay !== null) {
        return {
          value: { response: replay as Row, replayed: true },
          changes: []
        }
      }
      input.beforeCreate?.()
      const created = this.#createSessionWrite(input)
      this.#insertFrontendReplay(input.frontendReplay, created.value, input.taskId)
      return {
        ...created,
        value: { response: created.value, replayed: false }
      }
    })
  }

  #createSessionWrite(input: CreateSessionInput): WriteResult<Row> {
    const created = this.#createAgentWrite({ ...input, createReadyRun: true })
    const agentId = stringField(created.value, 'agent_id')
    const sessionId = stringField(created.value, 'session_id')
    const detail = this.agentDetail(agentId)
    return {
      ...created,
      value: {
        session: this.#aggregateSessionSummary(sessionId),
        agent: detail.agent,
        assignment: this.#capabilityState(agentId),
        runtime_session: detail.session,
        run: detail.active_run
      }
    }
  }

  async updateSession(sessionId: string, expectedRevision: number, title: string): Promise<Row> {
    return this.#write(() => {
      const session = this.#requireAggregateSession(sessionId)
      this.#ensureAggregateSessionActive(session)
      const task = this.#requireTask(stringField(session, 'task_id'))
      this.#ensureTaskActive(task)
      this.#ensureProjectActive(this.#requireProject(stringField(task, 'project_id')))
      this.#expectRevision(session, expectedRevision)
      const timestamp = now()
      this.database.prepare(`
        UPDATE sessions SET title = ?, updated_at = ?, revision = revision + 1
        WHERE session_id = ?
      `).run(title, timestamp, sessionId)
      return {
        value: this.#aggregateSessionSummary(sessionId),
        changes: [entity('session', sessionId, stringField(session, 'task_id'), `/api/v1/sessions/${sessionId}`, expectedRevision + 1, 'updated')],
        collectionKeys: [`task:${stringField(session, 'task_id')}:sessions`]
      }
    })
  }

  sessionPage(
    taskId: string,
    archive: 'active' | 'archived' | 'all' = 'active',
    window?: StorePageWindow
  ): StoreWindowedPage<Row> {
    const transaction = this.database.transaction(() => {
      this.#requireTask(taskId)
      const clauses = ['task_id = ?']
      const parameters: Array<string | number> = [taskId]
      if (archive === 'active') clauses.push('archived_at IS NULL')
      if (archive === 'archived') clauses.push('archived_at IS NOT NULL')
      const after = pairCursor(window?.after, 'string', 'string')
      if (after !== null) {
        clauses.push('(created_at > ? OR (created_at = ? AND session_id > ?))')
        parameters.push(after[0], after[0], after[1])
      }
      const revision = this.#collectionRevision(`task:${taskId}:sessions`)
      assertPageRevision(revision, window)
      const rows = this.database.prepare(`
        SELECT * FROM sessions WHERE ${clauses.join(' AND ')}
        ORDER BY created_at, session_id LIMIT ?
      `).all(...parameters, sqlPageLimit(window)) as Row[]
      return finishWindowedPage(
        rows,
        revision,
        window,
        (row) => this.#aggregateSessionSummary(stringField(row, 'session_id'))
      )
    })
    return transaction()
  }

  sessionDetail(sessionId: string): Row {
    const aggregate = this.#aggregateSessionSummary(sessionId)
    const rootAgentId = stringField(aggregate, 'root_agent_id')
    const rootAgent = this.#agentSummary(rootAgentId)
    const runtime = this.#requireSessionByAgent(rootAgentId)
    const activeRun = this.#liveRun(stringField(runtime, 'session_id'))
    return {
      session: aggregate,
      root_agent: rootAgent,
      runtime: sessionSummary(runtime),
      active_run: activeRun === undefined ? null : runSummary(activeRun),
      state_revision: String(this.#stateRevision())
    }
  }

  sessionAgents(sessionId: string, window?: StorePageWindow): StoreWindowedPage<Row> {
    const transaction = this.database.transaction(() => {
      this.#requireAggregateSession(sessionId)
      const parameters: Array<string | number> = [sessionId]
      const after = pairCursor(window?.after, 'number', 'string')
      const keyset = after === null ? '' : 'AND (created_seq > ? OR (created_seq = ? AND agent_id > ?))'
      if (after !== null) parameters.push(after[0], after[0], after[1])
      const revision = this.#collectionRevision(`session:${sessionId}:agents`)
      assertPageRevision(revision, window)
      const rows = this.database.prepare(`
        SELECT a.agent_id, a.created_seq FROM agents AS a
        WHERE a.session_id = ? ${keyset}
        ORDER BY a.created_seq, a.agent_id LIMIT ?
      `).all(...parameters, sqlPageLimit(window)) as Row[]
      return finishWindowedPage(
        rows,
        revision,
        window,
        (row) => this.#agentSummary(stringField(row, 'agent_id'))
      )
    })
    return transaction()
  }

  async archiveSession(sessionId: string, expectedRevision: number): Promise<Row> {
    return this.#write(() => {
      const session = this.#requireAggregateSession(sessionId)
      this.#expectRevision(session, expectedRevision)
      if (session.archived_at !== null) {
        throw lensError('SESSION_ARCHIVED', 'The Session is already archived.', 409)
      }
      const task = this.#requireTask(stringField(session, 'task_id'))
      this.#ensureTaskActive(task)
      this.#ensureProjectActive(this.#requireProject(stringField(task, 'project_id')))
      const activeRuntime = this.database.prepare(`
        SELECT 1
        FROM agents AS a
        JOIN agent_sessions AS runtime ON runtime.agent_id = a.agent_id
        WHERE a.session_id = ?
          AND (
            EXISTS (SELECT 1 FROM runs WHERE session_id = runtime.session_id AND state IN ('READY','RUNNING','WAITING'))
            OR EXISTS (SELECT 1 FROM model_attempts WHERE session_id = runtime.session_id AND state IN ('PREPARED','RUNNING'))
            OR EXISTS (SELECT 1 FROM pending_messages WHERE session_id = runtime.session_id)
            OR EXISTS (
              SELECT 1 FROM calls AS c
              JOIN steps AS st ON st.step_id = c.step_id
              JOIN runs AS r ON r.run_id = st.run_id
              WHERE r.session_id = runtime.session_id AND c.lifecycle_state IN ('WAITING','QUEUED','RUNNING')
            )
          )
        LIMIT 1
      `).get(sessionId)
      if (activeRuntime !== undefined) {
        throw lensError('SESSION_NOT_ARCHIVABLE', 'The Session still has active runtime objects.', 409)
      }
      const timestamp = now()
      this.database.prepare(`
        UPDATE sessions SET archived_at = ?, updated_at = ?, revision = revision + 1
        WHERE session_id = ?
      `).run(timestamp, timestamp, sessionId)
      return {
        value: this.#aggregateSessionSummary(sessionId),
        changes: [entity('session', sessionId, stringField(session, 'task_id'), `/api/v1/sessions/${sessionId}`, expectedRevision + 1, 'updated')],
        collectionKeys: [`task:${stringField(session, 'task_id')}:sessions`, `session:${sessionId}:agents`]
      }
    })
  }

  async restoreSession(sessionId: string, expectedRevision: number): Promise<Row> {
    return this.#write(() => {
      const session = this.#requireAggregateSession(sessionId)
      this.#expectRevision(session, expectedRevision)
      if (session.archived_at === null) {
        throw lensError('REVISION_CONFLICT', 'The Session is not archived.', 409)
      }
      const task = this.#requireTask(stringField(session, 'task_id'))
      this.#ensureTaskActive(task)
      const project = this.#requireProject(stringField(task, 'project_id'))
      this.#ensureProjectActive(project)
      const timestamp = now()
      this.database.prepare(`
        UPDATE sessions SET archived_at = NULL, updated_at = ?, revision = revision + 1
        WHERE session_id = ?
      `).run(timestamp, sessionId)
      return {
        value: this.#aggregateSessionSummary(sessionId),
        changes: [entity('session', sessionId, stringField(session, 'task_id'), `/api/v1/sessions/${sessionId}`, expectedRevision + 1, 'updated')],
        collectionKeys: [`task:${stringField(session, 'task_id')}:sessions`, `session:${sessionId}:agents`]
      }
    })
  }

  sessionSnapshot(sessionId: string, maxEntities: number): Row {
    const transaction = this.database.transaction(() => {
      const session = this.#aggregateSessionSummary(sessionId)
      const agents = this.database.prepare(`
        SELECT a.agent_id FROM agents AS a WHERE a.session_id = ? ORDER BY a.created_seq, a.agent_id
      `).pluck().all(sessionId) as string[]
      const runtimeSessions = this.database.prepare(`
        SELECT runtime.*
        FROM agent_sessions AS runtime
        JOIN agents AS a ON a.agent_id = runtime.agent_id
        WHERE a.session_id = ? ORDER BY a.created_at, runtime.session_id
      `).all(sessionId) as Row[]
      const pending = this.database.prepare(`
        SELECT pending.*
        FROM pending_messages AS pending
        JOIN agent_sessions AS runtime ON runtime.session_id = pending.session_id
        JOIN agents AS a ON a.agent_id = runtime.agent_id
        WHERE a.session_id = ? ORDER BY pending.session_id, pending.pending_seq
      `).all(sessionId) as Row[]
      const runs = this.database.prepare(`
        SELECT runs.*
        FROM runs
        JOIN agent_sessions AS runtime ON runtime.session_id = runs.session_id
        JOIN agents AS a ON a.agent_id = runtime.agent_id
        WHERE a.session_id = ? ORDER BY runs.created_at, runs.run_id
      `).all(sessionId) as Row[]
      const steps = this.database.prepare(`
        SELECT steps.*
        FROM steps JOIN runs ON runs.run_id = steps.run_id
        JOIN agent_sessions AS runtime ON runtime.session_id = runs.session_id
        JOIN agents AS a ON a.agent_id = runtime.agent_id
        WHERE a.session_id = ? ORDER BY steps.created_at, steps.step_id
      `).all(sessionId) as Row[]
      const attempts = this.database.prepare(`
        SELECT attempts.*
        FROM model_attempts AS attempts
        JOIN agent_sessions AS runtime ON runtime.session_id = attempts.session_id
        JOIN agents AS a ON a.agent_id = runtime.agent_id
        WHERE a.session_id = ? ORDER BY attempts.created_at, attempts.attempt_id
      `).all(sessionId) as Row[]
      const partitions = this.database.prepare(`
        SELECT partitions.*
        FROM call_partitions AS partitions JOIN steps ON steps.step_id = partitions.step_id
        JOIN runs ON runs.run_id = steps.run_id
        JOIN agent_sessions AS runtime ON runtime.session_id = runs.session_id
        JOIN agents AS a ON a.agent_id = runtime.agent_id
        WHERE a.session_id = ? ORDER BY partitions.created_at, partitions.partition_id
      `).all(sessionId) as Row[]
      const calls = this.database.prepare(`
        SELECT calls.*
        FROM calls
        LEFT JOIN steps ON steps.step_id = calls.step_id
        LEFT JOIN runs ON runs.run_id = steps.run_id
        LEFT JOIN agent_sessions AS runtime ON runtime.session_id = runs.session_id
        LEFT JOIN agents AS a ON a.agent_id = runtime.agent_id
        WHERE a.session_id = ? OR calls.session_id = ?
        ORDER BY calls.created_at, calls.call_id
      `).all(sessionId, sessionId) as Row[]
      const messages = this.database.prepare(`
        SELECT messages.* FROM messages
        JOIN agents AS a ON a.agent_id = messages.agent_id
        WHERE a.session_id = ? ORDER BY messages.created_at, messages.message_id
      `).all(sessionId) as Row[]
      const contextItems = this.database.prepare(`
        SELECT context_items.*
        FROM context_items
        JOIN agent_sessions AS runtime ON runtime.session_id = context_items.session_id
        JOIN agents AS a ON a.agent_id = runtime.agent_id
        WHERE a.session_id = ? ORDER BY context_items.session_id, context_items.ordinal
      `).all(sessionId) as Row[]
      const attention = calls
        .filter((call) => stringField(call, 'lifecycle_state') === 'WAITING'
          && nullableField(call, 'wait_reason') === 'user_input')
        .map((call) => ({ code: 'CALL_WAITING_USER', entity_type: 'call', entity_id: stringField(call, 'call_id') }))
      const count = agents.length + runtimeSessions.length + pending.length + runs.length + steps.length
        + attempts.length + partitions.length + calls.length + messages.length + contextItems.length
      if (count > maxEntities) {
        throw lensError('SNAPSHOT_TOO_LARGE', 'The Session Snapshot is too large.', 413, {
          details: { entity_count: count, max_entities: maxEntities, session_id: sessionId }
        })
      }
      return {
        state_revision: String(this.#stateRevision()),
        session,
        agents: agents.map((agentId) => this.#agentSummary(agentId)),
        agent_sessions: runtimeSessions.map(sessionSummary),
        pending_messages: pending.map(pendingSummary),
        runs: runs.map(runSummary),
        steps: steps.map(stepSummary),
        model_attempts: attempts.map(attemptSummary),
        partitions: partitions.map(partitionSummary),
        calls: calls.map(callSummary),
        messages: messages.map(messageDocument),
        context_items: contextItems.map((item) => this.#contextItemDetail(item)),
        attention
      }
    })
    return transaction()
  }

  async createTask(title: string, projectId = 'project:default'): Promise<Row> {
    const taskId = createId('task')
    const timestamp = now()
    return this.#write(() => {
      const project = this.#requireProject(projectId)
      this.#ensureProjectActive(project)
      this.database.prepare(`
        INSERT INTO tasks(task_id, project_id, title, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(taskId, projectId, title, timestamp, timestamp)
      return {
        value: this.#taskSummary(taskId),
        changes: [entity('task', taskId, null, `/api/v1/tasks/${taskId}`, 0, 'created')],
        collectionKeys: ['tasks', `project:${projectId}:tasks`]
      }
    })
  }

  async updateTask(taskId: string, expectedRevision: number, title: string): Promise<Row> {
    assertNonEmptyMutationField(title, 'Task title')
    return this.#write(() => {
      const task = this.#requireTask(taskId)
      this.#expectRevision(task, expectedRevision)
      this.#ensureTaskActive(task)
      this.#ensureProjectActive(this.#requireProject(stringField(task, 'project_id')))
      const timestamp = now()
      this.database.prepare(`
        UPDATE tasks SET title = ?, updated_at = ?, revision = revision + 1 WHERE task_id = ?
      `).run(title, timestamp, taskId)
      return {
        value: this.#taskSummary(taskId),
        changes: [entity(
          'task', taskId, null, `/api/v1/tasks/${taskId}`, expectedRevision + 1, 'updated'
        )]
      }
    })
  }

  async createAgent(input: CreateAgentInput): Promise<Row> {
    this.#assertCreateAgentInput(input)
    return this.#write(() => this.#createAgentWrite(input))
  }

  #assertCreateAgentInput(input: CreateAgentInput): void {
    if (!isModelReference(input.defaults.model)) {
      throw lensError('CONFIG_INVALID', 'The Agent model reference is invalid.', 422)
    }
  }

  #createAgentWrite(input: CreateAgentInput): WriteResult<Row> {
    const agentId = createId('agent')
    const runtimeSessionId = createId('session')
    const timestamp = now()
    const task = this.#requireTask(input.taskId)
      this.#ensureTaskActive(task)
      this.#ensureProjectActive(this.#requireProject(stringField(task, 'project_id')))
      const parentAgentId = input.parentAgentId ?? null
      let aggregateSessionId: string | null = null
      let workspaceId: string
      if (parentAgentId !== null) {
        if (input.workspaceId !== undefined) {
          throw lensError('AGENT_PARENT_INVALID', 'A Subagent inherits its parent Workspace.', 422)
        }
        const parent = this.#requireAgent(parentAgentId)
        if (stringField(parent, 'task_id') !== input.taskId) {
          throw lensError('AGENT_PARENT_INVALID', 'Parent and child must belong to one Task.', 422)
        }
        aggregateSessionId = nullableField(parent, 'session_id')
        if (aggregateSessionId === null) {
          throw lensError('STORE_CONSTRAINT_FAILED', 'The Parent Agent has no aggregate Session.', 503)
        }
        workspaceId = this.#workspaceIdForAgent(parent, stringField(task, 'project_id'))
        this.#ensureAggregateSessionActive(this.#requireAggregateSession(aggregateSessionId))
      } else {
        aggregateSessionId = createId('session')
        workspaceId = input.workspaceId === undefined || input.workspaceId === null
          ? stringField(this.#defaultWorkspace(stringField(task, 'project_id')), 'workspace_id')
          : stringField(this.#requireWorkspaceInProject(stringField(task, 'project_id'), input.workspaceId), 'workspace_id')
      }
      this.database.prepare(`
        UPDATE tasks SET agent_seq_high_water = agent_seq_high_water + 1, updated_at = ?, revision = revision + 1
        WHERE task_id = ?
      `).run(timestamp, input.taskId)
      const createdSeq = this.database.prepare(
        'SELECT agent_seq_high_water FROM tasks WHERE task_id = ?'
      ).pluck().get(input.taskId) as number
      if (parentAgentId === null) {
        this.database.prepare(`
          INSERT INTO sessions(
            session_id, project_id, task_id, root_agent_id, title, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          aggregateSessionId,
          stringField(task, 'project_id'),
          input.taskId,
          agentId,
          input.name,
          timestamp,
          timestamp
        )
      }
      this.database.prepare(`
        INSERT INTO agents(
          agent_id, task_id, session_id, parent_agent_id, workspace_id, name, model, model_reasoning_effort,
          policy_preset, created_seq, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        agentId,
        input.taskId,
        aggregateSessionId,
        parentAgentId,
        workspaceId,
        input.name,
        input.defaults.model,
        input.defaults.modelReasoningEffort,
        input.defaults.policyPreset,
        createdSeq,
        timestamp,
        timestamp
      )
      this.database.prepare(`
        INSERT INTO agent_sessions(session_id, agent_id, created_at, updated_at)
        VALUES (?, ?, ?, ?)
      `).run(runtimeSessionId, agentId, timestamp, timestamp)
      const readyRunId = input.createReadyRun === true ? createId('run') : null
      if (readyRunId !== null) {
        this.database.prepare(`
          INSERT INTO runs(run_id, session_id, initial_step_pending, status, state, created_at)
          VALUES (?, ?, 1, 'READY', 'READY', ?)
        `).run(readyRunId, runtimeSessionId, timestamp)
      }
      this.#replaceAssignments(agentId, input.definitions, timestamp, 'creation')
      if (input.initialPrompt !== undefined && input.initialPrompt.length > 0) {
        this.#appendMessageContext({
          agentId,
          sessionId: runtimeSessionId,
          role: 'system',
          origin: 'system',
          bodyText: input.initialPrompt,
          timestamp
        })
      }
      let initialMessageId: string | null = null
      let initialPendingMessageId: string | null = null
      if (input.initialMessage !== undefined && input.initialMessage.length > 0) {
        initialMessageId = createId('message')
        initialPendingMessageId = createId('pending')
        this.database.prepare(`
          INSERT INTO messages(
            message_id, agent_id, role, origin, body_text, created_at, updated_at
          ) VALUES (?, ?, 'user', 'user', ?, ?, ?)
        `).run(initialMessageId, agentId, input.initialMessage, timestamp, timestamp)
        this.database.prepare(`
          UPDATE agent_sessions
          SET pending_seq_high_water = pending_seq_high_water + 1,
            pending_revision = pending_revision + 1, updated_at = ?
          WHERE session_id = ?
        `).run(timestamp, runtimeSessionId)
        const pendingSeq = this.database.prepare(
          'SELECT pending_seq_high_water FROM agent_sessions WHERE session_id = ?'
        ).pluck().get(runtimeSessionId) as number
        this.database.prepare(`
          INSERT INTO pending_messages(pending_message_id, session_id, message_id, pending_seq, created_at)
          VALUES (?, ?, ?, ?, ?)
        `).run(initialPendingMessageId, runtimeSessionId, initialMessageId, pendingSeq, timestamp)
      }
      const changes: ChangedEntityRef[] = [
        entity('task', input.taskId, null, `/api/v1/tasks/${input.taskId}`, numberField(task, 'revision') + 1, 'updated'),
        entity('agent', agentId, input.taskId, `/api/v1/agents/${agentId}`, 0, 'created'),
        entity('session', runtimeSessionId, agentId, `/api/v1/agents/${agentId}`, null, 'created'),
        ...(initialMessageId === null ? [] : [
          entity('message', initialMessageId, agentId, `/api/v1/messages/${initialMessageId}`, 0, 'created')
        ]),
        ...(initialPendingMessageId === null ? [] : [
          entity(
            'pending_message', initialPendingMessageId, runtimeSessionId,
            `/api/v1/pending-messages/${initialPendingMessageId}`, 0, 'created'
          )
        ]),
        ...(readyRunId === null ? [] : [
          entity('run', readyRunId, runtimeSessionId, `/api/v1/agents/${agentId}/runs`, 0, 'created')
        ]),
        ...(parentAgentId === null
          ? [entity('session', aggregateSessionId, input.taskId, `/api/v1/sessions/${aggregateSessionId}`, 0, 'created')]
          : [])
      ]
    return {
        value: this.#agentSummary(agentId),
        changes,
        collectionKeys: [
          'tasks',
          `project:${stringField(task, 'project_id')}:tasks`,
          `task:${input.taskId}:agents`,
          ...(readyRunId === null ? [] : [`agent:${agentId}:runs`]),
          `task:${input.taskId}:sessions`,
          `session:${aggregateSessionId}:agents`
        ]
    }
  }

  async updateAgent(input: {
    readonly agentId: string
    readonly expectedRevision: number
    readonly name: string
    readonly model: string
    readonly modelReasoningEffort: string
    readonly policyPreset: string
    readonly workspaceId?: string | null
  }): Promise<Row> {
    assertNonEmptyMutationField(input.name, 'Agent name')
    assertNonEmptyMutationField(input.modelReasoningEffort, 'Agent model reasoning effort')
    assertNonEmptyMutationField(input.policyPreset, 'Agent Policy preset')
    if (!isModelReference(input.model)) {
      throw lensError('CONFIG_INVALID', 'The Agent model reference is invalid.', 422)
    }
    return this.#write(() => {
      const agent = this.#requireAgent(input.agentId)
      this.#expectRevision(agent, input.expectedRevision)
      const task = this.#requireTask(stringField(agent, 'task_id'))
      this.#ensureTaskActive(task)
      this.#ensureProjectActive(this.#requireProject(stringField(task, 'project_id')))
      this.#ensureAgentAggregateSessionActive(agent)
      const runtime = this.#requireSessionByAgent(input.agentId)
      if (this.#liveRun(stringField(runtime, 'session_id')) !== undefined) {
        throw lensError('AGENT_BUSY', 'The Agent can only be updated while idle.', 409)
      }
      const projectId = stringField(task, 'project_id')
      const workspaceId = input.workspaceId === undefined
        ? nullableField(agent, 'workspace_id')
        : input.workspaceId === null
          ? stringField(this.#defaultWorkspace(projectId), 'workspace_id')
          : stringField(this.#requireWorkspaceInProject(projectId, input.workspaceId), 'workspace_id')
      const timestamp = now()
      this.database.prepare(`
        UPDATE agents SET workspace_id = ?, name = ?, model = ?, model_reasoning_effort = ?, policy_preset = ?,
          updated_at = ?, revision = revision + 1 WHERE agent_id = ?
      `).run(
        workspaceId,
        input.name,
        input.model,
        input.modelReasoningEffort,
        input.policyPreset,
        timestamp,
        input.agentId
      )
      return {
        value: this.#agentSummary(input.agentId),
        changes: [entity(
          'agent', input.agentId, stringField(agent, 'task_id'),
          `/api/v1/agents/${input.agentId}`, input.expectedRevision + 1, 'updated'
        )]
      }
    })
  }

  async enqueueMessage(input: {
    readonly agentId: string
    readonly clientId: string
    readonly idempotencyKey: string
    readonly requestDigest: string
    readonly text: string
    readonly beforeCreate?: () => void
  }): Promise<Row> {
    return this.#write(() => {
      const previous = this.database.prepare(`
        SELECT request_digest, message_id, pending_seq, run_id
        FROM message_ingress_requests WHERE client_id = ? AND client_request_id = ?
      `).get(input.clientId, input.idempotencyKey) as Row | undefined
      if (previous !== undefined) {
        if (stringField(previous, 'request_digest') !== input.requestDigest) {
          throw lensError('MESSAGE_REQUEST_KEY_CONFLICT', 'The request key is bound to different content.', 409)
        }
        return {
          value: {
            message_id: stringField(previous, 'message_id'),
            pending_seq: numberField(previous, 'pending_seq'),
            run_id: stringField(previous, 'run_id')
          },
          changes: []
        }
      }
      input.beforeCreate?.()
      const agent = this.#requireAgent(input.agentId)
      this.#ensureTaskActive(this.#requireTask(stringField(agent, 'task_id')))
      this.#ensureAggregateSessionActive(this.#requireAggregateSession(stringField(agent, 'session_id')))
      const session = this.#requireSessionByAgent(input.agentId)
      const sessionId = stringField(session, 'session_id')
      const timestamp = now()
      const messageId = createId('message')
      const pendingMessageId = createId('pending')
      this.database.prepare(`
        INSERT INTO messages(
          message_id, agent_id, role, origin, body_text, client_id, client_request_id,
          client_request_digest, created_at, updated_at
        ) VALUES (?, ?, 'user', 'user', ?, ?, ?, ?, ?, ?)
      `).run(
        messageId, input.agentId, input.text, input.clientId, input.idempotencyKey,
        input.requestDigest, timestamp, timestamp
      )
      this.database.prepare(`
        UPDATE agent_sessions
        SET pending_seq_high_water = pending_seq_high_water + 1,
          pending_revision = pending_revision + 1, updated_at = ?
        WHERE session_id = ?
      `).run(timestamp, sessionId)
      const pendingSeq = this.database.prepare(
        'SELECT pending_seq_high_water FROM agent_sessions WHERE session_id = ?'
      ).pluck().get(sessionId) as number
      this.database.prepare(`
        INSERT INTO pending_messages(pending_message_id, session_id, message_id, pending_seq, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(pendingMessageId, sessionId, messageId, pendingSeq, timestamp)
      let run = this.#liveRun(sessionId)
      if (run === undefined) {
        const runId = createId('run')
        this.database.prepare(`
          INSERT INTO runs(run_id, session_id, status, state, created_at)
          VALUES (?, ?, 'READY', 'READY', ?)
        `).run(runId, sessionId, timestamp)
        run = this.#requireRun(runId)
      }
      const runId = stringField(run, 'run_id')
      this.database.prepare(`
        INSERT INTO message_ingress_requests(
          client_id, client_request_id, request_digest, message_id, session_id,
          pending_seq, run_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.clientId, input.idempotencyKey, input.requestDigest, messageId,
        sessionId, pendingSeq, runId, timestamp
      )
      return {
        value: { message_id: messageId, pending_seq: pendingSeq, run_id: runId },
        changes: [
          entity('message', messageId, input.agentId, `/api/v1/messages/${messageId}`, 0, 'created'),
          entity('pending_message', pendingMessageId, sessionId, `/api/v1/pending-messages/${pendingMessageId}`, 0, 'created'),
          entity('run', runId, sessionId, `/api/v1/agents/${input.agentId}/runs`, numberField(run, 'revision'), 'created')
        ],
        collectionKeys: [`agent:${input.agentId}:runs`]
      }
    })
  }

  async forkContext(input: {
    readonly agentId: string
    readonly throughTurnGroupId: string
    readonly expectedContextRevision: number
    readonly name: string
    readonly model?: string
    readonly modelReasoningEffort?: string
  }): Promise<Row> {
    return this.#write(() => {
      const source = this.#requireAgent(input.agentId)
      this.#ensureAgentAggregateSessionActive(source)
      const taskId = stringField(source, 'task_id')
      this.#ensureTaskActive(this.#requireTask(taskId))
      this.#ensureProjectActive(this.#requireProject(stringField(this.#requireTask(taskId), 'project_id')))
      const sourceSession = this.#requireSessionByAgent(input.agentId)
      if (numberField(sourceSession, 'context_revision') !== input.expectedContextRevision) {
        throw lensError('FORK_SOURCE_CHANGED', 'The source Context changed.', 409)
      }
      const sourceSessionId = stringField(sourceSession, 'session_id')
      const throughGroup = this.#requireCompleteGroup(input.throughTurnGroupId, sourceSessionId)
      this.#ensureGroupUnlocked(throughGroup)
      const timestamp = now()
      const created = this.#insertDerivedAgent({
        taskId,
        parentAgentId: nullableField(source, 'parent_agent_id'),
        sourceAgentId: input.agentId,
        name: input.name,
        model: input.model ?? stringField(source, 'model'),
        modelReasoningEffort: input.modelReasoningEffort ?? stringField(source, 'model_reasoning_effort'),
        policyPreset: stringField(source, 'policy_preset'),
        timestamp
      })
      this.#copyContextRange(
        input.agentId,
        sourceSessionId,
        created.agentId,
        created.sessionId,
        input.throughTurnGroupId,
        timestamp
      )
      return {
        value: this.#agentSummary(created.agentId),
        changes: [
          entity('task', taskId, null, `/api/v1/tasks/${taskId}`, null, 'updated'),
          entity('agent', created.agentId, taskId, `/api/v1/agents/${created.agentId}`, 0, 'created'),
          entity('session', created.sessionId, created.agentId, `/api/v1/agents/${created.agentId}`, null, 'created')
        ],
        collectionKeys: ['tasks', `task:${taskId}:agents`]
      }
    })
  }

  async createSubagent(input: {
    readonly parentAgentId: string
    readonly name: string
    readonly forkContext: 'full' | 'compact' | 'none'
    readonly model?: string
    readonly modelReasoningEffort?: string
    readonly policyPreset?: string
    readonly assignmentCapabilityIds?: readonly string[]
    readonly initialPrompt?: string
    readonly initialMessage?: string
    readonly frontendReplay?: FrontendIngress
    readonly requestedForkContext?: 'full' | 'compact' | 'none'
    readonly effectiveForkContext?: 'full' | 'compact' | 'none'
    readonly sourceContextRevision?: number | null
    readonly compactFork?: {
      readonly attemptId: string
      readonly operationId: string
      readonly pivotTurnGroupId: string
      readonly sourceContextRevision: number
      readonly sourceContextHighWater: number
    }
  }): Promise<Row> {
    return this.#write(() => {
      const replay = input.frontendReplay === undefined
        ? null
        : this.#frontendReplayValue(input.frontendReplay)
      if (replay !== null) return { value: replay as Row, changes: [] }
      if (input.forkContext === 'none'
        && (input.initialPrompt === undefined || input.initialPrompt.length === 0)
        && (input.initialMessage === undefined || input.initialMessage.length === 0)) {
        throw lensError('SUBAGENT_INPUT_REQUIRED', 'A Subagent without forked Context requires initial input.', 422)
      }
      const parent = this.#requireAgent(input.parentAgentId)
      const taskId = stringField(parent, 'task_id')
      const task = this.#requireTask(taskId)
      this.#ensureTaskActive(task)
      this.#ensureProjectActive(this.#requireProject(stringField(task, 'project_id')))
      const parentSession = this.#requireSessionByAgent(input.parentAgentId)
      this.#ensureAggregateSessionActive(this.#requireAggregateSession(stringField(parent, 'session_id')))
      const timestamp = now()
      const created = this.#insertDerivedAgent({
        taskId,
        parentAgentId: input.parentAgentId,
        sourceAgentId: input.parentAgentId,
        name: input.name,
        model: input.model ?? stringField(parent, 'model'),
        modelReasoningEffort: input.modelReasoningEffort ?? stringField(parent, 'model_reasoning_effort'),
        policyPreset: input.policyPreset ?? stringField(parent, 'policy_preset'),
        ...(input.assignmentCapabilityIds === undefined
          ? {}
          : { copyCapabilityIds: input.assignmentCapabilityIds }),
        timestamp
      })
      if (input.forkContext === 'compact') {
        const compact = input.compactFork
        if (compact === undefined) {
          throw lensError('COMPACTION_FAILED', 'Compact Subagent creation requires a Compactor result.', 502)
        }
        if (numberField(parentSession, 'context_revision') !== compact.sourceContextRevision
          || numberField(parentSession, 'context_ordinal_high_water') !== compact.sourceContextHighWater) {
          throw lensError('FORK_SOURCE_CHANGED', 'The Parent Context changed during Compact Fork.', 409)
        }
        const attempt = this.#requireAttempt(compact.attemptId)
        if (stringField(attempt, 'attempt_kind') !== 'compaction'
          || stringField(attempt, 'state') !== 'TERMINAL'
          || nullableField(attempt, 'outcome') !== 'success'
          || nullableField(attempt, 'operation_purpose') !== 'fork'
          || nullableField(attempt, 'operation_id') !== compact.operationId
          || stringField(attempt, 'session_id') !== stringField(parentSession, 'session_id')) {
          throw lensError('MODEL_ATTEMPT_CONFLICT', 'The Compact Fork Attempt is invalid.', 409)
        }
        const output = JSON.parse(stringField(attempt, 'output_json')) as Readonly<Record<string, unknown>>
        if (typeof output.text !== 'string' || output.text.length === 0) {
          throw lensError('COMPACTION_FAILED', 'The Compact Fork summary is empty.', 502)
        }
        const summaryMessageId = createId('message')
        const summaryGroupId = createId('turn')
        this.database.prepare(`
          INSERT INTO messages(
            message_id, agent_id, role, origin, body_text, structured_json, created_at, updated_at
          ) VALUES (?, ?, 'system', 'system', ?, ?, ?, ?)
        `).run(
          summaryMessageId, created.agentId, output.text,
          canonicalJson(this.#compactionMessageMetadata({
            attempt,
            sourceSession: parentSession,
            operationId: compact.operationId,
            purpose: 'fork',
            pivotTurnGroupId: compact.pivotTurnGroupId,
            sourceContextRevision: compact.sourceContextRevision,
            sourceContextHighWater: compact.sourceContextHighWater
          })),
          timestamp, timestamp
        )
        this.database.prepare(`
          INSERT INTO context_turn_groups(
            turn_group_id, session_id, kind, state, created_at, completed_at
          ) VALUES (?, ?, 'compaction', 'COMPLETE', ?, ?)
        `).run(summaryGroupId, created.sessionId, timestamp, timestamp)
        this.database.prepare(`
          INSERT INTO context_items(
            context_item_id, session_id, turn_group_id, turn_group_ordinal, ordinal,
            kind, message_id, visible, created_at
          ) VALUES (?, ?, ?, 1, 1, 'compaction', ?, 1, ?)
        `).run(createId('context'), created.sessionId, summaryGroupId, summaryMessageId, timestamp)
        this.database.prepare(`
          UPDATE agent_sessions SET context_ordinal_high_water = 1, context_revision = 1,
            updated_at = ? WHERE session_id = ?
        `).run(timestamp, created.sessionId)
        const lastGroupId = this.database.prepare(`
          SELECT turn_group_id FROM context_items WHERE session_id = ?
          ORDER BY ordinal DESC LIMIT 1
        `).pluck().get(stringField(parentSession, 'session_id')) as string | undefined
        if (lastGroupId !== undefined) {
          this.#copyContextRange(
            input.parentAgentId,
            stringField(parentSession, 'session_id'),
            created.agentId,
            created.sessionId,
            lastGroupId,
            timestamp,
            compact.pivotTurnGroupId
          )
        }
      } else if (input.forkContext === 'full') {
        const lastGroupId = this.database.prepare(`
          SELECT turn_group_id FROM context_items WHERE session_id = ?
          ORDER BY ordinal DESC LIMIT 1
        `).pluck().get(stringField(parentSession, 'session_id')) as string | undefined
        if (lastGroupId !== undefined) {
          this.#copyContextRange(
            input.parentAgentId,
            stringField(parentSession, 'session_id'),
            created.agentId,
            created.sessionId,
            lastGroupId,
            timestamp
          )
        }
      }
      if (input.initialPrompt !== undefined && input.initialPrompt.length > 0) {
        this.#appendMessageContext({
          agentId: created.agentId,
          sessionId: created.sessionId,
          role: 'system',
          origin: 'system',
          bodyText: input.initialPrompt,
          timestamp
        })
      }
      if (input.initialMessage !== undefined && input.initialMessage.length > 0) {
        this.#enqueueAgentMessage(input.parentAgentId, created.agentId, input.initialMessage, timestamp)
      }
      let run = this.#liveRun(created.sessionId)
      if (run === undefined) {
        const runId = createId('run')
        this.database.prepare(`
          INSERT INTO runs(run_id, session_id, initial_step_pending, status, state, created_at)
          VALUES (?, ?, 1, 'READY', 'READY', ?)
        `).run(runId, created.sessionId, timestamp)
        run = this.#requireRun(runId)
      } else {
        this.database.prepare(`
          UPDATE runs SET initial_step_pending = 1, revision = revision + 1 WHERE run_id = ?
        `).run(stringField(run, 'run_id'))
        run = this.#requireRun(stringField(run, 'run_id'))
      }
      const value = {
        agent: this.#agentSummary(created.agentId),
        session: sessionSummary(this.#requireSession(created.sessionId)),
        run: runSummary(run),
        ...(input.requestedForkContext === undefined ? {} : {
          requested_fork_context: input.requestedForkContext,
          effective_fork_context: input.effectiveForkContext ?? input.forkContext,
          source_context_revision: input.sourceContextRevision ?? null
        })
      }
      if (input.frontendReplay !== undefined) {
        this.#insertFrontendReplay(input.frontendReplay, value, taskId)
      }
      return {
        value,
        changes: [
          entity('agent', created.agentId, taskId, `/api/v1/agents/${created.agentId}`, 0, 'created'),
          entity('run', stringField(run, 'run_id'), created.sessionId, `/api/v1/agents/${created.agentId}/runs`, numberField(run, 'revision'), 'created')
        ],
        collectionKeys: [`task:${taskId}:agents`, `agent:${created.agentId}:runs`]
      }
    })
  }

  async sendSubagentMessage(
    sourceAgentId: string,
    targetAgentId: string,
    message: string,
    frontendReplay?: FrontendIngress
  ): Promise<Row> {
    return this.#write(() => {
      const replay = frontendReplay === undefined ? null : this.#frontendReplayValue(frontendReplay)
      if (replay !== null) return { value: replay as Row, changes: [] }
      const source = this.#requireAgent(sourceAgentId)
      const target = this.#requireAgent(targetAgentId)
      if (stringField(source, 'task_id') !== stringField(target, 'task_id')
        || stringField(source, 'session_id') !== stringField(target, 'session_id')
        || nullableField(target, 'parent_agent_id') === null) {
        throw lensError('SUBAGENT_TARGET_INVALID', 'The target must be a Subagent in the same Task.', 422)
      }
      this.#ensureTaskActive(this.#requireTask(stringField(source, 'task_id')))
      this.#ensureAggregateSessionActive(this.#requireAggregateSession(stringField(source, 'session_id')))
      const created = this.#enqueueAgentMessage(sourceAgentId, targetAgentId, message, now())
      const value = {
        message: messageDocument(this.database.prepare(
          'SELECT * FROM messages WHERE message_id = ?'
        ).get(stringField(created, 'message_id')) as Row),
        pending_message: pendingSummary(this.database.prepare(
          'SELECT * FROM pending_messages WHERE pending_message_id = ?'
        ).get(stringField(created, 'pending_message_id')) as Row),
        run: runSummary(this.#requireRun(stringField(created, 'run_id')))
      }
      if (frontendReplay !== undefined) {
        this.#insertFrontendReplay(frontendReplay, value, stringField(source, 'task_id'))
      }
      return {
        value,
        changes: [
          entity('message', stringField(created, 'message_id'), targetAgentId, `/api/v1/messages/${stringField(created, 'message_id')}`, 0, 'created'),
          entity('pending_message', stringField(created, 'pending_message_id'), stringField(created, 'session_id'), `/api/v1/pending-messages/${stringField(created, 'pending_message_id')}`, 0, 'created')
        ],
        collectionKeys: [`agent:${targetAgentId}:runs`]
      }
    })
  }

  async broadcastSubagentMessage(
    sourceAgentId: string,
    message: string
  ): Promise<readonly Row[]>
  async broadcastSubagentMessage(
    sourceAgentId: string,
    message: string,
    frontendReplay: FrontendIngress
  ): Promise<Row>
  async broadcastSubagentMessage(
    sourceAgentId: string,
    message: string,
    frontendReplay?: FrontendIngress
  ): Promise<readonly Row[] | Row> {
    return this.#write(() => {
      const replay = frontendReplay === undefined ? null : this.#frontendReplayValue(frontendReplay)
      if (replay !== null) return { value: replay as Row, changes: [] }
      const source = this.#requireAgent(sourceAgentId)
      const taskId = stringField(source, 'task_id')
      this.#ensureTaskActive(this.#requireTask(taskId))
      this.#ensureAggregateSessionActive(this.#requireAggregateSession(stringField(source, 'session_id')))
      const parentId = nullableField(source, 'parent_agent_id')
      const targetIds = parentId === null
        ? this.database.prepare(`
            SELECT agent_id FROM agents
            WHERE task_id = ? AND session_id = ? AND parent_agent_id = ? ORDER BY created_seq
          `).pluck().all(taskId, stringField(source, 'session_id'), sourceAgentId) as string[]
        : [
            parentId,
            ...(this.database.prepare(`
              SELECT agent_id FROM agents
              WHERE task_id = ? AND session_id = ? AND parent_agent_id = ? AND agent_id <> ?
              ORDER BY created_seq
            `).pluck().all(taskId, stringField(source, 'session_id'), parentId, sourceAgentId) as string[])
          ]
      const timestamp = now()
      const created = targetIds.map((targetId) => this.#enqueueAgentMessage(sourceAgentId, targetId, message, timestamp))
      const deliveries = created.map((item) => ({
        agent_id: stringField(item, 'agent_id'),
        message_id: stringField(item, 'message_id'),
        pending_message_id: stringField(item, 'pending_message_id')
      }))
      const value: readonly Row[] | Row = frontendReplay === undefined
        ? deliveries
        : { delivered: deliveries.length, targets: deliveries }
      if (frontendReplay !== undefined) this.#insertFrontendReplay(frontendReplay, value, taskId)
      return {
        value,
        changes: created.flatMap((item) => [
          entity('message', stringField(item, 'message_id'), stringField(item, 'agent_id'), `/api/v1/messages/${stringField(item, 'message_id')}`, 0, 'created'),
          entity('pending_message', stringField(item, 'pending_message_id'), stringField(item, 'session_id'), `/api/v1/pending-messages/${stringField(item, 'pending_message_id')}`, 0, 'created')
        ]),
        collectionKeys: targetIds.map((targetId) => `agent:${targetId}:runs`)
      }
    })
  }

  async updateAgentPlan(
    agentId: string,
    plan: readonly Readonly<Record<string, unknown>>[],
    explanation: string | null
  ): Promise<Row> {
    return this.#write(() => {
      const agent = this.#requireAgent(agentId)
      this.#ensureAgentAggregateSessionActive(agent)
      this.#ensureTaskActive(this.#requireTask(stringField(agent, 'task_id')))
      const timestamp = now()
      this.database.prepare(`
        INSERT INTO agent_plans(agent_id, plan_json, explanation, revision, updated_at)
        VALUES (?, ?, ?, 0, ?)
        ON CONFLICT(agent_id) DO UPDATE SET
          plan_json = excluded.plan_json,
          explanation = excluded.explanation,
          revision = agent_plans.revision + 1,
          updated_at = excluded.updated_at
      `).run(agentId, canonicalJson(plan), explanation, timestamp)
      this.database.prepare(`
        UPDATE agents SET revision = revision + 1, updated_at = ? WHERE agent_id = ?
      `).run(timestamp, agentId)
      const saved = this.database.prepare('SELECT * FROM agent_plans WHERE agent_id = ?').get(agentId) as Row
      return {
        value: agentPlanDocument(saved),
        changes: [entity('agent', agentId, stringField(agent, 'task_id'), `/api/v1/agents/${agentId}`, numberField(agent, 'revision') + 1, 'updated')],
        collectionKeys: [`task:${stringField(agent, 'task_id')}:agents`]
      }
    })
  }

  async waitForSubagent(
    sourceAgentId: string,
    targetAgentId: string,
    timeoutMs: number,
    signal: AbortSignal
  ): Promise<Row> {
    const source = this.#requireAgent(sourceAgentId)
    const target = this.#requireAgent(targetAgentId)
    if (stringField(source, 'task_id') !== stringField(target, 'task_id')
      || nullableField(target, 'parent_agent_id') === null) {
      throw lensError('SUBAGENT_TARGET_INVALID', 'The target must be a Subagent in the same Task.', 422)
    }
    this.#ensureTaskActive(this.#requireTask(stringField(source, 'task_id')))
    const sourceSession = this.#requireSessionByAgent(sourceAgentId)
    const deadline = Date.now() + Math.max(1, Math.min(timeoutMs, 120000))
    for (;;) {
      if (signal.aborted) throw new DOMException('The Subagent wait was cancelled.', 'AbortError')
      const message = this.database.prepare(`
        SELECT p.pending_message_id, p.pending_seq, m.message_id, m.body_text, m.created_at
        FROM pending_messages p JOIN messages m ON m.message_id = p.message_id
        WHERE p.session_id = ? AND m.origin_agent_id = ?
        ORDER BY p.pending_seq LIMIT 1
      `).get(stringField(sourceSession, 'session_id'), targetAgentId) as Row | undefined
      if (message !== undefined) {
        return {
          status: 'message',
          target_agent_id: targetAgentId,
          pending_message_id: stringField(message, 'pending_message_id'),
          message_id: stringField(message, 'message_id'),
          pending_seq: numberField(message, 'pending_seq'),
          message: stringField(message, 'body_text'),
          created_at: stringField(message, 'created_at')
        }
      }
      const activeRuns = this.database.prepare(`
        SELECT run_id FROM agent_sessions s JOIN runs r ON r.session_id = s.session_id
        WHERE s.agent_id = ? AND r.state IN ('READY', 'RUNNING', 'WAITING')
        ORDER BY r.created_at, r.run_id
      `).pluck().all(targetAgentId) as string[]
      if (activeRuns.length === 0) {
        return { status: 'completed', target_agent_id: targetAgentId, active_run_ids: [] }
      }
      if (Date.now() >= deadline) {
        throw lensError('CALL_TIMEOUT', 'The Subagent wait timed out.', 408, {
          details: { target_agent_id: targetAgentId }
        })
      }
      await waitForSignal(signal, Math.min(50, Math.max(1, deadline - Date.now())))
    }
  }

  async beginStep(runId: string): Promise<Row> {
    return this.#write(() => {
      const run = this.#requireRun(runId)
      if (stringField(run, 'state') !== 'READY') {
        throw lensError('RUN_TERMINAL', 'The Run is not ready.', 409)
      }
      const sessionId = stringField(run, 'session_id')
      const session = this.#requireSession(sessionId)
      const agent = this.#requireAgent(stringField(session, 'agent_id'))
      const task = this.#requireTask(stringField(agent, 'task_id'))
      const aggregateSessionId = nullableField(agent, 'session_id')
      this.#ensureAgentAggregateSessionActive(agent)
      const pending = this.database.prepare(`
        SELECT * FROM pending_messages WHERE session_id = ? ORDER BY pending_seq
      `).all(sessionId) as Row[]
      const initialPending = numberField(run, 'initial_step_pending') === 1
      const toolPending = numberField(run, 'tool_continuation_pending') === 1
      if (pending.length === 0 && !initialPending && !toolPending) {
        throw lensError('RUN_TERMINAL', 'The Run has no pending work.', 409)
      }
      const timestamp = now()
      const inputMessageIds: string[] = []
      for (const item of pending) {
        const messageId = stringField(item, 'message_id')
        inputMessageIds.push(messageId)
        this.#appendExistingMessageContext(sessionId, messageId, timestamp)
      }
      if (pending.length > 0) {
        this.database.prepare('DELETE FROM pending_messages WHERE session_id = ?').run(sessionId)
        this.database.prepare(`
          UPDATE agent_sessions SET pending_revision = pending_revision + 1, updated_at = ?
          WHERE session_id = ?
        `).run(timestamp, sessionId)
      }
      const goals = [
        ...parseStringArray(stringField(run, 'goal_message_ids_json')),
        ...inputMessageIds
      ]
      const stepOrdinal = (this.database.prepare(
        'SELECT coalesce(max(step_ordinal), 0) FROM steps WHERE run_id = ?'
      ).pluck().get(runId) as number) + 1
      const stepId = createId('step')
      const currentSession = this.#requireSession(sessionId)
      this.database.prepare(`
        INSERT INTO steps(
          step_id, run_id, step_ordinal, status, state, model, model_reasoning_effort,
          input_message_ids_json, goal_message_ids_json, context_revision_at_start,
          context_high_water, created_at
        ) VALUES (?, ?, ?, 'MODEL_STREAMING', 'RUNNING', ?, ?, ?, ?, ?, ?, ?)
      `).run(
        stepId, runId, stepOrdinal, stringField(agent, 'model'),
        stringField(agent, 'model_reasoning_effort'), canonicalJson(inputMessageIds),
        canonicalJson(goals), numberField(currentSession, 'context_revision'),
        numberField(currentSession, 'context_ordinal_high_water'), timestamp
      )
      this.database.prepare(`
        UPDATE runs SET goal_message_ids_json = ?, initial_step_pending = 0,
          tool_continuation_pending = 0, state = 'RUNNING', outcome = NULL,
          started_at = coalesce(started_at, ?), revision = revision + 1
        WHERE run_id = ?
      `).run(canonicalJson(goals), timestamp, runId)
      return {
        value: this.#stepSummary(stepId),
        changes: [
          entity('step', stepId, runId, `/api/v1/runs/${runId}/steps`, 0, 'created'),
          entity('run', runId, sessionId, `/api/v1/agents/${stringField(session, 'agent_id')}/runs`, numberField(run, 'revision') + 1, 'updated'),
          ...pending.map((item) => entity(
            'pending_message', stringField(item, 'pending_message_id'), sessionId,
            `/api/v1/pending-messages/${stringField(item, 'pending_message_id')}`,
            numberField(item, 'revision'), 'deleted',
            {
              project_id: stringField(task, 'project_id'),
              task_id: stringField(agent, 'task_id'),
              ...(aggregateSessionId === null ? {} : { session_id: aggregateSessionId }),
              agent_id: stringField(agent, 'agent_id')
            }
          ))
        ],
        collectionKeys: [`run:${runId}:steps`, `agent:${stringField(session, 'agent_id')}:runs`]
      }
    })
  }

  readyRunForAgent(agentId: string): Row | null {
    const session = this.#requireSessionByAgent(agentId)
    const row = this.database.prepare(`
      SELECT * FROM runs WHERE session_id = ? AND state = 'READY'
    `).get(stringField(session, 'session_id')) as Row | undefined
    return row === undefined ? null : runSummary(row)
  }

  readyAgentIds(projectId?: string): readonly string[] {
    return this.database.prepare(`
      SELECT DISTINCT a.agent_id FROM agents a
      JOIN agent_sessions s ON s.agent_id = a.agent_id
      JOIN runs r ON r.session_id = s.session_id
      JOIN tasks t ON t.task_id = a.task_id
      JOIN sessions aggregate_session ON aggregate_session.session_id = a.session_id
      WHERE r.state = 'READY' AND t.archived_at IS NULL
        AND aggregate_session.archived_at IS NULL
        ${projectId === undefined ? '' : 'AND t.project_id = ?'}
      ORDER BY a.agent_id
    `).pluck().all(...(projectId === undefined ? [] : [projectId])) as string[]
  }

  queuedDirectCallIds(projectId?: string): readonly string[] {
    return this.database.prepare(`
      SELECT c.call_id FROM calls AS c
      JOIN workspaces AS workspace ON workspace.workspace_id = c.workspace_id
      WHERE c.source = 'user' AND c.lifecycle_state = 'QUEUED'
        ${projectId === undefined ? '' : 'AND workspace.project_id = ?'}
      ORDER BY c.created_at, c.call_id
    `).pluck().all(...(projectId === undefined ? [] : [projectId])) as string[]
  }

  agentIdsForWorkspace(workspaceId: string): readonly string[] {
    this.#requireWorkspace(workspaceId)
    return this.database.prepare(`
      SELECT agent_id FROM agents WHERE workspace_id = ? ORDER BY created_seq, agent_id
    `).pluck().all(workspaceId) as string[]
  }

  hasActiveRuntimeObjects(projectId?: string): boolean {
    const projectClause = projectId === undefined ? '' : 'AND t.project_id = ?'
    const parameters = projectId === undefined ? [] : [projectId]
    return this.database.prepare(`
      SELECT 1 FROM (
        SELECT 1
        FROM model_attempts AS attempt
        JOIN agent_sessions AS runtime ON runtime.session_id = attempt.session_id
        JOIN agents AS a ON a.agent_id = runtime.agent_id
        JOIN tasks AS t ON t.task_id = a.task_id
        WHERE attempt.state IN ('PREPARED', 'RUNNING') ${projectClause}
        UNION ALL
        SELECT 1
        FROM runs AS run
        JOIN agent_sessions AS runtime ON runtime.session_id = run.session_id
        JOIN agents AS a ON a.agent_id = runtime.agent_id
        JOIN tasks AS t ON t.task_id = a.task_id
        WHERE run.state IN ('READY', 'RUNNING', 'WAITING') ${projectClause}
        UNION ALL
        SELECT 1
        FROM calls AS c
        LEFT JOIN workspaces AS direct_workspace ON direct_workspace.workspace_id = c.workspace_id
        LEFT JOIN sessions AS direct_session ON direct_session.session_id = c.session_id
        LEFT JOIN steps AS step ON step.step_id = c.step_id
        LEFT JOIN runs AS run ON run.run_id = step.run_id
        LEFT JOIN agent_sessions AS runtime ON runtime.session_id = run.session_id
        LEFT JOIN agents AS a ON a.agent_id = runtime.agent_id
        LEFT JOIN tasks AS t ON t.task_id = a.task_id
        WHERE c.lifecycle_state IN ('WAITING', 'QUEUED', 'RUNNING')
          AND (${projectId === undefined ? '1 = 1' : `COALESCE(
            direct_workspace.project_id, direct_session.project_id, t.project_id
          ) = ?`})
      ) LIMIT 1
    `).get(...parameters, ...parameters, ...parameters) !== undefined
  }

  async withContextPreparationLock<T>(agentId: string, work: () => Promise<T> | T): Promise<T> {
    const session = this.#requireSessionByAgent(agentId)
    return this.#withContextLock(stringField(session, 'session_id'), work)
  }

  async #withContextLock<T>(sessionId: string, work: () => Promise<T> | T): Promise<T> {
    this.#ensureRuntimeSessionActive(sessionId)
    const lock = this.#contextLocks.get(sessionId) ?? new Mutex()
    this.#contextLocks.set(sessionId, lock)
    return lock.runExclusive(work)
  }

  loadedCapabilityDefinitions(agentId: string): readonly CapabilityDefinition[] {
    this.#requireSessionByAgent(agentId)
    const rows = this.database.prepare(`
      SELECT aac.definition_json FROM agent_loaded_capabilities alc
      JOIN agent_assigned_capabilities aac
        ON aac.agent_id = alc.agent_id AND aac.capability_id = alc.capability_id
        AND aac.definition_digest = alc.definition_digest
      WHERE alc.agent_id = ?
      ORDER BY json_extract(aac.catalog_entry_json, '$.kind'), aac.capability_id, aac.definition_version
    `).all(agentId) as Row[]
    return rows.map((row) => parseJsonValue(stringField(row, 'definition_json')) as CapabilityDefinition)
  }

  assignedCapabilityCatalog(agentId: string): readonly CapabilityCatalogEntry[] {
    this.#requireSessionByAgent(agentId)
    const rows = this.database.prepare(`
      SELECT catalog_entry_json FROM agent_assigned_capabilities
      WHERE agent_id = ?
      ORDER BY CASE load_mode WHEN 'eager' THEN 0 ELSE 1 END,
        json_extract(catalog_entry_json, '$.kind'), capability_id, definition_version
    `).all(agentId) as Row[]
    return rows.map((row) => parseJsonValue(stringField(row, 'catalog_entry_json')) as CapabilityCatalogEntry)
  }

  async failStepPreparation(stepId: string, errorCode: string): Promise<void> {
    await this.#write(() => {
      const step = this.#requireStep(stepId)
      if (stringField(step, 'state') !== 'RUNNING') return { value: undefined, changes: [] }
      const active = this.database.prepare(`
        SELECT 1 FROM model_attempts WHERE step_id = ? AND state IN ('PREPARED','RUNNING') LIMIT 1
      `).get(stepId)
      if (active !== undefined) throw lensError('MODEL_ATTEMPT_CONFLICT', 'A ModelAttempt is still active.', 409)
      const run = this.#requireRun(stringField(step, 'run_id'))
      const session = this.#requireSession(stringField(run, 'session_id'))
      const agentId = stringField(session, 'agent_id')
      this.#ensureAgentAggregateSessionActive(this.#requireAgent(agentId))
      const timestamp = now()
      this.database.prepare(`
        UPDATE steps SET state = 'TERMINAL', outcome = 'failed', stream_closed = 1,
          stream_closed_at = coalesce(stream_closed_at, ?), ended_at = ?, error_code = ?, revision = revision + 1
        WHERE step_id = ?
      `).run(timestamp, timestamp, errorCode, stepId)
      this.database.prepare(`
        UPDATE runs SET state = 'TERMINAL', outcome = 'failed', ended_at = ?, error_code = ?, revision = revision + 1 WHERE run_id = ?
      `).run(timestamp, errorCode, stringField(run, 'run_id'))
      const pendingRun = this.#ensurePendingRun(stringField(session, 'session_id'), timestamp)
      return {
        value: undefined,
        changes: [
          entity('step', stepId, stringField(run, 'run_id'), `/api/v1/runs/${stringField(run, 'run_id')}/steps`, numberField(step, 'revision') + 1, 'updated'),
          entity('run', stringField(run, 'run_id'), stringField(session, 'session_id'), `/api/v1/agents/${agentId}/runs`, numberField(run, 'revision') + 1, 'updated'),
          ...(pendingRun === null ? [] : [entity(
            'run', stringField(pendingRun, 'run_id'), stringField(session, 'session_id'),
            `/api/v1/agents/${agentId}/runs`, 0, 'created'
          )])
        ]
      }
    })
  }

  contextBuildSource(agentId: string, options?: ContextBuildSourceOptions): {
    readonly sessionId: string
    readonly contextRevision: number
    readonly contextHighWater: number
    readonly workContextRevision: number
    readonly workContextDigest: string
    readonly workContextSourceDigest: string
    readonly requestContextFrameDigest: string
    readonly preflightTokenEstimate: Readonly<Record<string, unknown>>
    readonly postProjectionTokenEstimate: Readonly<Record<string, unknown>> | null
    readonly messages: readonly { readonly role: string; readonly text: string }[]
    readonly providerNeutralSegments: readonly Row[]
    readonly projectionDecisions: readonly ProjectionDecision[]
    readonly budgetPlan: Readonly<Record<string, unknown>>
    readonly projectionDigest: string
    readonly sourceViewDigest: string
    readonly executive: ExecutiveSourceSnapshot
    readonly contextSource: {
      readonly id: string
      readonly version: string
      readonly input_digest: string
      readonly output_digest: string
      readonly source_map_digest: string
    }
  } {
    const session = this.#requireSessionByAgent(agentId)
    const sessionId = stringField(session, 'session_id')
    const configDigest = options?.configDigest
      ?? 'sha256:0000000000000000000000000000000000000000000000000000000000000000'
    const registryDigest = options?.registryDigest
      ?? 'sha256:0000000000000000000000000000000000000000000000000000000000000000'
    const preview = this.contextPreview(
      agentId,
      numberField(session, 'context_revision'),
      configDigest,
      registryDigest,
      options?.settings,
      [],
      true
    )
    const segments = preview.provider_neutral_segments as readonly Row[]
    const messages = segments.map((segment) => ({
      role: stringField(segment, 'role'),
      text: stringField(segment, 'text')
    }))
    const contextSource = {
      ...(preview.context_source as Readonly<Record<string, unknown>>),
      source_map_digest: digestJson(preview.context_source_map)
    } as {
      readonly id: string
      readonly version: string
      readonly input_digest: string
      readonly output_digest: string
      readonly source_map_digest: string
    }
    const executive = this.#executiveSourceSnapshot(agentId, sessionId)
    return {
      sessionId,
      contextRevision: numberField(session, 'context_revision'),
      contextHighWater: numberField(session, 'context_ordinal_high_water'),
      workContextRevision: numberField(preview, 'work_context_revision'),
      workContextDigest: stringField(preview, 'work_context_digest'),
      workContextSourceDigest: stringField(preview, 'work_context_source_digest'),
      requestContextFrameDigest: stringField(preview, 'request_context_frame_digest'),
      preflightTokenEstimate: parseJsonValue(stringField(preview, 'preflight_token_estimate_json')) as Readonly<Record<string, unknown>>,
      postProjectionTokenEstimate: preview.post_projection_token_estimate === null
        ? null
        : parseJsonValue(stringField(preview, 'post_projection_token_estimate_json')) as Readonly<Record<string, unknown>>,
      messages,
      providerNeutralSegments: segments,
      projectionDecisions: preview.projection_decisions as readonly ProjectionDecision[],
      budgetPlan: preview.budget_plan as Readonly<Record<string, unknown>>,
      executive,
      contextSource,
      sourceViewDigest: digestJson({
        version: 'context-source-view-v1',
        context_revision: numberField(session, 'context_revision'),
        context_high_water: numberField(session, 'context_ordinal_high_water'),
        pending_seq_high_water: numberField(session, 'pending_seq_high_water'),
        config_digest: configDigest,
        registry_digest: registryDigest,
        full_context_source_digest: contextSource.output_digest,
        work_context_revision: preview.work_context_revision,
        work_context_digest: preview.work_context_digest,
        work_context_source_digest: preview.work_context_source_digest,
        request_context_frame_digest: preview.request_context_frame_digest,
        context_source: preview.context_source,
        context_source_map: preview.context_source_map
      }),
      projectionDigest: digestJson({
        segments: segments.map((segment) => ({
          unit_id: stringField(segment, 'unit_id'),
          text: stringField(segment, 'text'),
          fact_digest: stringField(segment, 'fact_digest'),
          projection: segment.projection ?? null
        })),
        decisions: preview.projection_decisions,
        context_source: preview.context_source,
        context_source_map: preview.context_source_map,
        work_context_revision: preview.work_context_revision,
        work_context_digest: preview.work_context_digest,
        request_context_frame_digest: preview.request_context_frame_digest,
        config_digest: configDigest,
        registry_digest: registryDigest
      })
    }
  }

  #executiveSourceSnapshot(agentId: string, sessionId: string): ExecutiveSourceSnapshot {
    const attemptEvidence = (this.database.prepare(`
      SELECT * FROM model_attempts
      WHERE session_id = ? AND state = 'TERMINAL'
      ORDER BY created_at, attempt_id
    `).all(sessionId) as Row[]).map((attempt) => {
      const attemptId = stringField(attempt, 'attempt_id')
      const summary = attemptSummary(attempt)
      const sourceDigest = digestJson({ version: 'model-attempt-evidence-source-v1', summary })
      return {
        id: `model-attempt:${attemptId}`,
        kind: 'ModelAttempt' as const,
        source: {
          id: attemptId,
          ids: [attemptId],
          version: String(numberField(attempt, 'revision')),
          digest: sourceDigest
        },
        outcomeUnknown: nullableField(attempt, 'outcome') === 'interrupted',
        digest: digestJson({ version: 'model-attempt-evidence-v1', source_digest: sourceDigest })
      }
    })
    const projectEvidence = (this.database.prepare(`
      SELECT c.*, re.result_id AS receipt_result_id
      FROM calls c
      JOIN steps st ON st.step_id = c.step_id
      JOIN runs ru ON ru.run_id = st.run_id
      JOIN results re ON re.call_id = c.call_id
      WHERE ru.session_id = ?
        AND c.lifecycle_state = 'TERMINAL'
        AND c.effect_scope IN ('workspace_write','full')
      ORDER BY c.created_at, c.call_id
    `).all(sessionId) as Row[]).map((call) => {
      const callId = stringField(call, 'call_id')
      const resultId = stringField(call, 'receipt_result_id')
      const result = this.resultDocument(resultId)
      const sourceIds = [callId, resultId, ...((result.artifact_ids as readonly string[] | undefined) ?? [])]
      const sourceDigest = digestJson({
        version: 'project-receipt-source-v1',
        call: callSummary(call),
        result
      })
      return {
        id: `project-receipt:${resultId}`,
        kind: 'ProjectReceipt' as const,
        source: {
          id: resultId,
          ids: sourceIds,
          version: String(numberField(call, 'revision')),
          digest: sourceDigest
        },
        outcomeUnknown: numberField(call, 'outcome_unknown') === 1,
        digest: digestJson({ version: 'project-receipt-v1', source_digest: sourceDigest })
      }
    })
    const subagents = (this.database.prepare(`
      SELECT * FROM agents WHERE parent_agent_id = ? ORDER BY created_seq, agent_id
    `).all(agentId) as Row[]).map((agent) => {
      const childAgentId = stringField(agent, 'agent_id')
      const activeRuns = this.database.prepare(`
        SELECT r.* FROM runs r
        JOIN agent_sessions s ON s.session_id = r.session_id
        WHERE s.agent_id = ? AND r.state IN ('READY','RUNNING','WAITING')
        ORDER BY r.created_at, r.run_id
      `).all(childAgentId) as Row[]
      const activeRunIds = activeRuns.map((run) => stringField(run, 'run_id'))
      const sourceDigest = digestJson({
        version: 'subagent-barrier-source-v1',
        agent: {
          agent_id: childAgentId,
          parent_agent_id: nullableField(agent, 'parent_agent_id'),
          revision: numberField(agent, 'revision')
        },
        active_runs: activeRuns.map(runSummary)
      })
      return {
        agentId: childAgentId,
        activeRunIds,
        source: {
          id: childAgentId,
          ids: [childAgentId, ...activeRunIds],
          version: String(numberField(agent, 'revision')),
          digest: sourceDigest
        },
        digest: digestJson({ version: 'subagent-barrier-member-v1', source_digest: sourceDigest })
      }
    })
    const previousProgress = this.#previousExecutiveProgress(sessionId)
    return {
      supplementalEvidence: [...attemptEvidence, ...projectEvidence],
      subagents,
      previousProgress
    }
  }

  #previousExecutiveProgress(sessionId: string): ExecutiveSourceSnapshot['previousProgress'] {
    const metadataJson = this.database.prepare(`
      SELECT preparation_metadata_json FROM model_attempts
      WHERE session_id = ? AND preparation_metadata_json IS NOT NULL
      ORDER BY created_at DESC, attempt_id DESC LIMIT 1
    `).pluck().get(sessionId) as string | undefined
    if (metadataJson === undefined) return null
    const metadata = parseJsonValue(metadataJson)
    if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) return null
    const executive = (metadata as Readonly<Record<string, unknown>>).executive
    if (typeof executive !== 'object' || executive === null || Array.isArray(executive)) return null
    const fields = executive as Readonly<Record<string, unknown>>
    if (typeof fields.evidence_set_digest !== 'string'
      || !Number.isSafeInteger(fields.zero_gain_streak)
      || Number(fields.zero_gain_streak) < 0) return null
    return {
      evidenceSetDigest: fields.evidence_set_digest,
      zeroGainStreak: Number(fields.zero_gain_streak)
    }
  }

  #compactionMessageMetadata(input: {
    readonly attempt: Row
    readonly sourceSession: Row
    readonly operationId: string
    readonly purpose: 'manual' | 'automatic' | 'reactive' | 'fork'
    readonly pivotTurnGroupId: string
    readonly sourceContextRevision: number
    readonly sourceContextHighWater: number
  }): Readonly<Record<string, unknown>> {
    const sessionId = stringField(input.sourceSession, 'session_id')
    const pivot = this.#requireCompleteGroup(input.pivotTurnGroupId, sessionId)
    const pivotFirstOrdinal = this.database.prepare(`
      SELECT min(ordinal) FROM context_items WHERE turn_group_id = ?
    `).pluck().get(input.pivotTurnGroupId) as number
    const boundary = this.#compactionBoundary(sessionId)
    const summarizedFirstOrdinal = boundary === 0 ? 1 : boundary
    const summarizedLastOrdinal = pivotFirstOrdinal - 1
    const rangeGroups = (firstOrdinal: number, lastOrdinal: number): readonly string[] => {
      if (lastOrdinal < firstOrdinal) return []
      return (this.database.prepare(`
        SELECT turn_group_id FROM context_items
        WHERE session_id = ? AND ordinal BETWEEN ? AND ?
        GROUP BY turn_group_id ORDER BY min(ordinal), turn_group_id
      `).pluck().all(sessionId, firstOrdinal, lastOrdinal) as string[])
    }
    const metadataValue = parseJsonValue(stringField(input.attempt, 'preparation_metadata_json'))
    const preparationMetadata = typeof metadataValue === 'object'
      && metadataValue !== null
      && !Array.isArray(metadataValue)
      ? metadataValue as Readonly<Record<string, unknown>>
      : {}
    const modelReference = stringField(input.attempt, 'model_reference')
    const promptPrefixManifest = parseJsonValue(stringField(input.attempt, 'prompt_prefix_manifest_json'))
    void pivot
    return {
      kind: 'compaction',
      format_version: 1,
      trigger_reason: input.purpose,
      operation_id: input.operationId,
      attempt_id: stringField(input.attempt, 'attempt_id'),
      source_session_id: sessionId,
      source_context_revision: input.sourceContextRevision,
      source_context_high_water: input.sourceContextHighWater,
      pivot_turn_group_id: input.pivotTurnGroupId,
      summarized_range: {
        first_ordinal: summarizedFirstOrdinal,
        last_ordinal: summarizedLastOrdinal,
        turn_group_ids: rangeGroups(summarizedFirstOrdinal, summarizedLastOrdinal)
      },
      preserved_range: {
        first_ordinal: pivotFirstOrdinal,
        last_ordinal: input.sourceContextHighWater,
        turn_group_ids: rangeGroups(pivotFirstOrdinal, input.sourceContextHighWater)
      },
      context_source: preparationMetadata.context_source ?? null,
      context_projection_digest: stringField(input.attempt, 'context_projection_digest'),
      context_budget_plan_digest: preparationMetadata.context_budget_plan_digest ?? null,
      tokenizer_id: 'universal-tel',
      prompt_prefix_manifest_digest: digestJson(promptPrefixManifest),
      provider_id: modelReference.slice(0, modelReference.indexOf('/')),
      model_reference: modelReference,
      config_digest: preparationMetadata.config_digest ?? null,
      source_digest: nullableField(input.attempt, 'source_digest'),
      profile_id: nullableField(input.attempt, 'profile_id'),
      profile_version: nullableNumber(input.attempt, 'profile_version'),
      profile_digest: nullableField(input.attempt, 'profile_digest'),
      provider_request_digest: nullableField(input.attempt, 'provider_request_digest'),
      preparation_digest: nullableField(input.attempt, 'preparation_digest')
    }
  }

  async prepareAgentAttempt(input: {
    readonly stepId: string
    readonly model: string
    readonly modelReasoningEffort: string
    readonly reason: 'initial' | 'provider_retry' | 'fallback' | 'reactive_compaction'
    readonly inputDigest: string
    readonly projectionDigest: string
    readonly configDigest: string
    readonly workContextRevision: number
    readonly workContextDigest: string
    readonly requestContextFrameDigest: string
    readonly tokenEstimate: Readonly<Record<string, unknown>>
    readonly contextBudgetPlan: Readonly<Record<string, unknown>>
    readonly providerCache: Readonly<Record<string, unknown>>
    readonly preparation: AttemptPreparation
    readonly sourceAttemptId?: string
    readonly promptPrefixManifest: readonly Readonly<Record<string, unknown>>[]
  }): Promise<Row> {
    return this.#write(() => {
      const step = this.#requireStep(input.stepId)
      if (stringField(step, 'state') !== 'RUNNING') {
        throw lensError('MODEL_ATTEMPT_CONFLICT', 'The Step is not accepting a ModelAttempt.', 409)
      }
      const active = this.database.prepare(`
        SELECT 1 FROM model_attempts WHERE step_id = ? AND state IN ('PREPARED','RUNNING')
      `).get(input.stepId)
      if (active !== undefined) throw lensError('MODEL_ATTEMPT_CONFLICT', 'A ModelAttempt is already active.', 409)
      const run = this.#requireRun(stringField(step, 'run_id'))
      const session = this.#requireSession(stringField(run, 'session_id'))
      const agentId = stringField(session, 'agent_id')
      this.#ensureAgentAggregateSessionActive(this.#requireAgent(agentId))
      const copiesSourceView = input.reason === 'provider_retry' || input.reason === 'fallback'
      const copiesFrozenRequest = input.reason === 'provider_retry'
      let sourceAttempt: Row | undefined
      let manifest: Row[]
      if (copiesSourceView) {
        if (input.sourceAttemptId === undefined) {
          throw lensError('MODEL_ATTEMPT_CONFLICT', 'A retry source ModelAttempt is required.', 409)
        }
        sourceAttempt = this.#requireAttempt(input.sourceAttemptId)
        const call = this.database.prepare('SELECT 1 FROM calls WHERE attempt_id = ? LIMIT 1').get(input.sourceAttemptId)
        if (stringField(sourceAttempt, 'attempt_kind') !== 'agent'
          || nullableField(sourceAttempt, 'step_id') !== input.stepId
          || stringField(sourceAttempt, 'state') !== 'TERMINAL'
          || nullableField(sourceAttempt, 'outcome') !== 'failed'
          || sourceAttempt.content_started_at !== null
          || call !== undefined) {
          throw lensError('MODEL_ATTEMPT_CONFLICT', 'The source ModelAttempt cannot be retried.', 409)
        }
        manifest = this.database.prepare(`
          SELECT schema_ordinal, capability_id, definition_digest, definition_json
          FROM attempt_capability_schemas WHERE attempt_id = ? ORDER BY schema_ordinal
        `).all(input.sourceAttemptId) as Row[]
      } else {
        manifest = this.database.prepare(`
          SELECT aac.* FROM agent_loaded_capabilities alc
          JOIN agent_assigned_capabilities aac
            ON aac.agent_id = alc.agent_id AND aac.capability_id = alc.capability_id
            AND aac.definition_digest = alc.definition_digest
          WHERE alc.agent_id = ?
          ORDER BY json_extract(aac.catalog_entry_json, '$.kind'), aac.capability_id, aac.definition_version
        `).all(agentId) as Row[]
      }
      if (!manifest.some((row) => stringField(row, 'capability_id') === 'capability_search')) {
        throw lensError('CAPABILITY_NOT_LOADED', 'capability_search must be loaded.', 422)
      }
      if (!isModelReference(input.model)) {
        throw lensError('CONFIG_INVALID', 'The model reference is invalid.', 422)
      }
      const attemptId = createId('attempt')
      const attemptOrdinal = numberField(step, 'attempt_ordinal_high_water') + 1
      const schemaManifestDigest = sourceAttempt === undefined
        ? digestJson(manifest.map((row) => ({
            capability_id: stringField(row, 'capability_id'),
            definition_digest: stringField(row, 'definition_digest')
          })))
        : stringField(sourceAttempt, 'schema_manifest_digest')
      const contextRevision = sourceAttempt === undefined
        ? numberField(session, 'context_revision')
        : numberField(sourceAttempt, 'context_revision')
      const contextHighWater = sourceAttempt === undefined
        ? numberField(session, 'context_ordinal_high_water')
        : numberField(sourceAttempt, 'context_high_water')
      const workContextRevision = sourceAttempt === undefined
        ? input.workContextRevision
        : numberField(sourceAttempt, 'work_context_revision')
      const workContextDigest = sourceAttempt === undefined
        ? input.workContextDigest
        : stringField(sourceAttempt, 'work_context_digest')
      const requestContextFrameDigest = sourceAttempt === undefined
        ? input.requestContextFrameDigest
        : stringField(sourceAttempt, 'request_context_frame_digest')
      const tokenEstimate = sourceAttempt === undefined
        ? input.tokenEstimate
        : parseJsonValue(stringField(sourceAttempt, 'token_estimate_json')) as Readonly<Record<string, unknown>>
      const inputDigest = copiesFrozenRequest && sourceAttempt !== undefined
        ? stringField(sourceAttempt, 'input_digest')
        : input.inputDigest
      const projectionDigest = copiesFrozenRequest && sourceAttempt !== undefined
        ? stringField(sourceAttempt, 'context_projection_digest')
        : input.projectionDigest
      const contextBudgetPlanJson = copiesFrozenRequest && sourceAttempt !== undefined
        ? stringField(sourceAttempt, 'context_budget_plan_json')
        : canonicalJson(input.contextBudgetPlan)
      const promptPrefixManifestJson = copiesFrozenRequest && sourceAttempt !== undefined
        ? stringField(sourceAttempt, 'prompt_prefix_manifest_json')
        : canonicalJson(input.promptPrefixManifest)
      const providerCacheJson = copiesFrozenRequest && sourceAttempt !== undefined
        ? nullableField(sourceAttempt, 'provider_cache_json')
        : canonicalJson(input.providerCache)
      const preparation = copiesFrozenRequest && sourceAttempt !== undefined
        ? preparationFromRow(sourceAttempt)
        : input.preparation
      if (input.reason === 'fallback' && sourceAttempt !== undefined
        && preparation.sourceDigest !== stringField(sourceAttempt, 'source_digest')) {
        throw lensError('MODEL_ATTEMPT_CONFLICT', 'Fallback must preserve the frozen source digest.', 409)
      }
      const timestamp = now()
      this.database.prepare(`
        UPDATE steps SET attempt_ordinal_high_water = ?, revision = revision + 1 WHERE step_id = ?
      `).run(attemptOrdinal, input.stepId)
      this.database.prepare(`
        INSERT INTO model_attempts(
          attempt_id, attempt_kind, session_id, step_id, attempt_ordinal, status, state,
          reason, model_reference, model_reasoning_effort, context_revision,
          context_high_water, work_context_revision, work_context_digest,
          request_context_frame_digest, token_estimate_json,
          source_digest, profile_id, profile_version, profile_digest,
          input_digest, provider_request_digest, preparation_digest, context_projection_digest,
          context_budget_plan_json, preparation_metadata_json, schema_manifest_digest, tool_order_digest,
          prompt_prefix_manifest_json, provider_cache_json, created_at
        ) VALUES (?, 'agent', ?, ?, ?, 'PREPARED', 'PREPARED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        attemptId,
        stringField(session, 'session_id'),
        input.stepId,
        attemptOrdinal,
        input.reason,
        input.model,
        input.modelReasoningEffort,
        contextRevision,
        contextHighWater,
        workContextRevision,
        workContextDigest,
        requestContextFrameDigest,
        canonicalJson(tokenEstimate),
        preparation.sourceDigest,
        preparation.profileId,
        preparation.profileVersion,
        preparation.profileDigest,
        inputDigest,
        preparation.providerRequestDigest,
        preparation.preparationDigest,
        projectionDigest,
        contextBudgetPlanJson,
        canonicalJson(preparation.metadata),
        schemaManifestDigest,
        preparation.toolOrderDigest,
        promptPrefixManifestJson,
        providerCacheJson,
        timestamp
      )
      manifest.forEach((row, index) => {
        this.database.prepare(`
          INSERT INTO attempt_capability_schemas(
            attempt_id, schema_ordinal, capability_id, definition_digest, definition_json
          ) VALUES (?, ?, ?, ?, ?)
        `).run(
          attemptId,
          index + 1,
          stringField(row, 'capability_id'),
          stringField(row, 'definition_digest'),
          stringField(row, 'definition_json')
        )
      })
      return {
        value: {
          ...attemptSummary(this.#requireAttempt(attemptId)),
          schema_entries: manifest.map((row) => parseJsonValue(stringField(row, 'definition_json'))),
          agent_id: agentId
        },
        changes: [entity('model_attempt', attemptId, input.stepId, `/api/v1/model-attempts/${attemptId}`, 0, 'created')],
        collectionKeys: [`step:${input.stepId}:attempts`, `agent:${agentId}:model-attempts`]
      }
    })
  }

  async failAgentAttemptForRetry(attemptId: string, errorCode: string): Promise<Row> {
    return this.#write(() => {
      const attempt = this.#requireAttempt(attemptId)
      if (stringField(attempt, 'attempt_kind') !== 'agent'
        || !['PREPARED', 'RUNNING'].includes(stringField(attempt, 'state'))
        || attempt.content_started_at !== null
        || this.database.prepare('SELECT 1 FROM calls WHERE attempt_id = ? LIMIT 1').get(attemptId) !== undefined) {
        throw lensError('MODEL_ATTEMPT_CONFLICT', 'The ModelAttempt cannot be retried.', 409)
      }
      const stepId = stringField(attempt, 'step_id')
      const session = this.#requireSession(stringField(attempt, 'session_id'))
      const agentId = stringField(session, 'agent_id')
      this.#ensureAgentAggregateSessionActive(this.#requireAgent(agentId))
      const timestamp = now()
      this.database.prepare(`
        UPDATE model_attempts SET state = 'TERMINAL', outcome = 'failed', ended_at = ?, error_code = ?, revision = revision + 1
        WHERE attempt_id = ?
      `).run(timestamp, errorCode, attemptId)
      return {
        value: attemptSummary(this.#requireAttempt(attemptId)),
        changes: [entity(
          'model_attempt', attemptId, stepId, `/api/v1/model-attempts/${attemptId}`,
          numberField(attempt, 'revision') + 1, 'updated'
        )],
        collectionKeys: [`step:${stepId}:attempts`, `agent:${agentId}:model-attempts`]
      }
    })
  }

  async startModelAttempt(attemptId: string, expectedRevision: number): Promise<Row> {
    return this.#write(() => {
      const attempt = this.#requireAttempt(attemptId)
      this.#ensureRuntimeSessionActive(stringField(attempt, 'session_id'))
      this.#expectRevision(attempt, expectedRevision)
      if (stringField(attempt, 'state') !== 'PREPARED') {
        throw lensError('MODEL_ATTEMPT_CONFLICT', 'The ModelAttempt is not prepared.', 409)
      }
      this.database.prepare(`
        UPDATE model_attempts SET state = 'RUNNING', outcome = NULL, started_at = ?, revision = revision + 1 WHERE attempt_id = ?
      `).run(now(), attemptId)
      return {
        value: attemptSummary(this.#requireAttempt(attemptId)),
        changes: [entity('model_attempt', attemptId, nullableField(attempt, 'step_id'), `/api/v1/model-attempts/${attemptId}`, expectedRevision + 1, 'updated')]
      }
    })
  }

  async markAttemptContentStarted(attemptId: string): Promise<void> {
    await this.#write(() => {
      const attempt = this.#requireAttempt(attemptId)
      this.#ensureRuntimeSessionActive(stringField(attempt, 'session_id'))
      if (stringField(attempt, 'state') !== 'RUNNING') {
        throw lensError('MODEL_ATTEMPT_CONFLICT', 'The ModelAttempt is not streaming.', 409)
      }
      if (attempt.content_started_at !== null) return { value: undefined, changes: [] }
      this.database.prepare(`
        UPDATE model_attempts SET content_started_at = ?, revision = revision + 1 WHERE attempt_id = ?
      `).run(now(), attemptId)
      return {
        value: undefined,
        changes: [entity('model_attempt', attemptId, nullableField(attempt, 'step_id'), `/api/v1/model-attempts/${attemptId}`, numberField(attempt, 'revision') + 1, 'updated')]
      }
    })
  }

  async createStreamCall(input: {
    readonly attemptId: string
    readonly providerCallId: string
    readonly toolOrdinal: number
    readonly requestedCapability: string
    readonly capabilityId: string | null
    readonly definitionDigest: string | null
    readonly arguments: Readonly<Record<string, unknown>> | null
    readonly policyValue: string | null
    readonly effectScope: string | null
    readonly concurrency: ConcurrencyAnalysis
    readonly initialState: 'QUEUED' | 'WAITING_USER' | 'WAITING_REVIEW'
    readonly errorCode: string | null
    readonly parentCallId?: string | null
    readonly userPrompt?: Readonly<Record<string, unknown>> | null
  }): Promise<Row> {
    return this.#write(() => {
      const attempt = this.#requireAttempt(input.attemptId)
      this.#ensureRuntimeSessionActive(stringField(attempt, 'session_id'))
      if (stringField(attempt, 'state') !== 'RUNNING' || stringField(attempt, 'attempt_kind') !== 'agent') {
        throw lensError('MODEL_ATTEMPT_CONFLICT', 'The ModelAttempt is not active.', 409)
      }
      if (numberField(attempt, 'call_ordinal_high_water') + 1 !== input.toolOrdinal) {
        throw lensError('MODEL_TOOL_BLOCK_INVALID', 'Tool ordinal is not continuous.', 422)
      }
      if (Buffer.byteLength(input.providerCallId) > 4096 || containsAsciiControl(input.providerCallId)) {
        throw lensError('MODEL_TOOL_BLOCK_INVALID', 'Provider Call ID is invalid.', 422)
      }
      const stepId = stringField(attempt, 'step_id')
      const parentCallId = input.parentCallId ?? null
      if (parentCallId !== null) {
        const parent = this.database.prepare(
          `SELECT attempt_id, step_id, requested_capability, capability_id, parent_call_id,
            lifecycle_state, outcome, error_code FROM calls WHERE call_id = ?`
        ).get(parentCallId) as Row | undefined
        if (parent === undefined
          || nullableField(parent, 'attempt_id') !== input.attemptId
          || nullableField(parent, 'step_id') !== stepId
          || stringField(parent, 'requested_capability') !== 'programmatic_tool_run'
          || nullableField(parent, 'capability_id') !== 'programmatic_tool_run'
          || nullableField(parent, 'parent_call_id') !== null
          || stringField(parent, 'lifecycle_state') !== 'RUNNING'
          || nullableField(parent, 'outcome') !== null
          || nullableField(parent, 'error_code') !== null) {
          throw lensError('CALL_STATE_CONFLICT', 'The nested Call parent is invalid.', 409)
        }
      }
      const open = this.database.prepare(`
        SELECT * FROM call_partitions WHERE attempt_id = ? AND is_closed = 0 ORDER BY partition_ordinal DESC LIMIT 1
      `).get(input.attemptId) as Row | undefined
      const openCalls = open === undefined ? [] : this.database.prepare(`
        SELECT concurrency_json FROM calls WHERE partition_id = ? ORDER BY call_ordinal
      `).pluck().all(stringField(open, 'partition_id')) as string[]
      const compatible = input.concurrency.safe && open !== undefined && stringField(open, 'kind') === 'parallel'
        && openCalls.every((json) => !concurrencyConflict(
          JSON.parse(json) as ConcurrencyAnalysis,
          input.concurrency
        ))
      let partitionId: string
      let partitionOrdinal: number
      let partitionKind: 'parallel' | 'serial'
      if (compatible) {
        partitionId = stringField(open, 'partition_id')
        partitionOrdinal = numberField(open, 'partition_ordinal')
        partitionKind = 'parallel'
      } else {
        if (open !== undefined) {
          this.database.prepare('UPDATE call_partitions SET is_closed = 1 WHERE partition_id = ?').run(stringField(open, 'partition_id'))
          const unfinished = this.database.prepare(`
            SELECT 1 FROM calls WHERE partition_id = ? AND lifecycle_state <> 'TERMINAL' LIMIT 1
          `).get(stringField(open, 'partition_id'))
          if (unfinished === undefined) {
            this.database.prepare(`
              UPDATE call_partitions SET completed_at = ? WHERE partition_id = ?
            `).run(now(), stringField(open, 'partition_id'))
          }
        }
        partitionId = createId('partition')
        partitionOrdinal = numberField(attempt, 'partition_ordinal_high_water') + 1
        partitionKind = input.concurrency.safe ? 'parallel' : 'serial'
        this.database.prepare(`
          INSERT INTO call_partitions(
            partition_id, step_id, attempt_id, partition_ordinal, kind, is_closed, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          partitionId, stepId, input.attemptId, partitionOrdinal, partitionKind,
          partitionKind === 'serial' ? 1 : 0, now()
        )
        this.database.prepare(`
          UPDATE model_attempts SET partition_ordinal_high_water = ? WHERE attempt_id = ?
        `).run(partitionOrdinal, input.attemptId)
      }
      const callId = createId('call')
      const timestamp = now()
      const lifecycle = canonicalCallAdmission(input.initialState)
      this.database.prepare(`
        INSERT INTO calls(
          call_id, step_id, attempt_id, partition_id, call_ordinal, provider_call_id,
          source, requested_capability, capability_id, capability_definition_digest,
          arguments_json, policy_value, effect_scope, concurrency_json, state, lifecycle_state,
          wait_reason, error_code, created_at,
          parent_call_id
          , user_prompt_json
        ) VALUES (?, ?, ?, ?, ?, ?, 'llm', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        callId, stepId, input.attemptId, partitionId, input.toolOrdinal, input.providerCallId,
        input.requestedCapability, input.capabilityId, input.definitionDigest,
        input.arguments === null ? null : canonicalJson(input.arguments), input.policyValue,
        input.effectScope, canonicalJson(input.concurrency), input.initialState,
        lifecycle.state, lifecycle.waitReason, input.errorCode, timestamp,
        parentCallId,
        input.userPrompt === undefined || input.userPrompt === null ? null : canonicalJson(input.userPrompt)
      )
      this.database.prepare(`
        INSERT INTO attempt_tool_ordinals(
          attempt_id, tool_ordinal, provider_call_id, disposition, call_id, created_at
        ) VALUES (?, ?, ?, 'call', ?, ?)
      `).run(input.attemptId, input.toolOrdinal, input.providerCallId, callId, timestamp)
      this.database.prepare(`
        UPDATE model_attempts SET call_ordinal_high_water = ?, revision = revision + 1 WHERE attempt_id = ?
      `).run(input.toolOrdinal, input.attemptId)
      const row = this.database.prepare(`
        SELECT c.*, p.partition_ordinal, p.kind AS partition_kind FROM calls c
        JOIN call_partitions p ON p.partition_id = c.partition_id WHERE c.call_id = ?
      `).get(callId) as Row
      return {
        value: callSummary(row),
        changes: [
          entity('partition', partitionId, stepId, `/api/v1/steps/${stepId}/partitions`, null, compatible ? 'updated' : 'created'),
          entity('call', callId, stepId, `/api/v1/calls/${callId}`, 0, 'created')
        ],
        collectionKeys: [`step:${stepId}:partitions`, `step:${stepId}:calls`, 'calls']
      }
    })
  }

  async recordIncompleteToolOrdinal(input: {
    readonly attemptId: string
    readonly providerCallId: string
    readonly toolOrdinal: number
  }): Promise<void> {
    await this.#write(() => {
      const attempt = this.#requireAttempt(input.attemptId)
      this.#ensureRuntimeSessionActive(stringField(attempt, 'session_id'))
      if (stringField(attempt, 'state') !== 'RUNNING'
        || stringField(attempt, 'attempt_kind') !== 'agent') {
        throw lensError('MODEL_ATTEMPT_CONFLICT', 'The ModelAttempt is not active.', 409)
      }
      if (numberField(attempt, 'call_ordinal_high_water') + 1 !== input.toolOrdinal) {
        throw lensError('MODEL_TOOL_BLOCK_INVALID', 'Tool ordinal is not continuous.', 422)
      }
      if (Buffer.byteLength(input.providerCallId) > 4096 || containsAsciiControl(input.providerCallId)) {
        throw lensError('MODEL_TOOL_BLOCK_INVALID', 'Provider Call ID is invalid.', 422)
      }
      const timestamp = now()
      this.database.prepare(`
        INSERT INTO attempt_tool_ordinals(
          attempt_id, tool_ordinal, provider_call_id, disposition, call_id, created_at
        ) VALUES (?, ?, ?, 'incomplete', NULL, ?)
      `).run(input.attemptId, input.toolOrdinal, input.providerCallId, timestamp)
      this.database.prepare(`
        UPDATE model_attempts SET call_ordinal_high_water = ?, revision = revision + 1 WHERE attempt_id = ?
      `).run(input.toolOrdinal, input.attemptId)
      return {
        value: undefined,
        changes: [entity('model_attempt', input.attemptId, nullableField(attempt, 'step_id'), `/api/v1/model-attempts/${input.attemptId}`, numberField(attempt, 'revision') + 1, 'updated')]
      }
    })
  }

  currentGoalView(stepId: string, goalMaxBytes = 32768): Row {
    const step = this.#requireStep(stepId)
    const messages = parseStringArray(stringField(step, 'goal_message_ids_json')).map((messageId) => {
      const message = this.database.prepare('SELECT * FROM messages WHERE message_id = ?').get(messageId) as Row | undefined
      if (message === undefined) throw lensError('MESSAGE_NOT_FOUND', 'A goal Message is missing.', 404)
      const body = stringField(message, 'body_text')
      return {
        message_id: messageId,
        origin: stringField(message, 'origin'),
        origin_agent_id: nullableField(message, 'origin_agent_id'),
        body_byte_length: Buffer.byteLength(body),
        body_sha256: digestBytes(body),
        body_text: body
      }
    })
    const serialized = canonicalJson(messages)
    const sourceByteLength = Buffer.byteLength(serialized)
    const sourceDigest = digestBytes(serialized)
    const maximum = Number.isSafeInteger(goalMaxBytes) && goalMaxBytes > 0 ? goalMaxBytes : 32768
    if (sourceByteLength <= maximum) {
      return {
        step_id: stepId,
        source_digest: sourceDigest,
        source_byte_length: sourceByteLength,
        truncated: false,
        messages
      }
    }
    const body = messages.map((message) => stringField(message, 'body_text')).join('\n')
    const bodyBytes = Buffer.byteLength(body)
    const headBudget = Math.ceil(maximum / 2)
    const tailBudget = Math.floor(maximum / 2)
    const head = utf8Prefix(body, headBudget)
    const tail = utf8Suffix(body, tailBudget)
    const keptBytes = Buffer.byteLength(head) + Buffer.byteLength(tail)
    let bodyOffset = 0
    const clippedMessages = messages.map((message, index) => {
      const original = stringField(message, 'body_text')
      const originalBytes = Buffer.byteLength(original)
      const prefixBytes = Math.max(0, Math.min(originalBytes, headBudget - bodyOffset))
      const suffixStart = bodyBytes - tailBudget
      const suffixBytes = Math.max(
        0,
        Math.min(originalBytes, bodyOffset + originalBytes - suffixStart)
      )
      const prefix = utf8Prefix(original, prefixBytes)
      const suffix = utf8Suffix(original, suffixBytes)
      bodyOffset += originalBytes + (index + 1 < messages.length ? 1 : 0)
      return {
        ...message,
        body_text: `${prefix}${suffix}`
      }
    })
    return {
      step_id: stepId,
      source_digest: sourceDigest,
      source_byte_length: sourceByteLength,
      truncated: true,
      messages: clippedMessages,
      excerpt: {
        head,
        tail,
        omitted_body_bytes: Math.max(0, bodyBytes - keptBytes)
      }
    }
  }

  async closeModelStream(input: {
    readonly attemptId: string
    readonly text: string
    readonly thinking: string
    readonly toolParts: readonly Readonly<Record<string, unknown>>[]
    readonly usage?: {
      readonly inputTokens: number
      readonly outputTokens: number
      readonly contextWindowTokens: number
      readonly cacheReadTokens?: number
      readonly cacheWriteTokens?: number
    }
  }): Promise<Row> {
    return this.#write(() => {
      const attempt = this.#requireAttempt(input.attemptId)
      if (stringField(attempt, 'state') !== 'RUNNING') {
        throw lensError('MODEL_ATTEMPT_CONFLICT', 'The ModelAttempt is not streaming.', 409)
      }
      const stepId = stringField(attempt, 'step_id')
      const step = this.#requireStep(stepId)
      const run = this.#requireRun(stringField(step, 'run_id'))
      const session = this.#requireSession(stringField(run, 'session_id'))
      const agentId = stringField(session, 'agent_id')
      this.#ensureAgentAggregateSessionActive(this.#requireAgent(agentId))
      const timestamp = now()
      const partitionsBefore = this.database.prepare(`
        SELECT * FROM call_partitions WHERE attempt_id = ? ORDER BY partition_ordinal, partition_id
      `).all(input.attemptId) as Row[]
      this.database.prepare(`
        UPDATE call_partitions SET is_closed = 1 WHERE attempt_id = ? AND is_closed = 0
      `).run(input.attemptId)
      this.database.prepare(`
        UPDATE call_partitions SET completed_at = ?
        WHERE attempt_id = ? AND is_closed = 1 AND completed_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM calls c WHERE c.partition_id = call_partitions.partition_id
              AND c.lifecycle_state <> 'TERMINAL'
          )
      `).run(timestamp, input.attemptId)
      const callCount = this.database.prepare(`SELECT count(*) FROM calls WHERE attempt_id = ?`).pluck().get(input.attemptId) as number
      const messageId = createId('message')
      const groupId = createId('turn')
      const parts: Readonly<Record<string, unknown>>[] = []
      if (input.text.length > 0) parts.push({ part_id: createId('part'), type: 'text', text: input.text })
      if (input.thinking.length > 0) parts.push({ part_id: createId('part'), type: 'thinking', text: input.thinking })
      parts.push(...input.toolParts)
      this.database.prepare(`
        INSERT INTO messages(
          message_id, agent_id, role, origin, body_text, structured_json, created_at, updated_at
        ) VALUES (?, ?, 'assistant', 'llm', ?, ?, ?, ?)
      `).run(
        messageId, agentId, input.text,
        canonicalJson({ kind: 'provider_neutral', parts, incomplete: false, attempt_id: input.attemptId }),
        timestamp, timestamp
      )
      this.database.prepare(`
        INSERT INTO context_turn_groups(turn_group_id, session_id, kind, state, created_at, completed_at)
        VALUES (?, ?, 'assistant_turn', ?, ?, ?)
      `).run(groupId, stringField(session, 'session_id'), callCount > 0 ? 'OPEN' : 'COMPLETE', timestamp, callCount > 0 ? null : timestamp)
      if (callCount === 0) {
        this.#appendMessageToGroup(stringField(session, 'session_id'), groupId, messageId, timestamp)
      }
      this.database.prepare(`
        UPDATE steps SET assistant_message_id = ?, stream_closed = 1, stream_closed_at = ?,
          state = ?, outcome = ?, ended_at = ?, revision = revision + 1 WHERE step_id = ?
      `).run(
        messageId,
        timestamp,
        callCount > 0 ? 'WAITING' : 'TERMINAL',
        callCount > 0 ? null : 'success',
        callCount > 0 ? null : timestamp,
        stepId
      )
      const usage = input.usage
      const existingCacheValue = attempt.provider_cache_json === null
        ? {}
        : parseJsonValue(stringField(attempt, 'provider_cache_json'))
      const existingCache = typeof existingCacheValue === 'object' && existingCacheValue !== null
        && !Array.isArray(existingCacheValue)
        ? existingCacheValue as Readonly<Record<string, unknown>>
        : {}
      const providerCache = usage === undefined
        ? existingCache
        : {
            ...existingCache,
            usage: {
              cache_read_input_tokens: usage.cacheReadTokens ?? null,
              cache_write_input_tokens: usage.cacheWriteTokens ?? null,
              cache_hit_observed: usage.cacheReadTokens === undefined
                ? null
                : usage.cacheReadTokens > 0
            }
          }
      this.database.prepare(`
        UPDATE model_attempts SET state = 'TERMINAL', outcome = 'success', output_json = ?,
          provider_input_tokens = ?, provider_output_tokens = ?, provider_context_window_tokens = ?,
          provider_cache_json = ?, ended_at = ?, revision = revision + 1 WHERE attempt_id = ?
      `).run(
        canonicalJson({ text: input.text, thinking: input.thinking }),
        usage?.inputTokens ?? null, usage?.outputTokens ?? null, usage?.contextWindowTokens ?? null,
        canonicalJson(providerCache), timestamp, input.attemptId
      )
      if (callCount > 0) {
        this.database.prepare(`UPDATE runs SET state = 'WAITING', outcome = NULL, revision = revision + 1 WHERE run_id = ?`).run(stringField(run, 'run_id'))
      } else {
        const pending = this.database.prepare(`SELECT 1 FROM pending_messages WHERE session_id = ? LIMIT 1`).get(stringField(session, 'session_id'))
        this.database.prepare(`
          UPDATE runs SET state = ?, outcome = ?, ended_at = ?, revision = revision + 1 WHERE run_id = ?
        `).run(
          pending === undefined ? 'TERMINAL' : 'READY',
          pending === undefined ? 'success' : null,
          pending === undefined ? timestamp : null,
          stringField(run, 'run_id')
        )
      }
      const partitionsAfter = this.database.prepare(`
        SELECT * FROM call_partitions WHERE attempt_id = ? ORDER BY partition_ordinal, partition_id
      `).all(input.attemptId) as Row[]
      const changedPartitions = partitionsAfter.filter((partition) => {
        const before = partitionsBefore.find((candidate) =>
          stringField(candidate, 'partition_id') === stringField(partition, 'partition_id'))
        return before === undefined
          || numberField(before, 'is_closed') !== numberField(partition, 'is_closed')
          || nullableField(before, 'completed_at') !== nullableField(partition, 'completed_at')
          || nullableField(before, 'started_at') !== nullableField(partition, 'started_at')
      })
      const contextItem = callCount === 0
        ? this.database.prepare(`
            SELECT * FROM context_items
            WHERE session_id = ? AND turn_group_id = ? AND message_id = ?
          `).get(stringField(session, 'session_id'), groupId, messageId) as Row | undefined
        : undefined
      const changes: ChangedEntityRef[] = [
        ...changedPartitions.map((partition) => entity(
          'partition', stringField(partition, 'partition_id'), stepId,
          `/api/v1/steps/${stepId}/partitions`, null, 'updated'
        )),
        entity('message', messageId, agentId, `/api/v1/messages/${messageId}`, 0, 'created'),
        entity('turn_group', groupId, stringField(session, 'session_id'),
          `/api/v1/agents/${agentId}/context/turn-groups`, 0, 'created'),
        ...(contextItem === undefined ? [] : [entity(
          'context_item', stringField(contextItem, 'context_item_id'), agentId,
          `/api/v1/agents/${agentId}/context`, 0, 'created'
        )]),
        ...(contextItem === undefined ? [] : [entity(
          'session', stringField(session, 'session_id'), agentId,
          `/api/v1/agents/${agentId}`, null, 'updated'
        )]),
        entity('step', stepId, stringField(run, 'run_id'),
          `/api/v1/runs/${stringField(run, 'run_id')}/steps`, numberField(step, 'revision') + 1, 'updated'),
        entity('model_attempt', input.attemptId, stepId,
          `/api/v1/model-attempts/${input.attemptId}`, numberField(attempt, 'revision') + 1, 'updated'),
        entity('run', stringField(run, 'run_id'), stringField(session, 'session_id'),
          `/api/v1/agents/${agentId}/runs`, numberField(run, 'revision') + 1, 'updated')
      ]
      return {
        value: stepSummary(this.#requireStep(stepId)),
        changes,
        collectionKeys: [
          `run:${stringField(run, 'run_id')}:steps`,
          `agent:${agentId}:runs`,
          `agent:${agentId}:model-attempts`,
          ...(changedPartitions.length === 0 ? [] : [`step:${stepId}:partitions`])
        ]
      }
    })
  }

  async completeAutoReviewPolicy(callId: string, expectedRevision: number, passed: boolean): Promise<Row> {
    return this.#write(() => {
      const call = this.#requireCall(callId)
      this.#ensureCallAggregateSessionActive(call)
      if (stringField(call, 'lifecycle_state') !== 'WAITING'
        || nullableField(call, 'wait_reason') !== 'policy_review'
        || numberField(call, 'revision') !== expectedRevision
        || nullableNumber(call, 'auto_review_passed') !== null) {
        throw lensError('CALL_STATE_CONFLICT', 'Auto Review is no longer active.', 409)
      }
      this.database.prepare(`
        UPDATE calls SET lifecycle_state = ?, wait_reason = ?, auto_review_passed = ?,
          user_prompt_json = ?, revision = revision + 1
        WHERE call_id = ? AND lifecycle_state = 'WAITING' AND wait_reason = 'policy_review'
          AND revision = ? AND auto_review_passed IS NULL
      `).run(
        passed ? 'QUEUED' : 'WAITING',
        passed ? null : 'user_input',
        passed ? 1 : 0,
        passed ? null : canonicalJson(policyApprovalPrompt(call)),
        callId,
        expectedRevision
      )
      return {
        value: callSummary(this.#requireCall(callId)),
        changes: [entity('call', callId, nullableField(call, 'step_id'), `/api/v1/calls/${callId}`, expectedRevision + 1, 'updated')],
        collectionKeys: ['calls']
      }
    })
  }

  async failModelStream(
    attemptId: string,
    errorCode: string,
    partialText: string
  ): Promise<FailModelStreamResult> {
    return this.#write(() => {
      const attempt = this.#requireAttempt(attemptId)
      if (!['PREPARED', 'RUNNING'].includes(stringField(attempt, 'state'))) {
        return { value: { executingCallIds: [], autoReviewCallIds: [] }, changes: [] }
      }
      const step = this.#requireStep(stringField(attempt, 'step_id'))
      const run = this.#requireRun(stringField(step, 'run_id'))
      const session = this.#requireSession(stringField(run, 'session_id'))
      const agentId = stringField(session, 'agent_id')
      this.#ensureAgentAggregateSessionActive(this.#requireAgent(agentId))
      const sessionId = stringField(session, 'session_id')
      const timestamp = now()
      const partitionsBefore = this.database.prepare(`
        SELECT * FROM call_partitions WHERE attempt_id = ? ORDER BY partition_ordinal, partition_id
      `).all(attemptId) as Row[]
      this.database.prepare(`
        UPDATE model_attempts SET state = 'TERMINAL', outcome = 'failed', output_json = ?, ended_at = ?, error_code = ?, revision = revision + 1
        WHERE attempt_id = ?
      `).run(canonicalJson({ text: partialText, incomplete: true }), timestamp, errorCode, attemptId)
      const calls = this.database.prepare(`
        SELECT * FROM calls WHERE attempt_id = ? ORDER BY call_ordinal, call_id
      `).all(attemptId) as Row[]
      const executingCallIds = calls
        .filter((call) => stringField(call, 'lifecycle_state') === 'RUNNING')
        .map((call) => stringField(call, 'call_id'))
      const autoReviewCallIds = calls
        .filter((call) => stringField(call, 'lifecycle_state') === 'WAITING'
          && nullableField(call, 'wait_reason') === 'policy_review')
        .map((call) => stringField(call, 'call_id'))
      let partialMessageId: string | null = null
      if (partialText.length > 0) {
        partialMessageId = createId('message')
        this.database.prepare(`
          INSERT INTO messages(
            message_id, agent_id, role, origin, body_text, structured_json, created_at, updated_at
          ) VALUES (?, ?, 'assistant', 'llm', ?, ?, ?, ?)
        `).run(
          partialMessageId,
          agentId,
          partialText,
          canonicalJson({ attempt_id: attemptId, incomplete: true }),
          timestamp,
          timestamp
        )
        if (calls.length === 0) this.#appendExistingMessageContext(sessionId, partialMessageId, timestamp)
      }
      if (calls.length > 0) {
        for (const call of calls) {
          const state = stringField(call, 'lifecycle_state')
          if (state === 'TERMINAL') continue
          this.#completeCancelledCall(
            call,
            timestamp,
            state === 'RUNNING' ? 'interrupted' : 'cancelled',
            state === 'RUNNING' ? 'OUTCOME_UNKNOWN' : errorCode,
            state === 'RUNNING'
          )
        }
        this.database.prepare(`
          UPDATE call_partitions SET is_closed = 1, completed_at = coalesce(completed_at, ?)
          WHERE attempt_id = ?
        `).run(timestamp, attemptId)
        this.#appendAttemptLedger(attempt, step, session, timestamp, 'failed', partialMessageId)
      }
      this.database.prepare(`
        UPDATE steps SET state = 'TERMINAL', outcome = 'failed', stream_closed = 1, stream_closed_at = ?,
          ended_at = ?, error_code = ?, revision = revision + 1 WHERE step_id = ?
      `).run(timestamp, timestamp, errorCode, stringField(step, 'step_id'))
      this.database.prepare(`
        UPDATE runs SET state = 'TERMINAL', outcome = 'failed', ended_at = ?, error_code = ?, revision = revision + 1 WHERE run_id = ?
      `).run(timestamp, errorCode, stringField(run, 'run_id'))
      const pendingRun = this.#ensurePendingRun(sessionId, timestamp)
      const partitionsAfter = this.database.prepare(`
        SELECT * FROM call_partitions WHERE attempt_id = ? ORDER BY partition_ordinal, partition_id
      `).all(attemptId) as Row[]
      const changedPartitions = partitionsAfter.filter((partition) => {
        const before = partitionsBefore.find((candidate) =>
          stringField(candidate, 'partition_id') === stringField(partition, 'partition_id'))
        return before === undefined
          || numberField(before, 'is_closed') !== numberField(partition, 'is_closed')
          || nullableField(before, 'completed_at') !== nullableField(partition, 'completed_at')
      })
      const affectedCalls = calls.filter((call) => stringField(call, 'lifecycle_state') !== 'TERMINAL')
      const resultRows = affectedCalls.flatMap((call) => {
        const resultId = this.database.prepare(
          'SELECT result_id FROM results WHERE call_id = ?'
        ).pluck().get(stringField(call, 'call_id')) as string | undefined
        return resultId === undefined ? [] : [{ call, resultId }]
      })
      const ledger = this.database.prepare(`
        SELECT message_id, turn_group_id, context_item_id
        FROM attempt_side_effect_ledgers WHERE attempt_id = ?
      `).get(attemptId) as Row | undefined
      const partialContext = partialMessageId === null || calls.length > 0
        ? undefined
        : this.database.prepare(`
            SELECT item.context_item_id, item.turn_group_id
            FROM context_items AS item WHERE item.message_id = ?
          `).get(partialMessageId) as Row | undefined
      const contextMessage = ledger === undefined ? partialMessageId : stringField(ledger, 'message_id')
      const contextGroup = ledger === undefined
        ? partialContext === undefined ? undefined : stringField(partialContext, 'turn_group_id')
        : stringField(ledger, 'turn_group_id')
      const contextItem = ledger === undefined
        ? partialContext === undefined ? undefined : stringField(partialContext, 'context_item_id')
        : stringField(ledger, 'context_item_id')
      const changes: ChangedEntityRef[] = [
        ...changedPartitions.map((partition) => entity(
          'partition', stringField(partition, 'partition_id'), stringField(step, 'step_id'),
          `/api/v1/steps/${stringField(step, 'step_id')}/partitions`, null, 'updated'
        )),
        ...affectedCalls.flatMap((call) => {
          const callId = stringField(call, 'call_id')
          return [entity(
            'call', callId, stringField(step, 'step_id'), `/api/v1/calls/${callId}`,
            numberField(call, 'revision') + 1, 'updated'
          )]
        }),
        ...resultRows.map(({ call, resultId }) => entity(
          'result', resultId, stringField(call, 'call_id'), `/api/v1/results/${resultId}`, null, 'created'
        )),
        ...(partialMessageId === null ? [] : [entity(
          'message', partialMessageId, agentId, `/api/v1/messages/${partialMessageId}`, 0, 'created'
        )]),
        ...(contextMessage === null || contextMessage === partialMessageId ? [] : [entity(
          'message', contextMessage, agentId, `/api/v1/messages/${contextMessage}`, 0, 'created'
        )]),
        ...(contextGroup === undefined ? [] : [entity(
          'turn_group', contextGroup, sessionId,
          `/api/v1/agents/${agentId}/context/turn-groups`, 0, 'created'
        )]),
        ...(contextItem === undefined ? [] : [entity(
          'context_item', contextItem, agentId,
          `/api/v1/agents/${agentId}/context`, 0, 'created'
        )]),
        ...(contextItem === undefined ? [] : [entity(
          'session', sessionId, agentId, `/api/v1/agents/${agentId}`, null, 'updated'
        )]),
        entity('model_attempt', attemptId, stringField(step, 'step_id'),
          `/api/v1/model-attempts/${attemptId}`, numberField(attempt, 'revision') + 1, 'updated'),
        entity('step', stringField(step, 'step_id'), stringField(run, 'run_id'),
          `/api/v1/runs/${stringField(run, 'run_id')}/steps`, numberField(step, 'revision') + 1, 'updated'),
        entity('run', stringField(run, 'run_id'), sessionId,
          `/api/v1/agents/${agentId}/runs`, numberField(run, 'revision') + 1, 'updated'),
        ...(pendingRun === null ? [] : [entity(
          'run', stringField(pendingRun, 'run_id'), sessionId,
          `/api/v1/agents/${agentId}/runs`, 0, 'created'
        )])
      ]
      return {
        value: { executingCallIds, autoReviewCallIds },
        changes,
        collectionKeys: [
          'calls',
          `run:${stringField(run, 'run_id')}:steps`,
          `run:${stringField(run, 'run_id')}:calls`,
          `agent:${agentId}:runs`,
          `agent:${agentId}:model-attempts`,
          ...(changedPartitions.length === 0 ? [] : [`step:${stringField(step, 'step_id')}:partitions`])
        ]
      }
    })
  }

  async yieldStepIfReady(stepId: string): Promise<{ readonly yielded: boolean; readonly agentId: string | null }> {
    return this.#write<{ readonly yielded: boolean; readonly agentId: string | null }>(() => {
      const step = this.#requireStep(stepId)
      const run = this.#requireRun(stringField(step, 'run_id'))
      const session = this.#requireSession(stringField(run, 'session_id'))
      const agentId = stringField(session, 'agent_id')
      this.#ensureAgentAggregateSessionActive(this.#requireAgent(agentId))
      if (stringField(step, 'state') !== 'WAITING' || numberField(step, 'stream_closed') !== 1) {
        return { value: { yielded: false, agentId }, changes: [] }
      }
      const remaining = this.database.prepare(`
        SELECT 1 FROM calls WHERE step_id = ? AND lifecycle_state <> 'TERMINAL' LIMIT 1
      `).get(stepId)
      const open = this.database.prepare(`SELECT 1 FROM call_partitions WHERE step_id = ? AND is_closed = 0 LIMIT 1`).get(stepId)
      if (remaining !== undefined || open !== undefined) return { value: { yielded: false, agentId }, changes: [] }
      const messageId = nullableField(step, 'assistant_message_id')
      if (messageId === null) throw lensError('CONTEXT_GROUP_INVALID', 'Assistant Message is missing.', 422)
      const group = this.database.prepare(`
        SELECT g.* FROM context_turn_groups g JOIN messages m ON m.message_id = ?
        WHERE g.session_id = ? AND g.state = 'OPEN' ORDER BY g.created_at DESC LIMIT 1
      `).get(messageId, stringField(session, 'session_id')) as Row | undefined
      if (group === undefined) throw lensError('CONTEXT_GROUP_INVALID', 'Assistant TurnGroup is missing.', 422)
      const timestamp = now()
      this.#appendMessageToGroup(stringField(session, 'session_id'), stringField(group, 'turn_group_id'), messageId, timestamp)
      const calls = this.database.prepare(`
        SELECT * FROM calls WHERE step_id = ? AND parent_call_id IS NULL ORDER BY call_ordinal
      `).all(stepId) as Row[]
      let groupOrdinal = 1
      for (const call of calls) {
        groupOrdinal += 1
        const resultId = this.database.prepare('SELECT result_id FROM results WHERE call_id = ?').pluck().get(stringField(call, 'call_id')) as string
        this.#appendResultToGroup(
          stringField(session, 'session_id'), stringField(group, 'turn_group_id'), resultId, groupOrdinal, timestamp
        )
        this.database.prepare(`
          UPDATE calls SET yielded_at = ?, revision = revision + 1 WHERE call_id = ?
        `).run(timestamp, stringField(call, 'call_id'))
      }
      this.database.prepare(`
        UPDATE context_turn_groups SET state = 'COMPLETE', completed_at = ?, revision = revision + 1 WHERE turn_group_id = ?
      `).run(timestamp, stringField(group, 'turn_group_id'))
      this.database.prepare(`
        UPDATE steps SET state = 'TERMINAL', outcome = 'success', ended_at = ?, revision = revision + 1 WHERE step_id = ?
      `).run(timestamp, stepId)
      this.database.prepare(`
        UPDATE runs SET state = 'READY', outcome = NULL, tool_continuation_pending = 1, revision = revision + 1 WHERE run_id = ?
      `).run(stringField(run, 'run_id'))
      const assistantContextItem = this.database.prepare(`
        SELECT * FROM context_items
        WHERE session_id = ? AND turn_group_id = ? AND message_id = ?
      `).get(stringField(session, 'session_id'), stringField(group, 'turn_group_id'), messageId) as Row | undefined
      const resultContextItems = calls.flatMap((call) => {
        const resultId = this.database.prepare(
          'SELECT result_id FROM results WHERE call_id = ?'
        ).pluck().get(stringField(call, 'call_id')) as string | undefined
        if (resultId === undefined) return []
        const item = this.database.prepare(`
          SELECT * FROM context_items
          WHERE session_id = ? AND turn_group_id = ? AND result_id = ?
        `).get(stringField(session, 'session_id'), stringField(group, 'turn_group_id'), resultId) as Row | undefined
        return item === undefined ? [] : [{ call, resultId, item }]
      })
      return {
        value: { yielded: true, agentId },
        changes: [
          ...calls.map((call) => entity(
            'call', stringField(call, 'call_id'), stepId,
            `/api/v1/calls/${stringField(call, 'call_id')}`,
            numberField(call, 'revision') + 1, 'updated'
          )),
          ...(assistantContextItem === undefined ? [] : [entity(
            'context_item', stringField(assistantContextItem, 'context_item_id'), agentId,
            `/api/v1/agents/${agentId}/context`, 0, 'created'
          )]),
          ...resultContextItems.map(({ item }) => entity(
            'context_item', stringField(item, 'context_item_id'), agentId,
            `/api/v1/agents/${agentId}/context`, 0, 'created'
          )),
          entity('turn_group', stringField(group, 'turn_group_id'), stringField(session, 'session_id'),
            `/api/v1/agents/${agentId}/context/turn-groups`, numberField(group, 'revision') + 1, 'updated'),
          entity('session', stringField(session, 'session_id'), agentId,
            `/api/v1/agents/${agentId}`, null, 'updated'),
          entity('step', stepId, stringField(run, 'run_id'),
            `/api/v1/runs/${stringField(run, 'run_id')}/steps`, numberField(step, 'revision') + 1, 'updated'),
          entity('run', stringField(run, 'run_id'), stringField(session, 'session_id'),
            `/api/v1/agents/${agentId}/runs`, numberField(run, 'revision') + 1, 'updated')
        ],
        collectionKeys: [
          `step:${stepId}:calls`,
          `run:${stringField(run, 'run_id')}:steps`,
          `run:${stringField(run, 'run_id')}:calls`,
          `agent:${agentId}:runs`
        ]
      }
    })
  }

  modelAttemptsForAgent(
    agentId: string,
    kind?: 'agent' | 'compaction',
    window?: StorePageWindow
  ): StoreWindowedPage<Row> {
    const transaction = this.database.transaction(() => {
      const session = this.#requireSessionByAgent(agentId)
      const clauses = ['session_id = ?']
      const parameters: Array<string | number> = [stringField(session, 'session_id')]
      if (kind !== undefined) { clauses.push('attempt_kind = ?'); parameters.push(kind) }
      const after = pairCursor(window?.after, 'string', 'string')
      if (after !== null) {
        clauses.push('(created_at > ? OR (created_at = ? AND attempt_id > ?))')
        parameters.push(after[0], after[0], after[1])
      }
      const revision = this.#collectionRevision(`agent:${agentId}:model-attempts`)
      assertPageRevision(revision, window)
      const rows = this.database.prepare(`
        SELECT * FROM model_attempts WHERE ${clauses.join(' AND ')}
        ORDER BY created_at, attempt_id LIMIT ?
      `).all(...parameters, sqlPageLimit(window)) as Row[]
      return finishWindowedPage(rows, revision, window, attemptSummary)
    })
    return transaction()
  }

  latestCompletedAgentPrefixManifest(agentId: string): readonly Row[] {
    const session = this.#requireSessionByAgent(agentId)
    const value = this.database.prepare(`
      SELECT prompt_prefix_manifest_json FROM model_attempts
      WHERE session_id = ? AND attempt_kind = 'agent' AND state = 'TERMINAL' AND outcome = 'success'
      ORDER BY ended_at DESC, attempt_id DESC LIMIT 1
    `).pluck().get(stringField(session, 'session_id')) as string | undefined
    if (value === undefined) return []
    const parsed = parseJsonValue(value)
    return Array.isArray(parsed)
      ? parsed.filter((item): item is Row => typeof item === 'object' && item !== null && !Array.isArray(item))
      : []
  }

  modelAttemptDetail(attemptId: string, diagnostics: boolean): Row {
    const row = this.#requireAttempt(attemptId)
    if (!diagnostics) return attemptSummary(row)
    const schemas = this.database.prepare(`
      SELECT definition_json FROM attempt_capability_schemas WHERE attempt_id = ? ORDER BY schema_ordinal
    `).pluck().all(attemptId) as string[]
    return {
      summary: attemptSummary(row),
      context_revision: numberField(row, 'context_revision'),
      context_high_water: numberField(row, 'context_high_water'),
      work_context_revision: numberField(row, 'work_context_revision'),
      work_context_digest: stringField(row, 'work_context_digest'),
      request_context_frame_digest: stringField(row, 'request_context_frame_digest'),
      token_estimate: toTokenEstimateDocument(parseJsonValue(stringField(row, 'token_estimate_json'))),
      preparation_metadata_version: numberField(row, 'preparation_metadata_version'),
      source_digest: nullableField(row, 'source_digest'),
      profile_id: nullableField(row, 'profile_id'),
      profile_version: nullableNumber(row, 'profile_version'),
      profile_digest: nullableField(row, 'profile_digest'),
      input_digest: stringField(row, 'input_digest'),
      provider_request_digest: nullableField(row, 'provider_request_digest'),
      preparation_digest: nullableField(row, 'preparation_digest'),
      context_projection_digest: stringField(row, 'context_projection_digest'),
      context_budget_plan: parseJsonValue(stringField(row, 'context_budget_plan_json')),
      preparation_metadata: row.preparation_metadata_json === null
        ? null
        : parseJsonValue(stringField(row, 'preparation_metadata_json')),
      schema_manifest_digest: nullableField(row, 'schema_manifest_digest'),
      tool_order_digest: nullableField(row, 'tool_order_digest'),
      prompt_prefix_manifest: parseJsonValue(stringField(row, 'prompt_prefix_manifest_json')),
      provider_cache: row.provider_cache_json === null ? null : parseJsonValue(stringField(row, 'provider_cache_json')),
      schema_entries: schemas.map(parseJsonValue),
      output: row.output_json === null ? null : parseJsonValue(stringField(row, 'output_json'))
    }
  }

  async archiveTask(taskId: string, expectedRevision: number, purgeAfter: string | null | undefined): Promise<Row> {
    return this.#write(() => {
      const task = this.#requireTask(taskId)
      this.#expectRevision(task, expectedRevision)
      this.#ensureProjectActive(this.#requireProject(stringField(task, 'project_id')))
      const nonterminal = this.database.prepare(`
        SELECT 1 FROM agents a JOIN agent_sessions s ON s.agent_id = a.agent_id
        WHERE a.task_id = ? AND (
          EXISTS (
            SELECT 1 FROM runs r WHERE r.session_id = s.session_id
              AND r.state IN ('READY','RUNNING','WAITING')
          ) OR EXISTS (
            SELECT 1 FROM steps st JOIN runs r ON r.run_id = st.run_id
            WHERE r.session_id = s.session_id
              AND st.state IN ('RUNNING','WAITING')
          ) OR EXISTS (
            SELECT 1 FROM model_attempts ma WHERE ma.session_id = s.session_id
              AND ma.state IN ('PREPARED','RUNNING')
          ) OR EXISTS (
            SELECT 1 FROM calls c JOIN steps st ON st.step_id = c.step_id
              JOIN runs r ON r.run_id = st.run_id
            WHERE r.session_id = s.session_id
              AND c.lifecycle_state IN ('WAITING','QUEUED','RUNNING')
          )
        ) LIMIT 1
      `).get(taskId)
      if (nonterminal !== undefined) {
        throw lensError('TASK_NOT_ARCHIVABLE', 'The Task still has active runtime objects.', 409)
      }
      const timestamp = now()
      this.database.prepare(`
        UPDATE tasks SET archived_at = ?, purge_after = ?, updated_at = ?, revision = revision + 1
        WHERE task_id = ?
      `).run(timestamp, purgeAfter ?? null, timestamp, taskId)
      return {
        value: this.#taskSummary(taskId),
        changes: [entity('task', taskId, null, `/api/v1/tasks/${taskId}`, expectedRevision + 1, 'updated')],
        collectionKeys: ['tasks']
      }
    })
  }

  async restoreTask(taskId: string, expectedRevision: number): Promise<Row> {
    return this.#write(() => {
      const task = this.#requireTask(taskId)
      this.#expectRevision(task, expectedRevision)
      this.#ensureProjectActive(this.#requireProject(stringField(task, 'project_id')))
      if (task.archived_at === null) throw lensError('REVISION_CONFLICT', 'The Task is not archived.', 409)
      const timestamp = now()
      this.database.prepare(`
        UPDATE tasks SET archived_at = NULL, purge_after = NULL, updated_at = ?, revision = revision + 1
        WHERE task_id = ?
      `).run(timestamp, taskId)
      return {
        value: this.#taskSummary(taskId),
        changes: [entity('task', taskId, null, `/api/v1/tasks/${taskId}`, expectedRevision + 1, 'updated')],
        collectionKeys: ['tasks']
      }
    })
  }

  /**
   * Archived Tasks whose retention window has elapsed. An explicit `purge_after`
   * is always honored; without one, `afterDays` (from `historyRetention` config)
   * is measured from `archived_at`. Read-only, no revision side effects.
   */
  duePurgeTasks(input: { readonly now: string; readonly afterDays: number | null }):
    readonly { readonly task_id: string; readonly revision: number }[] {
    const rows = this.database.prepare(`
      SELECT task_id, revision, archived_at, purge_after FROM tasks WHERE archived_at IS NOT NULL
    `).all() as Row[]
    const due: Array<{ readonly task_id: string; readonly revision: number }> = []
    for (const row of rows) {
      const purgeAfter = nullableField(row, 'purge_after')
      if (purgeAfter !== null) {
        if (purgeAfter <= input.now) {
          due.push({ task_id: stringField(row, 'task_id'), revision: numberField(row, 'revision') })
        }
        continue
      }
      if (input.afterDays === null) continue
      const archivedAt = new Date(stringField(row, 'archived_at')).getTime()
      const cutoff = new Date(archivedAt + input.afterDays * 86_400_000).toISOString()
      if (cutoff <= input.now) {
        due.push({ task_id: stringField(row, 'task_id'), revision: numberField(row, 'revision') })
      }
    }
    return due
  }

  artifactFilePaths(): readonly string[] {
    return this.database.prepare('SELECT file_path FROM artifacts').pluck().all() as string[]
  }

  async retryRun(agentId: string, failedRunId: string, expectedFailedRevision: number): Promise<Row> {
    return this.#write(() => {
      const session = this.#requireSessionByAgent(agentId)
      this.#ensureAgentAggregateSessionActive(this.#requireAgent(agentId))
      const sessionId = stringField(session, 'session_id')
      const failed = this.#requireRun(failedRunId)
      this.#expectRevision(failed, expectedFailedRevision)
      const errorCode = nullableField(failed, 'error_code')
      if (stringField(failed, 'session_id') !== sessionId
        || stringField(failed, 'state') !== 'TERMINAL'
        || nullableField(failed, 'outcome') !== 'failed'
        || !['COMPACTION_FAILED', 'MODEL_STREAM_FAILED', 'PROVIDER_CREDENTIAL_MISSING'].includes(errorCode ?? '')) {
        throw lensError('RUN_NOT_RETRYABLE', 'This failed Run cannot be retried.', 409)
      }
      const latestFailedId = this.database.prepare(`
        SELECT run_id FROM runs WHERE session_id = ? AND state = 'TERMINAL' AND outcome = 'failed'
        ORDER BY created_at DESC, run_id DESC LIMIT 1
      `).pluck().get(sessionId) as string | undefined
      const alreadyRetried = this.database.prepare(
        'SELECT 1 FROM runs WHERE retry_of_run_id = ? LIMIT 1'
      ).get(failedRunId)
      if (latestFailedId !== failedRunId || alreadyRetried !== undefined || this.#liveRun(sessionId) !== undefined) {
        throw lensError('RUN_NOT_RETRYABLE', 'The failed Run is no longer retryable.', 409)
      }
      const hasPending = this.database.prepare(
        'SELECT 1 FROM pending_messages WHERE session_id = ? LIMIT 1'
      ).get(sessionId) !== undefined
      if (errorCode === 'COMPACTION_FAILED' && !hasPending
        && numberField(failed, 'initial_step_pending') !== 1
        && numberField(failed, 'tool_continuation_pending') !== 1) {
        throw lensError('RUN_NOT_RETRYABLE', 'The failed Run has no pending work.', 409)
      }
      const runId = createId('run')
      const timestamp = now()
      this.database.prepare(`
        INSERT INTO runs(
          run_id, session_id, retry_of_run_id, goal_message_ids_json,
          initial_step_pending, tool_continuation_pending, status, state, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'READY', 'READY', ?)
      `).run(
        runId,
        sessionId,
        failedRunId,
        stringField(failed, 'goal_message_ids_json'),
        errorCode === 'COMPACTION_FAILED' ? numberField(failed, 'initial_step_pending') : 1,
        errorCode === 'COMPACTION_FAILED' ? numberField(failed, 'tool_continuation_pending') : 0,
        timestamp
      )
      return {
        value: this.#runSummary(runId),
        changes: [entity('run', runId, sessionId, `/api/v1/agents/${agentId}/runs`, 0, 'created')],
        collectionKeys: [`agent:${agentId}:runs`]
      }
    })
  }

  async purgeTask(taskId: string, expectedRevision: number): Promise<{
    readonly ok: true
    readonly artifact_paths: readonly string[]
  }> {
    return this.#write(() => {
      const task = this.#requireTask(taskId)
      this.#expectRevision(task, expectedRevision)
      if (task.archived_at === null) {
        throw lensError('TASK_NOT_ARCHIVABLE', 'The Task must be archived before it can be purged.', 409)
      }
      const runtime = this.database.prepare(`
        SELECT 1 FROM agents a
        JOIN agent_sessions s ON s.agent_id = a.agent_id
        LEFT JOIN runs r ON r.session_id = s.session_id AND r.state IN ('READY','RUNNING','WAITING')
        LEFT JOIN steps st ON st.run_id = r.run_id AND st.state IN ('RUNNING','WAITING')
        LEFT JOIN model_attempts ma ON ma.session_id = s.session_id AND ma.state IN ('PREPARED','RUNNING')
        LEFT JOIN calls c ON c.step_id = st.step_id AND c.lifecycle_state IN ('WAITING','QUEUED','RUNNING')
        WHERE a.task_id = ? AND (r.run_id IS NOT NULL OR st.step_id IS NOT NULL
          OR ma.attempt_id IS NOT NULL OR c.call_id IS NOT NULL) LIMIT 1
      `).get(taskId)
      if (runtime !== undefined) {
        throw lensError('TASK_NOT_ARCHIVABLE', 'The Task still has active runtime objects.', 409)
      }
      const externalResultReference = this.database.prepare(`
        WITH task_results AS (
          SELECT r.result_id FROM results r
          JOIN calls c ON c.call_id = r.call_id
          JOIN steps st ON st.step_id = c.step_id
          JOIN runs ru ON ru.run_id = st.run_id
          JOIN agent_sessions owner_session ON owner_session.session_id = ru.session_id
          JOIN agents owner_agent ON owner_agent.agent_id = owner_session.agent_id
          WHERE owner_agent.task_id = ?
        )
        SELECT 1 FROM context_items ci
        JOIN agent_sessions consumer_session ON consumer_session.session_id = ci.session_id
        JOIN agents consumer_agent ON consumer_agent.agent_id = consumer_session.agent_id
        WHERE ci.result_id IN task_results AND consumer_agent.task_id <> ? LIMIT 1
      `).get(taskId, taskId)
      const externalArtifactReference = this.database.prepare(`
        WITH task_artifacts AS (
          SELECT ar.artifact_id FROM artifacts ar
          JOIN calls c ON c.call_id = ar.producer_call_id
          JOIN steps st ON st.step_id = c.step_id
          JOIN runs ru ON ru.run_id = st.run_id
          JOIN agent_sessions owner_session ON owner_session.session_id = ru.session_id
          JOIN agents owner_agent ON owner_agent.agent_id = owner_session.agent_id
          WHERE owner_agent.task_id = ?
        )
        SELECT 1 FROM context_items ci
        JOIN agent_sessions consumer_session ON consumer_session.session_id = ci.session_id
        JOIN agents consumer_agent ON consumer_agent.agent_id = consumer_session.agent_id
        WHERE ci.artifact_id IN task_artifacts AND consumer_agent.task_id <> ? LIMIT 1
      `).get(taskId, taskId)
      if (externalResultReference !== undefined || externalArtifactReference !== undefined) {
        throw lensError('PURGE_REFERENCE_CONFLICT', 'Another Task still references this Task output.', 409)
      }
      const artifactRows = this.database.prepare(`
        SELECT DISTINCT ar.artifact_id, ar.file_path FROM artifacts ar
        JOIN calls c ON c.call_id = ar.producer_call_id
        JOIN steps st ON st.step_id = c.step_id
        JOIN runs ru ON ru.run_id = st.run_id
        JOIN agent_sessions s ON s.session_id = ru.session_id
        JOIN agents a ON a.agent_id = s.agent_id
        WHERE a.task_id = ?
      `).all(taskId) as Row[]
      const artifactIds = artifactRows.map((row) => stringField(row, 'artifact_id'))
      const pendingArtifacts = new Set(this.#artifacts.pendingPaths().map((path) => resolve(path)))
      if (artifactRows.some((row) => pendingArtifacts.has(resolve(stringField(row, 'file_path'))))) {
        throw lensError(
          'PURGE_REFERENCE_CONFLICT',
          'An Artifact write is still in flight for this Task.',
          409
        )
      }
      // Level 3 `03-sqlite-schema-and-content-store.md` §14 step 7: delete the Task
      // graph leaf-to-root inside one transaction. The implementation must not rely
      // on `DELETE FROM tasks` cascades.
      const agentIds = this.database.prepare(
        'SELECT agent_id FROM agents WHERE task_id = ?'
      ).pluck().all(taskId) as string[]
      const aggregateSessionIds = this.database.prepare(
        'SELECT session_id FROM sessions WHERE task_id = ?'
      ).pluck().all(taskId) as string[]
      const runIds = this.database.prepare(`
        SELECT r.run_id FROM runs r
        JOIN agent_sessions s ON s.session_id = r.session_id
        JOIN agents a ON a.agent_id = s.agent_id WHERE a.task_id = ?
      `).pluck().all(taskId) as string[]
      const stepIds = this.database.prepare(`
        SELECT st.step_id FROM steps st
        JOIN runs r ON r.run_id = st.run_id
        JOIN agent_sessions s ON s.session_id = r.session_id
        JOIN agents a ON a.agent_id = s.agent_id WHERE a.task_id = ?
      `).pluck().all(taskId) as string[]
      const stepRunIds = new Map(this.database.prepare(`
        SELECT st.step_id, st.run_id FROM steps st
        JOIN runs r ON r.run_id = st.run_id
        JOIN agent_sessions s ON s.session_id = r.session_id
        JOIN agents a ON a.agent_id = s.agent_id WHERE a.task_id = ?
      `).all(taskId).map((row) => {
        const item = row as Row
        return [stringField(item, 'step_id'), stringField(item, 'run_id')] as const
      }))
      // 1. Session context graph: Side-Effect Ledger (before ContextItem), Projection
      //    Decision, ContextOverride, ContextItem (releases RESTRICT on Message,
      //    Result and Artifact) and TurnGroup.
      this.database.prepare(`
        DELETE FROM attempt_side_effect_ledgers WHERE attempt_id IN (
          SELECT ma.attempt_id FROM model_attempts ma
          JOIN agent_sessions s ON s.session_id = ma.session_id
          JOIN agents a ON a.agent_id = s.agent_id WHERE a.task_id = ?
        )
      `).run(taskId)
      this.database.prepare(`
        DELETE FROM projection_decisions WHERE anchor_context_item_id IN (
          SELECT ci.context_item_id FROM context_items ci
          JOIN agent_sessions s ON s.session_id = ci.session_id
          JOIN agents a ON a.agent_id = s.agent_id WHERE a.task_id = ?
        )
      `).run(taskId)
      this.database.prepare(`
        DELETE FROM context_overrides WHERE turn_group_id IN (
          SELECT tg.turn_group_id FROM context_turn_groups tg
          JOIN agent_sessions s ON s.session_id = tg.session_id
          JOIN agents a ON a.agent_id = s.agent_id WHERE a.task_id = ?
        )
      `).run(taskId)
      this.database.prepare(`
        DELETE FROM context_items WHERE session_id IN (
          SELECT s.session_id FROM agent_sessions s
          JOIN agents a ON a.agent_id = s.agent_id WHERE a.task_id = ?
        )
      `).run(taskId)
      this.database.prepare(`
        DELETE FROM context_turn_groups WHERE session_id IN (
          SELECT s.session_id FROM agent_sessions s
          JOIN agents a ON a.agent_id = s.agent_id WHERE a.task_id = ?
        )
      `).run(taskId)
      // 2. Tool ordinal ledger and Calls under Task Steps. Call deletion removes
      //    Results and all Call-owned data.
      this.database.prepare(`
        DELETE FROM attempt_tool_ordinals WHERE attempt_id IN (
          SELECT ma.attempt_id FROM model_attempts ma
          JOIN agent_sessions s ON s.session_id = ma.session_id
          JOIN agents a ON a.agent_id = s.agent_id WHERE a.task_id = ?
        )
      `).run(taskId)
      this.database.prepare(`
        DELETE FROM calls WHERE step_id IN (
          SELECT st.step_id FROM steps st
          JOIN runs r ON r.run_id = st.run_id
          JOIN agent_sessions s ON s.session_id = r.session_id
          JOIN agents a ON a.agent_id = s.agent_id WHERE a.task_id = ?
        )
      `).run(taskId)
      // 3. Remaining Partitions, ModelAttempts and Steps.
      this.database.prepare(`
        DELETE FROM call_partitions WHERE step_id IN (
          SELECT st.step_id FROM steps st
          JOIN runs r ON r.run_id = st.run_id
          JOIN agent_sessions s ON s.session_id = r.session_id
          JOIN agents a ON a.agent_id = s.agent_id WHERE a.task_id = ?
        )
      `).run(taskId)
      this.database.prepare(`
        DELETE FROM attempt_capability_schemas WHERE attempt_id IN (
          SELECT ma.attempt_id FROM model_attempts ma
          JOIN agent_sessions s ON s.session_id = ma.session_id
          JOIN agents a ON a.agent_id = s.agent_id WHERE a.task_id = ?
        )
      `).run(taskId)
      this.database.prepare(`
        DELETE FROM model_attempts WHERE session_id IN (
          SELECT s.session_id FROM agent_sessions s
          JOIN agents a ON a.agent_id = s.agent_id WHERE a.task_id = ?
        )
      `).run(taskId)
      this.database.prepare(`
        DELETE FROM steps WHERE run_id IN (
          SELECT r.run_id FROM runs r
          JOIN agent_sessions s ON s.session_id = r.session_id
          JOIN agents a ON a.agent_id = s.agent_id WHERE a.task_id = ?
        )
      `).run(taskId)
      // 4. Runs leaf-to-root by retry_of_run_id.
      const deleteRuns = this.database.prepare(`
        DELETE FROM runs WHERE session_id IN (
          SELECT s.session_id FROM agent_sessions s
          JOIN agents a ON a.agent_id = s.agent_id WHERE a.task_id = ?
        ) AND run_id NOT IN (
          SELECT retry_of_run_id FROM runs WHERE retry_of_run_id IS NOT NULL
        )
      `)
      const remainingRuns = this.database.prepare(`
        SELECT 1 FROM runs r
        JOIN agent_sessions s ON s.session_id = r.session_id
        JOIN agents a ON a.agent_id = s.agent_id WHERE a.task_id = ? LIMIT 1
      `)
      for (;;) {
        if (remainingRuns.get(taskId) === undefined) break
        if (deleteRuns.run(taskId).changes === 0) {
          throw lensError('PURGE_REFERENCE_CONFLICT', 'A Run of this Task is still referenced.', 409)
        }
      }
      // 5. Message ingress ledger, PendingMessage and Message.
      this.database.prepare(`
        DELETE FROM message_ingress_requests WHERE session_id IN (
          SELECT s.session_id FROM agent_sessions s
          JOIN agents a ON a.agent_id = s.agent_id WHERE a.task_id = ?
        )
      `).run(taskId)
      this.database.prepare(`
        DELETE FROM pending_messages WHERE session_id IN (
          SELECT s.session_id FROM agent_sessions s
          JOIN agents a ON a.agent_id = s.agent_id WHERE a.task_id = ?
        )
      `).run(taskId)
      this.database.prepare(`
        DELETE FROM messages WHERE agent_id IN (
          SELECT agent_id FROM agents WHERE task_id = ?
        )
      `).run(taskId)
      // 6. Agent Loaded/Assigned capabilities and Session rows.
      this.database.prepare(`
        DELETE FROM agent_loaded_capabilities WHERE agent_id IN (
          SELECT agent_id FROM agents WHERE task_id = ?
        )
      `).run(taskId)
      this.database.prepare(`
        DELETE FROM agent_assigned_capabilities WHERE agent_id IN (
          SELECT agent_id FROM agents WHERE task_id = ?
        )
      `).run(taskId)
      this.database.prepare(`
        DELETE FROM agent_sessions WHERE agent_id IN (
          SELECT agent_id FROM agents WHERE task_id = ?
        )
      `).run(taskId)
      // 7. Agents leaf-to-root by parent_agent_id.
      const deleteAgents = this.database.prepare(`
        DELETE FROM agents WHERE task_id = ? AND agent_id NOT IN (
          SELECT parent_agent_id FROM agents WHERE parent_agent_id IS NOT NULL
        )
      `)
      const remainingAgents = this.database.prepare(
        'SELECT 1 FROM agents WHERE task_id = ? LIMIT 1'
      )
      for (;;) {
        if (remainingAgents.get(taskId) === undefined) break
        if (deleteAgents.run(taskId).changes === 0) {
          throw lensError('PURGE_REFERENCE_CONFLICT', 'An Agent of this Task is still referenced.', 409)
        }
      }
      // 8. Candidate Artifact metadata no longer referenced by any Result or ContextItem.
      const artifactPathByArtifact = new Map(artifactRows.map((row) => [
        stringField(row, 'artifact_id'),
        stringField(row, 'file_path')
      ]))
      const deletedArtifactPaths: string[] = []
      const deletedArtifactIds: string[] = []
      for (const artifactId of artifactIds) {
        const retained = this.database.prepare(`
          SELECT 1 FROM result_artifacts WHERE artifact_id = ?
          UNION ALL
          SELECT 1 FROM context_items WHERE artifact_id = ?
          LIMIT 1
        `).get(artifactId, artifactId)
        if (retained !== undefined) continue
        const deleted = this.database.prepare('DELETE FROM artifacts WHERE artifact_id = ?').run(artifactId)
        if (deleted.changes > 0) deletedArtifactIds.push(artifactId)
        const path = artifactPathByArtifact.get(artifactId)
        if (path !== undefined && this.database.prepare(
          'SELECT 1 FROM artifacts WHERE file_path = ? LIMIT 1'
        ).get(path) === undefined) {
          deletedArtifactPaths.push(path)
        }
      }
      // 9. Owner-scoped collection revisions; global `tasks` and `calls` bump via
      //    `#write` collection keys.
      const ownerCollectionKeys = new Set<string>([`task:${taskId}:agents`])
      for (const agentId of agentIds) {
        ownerCollectionKeys.add(`agent:${agentId}:runs`)
        ownerCollectionKeys.add(`agent:${agentId}:model-attempts`)
      }
      for (const runId of runIds) ownerCollectionKeys.add(`run:${runId}:steps`)
      for (const stepId of stepIds) {
        const runId = stepRunIds.get(stepId)
        if (runId !== undefined) ownerCollectionKeys.add(`run:${runId}:calls`)
        ownerCollectionKeys.add(`step:${stepId}:attempts`)
        ownerCollectionKeys.add(`step:${stepId}:partitions`)
        ownerCollectionKeys.add(`step:${stepId}:calls`)
      }
      const deletedSessionCollectionKeys = [
        `task:${taskId}:sessions`,
        ...aggregateSessionIds.map((sessionId) => `session:${sessionId}:agents`)
      ]
      const deleteCollectionRevision = this.database.prepare(
        'DELETE FROM collection_revisions WHERE collection_key = ?'
      )
      for (const key of ownerCollectionKeys) deleteCollectionRevision.run(key)
      // 10. Task row last.
      this.database.prepare('DELETE FROM tasks WHERE task_id = ?').run(taskId)
      return {
        value: { ok: true, artifact_paths: deletedArtifactPaths },
        changes: [entity(
          'task', taskId, null, `/api/v1/tasks/${taskId}`, expectedRevision, 'deleted',
          { project_id: stringField(task, 'project_id'), task_id: taskId }
        )],
        collectionKeys: [
          'tasks',
          'calls',
          ...(deletedArtifactIds.length === 0 ? [] : ['artifacts']),
          ...deletedSessionCollectionKeys
        ]
      }
    })
  }

  async cancelRun(agentId: string, runId: string, expectedRevision: number): Promise<CancelRunResult> {
    return this.#write(() => {
      const run = this.#requireRun(runId)
      this.#expectRevision(run, expectedRevision)
      const session = this.#requireSession(stringField(run, 'session_id'))
      if (stringField(session, 'agent_id') !== agentId) throw lensError('RUN_NOT_FOUND', 'Run not found.', 404)
      this.#ensureAgentAggregateSessionActive(this.#requireAgent(agentId))
      if (!['READY', 'RUNNING', 'WAITING'].includes(stringField(run, 'state'))) {
        throw lensError('RUN_TERMINAL', 'The Run is already terminal.', 409)
      }
      const timestamp = now()
      const activeAttempts = this.database.prepare(`
        SELECT ma.* FROM model_attempts ma
        WHERE ma.state IN ('PREPARED','RUNNING') AND (
          ma.step_id IN (SELECT step_id FROM steps WHERE run_id = ?)
          OR ma.operation_run_id = ?
        )
        ORDER BY ma.created_at, ma.attempt_id
      `).all(runId, runId) as Row[]
      const activeCalls = this.database.prepare(`
        SELECT c.* FROM calls c JOIN steps st ON st.step_id = c.step_id
        WHERE st.run_id = ? AND c.lifecycle_state IN ('WAITING','QUEUED','RUNNING')
        ORDER BY c.call_ordinal, c.call_id
      `).all(runId) as Row[]
      const activeSteps = this.database.prepare(`
        SELECT * FROM steps WHERE run_id = ? AND state IN ('RUNNING','WAITING')
        ORDER BY step_ordinal, step_id
      `).all(runId) as Row[]
      const partitionsBefore = this.database.prepare(`
        SELECT partitions.* FROM call_partitions AS partitions
        JOIN steps ON steps.step_id = partitions.step_id
        WHERE steps.run_id = ? ORDER BY partitions.partition_ordinal, partitions.partition_id
      `).all(runId) as Row[]
      const ledgerAttempts = this.database.prepare(`
        SELECT DISTINCT attempts.* FROM model_attempts AS attempts
        JOIN steps ON steps.step_id = attempts.step_id
        WHERE steps.run_id = ? AND steps.state IN ('RUNNING','WAITING')
          AND attempts.attempt_kind = 'agent'
          AND (
            attempts.state IN ('PREPARED','RUNNING')
            OR EXISTS (SELECT 1 FROM calls WHERE calls.attempt_id = attempts.attempt_id)
          )
        ORDER BY attempts.created_at, attempts.attempt_id
      `).all(runId) as Row[]
      const executingCallIds = activeCalls
        .filter((call) => stringField(call, 'lifecycle_state') === 'RUNNING')
        .map((call) => stringField(call, 'call_id'))
      const autoReviewCallIds = activeCalls
        .filter((call) => stringField(call, 'lifecycle_state') === 'WAITING'
          && nullableField(call, 'wait_reason') === 'policy_review')
        .map((call) => stringField(call, 'call_id'))
      this.database.prepare(`
        UPDATE model_attempts SET state = 'TERMINAL', outcome = 'cancelled', ended_at = ?, error_code = 'WORKER_CANCELLED', revision = revision + 1
        WHERE state IN ('PREPARED','RUNNING') AND (
          step_id IN (SELECT step_id FROM steps WHERE run_id = ?)
          OR operation_run_id = ?
        )
      `).run(timestamp, runId, runId)
      this.database.prepare(`
        UPDATE steps SET state = 'TERMINAL', outcome = 'cancelled', stream_closed = 1,
          stream_closed_at = coalesce(stream_closed_at, ?), ended_at = ?,
          error_code = 'WORKER_CANCELLED', revision = revision + 1
        WHERE run_id = ? AND state IN ('RUNNING','WAITING')
      `).run(timestamp, timestamp, runId)
      for (const call of activeCalls) {
        const executing = stringField(call, 'lifecycle_state') === 'RUNNING'
        this.#completeCancelledCall(
          call,
          timestamp,
          'cancelled',
          executing ? 'OUTCOME_UNKNOWN' : 'WORKER_CANCELLED',
          executing
        )
      }
      this.database.prepare(`
        UPDATE call_partitions SET is_closed = 1, completed_at = coalesce(completed_at, ?)
        WHERE step_id IN (SELECT step_id FROM steps WHERE run_id = ?)
      `).run(timestamp, runId)
      const abortedGroups = this.#abortOpenTurnGroups(stringField(session, 'session_id'), timestamp)
      const partialMessages: PartialAttemptMessageRefs[] = []
      const ledgers: AttemptLedgerRefs[] = []
      for (const attempt of ledgerAttempts) {
        const step = this.#requireStep(stringField(attempt, 'step_id'))
        const hasCalls = this.database.prepare(
          'SELECT 1 FROM calls WHERE attempt_id = ? LIMIT 1'
        ).get(stringField(attempt, 'attempt_id')) !== undefined
        const partial = this.#appendCancelledAttemptPartialMessage(
          attempt, step, session, timestamp, !hasCalls
        )
        if (partial !== null) partialMessages.push(partial)
        if (hasCalls) {
          const ledger = this.#appendAttemptLedger(
            attempt,
            step,
            session,
            timestamp,
            'cancelled',
            partial?.messageId ?? nullableField(step, 'assistant_message_id')
          )
          if (ledger !== null) ledgers.push(ledger)
        }
      }
      this.database.prepare(`
        UPDATE runs SET state = 'TERMINAL', outcome = 'cancelled', ended_at = ?, error_code = 'WORKER_CANCELLED', revision = revision + 1
        WHERE run_id = ?
      `).run(timestamp, runId)
      const pendingRun = this.#ensurePendingRun(stringField(run, 'session_id'), timestamp)
      const partitionsAfter = this.database.prepare(`
        SELECT partitions.* FROM call_partitions AS partitions
        JOIN steps ON steps.step_id = partitions.step_id
        WHERE steps.run_id = ? ORDER BY partitions.partition_ordinal, partitions.partition_id
      `).all(runId) as Row[]
      const changedPartitions = partitionsAfter.filter((partition) => {
        const before = partitionsBefore.find((candidate) =>
          stringField(candidate, 'partition_id') === stringField(partition, 'partition_id'))
        return before !== undefined
          && (numberField(before, 'is_closed') !== numberField(partition, 'is_closed')
            || nullableField(before, 'completed_at') !== nullableField(partition, 'completed_at'))
      })
      const resultRows = activeCalls.map((call) => ({
        call,
        resultId: (() => {
          const resultId = this.database.prepare(
            'SELECT result_id FROM results WHERE call_id = ?'
          ).pluck().get(stringField(call, 'call_id')) as string | undefined
          if (resultId === undefined) {
            throw lensError('STORE_CONSTRAINT_FAILED', 'A cancelled Call is missing its Result.', 503)
          }
          return resultId
        })()
      }))
      const contextChanged = abortedGroups.length > 0
        || partialMessages.some((partial) => partial.contextItemId !== null && partial.created)
        || ledgers.some((ledger) => ledger.created)
      return {
        value: {
          run: this.#runSummary(runId),
          activeAttemptIds: activeAttempts.map((attempt) => stringField(attempt, 'attempt_id')),
          executingCallIds,
          autoReviewCallIds
        },
        changes: [
          ...activeAttempts.map((attempt) => entity(
            'model_attempt', stringField(attempt, 'attempt_id'),
            nullableField(attempt, 'step_id') ?? nullableField(attempt, 'operation_id'),
            `/api/v1/model-attempts/${stringField(attempt, 'attempt_id')}`,
            numberField(attempt, 'revision') + 1, 'updated'
          )),
          ...changedPartitions.map((partition) => entity(
            'partition', stringField(partition, 'partition_id'), stringField(partition, 'step_id'),
            `/api/v1/steps/${stringField(partition, 'step_id')}/partitions`, null, 'updated'
          )),
          ...activeSteps.map((step) => entity(
            'step', stringField(step, 'step_id'), runId, `/api/v1/runs/${runId}/steps`,
            numberField(step, 'revision') + 1, 'updated'
          )),
          ...resultRows.flatMap(({ call, resultId }) => [
            entity(
              'call', stringField(call, 'call_id'), nullableField(call, 'step_id'),
              `/api/v1/calls/${stringField(call, 'call_id')}`,
              numberField(call, 'revision') + 1, 'updated'
            ),
            entity('result', resultId, stringField(call, 'call_id'), `/api/v1/results/${resultId}`, null, 'created')
          ]),
          ...partialMessages.filter((partial) => partial.created).flatMap((partial) => [
            entity('message', partial.messageId, agentId, `/api/v1/messages/${partial.messageId}`, 0, 'created'),
            ...(partial.contextItemId === null ? [] : [entity(
              'context_item', partial.contextItemId, agentId,
              `/api/v1/agents/${agentId}/context`, 0, 'created'
            )])
          ]),
          ...ledgers.filter((ledger) => ledger.created).flatMap((ledger) => [
            entity('message', ledger.messageId, agentId, `/api/v1/messages/${ledger.messageId}`, 0, 'created'),
            entity('turn_group', ledger.turnGroupId, stringField(session, 'session_id'),
              `/api/v1/agents/${agentId}/context/turn-groups`, 0, 'created'),
            entity('context_item', ledger.contextItemId, agentId,
              `/api/v1/agents/${agentId}/context`, 0, 'created')
          ]),
          ...abortedGroups.map((group) => entity(
            'turn_group', stringField(group, 'turn_group_id'), stringField(session, 'session_id'),
            `/api/v1/agents/${agentId}/context/turn-groups`, numberField(group, 'revision') + 1, 'updated'
          )),
          ...(contextChanged ? [entity(
            'session', stringField(session, 'session_id'), agentId,
            `/api/v1/agents/${agentId}`, null, 'updated'
          )] : []),
          ...(pendingRun === null ? [] : [entity(
            'run', stringField(pendingRun, 'run_id'), stringField(session, 'session_id'),
            `/api/v1/agents/${agentId}/runs`, 0, 'created'
          )]),
          entity('run', runId, stringField(run, 'session_id'), `/api/v1/agents/${agentId}/runs`, expectedRevision + 1, 'updated')
        ],
        collectionKeys: [
          'calls',
          `agent:${agentId}:runs`,
          `agent:${agentId}:model-attempts`,
          `run:${runId}:steps`,
          `run:${runId}:calls`,
          ...activeSteps.map((step) => `step:${stringField(step, 'step_id')}:partitions`),
          ...activeSteps.map((step) => `step:${stringField(step, 'step_id')}:calls`)
        ]
      }
    })
  }

  async createDirectCall(input: {
    readonly clientId: string
    readonly idempotencyKey: string
    readonly projectId: string
    readonly sessionId?: string
    readonly requestDigest: string
    readonly requestedCapability: string
    readonly definition: DefinitionSnapshot
    readonly arguments: Readonly<Record<string, unknown>>
    readonly effectScope: string
    readonly concurrency: ConcurrencyAnalysis
    readonly workspaceId: string
    readonly initialState?: 'QUEUED' | 'WAITING_USER'
    readonly userPrompt?: Readonly<Record<string, unknown>> | null
  }): Promise<Row> {
    return this.#write(() => {
      this.#ensureProjectActive(this.#requireProject(input.projectId))
      this.#requireWorkspaceInProject(input.projectId, input.workspaceId)
      if (input.sessionId !== undefined) {
        const session = this.#requireAggregateSession(input.sessionId)
        this.#ensureAggregateSessionActive(session)
        if (stringField(session, 'project_id') !== input.projectId) {
          throw lensError('PROJECT_NOT_FOUND', 'The Session does not belong to the Project.', 404)
        }
      }
      const previous = this.database.prepare(`
        SELECT * FROM calls WHERE client_id = ? AND client_request_id = ?
      `).get(input.clientId, input.idempotencyKey) as Row | undefined
      if (previous !== undefined) {
        if (stringField(previous, 'client_request_digest') !== input.requestDigest) {
          throw lensError('DIRECT_REQUEST_KEY_CONFLICT', 'The request key is bound to different content.', 409)
        }
        return { value: callSummary(previous), changes: [] }
      }
      const callId = createId('call')
      const timestamp = now()
      const initialState = input.initialState ?? 'QUEUED'
      const lifecycle = canonicalCallAdmission(initialState)
      this.database.prepare(`
        INSERT INTO calls(
          call_id, session_id, source, requested_capability, capability_id,
           capability_definition_digest, arguments_json, effect_scope,
           concurrency_json, state, lifecycle_state, wait_reason, client_id, client_request_id,
           client_request_digest, created_at, user_prompt_json, workspace_id
         ) VALUES (?, ?, 'user', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       `).run(
         callId,
         input.sessionId ?? null,
         input.requestedCapability,
        input.definition.definition.id,
        input.definition.definitionDigest,
        canonicalJson(input.arguments),
        input.effectScope,
         canonicalJson(input.concurrency),
         initialState,
         lifecycle.state,
         lifecycle.waitReason,
         input.clientId,
         input.idempotencyKey,
         input.requestDigest,
         timestamp,
         input.userPrompt === undefined || input.userPrompt === null ? null : canonicalJson(input.userPrompt),
         input.workspaceId
       )
      return {
        value: callSummary(this.#requireCall(callId)),
        changes: [entity('call', callId, null, `/api/v1/calls/${callId}`, 0, 'created')],
        collectionKeys: ['calls']
      }
    })
  }

  directCallReplay(clientId: string, idempotencyKey: string, requestDigest: string): Row | null {
    const previous = this.database.prepare(`
      SELECT * FROM calls WHERE client_id = ? AND client_request_id = ?
    `).get(clientId, idempotencyKey) as Row | undefined
    if (previous === undefined) return null
    if (stringField(previous, 'client_request_digest') !== requestDigest) {
      throw lensError('DIRECT_REQUEST_KEY_CONFLICT', 'The request key is bound to different content.', 409)
    }
    return callSummary(previous)
  }

  async startCall(callId: string, expectedRevision: number): Promise<Row> {
    return this.#write(() => {
      const call = this.#requireCall(callId)
      this.#ensureCallAggregateSessionActive(call)
      this.#expectRevision(call, expectedRevision)
      if (stringField(call, 'lifecycle_state') !== 'QUEUED') {
        throw lensError('CALL_STATE_CONFLICT', 'The Call is not queued.', 409)
      }
      const partitionId = nullableField(call, 'partition_id')
      if (partitionId !== null) {
        const partition = this.database.prepare('SELECT * FROM call_partitions WHERE partition_id = ?').get(partitionId) as Row
        const parentCallId = nullableField(call, 'parent_call_id')
        const blocker = parentCallId === null
          ? this.database.prepare(`
              SELECT 1 FROM call_partitions
              WHERE attempt_id = ? AND partition_ordinal < ? AND completed_at IS NULL LIMIT 1
            `).get(stringField(partition, 'attempt_id'), numberField(partition, 'partition_ordinal'))
          : this.database.prepare(`
              SELECT 1 FROM call_partitions p
              WHERE p.attempt_id = ? AND p.partition_ordinal < ? AND p.completed_at IS NULL
                AND NOT EXISTS (
                  SELECT 1 FROM calls parent
                  WHERE parent.call_id = ? AND parent.partition_id = p.partition_id
                    AND parent.attempt_id = p.attempt_id
                    AND parent.requested_capability = 'programmatic_tool_run'
                    AND parent.lifecycle_state = 'RUNNING'
                )
              LIMIT 1
            `).get(
              stringField(partition, 'attempt_id'),
              numberField(partition, 'partition_ordinal'),
              parentCallId
            )
        if (blocker !== undefined) throw lensError('PARTITION_CONFLICT', 'A previous Partition is not complete.', 409)
        if (stringField(partition, 'kind') === 'serial') {
          const other = this.database.prepare(`
            SELECT 1 FROM calls WHERE partition_id = ? AND call_id <> ? LIMIT 1
          `).get(partitionId, callId)
          if (other !== undefined) throw lensError('PARTITION_CONFLICT', 'A serial Partition contains multiple Calls.', 409)
        }
        this.database.prepare(`
          UPDATE call_partitions SET started_at = coalesce(started_at, ?) WHERE partition_id = ?
        `).run(now(), partitionId)
      }
      const timestamp = now()
      this.database.prepare(`
        UPDATE calls SET lifecycle_state = 'RUNNING', wait_reason = NULL,
          started_at = ?, revision = revision + 1 WHERE call_id = ?
      `).run(timestamp, callId)
      return {
        value: callSummary(this.#requireCall(callId)),
        changes: [entity('call', callId, nullableField(call, 'step_id'), `/api/v1/calls/${callId}`, expectedRevision + 1, 'updated')],
        collectionKeys: ['calls']
      }
    })
  }

  async pauseCallForUser(input: {
    readonly callId: string
    readonly expectedRevision: number
    readonly prompt: Readonly<Record<string, unknown>>
    readonly continuation?: Readonly<Record<string, unknown>>
  }): Promise<Row> {
    return this.#write<Row>(() => {
      const call = this.#requireCall(input.callId)
      this.#ensureCallAggregateSessionActive(call)
      this.#expectRevision(call, input.expectedRevision)
      if (stringField(call, 'lifecycle_state') !== 'RUNNING') {
        throw lensError('CALL_STATE_CONFLICT', 'The Call is not executing.', 409)
      }
      const promptJson = canonicalJson(input.prompt)
      const continuationJson = input.continuation === undefined
        ? null
        : canonicalJson(input.continuation)
      this.database.prepare(`
        UPDATE calls SET lifecycle_state = 'WAITING', wait_reason = 'user_input',
          outcome = NULL, error_code = NULL,
          user_prompt_json = ?, adapter_state_json = ?, revision = revision + 1
        WHERE call_id = ?
      `).run(promptJson, continuationJson, input.callId)
      return {
        value: { call: callSummary(this.#requireCall(input.callId)), result: null },
        changes: [entity(
          'call', input.callId, nullableField(call, 'step_id'), `/api/v1/calls/${input.callId}`,
          input.expectedRevision + 1, 'updated'
        )],
        collectionKeys: ['calls']
      }
    })
  }

  async completeCall(input: {
    readonly callId: string
    readonly expectedRevision: number
    readonly outcome: 'success' | 'failed' | 'cancelled' | 'interrupted'
    readonly text: string | null
    readonly structured: unknown
    readonly truncated: boolean
    readonly errorCode: string | null
    readonly outcomeUnknown?: boolean
    readonly artifacts?: readonly {
      readonly artifactId: string
      readonly filePath: string
      readonly sha256: string
      readonly byteLength: number
      readonly mediaType: string
    }[]
  }): Promise<Row> {
    return this.#write(() => {
      const call = this.#requireCall(input.callId)
      this.#ensureCallAggregateSessionActive(call)
      this.#expectRevision(call, input.expectedRevision)
      if (stringField(call, 'lifecycle_state') !== 'RUNNING') {
        throw lensError('CALL_STATE_CONFLICT', 'The Call is not executing.', 409)
      }
      if (nullableField(call, 'parent_call_id') === null
        && stringField(call, 'requested_capability') === 'programmatic_tool_run') {
        const unfinishedNested = this.database.prepare(`
          SELECT 1 FROM calls WHERE parent_call_id = ? AND lifecycle_state <> 'TERMINAL' LIMIT 1
        `).get(input.callId)
        if (unfinishedNested !== undefined) {
          throw lensError('CALL_STATE_CONFLICT', 'The Programmatic Tool Call still has active nested Calls.', 409)
        }
      }
      const timestamp = now()
      const resultId = this.#insertResult(call, timestamp, input.text, input.structured, input.truncated)
      for (const [ordinal, artifact] of (input.artifacts ?? []).entries()) {
        this.database.prepare(`
          INSERT INTO artifacts(
            artifact_id, producer_call_id, file_path, sha256, byte_length, media_type, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          artifact.artifactId,
          input.callId,
          artifact.filePath,
          artifact.sha256,
          artifact.byteLength,
          artifact.mediaType,
          timestamp
        )
        this.database.prepare(`
          INSERT INTO result_artifacts(result_id, artifact_id, ordinal) VALUES (?, ?, ?)
        `).run(resultId, artifact.artifactId, ordinal + 1)
      }
      this.database.prepare(`
        UPDATE calls SET lifecycle_state = 'TERMINAL', wait_reason = NULL, state = 'COMPLETED',
          outcome = ?, outcome_unknown = ?,
          error_code = ?, user_prompt_json = NULL, adapter_state_json = NULL,
          completed_at = ?, revision = revision + 1 WHERE call_id = ?
      `).run(
        input.outcome,
        input.outcomeUnknown === true ? 1 : 0,
        input.errorCode,
        timestamp,
        input.callId
      )
      const partitionId = nullableField(call, 'partition_id')
      const partitionBefore = partitionId === null
        ? undefined
        : this.database.prepare('SELECT * FROM call_partitions WHERE partition_id = ?').get(partitionId) as Row | undefined
      if (partitionId !== null) {
        const pending = this.database.prepare(`
          SELECT 1 FROM calls WHERE partition_id = ? AND lifecycle_state <> 'TERMINAL' LIMIT 1
        `).get(partitionId)
        const closed = this.database.prepare(`
          SELECT is_closed FROM call_partitions WHERE partition_id = ?
        `).pluck().get(partitionId) as number
        if (pending === undefined && closed === 1) {
          this.database.prepare(`UPDATE call_partitions SET completed_at = ? WHERE partition_id = ?`).run(timestamp, partitionId)
        }
      }
      const partitionAfter = partitionId === null
        ? undefined
        : this.database.prepare('SELECT * FROM call_partitions WHERE partition_id = ?').get(partitionId) as Row | undefined
      const partitionCompleted = partitionBefore !== undefined && partitionAfter !== undefined
        && nullableField(partitionBefore, 'completed_at') !== nullableField(partitionAfter, 'completed_at')
      const partitionStepId = partitionAfter === undefined ? null : stringField(partitionAfter, 'step_id')
      return {
        value: this.resultDocument(resultId),
        changes: [
          entity('call', input.callId, nullableField(call, 'step_id'), `/api/v1/calls/${input.callId}`, input.expectedRevision + 1, 'updated'),
          entity('result', resultId, input.callId, `/api/v1/results/${resultId}`, null, 'created'),
          ...(partitionCompleted && partitionId !== null && partitionStepId !== null ? [entity(
            'partition', partitionId, partitionStepId,
            `/api/v1/steps/${partitionStepId}/partitions`, null, 'updated'
          )] : []),
          ...(input.artifacts ?? []).map((artifact) => entity(
            'artifact', artifact.artifactId, input.callId,
            `/api/v1/artifacts/${artifact.artifactId}/metadata`, null, 'created'
          ))
        ],
        collectionKeys: [
          'calls',
          ...(partitionCompleted && partitionStepId !== null ? [`step:${partitionStepId}:partitions`] : [])
        ]
      }
    })
  }

  async decideCall(
    callId: string,
    expectedRevision: number,
    decision: 'approve' | 'reject' | 'cancel'
  ): Promise<Row> {
    return this.#write<Row>(() => {
      const call = this.#requireCall(callId)
      this.#ensureCallAggregateSessionActive(call)
      this.#expectRevision(call, expectedRevision)
      const state = stringField(call, 'lifecycle_state')
      const waitReason = nullableField(call, 'wait_reason')
      if (decision === 'approve' || decision === 'reject') {
        if (state !== 'WAITING' || waitReason !== 'user_input') {
          throw lensError('CALL_STATE_CONFLICT', 'The Call is not waiting for the user.', 409)
        }
      }
      if (decision === 'approve') {
        if (nullableField(call, 'capability_id') === 'ask_user') {
          throw lensError('CALL_STATE_CONFLICT', 'Ask User Calls require an answer payload.', 409)
        }
        const prompt = nullableField(call, 'user_prompt_json') === null
          ? null
          : asRecord(parseJsonValue(stringField(call, 'user_prompt_json')))
        if (prompt?.kind === 'mcp_input_required') {
          throw lensError('CALL_STATE_CONFLICT', 'MCP input-required Calls require an answer payload.', 409)
        }
        this.database.prepare(`
          UPDATE calls SET lifecycle_state = 'QUEUED', wait_reason = NULL,
            revision = revision + 1 WHERE call_id = ?
        `).run(callId)
        return {
          value: { call: callSummary(this.#requireCall(callId)), result: null },
          changes: [entity('call', callId, nullableField(call, 'step_id'), `/api/v1/calls/${callId}`, expectedRevision + 1, 'updated')],
          collectionKeys: ['calls']
        }
      }
      if (!['WAITING', 'QUEUED', 'RUNNING'].includes(state)) {
        throw lensError('CALL_STATE_CONFLICT', 'The Call is already terminal.', 409)
      }
      const timestamp = now()
      const outcomeUnknown = state === 'RUNNING'
      this.#completeCancelledCall(
        call,
        timestamp,
        'cancelled',
        decision === 'reject' ? 'user_rejected' : 'WORKER_CANCELLED',
        outcomeUnknown
      )
      const result = this.database.prepare('SELECT result_id FROM results WHERE call_id = ?').pluck().get(callId) as string
      return {
        value: { call: callSummary(this.#requireCall(callId)), result: this.resultDocument(result) },
        changes: [
          entity('call', callId, nullableField(call, 'step_id'), `/api/v1/calls/${callId}`, expectedRevision + 1, 'updated'),
          entity('result', result, callId, `/api/v1/results/${result}`, null, 'created')
        ],
        collectionKeys: ['calls']
      }
    })
  }

  async answerCall(callId: string, expectedRevision: number, answer: unknown): Promise<Row> {
    const initialCall = this.#requireCall(callId)
    this.#expectRevision(initialCall, expectedRevision)
    const initialState = stringField(initialCall, 'lifecycle_state')
    const initialWaitReason = nullableField(initialCall, 'wait_reason')
    const initialPrompt = nullableField(initialCall, 'user_prompt_json') === null
      ? null
      : parseJsonValue(stringField(initialCall, 'user_prompt_json'))
    const initialPromptRecord = asRecord(initialPrompt)
    const mcpResponses = initialState === 'WAITING'
      && initialWaitReason === 'user_input'
      && initialPromptRecord?.kind === 'mcp_input_required'
      ? prepareMcpAnswer(
          initialPromptRecord,
          parseOptionalJsonRecord(nullableField(initialCall, 'adapter_state_json')),
          answer
        )
      : null
    return this.#write<Row>(() => {
      const call = this.#requireCall(callId)
      this.#ensureCallAggregateSessionActive(call)
      this.#expectRevision(call, expectedRevision)
      if (stringField(call, 'lifecycle_state') !== 'WAITING'
        || nullableField(call, 'wait_reason') !== 'user_input') {
        throw lensError('CALL_STATE_CONFLICT', 'The Call is not waiting for a user answer.', 409)
      }
      const prompt = nullableField(call, 'user_prompt_json') === null
        ? policyApprovalPrompt(call)
        : parseJsonValue(stringField(call, 'user_prompt_json'))
      const promptRecord = asRecord(prompt)
      if (promptRecord?.kind === 'policy_approval') {
        const decision = policyDecision(answer)
        if (decision === null) {
          throw lensError('USER_INPUT_INVALID', 'The policy answer must be approve or reject.', 422)
        }
        if (decision === 'approve') {
          this.database.prepare(`
            UPDATE calls SET lifecycle_state = 'QUEUED', wait_reason = NULL,
              user_prompt_json = NULL, revision = revision + 1
            WHERE call_id = ?
          `).run(callId)
          return {
            value: { call: callSummary(this.#requireCall(callId)), result: null },
            changes: [entity('call', callId, nullableField(call, 'step_id'), `/api/v1/calls/${callId}`, expectedRevision + 1, 'updated')],
            collectionKeys: ['calls']
          }
        }
        const timestamp = now()
        this.#completeCancelledCall(call, timestamp, 'cancelled', 'user_rejected', false)
        const resultId = this.database.prepare('SELECT result_id FROM results WHERE call_id = ?').pluck().get(callId) as string
        return {
          value: { call: callSummary(this.#requireCall(callId)), result: this.resultDocument(resultId) },
          changes: [
            entity('call', callId, nullableField(call, 'step_id'), `/api/v1/calls/${callId}`, expectedRevision + 1, 'updated'),
            entity('result', resultId, callId, `/api/v1/results/${resultId}`, null, 'created')
          ],
          collectionKeys: ['calls']
        }
      }
      validateUserAnswer(promptRecord, answer)
      if (promptRecord?.kind === 'mcp_input_required') {
        const continuation = parseOptionalJsonRecord(nullableField(call, 'adapter_state_json'))
        if (continuation === null || continuation.version !== 'mcp-input-state-v1') {
          throw lensError('CALL_STATE_CONFLICT', 'The MCP continuation state is missing.', 409)
        }
        const responses = mcpResponses
        if (responses === null) {
          throw lensError('USER_INPUT_INVALID', 'MCP input responses could not be validated.', 422)
        }
        const nextContinuation = {
          ...continuation,
          inputResponses: responses
        }
        this.database.prepare(`
          UPDATE calls SET lifecycle_state = 'QUEUED', wait_reason = NULL, user_prompt_json = NULL,
            adapter_state_json = ?, revision = revision + 1 WHERE call_id = ?
        `).run(canonicalJson(nextContinuation), callId)
        return {
          value: { call: callSummary(this.#requireCall(callId)), result: null },
          changes: [entity(
            'call', callId, nullableField(call, 'step_id'), `/api/v1/calls/${callId}`,
            expectedRevision + 1, 'updated'
          )],
          collectionKeys: ['calls']
        }
      }
      const timestamp = now()
      const resultId = this.#insertResult(
        call,
        timestamp,
        typeof answer === 'string' ? answer : null,
        { answer },
        false
      )
      this.database.prepare(`
        UPDATE calls SET lifecycle_state = 'TERMINAL', wait_reason = NULL, state = 'COMPLETED',
          outcome = 'success', error_code = NULL,
          user_prompt_json = NULL, adapter_state_json = NULL,
          completed_at = ?, revision = revision + 1 WHERE call_id = ?
      `).run(timestamp, callId)
      return {
        value: { call: callSummary(this.#requireCall(callId)), result: this.resultDocument(resultId) },
        changes: [
          entity('call', callId, nullableField(call, 'step_id'), `/api/v1/calls/${callId}`, expectedRevision + 1, 'updated'),
          entity('result', resultId, callId, `/api/v1/results/${resultId}`, null, 'created')
        ],
        collectionKeys: ['calls']
      }
    })
  }

  callDetail(callId: string): Row {
    const call = this.database.prepare(`
      SELECT c.*, p.partition_ordinal, p.kind AS partition_kind, s.run_id,
        ag.agent_id AS owner_agent_id, ag.session_id AS aggregate_session_id
      FROM calls c LEFT JOIN call_partitions p ON p.partition_id = c.partition_id
      LEFT JOIN steps s ON s.step_id = c.step_id
      LEFT JOIN runs r ON r.run_id = s.run_id
      LEFT JOIN agent_sessions ase ON ase.session_id = r.session_id
      LEFT JOIN agents ag ON ag.agent_id = ase.agent_id
      WHERE c.call_id = ?
    `).get(callId) as Row | undefined
    if (call === undefined) throw lensError('CALL_NOT_FOUND', 'Call not found.', 404)
    const resultId = this.database.prepare('SELECT result_id FROM results WHERE call_id = ?').pluck().get(callId) as string | undefined
    return {
      summary: callSummary(call),
      provider_call_id: nullableField(call, 'provider_call_id'),
      parent_call_id: nullableField(call, 'parent_call_id'),
      arguments: call.arguments_json === null ? null : JSON.parse(stringField(call, 'arguments_json')),
      concurrency: JSON.parse(stringField(call, 'concurrency_json')),
      user_prompt: nullableField(call, 'user_prompt_json') === null
        ? null
        : parseJsonValue(stringField(call, 'user_prompt_json')),
      result_id: resultId ?? null,
      agent_id: nullableField(call, 'owner_agent_id'),
      aggregate_session_id: nullableField(call, 'aggregate_session_id')
    }
  }

  callExecutionDetail(callId: string): Row {
    const detail = this.callDetail(callId)
    const call = this.#requireCall(callId)
    const adapterState = nullableField(call, 'adapter_state_json')
    return {
      ...detail,
      continuation: adapterState === null ? undefined : parseJsonValue(adapterState)
    }
  }

  callsPage(filter: CallPageFilter = {}, window?: StorePageWindow): StoreWindowedPage<Row> {
    const transaction = this.database.transaction(() => {
      const clauses: string[] = []
      const parameters: Array<string | number> = []
      if (filter.projectId !== undefined) {
        clauses.push(`COALESCE(
          (SELECT project_id FROM workspaces WHERE workspace_id = c.workspace_id),
          (SELECT project_id FROM sessions WHERE session_id = c.session_id),
          (SELECT task.project_id FROM steps
            JOIN runs ON runs.run_id = steps.run_id
            JOIN agent_sessions AS runtime ON runtime.session_id = runs.session_id
            JOIN agents ON agents.agent_id = runtime.agent_id
            JOIN tasks AS task ON task.task_id = agents.task_id
            WHERE steps.step_id = c.step_id)
        ) = ?`)
        parameters.push(filter.projectId)
      }
      if (filter.source !== undefined) { clauses.push('c.source = ?'); parameters.push(filter.source) }
      if (filter.state !== undefined) { clauses.push('c.lifecycle_state = ?'); parameters.push(filter.state) }
      if (filter.waitReason !== undefined) { clauses.push('c.wait_reason = ?'); parameters.push(filter.waitReason) }
      if (filter.outcome !== undefined) { clauses.push('c.outcome = ?'); parameters.push(filter.outcome) }
      if (filter.yielded !== undefined) {
        clauses.push(filter.yielded ? 'c.yielded_at IS NOT NULL' : 'c.yielded_at IS NULL')
      }
      const after = pairCursor(window?.after, 'string', 'string')
      if (after !== null) {
        clauses.push('(c.created_at > ? OR (c.created_at = ? AND c.call_id > ?))')
        parameters.push(after[0], after[0], after[1])
      }
      const where = clauses.length === 0 ? '' : `WHERE ${clauses.join(' AND ')}`
      const revision = this.#collectionRevision('calls')
      assertPageRevision(revision, window)
      const rows = this.database.prepare(`
        SELECT c.*, p.partition_ordinal, p.kind AS partition_kind FROM calls c
        LEFT JOIN call_partitions p ON p.partition_id = c.partition_id
        ${where} ORDER BY c.created_at, c.call_id LIMIT ?
      `).all(...parameters, sqlPageLimit(window)) as Row[]
      return finishWindowedPage(rows, revision, window, callSummary)
    })
    return transaction()
  }

  resultDocument(resultId: string): Row {
    const row = this.database.prepare(`SELECT * FROM results WHERE result_id = ?`).get(resultId) as Row | undefined
    if (row === undefined) throw lensError('RESULT_NOT_FOUND', 'Result not found.', 404)
    const call = this.#requireCall(stringField(row, 'call_id'))
    const artifacts = this.database.prepare(`
      SELECT artifact_id FROM result_artifacts WHERE result_id = ? ORDER BY ordinal
    `).pluck().all(resultId) as string[]
    return {
      result_id: resultId,
      call_id: stringField(row, 'call_id'),
      outcome: stringField(call, 'outcome'),
      text: nullableField(row, 'normalized_text'),
      structured: row.structured_json === null ? null : JSON.parse(stringField(row, 'structured_json')),
      artifact_ids: artifacts,
      truncated: numberField(row, 'truncated') === 1,
      created_at: stringField(row, 'created_at')
    }
  }

  artifactDocument(artifactId: string): Row {
    return artifactDocument(this.#requireArtifact(artifactId))
  }

  artifactMetadata(artifactId: string): Row {
    return artifactMetadata(this.#artifactMetadataRow(artifactId))
  }

  assertProjectAccess(
    entityType:
      | 'project' | 'workspace' | 'task' | 'session' | 'agent' | 'message'
      | 'turn_group'
      | 'pending_message' | 'run' | 'step' | 'model_attempt' | 'partition'
      | 'call' | 'context_item' | 'context_override' | 'result' | 'artifact'
      | 'capability_assignment' | 'loaded_capability',
    entityId: string,
    projectId: string
  ): void {
    const actualProjectId = projectIdForEntity.call(this, entityType, entityId)
    if (actualProjectId === null || actualProjectId !== projectId) {
      throw lensError('PROJECT_NOT_FOUND', 'The requested entity does not belong to the Project.', 404)
    }
  }

  artifactsPage(
    filter: ArtifactPageFilter = {},
    window?: StorePageWindow
  ): StoreWindowedPage<Row> {
    const transaction = this.database.transaction(() => {
      const revision = this.#collectionRevision('artifacts')
      assertPageRevision(revision, window)
      const clauses = ['1 = 1']
      const parameters: Array<string | number> = []
      if (filter.projectId !== undefined) {
        clauses.push('COALESCE(direct_workspace.project_id, direct_session.project_id, t.project_id) = ?')
        parameters.push(filter.projectId)
      }
      if (filter.taskId !== undefined) {
        clauses.push('COALESCE(direct_session.task_id, a.task_id) = ?')
        parameters.push(filter.taskId)
      }
      if (filter.sessionId !== undefined) {
        clauses.push('COALESCE(direct_session.session_id, a.session_id) = ?')
        parameters.push(filter.sessionId)
      }
      if (filter.agentId !== undefined) { clauses.push('a.agent_id = ?'); parameters.push(filter.agentId) }
      if (filter.producerCallId !== undefined) {
        clauses.push('artifact.producer_call_id = ?')
        parameters.push(filter.producerCallId)
      }
      if (filter.mediaType !== undefined) {
        clauses.push('artifact.media_type = ?')
        parameters.push(filter.mediaType)
      }
      if (filter.ownership === 'owned') clauses.push('c.call_id IS NOT NULL AND st.step_id IS NOT NULL')
      if (filter.ownership === 'direct') {
        clauses.push("c.call_id IS NOT NULL AND c.source = 'user' AND c.step_id IS NULL")
      }
      const after = pairCursor(window?.after, 'string', 'string')
      if (after !== null) {
        clauses.push('(artifact.created_at > ? OR (artifact.created_at = ? AND artifact.artifact_id > ?))')
        parameters.push(after[0], after[0], after[1])
      }
      const rows = this.database.prepare(`
        SELECT artifact.*,
          COALESCE(direct_workspace.project_id, direct_session.project_id, t.project_id) AS project_id,
          COALESCE(direct_session.task_id, a.task_id) AS task_id,
          COALESCE(direct_session.session_id, a.session_id) AS session_id,
          a.agent_id
        FROM artifacts AS artifact
        LEFT JOIN calls AS c ON c.call_id = artifact.producer_call_id
        LEFT JOIN workspaces AS direct_workspace ON direct_workspace.workspace_id = c.workspace_id
        LEFT JOIN sessions AS direct_session ON direct_session.session_id = c.session_id
        LEFT JOIN steps AS st ON st.step_id = c.step_id
        LEFT JOIN runs AS r ON r.run_id = st.run_id
        LEFT JOIN agent_sessions AS runtime ON runtime.session_id = r.session_id
        LEFT JOIN agents AS a ON a.agent_id = runtime.agent_id
        LEFT JOIN tasks AS t ON t.task_id = a.task_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY artifact.created_at, artifact.artifact_id LIMIT ?
      `).all(...parameters, sqlPageLimit(window)) as Row[]
      return finishWindowedPage(rows, revision, window, artifactMetadata)
    })
    return transaction()
  }

  artifactFile(artifactId: string): {
    readonly path: string
    readonly sha256: string
    readonly byteLength: number
    readonly mediaType: string
  } {
    const row = this.#requireArtifact(artifactId)
    return {
      path: stringField(row, 'file_path'),
      sha256: stringField(row, 'sha256'),
      byteLength: numberField(row, 'byte_length'),
      mediaType: stringField(row, 'media_type')
    }
  }

  async includeResult(resultId: string, agentId: string, expectedContextRevision: number): Promise<Row> {
    return this.withContextPreparationLock(agentId, () => this.#write(() => {
      this.resultDocument(resultId)
      const agent = this.#requireAgent(agentId)
      this.#ensureAgentAggregateSessionActive(agent)
      this.#ensureTaskActive(this.#requireTask(stringField(agent, 'task_id')))
      const session = this.#requireSessionByAgent(agentId)
      if (numberField(session, 'context_revision') !== expectedContextRevision) {
        throw lensError('REVISION_CONFLICT', 'The Context revision changed.', 409)
      }
      const timestamp = now()
      const groupId = createId('turn')
      const itemId = createId('context')
      this.database.prepare(`
        UPDATE agent_sessions SET context_ordinal_high_water = context_ordinal_high_water + 1,
          context_revision = context_revision + 1, updated_at = ? WHERE session_id = ?
      `).run(timestamp, stringField(session, 'session_id'))
      const ordinal = this.database.prepare(
        'SELECT context_ordinal_high_water FROM agent_sessions WHERE session_id = ?'
      ).pluck().get(stringField(session, 'session_id')) as number
      this.database.prepare(`
        INSERT INTO context_turn_groups(turn_group_id, session_id, kind, state, created_at, completed_at)
        VALUES (?, ?, 'singleton', 'COMPLETE', ?, ?)
      `).run(groupId, stringField(session, 'session_id'), timestamp, timestamp)
      this.database.prepare(`
        INSERT INTO context_items(
          context_item_id, session_id, turn_group_id, turn_group_ordinal, ordinal,
          kind, result_id, created_at
        ) VALUES (?, ?, ?, 1, ?, 'result', ?, ?)
      `).run(itemId, stringField(session, 'session_id'), groupId, ordinal, resultId, timestamp)
      const row = this.database.prepare('SELECT * FROM context_items WHERE context_item_id = ?').get(itemId) as Row
      return {
        value: contextItemSummary(row),
        changes: [entity('context_item', itemId, agentId, `/api/v1/agents/${agentId}/context`, 0, 'created')]
      }
    }))
  }

  async editContext(contextItemId: string, expectedRevision: number, bodyText: string): Promise<Row> {
    const item = this.database.prepare(`SELECT * FROM context_items WHERE context_item_id = ?`).get(contextItemId) as Row | undefined
    if (item === undefined) throw lensError('CONTEXT_ITEM_NOT_FOUND', 'Context Item not found.', 404)
    return this.#withContextLock(stringField(item, 'session_id'), () => this.#write(() => {
      const item = this.database.prepare(`SELECT * FROM context_items WHERE context_item_id = ?`).get(contextItemId) as Row | undefined
      if (item === undefined) throw lensError('CONTEXT_ITEM_NOT_FOUND', 'Context Item not found.', 404)
      this.#expectRevision(item, expectedRevision)
      const messageId = nullableField(item, 'message_id')
      if (messageId === null || stringField(item, 'kind') !== 'message') {
        throw lensError('CONTEXT_GROUP_INVALID', 'This Context Item cannot be edited directly.', 422)
      }
      const message = this.database.prepare('SELECT * FROM messages WHERE message_id = ?').get(messageId) as Row
      if (message.structured_json !== null || stringField(message, 'role') === 'assistant') {
        throw lensError('CONTEXT_GROUP_INVALID', 'Structured facts require a Context Override.', 422)
      }
      this.#ensureUnlocked(item)
      const timestamp = now()
      this.database.prepare(`UPDATE messages SET body_text = ?, updated_at = ?, revision = revision + 1 WHERE message_id = ?`).run(bodyText, timestamp, messageId)
      this.database.prepare(`UPDATE context_items SET revision = revision + 1 WHERE context_item_id = ?`).run(contextItemId)
      this.#incrementContextRevision(stringField(item, 'session_id'), timestamp)
      const updated = this.database.prepare('SELECT * FROM context_items WHERE context_item_id = ?').get(contextItemId) as Row
      const agentId = this.#agentIdForSession(stringField(item, 'session_id'))
      return {
        value: contextItemSummary(updated),
        changes: [
          entity('context_item', contextItemId, agentId, `/api/v1/agents/${agentId}/context`, expectedRevision + 1, 'updated'),
          entity('message', messageId, agentId, `/api/v1/messages/${messageId}`, numberField(message, 'revision') + 1, 'updated')
        ]
      }
    }))
  }

  contextOverrideTargets(
    agentId: string,
    turnGroupId: string,
    targetKind?: 'turn_group' | 'context_item' | 'message_part' | 'call'
  ): Page<Row> {
    const session = this.#requireSessionByAgent(agentId)
    const sessionId = stringField(session, 'session_id')
    const group = this.#requireCompleteGroup(turnGroupId, sessionId)
    this.#ensureGroupUnlocked(group)
    const targets = this.#buildOverrideTargets(agentId, session, turnGroupId)
      .filter((target) => targetKind === undefined || target.document.target_kind === targetKind)
    return {
      items: targets.map((target) => target.document),
      next_cursor: null,
      collection_revision: String(numberField(session, 'context_revision'))
    }
  }

  contextOverrides(agentId: string, window?: StorePageWindow): StoreWindowedPage<Row> {
    const transaction = this.database.transaction(() => {
      const session = this.#requireSessionByAgent(agentId)
      const sessionId = stringField(session, 'session_id')
      const parameters: Array<string | number> = [sessionId]
      const after = pairCursor(window?.after, 'string', 'string')
      const keyset = after === null
        ? ''
        : 'AND (o.created_at > ? OR (o.created_at = ? AND o.context_override_id > ?))'
      if (after !== null) parameters.push(after[0], after[0], after[1])
      const revision = String(numberField(session, 'context_revision'))
      assertPageRevision(revision, window)
      const rows = this.database.prepare(`
        SELECT o.*, g.session_id FROM context_overrides o
        JOIN context_turn_groups g ON g.turn_group_id = o.turn_group_id
        WHERE g.session_id = ? ${keyset}
        ORDER BY o.created_at, o.context_override_id LIMIT ?
      `).all(...parameters, sqlPageLimit(window)) as Row[]
      return finishWindowedPage(rows, revision, window, contextOverrideDocument)
    })
    return transaction()
  }

  contextOverride(contextOverrideId: string): Row {
    const row = this.database.prepare(`
      SELECT o.*, g.session_id FROM context_overrides o
      JOIN context_turn_groups g ON g.turn_group_id = o.turn_group_id
      WHERE o.context_override_id = ?
    `).get(contextOverrideId) as Row | undefined
    if (row === undefined) throw lensError('CONTEXT_OVERRIDE_NOT_FOUND', 'Context Override not found.', 404)
    return contextOverrideDocument(row)
  }

  async createContextOverride(input: {
    readonly agentId: string
    readonly turnGroupId: string
    readonly targetKind: 'turn_group' | 'context_item' | 'message_part' | 'call'
    readonly targetKey: string
    readonly mode: 'replace' | 'append_note'
    readonly bodyText: string
    readonly sourceDigest: string
    readonly expectedContextRevision: number
  }): Promise<Row> {
    return this.withContextPreparationLock(input.agentId, () => this.#write(() => {
      const session = this.#requireSessionByAgent(input.agentId)
      if (numberField(session, 'context_revision') !== input.expectedContextRevision) {
        throw lensError('REVISION_CONFLICT', 'The Context revision changed.', 409)
      }
      const group = this.#requireCompleteGroup(input.turnGroupId, stringField(session, 'session_id'))
      this.#ensureGroupUnlocked(group)
      const target = this.#buildOverrideTargets(input.agentId, session, input.turnGroupId)
        .find((candidate) => candidate.document.target_kind === input.targetKind
          && candidate.document.target_key === input.targetKey)
      if (target === undefined) throw lensError('CONTEXT_GROUP_INVALID', 'The Context Override target is invalid.', 422)
      if (target.document.source_digest !== input.sourceDigest) {
        throw lensError('CONTEXT_OVERRIDE_CONFLICT', 'The Context Override source changed.', 409)
      }
      if (target.document.can_create !== true) {
        throw lensError('CONTEXT_OVERRIDE_OVERLAP', 'The Context Override overlaps an existing Override.', 409)
      }
      const overrideId = createId('override')
      const timestamp = now()
      this.database.prepare(`
        INSERT INTO context_overrides(
          context_override_id, turn_group_id, target_kind, target_key, mode,
          body_text, source_digest, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        overrideId,
        input.turnGroupId,
        input.targetKind,
        input.targetKey,
        input.mode,
        input.bodyText,
        input.sourceDigest,
        timestamp,
        timestamp
      )
      this.#incrementContextRevision(stringField(session, 'session_id'), timestamp)
      return {
        value: this.contextOverride(overrideId),
        changes: [entity('context_override', overrideId, input.agentId, `/api/v1/context-overrides/${overrideId}`, 0, 'created')]
      }
    }))
  }

  async updateContextOverride(
    contextOverrideId: string,
    expectedRevision: number,
    mode: 'replace' | 'append_note',
    bodyText: string
  ): Promise<Row> {
    const row = this.database.prepare(`
      SELECT o.*, g.session_id FROM context_overrides o
      JOIN context_turn_groups g ON g.turn_group_id = o.turn_group_id
      WHERE o.context_override_id = ?
    `).get(contextOverrideId) as Row | undefined
    if (row === undefined) throw lensError('CONTEXT_OVERRIDE_NOT_FOUND', 'Context Override not found.', 404)
    return this.#withContextLock(stringField(row, 'session_id'), () => this.#write(() => {
      const row = this.database.prepare(`
        SELECT o.*, g.session_id FROM context_overrides o
        JOIN context_turn_groups g ON g.turn_group_id = o.turn_group_id
        WHERE o.context_override_id = ?
      `).get(contextOverrideId) as Row | undefined
      if (row === undefined) throw lensError('CONTEXT_OVERRIDE_NOT_FOUND', 'Context Override not found.', 404)
      this.#expectRevision(row, expectedRevision)
      const session = this.#requireSession(stringField(row, 'session_id'))
      const agentId = stringField(session, 'agent_id')
      const group = this.#requireCompleteGroup(stringField(row, 'turn_group_id'), stringField(session, 'session_id'))
      this.#ensureGroupUnlocked(group)
      const target = this.#buildOverrideTargets(agentId, session, stringField(row, 'turn_group_id'), contextOverrideId)
        .find((candidate) => candidate.document.target_kind === stringField(row, 'target_kind')
          && candidate.document.target_key === stringField(row, 'target_key'))
      if (target === undefined || target.document.source_digest !== stringField(row, 'source_digest')) {
        throw lensError('CONTEXT_OVERRIDE_CONFLICT', 'The Context Override source changed.', 409)
      }
      const timestamp = now()
      this.database.prepare(`
        UPDATE context_overrides SET mode = ?, body_text = ?, updated_at = ?, revision = revision + 1
        WHERE context_override_id = ?
      `).run(mode, bodyText, timestamp, contextOverrideId)
      this.#incrementContextRevision(stringField(session, 'session_id'), timestamp)
      return {
        value: this.contextOverride(contextOverrideId),
        changes: [entity('context_override', contextOverrideId, agentId, `/api/v1/context-overrides/${contextOverrideId}`, expectedRevision + 1, 'updated')]
      }
    }))
  }

  async deleteContextOverride(contextOverrideId: string, expectedRevision: number): Promise<{ readonly ok: true }> {
    const row = this.database.prepare(`
      SELECT o.*, g.session_id FROM context_overrides o
      JOIN context_turn_groups g ON g.turn_group_id = o.turn_group_id
      WHERE o.context_override_id = ?
    `).get(contextOverrideId) as Row | undefined
    if (row === undefined) throw lensError('CONTEXT_OVERRIDE_NOT_FOUND', 'Context Override not found.', 404)
    return this.#withContextLock(stringField(row, 'session_id'), () => this.#write(() => {
      const row = this.database.prepare(`
        SELECT o.*, g.session_id FROM context_overrides o
        JOIN context_turn_groups g ON g.turn_group_id = o.turn_group_id
        WHERE o.context_override_id = ?
      `).get(contextOverrideId) as Row | undefined
      if (row === undefined) throw lensError('CONTEXT_OVERRIDE_NOT_FOUND', 'Context Override not found.', 404)
      this.#expectRevision(row, expectedRevision)
      const sessionId = stringField(row, 'session_id')
      const agentId = this.#agentIdForSession(sessionId)
      const group = this.#requireCompleteGroup(stringField(row, 'turn_group_id'), sessionId)
      this.#ensureGroupUnlocked(group)
      this.database.prepare('DELETE FROM context_overrides WHERE context_override_id = ?').run(contextOverrideId)
      this.#incrementContextRevision(sessionId, now())
      return {
        value: { ok: true },
        changes: [entity('context_override', contextOverrideId, agentId, `/api/v1/context-overrides/${contextOverrideId}`, expectedRevision, 'deleted')]
      }
    }))
  }

  contextPreview(
    agentId: string,
    expectedContextRevision: number,
    configDigest: string,
    registryDigest: string,
    settings?: ContextBuildSettings,
    pendingSources: readonly ContextItemSource[] = [],
    reuseWorkContextProjection = false
  ): Row {
    const session = this.#requireSessionByAgent(agentId)
    if (numberField(session, 'context_revision') !== expectedContextRevision) {
      throw lensError('REVISION_CONFLICT', 'The Context revision changed.', 409)
    }
    const sessionId = stringField(session, 'session_id')
    const boundary = this.#compactionBoundary(sessionId)
    const allItems = this.database.prepare(`
      SELECT * FROM context_items WHERE session_id = ?
      ORDER BY ordinal, context_item_id
    `).all(sessionId) as Row[]
    for (const groupId of new Set(allItems.map((item) => stringField(item, 'turn_group_id')))) {
      this.#requireCompleteGroup(groupId, sessionId)
    }
    const workItems = allItems.filter((item) =>
      numberField(item, 'visible') === 1
      && (boundary === 0 || numberField(item, 'ordinal') >= boundary)
    )
    const overrides = this.database.prepare(`
      SELECT o.* FROM context_overrides o JOIN context_turn_groups g ON g.turn_group_id = o.turn_group_id
      WHERE g.session_id = ? ORDER BY o.created_at, o.context_override_id
    `).all(sessionId) as Row[]
    const overrideInputs: readonly OverrideInput[] = overrides.map((override) => ({
      id: stringField(override, 'context_override_id'),
      turn_group_id: stringField(override, 'turn_group_id'),
      target_kind: stringField(override, 'target_kind') as OverrideInput['target_kind'],
      target_key: stringField(override, 'target_key'),
      mode: stringField(override, 'mode') as OverrideInput['mode'],
      body_text: stringField(override, 'body_text')
    }))
    const fullSources = allItems.map((item) => this.#contextItemSource(item))
    const workSources = workItems.map((item) => this.#contextItemSource(item))
    const contextSource = buildContextSource(fullSources, configDigest, registryDigest)
    const workSegments = buildProviderNeutralUnits(workSources, overrideInputs)
    const pendingSegments = buildProviderNeutralUnits(pendingSources, [])
    const effectiveSettings = settings ?? defaultContextBuildSettings()
    const boundaryItem = boundary === 0 ? undefined : this.database.prepare(`
      SELECT context_item_id FROM context_items
      WHERE session_id = ? AND kind = 'compaction' AND ordinal = ?
    `).get(sessionId, boundary) as Row | undefined
    const compactionBoundary = boundaryItem === undefined ? null : stringField(boundaryItem, 'context_item_id')
    const workContextSourceDigest = deriveWorkContextSourceDigest({
      fullContextSourceDigest: contextSource.output_digest,
      fullContextRevision: numberField(session, 'context_revision'),
      fullContextHighWater: numberField(session, 'context_ordinal_high_water'),
      compactionBoundary,
      segments: workSegments
    })
    const projectionCacheKey = digestJson({
      version: 'work-context-projection-cache-v1',
      config_digest: configDigest,
      registry_digest: registryDigest,
      settings: effectiveSettings
    })
    const cachedEntry = reuseWorkContextProjection
      ? this.#workContextProjectionCache
        .get(agentId)
        ?.find((entry) => entry.key === projectionCacheKey)
      : undefined
    const canExtendCachedWorkContext = cachedEntry !== undefined
      && hasProviderSegmentPrefix(cachedEntry.sourceSegments, workSegments)
    const effectiveWorkSegments = canExtendCachedWorkContext
      ? [
          ...cachedEntry.workSegments,
          ...workSegments.slice(cachedEntry.sourceSegments.length)
        ]
      : workSegments
    const preparation = prepareWorkContext({
      fullContextRevision: numberField(session, 'context_revision'),
      fullContextHighWater: numberField(session, 'context_ordinal_high_water'),
      compactionBoundary,
      fullContextSourceDigest: contextSource.output_digest,
      workContextSourceDigest,
      segments: effectiveWorkSegments,
      settings: effectiveSettings,
      configDigest,
      requestContextFrameDigest: digestJson({
        version: 'request-context-frame-v1',
        full_context_revision: numberField(session, 'context_revision'),
        full_context_high_water: numberField(session, 'context_ordinal_high_water'),
        pending_seq_high_water: numberField(session, 'pending_seq_high_water'),
        work_segments: effectiveWorkSegments,
        pending_segments: pendingSegments,
        output_reserve_tokens: effectiveSettings.outputReserveTokens,
        safety_margin_tokens: effectiveSettings.safetyMarginTokens
      }),
      pendingSegments,
      overridesById: new Map(overrideInputs.map((override) => [override.id, override]))
    })
    const providerNeutralSegments = projectedSegments(
      effectiveWorkSegments,
      preparation.projection
    )
    const activeWorkSegments = providerNeutralSegments.map(stripProjectionMetadata)
    const budgetDecision = String(preparation.budgetPlan.decision)
    if (reuseWorkContextProjection
      && budgetDecision !== 'reject') {
      const entries = this.#workContextProjectionCache.get(agentId) ?? []
      const withoutCurrent = entries.filter((entry) => entry.key !== projectionCacheKey)
      withoutCurrent.push({
        key: projectionCacheKey,
        sourceSegments: workSegments,
        workSegments: activeWorkSegments
      })
      this.#workContextProjectionCache.set(agentId, withoutCurrent.slice(-4))
    }
    const preflightTokenEstimate = preparation.snapshot.preflightTokenEstimate
    const postProjectionTokenEstimate = preparation.snapshot.postProjectionTokenEstimate
    return {
      session_id: sessionId,
      context_revision: numberField(session, 'context_revision'),
      context_high_water: numberField(session, 'context_ordinal_high_water'),
      pending_seq_high_water: numberField(session, 'pending_seq_high_water'),
      config_digest: configDigest,
      registry_digest: registryDigest,
      context_source: {
        id: contextSource.source_id,
        version: contextSource.source_version,
        input_digest: contextSource.input_digest,
        output_digest: contextSource.output_digest
      },
      full_context_source_digest: contextSource.output_digest,
      work_context_revision: preparation.snapshot.workContextRevision,
      work_context_digest: preparation.snapshot.workContextDigest,
      work_context_source_digest: preparation.snapshot.workContextSourceDigest,
      request_context_frame_digest: preparation.snapshot.requestContextFrameDigest,
      preflight_token_estimate_json: canonicalJson(preflightTokenEstimate),
      post_projection_token_estimate_json: postProjectionTokenEstimate === null
        ? null
        : canonicalJson(postProjectionTokenEstimate),
      preflight_token_estimate: preflightTokenEstimate,
      post_projection_token_estimate: postProjectionTokenEstimate,
      input_threshold_tokens: effectiveSettings.inputThresholdTokens,
      budget_verified: preparation.budgetPlan.budget_verified,
      budget_decision: preparation.budgetPlan.decision,
      budget_plan: preparation.budgetPlan,
      provider_neutral_segments: providerNeutralSegments,
      source_map: providerNeutralSegments.map((segment) => ({
        context_item_id: segment.context_item_id,
        turn_group_id: segment.turn_group_id,
        part_id: segment.part_id,
        call_id: segment.call_id,
        source_item_ids: segment.source_item_ids,
        applied_override_ids: segment.applied_override_ids,
        fact_digest: segment.fact_digest
      })),
      projection_decisions: preparation.projection.decisions,
      context_source_map: contextSource.source_map,
      diagnostics: preparation.projection.diagnostics,
      full_context_item_count: fullSources.length,
      work_context_item_count: workSources.length,
      pending_input_segment_count: pendingSegments.length
    }
  }

  #pendingContextSources(sessionId: string): readonly ContextItemSource[] {
    const rows = this.database.prepare(`
      SELECT p.pending_message_id, p.pending_seq, m.*
      FROM pending_messages p
      JOIN messages m ON m.message_id = p.message_id
      WHERE p.session_id = ?
      ORDER BY p.pending_seq
    `).all(sessionId) as Row[]
    return rows.map((row) => {
      const structured = row.structured_json === null
        ? null
        : JSON.parse(stringField(row, 'structured_json')) as unknown
      const pendingId = stringField(row, 'pending_message_id')
      const messageId = stringField(row, 'message_id')
      const parts = this.#messageParts(structured)
      return {
        context_item_id: `pending:${pendingId}`,
        turn_group_id: `pending:${pendingId}`,
        source_version: numberField(row, 'revision'),
        kind: 'message',
        role: stringField(row, 'role') as ContextItemSource['role'],
        text: stringField(row, 'body_text'),
        ...(parts === undefined ? {} : { parts }),
        fact_digest: digestJson({
          version: 'pending-message-fact-v1',
          pending_message_id: pendingId,
          pending_seq: numberField(row, 'pending_seq'),
          message_id: messageId,
          role: stringField(row, 'role'),
          origin: stringField(row, 'origin'),
          origin_agent_id: nullableField(row, 'origin_agent_id'),
          body_text: stringField(row, 'body_text'),
          structured,
          revision: numberField(row, 'revision')
        })
      }
    })
  }

  #contextItemSource(item: Row): ContextItemSource {
    const kind = stringField(item, 'kind')
    const fact = this.#contextItemFact(item)
    if (kind === 'result') {
      const resultId = stringField(item, 'result_id')
      const result = this.resultDocument(resultId)
      const callId = stringField(result, 'call_id')
      const call = this.#requireCall(callId)
      const artifactIds = (result.artifact_ids as readonly string[] | undefined) ?? []
      const outcome = nullableField(call, 'outcome')
      const errorCode = nullableField(call, 'error_code')
      const outcomeUnknown = numberField(call, 'outcome_unknown') === 1
      const errorLine = errorCode === null ? '' : ` error=${errorCode}`
      const unknownLine = outcomeUnknown ? ' outcome_unknown=true' : ''
      const artifactLine = artifactIds.length === 0
        ? ''
        : `\n[Artifact references: ${artifactIds.join(', ')}]`
      return {
        context_item_id: stringField(item, 'context_item_id'),
        source_version: numberField(item, 'revision'),
        turn_group_id: stringField(item, 'turn_group_id'),
        kind: 'result',
        role: 'tool',
        text: `[Tool Result call_id=${callId} outcome=${outcome ?? 'unknown'}${errorLine}${unknownLine}]\n${nullableField(result, 'text') ?? ''}${artifactLine}`,
        call_id: callId,
        capability_id: nullableField(call, 'capability_id'),
        artifact_ids: artifactIds,
        outcome,
        error_code: errorCode,
        outcome_unknown: outcomeUnknown,
        fact_digest: stringField(fact.sourceRef, 'fact_digest')
      }
    }
    if (kind === 'artifact') {
      const artifactId = stringField(item, 'artifact_id')
      const artifact = this.#requireArtifact(artifactId)
      return {
        context_item_id: stringField(item, 'context_item_id'),
        source_version: numberField(item, 'revision'),
        turn_group_id: stringField(item, 'turn_group_id'),
        kind: 'artifact',
        role: 'tool',
        text: fact.text,
        call_id: nullableField(artifact, 'producer_call_id'),
        artifact_ids: [artifactId],
        outcome: null,
        error_code: null,
        outcome_unknown: false,
        fact_digest: stringField(fact.sourceRef, 'fact_digest')
      }
    }
    const structured = fact.structured
    const parts = this.#messageParts(structured)
    return {
      context_item_id: stringField(item, 'context_item_id'),
      source_version: numberField(item, 'revision'),
      turn_group_id: stringField(item, 'turn_group_id'),
      kind: kind === 'compaction' ? 'compaction' : 'message',
      role: fact.role as ContextItemSource['role'],
      text: fact.text,
      ...(parts === undefined ? {} : { parts }),
      fact_digest: stringField(fact.sourceRef, 'fact_digest')
    }
  }

  #messageParts(structured: unknown): readonly MessagePartSource[] | undefined {
    if (typeof structured !== 'object' || structured === null || Array.isArray(structured)) return undefined
    const candidate = (structured as Readonly<Record<string, unknown>>).parts
    if (!Array.isArray(candidate)) return undefined
    return candidate
      .filter((value): value is Readonly<Record<string, unknown>> => {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
        return typeof (value as Readonly<Record<string, unknown>>).part_id === 'string'
          && typeof (value as Readonly<Record<string, unknown>>).type === 'string'
      })
      .map((part) => ({
        part_id: part.part_id as string,
        type: part.type as string,
        ...(typeof part.text === 'string' ? { text: part.text } : {}),
        ...(typeof part.call_id === 'string' ? { call_id: part.call_id } : {}),
        ...(typeof part.capability_id === 'string' ? { capability_id: part.capability_id } : {}),
        ...(typeof part.provider_call_id === 'string' ? { provider_call_id: part.provider_call_id } : {})
      }))
  }

  manualCompactionSource(
    agentId: string,
    expectedContextRevision: number,
    pivotTurnGroupId?: string,
    preservedSegmentBytes = 131072,
    options?: ContextBuildSourceOptions
  ): Row {
    const session = this.#requireSessionByAgent(agentId)
    this.#ensureAgentAggregateSessionActive(this.#requireAgent(agentId))
    if (numberField(session, 'context_revision') !== expectedContextRevision) {
      throw lensError('REVISION_CONFLICT', 'The Context revision changed.', 409)
    }
    if (this.#liveRun(stringField(session, 'session_id')) !== undefined) {
      throw lensError('AGENT_BUSY', 'Manual Compaction requires an idle Agent.', 409)
    }
    return this.#buildCompactionSource(
      agentId, session, pivotTurnGroupId, preservedSegmentBytes, options
    )
  }

  #buildCompactionSource(
    agentId: string,
    session: Row,
    pivotTurnGroupId: string | undefined,
    preservedSegmentBytes: number,
    options?: ContextBuildSourceOptions,
    preparedPreview?: Row
  ): Row {
    const sessionId = stringField(session, 'session_id')
    const boundary = this.#compactionBoundary(sessionId)
    const groups = this.database.prepare(`
      SELECT turn_group_id, min(ordinal) AS first_ordinal, max(ordinal) AS last_ordinal
      FROM context_items WHERE session_id = ? AND ordinal >= ? AND visible = 1
      GROUP BY turn_group_id ORDER BY first_ordinal
    `).all(sessionId, boundary === 0 ? 1 : boundary) as Row[]
    for (const group of groups) this.#requireCompleteGroup(stringField(group, 'turn_group_id'), sessionId)
    const preview = preparedPreview ?? this.contextPreview(
        agentId,
        numberField(session, 'context_revision'),
        options?.configDigest ?? '',
        options?.registryDigest ?? '',
        options?.settings,
        [],
        true
      )
    const previewSegments = preview.provider_neutral_segments as readonly Row[]
    let preservedStart: number
    if (pivotTurnGroupId !== undefined) {
      preservedStart = groups.findIndex((group) => stringField(group, 'turn_group_id') === pivotTurnGroupId)
      if (preservedStart < 0) throw lensError('CONTEXT_GROUP_INVALID', 'The Compaction pivot is invalid.', 422)
    } else {
      const byteLimit = Number.isSafeInteger(preservedSegmentBytes) && preservedSegmentBytes > 0
        ? preservedSegmentBytes
        : 131072
      preservedStart = groups.length
      let bytes = 0
      for (let index = groups.length - 1; index >= 0; index -= 1) {
        const group = groups[index]
        if (group === undefined) continue
        const groupId = stringField(group, 'turn_group_id')
        const groupBytes = Buffer.byteLength(canonicalJson(
          previewSegments.filter((segment) => stringField(segment, 'turn_group_id') === groupId)
        ))
        if (preservedStart < groups.length && bytes + groupBytes > byteLimit) break
        preservedStart = index
        bytes += groupBytes
      }
    }
    if (preservedStart <= 0 || preservedStart >= groups.length) {
      return {
        changed: false,
        session_id: sessionId,
        context_revision: numberField(session, 'context_revision'),
        context_high_water: numberField(session, 'context_ordinal_high_water'),
        work_context_revision: numberField(preview, 'work_context_revision'),
        work_context_digest: stringField(preview, 'work_context_digest'),
        work_context_source_digest: stringField(preview, 'work_context_source_digest'),
        request_context_frame_digest: stringField(preview, 'request_context_frame_digest'),
        preflight_token_estimate: preview.preflight_token_estimate,
        post_projection_token_estimate: preview.post_projection_token_estimate
      }
    }
    const pivot = groups[preservedStart]
    const summarizedTail = groups[preservedStart - 1]
    if (pivot === undefined || summarizedTail === undefined) {
      throw lensError('CONTEXT_GROUP_INVALID', 'The Compaction boundary is invalid.', 422)
    }
    const pivotId = stringField(pivot, 'turn_group_id')
    const prefixLastOrdinal = numberField(summarizedTail, 'last_ordinal')
    const sourceItemIds = new Set((this.database.prepare(`
      SELECT context_item_id FROM context_items
      WHERE session_id = ? AND ordinal >= ? AND ordinal <= ? AND visible = 1
    `).pluck().all(sessionId, boundary === 0 ? 1 : boundary, prefixLastOrdinal) as string[]))
    const segments = previewSegments
      .filter((segment) => sourceItemIds.has(stringField(segment, 'context_item_id')))
    const contextSource = {
      ...(preview.context_source as Readonly<Record<string, unknown>>),
      source_map_digest: digestJson(preview.context_source_map)
    }
    const projectionDigest = compactionProjectionDigest(segments)
    const prefixDigest = digestJson({ version: 'compaction-prefix-v1', segments })
    return {
      changed: true,
      agent_id: agentId,
      session_id: sessionId,
      pivot_turn_group_id: pivotId,
      prefix_last_ordinal: prefixLastOrdinal,
      context_revision: numberField(session, 'context_revision'),
      context_high_water: numberField(session, 'context_ordinal_high_water'),
      segments,
      context_source: contextSource,
      context_projection_digest: projectionDigest,
      context_budget_plan: preview.budget_plan,
      work_context_revision: numberField(preview, 'work_context_revision'),
      work_context_digest: stringField(preview, 'work_context_digest'),
      work_context_source_digest: stringField(preview, 'work_context_source_digest'),
      request_context_frame_digest: stringField(preview, 'request_context_frame_digest'),
      preflight_token_estimate: preview.preflight_token_estimate,
      post_projection_token_estimate: preview.post_projection_token_estimate,
      prefix_digest: prefixDigest,
      input_digest: digestJson({
        version: 'compaction-input-v1',
        session_id: sessionId,
        context_revision: numberField(session, 'context_revision'),
        context_high_water: numberField(session, 'context_ordinal_high_water'),
        pivot_turn_group_id: pivotId,
        context_source: contextSource,
        context_projection_digest: projectionDigest,
        context_budget_plan: preview.budget_plan,
        prefix_digest: prefixDigest,
        segments
      })
    }
  }

  compactForkSource(
    parentAgentId: string,
    preservedSegmentBytes = 131072,
    options?: ContextBuildSourceOptions
  ): Row {
    const session = this.#requireSessionByAgent(parentAgentId)
    this.#ensureAgentAggregateSessionActive(this.#requireAgent(parentAgentId))
    return this.#buildCompactionSource(
      parentAgentId, session, undefined, preservedSegmentBytes, options
    )
  }

  automaticCompactionSource(
    agentId: string,
    runId: string,
    preservedSegmentBytes = 131072,
    options?: ContextBuildSourceOptions
  ): Row {
    const session = this.#requireSessionByAgent(agentId)
    this.#ensureAgentAggregateSessionActive(this.#requireAgent(agentId))
    const sessionId = stringField(session, 'session_id')
    const run = this.#requireRun(runId)
    if (stringField(run, 'session_id') !== sessionId || stringField(run, 'state') !== 'READY') {
      throw lensError('RUN_TERMINAL', 'Automatic Compaction requires the current READY Run.', 409)
    }
    const preview = this.contextPreview(
      agentId,
      numberField(session, 'context_revision'),
      options?.configDigest ?? '',
      options?.registryDigest ?? '',
      options?.settings,
      this.#pendingContextSources(sessionId),
      true
    )
    const budgetDecision = stringField(preview, 'budget_decision')
    if (budgetDecision !== 'compact') {
      return {
        eligible: false,
        reason: budgetDecision === 'reject' ? 'estimate_unavailable' : 'below_threshold',
        context_revision: numberField(session, 'context_revision'),
        context_high_water: numberField(session, 'context_ordinal_high_water'),
        budget_decision: budgetDecision,
        preflight_token_estimate: preview.preflight_token_estimate,
        post_projection_token_estimate: preview.post_projection_token_estimate
      }
    }
    return {
      eligible: true,
      run_id: runId,
      budget_decision: budgetDecision,
      preflight_token_estimate: preview.preflight_token_estimate,
      post_projection_token_estimate: preview.post_projection_token_estimate,
      ...this.#buildCompactionSource(
        agentId,
        session,
        undefined,
        preservedSegmentBytes,
        options,
        preview
      )
    }
  }

  reactiveCompactionSource(
    agentId: string,
    runId: string,
    stepId: string,
    preservedSegmentBytes = 131072,
    options?: ContextBuildSourceOptions
  ): Row {
    const session = this.#requireSessionByAgent(agentId)
    this.#ensureAgentAggregateSessionActive(this.#requireAgent(agentId))
    const run = this.#requireRun(runId)
    const step = this.#requireStep(stepId)
    if (stringField(run, 'session_id') !== stringField(session, 'session_id')
      || stringField(step, 'run_id') !== runId
      || stringField(step, 'state') !== 'RUNNING'
      || numberField(step, 'reactive_compaction_attempted') !== 0
      || this.database.prepare('SELECT 1 FROM calls WHERE step_id = ? LIMIT 1').get(stepId) !== undefined) {
      throw lensError('MODEL_ATTEMPT_CONFLICT', 'Reactive Compaction is not allowed for this Step.', 409)
    }
    return this.#buildCompactionSource(agentId, session, undefined, preservedSegmentBytes, options)
  }

  async prepareManualCompactionAttempt(input: {
    readonly agentId: string
    readonly operationId: string
    readonly model: string
    readonly modelReasoningEffort: string
    readonly contextRevision: number
    readonly contextHighWater: number
    readonly inputDigest: string
    readonly projectionDigest: string
    readonly configDigest: string
    readonly workContextRevision: number
    readonly workContextDigest: string
    readonly requestContextFrameDigest: string
    readonly tokenEstimate: Readonly<Record<string, unknown>>
    readonly contextBudgetPlan: Readonly<Record<string, unknown>>
    readonly purpose?: 'manual' | 'automatic' | 'reactive' | 'fork'
    readonly runId?: string
    readonly stepId?: string
    readonly promptPrefixManifest: readonly Readonly<Record<string, unknown>>[]
    readonly providerCache: Readonly<Record<string, unknown>>
    readonly preparation: AttemptPreparation
  }): Promise<Row> {
    return this.#write(() => {
      const session = this.#requireSessionByAgent(input.agentId)
      this.#ensureAgentAggregateSessionActive(this.#requireAgent(input.agentId))
      const sessionId = stringField(session, 'session_id')
      if (this.database.prepare(
        'SELECT 1 FROM model_attempts WHERE attempt_kind = \'compaction\' AND operation_id = ? LIMIT 1'
      ).get(input.operationId) !== undefined) {
        throw lensError('MODEL_ATTEMPT_CONFLICT', 'The Compaction operation already has a ModelAttempt.', 409)
      }
      if (numberField(session, 'context_revision') !== input.contextRevision
        || numberField(session, 'context_ordinal_high_water') !== input.contextHighWater) {
        throw lensError('REVISION_CONFLICT', 'The Context changed before Compaction preparation.', 409)
      }
      const purpose = input.purpose ?? 'manual'
      if (purpose === 'manual') {
        if (this.#liveRun(sessionId) !== undefined) throw lensError('AGENT_BUSY', 'Manual Compaction requires an idle Agent.', 409)
      } else if (purpose !== 'fork') {
        if (input.runId === undefined) throw lensError('MODEL_ATTEMPT_CONFLICT', 'Runtime Compaction requires a Run.', 409)
        const run = this.#requireRun(input.runId)
        if (stringField(run, 'session_id') !== sessionId
          || (purpose === 'automatic' && stringField(run, 'state') !== 'READY')) {
          throw lensError('MODEL_ATTEMPT_CONFLICT', 'The Compaction Run is invalid.', 409)
        }
        if (purpose === 'reactive') {
          if (input.stepId === undefined) throw lensError('MODEL_ATTEMPT_CONFLICT', 'Reactive Compaction requires a Step.', 409)
          const step = this.#requireStep(input.stepId)
          if (stringField(step, 'run_id') !== input.runId
            || stringField(step, 'state') !== 'RUNNING'
            || numberField(step, 'reactive_compaction_attempted') !== 0) {
            throw lensError('MODEL_ATTEMPT_CONFLICT', 'The Reactive Compaction Step is invalid.', 409)
          }
        }
      }
      if (!isModelReference(input.model)) {
        throw lensError('CONFIG_INVALID', 'The compactor model reference is invalid.', 422)
      }
      const attemptId = createId('attempt')
      const timestamp = now()
      const preparation = input.preparation
      const workContextRevision = input.workContextRevision
      const workContextDigest = input.workContextDigest
      const requestContextFrameDigest = input.requestContextFrameDigest
      const tokenEstimate = input.tokenEstimate
      this.database.prepare(`
        INSERT INTO model_attempts(
          attempt_id, attempt_kind, session_id, operation_id, operation_purpose,
          operation_run_id, operation_step_id,
          attempt_ordinal, status, state, reason, model_reference, model_reasoning_effort,
          context_revision, context_high_water, work_context_revision, work_context_digest,
          request_context_frame_digest, token_estimate_json,
          source_digest, profile_id, profile_version,
          profile_digest, input_digest, provider_request_digest, preparation_digest,
          context_projection_digest, context_budget_plan_json, preparation_metadata_json,
          prompt_prefix_manifest_json, provider_cache_json, created_at
        ) VALUES (?, 'compaction', ?, ?, ?, ?, ?, 1, 'PREPARED', 'PREPARED', 'initial', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        attemptId,
        sessionId,
        input.operationId,
        purpose,
        input.runId ?? null,
        input.stepId ?? null,
        input.model,
        input.modelReasoningEffort,
        input.contextRevision,
        input.contextHighWater,
        workContextRevision,
        workContextDigest,
        requestContextFrameDigest,
        canonicalJson(tokenEstimate),
        preparation.sourceDigest,
        preparation.profileId,
        preparation.profileVersion,
        preparation.profileDigest,
        input.inputDigest,
        preparation.providerRequestDigest,
        preparation.preparationDigest,
        input.projectionDigest,
        canonicalJson(input.contextBudgetPlan),
        canonicalJson(preparation.metadata),
        canonicalJson(input.promptPrefixManifest),
        canonicalJson(input.providerCache),
        timestamp
      )
      return {
        value: attemptSummary(this.#requireAttempt(attemptId)),
        changes: [entity('model_attempt', attemptId, input.agentId, `/api/v1/model-attempts/${attemptId}`, 0, 'created')],
        collectionKeys: [`agent:${input.agentId}:model-attempts`]
      }
    })
  }

  async prepareOperationRetryAttempt(input: {
    readonly sourceAttemptId: string
    readonly model: string
    readonly modelReasoningEffort: string
    readonly reason: 'provider_retry' | 'fallback'
    readonly inputDigest?: string
    readonly projectionDigest?: string
    readonly workContextRevision?: number
    readonly workContextDigest?: string
    readonly requestContextFrameDigest?: string
    readonly tokenEstimate?: Readonly<Record<string, unknown>>
    readonly promptPrefixManifest?: readonly Readonly<Record<string, unknown>>[]
    readonly providerCache?: Readonly<Record<string, unknown>>
    readonly preparation: AttemptPreparation
  }): Promise<Row> {
    return this.#write(() => {
      const source = this.#requireAttempt(input.sourceAttemptId)
      this.#ensureRuntimeSessionActive(stringField(source, 'session_id'))
      const attemptKind = stringField(source, 'attempt_kind')
      const operationId = nullableField(source, 'operation_id')
      if (attemptKind !== 'compaction'
        || operationId === null
        || stringField(source, 'state') !== 'TERMINAL'
        || nullableField(source, 'outcome') !== 'failed'
        || source.content_started_at !== null) {
        throw lensError('MODEL_ATTEMPT_CONFLICT', 'The operation ModelAttempt cannot be retried.', 409)
      }
      const failure = parseOptionalJsonRecord(nullableField(source, 'output_json'))
      if (failure?.failure_disposition !== 'retry') {
        throw lensError('MODEL_ATTEMPT_CONFLICT', 'The operation failure does not allow retry.', 409)
      }
      const latest = this.database.prepare(`
        SELECT * FROM model_attempts
        WHERE attempt_kind = ? AND operation_id = ?
        ORDER BY attempt_ordinal DESC, attempt_id DESC LIMIT 1
      `).get(attemptKind, operationId) as Row | undefined
      if (latest === undefined || stringField(latest, 'attempt_id') !== input.sourceAttemptId) {
        throw lensError('MODEL_ATTEMPT_CONFLICT', 'The source is not the current operation ModelAttempt.', 409)
      }
      if (this.database.prepare(`
        SELECT 1 FROM model_attempts
        WHERE attempt_kind = ? AND operation_id = ?
          AND (state IN ('PREPARED','RUNNING') OR (state = 'TERMINAL' AND outcome = 'success'))
        LIMIT 1
      `).get(attemptKind, operationId) !== undefined) {
        throw lensError('MODEL_ATTEMPT_CONFLICT', 'The operation already has an active or successful ModelAttempt.', 409)
      }
      const purpose = stringField(source, 'operation_purpose')
      if (purpose === 'automatic') {
        const runId = stringField(source, 'operation_run_id')
        const run = this.#requireRun(runId)
        const hasPendingWork = this.database.prepare(
          'SELECT 1 FROM pending_messages WHERE session_id = ? LIMIT 1'
        ).get(stringField(run, 'session_id')) !== undefined
          || numberField(run, 'initial_step_pending') === 1
          || numberField(run, 'tool_continuation_pending') === 1
        if (stringField(run, 'state') !== 'READY' || !hasPendingWork) {
          throw lensError('MODEL_ATTEMPT_CONFLICT', 'The Automatic Compaction Run is no longer eligible.', 409)
        }
      } else if (purpose === 'reactive') {
        const step = this.#requireStep(stringField(source, 'operation_step_id'))
        if (stringField(step, 'state') !== 'RUNNING'
          || this.database.prepare('SELECT 1 FROM calls WHERE step_id = ? LIMIT 1')
            .get(stringField(step, 'step_id')) !== undefined) {
          throw lensError('MODEL_ATTEMPT_CONFLICT', 'The Reactive Compaction Step is no longer eligible.', 409)
        }
      }
      if (input.reason === 'fallback' && (input.inputDigest === undefined
        || input.projectionDigest === undefined
        || input.promptPrefixManifest === undefined || input.providerCache === undefined)) {
        throw lensError('MODEL_ATTEMPT_CONFLICT', 'Fallback operation request metadata is required.', 409)
      }
      const requestInputDigest = input.reason === 'provider_retry'
        ? stringField(source, 'input_digest')
        : input.inputDigest as string
      const requestProjectionDigest = input.reason === 'provider_retry'
        ? stringField(source, 'context_projection_digest')
        : input.projectionDigest as string
      const requestPrefixManifest = input.reason === 'provider_retry'
        ? stringField(source, 'prompt_prefix_manifest_json')
        : canonicalJson(input.promptPrefixManifest as readonly Readonly<Record<string, unknown>>[])
      const requestProviderCache = input.reason === 'provider_retry'
        ? nullableField(source, 'provider_cache_json')
        : canonicalJson(input.providerCache as Readonly<Record<string, unknown>>)
      const requestWorkContextRevision = input.reason === 'provider_retry'
        ? numberField(source, 'work_context_revision')
        : input.workContextRevision ?? numberField(source, 'work_context_revision')
      const requestWorkContextDigest = input.reason === 'provider_retry'
        ? stringField(source, 'work_context_digest')
        : input.workContextDigest ?? stringField(source, 'work_context_digest')
      const requestContextFrameDigest = input.reason === 'provider_retry'
        ? stringField(source, 'request_context_frame_digest')
        : input.requestContextFrameDigest ?? stringField(source, 'request_context_frame_digest')
      const requestTokenEstimate = input.reason === 'provider_retry'
        ? stringField(source, 'token_estimate_json')
        : canonicalJson(input.tokenEstimate ?? parseJsonValue(stringField(source, 'token_estimate_json')))
      const requestModel = input.reason === 'provider_retry' ? stringField(source, 'model_reference') : input.model
      const requestReasoningEffort = input.reason === 'provider_retry'
        ? stringField(source, 'model_reasoning_effort')
        : input.modelReasoningEffort
      if (!isModelReference(requestModel)) {
        throw lensError('CONFIG_INVALID', 'The operation model reference is invalid.', 422)
      }
      const attemptId = createId('attempt')
      const attemptOrdinal = numberField(source, 'attempt_ordinal') + 1
      const timestamp = now()
      const preparation = input.reason === 'provider_retry'
        ? preparationFromRow(source)
        : input.preparation
      if (input.reason === 'fallback'
        && preparation.sourceDigest !== stringField(source, 'source_digest')) {
        throw lensError('MODEL_ATTEMPT_CONFLICT', 'Fallback must preserve the frozen source digest.', 409)
      }
      this.database.prepare(`
        INSERT INTO model_attempts(
          attempt_id, attempt_kind, session_id, operation_id, operation_purpose,
          operation_run_id, operation_step_id, attempt_ordinal,
          status, state, reason, model_reference, model_reasoning_effort, context_revision,
          context_high_water, work_context_revision, work_context_digest,
          request_context_frame_digest, token_estimate_json,
          source_digest, profile_id, profile_version, profile_digest,
          input_digest, provider_request_digest, preparation_digest, context_projection_digest,
          context_budget_plan_json, preparation_metadata_json, prompt_prefix_manifest_json,
          provider_cache_json, created_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, 'PREPARED', 'PREPARED',
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        )
      `).run(
        attemptId,
        attemptKind,
        stringField(source, 'session_id'),
        operationId,
        purpose,
        nullableField(source, 'operation_run_id'),
        nullableField(source, 'operation_step_id'),
        attemptOrdinal,
        input.reason,
        requestModel,
        requestReasoningEffort,
        numberField(source, 'context_revision'),
        numberField(source, 'context_high_water'),
        requestWorkContextRevision,
        requestWorkContextDigest,
        requestContextFrameDigest,
        requestTokenEstimate,
        preparation.sourceDigest,
        preparation.profileId,
        preparation.profileVersion,
        preparation.profileDigest,
        requestInputDigest,
        preparation.providerRequestDigest,
        preparation.preparationDigest,
        requestProjectionDigest,
        stringField(source, 'context_budget_plan_json'),
        canonicalJson(preparation.metadata),
        requestPrefixManifest,
        requestProviderCache,
        timestamp
      )
      return {
        value: attemptSummary(this.#requireAttempt(attemptId)),
        changes: [entity(
          'model_attempt', attemptId, operationId,
          `/api/v1/model-attempts/${attemptId}`, 0, 'created'
        )]
      }
    })
  }

  async completeCompactionAttempt(
    attemptId: string,
    summaryText: string,
    usage?: { readonly inputTokens: number; readonly outputTokens: number; readonly contextWindowTokens: number },
    maximumOutputTokens?: number
  ): Promise<Row> {
    return this.#write(() => {
      const attempt = this.#requireAttempt(attemptId)
      this.#ensureRuntimeSessionActive(stringField(attempt, 'session_id'))
      if (stringField(attempt, 'attempt_kind') !== 'compaction'
        || stringField(attempt, 'state') !== 'RUNNING'
        || summaryText.trim().length === 0
        || (usage !== undefined && maximumOutputTokens !== undefined
          && usage.outputTokens > maximumOutputTokens)) {
        throw lensError('MODEL_ATTEMPT_CONFLICT', 'The Compaction ModelAttempt cannot be completed.', 409)
      }
      const timestamp = now()
      this.database.prepare(`
        UPDATE model_attempts SET state = 'TERMINAL', outcome = 'success', output_json = ?,
          provider_input_tokens = ?, provider_output_tokens = ?, provider_context_window_tokens = ?,
          ended_at = ?, revision = revision + 1
        WHERE attempt_id = ?
      `).run(
        canonicalJson({ text: summaryText }),
        usage?.inputTokens ?? null, usage?.outputTokens ?? null, usage?.contextWindowTokens ?? null,
        timestamp, attemptId
      )
      return {
        value: attemptSummary(this.#requireAttempt(attemptId)),
        changes: [entity('model_attempt', attemptId, nullableField(attempt, 'operation_id'), `/api/v1/model-attempts/${attemptId}`, numberField(attempt, 'revision') + 1, 'updated')]
      }
    })
  }

  async failCompactionAttempt(attemptId: string, errorCode: string): Promise<void> {
    await this.#write(() => {
      const attempt = this.#requireAttempt(attemptId)
      this.#ensureRuntimeSessionActive(stringField(attempt, 'session_id'))
      if (!['PREPARED', 'RUNNING'].includes(stringField(attempt, 'state'))) {
        return { value: undefined, changes: [] }
      }
      this.database.prepare(`
        UPDATE model_attempts SET state = 'TERMINAL', outcome = 'failed', ended_at = ?, error_code = ?, revision = revision + 1
        WHERE attempt_id = ?
      `).run(now(), errorCode, attemptId)
      return {
        value: undefined,
        changes: [entity('model_attempt', attemptId, nullableField(attempt, 'operation_id'), `/api/v1/model-attempts/${attemptId}`, numberField(attempt, 'revision') + 1, 'updated')]
      }
    })
  }

  async failOperationModelAttempt(
    attemptId: string,
    errorCode: string,
    disposition: 'retry' | 'final'
  ): Promise<Row> {
    return this.#write(() => {
      const attempt = this.#requireAttempt(attemptId)
      this.#ensureRuntimeSessionActive(stringField(attempt, 'session_id'))
      const attemptKind = stringField(attempt, 'attempt_kind')
      const operationId = nullableField(attempt, 'operation_id')
      const priorFailure = parseOptionalJsonRecord(nullableField(attempt, 'output_json'))
      const finalizingRetryFailure = disposition === 'final'
        && stringField(attempt, 'state') === 'TERMINAL'
        && nullableField(attempt, 'outcome') === 'failed'
        && priorFailure?.failure_disposition === 'retry'
      if (attemptKind !== 'compaction'
        || operationId === null
        || (!['PREPARED', 'RUNNING'].includes(stringField(attempt, 'state'))
          && !finalizingRetryFailure)
        || (disposition === 'retry' && attempt.content_started_at !== null)) {
        throw lensError('MODEL_ATTEMPT_CONFLICT', 'The operation ModelAttempt cannot be failed.', 409)
      }
      const latestAttemptId = this.database.prepare(`
        SELECT attempt_id FROM model_attempts
        WHERE attempt_kind = ? AND operation_id = ?
        ORDER BY attempt_ordinal DESC, attempt_id DESC LIMIT 1
      `).pluck().get(attemptKind, operationId) as string | undefined
      if (latestAttemptId !== attemptId) {
        throw lensError('MODEL_ATTEMPT_CONFLICT', 'The operation ModelAttempt is no longer current.', 409)
      }
      const timestamp = now()
      this.database.prepare(`
        UPDATE model_attempts SET state = 'TERMINAL', outcome = 'failed', output_json = ?, ended_at = ?,
          error_code = ?, revision = revision + 1 WHERE attempt_id = ?
      `).run(canonicalJson({ failure_disposition: disposition }), timestamp, errorCode, attemptId)
      const changes: ChangedEntityRef[] = [entity(
        'model_attempt', attemptId,
        operationId,
        `/api/v1/model-attempts/${attemptId}`, numberField(attempt, 'revision') + 1, 'updated'
      )]
      if (disposition === 'final') {
        const purpose = stringField(attempt, 'operation_purpose')
        if (purpose === 'automatic') {
          const runId = stringField(attempt, 'operation_run_id')
          const run = this.#requireRun(runId)
          if (stringField(run, 'state') !== 'READY') {
            throw lensError('MODEL_ATTEMPT_CONFLICT', 'The Automatic Compaction Run is no longer ready.', 409)
          }
          this.database.prepare(`
            UPDATE runs SET state = 'TERMINAL', outcome = 'failed', ended_at = ?, error_code = 'COMPACTION_FAILED',
              revision = revision + 1 WHERE run_id = ?
          `).run(timestamp, runId)
          const session = this.#requireSession(stringField(run, 'session_id'))
          changes.push(entity(
            'run', runId, stringField(run, 'session_id'),
            `/api/v1/agents/${stringField(session, 'agent_id')}/runs`,
            numberField(run, 'revision') + 1, 'updated'
          ))
        } else if (purpose === 'reactive') {
          const stepId = stringField(attempt, 'operation_step_id')
          const step = this.#requireStep(stepId)
          const run = this.#requireRun(stringField(step, 'run_id'))
          if (stringField(step, 'state') !== 'RUNNING') {
            throw lensError('MODEL_ATTEMPT_CONFLICT', 'The Reactive Compaction Step is no longer active.', 409)
          }
          this.database.prepare(`
            UPDATE steps SET state = 'TERMINAL', outcome = 'failed', stream_closed = 1, stream_closed_at = ?,
              ended_at = ?, error_code = 'COMPACTION_FAILED', revision = revision + 1
            WHERE step_id = ?
          `).run(timestamp, timestamp, stepId)
          this.database.prepare(`
            UPDATE runs SET state = 'TERMINAL', outcome = 'failed', ended_at = ?, error_code = 'COMPACTION_FAILED',
              revision = revision + 1 WHERE run_id = ?
          `).run(timestamp, stringField(run, 'run_id'))
          const pendingRun = this.#ensurePendingRun(stringField(run, 'session_id'), timestamp)
          const session = this.#requireSession(stringField(run, 'session_id'))
          changes.push(
            entity(
              'step', stepId, stringField(run, 'run_id'),
              `/api/v1/runs/${stringField(run, 'run_id')}/steps`,
              numberField(step, 'revision') + 1, 'updated'
            ),
            entity(
              'run', stringField(run, 'run_id'), stringField(run, 'session_id'),
              `/api/v1/agents/${stringField(session, 'agent_id')}/runs`,
              numberField(run, 'revision') + 1, 'updated'
            ),
            ...(pendingRun === null ? [] : [entity(
              'run', stringField(pendingRun, 'run_id'), stringField(pendingRun, 'session_id'),
              `/api/v1/agents/${stringField(session, 'agent_id')}/runs`, 0, 'created'
            )])
          )
        }
      }
      return {
        value: attemptSummary(this.#requireAttempt(attemptId)),
        changes,
      }
    })
  }

  async failAutomaticCompaction(runId: string, attemptId?: string): Promise<void> {
    await this.#write(() => {
      const run = this.#requireRun(runId)
      this.#ensureRuntimeSessionActive(stringField(run, 'session_id'))
      if (stringField(run, 'state') !== 'READY') return { value: undefined, changes: [] }
      const timestamp = now()
      const changes: ChangedEntityRef[] = []
      if (attemptId !== undefined) {
        const attempt = this.#requireAttempt(attemptId)
        if (nullableField(attempt, 'operation_run_id') !== runId
          || nullableField(attempt, 'operation_purpose') !== 'automatic') {
          throw lensError('MODEL_ATTEMPT_CONFLICT', 'The Automatic Compaction Attempt is invalid.', 409)
        }
        if (['PREPARED', 'RUNNING'].includes(stringField(attempt, 'state'))) {
          this.database.prepare(`
            UPDATE model_attempts SET state = 'TERMINAL', outcome = 'failed', ended_at = ?, error_code = 'COMPACTION_FAILED',
              revision = revision + 1 WHERE attempt_id = ?
          `).run(timestamp, attemptId)
          changes.push(entity(
            'model_attempt', attemptId, runId, `/api/v1/model-attempts/${attemptId}`,
            numberField(attempt, 'revision') + 1, 'updated'
          ))
        }
      }
      this.database.prepare(`
        UPDATE runs SET state = 'TERMINAL', outcome = 'failed', ended_at = ?, error_code = 'COMPACTION_FAILED', revision = revision + 1
        WHERE run_id = ?
      `).run(timestamp, runId)
      const session = this.#requireSession(stringField(run, 'session_id'))
      changes.push(entity(
        'run', runId, stringField(run, 'session_id'),
        `/api/v1/agents/${stringField(session, 'agent_id')}/runs`, numberField(run, 'revision') + 1, 'updated'
      ))
      return { value: undefined, changes }
    })
  }

  async commitManualCompaction(input: {
    readonly agentId: string
    readonly attemptId: string
    readonly operationId: string
    readonly pivotTurnGroupId: string
    readonly sourceContextRevision: number
    readonly sourceContextHighWater: number
    readonly purpose?: 'manual' | 'automatic' | 'reactive'
    readonly runId?: string
    readonly stepId?: string
  }): Promise<Row> {
    return this.#write(() => {
      const attempt = this.#requireAttempt(input.attemptId)
      const session = this.#requireSessionByAgent(input.agentId)
      this.#ensureAgentAggregateSessionActive(this.#requireAgent(input.agentId))
      const sessionId = stringField(session, 'session_id')
      const purpose = input.purpose ?? 'manual'
      if (stringField(attempt, 'attempt_kind') !== 'compaction'
        || stringField(attempt, 'state') !== 'TERMINAL'
        || nullableField(attempt, 'outcome') !== 'success'
        || nullableField(attempt, 'operation_id') !== input.operationId
        || nullableField(attempt, 'operation_purpose') !== purpose
        || nullableField(attempt, 'operation_run_id') !== (input.runId ?? null)
        || nullableField(attempt, 'operation_step_id') !== (input.stepId ?? null)
        || stringField(attempt, 'session_id') !== sessionId) {
        throw lensError('MODEL_ATTEMPT_CONFLICT', 'The Compaction ModelAttempt is invalid.', 409)
      }
      if (numberField(session, 'context_revision') !== input.sourceContextRevision
        || numberField(session, 'context_ordinal_high_water') !== input.sourceContextHighWater) {
        throw lensError('REVISION_CONFLICT', 'The Context changed before Compaction commit.', 409)
      }
      const pivot = this.#requireCompleteGroup(input.pivotTurnGroupId, sessionId)
      this.#ensureGroupUnlocked(pivot)
      const pivotFirstOrdinal = this.database.prepare(`
        SELECT min(ordinal) FROM context_items WHERE turn_group_id = ?
      `).pluck().get(input.pivotTurnGroupId) as number
      const preserved = this.database.prepare(`
        SELECT * FROM context_items WHERE session_id = ? AND ordinal >= ? AND ordinal <= ? AND visible = 1
        ORDER BY ordinal, context_item_id
      `).all(sessionId, pivotFirstOrdinal, input.sourceContextHighWater) as Row[]
      const output = JSON.parse(stringField(attempt, 'output_json')) as Readonly<Record<string, unknown>>
      if (typeof output.text !== 'string' || output.text.length === 0) {
        throw lensError('COMPACTION_FAILED', 'The Compactor returned no summary.', 502)
      }
      const timestamp = now()
      const summaryMessageId = createId('message')
      const summaryGroupId = createId('turn')
      let ordinal = input.sourceContextHighWater + 1
      this.database.prepare(`
        INSERT INTO messages(
          message_id, agent_id, role, origin, body_text, structured_json, created_at, updated_at
        ) VALUES (?, ?, 'system', 'system', ?, ?, ?, ?)
      `).run(
        summaryMessageId,
        input.agentId,
        output.text,
        canonicalJson(this.#compactionMessageMetadata({
          attempt,
          sourceSession: session,
          operationId: input.operationId,
          purpose,
          pivotTurnGroupId: input.pivotTurnGroupId,
          sourceContextRevision: input.sourceContextRevision,
          sourceContextHighWater: input.sourceContextHighWater
        })),
        timestamp,
        timestamp
      )
      this.database.prepare(`
        INSERT INTO context_turn_groups(
          turn_group_id, session_id, kind, state, created_at, completed_at
        ) VALUES (?, ?, 'compaction', 'COMPLETE', ?, ?)
      `).run(summaryGroupId, sessionId, timestamp, timestamp)
      this.database.prepare(`
        INSERT INTO context_items(
          context_item_id, session_id, turn_group_id, turn_group_ordinal, ordinal,
          kind, message_id, visible, created_at
        ) VALUES (?, ?, ?, 1, ?, 'compaction', ?, 1, ?)
      `).run(createId('context'), sessionId, summaryGroupId, ordinal, summaryMessageId, timestamp)
      const groupMap = new Map<string, string>()
      const messageMap = new Map<string, string>()
      const contextItemMap = new Map<string, string>()
      for (const sourceItem of preserved) {
        const sourceGroupId = stringField(sourceItem, 'turn_group_id')
        let targetGroupId = groupMap.get(sourceGroupId)
        if (targetGroupId === undefined) {
          const sourceGroup = this.#requireCompleteGroup(sourceGroupId, sessionId)
          targetGroupId = createId('turn')
          groupMap.set(sourceGroupId, targetGroupId)
          this.database.prepare(`
            INSERT INTO context_turn_groups(
              turn_group_id, session_id, kind, state, created_at, completed_at
            ) VALUES (?, ?, ?, 'COMPLETE', ?, ?)
          `).run(targetGroupId, sessionId, stringField(sourceGroup, 'kind'), timestamp, timestamp)
        }
        let messageId = nullableField(sourceItem, 'message_id')
        if (messageId !== null) {
          const existing = messageMap.get(messageId)
          if (existing !== undefined) messageId = existing
          else {
            const sourceMessage = this.database.prepare('SELECT * FROM messages WHERE message_id = ?').get(messageId) as Row
            const copiedMessageId = createId('message')
            messageMap.set(messageId, copiedMessageId)
            this.database.prepare(`
              INSERT INTO messages(
                message_id, agent_id, role, origin, origin_agent_id, body_text,
                structured_json, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
              copiedMessageId, input.agentId, stringField(sourceMessage, 'role'), stringField(sourceMessage, 'origin'),
              nullableField(sourceMessage, 'origin_agent_id'), stringField(sourceMessage, 'body_text'),
              nullableField(sourceMessage, 'structured_json'), timestamp, timestamp
            )
            messageId = copiedMessageId
          }
        }
        ordinal += 1
        const copiedContextItemId = createId('context')
        contextItemMap.set(stringField(sourceItem, 'context_item_id'), copiedContextItemId)
        this.database.prepare(`
          INSERT INTO context_items(
            context_item_id, session_id, turn_group_id, turn_group_ordinal, ordinal,
            kind, message_id, result_id, artifact_id, visible, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
        `).run(
          copiedContextItemId, sessionId, targetGroupId, numberField(sourceItem, 'turn_group_ordinal'), ordinal,
          stringField(sourceItem, 'kind'), messageId, nullableField(sourceItem, 'result_id'),
          nullableField(sourceItem, 'artifact_id'), timestamp
        )
      }
      for (const [sourceGroupId, targetGroupId] of groupMap) {
        const overrides = this.database.prepare(`
          SELECT * FROM context_overrides WHERE turn_group_id = ?
          ORDER BY created_at, context_override_id
        `).all(sourceGroupId) as Row[]
        for (const override of overrides) {
          const targetKind = stringField(override, 'target_kind')
          const sourceTargetKey = stringField(override, 'target_key')
          const targetKey = targetKind === 'turn_group' ? targetGroupId
            : targetKind === 'context_item' ? contextItemMap.get(sourceTargetKey)
              : sourceTargetKey
          if (targetKey === undefined) {
            throw lensError('CONTEXT_OVERRIDE_CONFLICT', 'A copied Context Override target is missing.', 409)
          }
          this.database.prepare(`
            INSERT INTO context_overrides(
              context_override_id, turn_group_id, target_kind, target_key, mode,
              body_text, source_digest, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            createId('override'), targetGroupId, targetKind, targetKey,
            stringField(override, 'mode'), stringField(override, 'body_text'),
            stringField(override, 'source_digest'), timestamp, timestamp
          )
        }
      }
      this.database.prepare(`
        UPDATE agent_sessions SET context_ordinal_high_water = ?, context_revision = context_revision + 1,
          updated_at = ? WHERE session_id = ?
      `).run(ordinal, timestamp, sessionId)
      if (purpose === 'automatic') {
        const run = input.runId === undefined ? undefined : this.#requireRun(input.runId)
        if (run === undefined || stringField(run, 'state') !== 'READY' || stringField(run, 'session_id') !== sessionId) {
          throw lensError('MODEL_ATTEMPT_CONFLICT', 'The Automatic Compaction Run changed.', 409)
        }
      } else if (purpose === 'reactive') {
        const step = input.stepId === undefined ? undefined : this.#requireStep(input.stepId)
        if (step === undefined || stringField(step, 'state') !== 'RUNNING'
          || numberField(step, 'reactive_compaction_attempted') !== 0) {
          throw lensError('MODEL_ATTEMPT_CONFLICT', 'The Reactive Compaction Step changed.', 409)
        }
        this.database.prepare(`
          UPDATE steps SET reactive_compaction_attempted = 1, revision = revision + 1 WHERE step_id = ?
        `).run(input.stepId)
      }
      return {
        value: {
          changed: true,
          operation_id: input.operationId,
          model_attempt: attemptSummary(attempt),
          context: this.#contextRevisionResponse(sessionId)
        },
        changes: [
          entity('message', summaryMessageId, input.agentId, `/api/v1/messages/${summaryMessageId}`, 0, 'created'),
          entity('session', sessionId, input.agentId, `/api/v1/agents/${input.agentId}`, null, 'updated')
        ]
      }
    })
  }

  async setContextVisibility(
    agentId: string,
    turnGroupIds: readonly string[],
    visible: boolean,
    expectedContextRevision: number
  ): Promise<Row> {
    return this.withContextPreparationLock(agentId, () => this.#write(() => {
      const session = this.#requireSessionByAgent(agentId)
      if (numberField(session, 'context_revision') !== expectedContextRevision) {
        throw lensError('REVISION_CONFLICT', 'The Context revision changed.', 409)
      }
      const sessionId = stringField(session, 'session_id')
      for (const groupId of turnGroupIds) {
        const group = this.#requireCompleteGroup(groupId, sessionId)
        const compaction = this.database.prepare(`
          SELECT 1 FROM context_items WHERE turn_group_id = ? AND kind = 'compaction'
        `).get(groupId)
        if (!visible && compaction !== undefined) {
          throw lensError('CONTEXT_GROUP_INVALID', 'A Compaction group must remain visible.', 422)
        }
        this.#ensureGroupUnlocked(group)
        this.database.prepare(`
          UPDATE context_items SET visible = ?, revision = revision + 1 WHERE turn_group_id = ?
        `).run(visible ? 1 : 0, groupId)
      }
      const timestamp = now()
      this.#incrementContextRevision(sessionId, timestamp)
      return {
        value: this.#contextRevisionResponse(sessionId),
        changes: turnGroupIds.map((groupId) => entity('context_item', groupId, agentId, `/api/v1/agents/${agentId}/context`, null, 'updated'))
      }
    }))
  }

  async reorderContext(
    agentId: string,
    orderedTurnGroupIds: readonly string[],
    expectedContextRevision: number
  ): Promise<Row> {
    return this.withContextPreparationLock(agentId, () => this.#write(() => {
      const session = this.#requireSessionByAgent(agentId)
      if (numberField(session, 'context_revision') !== expectedContextRevision) {
        throw lensError('REVISION_CONFLICT', 'The Context revision changed.', 409)
      }
      const sessionId = stringField(session, 'session_id')
      const boundary = this.#compactionBoundary(sessionId)
      const groups = this.database.prepare(`
        SELECT DISTINCT turn_group_id FROM context_items
        WHERE session_id = ? AND ordinal > ? ORDER BY ordinal
      `).pluck().all(sessionId, boundary) as string[]
      if (new Set(orderedTurnGroupIds).size !== orderedTurnGroupIds.length
        || groups.length !== orderedTurnGroupIds.length
        || groups.some((id) => !orderedTurnGroupIds.includes(id))) {
        throw lensError('CONTEXT_ORDER_INVALID', 'The complete unlocked TurnGroup order is required.', 422)
      }
      for (const groupId of orderedTurnGroupIds) this.#requireCompleteGroup(groupId, sessionId)
      const offset = numberField(session, 'context_ordinal_high_water') + 1_000_000
      this.database.prepare(`UPDATE context_items SET ordinal = ordinal + ? WHERE session_id = ? AND ordinal > ?`).run(offset, sessionId, boundary)
      let ordinal = boundary
      for (const groupId of orderedTurnGroupIds) {
        const items = this.database.prepare(`
          SELECT context_item_id FROM context_items WHERE turn_group_id = ? ORDER BY turn_group_ordinal
        `).pluck().all(groupId) as string[]
        for (const itemId of items) {
          ordinal += 1
          this.database.prepare(`UPDATE context_items SET ordinal = ?, revision = revision + 1 WHERE context_item_id = ?`).run(ordinal, itemId)
        }
      }
      const timestamp = now()
      this.database.prepare(`
        UPDATE agent_sessions SET context_ordinal_high_water = ?, context_revision = context_revision + 1,
          updated_at = ? WHERE session_id = ?
      `).run(ordinal, timestamp, sessionId)
      return {
        value: this.#contextRevisionResponse(sessionId),
        changes: orderedTurnGroupIds.map((id) => entity('context_item', id, agentId, `/api/v1/agents/${agentId}/context`, null, 'updated'))
      }
    }))
  }

  async resetProjection(
    agentId: string,
    expectedContextRevision: number,
    stages?: readonly string[]
  ): Promise<Row> {
    return this.withContextPreparationLock(agentId, () => this.#writeMutex.runExclusive(() => {
      const transaction = this.database.transaction(() => {
        const session = this.#requireSessionByAgent(agentId)
        if (numberField(session, 'context_revision') !== expectedContextRevision) {
          throw lensError('REVISION_CONFLICT', 'The Context revision changed.', 409)
        }
        const sessionId = stringField(session, 'session_id')
        const deleted = stages === undefined
          ? this.database.prepare(`
              DELETE FROM projection_decisions WHERE anchor_context_item_id IN (
                SELECT context_item_id FROM context_items WHERE session_id = ?
              )
            `).run(sessionId)
          : (() => {
              const placeholders = stages.map(() => '?').join(',')
              return this.database.prepare(`
                DELETE FROM projection_decisions WHERE anchor_context_item_id IN (
                  SELECT context_item_id FROM context_items WHERE session_id = ?
                ) AND stage IN (${placeholders})
              `).run(sessionId, ...stages)
            })()
        if (deleted.changes > 0) {
          this.#bumpCollectionRevision(`agent:${agentId}:projection-decisions`, now())
        }
        return this.#contextRevisionResponse(sessionId)
      })
      const result = transaction()
      this.#appendEventLog(takeCapturedMutations(this.database), null)
      this.#workContextProjectionCache.delete(agentId)
      return result
    }))
  }

  async cacheProjectionDecisions(
    agentId: string,
    decisions: readonly ProjectionDecision[]
  ): Promise<{ readonly cached: number; readonly rejected: readonly string[] }> {
    return this.#writeMutex.runExclusive(() => {
      const session = this.#requireSessionByAgent(agentId)
      this.#ensureAgentAggregateSessionActive(this.#requireAgent(agentId))
      const sessionId = stringField(session, 'session_id')
      const timestamp = now()
      const transaction = this.database.transaction(() => {
        let cached = 0
        const rejected: string[] = []
        for (const decision of decisions) {
          const anchor = decision.anchor_context_item_id
          const belongs = this.database.prepare(`
            SELECT 1 FROM context_items WHERE context_item_id = ? AND session_id = ?
          `).get(anchor, sessionId)
          if (belongs === undefined) {
            rejected.push(decision.decision_key)
            continue
          }
          this.database.prepare(`
            INSERT INTO projection_decisions(
              anchor_context_item_id, stage, decision_key, source_set_digest,
              override_set_digest, tokenizer_id, stage_version, config_digest,
              full_context_revision, full_context_high_water, work_context_source_digest,
              request_context_frame_digest, estimator_id, estimator_version,
              decision_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(anchor_context_item_id, stage, decision_key) DO UPDATE SET
              source_set_digest = excluded.source_set_digest,
              override_set_digest = excluded.override_set_digest,
              tokenizer_id = excluded.tokenizer_id,
              stage_version = excluded.stage_version,
              config_digest = excluded.config_digest,
              full_context_revision = excluded.full_context_revision,
              full_context_high_water = excluded.full_context_high_water,
              work_context_source_digest = excluded.work_context_source_digest,
              request_context_frame_digest = excluded.request_context_frame_digest,
              estimator_id = excluded.estimator_id,
              estimator_version = excluded.estimator_version,
              decision_json = excluded.decision_json,
              created_at = excluded.created_at
          `).run(
            anchor,
            decision.stage,
            decision.decision_key,
            decision.source_set_digest,
            decision.override_set_digest,
            decision.tokenizer_id,
            decision.stage_version,
            decision.config_digest,
            decision.full_context_revision ?? numberField(session, 'context_revision'),
            decision.full_context_high_water ?? numberField(session, 'context_ordinal_high_water'),
            decision.work_context_source_digest ?? decision.source_set_digest,
            decision.request_context_frame_digest ?? decision.source_set_digest,
            decision.estimator_id ?? decision.tokenizer_id,
            decision.estimator_version ?? '1',
            canonicalJson(decision.decision_json),
            timestamp
          )
          cached += 1
        }
        if (cached > 0) {
          this.#bumpCollectionRevision(`agent:${agentId}:projection-decisions`, timestamp)
        }
        return { cached, rejected }
      })
      const result = transaction()
      this.#appendEventLog(takeCapturedMutations(this.database), null)
      return result
    })
  }

  projectionDecisionsForAgent(agentId: string): Page<Row> {
    const session = this.#requireSessionByAgent(agentId)
    const sessionId = stringField(session, 'session_id')
    const rows = this.database.prepare(`
      SELECT d.* FROM projection_decisions d
      JOIN context_items i ON i.context_item_id = d.anchor_context_item_id
      WHERE i.session_id = ? ORDER BY d.created_at, d.anchor_context_item_id, d.stage, d.decision_key
    `).all(sessionId) as Row[]
    return {
      items: rows.map((row) => ({
        anchor_context_item_id: stringField(row, 'anchor_context_item_id'),
        stage: stringField(row, 'stage'),
        decision_key: stringField(row, 'decision_key'),
        source_set_digest: stringField(row, 'source_set_digest'),
        override_set_digest: nullableField(row, 'override_set_digest'),
        tokenizer_id: stringField(row, 'tokenizer_id'),
        stage_version: stringField(row, 'stage_version'),
        config_digest: stringField(row, 'config_digest'),
        full_context_revision: numberField(row, 'full_context_revision'),
        full_context_high_water: numberField(row, 'full_context_high_water'),
        work_context_source_digest: stringField(row, 'work_context_source_digest'),
        request_context_frame_digest: stringField(row, 'request_context_frame_digest'),
        estimator_id: stringField(row, 'estimator_id'),
        estimator_version: stringField(row, 'estimator_version'),
        decision_json: parseJsonValue(stringField(row, 'decision_json')),
        created_at: stringField(row, 'created_at')
      })),
      next_cursor: null,
      collection_revision: this.#collectionRevision(`agent:${agentId}:projection-decisions`)
    }
  }

  projectionDecisionsPage(agentId: string, window?: StorePageWindow): StoreWindowedPage<Row> {
    const transaction = this.database.transaction(() => {
      const session = this.#requireSessionByAgent(agentId)
      const sessionId = stringField(session, 'session_id')
      const revision = this.#collectionRevision(`agent:${agentId}:projection-decisions`)
      assertPageRevision(revision, window)
      const after = projectionDecisionCursor(window?.after)
      const keyset = after === null ? '' : `AND (
        (d.created_at > ?)
        OR (d.created_at = ? AND d.anchor_context_item_id > ?)
        OR (d.created_at = ? AND d.anchor_context_item_id = ? AND d.stage > ?)
        OR (d.created_at = ? AND d.anchor_context_item_id = ? AND d.stage = ? AND d.decision_key > ?)
      )`
      const parameters: Array<string | number> = [sessionId]
      if (after !== null) {
        parameters.push(
          after[0],
          after[0], after[1],
          after[0], after[1], after[2],
          after[0], after[1], after[2], after[3]
        )
      }
      const rows = this.database.prepare(`
        SELECT d.* FROM projection_decisions d
        JOIN context_items i ON i.context_item_id = d.anchor_context_item_id
        WHERE i.session_id = ? ${keyset}
        ORDER BY d.created_at, d.anchor_context_item_id, d.stage, d.decision_key
        LIMIT ?
      `).all(...parameters, sqlPageLimit(window)) as Row[]
      return finishWindowedPage(rows, revision, window, projectionDecisionDocument)
    })
    return transaction()
  }

  turnGroups(
    agentId: string,
    direction: 'forward' | 'backward' = 'backward',
    window?: StorePageWindow
  ): StoreWindowedPage<Row> {
    const transaction = this.database.transaction(() => {
      const session = this.#requireSessionByAgent(agentId)
      const sessionId = stringField(session, 'session_id')
      const revision = String(numberField(session, 'context_revision'))
      assertPageRevision(revision, window)
      const boundary = this.#compactionBoundary(sessionId)
      const order = direction === 'forward' ? 'ASC' : 'DESC'
      const comparator = direction === 'forward' ? '>' : '<'
      const after = pairCursor(window?.after, 'number', 'string')
      const parameters: Array<string | number> = [sessionId]
      if (after !== null) parameters.push(after[0], after[0], after[1])
      const rows = this.database.prepare(`
        SELECT g.turn_group_id, g.session_id, g.kind, g.state, g.created_at, g.completed_at, g.revision,
          coalesce(min(i.ordinal), 0) AS group_ordinal,
          count(i.context_item_id) AS item_count,
          coalesce(min(i.ordinal), 0) AS first_item_ordinal,
          coalesce(max(i.ordinal), 0) AS last_item_ordinal,
          coalesce(min(i.visible), 0) AS all_visible
        FROM context_turn_groups g
        LEFT JOIN context_items i ON i.turn_group_id = g.turn_group_id
        WHERE g.session_id = ?
        GROUP BY g.turn_group_id
        ${after === null ? '' : `HAVING (
          (coalesce(min(i.ordinal), 0) ${comparator} ?)
          OR (coalesce(min(i.ordinal), 0) = ? AND g.turn_group_id ${comparator} ?)
        )`}
        ORDER BY group_ordinal ${order}, g.turn_group_id ${order}
        LIMIT ?
      `).all(...parameters, sqlPageLimit(window)) as Row[]
      return finishWindowedPage(rows, revision, window, (row) => turnGroupSummary(row, boundary))
    })
    return transaction()
  }

  agentCapabilityDetail(agentId: string, capabilityId: string): Row {
    this.#requireAgent(agentId)
    const assignment = this.database.prepare(`
      SELECT * FROM agent_assigned_capabilities WHERE agent_id = ? AND capability_id = ?
    `).get(agentId, capabilityId) as Row | undefined
    const loaded = this.database.prepare(`
      SELECT * FROM agent_loaded_capabilities WHERE agent_id = ? AND capability_id = ?
    `).get(agentId, capabilityId) as Row | undefined
    return {
      assignment: assignment === undefined ? null : assignedCapabilitySummary(assignment),
      loaded: loaded === undefined ? null : loadedCapabilitySummary(loaded)
    }
  }

  agentCapabilityState(agentId: string): Row {
    return this.#capabilityState(agentId)
  }

  runCallsPage(runId: string, window?: StorePageWindow): StoreWindowedPage<Row> {
    const transaction = this.database.transaction(() => {
      this.#requireRun(runId)
      const after = runCallCursor(window?.after)
      const keyset = after === null ? '' : `AND (
        s.step_ordinal > ?
        OR (s.step_ordinal = ? AND c.call_ordinal > ?)
        OR (s.step_ordinal = ? AND c.call_ordinal = ? AND c.call_id > ?)
      )`
      const parameters: Array<string | number> = [runId]
      if (after !== null) {
        parameters.push(after[0], after[0], after[1], after[0], after[1], after[2])
      }
      const revision = this.#collectionRevision(`run:${runId}:calls`)
      assertPageRevision(revision, window)
      const rows = this.database.prepare(`
        SELECT c.*, s.step_ordinal, p.partition_ordinal, p.kind AS partition_kind
        FROM calls c
        JOIN steps s ON s.step_id = c.step_id
        LEFT JOIN call_partitions p ON p.partition_id = c.partition_id
        WHERE s.run_id = ? ${keyset}
        ORDER BY s.step_ordinal, c.call_ordinal, c.call_id LIMIT ?
      `).all(...parameters, sqlPageLimit(window)) as Row[]
      return finishWindowedPage(rows, revision, window, callSummary)
    })
    return transaction()
  }

  async refreshCapabilities(
    agentId: string,
    expectedRevision: number,
    definitions: readonly DefinitionSnapshot[]
  ): Promise<Row> {
    return this.#write(() => {
      const agent = this.#requireAgent(agentId)
      this.#ensureAgentAggregateSessionActive(agent)
      this.#expectRevision(agent, expectedRevision)
      const session = this.#requireSessionByAgent(agentId)
      if (this.#liveRun(stringField(session, 'session_id')) !== undefined) {
        throw lensError('AGENT_BUSY', 'Capabilities can only be refreshed while the Agent is idle.', 409)
      }
      this.#ensureTaskActive(this.#requireTask(stringField(agent, 'task_id')))
      const timestamp = now()
      const parentAgentId = nullableField(agent, 'parent_agent_id')
      const effectiveDefinitions = parentAgentId === null
        ? definitions
        : (() => {
            const parentAssignments = new Set((this.database.prepare(`
              SELECT capability_id FROM agent_assigned_capabilities WHERE agent_id = ?
            `).all(parentAgentId) as Row[]).map((row) => stringField(row, 'capability_id')))
            return definitions.filter((definition) => parentAssignments.has(definition.definition.id))
          })()
      this.database.prepare('DELETE FROM agent_loaded_capabilities WHERE agent_id = ?').run(agentId)
      this.database.prepare('DELETE FROM agent_assigned_capabilities WHERE agent_id = ?').run(agentId)
      this.#replaceAssignments(agentId, effectiveDefinitions, timestamp, 'user_refresh')
      this.database.prepare(
        'UPDATE agents SET revision = revision + 1, updated_at = ? WHERE agent_id = ?'
      ).run(timestamp, agentId)
      return {
        value: this.#capabilityState(agentId),
        changes: [entity('agent', agentId, stringField(agent, 'task_id'), `/api/v1/agents/${agentId}`, expectedRevision + 1, 'updated')],
        collectionKeys: [`agent:${agentId}:capabilities`]
      }
    })
  }

  async setLoadedCapabilities(
    agentId: string,
    expectedRevision: number,
    capabilityIds: readonly string[],
    load: boolean
  ): Promise<Row> {
    return this.#write(() => {
      const agent = this.#requireAgent(agentId)
      this.#ensureAgentAggregateSessionActive(agent)
      this.#expectRevision(agent, expectedRevision)
      this.#ensureTaskActive(this.#requireTask(stringField(agent, 'task_id')))
      const timestamp = now()
      for (const capabilityId of capabilityIds) {
        const assigned = this.database.prepare(`
          SELECT * FROM agent_assigned_capabilities WHERE agent_id = ? AND capability_id = ?
        `).get(agentId, capabilityId) as Row | undefined
        if (assigned === undefined) {
          throw lensError('CAPABILITY_NOT_ASSIGNED', 'A Capability is not assigned to this Agent.', 422)
        }
        if (load) {
          this.database.prepare(`
            INSERT INTO agent_loaded_capabilities(
              agent_id, capability_id, definition_digest, loaded_by, loaded_at
            ) VALUES (?, ?, ?, 'user', ?)
            ON CONFLICT(agent_id, capability_id) DO NOTHING
          `).run(agentId, capabilityId, stringField(assigned, 'definition_digest'), timestamp)
        } else {
          if (stringField(assigned, 'load_mode') === 'eager') {
            throw lensError('CALL_STATE_CONFLICT', 'An eager Capability cannot be unloaded.', 409)
          }
          this.database.prepare(`
            DELETE FROM agent_loaded_capabilities WHERE agent_id = ? AND capability_id = ?
          `).run(agentId, capabilityId)
        }
      }
      this.database.prepare(
        'UPDATE agents SET revision = revision + 1, updated_at = ? WHERE agent_id = ?'
      ).run(timestamp, agentId)
      return {
        value: this.#capabilityState(agentId),
        changes: [entity('agent', agentId, stringField(agent, 'task_id'), `/api/v1/agents/${agentId}`, expectedRevision + 1, 'updated')],
        collectionKeys: [`agent:${agentId}:capabilities`]
      }
    })
  }

  async loadCapabilitiesFromSearch(
    agentId: string,
    capabilityIds: readonly string[],
    allowedCapabilityIds: readonly string[],
    definitionRefreshes: readonly DefinitionSnapshot[] = []
  ): Promise<{
    readonly loaded: readonly string[]
    readonly refreshed: readonly string[]
  }> {
    return this.#write(() => {
      const agent = this.#requireAgent(agentId)
      this.#ensureAgentAggregateSessionActive(agent)
      if (capabilityIds.some((id) => !allowedCapabilityIds.includes(id))) {
        throw lensError('CALL_ARGUMENTS_INVALID', 'A requested Capability was not returned by this search.', 422)
      }
      const requestedIds = new Set(capabilityIds)
      const refreshById = new Map(definitionRefreshes.map((snapshot) => [snapshot.definition.id, snapshot]))
      if (refreshById.size !== definitionRefreshes.length
        || definitionRefreshes.some((snapshot) => !requestedIds.has(snapshot.definition.id))) {
        throw lensError('CALL_ARGUMENTS_INVALID', 'A Capability refresh does not belong to this search load.', 422)
      }
      const assignedById = new Map(capabilityIds.map((capabilityId) => {
        const assigned = this.database.prepare(`
          SELECT * FROM agent_assigned_capabilities WHERE agent_id = ? AND capability_id = ?
        `).get(agentId, capabilityId) as Row | undefined
        if (assigned === undefined) {
          throw lensError('CAPABILITY_NOT_ASSIGNED', 'A Capability is not assigned to this Agent.', 422)
        }
        return [capabilityId, assigned] as const
      }))
      const timestamp = now()
      const loaded: string[] = []
      const refreshed: string[] = []
      for (const capabilityId of capabilityIds) {
        const assigned = assignedById.get(capabilityId)
        if (assigned === undefined) throw new TypeError('The assigned Capability snapshot is unavailable.')
        const refresh = refreshById.get(capabilityId)
        const definitionDigest = refresh?.definitionDigest ?? stringField(assigned, 'definition_digest')
        if (refresh !== undefined && definitionDigest !== stringField(assigned, 'definition_digest')) {
          this.database.prepare(`
            UPDATE agent_assigned_capabilities SET
              definition_version = ?, definition_json = ?, definition_digest = ?,
              catalog_entry_json = ?, load_mode = ?
            WHERE agent_id = ? AND capability_id = ?
          `).run(
            refresh.definition.version,
            refresh.definitionJson,
            refresh.definitionDigest,
            canonicalJson(refresh.catalogEntry),
            refresh.definition.loadMode,
            agentId,
            capabilityId
          )
          refreshed.push(capabilityId)
        }
        this.database.prepare(`
          INSERT INTO agent_loaded_capabilities(
            agent_id, capability_id, definition_digest, loaded_by, loaded_at
          ) VALUES (?, ?, ?, 'capability_search', ?)
          ON CONFLICT(agent_id, capability_id) DO UPDATE SET
            definition_digest = excluded.definition_digest,
            loaded_by = excluded.loaded_by,
            loaded_at = excluded.loaded_at,
            revision = agent_loaded_capabilities.revision + 1
          WHERE agent_loaded_capabilities.definition_digest <> excluded.definition_digest
        `).run(agentId, capabilityId, definitionDigest, timestamp)
        loaded.push(capabilityId)
      }
      if (loaded.length > 0) {
        this.database.prepare(`
          UPDATE agents SET revision = revision + 1, updated_at = ? WHERE agent_id = ?
        `).run(timestamp, agentId)
      }
      const changes: ChangedEntityRef[] = loaded.length === 0
        ? []
        : [entity('agent', agentId, stringField(agent, 'task_id'), `/api/v1/agents/${agentId}`, null, 'updated')]
      for (const capabilityId of refreshed) {
        changes.push(entity(
          'capability_assignment',
          `${agentId}:${capabilityId}`,
          agentId,
          `/api/v1/agents/${agentId}/capabilities?view=assigned`,
          null,
          'updated'
        ))
      }
      for (const capabilityId of loaded) {
        changes.push(entity(
          'loaded_capability',
          `${agentId}:${capabilityId}`,
          agentId,
          `/api/v1/agents/${agentId}/capabilities?view=loaded`,
          null,
          'updated'
        ))
      }
      return {
        value: { loaded, refreshed },
        changes,
        collectionKeys: [`agent:${agentId}:capabilities`]
      }
    }, true)
  }

  taskPage(
    archive: 'active' | 'archived' | 'all' = 'active',
    window?: StorePageWindow,
    projectId?: string
  ): StoreWindowedPage<Row> {
    const transaction = this.database.transaction(() => {
      const clauses = archive === 'active' ? ['archived_at IS NULL']
        : archive === 'archived' ? ['archived_at IS NOT NULL'] : []
      const parameters: Array<string | number> = []
      if (projectId !== undefined) {
        clauses.push('project_id = ?')
        parameters.push(projectId)
      }
      const after = pairCursor(window?.after, 'string', 'string')
      if (after !== null) {
        clauses.push('(created_at > ? OR (created_at = ? AND task_id > ?))')
        parameters.push(after[0], after[0], after[1])
      }
      const where = clauses.length === 0 ? '' : `WHERE ${clauses.join(' AND ')}`
      const revision = this.#collectionRevision('tasks')
      assertPageRevision(revision, window)
      const rows = this.database.prepare(`
        SELECT * FROM tasks ${where} ORDER BY created_at, task_id LIMIT ?
      `).all(...parameters, sqlPageLimit(window)) as Row[]
      return finishWindowedPage(rows, revision, window, taskSummary)
    })
    return transaction()
  }

  taskDetail(taskId: string): Row {
    const task = this.#taskSummary(taskId)
    const counts = this.database.prepare(`
      SELECT count(*) AS total_agent_count,
        sum(CASE WHEN parent_agent_id IS NULL THEN 1 ELSE 0 END) AS root_agent_count
      FROM agents WHERE task_id = ?
    `).get(taskId) as Row
    const active = this.database.prepare(`
      SELECT count(*) FROM runs r JOIN agent_sessions s ON s.session_id = r.session_id
      JOIN agents a ON a.agent_id = s.agent_id
      WHERE a.task_id = ? AND r.state IN ('READY','RUNNING','WAITING')
    `).pluck().get(taskId) as number
    return {
      task,
      root_agent_count: Number(counts.root_agent_count ?? 0),
      total_agent_count: numberField(counts, 'total_agent_count'),
      active_run_count: active
    }
  }

  taskAgents(taskId: string, parentAgentId?: string, window?: StorePageWindow): StoreWindowedPage<Row> {
    const transaction = this.database.transaction(() => {
      this.#requireTask(taskId)
      const clauses = ['task_id = ?']
      const parameters: Array<string | number> = [taskId]
      if (parentAgentId !== undefined) { clauses.push('parent_agent_id = ?'); parameters.push(parentAgentId) }
      const after = pairCursor(window?.after, 'number', 'string')
      if (after !== null) {
        clauses.push('(created_seq > ? OR (created_seq = ? AND agent_id > ?))')
        parameters.push(after[0], after[0], after[1])
      }
      const revision = this.#collectionRevision(`task:${taskId}:agents`)
      assertPageRevision(revision, window)
      const rows = this.database.prepare(`
        SELECT * FROM agents WHERE ${clauses.join(' AND ')}
        ORDER BY created_seq, agent_id LIMIT ?
      `).all(...parameters, sqlPageLimit(window)) as Row[]
      return finishWindowedPage(
        rows, revision, window, (row) => this.#agentSummary(stringField(row, 'agent_id'))
      )
    })
    return transaction()
  }

  agentDetail(agentId: string): Row {
    const agent = this.#agentSummary(agentId)
    const session = this.#requireSessionByAgent(agentId)
    const sessionId = stringField(session, 'session_id')
    const run = this.#liveRun(sessionId)
    const plan = this.database.prepare('SELECT * FROM agent_plans WHERE agent_id = ?').get(agentId) as Row | undefined
    return {
      agent,
      session: sessionSummary(session),
      active_run: run === undefined ? null : runSummary(run),
      plan: plan === undefined ? null : agentPlanDocument(plan)
    }
  }

  messageDocument(messageId: string): Row {
    const row = this.database.prepare('SELECT * FROM messages WHERE message_id = ?').get(messageId) as Row | undefined
    if (row === undefined) throw lensError('MESSAGE_NOT_FOUND', 'Message not found.', 404)
    return messageDocument(row)
  }

  taskAgentCursorKey(agentId: string): readonly [number, string] {
    const row = this.database.prepare('SELECT created_seq FROM agents WHERE agent_id = ?').get(agentId) as Row | undefined
    if (row === undefined) throw lensError('AGENT_NOT_FOUND', 'Agent not found.', 404)
    return [numberField(row, 'created_seq'), agentId]
  }

  modelAttemptCursorKey(attemptId: string): readonly [string, string] {
    const row = this.database.prepare('SELECT created_at FROM model_attempts WHERE attempt_id = ?').get(attemptId) as Row | undefined
    if (row === undefined) throw lensError('MODEL_ATTEMPT_NOT_FOUND', 'ModelAttempt not found.', 404)
    return [stringField(row, 'created_at'), attemptId]
  }

  callCursorKey(callId: string): readonly [string, string] {
    const row = this.database.prepare('SELECT created_at FROM calls WHERE call_id = ?').get(callId) as Row | undefined
    if (row === undefined) throw lensError('CALL_NOT_FOUND', 'Call not found.', 404)
    return [stringField(row, 'created_at'), callId]
  }

  pendingMessage(pendingMessageId: string): Row {
    const row = this.database.prepare(`
      SELECT * FROM pending_messages WHERE pending_message_id = ?
    `).get(pendingMessageId) as Row | undefined
    if (row === undefined) throw lensError('PENDING_MESSAGE_NOT_FOUND', 'Pending Message not found.', 404)
    return pendingSummary(row)
  }

  pendingMessagesPage(agentId: string, window?: StorePageWindow): StoreWindowedPage<Row> {
    const transaction = this.database.transaction(() => {
      const session = this.#requireSessionByAgent(agentId)
      const sessionId = stringField(session, 'session_id')
      const revision = String(numberField(session, 'pending_revision'))
      assertPageRevision(revision, window)
      const after = pairCursor(window?.after, 'number', 'string')
      const keyset = after === null
        ? ''
        : 'AND (pending_seq > ? OR (pending_seq = ? AND pending_message_id > ?))'
      const parameters: Array<string | number> = [sessionId]
      if (after !== null) parameters.push(after[0], after[0], after[1])
      const rows = this.database.prepare(`
        SELECT * FROM pending_messages WHERE session_id = ? ${keyset}
        ORDER BY pending_seq, pending_message_id LIMIT ?
      `).all(...parameters, sqlPageLimit(window)) as Row[]
      return finishWindowedPage(rows, revision, window, pendingSummary)
    })
    return transaction()
  }

  async updatePendingMessage(
    pendingMessageId: string,
    expectedRevision: number,
    bodyText: string
  ): Promise<Row> {
    return this.#write(() => {
      const pending = this.#requirePendingMessage(pendingMessageId)
      this.#expectRevision(pending, expectedRevision)
      const sessionId = stringField(pending, 'session_id')
      this.#ensureRuntimeSessionActive(sessionId)
      const messageId = stringField(pending, 'message_id')
      const message = this.#requireMessage(messageId)
      if (stringField(message, 'origin') !== 'user') {
        throw lensError('CONTEXT_GROUP_INVALID', 'Only user Pending Messages can be edited.', 422)
      }
      const timestamp = now()
      this.database.prepare(`
        UPDATE messages SET body_text = ?, updated_at = ?, revision = revision + 1
        WHERE message_id = ?
      `).run(bodyText, timestamp, messageId)
      this.database.prepare(`
        UPDATE pending_messages SET revision = revision + 1 WHERE pending_message_id = ?
      `).run(pendingMessageId)
      this.database.prepare(`
        UPDATE agent_sessions SET pending_revision = pending_revision + 1, updated_at = ?
        WHERE session_id = ?
      `).run(timestamp, sessionId)
      const currentSession = this.#requireSession(sessionId)
      return {
        value: {
          pending_revision: numberField(currentSession, 'pending_revision'),
          pending_message: pendingSummary(this.#requirePendingMessage(pendingMessageId)),
          message: messageDocument(this.#requireMessage(messageId))
        },
        changes: [
          entity(
            'pending_message', pendingMessageId, sessionId,
            `/api/v1/pending-messages/${pendingMessageId}`, expectedRevision + 1, 'updated'
          ),
          entity(
            'message', messageId, stringField(message, 'agent_id'),
            `/api/v1/messages/${messageId}`, numberField(message, 'revision') + 1, 'updated'
          )
        ]
      }
    })
  }

  async cancelPendingMessage(pendingMessageId: string, expectedRevision: number): Promise<Row> {
    return this.#write(() => {
      const pending = this.#requirePendingMessage(pendingMessageId)
      this.#expectRevision(pending, expectedRevision)
      const sessionId = stringField(pending, 'session_id')
      const session = this.#requireSession(sessionId)
      const agentId = stringField(session, 'agent_id')
      const agent = this.#requireAgent(agentId)
      this.#ensureRuntimeSessionActive(sessionId)
      const task = this.#requireTask(stringField(agent, 'task_id'))
      const aggregateSessionId = nullableField(agent, 'session_id')
      const timestamp = now()
      this.database.prepare('DELETE FROM pending_messages WHERE pending_message_id = ?').run(pendingMessageId)
      this.database.prepare(`
        UPDATE agent_sessions SET pending_revision = pending_revision + 1, updated_at = ?
        WHERE session_id = ?
      `).run(timestamp, sessionId)
      const changes: ChangedEntityRef[] = [entity(
        'pending_message', pendingMessageId, sessionId,
        `/api/v1/pending-messages/${pendingMessageId}`, expectedRevision, 'deleted',
        {
          project_id: stringField(task, 'project_id'),
          task_id: stringField(agent, 'task_id'),
          ...(aggregateSessionId === null ? {} : { session_id: aggregateSessionId }),
          agent_id: agentId
        }
      )]
      const run = this.#liveRun(sessionId)
      if (run !== undefined
        && stringField(run, 'state') === 'READY'
        && numberField(run, 'initial_step_pending') === 0
        && numberField(run, 'tool_continuation_pending') === 0
        && this.database.prepare(
          'SELECT 1 FROM pending_messages WHERE session_id = ? LIMIT 1'
        ).get(sessionId) === undefined) {
        const runId = stringField(run, 'run_id')
        this.database.prepare(`
          UPDATE runs SET state = 'TERMINAL', outcome = 'cancelled', ended_at = ?,
            revision = revision + 1 WHERE run_id = ?
        `).run(timestamp, runId)
        changes.push(entity(
          'run', runId, sessionId, `/api/v1/agents/${agentId}/runs`,
          numberField(run, 'revision') + 1, 'updated'
        ))
      }
      return {
        value: {
          ok: true,
          pending_revision: numberField(this.#requireSession(sessionId), 'pending_revision')
        },
        changes
      }
    })
  }

  async reorderPendingMessages(
    agentId: string,
    expectedPendingRevision: number,
    orderedPendingMessageIds: readonly string[]
  ): Promise<Row> {
    return this.#write(() => {
      const session = this.#requireSessionByAgent(agentId)
      const sessionId = stringField(session, 'session_id')
      this.#ensureRuntimeSessionActive(sessionId)
      if (numberField(session, 'pending_revision') !== expectedPendingRevision) {
        throw lensError('REVISION_CONFLICT', 'The Pending Message collection changed.', 409)
      }
      const current = this.database.prepare(`
        SELECT * FROM pending_messages WHERE session_id = ? ORDER BY pending_seq, pending_message_id
      `).all(sessionId) as Row[]
      const currentIds = current.map((item) => stringField(item, 'pending_message_id'))
      const requested = new Set(orderedPendingMessageIds)
      if (requested.size !== orderedPendingMessageIds.length
        || currentIds.length !== orderedPendingMessageIds.length
        || currentIds.some((id) => !requested.has(id))) {
        throw lensError(
          'PENDING_MESSAGE_SET_CONFLICT',
          'The requested Pending Message set is not the complete current collection.',
          409
        )
      }
      const highWater = numberField(session, 'pending_seq_high_water')
      if (highWater + orderedPendingMessageIds.length > Number.MAX_SAFE_INTEGER) {
        throw lensError('STORE_CONSTRAINT_FAILED', 'The Pending Message sequence is exhausted.', 503)
      }
      const timestamp = now()
      const update = this.database.prepare(`
        UPDATE pending_messages SET pending_seq = ?, revision = revision + 1
        WHERE pending_message_id = ? AND session_id = ?
      `)
      for (const [index, id] of orderedPendingMessageIds.entries()) {
        update.run(highWater + index + 1, id, sessionId)
      }
      this.database.prepare(`
        UPDATE agent_sessions SET pending_seq_high_water = ?, pending_revision = pending_revision + 1,
          updated_at = ? WHERE session_id = ?
      `).run(highWater + orderedPendingMessageIds.length, timestamp, sessionId)
      const items = this.database.prepare(`
        SELECT * FROM pending_messages WHERE session_id = ? ORDER BY pending_seq, pending_message_id
      `).all(sessionId) as Row[]
      const sessionChange = entity(
        'session', sessionId, agentId, `/api/v1/agents/${agentId}`, null, 'updated'
      )
      return {
        value: {
          pending_revision: numberField(this.#requireSession(sessionId), 'pending_revision'),
          items: items.map(pendingSummary)
        },
        changes: items.length === 0
          ? [sessionChange]
          : items.map((item) => entity(
              'pending_message', stringField(item, 'pending_message_id'), sessionId,
              `/api/v1/pending-messages/${stringField(item, 'pending_message_id')}`,
              numberField(item, 'revision'), 'updated'
            ))
      }
    })
  }

  sessionTimelinePage(
    sessionId: string,
    filter: SessionTimelineFilter = {},
    window?: StorePageWindow
  ): StoreWindowedPage<Row> {
    const transaction = this.database.transaction(() => {
      this.#requireAggregateSession(sessionId)
      const revision = this.#collectionRevision(`session:${sessionId}:timeline`)
      assertPageRevision(revision, window)
      const clauses = ['a.session_id = ?']
      const parameters: Array<string | number> = [sessionId]
      if (filter.agentId !== undefined) {
        clauses.push('m.agent_id = ?')
        parameters.push(filter.agentId)
      }
      if (filter.role !== undefined) {
        clauses.push('m.role = ?')
        parameters.push(filter.role)
      }
      if (filter.query !== undefined) {
        clauses.push('instr(lens_unicode_lower(m.body_text), ?) > 0')
        parameters.push(filter.query.toLowerCase())
      }
      const after = pairCursor(window?.after, 'string', 'string')
      if (after !== null) {
        clauses.push('(m.created_at > ? OR (m.created_at = ? AND m.message_id > ?))')
        parameters.push(after[0], after[0], after[1])
      }
      const rows = this.database.prepare(`
        SELECT m.*, a.name AS agent_name, a.parent_agent_id
        FROM messages AS m JOIN agents AS a ON a.agent_id = m.agent_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY m.created_at, m.message_id LIMIT ?
      `).all(...parameters, sqlPageLimit(window)) as Row[]
      return finishWindowedPage(rows, revision, window, sessionTimelineEntry)
    })
    return transaction()
  }

  contextPage(
    agentId: string,
    direction: 'forward' | 'backward' = 'backward',
    window?: StorePageWindow
  ): StoreWindowedPage<Row> {
    const transaction = this.database.transaction(() => {
      const session = this.#requireSessionByAgent(agentId)
      const order = direction === 'forward' ? 'ASC' : 'DESC'
      const comparator = direction === 'forward' ? '>' : '<'
      const parameters: Array<string | number> = [stringField(session, 'session_id')]
      const after = pairCursor(window?.after, 'number', 'string')
      const keyset = after === null
        ? ''
        : `AND (ordinal ${comparator} ? OR (ordinal = ? AND context_item_id ${comparator} ?))`
      if (after !== null) parameters.push(after[0], after[0], after[1])
      const revision = String(numberField(session, 'context_revision'))
      assertPageRevision(revision, window)
      const rows = this.database.prepare(`
        SELECT * FROM context_items WHERE session_id = ? ${keyset}
        ORDER BY ordinal ${order}, context_item_id ${order} LIMIT ?
      `).all(...parameters, sqlPageLimit(window)) as Row[]
      return finishWindowedPage(rows, revision, window, contextItemSummary)
    })
    return transaction()
  }

  agentCapabilities(
    agentId: string,
    view: 'assigned' | 'loaded' | 'catalog',
    window?: StorePageWindow
  ): StoreWindowedPage<Row> {
    const transaction = this.database.transaction(() => {
      const agent = this.#requireAgent(agentId)
      const after = pairCursor(window?.after, 'string', 'string')
      const keyset = after === null ? '' : 'AND capability_id > ?'
      const parameters: Array<string | number> = after === null ? [agentId] : [agentId, after[0]]
      const table = view === 'loaded' ? 'agent_loaded_capabilities' : 'agent_assigned_capabilities'
      const revision = digestJson({ agent: agentId, revision: numberField(agent, 'revision'), view })
      assertPageRevision(revision, window)
      const rows = this.database.prepare(`
        SELECT * FROM ${table} WHERE agent_id = ? ${keyset} ORDER BY capability_id LIMIT ?
      `).all(...parameters, sqlPageLimit(window)) as Row[]
      const map = view === 'catalog'
        ? (row: Row): Row => JSON.parse(stringField(row, 'catalog_entry_json')) as Row
        : view === 'loaded' ? loadedCapabilitySummary : assignedCapabilitySummary
      return finishWindowedPage(rows, revision, window, map)
    })
    return transaction()
  }

  runsPage(agentId: string, filter: RunPageFilter = {}, window?: StorePageWindow): StoreWindowedPage<Row> {
    const transaction = this.database.transaction(() => {
      const session = this.#requireSessionByAgent(agentId)
      const clauses = ['session_id = ?']
      const parameters: Array<string | number> = [stringField(session, 'session_id')]
      if (filter.state !== undefined) { clauses.push('state = ?'); parameters.push(filter.state) }
      if (filter.outcome !== undefined) { clauses.push('outcome = ?'); parameters.push(filter.outcome) }
      const after = pairCursor(window?.after, 'string', 'string')
      if (after !== null) {
        clauses.push('(created_at > ? OR (created_at = ? AND run_id > ?))')
        parameters.push(after[0], after[0], after[1])
      }
      const revision = this.#collectionRevision(`agent:${agentId}:runs`)
      assertPageRevision(revision, window)
      const rows = this.database.prepare(`
        SELECT * FROM runs WHERE ${clauses.join(' AND ')} ORDER BY created_at, run_id LIMIT ?
      `).all(...parameters, sqlPageLimit(window)) as Row[]
      return finishWindowedPage(rows, revision, window, runSummary)
    })
    return transaction()
  }

  stepsPage(runId: string, window?: StorePageWindow): StoreWindowedPage<Row> {
    const transaction = this.database.transaction(() => {
      this.#requireRun(runId)
      const parameters: Array<string | number> = [runId]
      const after = pairCursor(window?.after, 'number', 'string')
      const keyset = after === null ? '' : 'AND (step_ordinal > ? OR (step_ordinal = ? AND step_id > ?))'
      if (after !== null) parameters.push(after[0], after[0], after[1])
      const revision = this.#collectionRevision(`run:${runId}:steps`)
      assertPageRevision(revision, window)
      const rows = this.database.prepare(`
        SELECT * FROM steps WHERE run_id = ? ${keyset} ORDER BY step_ordinal, step_id LIMIT ?
      `).all(...parameters, sqlPageLimit(window)) as Row[]
      return finishWindowedPage(rows, revision, window, stepHistorySummary)
    })
    return transaction()
  }

  stepAttempts(stepId: string, window?: StorePageWindow): StoreWindowedPage<Row> {
    const transaction = this.database.transaction(() => {
      this.#requireStep(stepId)
      const parameters: Array<string | number> = [stepId]
      const after = pairCursor(window?.after, 'number', 'string')
      const keyset = after === null ? '' : 'AND (attempt_ordinal > ? OR (attempt_ordinal = ? AND attempt_id > ?))'
      if (after !== null) parameters.push(after[0], after[0], after[1])
      const revision = this.#collectionRevision(`step:${stepId}:attempts`)
      assertPageRevision(revision, window)
      const rows = this.database.prepare(`
        SELECT * FROM model_attempts WHERE step_id = ? ${keyset}
        ORDER BY attempt_ordinal, attempt_id LIMIT ?
      `).all(...parameters, sqlPageLimit(window)) as Row[]
      return finishWindowedPage(rows, revision, window, attemptSummary)
    })
    return transaction()
  }

  stepPartitions(stepId: string, window?: StorePageWindow): StoreWindowedPage<Row> {
    const transaction = this.database.transaction(() => {
      this.#requireStep(stepId)
      const parameters: Array<string | number> = [stepId]
      const after = pairCursor(window?.after, 'number', 'string')
      const keyset = after === null ? '' : 'AND (partition_ordinal > ? OR (partition_ordinal = ? AND partition_id > ?))'
      if (after !== null) parameters.push(after[0], after[0], after[1])
      const revision = this.#collectionRevision(`step:${stepId}:partitions`)
      assertPageRevision(revision, window)
      const rows = this.database.prepare(`
        SELECT * FROM call_partitions WHERE step_id = ? ${keyset}
        ORDER BY partition_ordinal, partition_id LIMIT ?
      `).all(...parameters, sqlPageLimit(window)) as Row[]
      return finishWindowedPage(rows, revision, window, partitionSummary)
    })
    return transaction()
  }

  stepCalls(stepId: string, window?: StorePageWindow): StoreWindowedPage<Row> {
    const transaction = this.database.transaction(() => {
      this.#requireStep(stepId)
      const parameters: Array<string | number> = [stepId]
      const after = pairCursor(window?.after, 'number', 'string')
      const keyset = after === null ? '' : 'AND (c.call_ordinal > ? OR (c.call_ordinal = ? AND c.call_id > ?))'
      if (after !== null) parameters.push(after[0], after[0], after[1])
      const revision = this.#collectionRevision(`step:${stepId}:calls`)
      assertPageRevision(revision, window)
      const rows = this.database.prepare(`
        SELECT c.*, p.partition_ordinal, p.kind AS partition_kind FROM calls c
        JOIN call_partitions p ON p.partition_id = c.partition_id
        WHERE c.step_id = ? ${keyset} ORDER BY c.call_ordinal, c.call_id LIMIT ?
      `).all(...parameters, sqlPageLimit(window)) as Row[]
      return finishWindowedPage(rows, revision, window, callSummary)
    })
    return transaction()
  }

  snapshot(maxEntities: number, projectId?: string): Row {
    const transaction = this.database.transaction(() => {
      const projectFilter = projectId === undefined ? '' : ' AND t.project_id = ?'
      const projectParameters = projectId === undefined ? [] : [projectId]
      const tasks = this.database.prepare(`
        SELECT t.* FROM tasks AS t
        WHERE t.archived_at IS NULL${projectId === undefined ? '' : ' AND t.project_id = ?'}
        ORDER BY t.created_at, t.task_id
      `).all(...projectParameters) as Row[]
      const agents = this.database.prepare(`
        SELECT a.* FROM agents a JOIN tasks t ON t.task_id = a.task_id
        WHERE t.archived_at IS NULL${projectFilter} ORDER BY a.task_id, a.created_seq
      `).all(...projectParameters) as Row[]
      const sessions = this.database.prepare(`
        SELECT s.* FROM agent_sessions s JOIN agents a ON a.agent_id = s.agent_id
        JOIN tasks t ON t.task_id = a.task_id WHERE t.archived_at IS NULL${projectFilter}
      `).all(...projectParameters) as Row[]
      const pending = this.database.prepare(`
        SELECT p.* FROM pending_messages p JOIN agent_sessions s ON s.session_id = p.session_id
        JOIN agents a ON a.agent_id = s.agent_id JOIN tasks t ON t.task_id = a.task_id
        WHERE t.archived_at IS NULL${projectFilter} ORDER BY p.session_id, p.pending_seq
      `).all(...projectParameters) as Row[]
      const runs = this.database.prepare(`
        SELECT r.* FROM runs r JOIN agent_sessions s ON s.session_id = r.session_id
        JOIN agents a ON a.agent_id = s.agent_id JOIN tasks t ON t.task_id = a.task_id
        WHERE t.archived_at IS NULL AND r.state IN ('READY','RUNNING','WAITING')${projectFilter}
      `).all(...projectParameters) as Row[]
      const steps = this.database.prepare(`
        SELECT st.* FROM steps st JOIN runs r ON r.run_id = st.run_id
        JOIN agent_sessions AS runtime ON runtime.session_id = r.session_id
        JOIN agents AS a ON a.agent_id = runtime.agent_id
        JOIN tasks AS t ON t.task_id = a.task_id
        WHERE r.state IN ('READY','RUNNING','WAITING') AND t.archived_at IS NULL${projectFilter}
          AND st.state IN ('RUNNING','WAITING')
      `).all(...projectParameters) as Row[]
      const attempts = this.database.prepare(`
        SELECT m.* FROM model_attempts m JOIN agent_sessions s ON s.session_id = m.session_id
        JOIN agents a ON a.agent_id = s.agent_id JOIN tasks t ON t.task_id = a.task_id
        WHERE t.archived_at IS NULL AND m.state IN ('PREPARED','RUNNING')${projectFilter}
      `).all(...projectParameters) as Row[]
      const partitions = this.database.prepare(`
        SELECT p.* FROM call_partitions p JOIN steps st ON st.step_id = p.step_id
        JOIN runs AS r ON r.run_id = st.run_id
        JOIN agent_sessions AS runtime ON runtime.session_id = r.session_id
        JOIN agents AS a ON a.agent_id = runtime.agent_id
        JOIN tasks AS t ON t.task_id = a.task_id
        WHERE st.state IN ('RUNNING','WAITING') AND p.completed_at IS NULL
          AND t.archived_at IS NULL${projectFilter}
      `).all(...projectParameters) as Row[]
      const calls = this.database.prepare(`
        SELECT c.* FROM calls AS c
        LEFT JOIN workspaces AS direct_workspace ON direct_workspace.workspace_id = c.workspace_id
        LEFT JOIN projects AS direct_project ON direct_project.project_id = direct_workspace.project_id
        LEFT JOIN sessions AS direct_session ON direct_session.session_id = c.session_id
        LEFT JOIN steps AS st ON st.step_id = c.step_id
        LEFT JOIN runs AS r ON r.run_id = st.run_id
        LEFT JOIN agent_sessions AS runtime ON runtime.session_id = r.session_id
        LEFT JOIN agents AS a ON a.agent_id = runtime.agent_id
        LEFT JOIN tasks AS t ON t.task_id = a.task_id
        WHERE c.lifecycle_state IN ('WAITING','QUEUED','RUNNING')
          AND (
            c.source = 'user' AND direct_project.archived_at IS NULL
            OR c.source = 'llm' AND t.archived_at IS NULL
          )
          ${projectId === undefined ? '' : 'AND COALESCE(direct_workspace.project_id, direct_session.project_id, t.project_id) = ?'}
      `).all(...(projectId === undefined ? [] : [projectId])) as Row[]
      const assignments = this.database.prepare(`
        SELECT assigned.* FROM agent_assigned_capabilities AS assigned
        JOIN agents AS a ON a.agent_id = assigned.agent_id
        JOIN tasks AS t ON t.task_id = a.task_id
        WHERE t.archived_at IS NULL${projectFilter}
        ORDER BY assigned.agent_id, assigned.capability_id
      `).all(...projectParameters) as Row[]
      const loaded = this.database.prepare(`
        SELECT loaded.* FROM agent_loaded_capabilities AS loaded
        JOIN agents AS a ON a.agent_id = loaded.agent_id
        JOIN tasks AS t ON t.task_id = a.task_id
        WHERE t.archived_at IS NULL${projectFilter}
        ORDER BY loaded.agent_id, loaded.capability_id
      `).all(...projectParameters) as Row[]
      const attention = calls
        .filter((call) => stringField(call, 'lifecycle_state') === 'WAITING'
          && nullableField(call, 'wait_reason') === 'user_input')
        .map((call) => ({ code: 'CALL_WAITING_USER', entity_type: 'call', entity_id: stringField(call, 'call_id') }))
      const counts = {
        task_count: tasks.length,
        agent_count: agents.length,
        agent_session_count: sessions.length,
        pending_message_count: pending.length,
        run_count: runs.length,
        step_count: steps.length,
        model_attempt_count: attempts.length,
        partition_count: partitions.length,
        call_count: calls.length,
        attention_count: attention.length,
        capability_assignment_count: assignments.length,
        loaded_capability_count: loaded.length
      }
      const count = Object.values(counts).reduce((total, value) => total + value, 0)
      if (count > maxEntities) {
        throw lensError('SNAPSHOT_TOO_LARGE', 'The Runtime Snapshot is too large.', 413, {
          details: {
            entity_count: count,
            max_entities: maxEntities,
            ...counts,
            archive_advice: 'Archive inactive Tasks, then request the Runtime Snapshot again.'
          }
        })
      }
      return {
        state_revision: String(this.#stateRevision()),
        tasks: tasks.map(taskSummary),
        agents: agents.map((row) => this.#agentSummary(stringField(row, 'agent_id'))),
        agent_sessions: sessions.map(sessionSummary),
        pending_messages: pending.map(pendingSummary),
        runs: runs.map(runSummary),
        steps: steps.map(stepSummary),
        model_attempts: attempts.map(attemptSummary),
        partitions: partitions.map(partitionSummary),
        calls: calls.map(callSummary),
        attention,
        capability_assignments: assignments.map(assignedCapabilitySummary),
        loaded_capabilities: loaded.map(loadedCapabilitySummary)
      }
    })
    return transaction()
  }

  async recoverRuntime(): Promise<{ readonly interruptedAttempts: number; readonly interruptedCalls: number }> {
    const recovered = await this.#write(() => {
      const timestamp = now()
      const executing = this.database.prepare("SELECT * FROM calls WHERE lifecycle_state = 'RUNNING'").all() as Row[]
      const pendingCalls = this.database.prepare(`
        SELECT * FROM calls WHERE lifecycle_state IN ('WAITING','QUEUED')
          AND step_id IS NOT NULL
      `).all() as Row[]
      const activeSteps = this.database.prepare(`
        SELECT * FROM steps WHERE state IN ('RUNNING','WAITING')
        ORDER BY created_at, step_id
      `).all() as Row[]
      const activeRuns = this.database.prepare(`
        SELECT * FROM runs
        WHERE state IN ('RUNNING','WAITING')
          AND run_id IN (SELECT DISTINCT run_id FROM steps WHERE state IN ('RUNNING','WAITING'))
        ORDER BY created_at, run_id
      `).all() as Row[]
      const attempts = this.database.prepare(`
        SELECT * FROM model_attempts WHERE state IN ('PREPARED','RUNNING')
        ORDER BY created_at, attempt_id
      `).all() as Row[]
      const automaticRunIds = [...new Set(attempts
        .filter((attempt) => stringField(attempt, 'attempt_kind') === 'compaction'
          && nullableField(attempt, 'operation_purpose') === 'automatic')
        .map((attempt) => stringField(attempt, 'operation_run_id')))]
      const automaticRuns = automaticRunIds.map((runId) => this.#requireRun(runId))
      const stepAttempts = this.database.prepare(`
        SELECT DISTINCT attempts.* FROM model_attempts AS attempts
        JOIN steps ON steps.step_id = attempts.step_id
        WHERE attempts.attempt_kind = 'agent'
          AND (
            attempts.state IN ('PREPARED','RUNNING')
            OR EXISTS (
              SELECT 1 FROM calls
              WHERE calls.attempt_id = attempts.attempt_id
                AND calls.lifecycle_state <> 'TERMINAL'
            )
            OR (steps.state IN ('RUNNING','WAITING')
              AND EXISTS (SELECT 1 FROM calls WHERE calls.attempt_id = attempts.attempt_id))
          )
        ORDER BY attempts.created_at, attempts.attempt_id
      `).all() as Row[]
      const partitionsBefore = this.database.prepare(`
        SELECT partitions.* FROM call_partitions AS partitions
        JOIN steps ON steps.step_id = partitions.step_id
        WHERE steps.state IN ('RUNNING','WAITING')
          OR partitions.attempt_id IN (SELECT attempt_id FROM model_attempts WHERE state IN ('PREPARED','RUNNING'))
          OR EXISTS (
            SELECT 1 FROM calls
            WHERE calls.partition_id = partitions.partition_id
              AND calls.lifecycle_state IN ('WAITING','QUEUED','RUNNING')
          )
        ORDER BY partitions.created_at, partitions.partition_id
      `).all() as Row[]
      const partitionIds = partitionsBefore.map((partition) => stringField(partition, 'partition_id'))
      const affectedCalls = [...executing, ...pendingCalls]
      for (const call of executing) {
        this.#completeCancelledCall(call, timestamp, 'interrupted', 'OUTCOME_UNKNOWN', true)
      }
      for (const call of pendingCalls) {
        this.#completeCancelledCall(
          call,
          timestamp,
          'cancelled',
          'RECOVERY_INCOMPLETE',
          false
        )
      }
      this.database.prepare(`
        UPDATE model_attempts SET state = 'TERMINAL', outcome = 'interrupted', ended_at = ?, error_code = 'RECOVERY_INCOMPLETE', revision = revision + 1
        WHERE state IN ('PREPARED','RUNNING')
      `).run(timestamp)
      if (partitionIds.length > 0) {
        this.database.prepare(`
          UPDATE call_partitions SET is_closed = 1, completed_at = coalesce(completed_at, ?)
          WHERE partition_id IN (${partitionIds.map(() => '?').join(', ')})
        `).run(timestamp, ...partitionIds)
      }
      const openGroupSessionIds = this.database.prepare(`
        SELECT DISTINCT session_id FROM context_turn_groups WHERE state = 'OPEN' ORDER BY session_id
      `).pluck().all() as string[]
      const abortedGroups = openGroupSessionIds.flatMap((sessionId) =>
        this.#abortOpenTurnGroups(sessionId, timestamp)
      )
      const partialMessages: Array<PartialAttemptMessageRefs & { readonly sessionId: string }> = []
      const ledgers: Array<AttemptLedgerRefs & { readonly sessionId: string }> = []
      const contextSessionIds = new Set<string>(abortedGroups.map((group) => stringField(group, 'session_id')))
      for (const attempt of stepAttempts) {
        const stepId = nullableField(attempt, 'step_id')
        if (stepId === null) continue
        const step = this.#requireStep(stepId)
        const run = this.#requireRun(stringField(step, 'run_id'))
        const session = this.#requireSession(stringField(run, 'session_id'))
        const sessionId = stringField(session, 'session_id')
        const hasCalls = this.database.prepare(
          'SELECT 1 FROM calls WHERE attempt_id = ? LIMIT 1'
        ).get(stringField(attempt, 'attempt_id')) !== undefined
        const partial = this.#appendCancelledAttemptPartialMessage(
          attempt, step, session, timestamp, !hasCalls
        )
        if (partial !== null) {
          partialMessages.push({ ...partial, sessionId })
          if (partial.contextItemId !== null && partial.created) contextSessionIds.add(sessionId)
        }
        if (hasCalls) {
          const ledger = this.#appendAttemptLedger(
            attempt,
            step,
            session,
            timestamp,
            'interrupted',
            partial?.messageId ?? nullableField(step, 'assistant_message_id')
          )
          if (ledger !== null) {
            ledgers.push({ ...ledger, sessionId })
            if (ledger.created) contextSessionIds.add(sessionId)
          }
        }
      }
      this.database.prepare(`
        UPDATE steps SET state = 'TERMINAL', outcome = 'interrupted', stream_closed = 1,
          stream_closed_at = coalesce(stream_closed_at, ?), ended_at = ?, error_code = 'RECOVERY_INCOMPLETE', revision = revision + 1
        WHERE state IN ('RUNNING','WAITING')
      `).run(timestamp, timestamp)
      this.database.prepare(`
        UPDATE runs SET state = 'TERMINAL', outcome = 'interrupted', ended_at = ?, error_code = 'RECOVERY_INCOMPLETE', revision = revision + 1
        WHERE run_id IN (SELECT DISTINCT run_id FROM steps WHERE outcome = 'interrupted' AND ended_at = ?)
      `).run(timestamp, timestamp)
      const failedAutomaticRuns: Row[] = []
      for (const run of automaticRuns) {
        if (stringField(run, 'state') !== 'READY') continue
        this.database.prepare(`
          UPDATE runs SET state = 'TERMINAL', outcome = 'failed', ended_at = ?, error_code = 'COMPACTION_FAILED',
            revision = revision + 1 WHERE run_id = ?
        `).run(timestamp, stringField(run, 'run_id'))
        failedAutomaticRuns.push(run)
      }
      const readySessions = this.database.prepare(`
        SELECT DISTINCT session_id FROM pending_messages
      `).pluck().all() as string[]
      const pendingRuns: Row[] = []
      for (const sessionId of readySessions) {
        const latest = this.database.prepare(`
          SELECT state, outcome, error_code FROM runs WHERE session_id = ?
          ORDER BY created_at DESC, rowid DESC LIMIT 1
        `).get(sessionId) as Row | undefined
        if (latest !== undefined
          && stringField(latest, 'state') === 'TERMINAL'
          && nullableField(latest, 'outcome') === 'failed'
          && nullableField(latest, 'error_code') === 'COMPACTION_FAILED') continue
        const pendingRun = this.#ensurePendingRun(sessionId, timestamp)
        if (pendingRun !== null) pendingRuns.push(pendingRun)
      }
      const partitionsAfter = partitionIds.length === 0
        ? []
        : this.database.prepare(`
            SELECT * FROM call_partitions
            WHERE partition_id IN (${partitionIds.map(() => '?').join(', ')})
            ORDER BY created_at, partition_id
          `).all(...partitionIds) as Row[]
      const changedPartitions = partitionsAfter.filter((partition) => {
        const before = partitionsBefore.find((candidate) =>
          stringField(candidate, 'partition_id') === stringField(partition, 'partition_id'))
        return before !== undefined
          && (numberField(before, 'is_closed') !== numberField(partition, 'is_closed')
            || nullableField(before, 'completed_at') !== nullableField(partition, 'completed_at'))
      })
      const resultRows = affectedCalls.map((call) => {
        const resultId = this.database.prepare(
          'SELECT result_id FROM results WHERE call_id = ?'
        ).pluck().get(stringField(call, 'call_id')) as string | undefined
        if (resultId === undefined) {
          throw lensError('STORE_CONSTRAINT_FAILED', 'A recovered Call is missing its Result.', 503)
        }
        return { call, resultId }
      })
      const changes: ChangedEntityRef[] = [
        ...attempts.map((attempt) => entity(
          'model_attempt', stringField(attempt, 'attempt_id'),
          nullableField(attempt, 'step_id') ?? nullableField(attempt, 'operation_id'),
          `/api/v1/model-attempts/${stringField(attempt, 'attempt_id')}`,
          numberField(attempt, 'revision') + 1, 'updated'
        )),
        ...affectedCalls.map((call) => entity(
          'call', stringField(call, 'call_id'), nullableField(call, 'step_id'),
          `/api/v1/calls/${stringField(call, 'call_id')}`,
          numberField(call, 'revision') + 1, 'updated'
        )),
        ...resultRows.map(({ call, resultId }) => entity(
          'result', resultId, stringField(call, 'call_id'), `/api/v1/results/${resultId}`, null, 'created'
        )),
        ...changedPartitions.map((partition) => entity(
          'partition', stringField(partition, 'partition_id'), stringField(partition, 'step_id'),
          `/api/v1/steps/${stringField(partition, 'step_id')}/partitions`, null, 'updated'
        )),
        ...partialMessages.filter((partial) => partial.created).flatMap((partial) => [
          entity('message', partial.messageId, this.#agentIdForSession(partial.sessionId),
            `/api/v1/messages/${partial.messageId}`, 0, 'created'),
          ...(partial.contextItemId === null ? [] : [entity(
            'context_item', partial.contextItemId, this.#agentIdForSession(partial.sessionId),
            `/api/v1/agents/${this.#agentIdForSession(partial.sessionId)}/context`, 0, 'created'
          )])
        ]),
        ...ledgers.filter((ledger) => ledger.created).flatMap((ledger) => {
          const agentId = this.#agentIdForSession(ledger.sessionId)
          return [
            entity('message', ledger.messageId, agentId, `/api/v1/messages/${ledger.messageId}`, 0, 'created'),
            entity('turn_group', ledger.turnGroupId, ledger.sessionId,
              `/api/v1/agents/${agentId}/context/turn-groups`, 0, 'created'),
            entity('context_item', ledger.contextItemId, agentId,
              `/api/v1/agents/${agentId}/context`, 0, 'created')
          ]
        }),
        ...abortedGroups.map((group) => {
          const sessionId = stringField(group, 'session_id')
          const agentId = this.#agentIdForSession(sessionId)
          return entity(
            'turn_group', stringField(group, 'turn_group_id'), sessionId,
            `/api/v1/agents/${agentId}/context/turn-groups`, numberField(group, 'revision') + 1, 'updated'
          )
        }),
        ...[...contextSessionIds].map((sessionId) => {
          const agentId = this.#agentIdForSession(sessionId)
          return entity('session', sessionId, agentId, `/api/v1/agents/${agentId}`, null, 'updated')
        }),
        ...activeSteps.map((step) => entity(
          'step', stringField(step, 'step_id'), stringField(step, 'run_id'),
          `/api/v1/runs/${stringField(step, 'run_id')}/steps`,
          numberField(step, 'revision') + 1, 'updated'
        )),
        ...[...activeRuns, ...failedAutomaticRuns].map((run) => {
          const session = this.#requireSession(stringField(run, 'session_id'))
          return entity(
            'run', stringField(run, 'run_id'), stringField(run, 'session_id'),
            `/api/v1/agents/${stringField(session, 'agent_id')}/runs`,
            numberField(run, 'revision') + 1, 'updated'
          )
        }),
        ...pendingRuns.map((run) => {
          const session = this.#requireSession(stringField(run, 'session_id'))
          return entity(
            'run', stringField(run, 'run_id'), stringField(run, 'session_id'),
            `/api/v1/agents/${stringField(session, 'agent_id')}/runs`, 0, 'created'
          )
        })
      ]
      return {
        value: { interruptedAttempts: attempts.length, interruptedCalls: executing.length },
        changes,
        collectionKeys: [
          'calls',
          ...activeSteps.flatMap((step) => [
            `run:${stringField(step, 'run_id')}:steps`,
            `run:${stringField(step, 'run_id')}:calls`,
            `step:${stringField(step, 'step_id')}:partitions`,
            `step:${stringField(step, 'step_id')}:calls`
          ]),
          ...changedPartitions.flatMap((partition) => {
            const step = this.#requireStep(stringField(partition, 'step_id'))
            const runId = stringField(step, 'run_id')
            const stepId = stringField(partition, 'step_id')
            return [
              `run:${runId}:steps`,
              `run:${runId}:calls`,
              `step:${stepId}:partitions`,
              `step:${stepId}:calls`
            ]
          })
        ]
      }
    }, true)
    tryWriteLog(this.#logs, {
      level: recovered.interruptedAttempts > 0 || recovered.interruptedCalls > 0 ? 'warn' : 'info',
      class: 'operation',
      event: 'runtime.recovery.completed',
      component: 'store',
      stateRevision: this.stateRevision,
      changeCount: recovered.interruptedAttempts + recovered.interruptedCalls
    })
    return recovered
  }

  async finalizeShutdown(input: {
    readonly unconfirmedAttemptIds?: readonly string[]
    readonly unconfirmedCallIds?: readonly string[]
  }): Promise<{
    readonly cancelledAttempts: number
    readonly cancelledCalls: number
    readonly cancelledSteps: number
    readonly cancelledRuns: number
    readonly failedCompactionRuns: number
    readonly preservedAttempts: number
    readonly preservedCalls: number
    readonly preservedSteps: number
    readonly preservedRuns: number
  }> {
    return this.#write(() => {
      const timestamp = now()
      const unconfirmedAttemptIds = new Set(input.unconfirmedAttemptIds ?? [])
      const unconfirmedCallIds = new Set(input.unconfirmedCallIds ?? [])
      const activeAttempts = this.database.prepare(`
        SELECT * FROM model_attempts WHERE state IN ('PREPARED','RUNNING')
        ORDER BY created_at, attempt_id
      `).all() as Row[]
      const activeCalls = this.database.prepare(`
        SELECT * FROM calls WHERE lifecycle_state IN ('WAITING','QUEUED','RUNNING')
        ORDER BY call_ordinal, call_id
      `).all() as Row[]
      const activeSteps = this.database.prepare(`
        SELECT * FROM steps WHERE state IN ('RUNNING','WAITING')
        ORDER BY step_ordinal, step_id
      `).all() as Row[]
      const activeRuns = this.database.prepare(`
        SELECT * FROM runs WHERE state IN ('READY','RUNNING','WAITING')
        ORDER BY created_at, run_id
      `).all() as Row[]
      const stepAttempts = this.database.prepare(`
        SELECT DISTINCT attempts.* FROM model_attempts AS attempts
        JOIN steps ON steps.step_id = attempts.step_id
        WHERE attempts.attempt_kind = 'agent'
          AND (
            attempts.state IN ('PREPARED','RUNNING')
            OR EXISTS (
              SELECT 1 FROM calls
              WHERE calls.attempt_id = attempts.attempt_id
                AND calls.lifecycle_state <> 'TERMINAL'
            )
            OR (steps.state IN ('RUNNING','WAITING')
              AND EXISTS (SELECT 1 FROM calls WHERE calls.attempt_id = attempts.attempt_id))
          )
        ORDER BY attempts.created_at, attempts.attempt_id
      `).all() as Row[]
      const partitionsBefore = this.database.prepare(`
        SELECT partitions.* FROM call_partitions AS partitions
        JOIN steps ON steps.step_id = partitions.step_id
        WHERE steps.state IN ('RUNNING','WAITING')
          OR partitions.attempt_id IN (SELECT attempt_id FROM model_attempts WHERE state IN ('PREPARED','RUNNING'))
          OR EXISTS (
            SELECT 1 FROM calls
            WHERE calls.partition_id = partitions.partition_id
              AND calls.lifecycle_state IN ('WAITING','QUEUED','RUNNING')
          )
        ORDER BY partitions.created_at, partitions.partition_id
      `).all() as Row[]
      const partitionIds = partitionsBefore.map((partition) => stringField(partition, 'partition_id'))

      const cancelledAttempts: Row[] = []
      const preservedAttempts: Row[] = []
      const automaticCompactionRuns = new Map<string, Row>()
      for (const attempt of activeAttempts) {
        const attemptId = stringField(attempt, 'attempt_id')
        if (stringField(attempt, 'state') === 'RUNNING' && unconfirmedAttemptIds.has(attemptId)) {
          preservedAttempts.push(attempt)
          continue
        }
        cancelledAttempts.push(attempt)
        this.database.prepare(`
          UPDATE model_attempts SET state = 'TERMINAL', outcome = 'cancelled', ended_at = ?, error_code = 'SHUTDOWN_CANCELLED',
            revision = revision + 1 WHERE attempt_id = ?
        `).run(timestamp, attemptId)
        if (stringField(attempt, 'attempt_kind') === 'compaction'
          && nullableField(attempt, 'operation_purpose') === 'automatic') {
          const runId = nullableField(attempt, 'operation_run_id')
          if (runId !== null) automaticCompactionRuns.set(runId, attempt)
        }
      }
      const cancelledCalls: Row[] = []
      const preservedCalls: Row[] = []
      for (const call of activeCalls) {
        const callId = stringField(call, 'call_id')
        const state = stringField(call, 'lifecycle_state')
        if (state === 'RUNNING' && unconfirmedCallIds.has(callId)) {
          preservedCalls.push(call)
          continue
        }
        cancelledCalls.push(call)
        const executing = state === 'RUNNING'
        this.#completeCancelledCall(
          call,
          timestamp,
          'cancelled',
          executing ? 'OUTCOME_UNKNOWN' : 'SHUTDOWN_CANCELLED',
          executing
        )
      }

      const stepCallsByStep = new Map<string, Row[]>()
      const stepAttemptsByStep = new Map<string, Row[]>()
      for (const step of activeSteps) {
        const stepId = stringField(step, 'step_id')
        stepCallsByStep.set(stepId, [])
        stepAttemptsByStep.set(stepId, [])
      }
      for (const call of activeCalls) {
        const stepId = nullableField(call, 'step_id')
        if (stepId !== null) stepCallsByStep.get(stepId)?.push(call)
      }
      for (const attempt of stepAttempts) {
        const stepId = nullableField(attempt, 'step_id')
        if (stepId !== null) stepAttemptsByStep.get(stepId)?.push(attempt)
      }
      const cancelledSteps: Row[] = []
      const preservedSteps: Row[] = []
      const cancelledRunIds = new Set<string>()
      const preservedCallIdSet = new Set(preservedCalls.map((call) => stringField(call, 'call_id')))
      const preservedAttemptIdSet = new Set(preservedAttempts.map((attempt) => stringField(attempt, 'attempt_id')))
      const abortedGroups: Row[] = []
      const abortedSessionIds = new Set<string>()
      const partialMessages: Array<PartialAttemptMessageRefs & { readonly sessionId: string }> = []
      const ledgers: Array<AttemptLedgerRefs & { readonly sessionId: string }> = []
      const contextSessionIds = new Set<string>()
      for (const step of activeSteps) {
        const stepId = stringField(step, 'step_id')
        const stepCalls = stepCallsByStep.get(stepId) ?? []
        const stepAttempts = stepAttemptsByStep.get(stepId) ?? []
        const blocked = stepAttempts.some((attempt) =>
          preservedAttemptIdSet.has(stringField(attempt, 'attempt_id'))
        ) || stepCalls.some((call) => preservedCallIdSet.has(stringField(call, 'call_id')))
        if (blocked) {
          preservedSteps.push(step)
          continue
        }
        cancelledSteps.push(step)
        this.database.prepare(`
          UPDATE call_partitions SET is_closed = 1, completed_at = coalesce(completed_at, ?)
          WHERE step_id = ?
        `).run(timestamp, stepId)
        const session = this.#requireSession(stringField(this.#requireRun(stringField(step, 'run_id')), 'session_id'))
        const sessionId = stringField(session, 'session_id')
        if (!abortedSessionIds.has(sessionId)) {
          abortedSessionIds.add(sessionId)
          const groups = this.#abortOpenTurnGroups(sessionId, timestamp)
          abortedGroups.push(...groups)
          if (groups.length > 0) contextSessionIds.add(sessionId)
        }
        this.database.prepare(`
          UPDATE steps SET state = 'TERMINAL', outcome = 'cancelled', stream_closed = 1,
            stream_closed_at = coalesce(stream_closed_at, ?), ended_at = ?,
          error_code = 'SHUTDOWN_CANCELLED', revision = revision + 1 WHERE step_id = ?
        `).run(timestamp, timestamp, stepId)
        cancelledRunIds.add(stringField(step, 'run_id'))
      }
      const cancelledStepIdSet = new Set(cancelledSteps.map((step) => stringField(step, 'step_id')))
      const cancelledAttemptIdSet = new Set(cancelledAttempts.map((attempt) => stringField(attempt, 'attempt_id')))
      const cancelledCallPartitionIdSet = new Set(
        cancelledCalls
          .map((call) => nullableField(call, 'partition_id'))
          .filter((partitionId): partitionId is string => partitionId !== null)
      )
      const preservedPartitionIdSet = new Set(
        preservedCalls
          .map((call) => nullableField(call, 'partition_id'))
          .filter((partitionId): partitionId is string => partitionId !== null)
      )
      const cancelledPartitionIds = partitionIds.filter((partitionId) => {
        if (preservedPartitionIdSet.has(partitionId)) return false
        const partition = partitionsBefore.find((candidate) =>
          stringField(candidate, 'partition_id') === partitionId)
        if (partition === undefined) return false
        return cancelledStepIdSet.has(stringField(partition, 'step_id'))
          || cancelledAttemptIdSet.has(stringField(partition, 'attempt_id'))
          || cancelledCallPartitionIdSet.has(partitionId)
      })
      if (cancelledPartitionIds.length > 0) {
        this.database.prepare(`
          UPDATE call_partitions SET is_closed = 1, completed_at = coalesce(completed_at, ?)
          WHERE partition_id IN (${cancelledPartitionIds.map(() => '?').join(', ')})
        `).run(timestamp, ...cancelledPartitionIds)
      }
      const preservedStepIdSet = new Set(preservedSteps.map((step) => stringField(step, 'step_id')))
      for (const attempt of stepAttempts) {
        const stepId = nullableField(attempt, 'step_id')
        if (stepId === null
          || preservedStepIdSet.has(stepId)
          || preservedAttemptIdSet.has(stringField(attempt, 'attempt_id'))) continue
        const step = this.#requireStep(stepId)
        const run = this.#requireRun(stringField(step, 'run_id'))
        const session = this.#requireSession(stringField(run, 'session_id'))
        const hasCalls = this.database.prepare(
          'SELECT 1 FROM calls WHERE attempt_id = ? LIMIT 1'
        ).get(stringField(attempt, 'attempt_id')) !== undefined
        const partial = this.#appendCancelledAttemptPartialMessage(
          attempt, step, session, timestamp, !hasCalls
        )
        const sessionId = stringField(session, 'session_id')
        if (partial !== null) {
          partialMessages.push({ ...partial, sessionId })
          if (partial.contextItemId !== null && partial.created) contextSessionIds.add(sessionId)
        }
        if (!hasCalls) continue
        const ledger = this.#appendAttemptLedger(
          attempt,
          step,
          session,
          timestamp,
          'cancelled',
          partial?.messageId ?? nullableField(step, 'assistant_message_id')
        )
        if (ledger !== null) {
          ledgers.push({ ...ledger, sessionId })
          if (ledger.created) contextSessionIds.add(sessionId)
        }
      }
      const cancelledRuns: Row[] = []
      const preservedRuns: Row[] = []
      const pendingRuns: Row[] = []
      const failedCompactionRuns: Row[] = []
      for (const run of activeRuns) {
        const currentRunId = stringField(run, 'run_id')
        if (automaticCompactionRuns.has(currentRunId)) {
          if (['READY', 'RUNNING', 'WAITING'].includes(stringField(run, 'state'))) {
            failedCompactionRuns.push(run)
            this.database.prepare(`
              UPDATE runs SET state = 'TERMINAL', outcome = 'failed', ended_at = ?, error_code = 'COMPACTION_FAILED',
                revision = revision + 1 WHERE run_id = ?
            `).run(timestamp, currentRunId)
          }
          continue
        }
        if (!cancelledRunIds.has(stringField(run, 'run_id'))) {
          preservedRuns.push(run)
          continue
        }
        cancelledRuns.push(run)
        const session = this.#requireSession(stringField(run, 'session_id'))
        this.database.prepare(`
          UPDATE runs SET state = 'TERMINAL', outcome = 'cancelled', ended_at = ?, error_code = 'SHUTDOWN_CANCELLED',
            revision = revision + 1 WHERE run_id = ?
        `).run(timestamp, stringField(run, 'run_id'))
        const pendingRun = this.#ensurePendingRun(stringField(session, 'session_id'), timestamp)
        if (pendingRun !== null) pendingRuns.push(pendingRun)
      }
      const partitionsAfter = partitionIds.length === 0
        ? []
        : this.database.prepare(`
            SELECT * FROM call_partitions
            WHERE partition_id IN (${partitionIds.map(() => '?').join(', ')})
            ORDER BY created_at, partition_id
          `).all(...partitionIds) as Row[]
      const changedPartitions = partitionsAfter.filter((partition) => {
        const before = partitionsBefore.find((candidate) =>
          stringField(candidate, 'partition_id') === stringField(partition, 'partition_id'))
        return before !== undefined
          && (numberField(before, 'is_closed') !== numberField(partition, 'is_closed')
            || nullableField(before, 'completed_at') !== nullableField(partition, 'completed_at'))
      })
      const resultRows = cancelledCalls.map((call) => {
        const resultId = this.database.prepare(
          'SELECT result_id FROM results WHERE call_id = ?'
        ).pluck().get(stringField(call, 'call_id')) as string | undefined
        if (resultId === undefined) {
          throw lensError('STORE_CONSTRAINT_FAILED', 'A shutdown-cancelled Call is missing its Result.', 503)
        }
        return { call, resultId }
      })
      const changes: ChangedEntityRef[] = [
        ...cancelledAttempts.map((attempt) => entity(
          'model_attempt', stringField(attempt, 'attempt_id'),
          nullableField(attempt, 'step_id') ?? nullableField(attempt, 'operation_id'),
          `/api/v1/model-attempts/${stringField(attempt, 'attempt_id')}`,
          numberField(attempt, 'revision') + 1, 'updated'
        )),
        ...changedPartitions.map((partition) => entity(
          'partition', stringField(partition, 'partition_id'), stringField(partition, 'step_id'),
          `/api/v1/steps/${stringField(partition, 'step_id')}/partitions`, null, 'updated'
        )),
        ...cancelledCalls.map((call) => entity(
          'call', stringField(call, 'call_id'), nullableField(call, 'step_id'),
          `/api/v1/calls/${stringField(call, 'call_id')}`,
          numberField(call, 'revision') + 1, 'updated'
        )),
        ...resultRows.map(({ call, resultId }) => entity(
          'result', resultId, stringField(call, 'call_id'), `/api/v1/results/${resultId}`, null, 'created'
        )),
        ...partialMessages.filter((partial) => partial.created).flatMap((partial) => {
          const agentId = this.#agentIdForSession(partial.sessionId)
          return [
            entity('message', partial.messageId, agentId, `/api/v1/messages/${partial.messageId}`, 0, 'created'),
            ...(partial.contextItemId === null ? [] : [entity(
              'context_item', partial.contextItemId, agentId,
              `/api/v1/agents/${agentId}/context`, 0, 'created'
            )])
          ]
        }),
        ...ledgers.filter((ledger) => ledger.created).flatMap((ledger) => {
          const agentId = this.#agentIdForSession(ledger.sessionId)
          return [
            entity('message', ledger.messageId, agentId, `/api/v1/messages/${ledger.messageId}`, 0, 'created'),
            entity('turn_group', ledger.turnGroupId, ledger.sessionId,
              `/api/v1/agents/${agentId}/context/turn-groups`, 0, 'created'),
            entity('context_item', ledger.contextItemId, agentId,
              `/api/v1/agents/${agentId}/context`, 0, 'created')
          ]
        }),
        ...abortedGroups.map((group) => {
          const sessionId = stringField(group, 'session_id')
          const agentId = this.#agentIdForSession(sessionId)
          return entity(
            'turn_group', stringField(group, 'turn_group_id'), sessionId,
            `/api/v1/agents/${agentId}/context/turn-groups`, numberField(group, 'revision') + 1, 'updated'
          )
        }),
        ...[...contextSessionIds].map((sessionId) => {
          const agentId = this.#agentIdForSession(sessionId)
          return entity('session', sessionId, agentId, `/api/v1/agents/${agentId}`, null, 'updated')
        }),
        ...cancelledSteps.map((step) => entity(
          'step', stringField(step, 'step_id'), stringField(step, 'run_id'),
          `/api/v1/runs/${stringField(step, 'run_id')}/steps`,
          numberField(step, 'revision') + 1, 'updated'
        )),
        ...[...cancelledRuns, ...failedCompactionRuns].map((run) => {
          const session = this.#requireSession(stringField(run, 'session_id'))
          return entity(
            'run', stringField(run, 'run_id'), stringField(run, 'session_id'),
            `/api/v1/agents/${stringField(session, 'agent_id')}/runs`,
            numberField(run, 'revision') + 1, 'updated'
          )
        }),
        ...pendingRuns.map((run) => {
          const session = this.#requireSession(stringField(run, 'session_id'))
          return entity(
            'run', stringField(run, 'run_id'), stringField(run, 'session_id'),
            `/api/v1/agents/${stringField(session, 'agent_id')}/runs`, 0, 'created'
          )
        })
      ]
      return {
        value: {
          cancelledAttempts: cancelledAttempts.length,
          cancelledCalls: cancelledCalls.length,
          cancelledSteps: cancelledSteps.length,
          cancelledRuns: cancelledRuns.length,
          failedCompactionRuns: failedCompactionRuns.length,
          preservedAttempts: preservedAttempts.length,
          preservedCalls: preservedCalls.length,
          preservedSteps: preservedSteps.length,
          preservedRuns: preservedRuns.length
        },
        changes,
        collectionKeys: [
          'calls',
          ...cancelledSteps.flatMap((step) => [
            `run:${stringField(step, 'run_id')}:steps`,
            `run:${stringField(step, 'run_id')}:calls`,
            `step:${stringField(step, 'step_id')}:partitions`,
            `step:${stringField(step, 'step_id')}:calls`
          ]),
          ...changedPartitions.flatMap((partition) => {
            const step = this.#requireStep(stringField(partition, 'step_id'))
            const runId = stringField(step, 'run_id')
            const stepId = stringField(partition, 'step_id')
            return [
              `run:${runId}:steps`,
              `run:${runId}:calls`,
              `step:${stepId}:partitions`,
              `step:${stepId}:calls`
            ]
          })
        ]
      }
    }, true)
  }

  async persistPartialModelOutput(attemptId: string, text: string, thinking: string): Promise<void> {
    if (text.length === 0 && thinking.length === 0) return
    await this.#write(() => {
      const attempt = this.database.prepare(
        'SELECT * FROM model_attempts WHERE attempt_id = ?'
      ).get(attemptId) as Row | undefined
      if (attempt === undefined || attempt.output_json !== null) {
        return { value: undefined, changes: [] }
      }
      this.#ensureRuntimeSessionActive(stringField(attempt, 'session_id'))
      const revision = numberField(attempt, 'revision') + 1
      this.database.prepare(`
        UPDATE model_attempts SET output_json = ?, revision = revision + 1 WHERE attempt_id = ?
      `).run(canonicalJson({ text, thinking, incomplete: true }), attemptId)
      return {
        value: undefined,
        changes: [entity(
          'model_attempt',
          attemptId,
          nullableField(attempt, 'step_id'),
          `/api/v1/model-attempts/${attemptId}`,
          revision,
          'updated'
        )]
      }
    })
  }

  #insertDerivedAgent(input: {
    readonly taskId: string
    readonly parentAgentId: string | null
    readonly sourceAgentId: string
    readonly name: string
    readonly model: string
    readonly modelReasoningEffort: string
    readonly policyPreset: string
    readonly copyCapabilityIds?: readonly string[]
    readonly timestamp: string
  }): { readonly agentId: string; readonly sessionId: string } {
    if (!isModelReference(input.model)) {
      throw lensError('CONFIG_INVALID', 'The Agent model reference is invalid.', 422)
    }
    const agentId = createId('agent')
    const sessionId = createId('session')
    const source = this.#requireAgent(input.sourceAgentId)
    const workspaceId = this.#workspaceIdForAgent(source, stringField(this.#requireTask(input.taskId), 'project_id'))
    const aggregateSessionId = input.parentAgentId === null
      ? createId('session')
      : nullableField(source, 'session_id')
    if (aggregateSessionId === null) {
      throw lensError('STORE_CONSTRAINT_FAILED', 'The source Agent has no aggregate Session.', 503)
    }
    this.database.prepare(`
      UPDATE tasks SET agent_seq_high_water = agent_seq_high_water + 1,
        updated_at = ?, revision = revision + 1 WHERE task_id = ?
    `).run(input.timestamp, input.taskId)
    const createdSeq = this.database.prepare(
      'SELECT agent_seq_high_water FROM tasks WHERE task_id = ?'
    ).pluck().get(input.taskId) as number
    if (input.parentAgentId === null) {
      const task = this.#requireTask(input.taskId)
      this.database.prepare(`
        INSERT INTO sessions(
          session_id, project_id, task_id, root_agent_id, title, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        aggregateSessionId,
        stringField(task, 'project_id'),
        input.taskId,
        agentId,
        input.name,
        input.timestamp,
        input.timestamp
      )
    }
    this.database.prepare(`
      INSERT INTO agents(
        agent_id, task_id, session_id, parent_agent_id, workspace_id, name, model, model_reasoning_effort,
        policy_preset, created_seq, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      agentId,
      input.taskId,
      aggregateSessionId,
      input.parentAgentId,
      workspaceId,
      input.name,
      input.model,
      input.modelReasoningEffort,
      input.policyPreset,
      createdSeq,
      input.timestamp,
      input.timestamp
    )
    this.database.prepare(`
      INSERT INTO agent_sessions(session_id, agent_id, created_at, updated_at)
      VALUES (?, ?, ?, ?)
    `).run(sessionId, agentId, input.timestamp, input.timestamp)
    const assignmentCopy = this.database.prepare(`
      INSERT INTO agent_assigned_capabilities(
        agent_id, capability_id, definition_version, definition_json, definition_digest,
        catalog_entry_json, load_mode, assigned_by, assigned_at
      )
      SELECT ?, capability_id, definition_version, definition_json, definition_digest,
        catalog_entry_json, load_mode, 'parent_copy', ?
      FROM agent_assigned_capabilities WHERE agent_id = ?
        AND (? IS NULL OR capability_id = ?)
    `)
    const loadedCopy = this.database.prepare(`
      INSERT INTO agent_loaded_capabilities(
        agent_id, capability_id, definition_digest, loaded_by, loaded_at
      )
      SELECT ?, capability_id, definition_digest, 'parent_copy', ?
      FROM agent_loaded_capabilities WHERE agent_id = ?
        AND (? IS NULL OR capability_id = ?)
    `)
    const capabilityIds = input.copyCapabilityIds ?? [null]
    for (const capabilityId of capabilityIds) {
      assignmentCopy.run(agentId, input.timestamp, input.sourceAgentId, capabilityId, capabilityId)
      loadedCopy.run(agentId, input.timestamp, input.sourceAgentId, capabilityId, capabilityId)
    }
    return { agentId, sessionId }
  }

  #copyContextRange(
    sourceAgentId: string,
    sourceSessionId: string,
    targetAgentId: string,
    targetSessionId: string,
    throughTurnGroupId: string,
    timestamp: string,
    fromTurnGroupId?: string
  ): void {
    const throughOrdinal = this.database.prepare(`
      SELECT max(ordinal) FROM context_items WHERE session_id = ? AND turn_group_id = ?
    `).pluck().get(sourceSessionId, throughTurnGroupId) as number | null
    if (throughOrdinal === null) throw lensError('CONTEXT_GROUP_INVALID', 'The fork boundary has no Context Items.', 422)
    const boundary = this.#compactionBoundary(sourceSessionId)
    if (throughOrdinal < boundary) throw lensError('CONTEXT_LOCKED', 'The fork boundary is before the latest Compaction.', 409)
    const fromOrdinal = fromTurnGroupId === undefined
      ? boundary === 0 ? 1 : boundary
      : this.database.prepare(`
          SELECT min(ordinal) FROM context_items WHERE session_id = ? AND turn_group_id = ?
        `).pluck().get(sourceSessionId, fromTurnGroupId) as number | null
    if (fromOrdinal === null || fromOrdinal < (boundary === 0 ? 1 : boundary) || fromOrdinal > throughOrdinal) {
      throw lensError('CONTEXT_GROUP_INVALID', 'The fork start boundary is invalid.', 422)
    }
    const sourceItems = this.database.prepare(`
      SELECT * FROM context_items
      WHERE session_id = ? AND ordinal >= ? AND ordinal <= ? AND visible = 1
      ORDER BY ordinal, context_item_id
    `).all(sourceSessionId, fromOrdinal, throughOrdinal) as Row[]
    const groupIds = [...new Set(sourceItems.map((item) => stringField(item, 'turn_group_id')))]
    for (const groupId of groupIds) this.#requireCompleteGroup(groupId, sourceSessionId)
    const groupMap = new Map<string, string>()
    const itemMap = new Map<string, string>()
    const messageMap = new Map<string, string>()
    const initialTargetSession = this.#requireSession(targetSessionId)
    let ordinal = numberField(initialTargetSession, 'context_ordinal_high_water')
    for (const sourceItem of sourceItems) {
      const sourceGroupId = stringField(sourceItem, 'turn_group_id')
      let targetGroupId = groupMap.get(sourceGroupId)
      if (targetGroupId === undefined) {
        const sourceGroup = this.#requireCompleteGroup(sourceGroupId, sourceSessionId)
        targetGroupId = createId('turn')
        groupMap.set(sourceGroupId, targetGroupId)
        this.database.prepare(`
          INSERT INTO context_turn_groups(
            turn_group_id, session_id, kind, state, created_at, completed_at
          ) VALUES (?, ?, ?, 'COMPLETE', ?, ?)
        `).run(targetGroupId, targetSessionId, stringField(sourceGroup, 'kind'), timestamp, timestamp)
      }
      const sourceMessageId = nullableField(sourceItem, 'message_id')
      let targetMessageId: string | null = null
      if (sourceMessageId !== null) {
        targetMessageId = messageMap.get(sourceMessageId) ?? null
        if (targetMessageId === null) {
          const message = this.database.prepare('SELECT * FROM messages WHERE message_id = ?').get(sourceMessageId) as Row
          targetMessageId = createId('message')
          messageMap.set(sourceMessageId, targetMessageId)
          this.database.prepare(`
            INSERT INTO messages(
              message_id, agent_id, role, origin, origin_agent_id, body_text,
              structured_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            targetMessageId,
            targetAgentId,
            stringField(message, 'role'),
            stringField(message, 'origin'),
            nullableField(message, 'origin_agent_id'),
            stringField(message, 'body_text'),
            nullableField(message, 'structured_json'),
            timestamp,
            timestamp
          )
        }
      }
      ordinal += 1
      const targetItemId = createId('context')
      itemMap.set(stringField(sourceItem, 'context_item_id'), targetItemId)
      this.database.prepare(`
        INSERT INTO context_items(
          context_item_id, session_id, turn_group_id, turn_group_ordinal, ordinal,
          kind, message_id, result_id, artifact_id, visible, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
      `).run(
        targetItemId,
        targetSessionId,
        targetGroupId,
        numberField(sourceItem, 'turn_group_ordinal'),
        ordinal,
        stringField(sourceItem, 'kind'),
        targetMessageId,
        nullableField(sourceItem, 'result_id'),
        nullableField(sourceItem, 'artifact_id'),
        timestamp
      )
    }
    if (ordinal > 0) {
      this.database.prepare(`
        UPDATE agent_sessions SET context_ordinal_high_water = ?, context_revision = context_revision + 1,
          updated_at = ? WHERE session_id = ?
      `).run(ordinal, timestamp, targetSessionId)
    }
    const targetSession = this.#requireSession(targetSessionId)
    for (const sourceGroupId of groupIds) {
      const targetGroupId = groupMap.get(sourceGroupId)
      if (targetGroupId === undefined) continue
      const overrides = this.database.prepare(`
        SELECT * FROM context_overrides WHERE turn_group_id = ? ORDER BY created_at, context_override_id
      `).all(sourceGroupId) as Row[]
      for (const override of overrides) {
        const targetKind = stringField(override, 'target_kind') as 'turn_group' | 'context_item' | 'message_part' | 'call'
        const sourceKey = stringField(override, 'target_key')
        const targetKey = targetKind === 'turn_group'
          ? targetGroupId
          : targetKind === 'context_item'
            ? itemMap.get(sourceKey)
            : sourceKey
        if (targetKey === undefined) continue
        const target = this.#buildOverrideTargets(targetAgentId, targetSession, targetGroupId)
          .find((candidate) => candidate.document.target_kind === targetKind
            && candidate.document.target_key === targetKey)
        if (target === undefined) continue
        this.database.prepare(`
          INSERT INTO context_overrides(
            context_override_id, turn_group_id, target_kind, target_key, mode,
            body_text, source_digest, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          createId('override'),
          targetGroupId,
          targetKind,
          targetKey,
          stringField(override, 'mode'),
          stringField(override, 'body_text'),
          stringField(target.document, 'source_digest'),
          timestamp,
          timestamp
        )
      }
    }
    void sourceAgentId
  }

  #enqueueAgentMessage(sourceAgentId: string, targetAgentId: string, bodyText: string, timestamp: string): Row {
    const targetSession = this.#requireSessionByAgent(targetAgentId)
    const sessionId = stringField(targetSession, 'session_id')
    const messageId = createId('message')
    const pendingMessageId = createId('pending')
    this.database.prepare(`
      INSERT INTO messages(
        message_id, agent_id, role, origin, origin_agent_id, body_text, created_at, updated_at
      ) VALUES (?, ?, 'user', 'agent', ?, ?, ?, ?)
    `).run(messageId, targetAgentId, sourceAgentId, bodyText, timestamp, timestamp)
    this.database.prepare(`
      UPDATE agent_sessions SET pending_seq_high_water = pending_seq_high_water + 1,
        pending_revision = pending_revision + 1, updated_at = ? WHERE session_id = ?
    `).run(timestamp, sessionId)
    const pendingSeq = this.database.prepare(`
      SELECT pending_seq_high_water FROM agent_sessions WHERE session_id = ?
    `).pluck().get(sessionId) as number
    this.database.prepare(`
      INSERT INTO pending_messages(pending_message_id, session_id, message_id, pending_seq, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(pendingMessageId, sessionId, messageId, pendingSeq, timestamp)
    let run = this.#liveRun(sessionId)
    if (run === undefined) {
      const runId = createId('run')
      this.database.prepare(`
        INSERT INTO runs(run_id, session_id, status, state, created_at) VALUES (?, ?, 'READY', 'READY', ?)
      `).run(runId, sessionId, timestamp)
      run = this.#requireRun(runId)
    }
    return {
      agent_id: targetAgentId,
      session_id: sessionId,
      message_id: messageId,
      pending_message_id: pendingMessageId,
      pending_seq: pendingSeq,
      run_id: stringField(run, 'run_id')
    }
  }

  #appendMessageContext(input: {
    readonly agentId: string
    readonly sessionId: string
    readonly role: 'system' | 'user' | 'assistant' | 'tool'
    readonly origin: 'system' | 'user' | 'llm' | 'agent'
    readonly bodyText: string
    readonly timestamp: string
  }): string {
    const messageId = createId('message')
    this.database.prepare(`
      INSERT INTO messages(message_id, agent_id, role, origin, body_text, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(messageId, input.agentId, input.role, input.origin, input.bodyText, input.timestamp, input.timestamp)
    this.#appendExistingMessageContext(input.sessionId, messageId, input.timestamp)
    return messageId
  }

  #appendExistingMessageContext(sessionId: string, messageId: string, timestamp: string): void {
    const groupId = createId('turn')
    const itemId = createId('context')
    this.database.prepare(`
      UPDATE agent_sessions SET context_ordinal_high_water = context_ordinal_high_water + 1,
        context_revision = context_revision + 1, updated_at = ? WHERE session_id = ?
    `).run(timestamp, sessionId)
    const ordinal = this.database.prepare(
      'SELECT context_ordinal_high_water FROM agent_sessions WHERE session_id = ?'
    ).pluck().get(sessionId) as number
    this.database.prepare(`
      INSERT INTO context_turn_groups(turn_group_id, session_id, kind, state, created_at, completed_at)
      VALUES (?, ?, 'singleton', 'COMPLETE', ?, ?)
    `).run(groupId, sessionId, timestamp, timestamp)
    this.database.prepare(`
      INSERT INTO context_items(
        context_item_id, session_id, turn_group_id, turn_group_ordinal, ordinal,
        kind, message_id, created_at
      ) VALUES (?, ?, ?, 1, ?, 'message', ?, ?)
    `).run(itemId, sessionId, groupId, ordinal, messageId, timestamp)
  }

  #contextItemFact(item: Row): {
    readonly role: string
    readonly text: string
    readonly sourceRef: Row
    readonly structured: unknown
  } {
    const kind = stringField(item, 'kind')
    if (kind === 'message' || kind === 'compaction') {
      const messageId = stringField(item, 'message_id')
      const message = this.database.prepare('SELECT * FROM messages WHERE message_id = ?').get(messageId) as Row
      const structured = message.structured_json === null
        ? null
        : JSON.parse(stringField(message, 'structured_json')) as unknown
      const fact = {
        message_id: messageId,
        role: stringField(message, 'role'),
        origin: stringField(message, 'origin'),
        origin_agent_id: nullableField(message, 'origin_agent_id'),
        body_text: stringField(message, 'body_text'),
        structured,
        revision: numberField(message, 'revision')
      }
      return {
        role: stringField(message, 'role'),
        text: stringField(message, 'body_text'),
        structured,
        sourceRef: {
          source_kind: 'message', source_id: messageId, part_id: null,
          read_route: `/api/v1/messages/${messageId}`, revision: numberField(message, 'revision'),
          fact_digest: digestJson(fact)
        }
      }
    }
    if (kind === 'result') {
      const resultId = stringField(item, 'result_id')
      const result = this.resultDocument(resultId)
      return {
        role: 'tool',
        text: nullableField(result, 'text') ?? '',
        structured: result,
        sourceRef: {
          source_kind: 'result', source_id: resultId, part_id: null,
          read_route: `/api/v1/results/${resultId}`, revision: null,
          fact_digest: digestJson(result)
        }
      }
    }
    const artifactId = stringField(item, 'artifact_id')
    const artifact = this.#requireArtifact(artifactId)
    const fact = artifactDocument(artifact)
    return {
      role: 'tool',
      text: `[Artifact ${artifactId} ${stringField(artifact, 'media_type')} ${numberField(artifact, 'byte_length')} bytes]`,
      structured: fact,
      sourceRef: {
        source_kind: 'artifact', source_id: artifactId, part_id: null,
        read_route: `/api/v1/artifacts/${artifactId}`, revision: null,
        fact_digest: digestJson(fact)
      }
    }
  }

  #buildOverrideTargets(
    agentId: string,
    session: Row,
    turnGroupId: string,
    excludingOverrideId?: string
  ): readonly { readonly document: Row; readonly members: ReadonlySet<string> }[] {
    const sessionId = stringField(session, 'session_id')
    const items = this.database.prepare(`
      SELECT * FROM context_items WHERE turn_group_id = ? ORDER BY turn_group_ordinal, context_item_id
    `).all(turnGroupId) as Row[]
    const itemFacts = items.map((item) => ({ item, fact: this.#contextItemFact(item) }))
    const rawTargets: Array<{
      target_kind: 'turn_group' | 'context_item' | 'message_part' | 'call'
      target_key: string
      source_refs: readonly Row[]
      facts: unknown
      members: Set<string>
    }> = []
    const groupMembers = new Set<string>([`turn_group:${turnGroupId}`])
    for (const { item } of itemFacts) groupMembers.add(`context_item:${stringField(item, 'context_item_id')}`)
    rawTargets.push({
      target_kind: 'turn_group', target_key: turnGroupId,
      source_refs: itemFacts.map(({ fact }) => fact.sourceRef),
      facts: itemFacts.map(({ item, fact }) => ({ context_item_id: stringField(item, 'context_item_id'), fact })),
      members: groupMembers
    })
    for (const { item, fact } of itemFacts) {
      const itemId = stringField(item, 'context_item_id')
      const members = new Set<string>([`context_item:${itemId}`])
      rawTargets.push({
        target_kind: 'context_item', target_key: itemId, source_refs: [fact.sourceRef], facts: fact, members
      })
      if (typeof fact.structured === 'object' && fact.structured !== null && !Array.isArray(fact.structured)) {
        const parts = (fact.structured as Readonly<Record<string, unknown>>).parts
        if (Array.isArray(parts)) {
          for (const value of parts) {
            if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
            const part = value as Readonly<Record<string, unknown>>
            if (typeof part.part_id === 'string') {
              const key = `message_part:${part.part_id}`
              members.add(key)
              groupMembers.add(key)
              rawTargets.push({
                target_kind: 'message_part', target_key: part.part_id,
                source_refs: [{ ...fact.sourceRef, source_kind: 'message_part', part_id: part.part_id }],
                facts: part,
                members: new Set([key])
              })
            }
            if (typeof part.call_id === 'string') {
              const call = this.#requireCall(part.call_id)
              const key = `call:${part.call_id}`
              members.add(key)
              groupMembers.add(key)
              rawTargets.push({
                target_kind: 'call', target_key: part.call_id,
                source_refs: [{
                  source_kind: 'call', source_id: part.call_id, part_id: null,
                  read_route: `/api/v1/calls/${part.call_id}`, revision: numberField(call, 'revision'),
                  fact_digest: digestJson(callSummary(call))
                }],
                facts: this.callDetail(part.call_id),
                members: new Set([key])
              })
            }
          }
        }
      }
      if (stringField(item, 'kind') === 'result') {
        const resultId = stringField(item, 'result_id')
        const callId = this.database.prepare('SELECT call_id FROM results WHERE result_id = ?').pluck().get(resultId) as string
        const key = `call:${callId}`
        members.add(key)
        groupMembers.add(key)
        if (!rawTargets.some((target) => target.target_kind === 'call' && target.target_key === callId)) {
          const call = this.#requireCall(callId)
          rawTargets.push({
            target_kind: 'call', target_key: callId,
            source_refs: [{
              source_kind: 'call', source_id: callId, part_id: null,
              read_route: `/api/v1/calls/${callId}`, revision: numberField(call, 'revision'),
              fact_digest: digestJson(callSummary(call))
            }],
            facts: this.callDetail(callId),
            members: new Set([key])
          })
        }
      }
    }
    const existing = this.database.prepare(`
      SELECT * FROM context_overrides WHERE turn_group_id = ? ORDER BY context_override_id
    `).all(turnGroupId) as Row[]
    return rawTargets
      .filter((target, index, all) => all.findIndex((candidate) =>
        candidate.target_kind === target.target_kind && candidate.target_key === target.target_key) === index)
      .sort((left, right) => compareCodePoint(
        `${left.target_kind}\u0000${left.target_key}`,
        `${right.target_kind}\u0000${right.target_key}`
      ))
      .map((target) => {
        const overlapping = existing.filter((override) => {
          if (excludingOverrideId !== undefined && stringField(override, 'context_override_id') === excludingOverrideId) return false
          if (stringField(override, 'target_kind') === 'turn_group' || target.target_kind === 'turn_group') return true
          return target.members.has(`${stringField(override, 'target_kind')}:${stringField(override, 'target_key')}`)
        }).map((override) => stringField(override, 'context_override_id'))
        const sourceDigest = digestJson({
          version: 'context-override-source-v1',
          target_kind: target.target_kind,
          target_key: target.target_key,
          facts: target.facts
        })
        return {
          members: target.members,
          document: {
            agent_id: agentId,
            session_id: sessionId,
            context_revision: numberField(session, 'context_revision'),
            turn_group_id: turnGroupId,
            target_kind: target.target_kind,
            target_key: target.target_key,
            source_digest: sourceDigest,
            source_refs: target.source_refs,
            overlapping_override_ids: overlapping,
            can_create: overlapping.length === 0
          }
        }
      })
  }

  #replaceAssignments(
    agentId: string,
    definitions: readonly DefinitionSnapshot[],
    timestamp: string,
    assignedBy: string
  ): void {
    for (const item of definitions) {
      this.database.prepare(`
        INSERT INTO agent_assigned_capabilities(
          agent_id, capability_id, definition_version, definition_json, definition_digest,
          catalog_entry_json, load_mode, assigned_by, assigned_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        agentId, item.definition.id, item.definition.version, item.definitionJson,
        item.definitionDigest, canonicalJson(item.catalogEntry), item.definition.loadMode,
        assignedBy, timestamp
      )
      if (item.definition.loadMode === 'eager') {
        this.database.prepare(`
          INSERT INTO agent_loaded_capabilities(
            agent_id, capability_id, definition_digest, loaded_by, loaded_at
          ) VALUES (?, ?, ?, 'eager', ?)
        `).run(agentId, item.definition.id, item.definitionDigest, timestamp)
      }
    }
  }

  #appendAttemptLedger(
    attempt: Row,
    step: Row,
    session: Row,
    timestamp: string,
    terminationKind: 'failed' | 'cancelled' | 'interrupted',
    partialMessageId: string | null
  ): AttemptLedgerRefs | null {
    const attemptId = stringField(attempt, 'attempt_id')
    const existing = this.database.prepare(`
      SELECT message_id, turn_group_id, context_item_id
      FROM attempt_side_effect_ledgers WHERE attempt_id = ?
    `).get(attemptId) as Row | undefined
    if (existing !== undefined) {
      return {
        messageId: stringField(existing, 'message_id'),
        turnGroupId: stringField(existing, 'turn_group_id'),
        contextItemId: stringField(existing, 'context_item_id'),
        created: false
      }
    }
    const calls = this.database.prepare(`
      SELECT * FROM calls WHERE attempt_id = ? ORDER BY call_ordinal, call_id
    `).all(attemptId) as Row[]
    if (calls.length === 0) return null
    const entries = calls.map((call) => {
      const callId = stringField(call, 'call_id')
      const resultId = this.database.prepare(
        'SELECT result_id FROM results WHERE call_id = ?'
      ).pluck().get(callId) as string | undefined
      if (resultId === undefined) {
        throw lensError('STORE_CONSTRAINT_FAILED', 'A terminal Call is missing its Result.', 503)
      }
      const artifactIds = this.database.prepare(`
        SELECT artifact_id FROM result_artifacts WHERE result_id = ? ORDER BY ordinal
      `).pluck().all(resultId) as string[]
      return {
        call_id: callId,
        call_ordinal: nullableNumber(call, 'call_ordinal'),
        requested_capability: stringField(call, 'requested_capability'),
        capability_id: nullableField(call, 'capability_id'),
        outcome: nullableField(call, 'outcome'),
        outcome_unknown: numberField(call, 'outcome_unknown') === 1,
        error_code: nullableField(call, 'error_code'),
        result_id: resultId,
        artifact_ids: artifactIds
      }
    })
    const agentId = stringField(session, 'agent_id')
    const sessionId = stringField(session, 'session_id')
    const messageId = createId('message')
    const groupId = createId('turn')
    const contextItemId = createId('context')
    this.database.prepare(`
      INSERT INTO messages(
        message_id, agent_id, role, origin, body_text, structured_json, created_at, updated_at
      ) VALUES (?, ?, 'tool', 'system', ?, ?, ?, ?)
    `).run(
      messageId,
      agentId,
      'A model attempt ended after creating capability calls.',
      canonicalJson({
        type: 'side_effect_ledger',
        attempt_id: attemptId,
        termination_kind: terminationKind,
        partial_assistant_message_id: partialMessageId,
        calls: entries
      }),
      timestamp,
      timestamp
    )
    this.database.prepare(`
      INSERT INTO context_turn_groups(
        turn_group_id, session_id, kind, state, created_at, completed_at
      ) VALUES (?, ?, 'side_effect_ledger', 'COMPLETE', ?, ?)
    `).run(groupId, sessionId, timestamp, timestamp)
    this.database.prepare(`
      UPDATE agent_sessions SET context_ordinal_high_water = context_ordinal_high_water + 1,
        context_revision = context_revision + 1, updated_at = ? WHERE session_id = ?
    `).run(timestamp, sessionId)
    const ordinal = this.database.prepare(`
      SELECT context_ordinal_high_water FROM agent_sessions WHERE session_id = ?
    `).pluck().get(sessionId) as number
    this.database.prepare(`
      INSERT INTO context_items(
        context_item_id, session_id, turn_group_id, turn_group_ordinal, ordinal,
        kind, message_id, visible, created_at
      ) VALUES (?, ?, ?, 1, ?, 'message', ?, 1, ?)
    `).run(contextItemId, sessionId, groupId, ordinal, messageId, timestamp)
    this.database.prepare(`
      INSERT INTO attempt_side_effect_ledgers(
        attempt_id, step_id, message_id, turn_group_id, context_item_id, termination_kind, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(attemptId, stringField(step, 'step_id'), messageId, groupId, contextItemId, terminationKind, timestamp)
    return { messageId, turnGroupId: groupId, contextItemId, created: true }
  }

  #appendCancelledAttemptPartialMessage(
    attempt: Row,
    step: Row,
    session: Row,
    timestamp: string,
    includeContext: boolean
  ): PartialAttemptMessageRefs | null {
    if (stringField(attempt, 'attempt_kind') !== 'agent') return null
    if (nullableField(step, 'assistant_message_id') !== null) {
      return {
        messageId: nullableField(step, 'assistant_message_id') as string,
        contextItemId: null,
        created: false
      }
    }
    const output = parseOptionalJsonRecord(nullableField(attempt, 'output_json'))
    const text = typeof output?.text === 'string' ? output.text : ''
    const thinking = typeof output?.thinking === 'string' ? output.thinking : ''
    if (text.length === 0 && thinking.length === 0) return null
    const messageId = createId('message')
    const agentId = stringField(session, 'agent_id')
    this.database.prepare(`
      INSERT INTO messages(
        message_id, agent_id, role, origin, body_text, structured_json, created_at, updated_at
      ) VALUES (?, ?, 'assistant', 'llm', ?, ?, ?, ?)
    `).run(
      messageId,
      agentId,
      text,
      canonicalJson({ attempt_id: stringField(attempt, 'attempt_id'), incomplete: true }),
      timestamp,
      timestamp
    )
    let contextItemId: string | null = null
    if (includeContext) {
      this.#appendExistingMessageContext(stringField(session, 'session_id'), messageId, timestamp)
      contextItemId = this.database.prepare(`
        SELECT context_item_id FROM context_items WHERE message_id = ?
      `).pluck().get(messageId) as string
    }
    return { messageId, contextItemId, created: true }
  }

  #abortOpenTurnGroups(sessionId: string, timestamp: string): readonly Row[] {
    const groups = this.database.prepare(`
      SELECT * FROM context_turn_groups
      WHERE session_id = ? AND state = 'OPEN'
      ORDER BY created_at, turn_group_id
    `).all(sessionId) as Row[]
    if (groups.length === 0) return groups
    this.database.prepare(`
      UPDATE context_turn_groups SET state = 'ABORTED', completed_at = ?, revision = revision + 1
      WHERE session_id = ? AND state = 'OPEN'
    `).run(timestamp, sessionId)
    this.database.prepare(`
      UPDATE agent_sessions SET context_revision = context_revision + 1, updated_at = ?
      WHERE session_id = ?
    `).run(timestamp, sessionId)
    return groups
  }

  #completeCancelledCall(
    call: Row,
    timestamp: string,
    outcome: 'cancelled' | 'interrupted',
    errorCode: string,
    unknown: boolean
  ): void {
    const callId = stringField(call, 'call_id')
    this.database.prepare(`
      UPDATE calls SET lifecycle_state = 'TERMINAL', wait_reason = NULL, state = 'COMPLETED',
        auto_review_passed = CASE WHEN wait_reason = 'policy_review' THEN 0 ELSE auto_review_passed END,
        outcome = ?, outcome_unknown = ?, error_code = ?, user_prompt_json = NULL,
        adapter_state_json = NULL, completed_at = ?, revision = revision + 1
      WHERE call_id = ?
    `).run(outcome, unknown ? 1 : 0, errorCode, timestamp, callId)
    this.#insertResult(call, timestamp, null, null, false)
  }

  #insertResult(call: Row, timestamp: string, text: string | null, structured: unknown, truncated: boolean): string {
    const resultId = createId('result')
    this.database.prepare(`
      INSERT INTO results(result_id, call_id, normalized_text, structured_json, truncated, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      resultId, stringField(call, 'call_id'), text,
      structured === null ? null : canonicalJson(structured), truncated ? 1 : 0, timestamp
    )
    return resultId
  }

  #ensurePendingRun(sessionId: string, timestamp: string): Row | null {
    if (this.#liveRun(sessionId) !== undefined) return null
    const pending = this.database.prepare('SELECT 1 FROM pending_messages WHERE session_id = ? LIMIT 1').get(sessionId)
    if (pending === undefined) return null
    const runId = createId('run')
    this.database.prepare(`
      INSERT INTO runs(run_id, session_id, status, state, created_at) VALUES (?, ?, 'READY', 'READY', ?)
    `).run(runId, sessionId, timestamp)
    return this.#requireRun(runId)
  }

  #capabilityState(agentId: string): Row {
    const agent = this.#requireAgent(agentId)
    const assigned = this.database.prepare(`
      SELECT capability_id, definition_digest FROM agent_assigned_capabilities
      WHERE agent_id = ? ORDER BY capability_id
    `).all(agentId) as Row[]
    const loaded = this.database.prepare(`
      SELECT capability_id, definition_digest FROM agent_loaded_capabilities
      WHERE agent_id = ? ORDER BY capability_id
    `).all(agentId) as Row[]
    return {
      agent_id: agentId,
      agent_revision: numberField(agent, 'revision'),
      assignment_digest: digestJson(assigned),
      catalog_digest: digestJson(assigned.map((row) => stringField(row, 'capability_id'))),
      assigned_count: assigned.length,
      loaded_count: loaded.length
    }
  }

  #requireWorkspace(workspaceId: string): Row {
    const row = this.database.prepare('SELECT * FROM workspaces WHERE workspace_id = ?').get(workspaceId) as Row | undefined
    if (row === undefined) throw lensError('WORKSPACE_NOT_FOUND', 'Workspace not found.', 404)
    return row
  }

  #requireWorkspaceInProject(projectId: string, workspaceId: string): Row {
    const workspace = this.#requireWorkspace(workspaceId)
    if (stringField(workspace, 'project_id') !== projectId) {
      throw lensError('WORKSPACE_NOT_FOUND', 'Workspace not found in the Project.', 404)
    }
    return workspace
  }

  #defaultWorkspace(projectId: string): Row {
    const row = this.database.prepare(`
      SELECT * FROM workspaces WHERE project_id = ? AND is_default = 1
    `).get(projectId) as Row | undefined
    if (row === undefined) throw lensError('WORKSPACE_NOT_FOUND', 'The Project has no default Workspace.', 503)
    return row
  }

  #workspacePaths(workspaceId: string): readonly string[] {
    this.#requireWorkspace(workspaceId)
    return this.database.prepare(`
      SELECT path FROM workspace_paths WHERE workspace_id = ? ORDER BY path_ordinal, workspace_path_id
    `).pluck().all(workspaceId) as string[]
  }

  #workspaceIdForAgent(agent: Row, projectId: string): string {
    const workspaceId = nullableField(agent, 'workspace_id')
    if (workspaceId !== null) {
      return stringField(this.#requireWorkspaceInProject(projectId, workspaceId), 'workspace_id')
    }
    return stringField(this.#defaultWorkspace(projectId), 'workspace_id')
  }

  #workspaceDocument(row: Row): Row {
    return workspaceSummary(row, this.#workspacePaths(stringField(row, 'workspace_id')))
  }

  #replaceWorkspacePaths(workspaceId: string, paths: readonly string[], timestamp: string): void {
    this.database.prepare('DELETE FROM workspace_paths WHERE workspace_id = ?').run(workspaceId)
    const insert = this.database.prepare(`
      INSERT INTO workspace_paths(workspace_path_id, workspace_id, path, path_ordinal, created_at)
      VALUES (?, ?, ?, ?, ?)
    `)
    paths.forEach((path, ordinal) => insert.run(createId('workspace-path'), workspaceId, path, ordinal, timestamp))
  }

  #ensureWorkspaceIdle(workspaceId: string): void {
    const isDefault = this.database.prepare(`
      SELECT 1 FROM workspaces WHERE workspace_id = ? AND is_default = 1
    `).get(workspaceId) !== undefined
    const activeAgent = this.database.prepare(`
      SELECT 1 FROM agents AS a
      WHERE (a.workspace_id = ? OR (a.workspace_id IS NULL AND ? = 1)) AND (
        EXISTS (
          SELECT 1 FROM agent_sessions AS runtime
          JOIN runs AS r ON r.session_id = runtime.session_id
          WHERE runtime.agent_id = a.agent_id AND r.state IN ('READY','RUNNING','WAITING')
        )
        OR EXISTS (
          SELECT 1 FROM agent_sessions AS runtime
          JOIN model_attempts AS attempt ON attempt.session_id = runtime.session_id
          WHERE runtime.agent_id = a.agent_id AND attempt.state IN ('PREPARED','RUNNING')
        )
        OR EXISTS (
          SELECT 1 FROM agent_sessions AS runtime
          JOIN pending_messages AS pending ON pending.session_id = runtime.session_id
          WHERE runtime.agent_id = a.agent_id
        )
      ) LIMIT 1
    `).get(workspaceId, isDefault ? 1 : 0)
    if (activeAgent !== undefined) throw lensError('WORKSPACE_BUSY', 'The Workspace is used by an active Agent or Direct Call.', 409)
    const activeDirectCall = this.database.prepare(`
      SELECT 1 FROM calls
      WHERE source = 'user' AND workspace_id = ?
        AND lifecycle_state IN ('WAITING', 'QUEUED', 'RUNNING')
      LIMIT 1
    `).get(workspaceId)
    if (activeDirectCall !== undefined) {
      throw lensError('WORKSPACE_BUSY', 'The Workspace is used by an active Agent or Direct Call.', 409)
    }
  }

  #requireTask(taskId: string): Row {
    const row = this.database.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId) as Row | undefined
    if (row === undefined) throw lensError('TASK_NOT_FOUND', 'Task not found.', 404)
    return row
  }

  #requireProject(projectId: string): Row {
    const row = this.database.prepare('SELECT * FROM projects WHERE project_id = ?').get(projectId) as Row | undefined
    if (row === undefined) throw lensError('PROJECT_NOT_FOUND', 'Project not found.', 404)
    return row
  }

  #requireAggregateSession(sessionId: string): Row {
    const row = this.database.prepare(`
      SELECT * FROM sessions WHERE session_id = ?
    `).get(sessionId) as Row | undefined
    if (row === undefined) throw lensError('SESSION_NOT_FOUND', 'Session not found.', 404)
    return row
  }

  #aggregateSessionSummary(sessionId: string): Row {
    const row = this.database.prepare(`
      SELECT s.*,
        CASE
          WHEN s.archived_at IS NOT NULL THEN 'archived'
          WHEN EXISTS (
            SELECT 1 FROM runs AS r
            JOIN agent_sessions AS runtime ON runtime.session_id = r.session_id
            JOIN agents AS a ON a.agent_id = runtime.agent_id
            WHERE a.session_id = s.session_id AND r.state = 'WAITING'
          ) THEN 'waiting'
          WHEN EXISTS (
            SELECT 1 FROM runs AS r
            JOIN agent_sessions AS runtime ON runtime.session_id = r.session_id
            JOIN agents AS a ON a.agent_id = runtime.agent_id
            WHERE a.session_id = s.session_id AND r.state = 'RUNNING'
          ) THEN 'running'
          WHEN EXISTS (
            SELECT 1 FROM runs AS r
            JOIN agent_sessions AS runtime ON runtime.session_id = r.session_id
            JOIN agents AS a ON a.agent_id = runtime.agent_id
            WHERE a.session_id = s.session_id AND r.state = 'READY'
          ) THEN 'ready'
          ELSE COALESCE((
            SELECT CASE r.outcome
              WHEN 'failed' THEN 'failed'
              WHEN 'cancelled' THEN 'failed'
              WHEN 'interrupted' THEN 'failed'
              WHEN 'success' THEN 'completed'
              ELSE 'ready'
            END
            FROM runs AS r
            JOIN agent_sessions AS runtime ON runtime.session_id = r.session_id
            JOIN agents AS a ON a.agent_id = runtime.agent_id
            WHERE a.session_id = s.session_id
            ORDER BY r.created_at DESC, r.run_id DESC LIMIT 1
          ), 'ready')
        END AS status,
        (
          SELECT count(*) FROM runs AS r
          JOIN agent_sessions AS runtime ON runtime.session_id = r.session_id
          JOIN agents AS a ON a.agent_id = runtime.agent_id
          WHERE a.session_id = s.session_id
            AND r.state IN ('READY','RUNNING','WAITING')
        ) AS active_run_count,
        max(
          s.updated_at,
          coalesce((
            SELECT max(runtime.updated_at)
            FROM agent_sessions AS runtime
            JOIN agents AS a ON a.agent_id = runtime.agent_id
            WHERE a.session_id = s.session_id
          ), s.updated_at)
        ) AS effective_updated_at
      FROM sessions AS s
      WHERE s.session_id = ?
    `).get(sessionId) as Row | undefined
    if (row === undefined) throw lensError('SESSION_NOT_FOUND', 'Session not found.', 404)
    return aggregateSessionSummary(row)
  }

  #requireAgent(agentId: string): Row {
    const row = this.database.prepare('SELECT * FROM agents WHERE agent_id = ?').get(agentId) as Row | undefined
    if (row === undefined) throw lensError('AGENT_NOT_FOUND', 'Agent not found.', 404)
    return row
  }

  #requireSession(sessionId: string): Row {
    const row = this.database.prepare('SELECT * FROM agent_sessions WHERE session_id = ?').get(sessionId) as Row | undefined
    if (row === undefined) throw lensError('AGENT_NOT_FOUND', 'Agent Session not found.', 404)
    return row
  }

  #requireSessionByAgent(agentId: string): Row {
    const row = this.database.prepare('SELECT * FROM agent_sessions WHERE agent_id = ?').get(agentId) as Row | undefined
    if (row === undefined) throw lensError('AGENT_NOT_FOUND', 'Agent not found.', 404)
    return row
  }

  #requireRun(runId: string): Row {
    const row = this.database.prepare('SELECT * FROM runs WHERE run_id = ?').get(runId) as Row | undefined
    if (row === undefined) throw lensError('RUN_NOT_FOUND', 'Run not found.', 404)
    return row
  }

  #requireStep(stepId: string): Row {
    const row = this.database.prepare('SELECT * FROM steps WHERE step_id = ?').get(stepId) as Row | undefined
    if (row === undefined) throw lensError('STEP_NOT_FOUND', 'Step not found.', 404)
    return row
  }

  #requireAttempt(attemptId: string): Row {
    const row = this.database.prepare('SELECT * FROM model_attempts WHERE attempt_id = ?').get(attemptId) as Row | undefined
    if (row === undefined) throw lensError('MODEL_ATTEMPT_NOT_FOUND', 'ModelAttempt not found.', 404)
    return row
  }

  #requireCall(callId: string): Row {
    const row = this.database.prepare('SELECT * FROM calls WHERE call_id = ?').get(callId) as Row | undefined
    if (row === undefined) throw lensError('CALL_NOT_FOUND', 'Call not found.', 404)
    return row
  }

  #requireArtifact(artifactId: string): Row {
    const row = this.database.prepare('SELECT * FROM artifacts WHERE artifact_id = ?').get(artifactId) as Row | undefined
    if (row === undefined) throw lensError('ARTIFACT_NOT_FOUND', 'Artifact not found.', 404)
    return row
  }

  #artifactMetadataRow(artifactId: string): Row {
    const row = this.database.prepare(`
      SELECT artifact.*,
        COALESCE(direct_workspace.project_id, direct_session.project_id, t.project_id) AS project_id,
        COALESCE(direct_session.task_id, a.task_id) AS task_id,
        COALESCE(direct_session.session_id, a.session_id) AS session_id,
        a.agent_id
      FROM artifacts AS artifact
      LEFT JOIN calls AS c ON c.call_id = artifact.producer_call_id
      LEFT JOIN workspaces AS direct_workspace ON direct_workspace.workspace_id = c.workspace_id
      LEFT JOIN sessions AS direct_session ON direct_session.session_id = c.session_id
      LEFT JOIN steps AS st ON st.step_id = c.step_id
      LEFT JOIN runs AS r ON r.run_id = st.run_id
      LEFT JOIN agent_sessions AS runtime ON runtime.session_id = r.session_id
      LEFT JOIN agents AS a ON a.agent_id = runtime.agent_id
      LEFT JOIN tasks AS t ON t.task_id = a.task_id
      WHERE artifact.artifact_id = ?
    `).get(artifactId) as Row | undefined
    if (row === undefined) throw lensError('ARTIFACT_NOT_FOUND', 'Artifact not found.', 404)
    return row
  }

  #requireMessage(messageId: string): Row {
    const row = this.database.prepare('SELECT * FROM messages WHERE message_id = ?').get(messageId) as Row | undefined
    if (row === undefined) throw lensError('MESSAGE_NOT_FOUND', 'Message not found.', 404)
    return row
  }

  #requirePendingMessage(pendingMessageId: string): Row {
    const row = this.database.prepare(`
      SELECT * FROM pending_messages WHERE pending_message_id = ?
    `).get(pendingMessageId) as Row | undefined
    if (row === undefined) throw lensError('PENDING_MESSAGE_NOT_FOUND', 'Pending Message not found.', 404)
    return row
  }

  #contextItemDetail(row: Row): Row {
    const messageId = nullableField(row, 'message_id')
    const message = messageId === null
      ? undefined
      : this.database.prepare(
          'SELECT role, structured_json FROM messages WHERE message_id = ?'
        ).get(messageId) as Row | undefined
    return contextItemDetail(
      row,
      this.#compactionBoundary(stringField(row, 'session_id')),
      message
    )
  }

  #requireCompleteGroup(groupId: string, sessionId: string): Row {
    const row = this.database.prepare(`
      SELECT * FROM context_turn_groups WHERE turn_group_id = ? AND session_id = ?
    `).get(groupId, sessionId) as Row | undefined
    if (row === undefined || stringField(row, 'state') !== 'COMPLETE') {
      throw lensError('CONTEXT_GROUP_INVALID', 'A complete TurnGroup is required.', 422)
    }
    return row
  }

  #ensureUnlocked(item: Row): void {
    const boundary = this.#compactionBoundary(stringField(item, 'session_id'))
    if (numberField(item, 'ordinal') < boundary) {
      throw lensError('CONTEXT_LOCKED', 'The Context Item is before the latest Compaction.', 409)
    }
    this.#requireCompleteGroup(stringField(item, 'turn_group_id'), stringField(item, 'session_id'))
  }

  #ensureGroupUnlocked(group: Row): void {
    const first = this.database.prepare(`
      SELECT * FROM context_items WHERE turn_group_id = ? ORDER BY ordinal LIMIT 1
    `).get(stringField(group, 'turn_group_id')) as Row | undefined
    if (first === undefined) throw lensError('CONTEXT_GROUP_INVALID', 'The TurnGroup has no Context Items.', 422)
    this.#ensureUnlocked(first)
  }

  #compactionBoundary(sessionId: string): number {
    return (this.database.prepare(`
      SELECT coalesce(max(ordinal), 0) FROM context_items WHERE session_id = ? AND kind = 'compaction'
    `).pluck().get(sessionId) as number)
  }

  #incrementContextRevision(sessionId: string, timestamp: string): void {
    this.database.prepare(`
      UPDATE agent_sessions SET context_revision = context_revision + 1, updated_at = ? WHERE session_id = ?
    `).run(timestamp, sessionId)
  }

  #agentIdForSession(sessionId: string): string {
    return stringField(this.#requireSession(sessionId), 'agent_id')
  }

  #contextRevisionResponse(sessionId: string): Row {
    const session = this.#requireSession(sessionId)
    return {
      session_id: sessionId,
      context_revision: numberField(session, 'context_revision'),
      context_high_water: numberField(session, 'context_ordinal_high_water'),
      work_context_revision: null,
      work_context_digest: null,
      request_context_frame_digest: null
    }
  }

  #appendMessageToGroup(sessionId: string, groupId: string, messageId: string, timestamp: string): void {
    this.database.prepare(`
      UPDATE agent_sessions SET context_ordinal_high_water = context_ordinal_high_water + 1,
        context_revision = context_revision + 1, updated_at = ? WHERE session_id = ?
    `).run(timestamp, sessionId)
    const ordinal = this.database.prepare(`
      SELECT context_ordinal_high_water FROM agent_sessions WHERE session_id = ?
    `).pluck().get(sessionId) as number
    this.database.prepare(`
      INSERT INTO context_items(
        context_item_id, session_id, turn_group_id, turn_group_ordinal, ordinal,
        kind, message_id, created_at
      ) VALUES (?, ?, ?, 1, ?, 'message', ?, ?)
    `).run(createId('context'), sessionId, groupId, ordinal, messageId, timestamp)
  }

  #appendResultToGroup(
    sessionId: string,
    groupId: string,
    resultId: string,
    groupOrdinal: number,
    timestamp: string
  ): void {
    this.database.prepare(`
      UPDATE agent_sessions SET context_ordinal_high_water = context_ordinal_high_water + 1,
        context_revision = context_revision + 1, updated_at = ? WHERE session_id = ?
    `).run(timestamp, sessionId)
    const ordinal = this.database.prepare(`
      SELECT context_ordinal_high_water FROM agent_sessions WHERE session_id = ?
    `).pluck().get(sessionId) as number
    this.database.prepare(`
      INSERT INTO context_items(
        context_item_id, session_id, turn_group_id, turn_group_ordinal, ordinal,
        kind, result_id, created_at
      ) VALUES (?, ?, ?, ?, ?, 'result', ?, ?)
    `).run(createId('context'), sessionId, groupId, groupOrdinal, ordinal, resultId, timestamp)
  }

  #liveRun(sessionId: string): Row | undefined {
    return this.database.prepare(`
      SELECT * FROM runs WHERE session_id = ? AND state IN ('READY','RUNNING','WAITING')
    `).get(sessionId) as Row | undefined
  }

  #ensureTaskActive(task: Row): void {
    if (task.archived_at !== null) throw lensError('TASK_ARCHIVED', 'The Task is archived.', 409)
  }

  #ensureProjectActive(project: Row): void {
    if (project.archived_at !== null) {
      throw lensError('PROJECT_ARCHIVED', 'The Project is archived.', 409)
    }
  }

  #ensureAggregateSessionActive(session: Row): void {
    if (session.archived_at !== null) {
      throw lensError('SESSION_ARCHIVED', 'The Session is archived.', 409)
    }
  }

  #ensureAgentAggregateSessionActive(agent: Row): void {
    const aggregateSessionId = nullableField(agent, 'session_id')
    if (aggregateSessionId === null) {
      throw lensError('STORE_CONSTRAINT_FAILED', 'The Agent has no aggregate Session.', 503)
    }
    this.#ensureAggregateSessionActive(this.#requireAggregateSession(aggregateSessionId))
  }

  #ensureRuntimeSessionActive(runtimeSessionId: string): void {
    const runtime = this.#requireSession(runtimeSessionId)
    const agent = this.#requireAgent(stringField(runtime, 'agent_id'))
    this.#ensureAgentAggregateSessionActive(agent)
  }

  #ensureCallAggregateSessionActive(call: Row): void {
    const stepId = nullableField(call, 'step_id')
    if (stepId === null) return
    const row = this.database.prepare(`
      SELECT r.session_id
      FROM steps AS step JOIN runs AS r ON r.run_id = step.run_id
      WHERE step.step_id = ?
    `).get(stepId) as Row | undefined
    if (row === undefined) {
      throw lensError('STORE_CONSTRAINT_FAILED', 'The Call has no runtime Session.', 503)
    }
    this.#ensureRuntimeSessionActive(stringField(row, 'session_id'))
  }

  #expectRevision(row: Row, expected: number): void {
    if (numberField(row, 'revision') !== expected) {
      throw lensError('REVISION_CONFLICT', 'The object revision changed.', 409)
    }
  }

  #taskSummary(taskId: string): Row {
    return taskSummary(this.#requireTask(taskId))
  }

  #agentSummary(agentId: string): Row {
    const row = this.database.prepare(`
      SELECT a.*, t.project_id
      FROM agents AS a
      JOIN tasks AS t ON t.task_id = a.task_id
      WHERE a.agent_id = ?
    `).get(agentId) as Row | undefined
    if (row === undefined) throw lensError('AGENT_NOT_FOUND', 'Agent not found.', 404)
    const children = this.database.prepare(`
      SELECT agent_id FROM agents WHERE task_id = ? AND parent_agent_id = ? ORDER BY created_seq
    `).pluck().all(stringField(row, 'task_id'), agentId) as string[]
    return agentSummary(row, children)
  }

  #runSummary(runId: string): Row {
    return runSummary(this.#requireRun(runId))
  }

  #stepSummary(stepId: string): Row {
    const row = this.database.prepare('SELECT * FROM steps WHERE step_id = ?').get(stepId) as Row | undefined
    if (row === undefined) throw lensError('STEP_NOT_FOUND', 'Step not found.', 404)
    return stepSummary(row)
  }

  #stateRevision(): number {
    return this.database.prepare('SELECT state_revision FROM instance_state WHERE singleton_id = 1').pluck().get() as number
  }

  #collectionRevision(key: string): string {
    const revision = this.database.prepare(
      'SELECT revision FROM collection_revisions WHERE collection_key = ?'
    ).pluck().get(key) as number | undefined
    return String(revision ?? 0)
  }

  #bumpCollectionRevision(key: string, timestamp: string): void {
    this.database.prepare(`
      INSERT INTO collection_revisions(collection_key, revision, updated_at) VALUES (?, 1, ?)
      ON CONFLICT(collection_key) DO UPDATE SET revision = revision + 1, updated_at = excluded.updated_at
    `).run(key, timestamp)
  }

  async #write<T>(work: () => WriteResult<T>, allowEmpty = false): Promise<T> {
    const startedAt = Date.now()
    tryRecordMetric(this.#metrics, (metrics) => metrics.storeWriteQueued())
    try {
      return await this.#writeMutex.runExclusive(() => {
        const transactionStartedAt = Date.now()
        let outcome: 'committed' | 'empty' | 'failed' = 'failed'
        const transaction = this.database.transaction(() => {
          const result = work()
          if (result.changes.length === 0 && !allowEmpty) return { result, revision: null }
          const scopedResult: WriteResult<T> = {
            ...result,
            changes: result.changes.map((change) => this.#changeWithOwnership(change))
          }
          const timestamp = now()
          const collectionKeys = new Set(scopedResult.collectionKeys ?? [])
          for (const key of this.#collectionKeysForChanges(scopedResult.changes)) collectionKeys.add(key)
          for (const key of collectionKeys) {
            this.database.prepare(`
              INSERT INTO collection_revisions(collection_key, revision, updated_at) VALUES (?, 1, ?)
              ON CONFLICT(collection_key) DO UPDATE SET revision = revision + 1, updated_at = excluded.updated_at
            `).run(key, timestamp)
          }
          this.database.prepare(`
            UPDATE instance_state SET state_revision = state_revision + 1, updated_at = ? WHERE singleton_id = 1
          `).run(timestamp)
          return { result: scopedResult, revision: BigInt(this.#stateRevision()) }
        })
        const committed = (() => {
          try {
            const result = transaction()
            outcome = result.revision === null ? 'empty' : 'committed'
            return result
          } finally {
            tryRecordMetric(this.#metrics, (metrics) => {
              metrics.recordStoreTransaction(outcome, Date.now() - transactionStartedAt)
            })
          }
        })()
        const mutations = takeCapturedMutations(this.database)
        if (committed.revision !== null) {
          const projectIds = new Set(committed.result.changes.flatMap((change) =>
            change.project_id === undefined ? [] : [change.project_id]
          ))
          const projectId = projectIds.size === 1 ? [...projectIds][0] : undefined
          this.events.updateCommittedRevision(committed.revision, projectId)
          this.events.publish({
            kind: 'entity.changed',
            state_revision: String(committed.revision),
            changes: committed.result.changes,
            occurred_at: now()
          }, projectId)
          tryWriteLog(this.#logs, {
            level: 'info',
            class: 'operation',
            event: 'store.transaction.committed',
            component: 'store',
            stateRevision: String(committed.revision),
            changeCount: committed.result.changes.length,
            durationMs: Date.now() - startedAt
          })
          this.#logCommittedRuntimeChanges(committed.result.changes, String(committed.revision))
        }
        this.#appendEventLog(mutations, committed.revision === null ? null : String(committed.revision))
        return committed.result.value
      })
    } finally {
      tryRecordMetric(this.#metrics, (metrics) => metrics.storeWriteFinished())
    }
  }

  #appendEventLog(statements: readonly CapturedSqlStatement[], stateRevision: string | null): void {
    if (this.#eventLog === undefined || statements.length === 0) return
    try {
      this.#eventLog.append({
        transactionId: createId('sqlite-tx'),
        stateRevision,
        statements
      })
    } catch (error) {
      tryWriteLog(this.#logs, {
        level: 'warn',
        class: 'diagnostic',
        event: 'storage.event_log.append_failed',
        component: 'store',
        ...(error instanceof Error ? { error: error.message } : {})
      })
    }
  }

  #logCommittedRuntimeChanges(changes: readonly ChangedEntityRef[], stateRevision: string): void {
    try {
      for (const change of changes) {
        if (change.entity_type === 'model_attempt' && change.change !== 'deleted') {
          const row = this.database.prepare('SELECT * FROM model_attempts WHERE attempt_id = ?')
            .get(change.entity_id) as Row | undefined
          if (row === undefined) continue
          const state = stringField(row, 'state')
          const outcome = nullableField(row, 'outcome')
          tryRecordMetric(this.#metrics, (metrics) => {
            metrics.recordModelAttemptTransition(state, outcome)
          })
          const revision = numberField(row, 'revision')
          const kind = stringField(row, 'attempt_kind')
          const eventPrefix = kind === 'compaction' ? 'context.compaction' : 'model_attempt'
          const event = change.change === 'created' && state === 'PREPARED'
            ? `${eventPrefix}.prepared`
            : state === 'RUNNING' && revision === 1
              ? `${eventPrefix}.dispatch_committed`
              : state === 'RUNNING' && revision === 2 && row.content_started_at !== null
                ? `${eventPrefix}.first_content`
                : state === 'TERMINAL' && outcome !== null
                  ? `${eventPrefix}.${outcome}`
                  : null
          if (event === null) continue
          const reason = stringField(row, 'reason')
          const budget = parseOptionalJsonRecord(nullableField(row, 'context_budget_plan_json'))
          const cache = parseOptionalJsonRecord(nullableField(row, 'provider_cache_json'))
          const cacheStatus = cache?.status
          const schemaManifestDigest = nullableField(row, 'schema_manifest_digest')
          const toolOrderDigest = nullableField(row, 'tool_order_digest')
          const schemaCount = this.database.prepare(
            'SELECT count(*) FROM attempt_capability_schemas WHERE attempt_id = ?'
          ).pluck().get(change.entity_id) as number
          const estimate = isRecordValue(budget?.preflight_token_estimate)
            ? budget.preflight_token_estimate
            : undefined
          const estimateValue = estimate !== undefined
            && (estimate.value === null || typeof estimate.value === 'number')
            ? estimate.value
            : undefined
          const estimateConfidence = estimate !== undefined
            && (estimate.confidence === 'verified'
              || estimate.confidence === 'estimated'
              || estimate.confidence === 'unknown')
            ? estimate.confidence
            : undefined
          tryWriteLog(this.#logs, {
            level: outcome === 'failed' || outcome === 'interrupted'
              ? 'error'
              : outcome === 'cancelled' ? 'warn' : 'info',
            class: 'operation',
            event,
            component: 'model-runtime',
            attemptId: change.entity_id,
            attemptKind: kind === 'compaction' ? 'compaction' : 'agent',
            attemptOrdinal: numberField(row, 'attempt_ordinal'),
            ...(isAttemptReason(reason) ? { attemptReason: reason } : {}),
            modelReference: stringField(row, 'model_reference') as `${string}/${string}`,
            state,
            ...(outcome === null ? {} : { outcome }),
            ...(row.error_code === null ? {} : { errorCode: stringField(row, 'error_code') }),
            stateRevision,
            contextRevision: numberField(row, 'context_revision'),
            contextHighWater: numberField(row, 'context_high_water'),
            workContextRevision: numberField(row, 'work_context_revision'),
            workContextDigest: stringField(row, 'work_context_digest'),
            requestContextFrameDigest: stringField(row, 'request_context_frame_digest'),
            ...(typeof budget?.decision === 'string' && isContextBudgetDecision(budget.decision)
              ? { contextBudgetDecision: budget.decision } : {}),
            ...(estimateValue !== undefined && estimateConfidence !== undefined
              ? {
                  preflightTokenEstimate: estimateValue,
                  preflightTokenEstimateConfidence: estimateConfidence
                }
              : {}),
            ...(schemaManifestDigest === null ? {} : { schemaManifestDigest }),
            schemaCount,
            modelHarnessProfileId: stringField(row, 'profile_id'),
            modelHarnessProfileVersion: numberField(row, 'profile_version'),
            modelHarnessProfileDigest: stringField(row, 'profile_digest'),
            sourceDigest: stringField(row, 'source_digest'),
            contextProjectionDigest: stringField(row, 'context_projection_digest'),
            providerRequestDigest: stringField(row, 'provider_request_digest'),
            preparationDigest: stringField(row, 'preparation_digest'),
            ...(toolOrderDigest === null ? {} : { toolOrderDigest }),
            ...(typeof cacheStatus === 'string' && isProviderCacheStatus(cacheStatus)
              ? { providerCacheStatus: cacheStatus } : {}),
            ...(kind === 'compaction' && isCompactionTrigger(nullableField(row, 'operation_purpose'))
              ? { compactionTrigger: nullableField(row, 'operation_purpose') as 'manual' | 'automatic' | 'reactive' | 'fork' }
              : {}),
            ...(row.provider_input_tokens === null ? {} : { providerInputTokens: numberField(row, 'provider_input_tokens') }),
            ...(row.provider_output_tokens === null ? {} : { providerOutputTokens: numberField(row, 'provider_output_tokens') }),
            ...(row.provider_context_window_tokens === null
              ? {} : { providerContextWindowTokens: numberField(row, 'provider_context_window_tokens') })
          })
        } else if (change.entity_type === 'call' && change.change !== 'deleted') {
          const row = this.database.prepare('SELECT * FROM calls WHERE call_id = ?').get(change.entity_id) as Row | undefined
          if (row === undefined) continue
          const state = stringField(row, 'lifecycle_state')
          const waitReason = nullableField(row, 'wait_reason')
          const outcome = nullableField(row, 'outcome')
          tryRecordMetric(this.#metrics, (metrics) => metrics.recordCallTransition(state, outcome))
          const autoReviewPassed = nullableNumber(row, 'auto_review_passed')
          const event = row.yielded_at !== null
            ? 'call.result.yielded'
            : state === 'RUNNING'
              ? 'call.execution.started'
              : state === 'WAITING' && waitReason === 'policy_review'
                ? 'call.waiting.policy_review'
                : state === 'WAITING' && waitReason === 'user_input'
                  ? autoReviewPassed === 0 ? 'call.review.user_required' : 'call.waiting.user_input'
                  : state === 'QUEUED' && autoReviewPassed === 1
                    ? 'call.review.auto_approved'
                    : state === 'QUEUED' && autoReviewPassed === 0
                      ? 'call.review.approved'
                      : state === 'TERMINAL' && outcome !== null
                        ? `call.execution.${outcome}`
                        : null
          if (event === null) continue
          tryWriteLog(this.#logs, {
            level: outcome === 'failed' || outcome === 'interrupted'
              ? 'error'
              : outcome === 'cancelled' ? 'warn' : 'info',
            class: 'operation',
            event,
            component: 'execution',
            callId: change.entity_id,
            ...(row.parent_call_id === null ? {} : { parentCallId: stringField(row, 'parent_call_id') }),
            ...(row.provider_call_id === null ? {} : { providerCallId: stringField(row, 'provider_call_id') }),
            ...(row.call_ordinal === null ? {} : { callOrdinal: numberField(row, 'call_ordinal') }),
            ...(row.capability_id === null ? {} : { capabilityId: stringField(row, 'capability_id') }),
            state,
            ...(outcome === null ? {} : { outcome }),
            ...(waitReason === null ? {} : { waitReason }),
            outcomeUnknown: numberField(row, 'outcome_unknown') === 1,
            yielded: row.yielded_at !== null,
            ...(autoReviewPassed === null ? {} : { autoReviewPassed: autoReviewPassed === 1 }),
            ...(row.error_code === null ? {} : { errorCode: stringField(row, 'error_code') }),
            stateRevision
          })
        }
      }
    } catch {
      // Observability cannot change the result of a committed transaction.
    }
  }

  #collectionKeysForChanges(changes: readonly ChangedEntityRef[]): readonly string[] {
    const keys = new Set<string>()
    for (const change of changes) {
      if (change.entity_type === 'project') {
        keys.add('projects')
      } else if (change.entity_type === 'workspace') {
        if (change.project_id !== undefined) keys.add(`project:${change.project_id}:workspaces`)
      } else if (change.entity_type === 'task') {
        keys.add('tasks')
        if (change.project_id !== undefined) keys.add(`project:${change.project_id}:tasks`)
      } else if (change.entity_type === 'agent' && change.owner_id !== null) {
        keys.add(`task:${change.owner_id}:agents`)
      }
      if (change.entity_type === 'agent' && change.session_id !== undefined) {
        keys.add(`session:${change.session_id}:agents`)
        keys.add(`session:${change.session_id}:timeline`)
        if (change.task_id !== undefined) keys.add(`task:${change.task_id}:sessions`)
      }
      if (change.entity_type === 'session' && change.read_route.startsWith('/api/v1/sessions/')) {
        if (change.task_id !== undefined) keys.add(`task:${change.task_id}:sessions`)
      }
      if (change.session_id !== undefined && change.task_id !== undefined) {
        keys.add(`task:${change.task_id}:sessions`)
      }
      if (change.entity_type === 'run') {
        const match = /^\/api\/v1\/agents\/([^/]+)\/runs$/.exec(change.read_route)
        if (match?.[1] !== undefined) keys.add(`agent:${match[1]}:runs`)
      } else if (change.entity_type === 'step' && change.owner_id !== null) {
        keys.add(`run:${change.owner_id}:steps`)
      } else if (change.entity_type === 'model_attempt') {
        const attempt = this.database.prepare(`
          SELECT m.step_id, s.agent_id FROM model_attempts m
          JOIN agent_sessions s ON s.session_id = m.session_id WHERE m.attempt_id = ?
        `).get(change.entity_id) as Row | undefined
        if (attempt !== undefined) {
          const stepId = nullableField(attempt, 'step_id')
          if (stepId !== null) keys.add(`step:${stepId}:attempts`)
          keys.add(`agent:${stringField(attempt, 'agent_id')}:model-attempts`)
        }
      } else if (change.entity_type === 'partition' && change.owner_id !== null) {
        keys.add(`step:${change.owner_id}:partitions`)
      } else if (change.entity_type === 'call') {
        keys.add('calls')
        const call = this.database.prepare(`
          SELECT c.step_id, s.run_id
          FROM calls c LEFT JOIN steps s ON s.step_id = c.step_id
          WHERE c.call_id = ?
        `).get(change.entity_id) as Row | undefined
        const stepId = call === undefined ? null : nullableField(call, 'step_id')
        if (stepId !== null) keys.add(`step:${stepId}:calls`)
        const runId = call === undefined ? null : nullableField(call, 'run_id')
        if (runId !== null) keys.add(`run:${runId}:calls`)
      } else if (change.entity_type === 'message' && change.session_id !== undefined) {
        keys.add(`session:${change.session_id}:timeline`)
      } else if (change.entity_type === 'artifact') {
        keys.add('artifacts')
      }
    }
    return [...keys]
  }

  #changeWithOwnership(change: ChangedEntityRef): ChangedEntityRef {
    const ownership = this.#changeOwnership(change)
    return ownership === null ? change : { ...change, ...ownership }
  }

  #changeOwnership(change: ChangedEntityRef): Readonly<{
    readonly project_id?: string
    readonly task_id?: string
    readonly session_id?: string
    readonly agent_id?: string
  }> | null {
    let row: Row | undefined
    switch (change.entity_type) {
      case 'project':
        row = this.database.prepare(
          'SELECT project_id FROM projects WHERE project_id = ?'
        ).get(change.entity_id) as Row | undefined
        if (row === undefined) return null
        return { project_id: stringField(row, 'project_id') }
      case 'workspace':
        row = this.database.prepare(`
          SELECT project_id, workspace_id FROM workspaces WHERE workspace_id = ?
        `).get(change.entity_id) as Row | undefined
        if (row === undefined) return null
        return { project_id: stringField(row, 'project_id') }
      case 'task':
        row = this.database.prepare(
          'SELECT project_id, task_id FROM tasks WHERE task_id = ?'
        ).get(change.entity_id) as Row | undefined
        if (row === undefined) return null
        return {
          project_id: stringField(row, 'project_id'),
          task_id: stringField(row, 'task_id')
        }
      case 'agent':
        row = this.database.prepare(`
          SELECT t.project_id, a.task_id, a.session_id, a.agent_id
          FROM agents AS a JOIN tasks AS t ON t.task_id = a.task_id
          WHERE a.agent_id = ?
        `).get(change.entity_id) as Row | undefined
        break
      case 'session':
        if (change.read_route.startsWith('/api/v1/sessions/')) {
          row = this.database.prepare(`
            SELECT project_id, task_id, session_id, root_agent_id AS agent_id
            FROM sessions WHERE session_id = ?
          `).get(change.entity_id) as Row | undefined
        } else {
          row = this.database.prepare(`
            SELECT t.project_id, a.task_id, a.session_id, a.agent_id
            FROM agent_sessions AS runtime
            JOIN agents AS a ON a.agent_id = runtime.agent_id
            JOIN tasks AS t ON t.task_id = a.task_id
            WHERE runtime.session_id = ?
          `).get(change.entity_id) as Row | undefined
        }
        break
      case 'turn_group':
        row = this.database.prepare(`
          SELECT t.project_id, a.task_id, a.session_id, a.agent_id
          FROM context_turn_groups AS group_row
          JOIN agent_sessions AS runtime ON runtime.session_id = group_row.session_id
          JOIN agents AS a ON a.agent_id = runtime.agent_id
          JOIN tasks AS t ON t.task_id = a.task_id
          WHERE group_row.turn_group_id = ?
        `).get(change.entity_id) as Row | undefined
        break
      case 'pending_message':
        row = this.database.prepare(`
          SELECT t.project_id, a.task_id, a.session_id, a.agent_id
          FROM pending_messages AS p
          JOIN agent_sessions AS runtime ON runtime.session_id = p.session_id
          JOIN agents AS a ON a.agent_id = runtime.agent_id
          JOIN tasks AS t ON t.task_id = a.task_id
          WHERE p.pending_message_id = ?
        `).get(change.entity_id) as Row | undefined
        break
      case 'run':
        row = this.database.prepare(`
          SELECT t.project_id, a.task_id, a.session_id, a.agent_id
          FROM runs AS r
          JOIN agent_sessions AS runtime ON runtime.session_id = r.session_id
          JOIN agents AS a ON a.agent_id = runtime.agent_id
          JOIN tasks AS t ON t.task_id = a.task_id
          WHERE r.run_id = ?
        `).get(change.entity_id) as Row | undefined
        break
      case 'step':
        row = this.database.prepare(`
          SELECT t.project_id, a.task_id, a.session_id, a.agent_id
          FROM steps AS st
          JOIN runs AS r ON r.run_id = st.run_id
          JOIN agent_sessions AS runtime ON runtime.session_id = r.session_id
          JOIN agents AS a ON a.agent_id = runtime.agent_id
          JOIN tasks AS t ON t.task_id = a.task_id
          WHERE st.step_id = ?
        `).get(change.entity_id) as Row | undefined
        break
      case 'model_attempt':
        row = this.database.prepare(`
          SELECT t.project_id, a.task_id, a.session_id, a.agent_id
          FROM model_attempts AS attempt
          JOIN agent_sessions AS runtime ON runtime.session_id = attempt.session_id
          JOIN agents AS a ON a.agent_id = runtime.agent_id
          JOIN tasks AS t ON t.task_id = a.task_id
          WHERE attempt.attempt_id = ?
        `).get(change.entity_id) as Row | undefined
        break
      case 'partition':
        row = this.database.prepare(`
          SELECT t.project_id, a.task_id, a.session_id, a.agent_id
          FROM call_partitions AS partition
          JOIN steps AS st ON st.step_id = partition.step_id
          JOIN runs AS r ON r.run_id = st.run_id
          JOIN agent_sessions AS runtime ON runtime.session_id = r.session_id
          JOIN agents AS a ON a.agent_id = runtime.agent_id
          JOIN tasks AS t ON t.task_id = a.task_id
          WHERE partition.partition_id = ?
        `).get(change.entity_id) as Row | undefined
        break
      case 'call':
        row = this.database.prepare(`
          SELECT COALESCE(direct_workspace.project_id, direct_session.project_id, t.project_id) AS project_id,
            COALESCE(direct_session.task_id, a.task_id) AS task_id,
            COALESCE(direct_session.session_id, a.session_id) AS session_id,
            a.agent_id
          FROM calls AS c
          LEFT JOIN workspaces AS direct_workspace ON direct_workspace.workspace_id = c.workspace_id
          LEFT JOIN sessions AS direct_session ON direct_session.session_id = c.session_id
          LEFT JOIN steps AS st ON st.step_id = c.step_id
          LEFT JOIN runs AS r ON r.run_id = st.run_id
          LEFT JOIN agent_sessions AS runtime ON runtime.session_id = r.session_id
          LEFT JOIN agents AS a ON a.agent_id = runtime.agent_id
          LEFT JOIN tasks AS t ON t.task_id = a.task_id
          WHERE c.call_id = ?
        `).get(change.entity_id) as Row | undefined
        break
      case 'message':
        row = this.database.prepare(`
          SELECT t.project_id, a.task_id, a.session_id, a.agent_id
          FROM messages AS m
          JOIN agents AS a ON a.agent_id = m.agent_id
          JOIN tasks AS t ON t.task_id = a.task_id
          WHERE m.message_id = ?
        `).get(change.entity_id) as Row | undefined
        break
      case 'context_item':
        row = this.database.prepare(`
          SELECT t.project_id, a.task_id, a.session_id, a.agent_id
          FROM context_items AS item
          JOIN agent_sessions AS runtime ON runtime.session_id = item.session_id
          JOIN agents AS a ON a.agent_id = runtime.agent_id
          JOIN tasks AS t ON t.task_id = a.task_id
          WHERE item.context_item_id = ?
        `).get(change.entity_id) as Row | undefined
        break
      case 'context_override':
        row = this.database.prepare(`
          SELECT t.project_id, a.task_id, a.session_id, a.agent_id
          FROM context_overrides AS override
          JOIN context_turn_groups AS group_row ON group_row.turn_group_id = override.turn_group_id
          JOIN agent_sessions AS runtime ON runtime.session_id = group_row.session_id
          JOIN agents AS a ON a.agent_id = runtime.agent_id
          JOIN tasks AS t ON t.task_id = a.task_id
          WHERE override.context_override_id = ?
        `).get(change.entity_id) as Row | undefined
        if (row === undefined && change.change === 'deleted' && change.owner_id !== null) {
          row = this.database.prepare(`
            SELECT t.project_id, a.task_id, a.session_id, a.agent_id
            FROM agents AS a JOIN tasks AS t ON t.task_id = a.task_id
            WHERE a.agent_id = ?
          `).get(change.owner_id) as Row | undefined
        }
        break
      case 'result':
        row = this.database.prepare(`
          SELECT COALESCE(direct_workspace.project_id, direct_session.project_id, t.project_id) AS project_id,
            COALESCE(direct_session.task_id, a.task_id) AS task_id,
            COALESCE(direct_session.session_id, a.session_id) AS session_id,
            a.agent_id
          FROM results AS result
          JOIN calls AS c ON c.call_id = result.call_id
          LEFT JOIN workspaces AS direct_workspace ON direct_workspace.workspace_id = c.workspace_id
          LEFT JOIN sessions AS direct_session ON direct_session.session_id = c.session_id
          LEFT JOIN steps AS st ON st.step_id = c.step_id
          LEFT JOIN runs AS r ON r.run_id = st.run_id
          LEFT JOIN agent_sessions AS runtime ON runtime.session_id = r.session_id
          LEFT JOIN agents AS a ON a.agent_id = runtime.agent_id
          LEFT JOIN tasks AS t ON t.task_id = a.task_id
          WHERE result.result_id = ?
        `).get(change.entity_id) as Row | undefined
        break
      case 'artifact':
        row = this.database.prepare(`
          SELECT COALESCE(direct_workspace.project_id, direct_session.project_id, t.project_id) AS project_id,
            COALESCE(direct_session.task_id, a.task_id) AS task_id,
            COALESCE(direct_session.session_id, a.session_id) AS session_id,
            a.agent_id
          FROM artifacts AS artifact
          LEFT JOIN calls AS c ON c.call_id = artifact.producer_call_id
          LEFT JOIN workspaces AS direct_workspace ON direct_workspace.workspace_id = c.workspace_id
          LEFT JOIN sessions AS direct_session ON direct_session.session_id = c.session_id
          LEFT JOIN steps AS st ON st.step_id = c.step_id
          LEFT JOIN runs AS r ON r.run_id = st.run_id
          LEFT JOIN agent_sessions AS runtime ON runtime.session_id = r.session_id
          LEFT JOIN agents AS a ON a.agent_id = runtime.agent_id
          LEFT JOIN tasks AS t ON t.task_id = a.task_id
          WHERE artifact.artifact_id = ?
        `).get(change.entity_id) as Row | undefined
        break
      case 'capability_assignment':
      case 'loaded_capability':
        row = this.database.prepare(`
          SELECT t.project_id, a.task_id, a.session_id, a.agent_id
          FROM agents AS a JOIN tasks AS t ON t.task_id = a.task_id
          WHERE a.agent_id = ?
        `).get(change.agent_id ?? change.owner_id ?? '') as Row | undefined
        break
      default:
        return null
    }
    if (row === undefined || row.project_id === null || row.project_id === undefined) {
      return null
    }
    return {
      project_id: stringField(row, 'project_id'),
      ...(row.task_id === undefined || row.task_id === null ? {} : { task_id: stringField(row, 'task_id') }),
      ...(row.session_id === undefined || row.session_id === null ? {} : { session_id: stringField(row, 'session_id') }),
      ...(row.agent_id === undefined || row.agent_id === null ? {} : { agent_id: stringField(row, 'agent_id') })
    }
  }
}

export function createProjectScopedStore(store: LensStore, projectId: string): LensStore {
  const check = (entityType: Parameters<LensStore['assertProjectAccess']>[0], entityId: unknown): void => {
    if (typeof entityId === 'string') store.assertProjectAccess(entityType, entityId, projectId)
  }
  const entityChecks: Readonly<Record<string, (args: readonly unknown[]) => void>> = {
    projectDetail: (args) => check('project', args[0]),
    projectTasksPage: (args) => check('project', args[0]),
    workspacePage: (args) => check('project', args[0]),
    workspaceDetail: (args) => { check('project', args[0]); check('workspace', args[1]) },
    updateProject: (args) => check('project', args[0]),
    archiveProject: (args) => check('project', args[0]),
    restoreProject: (args) => check('project', args[0]),
    createTask: (args) => {
      const inputProjectId = typeof args[1] === 'string' ? args[1] : projectId
      check('project', inputProjectId)
    },
    taskDetail: (args) => check('task', args[0]),
    updateTask: (args) => check('task', args[0]),
    archiveTask: (args) => check('task', args[0]),
    restoreTask: (args) => check('task', args[0]),
    purgeTask: (args) => check('task', args[0]),
    taskAgents: (args) => check('task', args[0]),
    createSession: (args) => check('task', objectString(args[0], 'taskId')),
    updateSession: (args) => check('session', args[0]),
    sessionDetail: (args) => check('session', args[0]),
    archiveSession: (args) => check('session', args[0]),
    restoreSession: (args) => check('session', args[0]),
    sessionSnapshot: (args) => check('session', args[0]),
    sessionAgents: (args) => check('session', args[0]),
    sessionTimelinePage: (args) => check('session', args[0]),
    createAgent: (args) => {
      check('task', objectString(args[0], 'taskId'))
      check('agent', objectNullableString(args[0], 'parentAgentId'))
    },
    updateAgent: (args) => check('agent', objectString(args[0], 'agentId')),
    agentDetail: (args) => check('agent', args[0]),
    agentCapabilities: (args) => check('agent', args[0]),
    runsPage: (args) => check('agent', args[0]),
    modelAttemptsForAgent: (args) => check('agent', args[0]),
    pendingMessagesPage: (args) => check('agent', args[0]),
    contextPage: (args) => check('agent', args[0]),
    contextOverrides: (args) => check('agent', args[0]),
    projectionDecisionsForAgent: (args) => check('agent', args[0]),
    projectionDecisionsPage: (args) => check('agent', args[0]),
    agentCapabilitiesPage: (args) => check('agent', args[0]),
    cancelRun: (args) => { check('agent', args[0]); check('run', args[1]) },
    retryRun: (args) => { check('agent', args[0]); check('run', args[1]) },
    enqueueMessage: (args) => check('agent', objectString(args[0], 'agentId')),
    sendSubagentMessage: (args) => check('agent', args[0]),
    broadcastSubagentMessage: (args) => check('agent', args[0]),
    waitForSubagent: (args) => check('agent', args[0]),
    messageDocument: (args) => check('message', args[0]),
    messagesBatch: (args) => batchCheck(check, 'message', args[0]),
    pendingMessage: (args) => check('pending_message', args[0]),
    updatePendingMessage: (args) => check('pending_message', args[0]),
    cancelPendingMessage: (args) => check('pending_message', args[0]),
    reorderPendingMessages: (args) => check('agent', args[0]),
    runDetail: (args) => check('run', args[0]),
    stepsPage: (args) => check('run', args[0]),
    stepDetail: (args) => check('step', args[0]),
    stepOutput: (args) => check('step', args[0]),
    stepAttempts: (args) => check('step', args[0]),
    stepPartitions: (args) => check('step', args[0]),
    stepCalls: (args) => check('step', args[0]),
    modelAttemptDetail: (args) => check('model_attempt', args[0]),
    contextItemDetail: (args) => check('context_item', args[0]),
    contextItemsBatch: (args) => batchCheck(check, 'context_item', args[0]),
    resultDocument: (args) => check('result', args[0]),
    resultsBatch: (args) => batchCheck(check, 'result', args[0]),
    artifactDocument: (args) => check('artifact', args[0]),
    artifactMetadata: (args) => check('artifact', args[0]),
    artifactFile: (args) => check('artifact', args[0]),
    callDetail: (args) => check('call', args[0]),
    callExecutionDetail: (args) => check('call', args[0]),
    callsBatch: (args) => batchCheck(check, 'call', args[0]),
    startCall: (args) => check('call', args[0]),
    decideCall: (args) => check('call', args[0]),
    answerCall: (args) => check('call', args[0]),
    completeCall: (args) => check('call', objectString(args[0], 'callId')),
    pauseCallForUser: (args) => check('call', objectString(args[0], 'callId')),
    includeResult: (args) => { check('result', args[0]); check('agent', args[1]) },
    contextOverride: (args) => check('context_override', args[0]),
    updateContextOverride: (args) => check('context_override', args[0]),
    deleteContextOverride: (args) => check('context_override', args[0]),
    setContextVisibility: (args) => check('agent', args[0]),
    reorderContext: (args) => check('agent', args[0]),
    resetProjection: (args) => check('agent', args[0]),
    forkContext: (args) => check('agent', objectString(args[0], 'agentId')),
    createStreamCall: (args) => check('model_attempt', objectString(args[0], 'attemptId')),
    prepareAgentAttempt: (args) => check('step', objectString(args[0], 'stepId')),
    failAgentAttemptForRetry: (args) => check('model_attempt', args[0]),
    startModelAttempt: (args) => check('model_attempt', args[0]),
    markAttemptContentStarted: (args) => check('model_attempt', args[0]),
    closeModelStream: (args) => check('model_attempt', objectString(args[0], 'attemptId')),
    failModelStream: (args) => check('model_attempt', args[0]),
    yieldStepIfReady: (args) => check('step', args[0]),
    persistPartialModelOutput: (args) => check('model_attempt', args[0]),
    cacheProjectionDecisions: (args) => check('agent', args[0]),
    loadCapabilitiesFromSearch: (args) => check('agent', args[0]),
    refreshCapabilities: (args) => check('agent', args[0]),
    setLoadedCapabilities: (args) => check('agent', args[0]),
    agentCapabilityDetail: (args) => check('agent', args[0]),
    agentCapabilityState: (args) => check('agent', args[0]),
    assignedCapabilityCatalog: (args) => check('agent', args[0]),
    loadedCapabilityDefinitions: (args) => check('agent', args[0]),
    currentGoalView: (args) => check('step', args[0])
  }
  return new Proxy(store, {
    get(target, property) {
      const method = String(property)
      if (method === 'taskPage') {
        return (archive?: 'active' | 'archived' | 'all', window?: StorePageWindow) =>
          target.taskPage(archive, window, projectId)
      }
      if (method === 'callsPage') {
        return (filter: CallPageFilter = {}, window?: StorePageWindow) =>
          target.callsPage({ ...filter, projectId }, window)
      }
      if (method === 'artifactsPage') {
        return (filter: ArtifactPageFilter = {}, window?: StorePageWindow) =>
          target.artifactsPage({ ...filter, projectId }, window)
      }
      if (method === 'runtimeOperationSummary') {
        return () => target.runtimeOperationSummary(projectId)
      }
      if (method === 'readyAgentIds') {
        return () => target.readyAgentIds(projectId)
      }
      if (method === 'queuedDirectCallIds') {
        return () => target.queuedDirectCallIds(projectId)
      }
      if (method === 'agentIdsForWorkspace') {
        return (workspaceId: string) => {
          const owner = target.database.prepare(
            'SELECT project_id FROM workspaces WHERE workspace_id = ?'
          ).pluck().get(workspaceId) as string | undefined
          if (owner !== projectId) throw lensError('WORKSPACE_NOT_FOUND', 'Workspace not found in the Project.', 404)
          return target.agentIdsForWorkspace(workspaceId)
        }
      }
      if (method === 'hasActiveRuntimeObjects') {
        return () => target.hasActiveRuntimeObjects(projectId)
      }
      if (method === 'snapshot') {
        return (maxEntities: number) => target.snapshot(maxEntities, projectId)
      }
      const value: unknown = Reflect.get(target, property, target)
      if (typeof value !== 'function') return value
      const callable = value as (...args: readonly unknown[]) => unknown
      return (...args: readonly unknown[]): unknown => {
        entityChecks[method]?.(args)
        return Reflect.apply(callable, target, args)
      }
    }
  })
}

function objectString(value: unknown, key: string): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const result = (value as Readonly<Record<string, unknown>>)[key]
  return typeof result === 'string' ? result : undefined
}

function objectNullableString(value: unknown, key: string): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const result = (value as Readonly<Record<string, unknown>>)[key]
  return result === null ? undefined : typeof result === 'string' ? result : undefined
}

function batchCheck(
  check: (entityType: Parameters<LensStore['assertProjectAccess']>[0], entityId: unknown) => void,
  entityType: Parameters<LensStore['assertProjectAccess']>[0],
  ids: unknown
): void {
  if (!Array.isArray(ids)) return
  for (const id of ids) check(entityType, id)
}

function taskSummary(row: Row): Row {
  return {
    task_id: stringField(row, 'task_id'),
    project_id: stringField(row, 'project_id'),
    title: stringField(row, 'title'),
    archived_at: nullableField(row, 'archived_at'),
    purge_after: nullableField(row, 'purge_after'),
    created_at: stringField(row, 'created_at'),
    updated_at: stringField(row, 'updated_at'),
    revision: numberField(row, 'revision')
  }
}

function agentSummary(row: Row, children: readonly string[]): Row {
  const parent = nullableField(row, 'parent_agent_id')
  return {
    agent_id: stringField(row, 'agent_id'),
    project_id: stringField(row, 'project_id'),
    task_id: stringField(row, 'task_id'),
    session_id: stringField(row, 'session_id'),
    aggregate_session_id: stringField(row, 'session_id'),
    workspace_id: nullableField(row, 'workspace_id'),
    parent_agent_id: parent,
    is_subagent: parent !== null,
    subagent_list: children,
    name: stringField(row, 'name'),
    model_reference: stringField(row, 'model'),
    model_reasoning_effort: stringField(row, 'model_reasoning_effort'),
    policy_preset: stringField(row, 'policy_preset'),
    revision: numberField(row, 'revision')
  }
}

function sessionSummary(row: Row): Row {
  return {
    session_id: stringField(row, 'session_id'),
    agent_session_id: stringField(row, 'session_id'),
    agent_id: stringField(row, 'agent_id'),
    context_revision: numberField(row, 'context_revision'),
    context_high_water: numberField(row, 'context_ordinal_high_water'),
    pending_seq_high_water: numberField(row, 'pending_seq_high_water'),
    pending_revision: numberField(row, 'pending_revision'),
    work_context_revision: null,
    work_context_digest: null,
    request_context_frame_digest: null
  }
}

function projectSummary(row: Row): Row {
  return {
    project_id: stringField(row, 'project_id'),
    name: stringField(row, 'name'),
    archived_at: nullableField(row, 'archived_at'),
    created_at: stringField(row, 'created_at'),
    updated_at: stringField(row, 'updated_at'),
    revision: numberField(row, 'revision')
  }

}

function projectIdForEntity(this: LensStore,
    entityType:
      | 'project' | 'workspace' | 'task' | 'session' | 'agent' | 'message'
      | 'turn_group'
      | 'pending_message' | 'run' | 'step' | 'model_attempt' | 'partition'
      | 'call' | 'context_item' | 'context_override' | 'result' | 'artifact'
      | 'capability_assignment' | 'loaded_capability',
    entityId: string
  ): string | null {
    let row: Row | undefined
    switch (entityType) {
      case 'project':
        row = this.database.prepare('SELECT project_id FROM projects WHERE project_id = ?').get(entityId) as Row | undefined
        break
      case 'workspace':
        row = this.database.prepare('SELECT project_id FROM workspaces WHERE workspace_id = ?').get(entityId) as Row | undefined
        break
      case 'task':
        row = this.database.prepare('SELECT project_id FROM tasks WHERE task_id = ?').get(entityId) as Row | undefined
        break
      case 'session':
        row = this.database.prepare('SELECT project_id FROM sessions WHERE session_id = ?').get(entityId) as Row | undefined
        if (row === undefined) {
          row = this.database.prepare(`
            SELECT tasks.project_id
            FROM agent_sessions AS runtime
            JOIN agents ON agents.agent_id = runtime.agent_id
            JOIN tasks ON tasks.task_id = agents.task_id
            WHERE runtime.session_id = ?
          `).get(entityId) as Row | undefined
        }
        break
      case 'agent':
        row = this.database.prepare(`
          SELECT tasks.project_id FROM agents JOIN tasks ON tasks.task_id = agents.task_id
          WHERE agents.agent_id = ?
        `).get(entityId) as Row | undefined
        break
      case 'message':
        row = this.database.prepare(`
          SELECT tasks.project_id FROM messages
          JOIN agents ON agents.agent_id = messages.agent_id
          JOIN tasks ON tasks.task_id = agents.task_id
          WHERE messages.message_id = ?
        `).get(entityId) as Row | undefined
        break
      case 'turn_group':
        row = this.database.prepare(`
          SELECT tasks.project_id FROM context_turn_groups
          JOIN agent_sessions ON agent_sessions.session_id = context_turn_groups.session_id
          JOIN agents ON agents.agent_id = agent_sessions.agent_id
          JOIN tasks ON tasks.task_id = agents.task_id
          WHERE context_turn_groups.turn_group_id = ?
        `).get(entityId) as Row | undefined
        break
      case 'pending_message':
        row = this.database.prepare(`
          SELECT tasks.project_id FROM pending_messages
          JOIN agent_sessions ON agent_sessions.session_id = pending_messages.session_id
          JOIN agents ON agents.agent_id = agent_sessions.agent_id
          JOIN tasks ON tasks.task_id = agents.task_id
          WHERE pending_messages.pending_message_id = ?
        `).get(entityId) as Row | undefined
        break
      case 'run':
        row = this.database.prepare(`
          SELECT tasks.project_id FROM runs
          JOIN agent_sessions ON agent_sessions.session_id = runs.session_id
          JOIN agents ON agents.agent_id = agent_sessions.agent_id
          JOIN tasks ON tasks.task_id = agents.task_id
          WHERE runs.run_id = ?
        `).get(entityId) as Row | undefined
        break
      case 'step':
        row = this.database.prepare(`
          SELECT tasks.project_id FROM steps
          JOIN runs ON runs.run_id = steps.run_id
          JOIN agent_sessions ON agent_sessions.session_id = runs.session_id
          JOIN agents ON agents.agent_id = agent_sessions.agent_id
          JOIN tasks ON tasks.task_id = agents.task_id
          WHERE steps.step_id = ?
        `).get(entityId) as Row | undefined
        break
      case 'model_attempt':
        row = this.database.prepare(`
          SELECT tasks.project_id FROM model_attempts
          JOIN agent_sessions ON agent_sessions.session_id = model_attempts.session_id
          JOIN agents ON agents.agent_id = agent_sessions.agent_id
          JOIN tasks ON tasks.task_id = agents.task_id
          WHERE model_attempts.attempt_id = ?
        `).get(entityId) as Row | undefined
        break
      case 'partition':
        row = this.database.prepare(`
          SELECT tasks.project_id FROM call_partitions
          JOIN steps ON steps.step_id = call_partitions.step_id
          JOIN runs ON runs.run_id = steps.run_id
          JOIN agent_sessions ON agent_sessions.session_id = runs.session_id
          JOIN agents ON agents.agent_id = agent_sessions.agent_id
          JOIN tasks ON tasks.task_id = agents.task_id
          WHERE call_partitions.partition_id = ?
        `).get(entityId) as Row | undefined
        break
      case 'call':
        row = this.database.prepare(`
          SELECT COALESCE(
            direct_workspace.project_id,
            direct_session.project_id,
            tasks.project_id
          ) AS project_id
          FROM calls
          LEFT JOIN workspaces AS direct_workspace ON direct_workspace.workspace_id = calls.workspace_id
          LEFT JOIN sessions AS direct_session ON direct_session.session_id = calls.session_id
          LEFT JOIN steps ON steps.step_id = calls.step_id
          LEFT JOIN runs ON runs.run_id = steps.run_id
          LEFT JOIN agent_sessions ON agent_sessions.session_id = runs.session_id
          LEFT JOIN agents ON agents.agent_id = agent_sessions.agent_id
          LEFT JOIN tasks ON tasks.task_id = agents.task_id
          WHERE calls.call_id = ?
        `).get(entityId) as Row | undefined
        break
      case 'context_item':
        row = this.database.prepare(`
          SELECT tasks.project_id FROM context_items
          JOIN agent_sessions ON agent_sessions.session_id = context_items.session_id
          JOIN agents ON agents.agent_id = agent_sessions.agent_id
          JOIN tasks ON tasks.task_id = agents.task_id
          WHERE context_items.context_item_id = ?
        `).get(entityId) as Row | undefined
        break
      case 'context_override':
        row = this.database.prepare(`
          SELECT tasks.project_id FROM context_overrides
          JOIN context_turn_groups ON context_turn_groups.turn_group_id = context_overrides.turn_group_id
          JOIN agent_sessions ON agent_sessions.session_id = context_turn_groups.session_id
          JOIN agents ON agents.agent_id = agent_sessions.agent_id
          JOIN tasks ON tasks.task_id = agents.task_id
          WHERE context_overrides.context_override_id = ?
        `).get(entityId) as Row | undefined
        break
      case 'result':
        row = this.database.prepare(`
          SELECT COALESCE(direct_workspace.project_id, direct_session.project_id, tasks.project_id) AS project_id
          FROM results
          JOIN calls ON calls.call_id = results.call_id
          LEFT JOIN workspaces AS direct_workspace ON direct_workspace.workspace_id = calls.workspace_id
          LEFT JOIN sessions AS direct_session ON direct_session.session_id = calls.session_id
          LEFT JOIN steps ON steps.step_id = calls.step_id
          LEFT JOIN runs ON runs.run_id = steps.run_id
          LEFT JOIN agent_sessions ON agent_sessions.session_id = runs.session_id
          LEFT JOIN agents ON agents.agent_id = agent_sessions.agent_id
          LEFT JOIN tasks ON tasks.task_id = agents.task_id
          WHERE results.result_id = ?
        `).get(entityId) as Row | undefined
        break
      case 'artifact':
        row = this.database.prepare(`
          SELECT COALESCE(direct_workspace.project_id, direct_session.project_id, tasks.project_id) AS project_id
          FROM artifacts
          LEFT JOIN calls ON calls.call_id = artifacts.producer_call_id
          LEFT JOIN workspaces AS direct_workspace ON direct_workspace.workspace_id = calls.workspace_id
          LEFT JOIN sessions AS direct_session ON direct_session.session_id = calls.session_id
          LEFT JOIN steps ON steps.step_id = calls.step_id
          LEFT JOIN runs ON runs.run_id = steps.run_id
          LEFT JOIN agent_sessions ON agent_sessions.session_id = runs.session_id
          LEFT JOIN agents ON agents.agent_id = agent_sessions.agent_id
          LEFT JOIN tasks ON tasks.task_id = agents.task_id
          WHERE artifacts.artifact_id = ?
        `).get(entityId) as Row | undefined
        break
      case 'capability_assignment':
      case 'loaded_capability':
        row = this.database.prepare(`
          SELECT tasks.project_id FROM agents
          JOIN tasks ON tasks.task_id = agents.task_id
          WHERE agents.agent_id = ?
        `).get(entityId) as Row | undefined
        break
    }
    return row === undefined || row.project_id === null || row.project_id === undefined
      ? null
      : stringField(row, 'project_id')
  }

function workspaceSummary(row: Row, paths: readonly string[]): Row {
  return {
    workspace_id: stringField(row, 'workspace_id'),
    project_id: stringField(row, 'project_id'),
    name: stringField(row, 'name'),
    is_default: numberField(row, 'is_default') === 1,
    paths,
    created_at: stringField(row, 'created_at'),
    updated_at: stringField(row, 'updated_at'),
    revision: numberField(row, 'revision')
  }
}

function aggregateSessionSummary(row: Row): Row {
  return {
    session_id: stringField(row, 'session_id'),
    project_id: stringField(row, 'project_id'),
    task_id: stringField(row, 'task_id'),
    title: stringField(row, 'title'),
    root_agent_id: stringField(row, 'root_agent_id'),
    status: stringField(row, 'status'),
    active_run_count: numberField(row, 'active_run_count'),
    archived_at: nullableField(row, 'archived_at'),
    updated_at: stringField(row, 'effective_updated_at'),
    created_at: stringField(row, 'created_at'),
    revision: numberField(row, 'revision')
  }
}

function runSummary(row: Row): Row {
  const legacyStatus = stringField(row, 'status')
  return {
    run_id: stringField(row, 'run_id'),
    session_id: stringField(row, 'session_id'),
    agent_session_id: stringField(row, 'session_id'),
    retry_of_run_id: nullableField(row, 'retry_of_run_id'),
    initial_step_pending: numberField(row, 'initial_step_pending') === 1,
    tool_continuation_pending: numberField(row, 'tool_continuation_pending') === 1,
    state: stringField(row, 'state'),
    outcome: nullableField(row, 'outcome'),
    status: legacyStatus,
    created_at: stringField(row, 'created_at'),
    started_at: nullableField(row, 'started_at'),
    ended_at: nullableField(row, 'ended_at'),
    error_code: nullableField(row, 'error_code'),
    revision: numberField(row, 'revision')
  }
}

function stepSummary(row: Row): Row {
  const legacyStatus = stringField(row, 'status')
  return {
    step_id: stringField(row, 'step_id'),
    run_id: stringField(row, 'run_id'),
    step_ordinal: numberField(row, 'step_ordinal'),
    state: stringField(row, 'state'),
    outcome: nullableField(row, 'outcome'),
    status: legacyStatus,
    stream_closed: numberField(row, 'stream_closed') === 1,
    reactive_compaction_attempted: numberField(row, 'reactive_compaction_attempted') === 1,
    assistant_message_id: nullableField(row, 'assistant_message_id'),
    created_at: stringField(row, 'created_at'),
    ended_at: nullableField(row, 'ended_at'),
    error_code: nullableField(row, 'error_code'),
    revision: numberField(row, 'revision')
  }
}

function stepHistorySummary(row: Row): Row {
  return {
    ...stepSummary(row),
    input_message_ids: parseStringArray(stringField(row, 'input_message_ids_json')),
    goal_message_ids: parseStringArray(stringField(row, 'goal_message_ids_json')),
    context_revision_at_start: numberField(row, 'context_revision_at_start'),
    context_high_water: numberField(row, 'context_high_water')
  }
}

function hasProviderSegmentPrefix(
  prefix: readonly ProviderNeutralSegment[],
  current: readonly ProviderNeutralSegment[]
): boolean {
  if (prefix.length > current.length) return false
  return prefix.every((segment, index) => {
    const candidate = current[index]
    return candidate !== undefined && digestJson(segment) === digestJson(candidate)
  })
}

function stripProjectionMetadata(
  segment: ProjectedProviderNeutralSegment
): ProviderNeutralSegment {
  const source = { ...segment } as Record<string, unknown>
  delete source.projection
  delete source.projection_decision
  return source as unknown as ProviderNeutralSegment
}

function isAttemptReason(value: string): value is 'initial' | 'provider_retry' | 'fallback' | 'reactive_compaction' {
  return ['initial', 'provider_retry', 'fallback', 'reactive_compaction'].includes(value)
}

function isCompactionTrigger(value: string | null): value is 'manual' | 'automatic' | 'reactive' | 'fork' {
  return value !== null && ['manual', 'automatic', 'reactive', 'fork'].includes(value)
}

function isContextBudgetDecision(value: string): value is
  'reuse' | 'local_project' | 'proceed' | 'project' | 'compact' | 'reject' {
  return ['reuse', 'local_project', 'proceed', 'project', 'compact', 'reject'].includes(value)
}

function isProviderCacheStatus(value: string): value is 'disabled' | 'unsupported' | 'miss' | 'write' | 'hit' | 'unknown' {
  return ['disabled', 'unsupported', 'miss', 'write', 'hit', 'unknown'].includes(value)
}

function attemptSummary(row: Row): Row {
  const legacyStatus = stringField(row, 'status')
  return {
    attempt_id: stringField(row, 'attempt_id'),
    attempt_kind: stringField(row, 'attempt_kind'),
    session_id: stringField(row, 'session_id'),
    agent_session_id: stringField(row, 'session_id'),
    step_id: nullableField(row, 'step_id'),
    operation_id: nullableField(row, 'operation_id'),
    operation_purpose: nullableField(row, 'operation_purpose'),
    operation_run_id: nullableField(row, 'operation_run_id'),
    operation_step_id: nullableField(row, 'operation_step_id'),
    attempt_ordinal: numberField(row, 'attempt_ordinal'),
    state: stringField(row, 'state'),
    outcome: nullableField(row, 'outcome'),
    status: legacyStatus,
    reason: stringField(row, 'reason'),
    model_reference: stringField(row, 'model_reference'),
    model_reasoning_effort: stringField(row, 'model_reasoning_effort'),
    context_revision: numberField(row, 'context_revision'),
    context_high_water: numberField(row, 'context_high_water'),
    work_context_revision: numberField(row, 'work_context_revision'),
    work_context_digest: stringField(row, 'work_context_digest'),
    request_context_frame_digest: stringField(row, 'request_context_frame_digest'),
    token_estimate: toTokenEstimateDocument(parseJsonValue(stringField(row, 'token_estimate_json'))),
    content_started_at: nullableField(row, 'content_started_at'),
    provider_input_tokens: nullableNumber(row, 'provider_input_tokens'),
    provider_output_tokens: nullableNumber(row, 'provider_output_tokens'),
    provider_context_window_tokens: nullableNumber(row, 'provider_context_window_tokens'),
    error_code: nullableField(row, 'error_code'),
    revision: numberField(row, 'revision')
  }
}

function partitionSummary(row: Row): Row {
  return {
    partition_id: stringField(row, 'partition_id'),
    step_id: stringField(row, 'step_id'),
    attempt_id: stringField(row, 'attempt_id'),
    partition_ordinal: numberField(row, 'partition_ordinal'),
    kind: stringField(row, 'kind'),
    is_closed: numberField(row, 'is_closed') === 1,
    started_at: nullableField(row, 'started_at'),
    completed_at: nullableField(row, 'completed_at')
  }
}

export function callSummary(row: Row): Row {
  const legacyState = stringField(row, 'state')
  return {
    call_id: stringField(row, 'call_id'),
    source: stringField(row, 'source'),
    session_id: nullableField(row, 'session_id'),
    workspace_id: nullableField(row, 'workspace_id'),
    step_id: nullableField(row, 'step_id'),
    ...(row.step_ordinal === undefined ? {} : { step_ordinal: numberField(row, 'step_ordinal') }),
    attempt_id: nullableField(row, 'attempt_id'),
    partition_id: nullableField(row, 'partition_id'),
    partition_ordinal: row.partition_ordinal === undefined ? null : nullableNumber(row, 'partition_ordinal'),
    partition_kind: row.partition_kind === undefined ? null : nullableField(row, 'partition_kind'),
    call_ordinal: nullableNumber(row, 'call_ordinal'),
    requested_capability: stringField(row, 'requested_capability'),
    parent_call_id: nullableField(row, 'parent_call_id'),
    capability_id: nullableField(row, 'capability_id'),
    policy_value: nullableField(row, 'policy_value'),
    effect_scope: nullableField(row, 'effect_scope'),
    state: stringField(row, 'lifecycle_state'),
    wait_reason: nullableField(row, 'wait_reason'),
    legacy_state: legacyState,
    auto_review_passed: nullableNumber(row, 'auto_review_passed') === null
      ? null
      : numberField(row, 'auto_review_passed') === 1,
    user_prompt: row.user_prompt_json === undefined || row.user_prompt_json === null
      ? null
      : parseJsonValue(stringField(row, 'user_prompt_json')),
    outcome: nullableField(row, 'outcome'),
    outcome_unknown: numberField(row, 'outcome_unknown') === 1,
    yielded_at: nullableField(row, 'yielded_at'),
    error_code: nullableField(row, 'error_code'),
    revision: numberField(row, 'revision')
  }
}

function contextItemSummary(row: Row): Row {
  const kind = stringField(row, 'kind')
  const sourceId = kind === 'result' ? stringField(row, 'result_id')
    : kind === 'artifact' ? stringField(row, 'artifact_id') : stringField(row, 'message_id')
  return {
    context_item_id: stringField(row, 'context_item_id'),
    session_id: stringField(row, 'session_id'),
    ordinal: numberField(row, 'ordinal'),
    kind,
    source_id: sourceId,
    turn_group_id: stringField(row, 'turn_group_id'),
    visible: numberField(row, 'visible') === 1,
    created_at: stringField(row, 'created_at'),
    revision: numberField(row, 'revision')
  }
}

function contextItemDetail(row: Row, boundary: number, message?: Row): Row {
  const summary = contextItemSummary(row)
  const kind = stringField(row, 'kind')
  const sourceId = String(summary.source_id)
  const sourceRoute = kind === 'result'
    ? `/api/v1/results/${sourceId}`
    : kind === 'artifact'
      ? `/api/v1/artifacts/${sourceId}`
      : `/api/v1/messages/${sourceId}`
  const locked = numberField(row, 'ordinal') < boundary
  return {
    ...summary,
    source_route: sourceRoute,
    source_kind: kind,
    editable: kind === 'message' && !locked && isEditableMessage(message),
    locked
  }
}

function isEditableMessage(message: Row | undefined): boolean {
  return message !== undefined
    && message.structured_json === null
    && message.role !== 'assistant'
}

function projectionDecisionDocument(row: Row): Row {
  return {
    anchor_context_item_id: stringField(row, 'anchor_context_item_id'),
    stage: stringField(row, 'stage'),
    decision_key: stringField(row, 'decision_key'),
    source_set_digest: stringField(row, 'source_set_digest'),
    override_set_digest: nullableField(row, 'override_set_digest'),
    tokenizer_id: stringField(row, 'tokenizer_id'),
    stage_version: stringField(row, 'stage_version'),
    config_digest: stringField(row, 'config_digest'),
    full_context_revision: numberField(row, 'full_context_revision'),
    full_context_high_water: numberField(row, 'full_context_high_water'),
    work_context_source_digest: stringField(row, 'work_context_source_digest'),
    request_context_frame_digest: stringField(row, 'request_context_frame_digest'),
    estimator_id: stringField(row, 'estimator_id'),
    estimator_version: stringField(row, 'estimator_version'),
    decision: parseJsonValue(stringField(row, 'decision_json')),
    created_at: stringField(row, 'created_at')
  }
}

function turnGroupSummary(row: Row, boundary: number): Row {
  const first = numberField(row, 'first_item_ordinal')
  return {
    turn_group_id: stringField(row, 'turn_group_id'),
    session_id: stringField(row, 'session_id'),
    ordinal: numberField(row, 'group_ordinal'),
    kind: stringField(row, 'kind'),
    state: stringField(row, 'state'),
    locked: first > 0 && first < boundary,
    visible: numberField(row, 'all_visible') === 1,
    item_count: numberField(row, 'item_count'),
    first_item_ordinal: first,
    last_item_ordinal: numberField(row, 'last_item_ordinal'),
    created_at: stringField(row, 'created_at'),
    completed_at: nullableField(row, 'completed_at'),
    revision: numberField(row, 'revision')
  }
}

function batchReadResponse(
  requestedIds: readonly string[],
  find: (id: string) => unknown,
  stateRevision: number
): Row {
  const items: unknown[] = []
  const missingIds: string[] = []
  for (const id of requestedIds) {
    const item = find(id)
    if (item === null) missingIds.push(id)
    else items.push(item)
  }
  return {
    items,
    missing_ids: missingIds,
    state_revision: String(stateRevision),
    generated_at: now()
  }
}

function errorDocument(code: string | null, subject: string): Row | null {
  return code === null ? null : {
    code,
    message: `${subject} failed with error code ${code}.`
  }
}

function attemptIdFromStructured(value: unknown): string | null {
  if (!isRecordValue(value)) return null
  return typeof value.attempt_id === 'string' ? value.attempt_id : null
}

function thinkingFromStructured(value: unknown): string {
  if (!isRecordValue(value) || value.kind !== 'provider_neutral' || !Array.isArray(value.parts)) return ''
  return value.parts
    .filter((part): part is Readonly<Record<string, unknown>> => isRecordValue(part) && part.type === 'thinking')
    .map((part) => typeof part.text === 'string' ? part.text : '')
    .join('')
}

function isRecordValue(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function pendingSummary(row: Row): Row {
  return {
    pending_message_id: stringField(row, 'pending_message_id'),
    session_id: stringField(row, 'session_id'),
    message_id: stringField(row, 'message_id'),
    pending_seq: numberField(row, 'pending_seq'),
    created_at: stringField(row, 'created_at'),
    revision: numberField(row, 'revision')
  }
}

function sessionTimelineEntry(row: Row): Row {
  return {
    ...messageDocument(row),
    agent_name: stringField(row, 'agent_name'),
    parent_agent_id: nullableField(row, 'parent_agent_id')
  }
}

function messageDocument(row: Row): Row {
  return {
    message_id: stringField(row, 'message_id'),
    agent_id: stringField(row, 'agent_id'),
    role: stringField(row, 'role'),
    origin: stringField(row, 'origin'),
    origin_agent_id: nullableField(row, 'origin_agent_id'),
    body_text: stringField(row, 'body_text'),
    structured: row.structured_json === null ? null : JSON.parse(stringField(row, 'structured_json')),
    created_at: stringField(row, 'created_at'),
    updated_at: stringField(row, 'updated_at'),
    revision: numberField(row, 'revision')
  }
}

function contextOverrideDocument(row: Row): Row {
  return {
    context_override_id: stringField(row, 'context_override_id'),
    session_id: stringField(row, 'session_id'),
    turn_group_id: stringField(row, 'turn_group_id'),
    target_kind: stringField(row, 'target_kind'),
    target_key: stringField(row, 'target_key'),
    mode: stringField(row, 'mode'),
    body_text: stringField(row, 'body_text'),
    source_digest: stringField(row, 'source_digest'),
    created_at: stringField(row, 'created_at'),
    updated_at: stringField(row, 'updated_at'),
    revision: numberField(row, 'revision')
  }
}

function artifactDocument(row: Row): Row {
  return {
    artifact_id: stringField(row, 'artifact_id'),
    producer_call_id: nullableField(row, 'producer_call_id'),
    sha256: stringField(row, 'sha256'),
    byte_length: numberField(row, 'byte_length'),
    media_type: stringField(row, 'media_type'),
    created_at: stringField(row, 'created_at')
  }
}

function artifactMetadata(row: Row): Row {
  return {
    ...artifactDocument(row),
    project_id: nullableField(row, 'project_id'),
    task_id: nullableField(row, 'task_id'),
    session_id: nullableField(row, 'session_id'),
    agent_id: nullableField(row, 'agent_id')
  }
}

function assertNonEmptyMutationField(value: string, label: string): void {
  if (value.length === 0) throw lensError('SCHEMA_INVALID', `${label} must not be empty.`, 400)
}

function assertWorkspaceName(name: string): void {
  if (name.length === 0 || Buffer.byteLength(name, 'utf8') > 256) {
    throw lensError('WORKSPACE_NAME_INVALID', 'The Workspace name must be 1-256 bytes.', 422)
  }
}

function assertWorkspacePaths(paths: readonly string[]): void {
  if (paths.length === 0 || paths.length > 128) {
    throw lensError('WORKSPACE_PATH_INVALID', 'A Workspace must contain 1-128 paths.', 422)
  }
  if (new Set(paths).size !== paths.length || paths.some((path) => (
    path.length === 0 || path.length > 32768 || !isAbsolute(path)
  ))) {
    throw lensError('WORKSPACE_PATH_INVALID', 'Workspace paths must be unique absolute filesystem folders.', 422)
  }
}

function tryRecordMetric(
  metrics: MetricsRegistry | undefined,
  record: (registry: MetricsRegistry) => void
): void {
  try {
    if (metrics !== undefined) record(metrics)
  } catch {
    // Metrics are derived observability and cannot change a business result.
  }
}

function assignedCapabilitySummary(row: Row): Row {
  return {
    agent_id: stringField(row, 'agent_id'),
    capability_id: stringField(row, 'capability_id'),
    definition_version: stringField(row, 'definition_version'),
    definition_digest: stringField(row, 'definition_digest'),
    load_mode: stringField(row, 'load_mode'),
    assigned_by: stringField(row, 'assigned_by'),
    assigned_at: stringField(row, 'assigned_at')
  }
}

function loadedCapabilitySummary(row: Row): Row {
  return {
    agent_id: stringField(row, 'agent_id'),
    capability_id: stringField(row, 'capability_id'),
    definition_digest: stringField(row, 'definition_digest'),
    loaded_by: stringField(row, 'loaded_by'),
    loaded_at: stringField(row, 'loaded_at'),
    revision: numberField(row, 'revision')
  }
}

function entity(
  entity_type: ChangedEntityRef['entity_type'],
  entity_id: string,
  owner_id: string | null,
  read_route: string,
  revision: number | null,
  change: ChangedEntityRef['change'],
  ownership?: Readonly<{
    readonly project_id?: string
    readonly task_id?: string
    readonly session_id?: string
    readonly agent_id?: string
  }>
): ChangedEntityRef {
  return { entity_type, entity_id, owner_id, read_route, revision, change, ...(ownership ?? {}) }
}

function stringField(row: Row, key: string): string {
  const value = row[key]
  if (typeof value !== 'string') throw new TypeError(`Expected ${key} to be a string.`)
  return value
}

function nullableField(row: Row, key: string): string | null {
  const value = row[key]
  if (value === null) return null
  return stringField(row, key)
}

function numberField(row: Row, key: string): number {
  const value = row[key]
  if (typeof value !== 'number') throw new TypeError(`Expected ${key} to be a number.`)
  return value
}

function nullableNumber(row: Row, key: string): number | null {
  const value = row[key]
  if (value === null) return null
  return numberField(row, key)
}

function canonicalCallAdmission(
  state: 'QUEUED' | 'WAITING_USER' | 'WAITING_REVIEW'
): { readonly state: 'QUEUED' | 'WAITING'; readonly waitReason: 'user_input' | 'policy_review' | null } {
  if (state === 'QUEUED') return { state: 'QUEUED', waitReason: null }
  return {
    state: 'WAITING',
    waitReason: state === 'WAITING_REVIEW' ? 'policy_review' : 'user_input'
  }
}

function sqlPageLimit(window: StorePageWindow | undefined): number {
  if (window === undefined) return -1
  if (!Number.isSafeInteger(window.limit) || window.limit < 1 || window.limit > 500) {
    throw lensError('SCHEMA_INVALID', 'The Store page limit is invalid.', 400)
  }
  return window.limit + 1
}

function assertPageRevision(revision: string, window: StorePageWindow | undefined): void {
  if (window?.expectedCollectionRevision !== undefined
    && window.expectedCollectionRevision !== revision) {
    throw lensError('PAGE_REVISION_CONFLICT', 'The paged collection changed.', 409)
  }
}

function pairCursor(
  value: StoreCursorKey | undefined,
  firstType: 'string' | 'number',
  secondType: 'string' | 'number'
): readonly [string | number, string | number] | null {
  if (value === undefined) return null
  if (value.length !== 2 || typeof value[0] !== firstType || typeof value[1] !== secondType) {
    throw lensError('PAGE_CURSOR_INVALID', 'The page cursor key is invalid.', 400)
  }
  return [value[0], value[1]] as readonly [string | number, string | number]
}

function projectionDecisionCursor(
  value: StoreCursorKey | undefined
): readonly [string, string, string, string] | null {
  if (value === undefined) return null
  if (value.length !== 4 || !value.every((part) => typeof part === 'string')) {
    throw lensError('PAGE_CURSOR_INVALID', 'The page cursor key is invalid.', 400)
  }
  return [value[0] as string, value[1] as string, value[2] as string, value[3] as string]
}

function runCallCursor(
  value: StoreCursorKey | undefined
): readonly [number, number, string] | null {
  if (value === undefined) return null
  if (value.length !== 3 || typeof value[0] !== 'number'
    || typeof value[1] !== 'number' || typeof value[2] !== 'string') {
    throw lensError('PAGE_CURSOR_INVALID', 'The page cursor key is invalid.', 400)
  }
  return [value[0], value[1], value[2]]
}

function finishWindowedPage<T>(
  rows: readonly Row[],
  revision: string,
  window: StorePageWindow | undefined,
  map: (row: Row) => T
): StoreWindowedPage<T> {
  const hasMore = window !== undefined && rows.length > window.limit
  const selected = hasMore ? rows.slice(0, window.limit) : rows
  return {
    items: selected.map(map),
    next_cursor: null,
    collection_revision: revision,
    has_more: hasMore
  }
}

function preparationFromRow(row: Row): AttemptPreparation {
  return {
    sourceDigest: stringField(row, 'source_digest'),
    profileId: stringField(row, 'profile_id'),
    profileVersion: numberField(row, 'profile_version'),
    profileDigest: stringField(row, 'profile_digest'),
    providerRequestDigest: stringField(row, 'provider_request_digest'),
    preparationDigest: stringField(row, 'preparation_digest'),
    metadata: parseJsonValue(stringField(row, 'preparation_metadata_json')) as Readonly<Record<string, unknown>>,
    ...(nullableField(row, 'tool_order_digest') === null
      ? {}
      : { toolOrderDigest: stringField(row, 'tool_order_digest') })
  }
}

function utf8Prefix(value: string, maximumBytes: number): string {
  let result = ''
  let bytes = 0
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character)
    if (bytes + characterBytes > maximumBytes) break
    result += character
    bytes += characterBytes
  }
  return result
}

function utf8Suffix(value: string, maximumBytes: number): string {
  const result: string[] = []
  let bytes = 0
  const characters = Array.from(value)
  for (let index = characters.length - 1; index >= 0; index -= 1) {
    const character = characters[index]
    if (character === undefined) continue
    const characterBytes = Buffer.byteLength(character)
    if (bytes + characterBytes > maximumBytes) break
    result.unshift(character)
    bytes += characterBytes
  }
  return result.join('')
}

function compareCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function parseJsonValue(value: string): unknown {
  const parsed: unknown = JSON.parse(value)
  return parsed
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : null
}

function policyApprovalPrompt(call: Row): Readonly<Record<string, unknown>> {
  const requested = stringField(call, 'requested_capability')
  const argumentsValue = nullableField(call, 'arguments_json') === null
    ? null
    : parseJsonValue(stringField(call, 'arguments_json'))
  return {
    version: 'user-question-v1',
    kind: 'policy_approval',
    question: `Approve the capability call ${requested}?`,
    options: [
      { label: 'Approve', value: 'approve' },
      { label: 'Reject', value: 'reject' }
    ],
    allowFreeform: false,
    multiSelect: false,
    capability_id: nullableField(call, 'capability_id'),
    arguments: argumentsValue
  }
}

function policyDecision(answer: unknown): 'approve' | 'reject' | null {
  const record = asRecord(answer)
  const value = record === null ? answer : record.decision
  return value === 'approve' || value === 'reject' ? value : null
}

function validateUserAnswer(prompt: Readonly<Record<string, unknown>> | null, answer: unknown): void {
  if (answer === null || answer === undefined) {
    throw lensError('USER_INPUT_INVALID', 'A user answer is required.', 422)
  }
  const options = prompt?.options
  const optionValues = Array.isArray(options)
    ? options.flatMap((option) => {
        const record = asRecord(option)
        return typeof record?.value === 'string' ? [record.value] : []
      })
    : []
  const multiSelect = prompt?.multiSelect === true
  const allowFreeform = prompt?.allowFreeform !== false
  const answers = Array.isArray(answer) ? answer : [answer]
  if (Array.isArray(answer) && !multiSelect) {
    throw lensError('USER_INPUT_INVALID', 'This question accepts one answer.', 422)
  }
  if (answers.length === 0 || answers.some((value) => value === null || value === undefined)) {
    throw lensError('USER_INPUT_INVALID', 'The user answer is empty.', 422)
  }
  if (!allowFreeform && optionValues.length > 0 && answers.some(
    (value) => typeof value !== 'string' || !optionValues.includes(value)
  )) {
    throw lensError('USER_INPUT_INVALID', 'The user answer is not one of the available options.', 422)
  }
}

function mcpInputResponses(
  prompt: Readonly<Record<string, unknown>>,
  continuation: Readonly<Record<string, unknown>>,
  answer: unknown
): Readonly<Record<string, unknown>> {
  const answerRecord = asRecord(answer)
  const wrapped = answerRecord?.input_responses ?? answerRecord?.inputResponses
  const responses = asRecord(wrapped ?? answer)
  if (responses === null) {
    throw lensError('USER_INPUT_INVALID', 'MCP input responses must be an object.', 422)
  }
  const previous = asRecord(continuation.inputResponses) ?? {}
  const requests = asRecord(prompt.input_requests)
  const requestKeys = requests === null ? [] : Object.keys(requests)
  const currentKeys = new Set(requestKeys)
  const merged: Record<string, unknown> = { ...previous }
  for (const key of Object.keys(responses)) {
    if (!currentKeys.has(key)) continue
    merged[key] = responses[key]
  }
  for (const key of requestKeys) {
    if (!Object.prototype.hasOwnProperty.call(merged, key)) {
      throw lensError('USER_INPUT_INVALID', 'A response is missing for an MCP input request.', 422)
    }
    validateMcpInputResponse(requests?.[key], merged[key])
  }
  return merged
}

function prepareMcpAnswer(
  prompt: Readonly<Record<string, unknown>>,
  continuation: Readonly<Record<string, unknown>> | null,
  answer: unknown
): Readonly<Record<string, unknown>> {
  if (continuation === null || continuation.version !== 'mcp-input-state-v1') {
    throw lensError('CALL_STATE_CONFLICT', 'The MCP continuation state is missing.', 409)
  }
  return mcpInputResponses(prompt, continuation, answer)
}

function validateMcpInputResponse(request: unknown, value: unknown): void {
  const requestRecord = asRecord(request)
  const params = requestRecord === null ? null : asRecord(requestRecord.params)
  const response = asRecord(value)
  const action = response?.action
  if (response === null || (action !== 'accept' && action !== 'decline' && action !== 'cancel')) {
    throw lensError('USER_INPUT_INVALID', 'An MCP input response action is invalid.', 422)
  }
  if (params?.mode === 'url' && Object.prototype.hasOwnProperty.call(response, 'content')) {
    throw lensError('USER_INPUT_INVALID', 'URL elicitation responses must not include content.', 422)
  }
  if (params?.mode !== 'url') {
    const hasContent = Object.prototype.hasOwnProperty.call(response, 'content')
    if (action === 'accept' && !hasContent) {
      throw lensError('USER_INPUT_INVALID', 'An accepted MCP form response must include content.', 422)
    }
    if (hasContent && !isMcpContent(response.content)) {
      throw lensError('USER_INPUT_INVALID', 'An MCP elicitation response content value is invalid.', 422)
    }
    if (hasContent) {
      const requestedSchema = params?.requestedSchema
      try {
        const validate = compileJsonSchema(requestedSchema)
        if (!validate(response.content)) {
          throw lensError('USER_INPUT_INVALID', 'MCP form response content does not match the requested schema.', 422)
        }
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'USER_INPUT_INVALID') throw error
        throw lensError('USER_INPUT_INVALID', 'The MCP form response schema is invalid.', 422, { cause: error })
      }
    }
  }
}

function isMcpContent(value: unknown): value is Readonly<Record<string, unknown>> {
  const record = asRecord(value)
  if (record === null) return false
  return Object.values(record).every((item) => {
    if (typeof item === 'string' || typeof item === 'boolean') return true
    if (typeof item === 'number') return Number.isFinite(item)
    return Array.isArray(item) && item.every((entry) => typeof entry === 'string')
  })
}

function agentPlanDocument(row: Row): Row {
  return {
    agent_id: stringField(row, 'agent_id'),
    plan: parseJsonValue(stringField(row, 'plan_json')),
    explanation: nullableField(row, 'explanation'),
    revision: numberField(row, 'revision'),
    updated_at: stringField(row, 'updated_at')
  }
}

function waitForSignal(signal: AbortSignal, timeoutMs: number): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal.aborted) {
      rejectPromise(new DOMException('The wait was cancelled.', 'AbortError'))
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolvePromise()
    }, timeoutMs)
    const onAbort = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      rejectPromise(new DOMException('The wait was cancelled.', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function parseOptionalJsonRecord(value: string | null): Readonly<Record<string, unknown>> | null {
  if (value === null) return null
  const parsed = parseJsonValue(value)
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    ? parsed as Readonly<Record<string, unknown>>
    : null
}

function frontendRequestConflictCode(route: string):
  'SESSION_REQUEST_KEY_CONFLICT' | 'MESSAGE_REQUEST_KEY_CONFLICT' {
  return route === '/api/v1/tasks/:task_id/sessions'
    ? 'SESSION_REQUEST_KEY_CONFLICT'
    : 'MESSAGE_REQUEST_KEY_CONFLICT'
}

function concurrencyConflict(left: ConcurrencyAnalysis, right: ConcurrencyAnalysis): boolean {
  return left.claims.some((a) => right.claims.some((b) => {
    if (a.key !== b.key) return false
    return a.access === 'exclusive' || b.access === 'exclusive' || a.access === 'write' || b.access === 'write'
  }))
}
