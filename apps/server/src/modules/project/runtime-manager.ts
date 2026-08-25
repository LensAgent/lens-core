// ProjectRuntimeManager: lazily builds and caches one full set of runtime
// components (LensStore + its SQLite DB, CapabilityRegistry, DirectCallRuntime,
// AgentRuntime, MaintenanceController, LspClientPool) per Project, keyed by
// project_id. Config, PairStore, EventBus, and the ExecutorClient connection
// stay shared/global across all projects (see docs/design/multi-project-support-plan.md
// section 2.2) — only the things that are inherently tied to one physical
// root/database/artifacts directory are built per project.
//
// This factory function (`buildProjectComponents`) is the same logic that
// used to live as a process-wide, called-once `buildComponents()` in
// apps/lens/src/launch.ts — moved here and parameterized so it can be called
// once per project instead.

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
import { LensStore } from '../store/store.js'
import type { ExecutorClient } from '../executor/client.js'
import type { BuiltComponents } from './types.js'
import type { ProjectRegistry, ProjectRegistryRecord } from './registry.js'
import { ProjectScopedEventBus } from './scoped-event-bus.js'

export interface ProjectBuildBlocker {
  readonly code: string
  readonly message: string
}

type BuildResult =
  | { readonly ok: true; readonly components: BuiltComponents; readonly unregisterValidator: () => void }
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
  // Where lens-core itself is installed. This is not a Project Workspace.
  // `migrations/*.sql` always live here regardless of which arbitrary user
  // folder a Project points at; database.ts's `openDatabase()` resolves
  // migration files relative to whatever its first argument is, so this
  // must be passed as that first argument, with the project's own
  // (already-absolute) `db_path` as the second — `path.resolve()` discards
  // the first argument whenever the second is already absolute, so the
  // actual DB file still ends up at the project's own path.
  readonly installRoot: string
}

export async function buildProjectComponents(
  record: ProjectRegistryRecord,
  shared: ProjectRuntimeSharedDeps
): Promise<BuildResult> {
  const initialWorkspacePaths = record.initial_workspace_paths
  const eventLogSettings = shared.config.current.persistence?.eventLog
  let eventLog: SqliteEventLog | undefined
  if (eventLogSettings?.enabled === true) {
    const candidate = new SqliteEventLog({
      path: resolve(shared.installRoot, eventLogSettings.path ?? 'data/lens.events.jsonl'),
      fsync: eventLogSettings.fsync === true
    })
    try {
      candidate.lastDigest()
      eventLog = candidate
    } catch (error) {
      tryWriteLog(shared.logs, {
        level: 'warn',
        class: 'diagnostic',
        event: 'storage.event_log.disabled',
        component: 'project-runtime-manager',
        ...(error instanceof Error ? { errorCode: 'EVENT_LOG_INVALID' } : {})
      })
    }
  }
  let database: ReturnType<typeof openDatabase>
  try {
    database = openDatabase(shared.installRoot, record.db_path, { captureMutations: eventLog !== undefined })
  } catch (error) {
    if (isLensError(error) && error.code === 'MIGRATION_FAILED') {
      return { ok: false, blocker: { code: error.code, message: error.safeMessage } }
    }
    return { ok: false, blocker: { code: 'STORE_UNAVAILABLE', message: 'The SQLite Store could not be opened.' } }
  }
  let store: LensStore | undefined
  let recoveryStarted = false
  let recoveryCompleted = false
  try {
    const artifacts = new ArtifactCoordinator()
    const contentStore = new ContentAddressedStore({
      root: record.artifacts_dir,
      mode: shared.config.current.persistence?.contentStore?.mode ?? 'filesystem',
      coordinator: artifacts
    })
    const runtimeStore = new LensStore(
      database, new ProjectScopedEventBus(shared.events, record.project_id), artifacts, shared.logs, eventLog, shared.metrics
    )
    store = runtimeStore
    await runtimeStore.bootstrapProject({
      projectId: record.project_id,
      name: record.name,
      initialWorkspacePaths,
      archivedAt: record.archived_at,
      createdAt: record.created_at,
      updatedAt: record.updated_at
    })
    const registry = new CapabilityRegistry()
    const lspPool = new LspClientPool()
    const directCalls = new DirectCallRuntime(store, registry, record.project_id, {
      instanceMax: shared.config.current.concurrency.instanceMax,
      perAdapterMax: shared.config.current.concurrency.perAdapterMax,
      perStepMax: shared.config.current.concurrency.perStepMax
    }, record.artifacts_dir, artifacts, (definition) =>
      definition.adapterId === 'core.terminal-command-run'
        ? shared.config.current.worker.outputLimitBytes
        : definition.outputLimitBytes, shared.logs, contentStore)
    const agentRuntime = new AgentRuntime(
      store, shared.config, registry, directCalls, new ProjectScopedEventBus(shared.events, record.project_id), record.project_id,
      createModelGateway(), undefined, shared.agentOps, shared.logs
    )
    const maintenance = new MaintenanceController({
      store,
      artifactCoordinator: artifacts,
      installRoot: shared.installRoot,
      artifactDirectory: record.artifacts_dir,
      historyRetention: () => shared.config.current.historyRetention,
      events: new ProjectScopedEventBus(shared.events, record.project_id)
    })
    registerCoreCapabilities(registry, {
      store,
      workspacePaths: () => runtimeStore.workspacePathsForProject(record.project_id),
      executor: shared.executor,
      workerSettings: () => shared.config.current.worker,
      capabilityInputSettings: () => ({
        searchResultMaxTokens: shared.config.current.capabilityInput?.searchResultMaxTokens ?? 4000
      }),
      lspSettings: () => shared.config.current.lspServers ?? {},
      createSubagent: (subagentInput) => agentRuntime.createSubagent(subagentInput),
      policyForCapability: (agentId, capabilityId) => {
        const agent = runtimeStore.agentDetail(agentId).agent as Readonly<Record<string, unknown>>
        const presetName = typeof agent.policy_preset === 'string' ? agent.policy_preset : null
        return presetName === null ? undefined : shared.config.current.policyPresets[presetName]?.capabilities[capabilityId]
      },
      compactContext: async (agentId) => {
        const detail = runtimeStore.agentDetail(agentId) as Readonly<Record<string, unknown>>
        const session = detail.session as Readonly<Record<string, unknown>>
        const contextRevision = typeof session.context_revision === 'number' ? session.context_revision : 0
        return agentRuntime.compact(agentId, contextRevision)
      },
      logs: shared.logs,
      lspPool
    })
    await registerMcpCapabilities(registry, shared.config.current, shared.logs)
    const unregisterValidator = shared.config.registerSemanticValidator(
      (current) => registry.configReferenceIssues(current)
    )
    assertAdapterManifestSet([
      ...coreRuntimeAdapterManifests(shared.config.current),
      ...registry.adapterManifests()
    ], shared.adapterTarget)
    recoveryStarted = true
    await store.recoverRuntime()
    recoveryCompleted = true
    return {
      ok: true,
      unregisterValidator,
      components: {
        maintenance, store, registry, directCalls, agentRuntime, lspPool,
        executor: shared.executor, projectId: record.project_id,
        artifactsDir: record.artifacts_dir
      }
    }
  } catch (error) {
    if (store === undefined) database.close()
    else store.close()
    if (recoveryStarted && !recoveryCompleted) {
      return { ok: false, blocker: { code: 'RECOVERY_INCOMPLETE', message: 'Runtime recovery did not complete.' } }
    }
    if (isLensError(error) && (error.code === 'ADAPTER_INCOMPATIBLE' || error.code === 'CONFIG_INVALID')) {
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

const DEFAULT_IDLE_EVICTION_MS = 30 * 60 * 1000

export class ProjectRuntimeManager {
  readonly #registry: ProjectRegistry
  readonly #shared: ProjectRuntimeSharedDeps
  readonly #cache = new Map<string, CacheEntry>()
  readonly #building = new Map<string, Promise<BuildResult>>()
  #evictionTimer: NodeJS.Timeout | undefined

  constructor(registry: ProjectRegistry, shared: ProjectRuntimeSharedDeps) {
    this.#registry = registry
    this.#shared = shared
  }

  async get(projectId: string): Promise<BuiltComponents> {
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

  isBuilt(projectId: string): boolean {
    return this.#cache.has(projectId)
  }

  async #build(projectId: string): Promise<BuildResult> {
    const existingPromise = this.#building.get(projectId)
    if (existingPromise !== undefined) return existingPromise
    const record = this.#registry.get(projectId)
    const promise = buildProjectComponents(record, this.#shared)
    this.#building.set(projectId, promise)
    try {
      const result = await promise
      if (result.ok) {
        this.#cache.set(projectId, {
          components: result.components,
          unregisterValidator: result.unregisterValidator,
          lastAccessedAt: Date.now()
        })
        const detail = result.components.store.projectDetail(projectId) as Readonly<Record<string, unknown>>
        const summary = detail.project as Readonly<Record<string, unknown>>
        try {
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
      return result
    } finally {
      this.#building.delete(projectId)
    }
  }

  // Called once at boot for the migrated 'project:default' entry so its
  // recovery/maintenance/agent-kick wiring runs eagerly, matching today's
  // process-wide startup behavior exactly. Newly created projects build
  // lazily on first `get()` instead.
  async buildEagerly(projectId: string): Promise<BuiltComponents> {
    return this.get(projectId)
  }

  startIdleEviction(maxIdleMs: number = DEFAULT_IDLE_EVICTION_MS): void {
    if (this.#evictionTimer !== undefined) return
    this.#evictionTimer = setInterval(() => { void this.#evictIdle(maxIdleMs) }, Math.min(maxIdleMs, 5 * 60 * 1000))
    this.#evictionTimer.unref()
  }

  async #evictIdle(maxIdleMs: number): Promise<void> {
    const now = Date.now()
    for (const [projectId, entry] of [...this.#cache.entries()]) {
      if (projectId === 'project:default') continue
      if (now - entry.lastAccessedAt < maxIdleMs) continue
      this.#cache.delete(projectId)
      entry.unregisterValidator()
      await this.#close(entry.components)
    }
  }

  async closeAll(): Promise<void> {
    if (this.#evictionTimer !== undefined) clearInterval(this.#evictionTimer)
    const entries = [...this.#cache.values()]
    this.#cache.clear()
    await Promise.all(entries.map((entry) => {
      entry.unregisterValidator()
      return this.#close(entry.components)
    }))
  }

  async #close(components: BuiltComponents): Promise<void> {
    components.maintenance.stop()
    await Promise.all([
      components.agentRuntime.shutdown(),
      components.directCalls.shutdown(),
      components.lspPool.close()
    ])
    await components.store.finalizeShutdown({
      unconfirmedAttemptIds: components.agentRuntime.unconfirmedAttemptIds(),
      unconfirmedCallIds: components.directCalls.unconfirmedCallIds()
    })
    components.store.close()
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
