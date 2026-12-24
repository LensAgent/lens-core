import type { Observability } from '../runtime/observability.js'
import { fail, type EntityRef, type Json, type ModelMessage, type ModelResponse, type Page } from '../core/domain.js'
import type { EventBus } from '../runtime/events.js'
import type { AutoReviewResult, ReviewContext } from '../contracts/review.js'
import type { RunAuthority } from '../contracts/authorization.js'
import type { Sqlite } from './database.js'
import type { EventLog } from './event-log.js'
import { doc } from './row-codec.js'
import { StoreKernel } from './store-kernel.js'
import { ProjectRepo } from './repos/project-repo.js'
import { SessionRepo } from './repos/session-repo.js'
import { MessageContextRepo } from './repos/message-context-repo.js'
import { ExecutionRepo } from './repos/execution-repo.js'
import type {
  AgentCreate,
  AgentDelivery,
  CleanupIdentity,
  Document,
  IdleCompactionCandidate,
  IngressCommand,
  PageOptions,
  ScopedCleanupIdentity,
  StorageMaintenanceOptions
} from './types.js'

export type {
  CleanupIdentity,
  Document,
  IdleCompactionCandidate,
  IngressCommand,
  ScopedCleanupIdentity,
  StorageMaintenanceOptions
}

export class Store {
  readonly #kernel: StoreKernel
  readonly #projects: ProjectRepo
  readonly #sessions: SessionRepo
  readonly #context: MessageContextRepo
  readonly #execution: ExecutionRepo

  constructor(database: Sqlite, events: EventBus, eventLog?: EventLog, readonly observability?: Observability, storage: StorageMaintenanceOptions = {}) {
    this.#kernel = new StoreKernel(database, events, eventLog, observability, storage)
    this.#projects = new ProjectRepo(this.#kernel)
    this.#sessions = new SessionRepo(this.#kernel)
    this.#context = new MessageContextRepo(this.#kernel)
    this.#execution = new ExecutionRepo(this.#kernel)
  }

  programState(projectId: string, agentId: string): Map<string, string> {
    this.#kernel.ownedAgent(agentId, projectId)
    let state = this.#kernel.programStates.get(agentId)
    if (!state) {
      state = new Map()
      this.#kernel.programStates.set(agentId, state)
    }
    return state
  }

  /** Publish a group of synchronous mutations as one revision. */
  commitBatch(projectId: string, command: () => readonly string[]): readonly string[] { return this.#kernel.commitBatch(projectId, command) }
  close(): Promise<void> { return this.#kernel.close() }
  storageMaintenanceStatus(): Document { return this.#kernel.temperature.status() }
  maintainStorage(): Promise<{ cooled: number; warmed: number }> { return this.#kernel.temperature.maintain() }
  instance(): Document { return doc(this.#kernel.one('SELECT * FROM instance WHERE id = 1')) }
  stateRevision(): number { return this.#kernel.stateRevision() }
  ingressReplay(input: IngressCommand): Document | null { return this.#kernel.ingressReplay(input) }

  async flushEventLog(): Promise<void> {
    try { await this.#kernel.eventLog?.flush() }
    catch { fail('EVENT_LOG_UNAVAILABLE', 503, 'The Event Log snapshot could not be written.') }
  }

  // --- Projects, Catalogs, Workspaces, Tasks & Retention ---
  listProjects(options: PageOptions, archive: 'active' | 'archived' | 'all' = 'active', allowedProjectIds?: readonly string[]): Page<Document> { return this.#projects.listProjects(options, archive, allowedProjectIds) }
  defaultProject(): Document | null { return this.#projects.defaultProject() }
  getProject(projectId: string): Document { return this.#kernel.getProject(projectId) }
  getProviderModelCatalog(providerId: string): Document | null { return this.#projects.getProviderModelCatalog(providerId) }
  saveProviderModelCatalog(projectId: string, providerId: string, adapter: string, configDigest: string, modelIds: readonly string[], expectedRevision: number | null): Document { return this.#projects.saveProviderModelCatalog(projectId, providerId, adapter, configDigest, modelIds, expectedRevision) }
  getCommunityModelCatalog(providerId: string): Document | null { return this.#projects.getCommunityModelCatalog(providerId) }
  saveCommunityModelCatalog(projectId: string, providerId: string, sourceProviderId: string, configDigest: string, models: readonly { readonly model_id: string; readonly context_window_tokens: number; readonly source_updated_at: string | null }[], expectedRevision: number | null): Document { return this.#projects.saveCommunityModelCatalog(projectId, providerId, sourceProviderId, configDigest, models, expectedRevision) }
  createProject(name: string, paths: readonly string[], executorId = 'remote'): Document { return this.#projects.createProject(name, paths, executorId) }
  updateProject(projectId: string, expectedRevision: number, name: string, maxSubagentDepth?: number): Document { return this.#projects.updateProject(projectId, expectedRevision, name, maxSubagentDepth) }
  assertSubagentDepth(projectId: string, parentAgentId: string): void { this.#kernel.assertSubagentDepth(projectId, parentAgentId) }
  disabledSkills(projectId: string): readonly string[] { return this.#projects.disabledSkills(projectId) }
  isSkillDisabled(projectId: string, capabilityId: string): boolean { return this.#kernel.isSkillDisabled(projectId, capabilityId) }
  assertSkillEnabled(projectId: string, capabilityId: string): void { this.#kernel.assertSkillEnabled(projectId, capabilityId) }
  replaceDisabledSkills(projectId: string, expectedRevision: number, capabilityIds: readonly string[]): Document { return this.#projects.replaceDisabledSkills(projectId, expectedRevision, capabilityIds) }
  archiveProject(projectId: string, expectedRevision: number, archived: boolean): Document { return this.#projects.archiveProject(projectId, expectedRevision, archived) }
  listWorkspaces(projectId: string): readonly Document[] { return this.#kernel.listWorkspaces(projectId) }
  projectWorkspacePaths(projectId: string, workspaceId: string): readonly string[] { return this.#kernel.projectWorkspacePaths(projectId, workspaceId) }
  defaultWorkspace(projectId: string): Document { return this.#kernel.defaultWorkspace(projectId) }
  getWorkspace(projectId: string, workspaceId: string): Document { return this.#kernel.getWorkspace(projectId, workspaceId) }
  createWorkspace(projectId: string, name: string, paths: readonly string[], makeDefault: boolean, executorId = 'remote'): Document { return this.#projects.createWorkspace(projectId, name, paths, makeDefault, executorId) }
  updateWorkspace(projectId: string, workspaceId: string, expectedRevision: number, name: string, paths: readonly string[], makeDefault: boolean): Document { return this.#projects.updateWorkspace(projectId, workspaceId, expectedRevision, name, paths, makeDefault) }
  deleteWorkspace(projectId: string, workspaceId: string, expectedRevision: number): void { this.#projects.deleteWorkspace(projectId, workspaceId, expectedRevision) }
  workspaceOwner(workspaceId: string): { readonly projectId: string } { return this.#projects.workspaceOwner(workspaceId) }
  listTasks(projectId: string, options: PageOptions, archived = false): Page<Document> { return this.#projects.listTasks(projectId, options, archived) }
  getTask(projectId: string, taskId: string): Document { return this.#kernel.getTask(projectId, taskId) }
  projectDetail(projectId: string): Document { return this.#projects.projectDetail(projectId) }
  taskDetail(projectId: string, taskId: string): Document { return this.#projects.taskDetail(projectId, taskId) }
  createTask(projectId: string, title: string): Document { return this.#projects.createTask(projectId, title) }
  updateTask(projectId: string, taskId: string, expectedRevision: number, title: string): Document { return this.#projects.updateTask(projectId, taskId, expectedRevision, title) }
  archiveTask(projectId: string, taskId: string, expectedRevision: number, archived: boolean): Document { return this.#projects.archiveTask(projectId, taskId, expectedRevision, archived) }
  deleteTask(projectId: string, taskId: string, expectedRevision: number, executorStateId: CleanupIdentity): Document { return this.#projects.deleteTask(projectId, taskId, expectedRevision, executorStateId) }
  purgeArchived(projectId: string, before: string, executorStateId: CleanupIdentity): Document { return this.#projects.purgeArchived(projectId, before, executorStateId) }
  pendingPurges(projectId: string): readonly Document[] { return this.#projects.pendingPurges(projectId) }
  completePurge(projectId: string, cleanupId: string): void { this.#projects.completePurge(projectId, cleanupId) }
  artifactPathReferenced(relativePath: string): boolean { return this.#projects.artifactPathReferenced(relativePath) }
  snapshot(projectId: string, maxEntities: number): Document { return this.#projects.snapshot(projectId, maxEntities) }

  // --- Sessions, Agents, Side Questions, Idle Compaction & Capabilities ---
  listSessions(projectId: string, taskId: string, options: PageOptions, archived = false): Page<Document> { return this.#sessions.listSessions(projectId, taskId, options, archived) }
  listHarnessSessions(authorization?: RunAuthority): Document { return this.#sessions.listHarnessSessions(authorization) }
  listSessionAgents(projectId: string, sourceAgentId: string, sessionId?: string, authorization?: RunAuthority): Document { return this.#sessions.listSessionAgents(projectId, sourceAgentId, sessionId, authorization) }
  getSession(projectId: string, sessionId: string): Document { return this.#kernel.getSession(projectId, sessionId) }
  sessionDetail(projectId: string, sessionId: string): Document { return this.#sessions.sessionDetail(projectId, sessionId) }
  agentDetail(projectId: string, agentId: string): Document { return this.#sessions.agentDetail(projectId, agentId) }
  idleCompactionStatus(projectId: string, agentId: string): Document { return this.#sessions.idleCompactionStatus(projectId, agentId) }
  setIdleCompaction(projectId: string, agentId: string, enabled: boolean, expectedRevision: number, authorization: RunAuthority | undefined): Document { return this.#sessions.setIdleCompaction(projectId, agentId, enabled, expectedRevision, authorization) }
  idleCompactionCandidates(before: string, afterAgentId: string, limit: number): readonly IdleCompactionCandidate[] { return this.#sessions.idleCompactionCandidates(before, afterAgentId, limit) }
  claimIdleCompaction(projectId: string, agentId: string, contextRevision: number, agentRevision: number, settingsRevision: number, before: string): Document { return this.#sessions.claimIdleCompaction(projectId, agentId, contextRevision, agentRevision, settingsRevision, before) }
  assertIdleCompactionClaim(projectId: string, agentId: string, revision: number, contextRevision: number, agentRevision: number): void { this.#sessions.assertIdleCompactionClaim(projectId, agentId, revision, contextRevision, agentRevision) }
  finishIdleCompaction(projectId: string, agentId: string, revision: number, state: 'succeeded' | 'failed' | 'superseded', errorCode: string | null, attemptId: string | null): void { this.#sessions.finishIdleCompaction(projectId, agentId, revision, state, errorCode, attemptId) }
  rejectIdleCompactionAuthority(projectId: string, agentId: string, revision: number, errorCode: string): void { this.#sessions.rejectIdleCompactionAuthority(projectId, agentId, revision, errorCode) }
  failIdleCompactionBeforeDispatch(projectId: string, agentId: string, revision: number, errorCode: string): void { this.#sessions.failIdleCompactionBeforeDispatch(projectId, agentId, revision, errorCode) }
  createSession(projectId: string, taskId: string, title: string, ingress?: IngressCommand): Document { return this.#sessions.createSession(projectId, taskId, title, ingress) }
  createSessionWithAgent(projectId: string, input: Parameters<SessionRepo['createSessionWithAgent']>[1]): Document { return this.#sessions.createSessionWithAgent(projectId, input) }
  createSideQuestion(projectId: string, sourceAgentId: string, question: string, ingress: IngressCommand): Document { return this.#sessions.createSideQuestion(projectId, sourceAgentId, question, ingress) }
  isSideQuestion(projectId: string, agentId: string): boolean { return this.#kernel.isSideQuestion(projectId, agentId) }
  listSideQuestions(projectId: string, sourceAgentId: string): Document { return this.#sessions.listSideQuestions(projectId, sourceAgentId) }
  getSideQuestion(projectId: string, sourceAgentId: string, agentId: string): Document { return this.#sessions.getSideQuestion(projectId, sourceAgentId, agentId) }
  includeSideQuestion(projectId: string, sourceAgentId: string, agentId: string, ingress: IngressCommand): Document { return this.#sessions.includeSideQuestion(projectId, sourceAgentId, agentId, ingress) }
  updateSession(projectId: string, sessionId: string, expectedRevision: number, title: string): Document { return this.#sessions.updateSession(projectId, sessionId, expectedRevision, title) }
  archiveSession(projectId: string, sessionId: string, expectedRevision: number, archived: boolean): Document { return this.#sessions.archiveSession(projectId, sessionId, expectedRevision, archived) }
  sessionSnapshot(projectId: string, sessionId: string): Document { return this.#sessions.sessionSnapshot(projectId, sessionId) }
  sessionTimeline(projectId: string, sessionId: string, options: PageOptions): Page<Document> { return this.#sessions.sessionTimeline(projectId, sessionId, options) }
  listAgents(projectId: string, field: 'task_id' | 'session_id', ownerId: string): readonly Document[] { return this.#sessions.listAgents(projectId, field, ownerId) }
  getAgent(projectId: string, agentId: string): Document { return this.#kernel.getAgent(projectId, agentId) }
  createAgent(projectId: string, input: AgentCreate): Document { return this.#sessions.createAgent(projectId, input) }
  createSubagent(projectId: string, parentAgentId: string, input: Parameters<SessionRepo['createSubagent']>[2]): Document { return this.#sessions.createSubagent(projectId, parentAgentId, input) }
  updateAgent(projectId: string, agentId: string, expectedRevision: number, input: { readonly name: string; readonly model: string; readonly modelReasoningEffort: string; readonly policyPreset: string }): Document { return this.#sessions.updateAgent(projectId, agentId, expectedRevision, input) }
  setAgentState(projectId: string, agentId: string, state: string): Document { return this.#sessions.setAgentState(projectId, agentId, state) }
  listCapabilities(projectId: string, agentId: string): readonly Document[] { return this.#kernel.listCapabilities(projectId, agentId) }
  activeAttemptCapabilities(projectId: string, agentId: string): { readonly attemptId: string; readonly capabilityIds: readonly string[] } | null { return this.#sessions.activeAttemptCapabilities(projectId, agentId) }
  skillSnapshotDigests(projectId: string): readonly Document[] { return this.#sessions.skillSnapshotDigests(projectId) }
  getCapabilityAssignment(projectId: string, agentId: string, capabilityId: string): Document { return this.#sessions.getCapabilityAssignment(projectId, agentId, capabilityId) }
  replaceCapabilities(projectId: string, agentId: string, capabilities: Readonly<Record<string, string>>, loadedCapabilities: readonly string[]): readonly Document[] { return this.#sessions.replaceCapabilities(projectId, agentId, capabilities, loadedCapabilities) }
  setCapabilityLoaded(projectId: string, agentId: string, capabilityId: string, loaded: boolean): readonly Document[] { return this.#sessions.setCapabilityLoaded(projectId, agentId, capabilityId, loaded) }
  loadCapabilities(projectId: string, agentId: string, capabilities: Readonly<Record<string, string>>): readonly Document[] { return this.#sessions.loadCapabilities(projectId, agentId, capabilities) }

  // --- Messages, Pending, Context, Overrides, Todos, History & Artifacts ---
  getMessage(projectId: string, messageId: string): Document { return this.#kernel.getMessage(projectId, messageId) }
  enqueueMessage(projectId: string, agentId: string, content: string, sourceAgentId?: string, ingress?: IngressCommand): { readonly message: Document; readonly pending: Document; readonly run: Document } { return this.#context.enqueueMessage(projectId, agentId, content, sourceAgentId, ingress) }
  enqueueSubagentMessage(projectId: string, parentAgentId: string, targetAgentId: string, content: string, ingress: IngressCommand): Document { return this.#context.enqueueSubagentMessage(projectId, parentAgentId, targetAgentId, content, ingress) }
  sendAgentMessages(projectId: string, sourceAgentId: string, agentIds: readonly string[], content: string, authorization?: RunAuthority): { readonly deliveries: readonly AgentDelivery[] } { return this.#context.sendAgentMessages(projectId, sourceAgentId, agentIds, content, authorization) }
  waitForEvents<T>(projectIds: readonly string[], read: () => T | undefined, signal: AbortSignal, waitMs?: number): Promise<T | undefined> { return this.#context.waitForEvents(projectIds, read, signal, waitMs) }
  waitForAgents(projectId: string, sourceAgentId: string, input: Parameters<MessageContextRepo['waitForAgents']>[2], signal: AbortSignal, authorization?: RunAuthority): Promise<Document> { return this.#context.waitForAgents(projectId, sourceAgentId, input, signal, authorization) }
  listPending(projectId: string, agentId: string, options: PageOptions): Page<Document> { return this.#context.listPending(projectId, agentId, options) }
  getPending(projectId: string, pendingId: string): Document { return this.#context.getPending(projectId, pendingId) }
  updatePending(projectId: string, pendingId: string, expectedRevision: number, content: string): Document { return this.#context.updatePending(projectId, pendingId, expectedRevision, content) }
  deletePending(projectId: string, pendingId: string, expectedRevision: number): void { this.#context.deletePending(projectId, pendingId, expectedRevision) }
  reorderPending(projectId: string, agentId: string, ids: readonly string[]): readonly Document[] { return this.#context.reorderPending(projectId, agentId, ids) }
  findArtifact(projectId: string, sha256: string, name: string, mediaType: string): Document | undefined { return this.#context.findArtifact(projectId, sha256, name, mediaType) }
  createArtifact(projectId: string, input: Parameters<MessageContextRepo['createArtifact']>[1]): Document { return this.#context.createArtifact(projectId, input) }
  getArtifact(projectId: string, artifactId: string): Document { return this.#kernel.getArtifact(projectId, artifactId) }
  getAgentArtifact(projectId: string, agentId: string, artifactId: string): Document { return this.#context.getAgentArtifact(projectId, agentId, artifactId) }
  visibleResultOrigin(projectId: string, resultId: string): string | undefined { return this.#context.visibleResultOrigin(projectId, resultId) }
  readHistoryItem(projectId: string, agentId: string, contextId: string): Document { return this.#context.readHistoryItem(projectId, agentId, contextId) }
  searchHistory(projectId: string, agentId: string, query: string, after: number, limit: number, scope?: Parameters<MessageContextRepo['searchHistory']>[5]): Document { return this.#context.searchHistory(projectId, agentId, query, after, limit, scope) }
  listArtifacts(projectId: string, options: PageOptions): Page<Document> { return this.#context.listArtifacts(projectId, options) }
  listContext(projectId: string, agentId: string, options: PageOptions, direction: 'forward' | 'backward' = 'forward'): Page<Document> { return this.#context.listContext(projectId, agentId, options, direction) }
  contextSource(projectId: string, agentId: string, completedOnly = false): ReturnType<MessageContextRepo['contextSource']> { return this.#context.contextSource(projectId, agentId, completedOnly) }
  workingContext(projectId: string, agentId: string): Document { return this.#context.workingContext(projectId, agentId) }
  saveWorkingContext(projectId: string, agentId: string, sourceRevision: number, edits: readonly { readonly id: string; readonly content: string }[], messages: Json, prefixes: Json, requestFrame: Json): void { this.#context.saveWorkingContext(projectId, agentId, sourceRevision, edits, messages, prefixes, requestFrame) }
  compactionSources(projectId: string, contextItemId: string): Document { return this.#context.compactionSources(projectId, contextItemId) }
  getTodo(projectId: string, agentId: string): Document | null { return this.#kernel.getTodo(projectId, agentId) }
  updateTodo(projectId: string, agentId: string, items: Json): Document { return this.#context.updateTodo(projectId, agentId, items) }
  appendRuntimeContext(projectId: string, agentId: string, content: string, blocks: Json, expectedRevision: number, shellScope: string | null): void { this.#context.appendRuntimeContext(projectId, agentId, content, blocks, expectedRevision, shellScope) }
  syncTodoReminder(projectId: string, agentId: string): void { this.#context.syncTodoReminder(projectId, agentId) }
  syncSkillInstructions(projectId: string, agentId: string, skills: readonly { readonly capabilityId: string; readonly instructions: string }[]): void { this.#context.syncSkillInstructions(projectId, agentId, skills) }
  getContextItem(projectId: string, contextItemId: string): Document { return this.#kernel.getContextItem(projectId, contextItemId) }
  updateContextItem(projectId: string, contextItemId: string, expectedRevision: number, content: string): Document { return this.#context.updateContextItem(projectId, contextItemId, expectedRevision, content) }
  setContextVisibility(projectId: string, agentId: string, turnGroupIds: readonly string[], visible: boolean, expectedContextRevision: number): readonly Document[] { return this.#context.setContextVisibility(projectId, agentId, turnGroupIds, visible, expectedContextRevision) }
  reorderContext(projectId: string, agentId: string, turnGroupIds: readonly string[], expectedContextRevision: number): readonly Document[] { return this.#context.reorderContext(projectId, agentId, turnGroupIds, expectedContextRevision) }
  listOverrides(projectId: string, agentId: string, options: PageOptions): Page<Document> { return this.#context.listOverrides(projectId, agentId, options) }
  getOverride(projectId: string, overrideId: string): Document { return this.#context.getOverride(projectId, overrideId) }
  createOverride(projectId: string, agentId: string, targetKind: string, targetId: string, instructions: string, expectedContextRevision?: number): Document { return this.#context.createOverride(projectId, agentId, targetKind, targetId, instructions, expectedContextRevision) }
  updateOverride(projectId: string, overrideId: string, expectedRevision: number, instructions: string): Document { return this.#context.updateOverride(projectId, overrideId, expectedRevision, instructions) }
  deleteOverride(projectId: string, overrideId: string, expectedRevision: number): void { this.#context.deleteOverride(projectId, overrideId, expectedRevision) }
  listTurnGroups(projectId: string, agentId: string, options: PageOptions): Page<Document> { return this.#context.listTurnGroups(projectId, agentId, options) }
  turnSideEffects(projectId: string, agentId: string, turnGroupId: string, options: PageOptions): Document { return this.#context.turnSideEffects(projectId, agentId, turnGroupId, options) }
  listProjectionDecisions(projectId: string, agentId: string, options: PageOptions): Page<Document> { return this.#context.listProjectionDecisions(projectId, agentId, options) }
  resetProjection(projectId: string, agentId: string, expectedContextRevision: number, stages?: readonly string[]): Document { return this.#context.resetProjection(projectId, agentId, expectedContextRevision, stages) }
  appendProjectionDecision(projectId: string, agentId: string, attemptId: string | null, stage: string, sourceTokens: number, projectedTokens: number, details: Json): Document { return this.#context.appendProjectionDecision(projectId, agentId, attemptId, stage, sourceTokens, projectedTokens, details) }
  compactContext(projectId: string, agentId: string, summary: string, coveredItemIds: readonly string[], expectedContextRevision: number, focus?: string, expectedAgentRevision?: number): Document { return this.#context.compactContext(projectId, agentId, summary, coveredItemIds, expectedContextRevision, focus, expectedAgentRevision) }
  forkContext(projectId: string, sourceAgentId: string, targetAgentId: string, throughOrdinal: number): readonly Document[] { return this.#context.forkContext(projectId, sourceAgentId, targetAgentId, throughOrdinal) }
  createContextFork(projectId: string, sourceAgentId: string, input: Parameters<MessageContextRepo['createContextFork']>[2]): Document { return this.#context.createContextFork(projectId, sourceAgentId, input) }

  // --- Runs, Steps, Attempts, Calls, Results, Recovery & Maintenance ---
  recover(): readonly EntityRef[] { return this.#execution.recover() }
  listRuns(projectId: string, agentId: string, options: PageOptions): Page<Document> { return this.#execution.listRuns(projectId, agentId, options) }
  runDetail(projectId: string, runId: string): Document { return this.#execution.runDetail(projectId, runId) }
  getRun(projectId: string, runId: string): Document { return this.#kernel.getRun(projectId, runId) }
  runAuthority(projectId: string, runId: string): RunAuthority | undefined { return this.#kernel.runAuthority(projectId, runId) }
  stepAuthority(projectId: string, stepId: string): RunAuthority | undefined { return this.#kernel.stepAuthority(projectId, stepId) }
  activeRunAuthority(projectId: string, agentId: string): RunAuthority | undefined { return this.#kernel.activeRunAuthority(projectId, agentId) }
  inheritAgentAuthority(projectId: string, agentId: string, authorization?: RunAuthority): RunAuthority | undefined { return this.#kernel.inheritAgentAuthority(projectId, agentId, authorization) }
  rejectReadyRun(projectId: string, runId: string, errorCode: string, message: string): void { this.#execution.rejectReadyRun(projectId, runId, errorCode, message) }
  callAuthority(projectId: string, callId: string): RunAuthority | undefined { return this.#kernel.callAuthority(projectId, callId) }
  authorityTargets(clientId: string): ReturnType<ExecutionRepo['authorityTargets']> { return this.#execution.authorityTargets(clientId) }
  getRunGoal(projectId: string, runId: string): Document { return this.#execution.getRunGoal(projectId, runId) }
  retryAgent(projectId: string, agentId: string, authorization?: RunAuthority, expected?: { id: string; revision: number }): Document { return this.#execution.retryAgent(projectId, agentId, authorization, expected) }
  claimRun(projectId: string, agentId: string): ReturnType<ExecutionRepo['claimRun']> { return this.#execution.claimRun(projectId, agentId) }
  consumePending(projectId: string, pendingId: string): void { this.#execution.consumePending(projectId, pendingId) }
  restorePending(projectId: string, pending: Document): Document { return this.#execution.restorePending(projectId, pending) }
  consumePendingForStep(projectId: string, stepId: string): readonly Document[] { return this.#execution.consumePendingForStep(projectId, stepId) }
  getStep(projectId: string, stepId: string): Document { return this.#kernel.getStep(projectId, stepId) }
  listSteps(projectId: string, runId: string, options: PageOptions): Page<Document> { return this.#execution.listSteps(projectId, runId, options) }
  createAttempt(projectId: string, input: Parameters<ExecutionRepo['createAttempt']>[1]): Document { return this.#execution.createAttempt(projectId, input) }
  getAttempt(projectId: string, attemptId: string): Document { return this.#kernel.getAttempt(projectId, attemptId) }
  listAttempts(projectId: string, field: 'agent_id' | 'step_id', ownerId: string, options: PageOptions): Page<Document> { return this.#execution.listAttempts(projectId, field, ownerId, options) }
  latestModelAttempt(projectId: string, agentId: string, kind?: 'agent' | 'compaction', model?: string): Document | null { return this.#execution.latestModelAttempt(projectId, agentId, kind, model) }
  modelAttemptInputs(projectId: string, agentId: string, model: string): { readonly request: Json; readonly preparation: Json } { return this.#execution.modelAttemptInputs(projectId, agentId, model) }
  cacheUsage(projectId: string, agentId: string): Document { return this.#execution.cacheUsage(projectId, agentId) }
  transitionAttempt(projectId: string, attemptId: string, from: string, to: string, outcome: string | null = null, usage: Json | null = null, errorCode: string | null = null, observation: Json | null = null): Document { return this.#execution.transitionAttempt(projectId, attemptId, from, to, outcome, usage, errorCode, observation) }
  recordToolOrdinal(projectId: string, attemptId: string, ordinal: number, providerToolId: string | null, complete: boolean): void { this.#execution.recordToolOrdinal(projectId, attemptId, ordinal, providerToolId, complete) }
  detachCall(projectId: string, callId: string): Document { return this.#execution.detachCall(projectId, callId) }
  isBackground(projectId: string, call: Document): boolean { return this.#kernel.isBackground(projectId, call) }
  terminalById(projectId: string, agentId: string, workspaceId: string, terminalId: string): Document | undefined { return this.#execution.terminalById(projectId, agentId, workspaceId, terminalId) }
  terminalArchiveTarget(projectId: string, agentId: string, callId: string): Document | undefined { return this.#execution.terminalArchiveTarget(projectId, agentId, callId) }
  markArchivedTerminalRead(projectId: string, agentId: string, callId: string, start: number, end: number): void { this.#execution.markArchivedTerminalRead(projectId, agentId, callId, start, end) }
  archiveTerminal(projectId: string, agentId: string, callId: string, summary: Document, artifacts: readonly string[]): boolean { return this.#execution.archiveTerminal(projectId, agentId, callId, summary, artifacts) }
  deliverCallEvents(projectId: string, agentId: string): void { this.#kernel.deliverCallEvents(projectId, agentId) }
  createPartition(projectId: string, stepId: string, mode: 'parallel' | 'serial'): Document { return this.#execution.createPartition(projectId, stepId, mode) }
  listPartitions(projectId: string, stepId: string, options: PageOptions): Page<Document> { return this.#execution.listPartitions(projectId, stepId, options) }
  createCall(projectId: string, input: Parameters<ExecutionRepo['createCall']>[1]): Document { return this.#execution.createCall(projectId, input) }
  getCall(projectId: string, callId: string): Document { return this.#kernel.getCall(projectId, callId) }
  callSummary(projectId: string, callId: string): Document { return this.#execution.callSummary(projectId, callId) }
  callDetail(projectId: string, callId: string): Document { return this.#execution.callDetail(projectId, callId) }
  listCalls(projectId: string, options: PageOptions, filters?: { readonly stepId?: string; readonly state?: string }): Page<Document> { return this.#execution.listCalls(projectId, options, filters) }
  activeCallIds(projectId: string, agentId: string): readonly string[] { return this.#execution.activeCallIds(projectId, agentId) }
  hasActiveRuntimeObjects(projectId: string): boolean { return this.#execution.hasActiveRuntimeObjects(projectId) }
  decideCall(projectId: string, callId: string, decision: 'approve' | 'reject' | 'cancel', expectedRevision?: number): ReturnType<ExecutionRepo['decideCall']> { return this.#execution.decideCall(projectId, callId, decision, expectedRevision) }
  answerCall(projectId: string, callId: string, expectedRevision: number, answer: Json): ReturnType<ExecutionRepo['answerCall']> { return this.#execution.answerCall(projectId, callId, expectedRevision, answer) }
  reviewCall(projectId: string, callId: string, review: AutoReviewResult): Document { return this.#execution.reviewCall(projectId, callId, review) }
  autoReviewContext(projectId: string, agentId: string): ReviewContext { return this.#execution.autoReviewContext(projectId, agentId) }
  interruptCall(projectId: string, callId: string, errorCode: string, message: string): Document { return this.#execution.interruptCall(projectId, callId, errorCode, message) }
  interruptProjectCalls(projectId: string): void { this.#execution.interruptProjectCalls(projectId) }
  callAdmission(projectId: string, callId: string): 'ready' | 'blocked' | 'inactive' { return this.#execution.callAdmission(projectId, callId) }
  startCall(projectId: string, callId: string, validate?: (call: Document) => void): Document { return this.#execution.startCall(projectId, callId, validate) }
  failQueuedCall(projectId: string, callId: string, errorCode: string, errorMessage: string | null, content?: Json): ReturnType<ExecutionRepo['failQueuedCall']> { return this.#execution.failQueuedCall(projectId, callId, errorCode, errorMessage, content) }
  waitCall(projectId: string, callId: string, prompt: Json): Document { return this.#execution.waitCall(projectId, callId, prompt) }
  completeCall(projectId: string, callId: string, outcome: string, content: Json, errorCode?: string | null, errorMessage?: string | null, artifacts?: readonly string[], truncated?: boolean, capture?: 'complete' | 'partial' | 'unknown', stored?: 'full' | 'unknown'): ReturnType<ExecutionRepo['completeCall']> { return this.#execution.completeCall(projectId, callId, outcome, content, errorCode, errorMessage, artifacts, truncated, capture, stored) }
  getResult(projectId: string, resultId: string): Document { return this.#kernel.getResult(projectId, resultId) }
  resultDocument(projectId: string, resultId: string): Document { return this.#kernel.resultDocument(projectId, resultId) }
  includeResult(projectId: string, resultId: string, agentId: string, expectedContextRevision: number): Document { return this.#execution.includeResult(projectId, resultId, agentId, expectedContextRevision) }
  appendModelResponse(projectId: string, agentId: string, stepId: string, text: string, calls: NonNullable<ModelMessage['toolCalls']>, response: ModelResponse): Document { return this.#execution.appendModelResponse(projectId, agentId, stepId, text, calls, response) }
  appendAssistantMessage(projectId: string, agentId: string, stepId: string, content: string): Document { return this.#execution.appendAssistantMessage(projectId, agentId, stepId, content) }
  appendToolCalls(projectId: string, agentId: string, stepId: string, calls: readonly { readonly id: string; readonly name: string; readonly arguments: Json }[]): Document { return this.#execution.appendToolCalls(projectId, agentId, stepId, calls) }
  finishStep(projectId: string, stepId: string, outcome: string, errorCode?: string | null, errorMessage?: string | null): ReturnType<ExecutionRepo['finishStep']> { return this.#execution.finishStep(projectId, stepId, outcome, errorCode, errorMessage) }
  continueRun(projectId: string, stepId: string): Document { return this.#execution.continueRun(projectId, stepId) }
  yieldResults(projectId: string, agentId: string, callIds: readonly string[]): readonly Document[] { return this.#execution.yieldResults(projectId, agentId, callIds) }
  cancelAgent(projectId: string, agentId: string, includeBackground = true, source?: string): readonly Document[] { return this.#execution.cancelAgent(projectId, agentId, includeBackground, source) }
  runTimeline(projectId: string, runId: string, options: PageOptions): Page<Document> { return this.#execution.runTimeline(projectId, runId, options) }
  stepOutput(projectId: string, stepId: string): Document { return this.#execution.stepOutput(projectId, stepId) }
  storageStats(idempotencyResponseDays = 30, attemptRequestDays = 30, attemptRequestMinPerAgent = 100): Document { return this.#execution.storageStats(idempotencyResponseDays, attemptRequestDays, attemptRequestMinPerAgent) }
  exportState(): Json { return this.#execution.exportState() }
  pruneIngressResponses(before: string, batchRows = 32): number { return this.#execution.pruneIngressResponses(before, batchRows) }
  pruneAttemptRequests(before: string, minimumPerAgent = 100, batchRows = 64): number { return this.#execution.pruneAttemptRequests(before, minimumPerAgent, batchRows) }
}
