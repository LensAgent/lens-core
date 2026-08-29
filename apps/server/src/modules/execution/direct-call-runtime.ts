import type {
  AdapterOutput,
  CapabilityDefinition,
  ConcurrencyAnalysis,
  LensError
} from '../../../../../packages/contracts/src/index.js'
import { isLensError, lensError } from '../../../../../packages/contracts/src/index.js'
import { lstat, link, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createId, digestBytes, digestJson } from '../../shared/codec.js'
import { Mutex } from '../../shared/mutex.js'
import type { CapabilityRegistry } from '../capability/registry.js'
import { userQuestionFromArguments } from '../capability/core.js'
import { analyzeCapabilityEffect, isAllowedLspMethod, isLspWriteMethod } from '../capability/effects.js'
import { tryWriteLog, type StructuredLogRecorder } from '../observability/structured-log.js'
import { analysesConflict, failClosedConcurrency, fileClaim } from '../scheduler/concurrency.js'
import type { ContentAddressedStore } from '../store/content-store.js'
import type { LensStore } from '../store/store.js'
import { ArtifactCoordinator } from './artifact-coordinator.js'
import { normalizeAdapterResult } from './result-normalizer.js'

interface ActiveLease {
  readonly callId: string
  readonly adapterId: string
  readonly stepId: string | null
  readonly analysis: ConcurrencyAnalysis
  readonly controller: AbortController
}

interface CallSummaryLike {
  readonly call_id: string
  readonly capability_id: string | null
  readonly step_id: string | null
  readonly session_id: string | null
  readonly revision: number
  readonly state: string
  readonly error_code: string | null
  readonly workspace_id: string | null
  readonly policy_value: string | null
}

interface CallDetailLike {
  readonly summary: CallSummaryLike
  readonly arguments: Readonly<Record<string, unknown>> | null
  readonly concurrency: ConcurrencyAnalysis
  readonly agent_id: string | null
  readonly aggregate_session_id: string | null
  readonly continuation?: Readonly<Record<string, unknown>>
}

export class DirectCallRuntime {
  readonly #mutex = new Mutex()
  readonly #leases = new Map<string, ActiveLease>()
  readonly artifactCoordinator: ArtifactCoordinator
  #onAgentReady: ((agentId: string) => void) | undefined
  #stopping = false
  #fenced = false
  #limits: { readonly instanceMax: number; readonly perAdapterMax: number; readonly perStepMax: number }

  constructor(
    private readonly store: LensStore,
    private readonly registry: CapabilityRegistry,
    private readonly projectId: string,
    limits: {
      readonly instanceMax: number
      readonly perAdapterMax: number
      readonly perStepMax: number
    },
    private readonly artifactRoot: string = resolve('.'),
    artifactCoordinator = new ArtifactCoordinator(),
    private readonly outputLimitFor: (definition: CapabilityDefinition) => number =
      (definition) => definition.outputLimitBytes,
    private readonly logs?: StructuredLogRecorder,
    private readonly contentStore?: ContentAddressedStore
  ) {
    this.#limits = limits
    this.artifactCoordinator = artifactCoordinator
  }

  setAgentReadyHandler(handler: (agentId: string) => void): void {
    this.#onAgentReady = handler
  }

  updateLimits(limits: { readonly instanceMax: number; readonly perAdapterMax: number; readonly perStepMax: number }): void {
    this.#limits = limits
  }

  #isFenced(): boolean {
    return this.#fenced
  }

  #isStoppingOrFenced(): boolean {
    return this.#stopping || this.#fenced
  }

  async shutdown(graceMs = 5000): Promise<void> {
    this.#stopping = true
    for (const lease of this.#leases.values()) lease.controller.abort()
    const deadline = Date.now() + graceMs
    while (this.#leases.size > 0 && Date.now() < deadline) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 10))
    }
    this.#fenced = true
  }

  unconfirmedCallIds(): readonly string[] {
    return [...this.#leases.keys()]
  }

  async create(input: {
    readonly clientId: string
    readonly idempotencyKey: string
    readonly sessionId?: string
    readonly capabilityId: string
    readonly arguments: Readonly<Record<string, unknown>>
    readonly workspaceId?: string
  }): Promise<Readonly<Record<string, unknown>>> {
    if (this.#stopping) throw lensError('STORE_UNAVAILABLE', 'The Runtime is shutting down.', 503)
    if (input.sessionId !== undefined) {
      this.store.assertProjectAccess('session', input.sessionId, this.projectId)
    }
    const requestedWorkspaceId = input.workspaceId
      ?? this.store.resolveWorkspaceForProject(this.projectId).workspaceId
    const requestDigest = input.sessionId === undefined
      ? digestJson({
          version: 'wire-request-v2',
          client_id: input.clientId,
          capability_id: input.capabilityId,
          workspace_id: requestedWorkspaceId,
          arguments: input.arguments
        })
      : digestJson({
          version: 'wire-request-v1',
          client_id: input.clientId,
          session_id: input.sessionId,
          capability_id: input.capabilityId,
          workspace_id: requestedWorkspaceId,
          arguments: input.arguments
        })
    const replay = this.store.directCallReplay(input.clientId, input.idempotencyKey, requestDigest)
    if (replay !== null) return replay
    const workspace = this.store.resolveWorkspaceForProject(this.projectId, requestedWorkspaceId)
    const registered = this.registry.resolve(input.capabilityId)
    const args = this.registry.validateArguments(input.capabilityId, input.arguments)
    const scope = analyzeCapabilityEffect(registered.definition, args)
    const analysis = analyzeCapabilityConcurrency(
      registered.definition.concurrencyAnalyzerId, args, workspace.paths
    )
    const initialState = registered.definition.id === 'ask_user' ? 'WAITING_USER' as const : 'QUEUED' as const
    const call = await this.store.createDirectCall({
      clientId: input.clientId,
      idempotencyKey: input.idempotencyKey,
      projectId: this.projectId,
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      requestDigest,
      requestedCapability: input.capabilityId,
      definition: registered,
      arguments: args,
      effectScope: scope,
      concurrency: analysis,
      workspaceId: workspace.workspaceId,
      initialState,
      ...(registered.definition.id === 'ask_user'
        ? { userPrompt: userQuestionFromArguments(args) as unknown as Readonly<Record<string, unknown>> }
        : {})
    })
    const summary = call as unknown as CallSummaryLike
    if (summary.state === 'QUEUED') {
      void this.kick(summary.call_id).catch((error: unknown) => {
        tryWriteLog(this.logs, {
          level: 'error',
          class: 'diagnostic',
          event: 'execution.kick.failed',
          component: 'execution',
          callId: summary.call_id,
          ...(isLensError(error) ? { errorCode: error.code } : {})
        })
      })
    }
    return call
  }

  async kick(callId: string): Promise<void> {
    if (this.#stopping) return
    const lease = await this.#mutex.runExclusive(async () => {
      if (this.#leases.has(callId) || this.#leases.size >= this.#limits.instanceMax) return null
      const detail = this.store.callDetail(callId) as unknown as CallDetailLike
      if (detail.summary.state !== 'QUEUED') return null
      const capability = detail.summary.capability_id === null
        ? null
        : this.registry.resolve(detail.summary.capability_id)
      const adapterCount = [...this.#leases.values()].filter(
        (item) => item.adapterId === (capability?.definition.adapterId ?? 'core.validation-error')
      ).length
      if (adapterCount >= this.#limits.perAdapterMax) return null
      if (detail.summary.step_id !== null) {
        const stepCount = [...this.#leases.values()].filter(
          (item) => item.stepId === detail.summary.step_id
        ).length
        if (stepCount >= this.#limits.perStepMax) return null
      }
      if ([...this.#leases.values()].some((item) => analysesConflict(item.analysis, detail.concurrency))) return null
      const candidate: ActiveLease = {
        callId,
        adapterId: capability?.definition.adapterId ?? 'core.validation-error',
        stepId: detail.summary.step_id,
        analysis: detail.concurrency,
        controller: new AbortController()
      }
      this.#leases.set(callId, candidate)
      try {
        await this.store.startCall(callId, detail.summary.revision)
        return candidate
      } catch {
        this.#leases.delete(callId)
        return null
      }
    })
    if (lease === null) return
    void this.#execute(lease).catch((error: unknown) => {
      tryWriteLog(this.logs, {
        level: 'error',
        class: 'diagnostic',
        event: 'execution.unhandled',
        component: 'execution',
        callId: lease.callId,
        ...(isLensError(error) ? { errorCode: error.code } : {})
      })
    })
  }

  cancel(callId: string): void {
    this.#leases.get(callId)?.controller.abort()
  }

  async #execute(lease: ActiveLease): Promise<void> {
    try {
      if (this.#isFenced()) return
      const detail = this.store.callExecutionDetail(lease.callId) as unknown as CallDetailLike
      if (detail.summary.error_code !== null
        || detail.summary.capability_id === null
        || detail.arguments === null) {
        await this.store.completeCall({
          callId: lease.callId,
          expectedRevision: detail.summary.revision,
          outcome: 'failed',
          text: 'The Capability call failed validation before execution.',
          structured: { error_code: detail.summary.error_code ?? 'CALL_ARGUMENTS_INVALID' },
          truncated: false,
          errorCode: detail.summary.error_code ?? 'CALL_ARGUMENTS_INVALID'
        })
        return
      }
      const registered = this.registry.resolve(detail.summary.capability_id)
      const adapterArguments = detail.arguments
      const adapterStartedAt = Date.now()
      tryWriteLog(this.logs, {
        level: 'info',
        class: 'operation',
        event: 'adapter.execution.started',
        component: 'execution',
        callId: lease.callId,
        capabilityId: registered.definition.id,
        adapterId: registered.definition.adapterId,
        ...(detail.agent_id === null ? {} : { agentId: detail.agent_id })
      })
      const workspacePaths = detail.agent_id === null
        ? this.store.resolveWorkspaceForProject(
            this.projectId,
            requireDirectCallWorkspace(detail.summary.workspace_id)
          ).paths
        : this.store.workspacePathsForAgent(detail.agent_id)
      const execution = Promise.resolve().then(() => registered.adapter.execute({
        callId: lease.callId,
        capability: registered.definition,
        arguments: adapterArguments,
        agentId: detail.agent_id,
        workspacePaths,
        ...(detail.summary.policy_value === 'full_access' ? { fullAccess: true } : {}),
        ...(detail.continuation === undefined ? {} : { continuation: detail.continuation })
      }, lease.controller.signal)).then(
        (output) => {
          tryWriteLog(this.logs, {
            level: 'info',
            class: 'operation',
            event: 'adapter.execution.completed',
            component: 'execution',
            callId: lease.callId,
            capabilityId: registered.definition.id,
            adapterId: registered.definition.adapterId,
            ...(detail.agent_id === null ? {} : { agentId: detail.agent_id }),
            durationMs: Date.now() - adapterStartedAt
          })
          return output
        },
        (error: unknown) => {
          tryWriteLog(this.logs, {
            level: 'error',
            class: 'operation',
            event: 'adapter.execution.failed',
            component: 'execution',
            callId: lease.callId,
            capabilityId: registered.definition.id,
            adapterId: registered.definition.adapterId,
            ...(detail.agent_id === null ? {} : { agentId: detail.agent_id }),
            durationMs: Date.now() - adapterStartedAt,
            ...(isLensError(error) ? { errorCode: error.code } : {})
          })
          throw error
        }
      )
      if (this.#isFenced()) return
      const outcome = registered.definition.adapterId === 'core.terminal-command-run'
        ? await execution.then(
            (output) => ({ kind: 'output' as const, output }),
            (error: unknown) => ({ kind: 'error' as const, error })
          )
        : await waitForAdapter(execution, registered.definition.timeoutMs)
      if (outcome.kind === 'timeout') {
        try {
          await this.store.completeCall({
            callId: lease.callId,
            expectedRevision: detail.summary.revision,
            outcome: 'failed',
            text: 'The Capability execution timed out.',
            structured: { error_code: 'CALL_TIMEOUT' },
            truncated: false,
            errorCode: 'CALL_TIMEOUT',
            outcomeUnknown: true
          })
        } finally {
          lease.controller.abort()
          await execution.then(() => undefined, () => undefined)
        }
        return
      }
      if (outcome.kind === 'error') throw outcome.error
      if (this.#isFenced()) return
      const output = outcome.output
      if (output.waitForUser !== undefined) {
        await this.store.pauseCallForUser({
          callId: lease.callId,
          expectedRevision: detail.summary.revision,
          prompt: output.waitForUser.prompt,
          ...(output.waitForUser.continuation === undefined
            ? {} : { continuation: output.waitForUser.continuation })
        })
        return
      }
      const normalized = normalizeAdapterResult(output, this.outputLimitFor(registered.definition))
      const artifacts = await persistArtifacts(
        this.artifactRoot,
        this.artifactCoordinator,
        normalized.artifacts,
        detail.aggregate_session_id ?? detail.summary.session_id ?? detail.summary.call_id,
        this.contentStore
      )
      if (this.#isFenced()) {
        await Promise.all(artifacts.map(async (artifact) => {
          await discardPersistedArtifact(artifact.filePath, this.artifactCoordinator, this.contentStore)
          await this.artifactCoordinator.unregister(artifact.filePath)
        }))
        return
      }
      try {
        await this.store.completeCall({
          callId: lease.callId,
          expectedRevision: detail.summary.revision,
          outcome: normalized.outcome,
          text: normalized.text,
          structured: normalized.structured,
          truncated: normalized.truncated,
          errorCode: normalized.errorCode,
          artifacts
        })
      } catch (error) {
        await Promise.all(artifacts.map(async (artifact) => {
          await discardPersistedArtifact(artifact.filePath, this.artifactCoordinator, this.contentStore)
        }))
        throw error
      } finally {
        await Promise.all(artifacts.map((artifact) => this.artifactCoordinator.unregister(artifact.filePath)))
      }
    } catch (error) {
      if (this.#isFenced()) return
      const detail = this.store.callDetail(lease.callId) as unknown as CallDetailLike
      if (detail.summary.state === 'RUNNING') {
        const failure = normalizeError(error)
        await this.store.completeCall({
          callId: lease.callId,
          expectedRevision: detail.summary.revision,
          outcome: lease.controller.signal.aborted ? 'cancelled' : 'failed',
          text: failure.safeMessage,
          structured: { error_code: failure.code },
          truncated: false,
          errorCode: failure.code,
          outcomeUnknown: lease.controller.signal.aborted || failure.code === 'WORKER_TIMEOUT'
        })
      }
    } finally {
      try {
        if (!this.#isFenced()) {
          const finished = this.store.callDetail(lease.callId) as unknown as CallDetailLike
          if (finished.summary.step_id !== null) {
            const yielded = await this.store.yieldStepIfReady(finished.summary.step_id)
            if (yielded.yielded && yielded.agentId !== null) this.#onAgentReady?.(yielded.agentId)
          }
          if (!this.#isStoppingOrFenced()) {
            const queued = this.store.callsPage({ state: 'QUEUED' }).items as unknown as readonly CallSummaryLike[]
            for (const call of queued) {
              void this.kick(call.call_id).catch((error: unknown) => {
                tryWriteLog(this.logs, {
                  level: 'error',
                  class: 'diagnostic',
                  event: 'execution.kick.failed',
                  component: 'execution',
                  callId: call.call_id,
                  ...(isLensError(error) ? { errorCode: error.code } : {})
                })
              })
            }
            for (const agentId of this.store.readyAgentIds()) this.#onAgentReady?.(agentId)
          }
        }
      } finally {
        await this.#mutex.runExclusive(() => { this.#leases.delete(lease.callId) })
      }
    }
  }
}

function requireDirectCallWorkspace(workspaceId: string | null): string {
  if (workspaceId === null) {
    throw lensError('STORE_CONSTRAINT_FAILED', 'The Direct Call has no Workspace.', 503)
  }
  return workspaceId
}

async function waitForAdapter(
  execution: Promise<AdapterOutput>,
  timeoutMs: number
): Promise<
  | { readonly kind: 'output'; readonly output: AdapterOutput }
  | { readonly kind: 'error'; readonly error: unknown }
  | { readonly kind: 'timeout' }
> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<{ readonly kind: 'timeout' }>((resolveTimeout) => {
    timer = setTimeout(() => resolveTimeout({ kind: 'timeout' }), timeoutMs)
  })
  try {
    return await Promise.race([
      execution.then(
        (output) => ({ kind: 'output' as const, output }),
        (error: unknown) => ({ kind: 'error' as const, error })
      ),
      timeout
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export function analyzeCapabilityConcurrency(
  analyzerId: string | undefined,
  args: Readonly<Record<string, unknown>>,
  workspacePaths: readonly string[]
): ConcurrencyAnalysis {
  if (analyzerId === 'core.read-only') {
    return { safe: true, claims: [{ key: 'global:echo', access: 'read' }], reason: 'read-only function' }
  }
  if (analyzerId === 'core.file' && typeof args.path === 'string') {
    return fileClaim(workspacePaths, args.path, 'content' in args ? 'write' : 'read')
  }
  if (analyzerId === 'core.file-search') {
    return {
      safe: true,
      claims: workspacePaths.map((path) => ({ key: `project:dir:${normalizePath(path)}`, access: 'read' as const })),
      reason: 'project file search'
    }
  }
  if (analyzerId === 'core.skill') {
    return {
      safe: true,
      claims: workspacePaths.map((path) => ({ key: `project:dir:${normalizePath(path)}`, access: 'read' as const })),
      reason: 'project Skill instruction read'
    }
  }
  if (analyzerId === 'core.lsp') {
    const method = typeof args.method === 'string' ? args.method : ''
    if (!isAllowedLspMethod(method)) return failClosedConcurrency('unknown LSP method')
    return {
      safe: !isLspWriteMethod(method),
      claims: workspacePaths.map((path) => ({
        key: `project:dir:${normalizePath(path)}`,
        access: isLspWriteMethod(method) ? 'exclusive' as const : 'read' as const
      })),
      reason: isLspWriteMethod(method) ? 'LSP project mutation' : 'LSP project query'
    }
  }
  if (analyzerId === 'core.subagent-wait') {
    return {
      safe: true,
      claims: [{ key: 'global:agent-capabilities', access: 'read' }],
      reason: 'waits for committed Subagent state'
    }
  }
  if (analyzerId === 'core.agent-capabilities') {
    return { safe: false, claims: [{ key: 'global:agent-capabilities', access: 'exclusive' }], reason: 'agent state mutation' }
  }
  if (analyzerId === 'core.process') return failClosedConcurrency('arbitrary process')
  return failClosedConcurrency('missing concurrency analyzer')
}

function normalizePath(path: string): string {
  const normalized = resolve(path)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function normalizeError(error: unknown): Pick<LensError, 'code' | 'safeMessage'> {
  return isLensError(error)
    ? error
    : { code: 'INTERNAL_ERROR', safeMessage: 'The Capability execution failed.' }
}

async function persistArtifacts(
  root: string,
  coordinator: ArtifactCoordinator,
  candidates: NonNullable<AdapterOutput['artifacts']>,
  namespaceId: string,
  contentStore?: ContentAddressedStore
): Promise<readonly {
  readonly artifactId: string
  readonly filePath: string
  readonly sha256: string
  readonly byteLength: number
  readonly mediaType: string
}[]> {
  if (candidates.length === 0) return []
  if (namespaceId.length === 0) {
    throw lensError('RESULT_NORMALIZATION_FAILED', 'The Artifact producer has no storage namespace.', 422)
  }
  const safeNamespaceId = namespaceId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128)
  if (contentStore !== undefined) {
    const persisted: Array<{
      artifactId: string
      filePath: string
      sha256: string
      byteLength: number
      mediaType: string
    }> = []
    try {
      for (const candidate of candidates) {
        const artifactId = createId('artifact')
        const safeName = candidate.name.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128) || 'artifact.bin'
        const fileName = `${safeName}-${safeNamespaceId}-${Date.now()}`
        const stored = await contentStore.put(candidate.bytes, fileName)
        persisted.push({
          artifactId,
          filePath: stored.path,
          sha256: stored.sha256,
          byteLength: stored.byteLength,
          mediaType: candidate.mediaType
        })
      }
      return persisted
    } catch (error) {
      await Promise.all(persisted.map((artifact) =>
        discardPersistedArtifact(artifact.filePath, coordinator, contentStore)))
      throw error
    }
  }
  await mkdir(root, { recursive: true })
  const persisted: Array<{
    artifactId: string
    filePath: string
    sha256: string
    byteLength: number
    mediaType: string
  }> = []
  try {
    for (const candidate of candidates) {
      const artifactId = createId('artifact')
      const safeName = candidate.name.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128) || 'artifact.bin'
      const filePath = resolve(root, `${safeName}-${safeNamespaceId}-${Date.now()}`)
      const temporary = `${filePath}.${process.pid}.tmp`
      await coordinator.register(filePath)
      await coordinator.register(temporary)
      let retained = false
      try {
        await writeFile(temporary, candidate.bytes, { flag: 'wx' })
        try {
          await link(temporary, filePath)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            throw lensError('RESULT_NORMALIZATION_FAILED', 'The Artifact file already exists.', 422)
          }
          throw error
        }
        await rm(temporary, { force: true })
        const information = await lstat(filePath)
        if (!information.isFile() || information.isSymbolicLink()) {
          throw lensError('RESULT_NORMALIZATION_FAILED', 'The Artifact file is not a regular file.', 422)
        }
        const persistedBytes = await readFile(filePath)
        const persistedDigest = digestBytes(persistedBytes)
        if (persistedBytes.byteLength !== candidate.bytes.byteLength
          || persistedDigest !== digestBytes(candidate.bytes)) {
          throw lensError('RESULT_NORMALIZATION_FAILED', 'The Artifact changed during persistence.', 422)
        }
        persisted.push({
          artifactId,
          filePath,
          sha256: persistedDigest,
          byteLength: persistedBytes.byteLength,
          mediaType: candidate.mediaType
        })
        retained = true
      } finally {
        await rm(temporary, { force: true })
        await coordinator.unregister(temporary)
        if (!retained) {
          await rm(filePath, { force: true })
          await coordinator.unregister(filePath)
        }
      }
    }
    return persisted
  } catch (error) {
    await Promise.all(persisted.map(async (artifact) => {
      await discardPersistedArtifact(artifact.filePath, coordinator, contentStore)
    }))
    throw error
  }
}

async function discardPersistedArtifact(
  path: string,
  coordinator: ArtifactCoordinator,
  contentStore?: ContentAddressedStore
): Promise<void> {
  if (contentStore === undefined) await rm(path, { force: true })
  else await contentStore.discard(path)
  await coordinator.unregister(path)
}
