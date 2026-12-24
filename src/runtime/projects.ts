import { digest } from '../core/codec.js'
import type { Json } from '../core/domain.js'
import type { ConfigRuntime } from '../config/runtime.js'
import type { Store } from '../store/store.js'
import type { ArtifactStore } from './artifacts.js'
import type { RegisteredCapability } from './capabilities.js'
import { CapabilityRegistry } from './capabilities.js'
import type { Scheduler } from './scheduler.js'
import type { AiModelGateway } from './model.js'
import type { AutoReviewer } from './review.js'
import { CallRuntime } from './calls.js'
import { ContextEngine } from './context.js'
import { AgentRuntime, type ShellDiscovery } from './agent.js'
import { KernelAdapter, kernelCapabilities } from './kernel-capabilities.js'
import { scanWorkspaceSkills, type SkillIssue, type SkillSource } from './skills.js'
import { webCapabilities } from '../adapters/web.js'
import { coreManifests, manifestSetDigest, type AdapterTarget } from './manifests.js'
import type { EventBus } from './events.js'
import type { AuthorityValidator } from '../contracts/authorization.js'

export interface ProjectRuntime {
  readonly projectId: string
  readonly registry: CapabilityRegistry
  readonly calls: CallRuntime
  readonly context: ContextEngine
  readonly agents: AgentRuntime
  contractDigest(): string
  capabilitiesDigest(): string
  refreshSkills(): void
  ensureSkills(force?: boolean): Promise<void>
  skillDiscovery(): { readonly available: boolean; readonly unsharedExecutors: readonly string[]; readonly sources: Readonly<Record<string, SkillSource>>; readonly issues: readonly SkillIssue[] }
}

export class ProjectRuntimes {
  readonly #runtimes = new Map<string, { readonly runtime: ProjectRuntime; lastAccessedAt: number }>()
  readonly sharedCapabilities: RegisteredCapability[]
  #evictionTimer: NodeJS.Timeout | undefined
  #evicting = false
  #closed = false

  constructor(
    readonly store: Store,
    readonly config: ConfigRuntime,
    readonly scheduler: Scheduler,
    readonly artifacts: ArtifactStore,
    readonly models: AiModelGateway,
    readonly reviewer: AutoReviewer,
    sharedCapabilities: readonly RegisteredCapability[],
    readonly target: AdapterTarget,
    readonly events: EventBus,
    readonly pinnedProjectId: string,
    readonly sharedWorkspace: (path: string, executorId?: string) => boolean = () => false,
    readonly options: {
      readonly authorize?: AuthorityValidator
      readonly discoverShells?: ShellDiscovery
      readonly retrySharedProbes?: (projectId: string) => Promise<void>
    } = {}
  ) { this.sharedCapabilities = [...sharedCapabilities] }

  get(projectId: string): ProjectRuntime {
    if (this.#closed) throw new Error('Project runtimes are closed.')
    this.store.getProject(projectId)
    const existing = this.#runtimes.get(projectId)
    if (existing !== undefined) {
      existing.lastAccessedAt = Date.now()
      return existing.runtime
    }
    const runtime = this.#build(projectId)
    this.#runtimes.set(projectId, { runtime, lastAccessedAt: Date.now() })
    return runtime
  }

  refresh(projectId: string): void {
    this.#runtimes.get(projectId)?.runtime.refreshSkills()
  }

  replaceSharedAdapter(adapterId: string, capabilities: readonly RegisteredCapability[]): void {
    const next = [...this.sharedCapabilities.filter(entry => entry.definition.adapterId !== adapterId), ...capabilities]
    const validation = new CapabilityRegistry(this.target)
    for (const capability of next) validation.register(capability)
    const updates = [...this.#runtimes.values()].map(({ runtime }) => ({
      runtime, previous: runtime.capabilitiesDigest(), apply: runtime.registry.prepareAdapterReplacement(adapterId, capabilities)
    }))
    for (const update of updates) update.apply()
    this.sharedCapabilities.splice(0, this.sharedCapabilities.length, ...next)
    for (const { runtime, previous } of updates) {
      const current = runtime.capabilitiesDigest()
      if (current !== previous) this.events.emit(runtime.projectId, this.store.stateRevision(), 'runtime.notice',
        { code: 'snapshot_required', component: 'capabilities', project_capabilities_digest: current })
    }
  }

  revokeClient(clientId: string): void {
    for (const entry of this.#runtimes.values()) entry.runtime.agents.revokeCompactions(clientId)
    const targets = this.store.authorityTargets(clientId)
    // Calls retain their original authority even when a later Run has a different owner.
    for (const { projectId, callId } of targets.calls) {
      const runtime = this.#runtimes.get(projectId)?.runtime
      if (runtime !== undefined) runtime.calls.cancel(projectId, callId)
      else this.store.decideCall(projectId, callId, 'cancel')
    }
    for (const { projectId, agentId } of targets.agents) {
      const runtime = this.#runtimes.get(projectId)?.runtime
      if (runtime !== undefined) runtime.agents.cancel(projectId, agentId, false, 'authorization revoked')
      else this.store.cancelAgent(projectId, agentId, false, 'authorization revoked')
    }
  }

  cancelIdleCompactions(): void {
    for (const entry of this.#runtimes.values()) entry.runtime.agents.cancelIdleCompactions()
  }

  startIdleEviction(maxIdleMs = 30 * 60 * 1000): void {
    if (this.#evictionTimer !== undefined || this.#closed) return
    this.#evictionTimer = setInterval(() => { void this.#evictIdle(maxIdleMs) }, Math.min(maxIdleMs, 5 * 60 * 1000))
    this.#evictionTimer.unref()
  }

  async close(): Promise<void> {
    this.#closed = true
    if (this.#evictionTimer !== undefined) clearInterval(this.#evictionTimer)
    this.#evictionTimer = undefined
    const runtimes = [...this.#runtimes.values()].map((entry) => entry.runtime)
    this.#runtimes.clear()
    const results = await Promise.allSettled(runtimes.map(async (runtime) => {
      const first = await Promise.allSettled([runtime.agents.close()])
      const second = await Promise.allSettled([runtime.calls.close(runtime.projectId)])
      const failures = [...first, ...second].filter((item): item is PromiseRejectedResult => item.status === 'rejected')
      if (failures.length > 0) throw new AggregateError(failures.map((item): unknown => item.reason), 'Project runtime cleanup failed.')
    }))
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failures.length > 0) throw new AggregateError(failures.map((result): unknown => result.reason), 'Project runtime cleanup failed.')
  }

  async #evictIdle(maxIdleMs: number): Promise<void> {
    if (this.#evicting || this.#closed) return
    this.#evicting = true
    const isClosed = (): boolean => this.#closed
    try {
      for (const [projectId, entry] of [...this.#runtimes]) {
        const timestamp = Date.now()
        if (isClosed() || projectId === this.pinnedProjectId || timestamp - entry.lastAccessedAt < maxIdleMs) continue
        if (entry.runtime.calls.archiving || entry.runtime.agents.hasActiveCompactions() || this.store.hasActiveRuntimeObjects(projectId)) {
          entry.lastAccessedAt = timestamp
          continue
        }
        this.#runtimes.delete(projectId)
        await entry.runtime.agents.close().catch(() => undefined)
        // Skip interruptProjectCalls on idle eviction: no active objects existed, and a fresh runtime
        // created concurrently for projectId must not have its newly queued calls interrupted.
        await entry.runtime.calls.close().catch(() => undefined)
      }
    } finally {
      this.#evicting = false
    }
  }

  #build(projectId: string): ProjectRuntime {
    const registry = new CapabilityRegistry(this.target, capabilityId => this.store.isSkillDisabled(projectId, capabilityId))
    for (const capability of this.sharedCapabilities) registry.register(capability)
    for (const capability of webCapabilities(() => this.config.current.config)) registry.register(capability)
    const context = new ContextEngine(this.store, registry)
    const calls = new CallRuntime(this.store, registry, this.scheduler, this.artifacts, this.events, this.options.authorize)
    const agents = new AgentRuntime(this.store, this.config, context, this.models, registry, calls, this.reviewer, this.events, () => refreshChangedSkills(), this.options.authorize, this.options.discoverShells)
    const kernel = new KernelAdapter(
      this.store,
      registry,
      this.config,
      (targetProjectId, agentId) => this.get(targetProjectId).agents.wake(targetProjectId, agentId),
      (targetProjectId, input, signal) => this.get(targetProjectId).agents.createSubagent(targetProjectId, input, signal),
      (targetProjectId, agentId, focus, signal, authorization) => this.get(targetProjectId).agents.compactFromTool(targetProjectId, agentId, focus, signal, authorization),
      (invocation) => agents.executeProgram(invocation),
      this.artifacts,
      (project, id) => calls.cancel(project, id),
      (project, target, background, source) => agents.cancel(project, target, background, source)
    )
    for (const capability of kernelCapabilities(kernel)) registry.register(capability)
    let cachedDefinitions: { key: string; value: string } | undefined
    const definitionsDigest = (): string => {
      const key = `${registry.version}\0${this.config.current.digest}\0${this.store.disabledSkills(projectId).join(',')}`
      if (cachedDefinitions?.key === key) return cachedDefinitions.value
      const value = digest(JSON.parse(JSON.stringify(registry.list())) as Json)
      cachedDefinitions = { key, value }
      return value
    }
    let skillSnapshots: ReadonlyMap<string, RegisteredCapability> = new Map()
    let discovery: ReturnType<ProjectRuntime['skillDiscovery']> = { available: false, unsharedExecutors: [], sources: {}, issues: [] }
    const skillInputs = () => {
      const paths: string[] = []
      const skipped = new Set<string>()
      for (const workspace of this.store.listWorkspaces(projectId)) {
        const executor = typeof workspace.executor_id === 'string' ? workspace.executor_id : 'remote'
        if (!Array.isArray(workspace.paths)) continue
        for (const path of workspace.paths) {
          if (typeof path !== 'string') continue
          if (this.sharedWorkspace(path, executor)) paths.push(path)
          else skipped.add(executor)
        }
      }
      return { paths, unsharedExecutors: [...skipped], settings: this.config.current.config.skills }
    }
    let lastScan: { inputs: string; unchanged: () => Promise<boolean> } | undefined
    let probing: Promise<void> | undefined
    const refreshChangedSkills = async (force = false): Promise<void> => {
      if (this.options.retrySharedProbes) {
        probing ??= this.options.retrySharedProbes(projectId).finally(() => { probing = undefined })
        await probing
      }
      const current = lastScan
      if (!force && current && current.inputs === JSON.stringify(skillInputs()) && await current.unchanged()) return
      refreshSkills()
    }
    const refreshSkills = (): void => {
      const previous = definitionsDigest()
      const inputs = skillInputs()
      let skills: readonly RegisteredCapability[]
      try {
        const scan = scanWorkspaceSkills(inputs.paths, skillSnapshots, inputs.settings)
        lastScan = { inputs: JSON.stringify(inputs), unchanged: scan.unchanged }
        skills = scan.capabilities
        skillSnapshots = scan.snapshots
        discovery = { available: inputs.paths.length > 0, unsharedExecutors: inputs.unsharedExecutors, sources: scan.sources, issues: scan.issues }
      } catch {
        // Keep the last complete catalog when a Workspace temporarily becomes inaccessible.
        lastScan = undefined
        discovery = { ...discovery, available: false }
        this.events.emit(projectId, this.store.stateRevision(), 'runtime.notice', { code: 'skill_refresh_failed', component: 'capabilities', message: 'Workspace Skills could not be refreshed; the previous catalog remains active.' })
        return
      }
      registry.replaceKind('skill', skills)
      const updatedDigest = definitionsDigest()
      if (updatedDigest !== previous) {
        this.events.emit(projectId, this.store.stateRevision(), 'runtime.notice', { code: 'snapshot_required', component: 'capabilities', project_capabilities_digest: updatedDigest })
      }
    }
    let cachedContract: { key: string; value: string } | undefined
    const contractDigest = (): string => {
      const key = `${registry.version}\0${this.config.current.digest}`
      if (cachedContract?.key === key) return cachedContract.value
      const value = digest({
        manifests: manifestSetDigest([...coreManifests(this.config.current.config), ...registry.contractManifests()], this.target),
        capabilities: JSON.parse(JSON.stringify(registry.list().filter(definition => definition.kind !== 'skill'))) as Json
      })
      cachedContract = { key, value }
      return value
    }
    refreshSkills()
    return {
      projectId,
      registry,
      calls,
      context,
      agents,
      refreshSkills,
      ensureSkills: refreshChangedSkills,
      skillDiscovery: () => discovery,
      capabilitiesDigest: definitionsDigest,
      contractDigest
    }
  }
}
