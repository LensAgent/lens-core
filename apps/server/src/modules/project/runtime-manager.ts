// ProjectRuntimeManager owns the process-wide storage and infrastructure
// services. Projects only contribute a lazily-created execution view; SQLite,
// the Artifact root, Event Log, LSP Pool and Maintenance controller are shared.

import { resolve } from 'node:path'
import {
  isLensError,
  lensError,
  type AdapterManifest,
  type ErrorCode,
  CORE_ACCESS_CONTRACT,
  PORT_CONTRACT_VERSIONS
} from '../../../../../packages/contracts/src/index.js'
import { digestJson } from '../../shared/codec.js'
import type { PairStore } from '../access/pair-store.js'
import { AgentRuntime } from '../agent/runtime.js'
import {
  adapterManifestSetDigest,
  assertAdapterManifestSet,
  coreRuntimeAdapterManifests,
  type AdapterRuntimeTarget
} from '../adapters/manifests.js'
import { registerCoreCapabilities } from '../capability/core.js'
import { CapabilityRegistry } from '../capability/registry.js'
import { LspClientPool } from '../capability/lsp-client.js'
import type { ConfigRuntime } from '../config/runtime.js'
import type { EventBus } from '../events/event-bus.js'
import { DirectCallRuntime } from '../execution/direct-call-runtime.js'
import { ArtifactCoordinator } from '../execution/artifact-coordinator.js'
import { registerMcpCapabilities } from '../mcp/adapter.js'
import { MaintenanceController } from '../maintenance/controller.js'
import { createModelGateway } from '../model/model-gateway.js'
import type { AgentOpsRecorder } from '../observability/agent-ops.js'
import type { MetricsRegistry } from '../observability/metrics.js'
import { tryWriteLog, type StructuredLogRecorder } from '../observability/structured-log.js'
import { openDatabase } from '../store/database.js'
import { ContentAddressedStore } from '../store/content-store.js'
import { SqliteEventLog } from '../store/event-log.js'
import { createProjectScopedStore, LensStore } from '../store/store.js'
import type { ExecutorClient } from '../executor/client.js'
import type { BuiltComponents } from './types.js'
import type { ProjectRegistry, ProjectRegistryRecord } from './registry.js'
import { ProjectScopedEventBus } from './scoped-event-bus.js'

export interface ProjectBuildBlocker {
  readonly code: string
  readonly message: string
}

type BuildResult =
  | {
      readonly ok: true
      readonly components: BuiltComponents
      readonly unregisterValidator: () => void
      readonly createdProject: boolean
    }
  | { readonly ok: false; readonly blocker: ProjectBuildBlocker }

export interface ProjectRuntimeSharedDeps {
  readonly config: ConfigRuntime
  readonly pair: PairStore
  readonly events: EventBus
  readonly executor: ExecutorClient
  readonly adapterTarget: AdapterRuntimeTarget
  readonly agentOps: AgentOpsRecorder
  readonly logs: StructuredLogRecorder
  readonly metrics: MetricsRegistry
  readonly installRoot: string
}

interface SharedRuntimeResources {
  readonly store: LensStore
  readonly artifacts: ArtifactCoordinator
  readonly contentStore: ContentAddressedStore
  readonly lspPool: LspClientPool
  readonly maintenance: MaintenanceController
  readonly artifactRoot: string
  readonly recoverRuntime: Promise<void>
}

interface ProjectBuildDeps extends ProjectRuntimeSharedDeps {
  readonly store: LensStore
  readonly artifacts: ArtifactCoordinator
  readonly contentStore: ContentAddressedStore
  readonly lspPool: LspClientPool
  readonly maintenance: MaintenanceController
  readonly artifactRoot: string
  readonly recoverRuntime: Promise<void>
}

export async function buildProjectComponents(
  record: ProjectRegistryRecord,
  shared: ProjectBuildDeps
): Promise<BuildResult> {
  let unregisterValidator: (() => void) | undefined
  let directCalls: DirectCallRuntime | undefined
  let agentRuntime: AgentRuntime | undefined
  let createdProject = false
  try {
    if (record.project_id === 'project:default') {
      await shared.store.bootstrapProject({
        projectId: record.project_id,
        name: record.name,
        initialWorkspacePaths: record.initial_workspace_paths,
        archivedAt: record.archived_at,
        createdAt: record.created_at,
        updatedAt: record.updated_at
      })
    } else {
      const ensured = await shared.store.ensureProject({
        projectId: record.project_id,
        name: record.name,
        initialWorkspacePaths: record.initial_workspace_paths,
        archivedAt: record.archived_at,
        createdAt: record.created_at,
        updatedAt: record.updated_at
      })
      createdProject = ensured.created
    }

    const store = createProjectScopedStore(shared.store, record.project_id)
    const registry = new CapabilityRegistry()
    directCalls = new DirectCallRuntime(store, registry, record.project_id, {
      instanceMax: shared.config.current.concurrency.instanceMax,
      perAdapterMax: shared.config.current.concurrency.perAdapterMax,
      perStepMax: shared.config.current.concurrency.perStepMax
    }, shared.artifactRoot, shared.artifacts, (definition) =>
      definition.adapterId === 'core.terminal-command-run'
        ? shared.config.current.worker.outputLimitBytes
        : definition.outputLimitBytes, shared.logs, shared.contentStore)
    agentRuntime = new AgentRuntime(
      store,
      shared.config,
      registry,
      directCalls,
      new ProjectScopedEventBus(shared.events, record.project_id),
      record.project_id,
      createModelGateway(),
      undefined,
      shared.agentOps,
      shared.logs
    )
    directCalls.setAgentReadyHandler((agentId) => agentRuntime?.kick(agentId))

    const capabilityRuntime = registerCoreCapabilities(registry, {
      store,
      workspacePaths: () => store.workspacePathsForProject(record.project_id),
      executor: shared.executor,
      workerSettings: () => shared.config.current.worker,
      capabilityInputSettings: () => ({
        searchResultMaxTokens: shared.config.current.capabilityInput?.searchResultMaxTokens ?? 4000
      }),
      lspSettings: () => shared.config.current.lspServers ?? {},
      createSubagent: (subagentInput) => agentRuntime?.createSubagent(subagentInput)
        ?? Promise.reject(lensError('STORE_UNAVAILABLE', 'The Agent Runtime is unavailable.', 503)),
      policyForCapability: (agentId, capabilityId) => {
        const agent = store.agentDetail(agentId).agent as Readonly<Record<string, unknown>>
        const presetName = typeof agent.policy_preset === 'string' ? agent.policy_preset : null
        return presetName === null
          ? undefined
          : shared.config.current.policyPresets[presetName]?.capabilities[capabilityId]
      },
      compactContext: async (agentId) => {
        const detail = store.agentDetail(agentId) as Readonly<Record<string, unknown>>
        const session = detail.session as Readonly<Record<string, unknown>>
        const contextRevision = typeof session.context_revision === 'number' ? session.context_revision : 0
        return agentRuntime?.compact(agentId, contextRevision)
          ?? Promise.reject(lensError('STORE_UNAVAILABLE', 'The Agent Runtime is unavailable.', 503))
      },
      logs: shared.logs,
      lspPool: shared.lspPool
    })
    await registerMcpCapabilities(registry, shared.config.current, shared.logs)
    unregisterValidator = shared.config.registerSemanticValidator(
      (current) => registry.configReferenceIssues(current)
    )
    assertAdapterManifestSet([
      ...coreRuntimeAdapterManifests(shared.config.current),
      ...registry.adapterManifests()
    ], shared.adapterTarget)
    await shared.recoverRuntime
    return {
      ok: true,
      unregisterValidator,
      createdProject,
      components: {
        maintenance: shared.maintenance,
        store,
        registry,
        directCalls,
        agentRuntime,
        lspPool: shared.lspPool,
        executor: shared.executor,
        projectId: record.project_id,
        artifactsDir: shared.artifactRoot,
        refreshWorkspaceSkills: capabilityRuntime.refreshWorkspaceSkills
      }
    }
  } catch (error) {
    unregisterValidator?.()
    await Promise.all([
      agentRuntime?.shutdown(0),
      directCalls?.shutdown(0)
    ])
    if (createdProject) {
      try {
        await shared.store.removeProjectIfEmpty(record.project_id)
      } catch (cleanupError) {
        tryWriteLog(shared.logs, {
          level: 'error',
          class: 'diagnostic',
          event: 'project.runtime_initialization_cleanup.failed',
          component: 'project-runtime-manager',
          projectId: record.project_id,
          ...(isLensError(cleanupError) ? { errorCode: cleanupError.code } : {})
        })
      }
    }
    if (isLensError(error) && (error.code === 'ADAPTER_INCOMPATIBLE'
      || error.code === 'CONFIG_INVALID'
      || error.code === 'MIGRATION_FAILED'
      || error.code === 'PROJECT_NOT_FOUND'
      || error.code === 'STORE_UNAVAILABLE')) {
      return { ok: false, blocker: { code: error.code, message: error.safeMessage } }
    }
    if (process.env.LENS_DEBUG_ERRORS === 'true') {
      console.error('[debug-project-build-error]', record.project_id, error)
    }
    return { ok: false, blocker: { code: 'INTERNAL_ERROR', message: 'The runtime components could not be initialized.' } }
  }
}

export function runtimeContractDigestFor(
  config: Readonly<ConfigRuntime['current']>,
  registry: CapabilityRegistry,
  target: AdapterRuntimeTarget
): string {
  const manifests: readonly AdapterManifest[] = [
    ...coreRuntimeAdapterManifests(config),
    ...registry.adapterManifests()
  ]
  assertAdapterManifestSet(manifests, target)
  return digestJson({
    version: 'runtime-contract-v1',
    access_contract: CORE_ACCESS_CONTRACT,
    port_contract_versions: PORT_CONTRACT_VERSIONS,
    registry_digest: registry.digest,
    adapter_manifest_digest: adapterManifestSetDigest(manifests)
  })
}

interface CacheEntry {
  readonly components: BuiltComponents
  readonly unregisterValidator: () => void
  lastAccessedAt: number
}

interface ClosingEntry {
  readonly components: BuiltComponents
  readonly promise: Promise<void>
}

const DEFAULT_IDLE_EVICTION_MS = 30 * 60 * 1000

export class ProjectRuntimeManager {
  readonly #registry: ProjectRegistry
  readonly #shared: ProjectRuntimeSharedDeps
  readonly #cache = new Map<string, CacheEntry>()
  readonly #building = new Map<string, Promise<BuildResult>>()
  readonly #closing = new Map<string, ClosingEntry>()
  #resourcesPromise: Promise<SharedRuntimeResources> | undefined
  #evictionTimer: NodeJS.Timeout | undefined
  #unsubscribeConfig: (() => void) | undefined
  #backgroundStarted = false
  #closed = false
  #closePromise: Promise<void> | undefined

  constructor(registry: ProjectRegistry, shared: ProjectRuntimeSharedDeps) {
    this.#registry = registry
    this.#shared = shared
  }

  #isClosed(): boolean {
    return this.#closed
  }

  async get(projectId: string): Promise<BuiltComponents> {
    for (;;) {
      if (this.#isClosed()) throw lensError('STORE_UNAVAILABLE', 'The Runtime is shutting down.', 503)
      const closing = this.#closing.get(projectId)
      if (closing !== undefined) {
        await closing.promise
        continue
      }
      const cached = this.#cache.get(projectId)
      if (cached !== undefined) {
        cached.lastAccessedAt = Date.now()
        return cached.components
      }
      const inFlight = this.#building.get(projectId)
      const result = inFlight !== undefined ? await inFlight : await this.#build(projectId)
      if (!result.ok) {
        throw lensError(result.blocker.code as ErrorCode, result.blocker.message, 503)
      }
      return result.components
    }
  }

  isBuilt(projectId: string): boolean {
    return this.#cache.has(projectId)
  }

  async buildEagerly(projectId: string): Promise<BuiltComponents> {
    return this.get(projectId)
  }

  startBackground(): void {
    if (this.#backgroundStarted || this.#isClosed()) return
    this.#backgroundStarted = true
    this.#unsubscribeConfig = this.#shared.config.subscribe((current) => {
      for (const entry of this.#cache.values()) {
        entry.components.directCalls.updateLimits({
          instanceMax: current.concurrency.instanceMax,
          perAdapterMax: current.concurrency.perAdapterMax,
          perStepMax: current.concurrency.perStepMax
        })
      }
    })
    const resources = this.#resourcesPromise
    if (resources !== undefined) {
      void resources.then((value) => {
        if (!this.#isClosed()) value.maintenance.start()
      }).catch((error: unknown) => {
        tryWriteLog(this.#shared.logs, {
          level: 'error',
          class: 'diagnostic',
          event: 'maintenance.start.failed',
          component: 'project-runtime-manager',
          ...(isLensError(error) ? { errorCode: error.code } : {})
        })
      })
    }
  }

  async refreshMetadata(): Promise<void> {
    for (const [projectId, entry] of this.#cache.entries()) {
      try {
        await this.#shared.events.updateMetadata({
          configDigest: this.#shared.config.activeDigest,
          pairDigest: this.#shared.pair.pairDigest,
          runtimeContractDigest: runtimeContractDigestFor(
            this.#shared.config.current,
            entry.components.registry,
            this.#shared.adapterTarget
          )
        }, projectId)
      } catch (error) {
        tryWriteLog(this.#shared.logs, {
          level: 'warn',
          class: 'diagnostic',
          event: 'runtime.metadata_refresh.failed',
          component: 'project-runtime-manager',
          projectId,
          ...(isLensError(error) ? { errorCode: error.code } : {})
        })
      }
    }
  }

  async refreshWorkspace(projectId: string, workspaceId: string): Promise<void> {
    const components = await this.get(projectId)
    const workspace = components.store.workspaceDetail(projectId, workspaceId) as Readonly<Record<string, unknown>>
    const workspacePaths = workspace.paths
    if (!Array.isArray(workspacePaths) || !workspacePaths.every((path) => typeof path === 'string')) {
      throw lensError('STORE_CONSTRAINT_FAILED', 'The Workspace paths are invalid.', 503)
    }
    components.refreshWorkspaceSkills(workspacePaths)
    for (const agentId of components.store.agentIdsForWorkspace(workspaceId)) {
      const detail = components.store.agentDetail(agentId) as Readonly<Record<string, unknown>>
      const agent = detail.agent as Readonly<Record<string, unknown>>
      const roleName = agent.is_subagent === true ? 'subagent' : 'agent'
      const role = this.#shared.config.current.roles[roleName]
      const expectedRevision = Number(agent.revision)
      if (!Number.isSafeInteger(expectedRevision)) {
        throw lensError('STORE_CONSTRAINT_FAILED', 'The Agent revision is invalid.', 503)
      }
      await components.store.refreshCapabilities(
        agentId,
        expectedRevision,
        components.registry.snapshotsForNewAgent(role.capabilities, roleName)
      )
    }
    await this.#updateMetadataFor(projectId, components)
  }

  async #ensureResources(): Promise<SharedRuntimeResources> {
    if (this.#resourcesPromise !== undefined) return this.#resourcesPromise
    const promise = this.#createResources()
    this.#resourcesPromise = promise
    void promise.catch(() => {
      if (this.#resourcesPromise === promise) this.#resourcesPromise = undefined
    })
    return promise
  }

  async #createResources(): Promise<SharedRuntimeResources> {
    const eventLogSettings = this.#shared.config.current.persistence?.eventLog
    let eventLog: SqliteEventLog | undefined
    if (eventLogSettings?.enabled === true) {
      const candidate = new SqliteEventLog({
        path: resolve(this.#shared.installRoot, eventLogSettings.path ?? 'data/lens.events.jsonl'),
        fsync: eventLogSettings.fsync === true
      })
      try {
        candidate.lastDigest()
        eventLog = candidate
      } catch (error) {
        tryWriteLog(this.#shared.logs, {
          level: 'warn',
          class: 'diagnostic',
          event: 'storage.event_log.disabled',
          component: 'project-runtime-manager',
          ...(error instanceof Error ? { errorCode: 'EVENT_LOG_INVALID' } : {})
        })
      }
    }
    let database: ReturnType<typeof openDatabase> | undefined
    let store: LensStore | undefined
    let lspPool: LspClientPool | undefined
    let maintenance: MaintenanceController | undefined
    try {
      database = openDatabase(
        this.#shared.installRoot,
        this.#shared.config.current.database.path,
        { captureMutations: eventLog !== undefined }
      )
      const artifacts = new ArtifactCoordinator()
      const artifactRoot = resolve(this.#shared.installRoot, this.#shared.config.current.artifacts.directory)
      const contentStore = new ContentAddressedStore({
        root: artifactRoot,
        mode: this.#shared.config.current.persistence?.contentStore?.mode ?? 'filesystem',
        coordinator: artifacts
      })
      store = new LensStore(database, this.#shared.events, artifacts, this.#shared.logs, eventLog, this.#shared.metrics)
      lspPool = new LspClientPool()
      maintenance = new MaintenanceController({
        store,
        artifactCoordinator: artifacts,
        installRoot: this.#shared.installRoot,
        artifactDirectory: this.#shared.config.current.artifacts.directory,
        historyRetention: () => this.#shared.config.current.historyRetention,
        events: this.#shared.events
      })
      await store.recoverRuntime()
      if (this.#backgroundStarted && !this.#isClosed()) maintenance.start()
      return {
        store,
        artifacts,
        contentStore,
        lspPool,
        maintenance,
        artifactRoot,
        recoverRuntime: Promise.resolve()
      }
    } catch (error) {
      maintenance?.stop()
      await lspPool?.close().catch(() => undefined)
      if (store !== undefined) store.close()
      else database?.close()
      throw error
    }
  }

  async #build(projectId: string): Promise<BuildResult> {
    const existingPromise = this.#building.get(projectId)
    if (existingPromise !== undefined) return existingPromise
    const promise = this.#buildOnce(projectId)
    this.#building.set(projectId, promise)
    try {
      return await promise
    } finally {
      this.#building.delete(projectId)
    }
  }

  async #buildOnce(projectId: string): Promise<BuildResult> {
    let resources: SharedRuntimeResources | undefined
    let built: Extract<BuildResult, { readonly ok: true }> | undefined
    try {
      resources = await this.#ensureResources()
      const record = this.#registry.get(projectId)
      const result = await buildProjectComponents(record, {
        ...this.#shared,
        ...resources
      })
      if (!result.ok) return result
      built = result
      if (this.#isClosed()) {
        await this.#disposeBuilt(projectId, result)
        return { ok: false, blocker: { code: 'STORE_UNAVAILABLE', message: 'The Runtime is shutting down.' } }
      }
      this.#cache.set(projectId, {
        components: result.components,
        unregisterValidator: result.unregisterValidator,
        lastAccessedAt: Date.now()
      })
      await this.#updateMetadataFor(projectId, result.components)
      if (this.#isClosed()) {
        await this.#disposeBuilt(projectId, result)
        return { ok: false, blocker: { code: 'STORE_UNAVAILABLE', message: 'The Runtime is shutting down.' } }
      }
      await this.#synchronizeRegistryMetadata(projectId, result.components)
      if (this.#isClosed()) {
        await this.#disposeBuilt(projectId, result)
        return { ok: false, blocker: { code: 'STORE_UNAVAILABLE', message: 'The Runtime is shutting down.' } }
      }
      this.#activate(result.components)
      return result
    } catch (error) {
      if (built !== undefined) {
        await this.#disposeBuilt(projectId, built)
        if (built.createdProject && resources !== undefined) {
          await resources.store.removeProjectIfEmpty(projectId).catch((cleanupError: unknown) => {
            tryWriteLog(this.#shared.logs, {
              level: 'error',
              class: 'diagnostic',
              event: 'project.runtime_initialization_cleanup.failed',
              component: 'project-runtime-manager',
              projectId,
              ...(isLensError(cleanupError) ? { errorCode: cleanupError.code } : {})
            })
          })
        }
      }
      if (isLensError(error)) return { ok: false, blocker: { code: error.code, message: error.safeMessage } }
      return { ok: false, blocker: { code: 'STORE_UNAVAILABLE', message: 'The shared Store could not be initialized.' } }
    }
  }

  async #disposeBuilt(
    projectId: string,
    result: Extract<BuildResult, { readonly ok: true }>
  ): Promise<void> {
    const cached = this.#cache.get(projectId)
    if (cached?.components === result.components) this.#cache.delete(projectId)
    try {
      result.unregisterValidator()
    } finally {
      await this.#closeRuntime(result.components)
    }
  }

  async #synchronizeRegistryMetadata(projectId: string, components: BuiltComponents): Promise<void> {
    try {
      const detail = components.store.projectDetail(projectId) as Readonly<Record<string, unknown>>
      const summary = detail.project as Readonly<Record<string, unknown>>
      await this.#registry.synchronizeMetadata({
        projectId,
        name: projectMetadataString(summary, 'name'),
        archivedAt: projectMetadataNullableString(summary, 'archived_at'),
        updatedAt: projectMetadataString(summary, 'updated_at')
      })
    } catch (error) {
      tryWriteLog(this.#shared.logs, {
        level: 'warn',
        class: 'diagnostic',
        event: 'project.registry_metadata_sync.failed',
        component: 'project-runtime-manager',
        ...(isLensError(error) ? { errorCode: error.code } : {})
      })
    }
  }

  #activate(components: BuiltComponents): void {
    if (this.#isClosed()) return
    const projectId = components.projectId
    for (const agentId of components.store.readyAgentIds(projectId)) components.agentRuntime.kick(agentId)
    for (const callId of components.store.queuedDirectCallIds(projectId)) {
      void components.directCalls.kick(callId).catch((error: unknown) => {
        tryWriteLog(this.#shared.logs, {
          level: 'error',
          class: 'diagnostic',
          event: 'execution.kick.failed',
          component: 'project-runtime-manager',
          callId,
          ...(isLensError(error) ? { errorCode: error.code } : {})
        })
      })
    }
  }

  async #updateMetadataFor(projectId: string, components: BuiltComponents): Promise<void> {
    await this.#shared.events.updateMetadata({
      configDigest: this.#shared.config.activeDigest,
      pairDigest: this.#shared.pair.pairDigest,
      runtimeContractDigest: runtimeContractDigestFor(
        this.#shared.config.current,
        components.registry,
        this.#shared.adapterTarget
      )
    }, projectId)
  }

  startIdleEviction(maxIdleMs: number = DEFAULT_IDLE_EVICTION_MS): void {
    if (this.#evictionTimer !== undefined || this.#isClosed()) return
    this.#evictionTimer = setInterval(() => {
      void this.#evictIdle(maxIdleMs).catch((error: unknown) => {
        tryWriteLog(this.#shared.logs, {
          level: 'error',
          class: 'diagnostic',
          event: 'runtime.eviction.failed',
          component: 'project-runtime-manager',
          ...(isLensError(error) ? { errorCode: error.code } : {})
        })
      })
    }, Math.min(maxIdleMs, 5 * 60 * 1000))
    this.#evictionTimer.unref()
  }

  async #evictIdle(maxIdleMs: number): Promise<void> {
    if (this.#isClosed()) return
    const timestamp = Date.now()
    for (const [projectId, entry] of [...this.#cache.entries()]) {
      if (projectId === 'project:default') continue
      if (timestamp - entry.lastAccessedAt < maxIdleMs) continue
      const resources = this.#resourcesPromise === undefined ? null : await this.#resourcesPromise
      if (this.#isClosed()) return
      if (resources?.store.hasActiveRuntimeObjects(projectId) === true
        || entry.components.agentRuntime.hasActiveOperations()
        || entry.components.directCalls.unconfirmedCallIds().length > 0) {
        entry.lastAccessedAt = timestamp
        continue
      }
      await this.#evict(projectId, entry)
    }
  }

  async #evict(projectId: string, entry: CacheEntry): Promise<void> {
    if (this.#cache.get(projectId) !== entry) return
    const closing: ClosingEntry = {
      components: entry.components,
      promise: this.#closeRuntime(entry.components)
    }
    this.#closing.set(projectId, closing)
    this.#cache.delete(projectId)
    try {
      try {
        entry.unregisterValidator()
      } finally {
        await closing.promise
      }
    } finally {
      if (this.#closing.get(projectId) === closing) this.#closing.delete(projectId)
    }
  }

  closeAll(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise
    this.#closed = true
    const promise = this.#closeAll()
    this.#closePromise = promise
    return promise
  }

  async #closeAll(): Promise<void> {
    if (this.#evictionTimer !== undefined) clearInterval(this.#evictionTimer)
    this.#evictionTimer = undefined
    this.#unsubscribeConfig?.()
    this.#unsubscribeConfig = undefined
    const closingEntries = [...this.#closing.values()]
    await Promise.allSettled([...this.#building.values()])
    while (this.#closing.size > 0) {
      await Promise.allSettled([...this.#closing.values()].map((entry) => entry.promise))
    }
    const entries = [...this.#cache.values()]
    this.#cache.clear()
    for (const entry of entries) entry.unregisterValidator()
    const components = [...entries.map((entry) => entry.components), ...closingEntries.map((entry) => entry.components)]
      .filter((candidate, index, all) => all.indexOf(candidate) === index)
    await Promise.all(entries.map((entry) => this.#closeRuntime(entry.components)))
    let resources: SharedRuntimeResources | undefined
    try {
      resources = this.#resourcesPromise === undefined ? undefined : await this.#resourcesPromise
    } catch {
      return
    }
    if (resources === undefined) return
    const unconfirmedAttemptIds = components.flatMap((entry) => [...entry.agentRuntime.unconfirmedAttemptIds()])
    const unconfirmedCallIds = components.flatMap((entry) => [...entry.directCalls.unconfirmedCallIds()])
    try {
      await resources.store.finalizeShutdown({ unconfirmedAttemptIds, unconfirmedCallIds })
    } finally {
      resources.maintenance.stop()
      try {
        await resources.lspPool.close()
      } catch (error) {
        tryWriteLog(this.#shared.logs, {
          level: 'error',
          class: 'diagnostic',
          event: 'runtime.lsp_pool_close.failed',
          component: 'project-runtime-manager',
          ...(isLensError(error) ? { errorCode: error.code } : {})
        })
      }
      resources.store.close()
    }
  }

  async #closeRuntime(components: BuiltComponents): Promise<void> {
    const results = await Promise.allSettled([
      components.agentRuntime.shutdown(),
      components.directCalls.shutdown()
    ])
    for (const result of results) {
      if (result.status !== 'rejected') continue
      tryWriteLog(this.#shared.logs, {
        level: 'error',
        class: 'diagnostic',
        event: 'runtime.close.failed',
        component: 'project-runtime-manager',
        ...(isLensError(result.reason) ? { errorCode: result.reason.code } : {})
      })
    }
  }
}

function projectMetadataString(project: Readonly<Record<string, unknown>>, key: string): string {
  const value = project[key]
  if (typeof value !== 'string') {
    throw lensError('STORE_CONSTRAINT_FAILED', `Project metadata field ${key} is invalid.`, 503)
  }
  return value
}

function projectMetadataNullableString(project: Readonly<Record<string, unknown>>, key: string): string | null {
  const value = project[key]
  if (value === null) return null
  if (typeof value !== 'string') {
    throw lensError('STORE_CONSTRAINT_FAILED', `Project metadata field ${key} is invalid.`, 503)
  }
  return value
}
