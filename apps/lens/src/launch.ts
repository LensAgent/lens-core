import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { ServerOptions } from 'node:https'
import type { FastifyInstance } from 'fastify'
import {
  createReadinessState,
  createServer,
  type ReadinessBlocker
} from '../../server/src/http/server.js'
import {
  CORE_ACCESS_CONTRACT,
  PORT_CONTRACT_VERSIONS,
  isLensError,
  lensError,
  type AdapterManifest,
  type AdapterPlatform,
  type AdapterRuntime
} from '../../../packages/contracts/src/index.js'
import { digestJson } from '../../server/src/shared/codec.js'
import { PairStore } from '../../server/src/modules/access/pair-store.js'
import { AgentRuntime } from '../../server/src/modules/agent/runtime.js'
import {
  adapterManifestSetDigest,
  assertAdapterManifestSet,
  coreRuntimeAdapterManifests,
  type AdapterRuntimeTarget
} from '../../server/src/modules/adapters/manifests.js'
import { registerCoreCapabilities } from '../../server/src/modules/capability/core.js'
import { CapabilityRegistry } from '../../server/src/modules/capability/registry.js'
import { LspClientPool } from '../../server/src/modules/capability/lsp-client.js'
import { ConfigRuntime } from '../../server/src/modules/config/runtime.js'
import { EventBus } from '../../server/src/modules/events/event-bus.js'
import { DirectCallRuntime } from '../../server/src/modules/execution/direct-call-runtime.js'
import { ArtifactCoordinator } from '../../server/src/modules/execution/artifact-coordinator.js'
import { registerMcpCapabilities } from '../../server/src/modules/mcp/adapter.js'
import { MaintenanceController } from '../../server/src/modules/maintenance/controller.js'
import { createModelGateway } from '../../server/src/modules/model/model-gateway.js'
import { AgentOpsRecorder } from '../../server/src/modules/observability/agent-ops.js'
import { HttpTraceRecorder } from '../../server/src/modules/observability/http-trace.js'
import { MetricsRegistry } from '../../server/src/modules/observability/metrics.js'
import {
  DEFAULT_ROTATING_JSONL_SETTINGS,
  RotatingJsonlSink
} from '../../server/src/modules/observability/rotating-jsonl-sink.js'
import { StructuredLogRecorder, tryWriteLog } from '../../server/src/modules/observability/structured-log.js'
import { openDatabase } from '../../server/src/modules/store/database.js'
import { ContentAddressedStore } from '../../server/src/modules/store/content-store.js'
import { SqliteEventLog } from '../../server/src/modules/store/event-log.js'
import { LensStore } from '../../server/src/modules/store/store.js'

export interface LaunchOptions {
  readonly workspaceRoot?: string
  readonly configPath?: string
  readonly pairPath?: string
  readonly runtime?: AdapterRuntime
  readonly logs?: StructuredLogRecorder
}

export async function launch(options: LaunchOptions = {}): Promise<{ close(): Promise<void>; url: string }> {
  const workspaceRoot = resolve(options.workspaceRoot ?? process.cwd())
  const config = new ConfigRuntime(resolve(workspaceRoot, options.configPath ?? 'config/lens.jsonc'))
  await config.loadInitial()
  const adapterTarget: AdapterRuntimeTarget = {
    platform: hostPlatform(),
    runtime: options.runtime ?? 'node'
  }
  assertAdapterManifestSet(coreRuntimeAdapterManifests(config.current), adapterTarget)
  const tls = await loadTls(config.current.tls, workspaceRoot)
  const readiness = createReadinessState()
  const logs = options.logs ?? new StructuredLogRecorder()
  const agentOps = new AgentOpsRecorder()
  const metrics = new MetricsRegistry()
  const traces = new HttpTraceRecorder(config.current.observability?.traces?.capacity ?? 4096)
  const logSettings = config.current.observability?.logs
  const rotatingLogSink = logSettings?.enabled === false
    ? null
    : new RotatingJsonlSink(workspaceRoot, {
        path: logSettings?.path ?? DEFAULT_ROTATING_JSONL_SETTINGS.path,
        maxFileBytes: logSettings?.maxFileBytes ?? DEFAULT_ROTATING_JSONL_SETTINGS.maxFileBytes,
        maxFiles: logSettings?.maxFiles ?? DEFAULT_ROTATING_JSONL_SETTINGS.maxFiles,
        retentionDays: logSettings?.retentionDays ?? DEFAULT_ROTATING_JSONL_SETTINGS.retentionDays
      })
  const unsubscribeLogSink = rotatingLogSink === null ? undefined : logs.subscribe(rotatingLogSink.write)
  const pair = new PairStore(resolve(workspaceRoot, options.pairPath ?? 'config/pair.json'))
  const events = new EventBus({
    configDigest: config.activeDigest,
    pairDigest: pair.pairDigest,
    runtimeContractDigest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000'
  }, config.current.sse)
  const slots: { components: BuiltComponents | null } = { components: null }
  const server: FastifyInstance = createServer({
    workspaceRoot,
    config,
    pair,
    get store() { return requireComponent(slots, 'store') },
    get registry() { return requireComponent(slots, 'registry') },
    events,
    get directCalls() { return requireComponent(slots, 'directCalls') },
    get agentRuntime() { return requireComponent(slots, 'agentRuntime') },
    readiness,
    agentOps,
    logs,
    metrics,
    traces,
    ...(tls === undefined ? {} : { tls })
  })
  events.start()
  await server.listen({ host: config.current.listen.host, port: config.current.listen.port })
  const built = await buildComponents({
    workspaceRoot, config, pair, events, adapterTarget, agentOps, logs, metrics
  })
  const components = built.ok ? built.components : null
  slots.components = components
  readiness.blocker = built.ok ? null : built.blocker
  let stopConfigWatcher: (() => void) | undefined
  let stopPairWatcher: (() => void) | undefined
  let unsubscribeConfig: (() => void) | undefined
  let unsubscribePair: (() => void) | undefined
  if (components !== null && readiness.blocker === null) {
    components.directCalls.setAgentReadyHandler((agentId) => components.agentRuntime.kick(agentId))
    unsubscribeConfig = config.subscribe((current) => {
      components.directCalls.updateLimits({
        instanceMax: current.concurrency.instanceMax,
        perAdapterMax: current.concurrency.perAdapterMax,
        perStepMax: current.concurrency.perStepMax
      })
    })
    unsubscribePair = pair.subscribe((change) => {
      void events.updateMetadata({
        configDigest: config.activeDigest,
        pairDigest: change.pairDigest,
        runtimeContractDigest: activeRuntimeContractDigest(config.current, components.registry, adapterTarget)
      })
      for (const clientId of change.revokedClientIds) events.closeClient(clientId)
    })
    stopConfigWatcher = config.startWatching(() => {
      void events.updateMetadata({
        configDigest: config.activeDigest,
        pairDigest: pair.pairDigest,
        runtimeContractDigest: activeRuntimeContractDigest(config.current, components.registry, adapterTarget)
      })
    }, (error) => {
      events.publish({ kind: 'runtime.notice', code: 'config_reload_failed', occurred_at: new Date().toISOString() })
      void error
    })
    stopPairWatcher = pair.startWatching((error) => {
      events.publish({ kind: 'runtime.notice', code: 'pair_reload_failed', occurred_at: new Date().toISOString() })
      void error
    })
    for (const agentId of components.store.readyAgentIds()) components.agentRuntime.kick(agentId)
    for (const call of components.store.callsPage({ state: 'QUEUED' }).items) {
      const callId = call.call_id
      if (typeof callId === 'string') void components.directCalls.kick(callId)
    }
    components.maintenance.start()
    readiness.mode = 'full'
  }
  const protocol = config.current.tls.enabled ? 'https' : 'http'
  let closing = false
  return {
    url: `${protocol}://${config.current.listen.host}:${config.current.listen.port}`,
    close: async () => {
      if (closing) return
      closing = true
      stopConfigWatcher?.()
      stopPairWatcher?.()
      unsubscribeConfig?.()
      unsubscribePair?.()
      components?.maintenance.stop()
      const serverClosing = server.close()
      const runtimeClosing = components === null
        ? Promise.resolve()
        : Promise.all([
            components.agentRuntime.shutdown(),
            components.directCalls.shutdown(),
            components.lspPool.close()
          ]).then(() => undefined)
      events.stop()
      if (components !== null) {
        await runtimeClosing
        await components.store.finalizeShutdown({
          unconfirmedAttemptIds: components.agentRuntime.unconfirmedAttemptIds(),
          unconfirmedCallIds: components.directCalls.unconfirmedCallIds()
        })
      }
      await serverClosing
      if (components !== null) components.store.close()
      unsubscribeLogSink?.()
      await rotatingLogSink?.close()
    }
  }
}

interface BuiltComponents {
  readonly maintenance: MaintenanceController
  readonly store: LensStore
  readonly registry: CapabilityRegistry
  readonly directCalls: DirectCallRuntime
  readonly agentRuntime: AgentRuntime
  readonly lspPool: LspClientPool
}

type BuildResult =
  | { readonly ok: true; readonly components: BuiltComponents }
  | { readonly ok: false; readonly blocker: ReadinessBlocker }

async function buildComponents(input: {
  readonly workspaceRoot: string
  readonly config: ConfigRuntime
  readonly pair: PairStore
  readonly events: EventBus
  readonly adapterTarget: AdapterRuntimeTarget
  readonly agentOps: AgentOpsRecorder
  readonly logs: StructuredLogRecorder
  readonly metrics: MetricsRegistry
}): Promise<BuildResult> {
  let blocker: ReadinessBlocker | null = null
  try {
    await input.pair.loadInitial()
  } catch {
    blocker = { code: 'PAIR_FILE_INVALID', message: 'The pair file is invalid.' }
  }
  if (blocker !== null) return { ok: false, blocker }
  const eventLogSettings = input.config.current.persistence?.eventLog
  let eventLog: SqliteEventLog | undefined
  if (eventLogSettings?.enabled === true) {
    const candidate = new SqliteEventLog({
      path: resolve(
        input.workspaceRoot,
        eventLogSettings.path ?? 'data/lens.events.jsonl'
      ),
      fsync: eventLogSettings.fsync === true
    })
    try {
      candidate.lastDigest()
      eventLog = candidate
    } catch (error) {
      tryWriteLog(input.logs, {
        level: 'warn',
        class: 'diagnostic',
        event: 'storage.event_log.disabled',
        component: 'launch',
        ...(error instanceof Error ? { errorCode: 'EVENT_LOG_INVALID' } : {})
      })
    }
  }
  let database: ReturnType<typeof openDatabase>
  try {
    database = openDatabase(input.workspaceRoot, input.config.current.database.path, {
      captureMutations: eventLog !== undefined
    })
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
      root: resolve(input.workspaceRoot, input.config.current.artifacts.directory),
      mode: input.config.current.persistence?.contentStore?.mode ?? 'filesystem',
      coordinator: artifacts
    })
    const runtimeStore = new LensStore(
      database, input.events, artifacts, input.logs, eventLog, input.metrics
    )
    store = runtimeStore
    const registry = new CapabilityRegistry()
    const lspPool = new LspClientPool()
    const directCalls = new DirectCallRuntime(store, registry, input.workspaceRoot, {
      instanceMax: input.config.current.concurrency.instanceMax,
      perAdapterMax: input.config.current.concurrency.perAdapterMax,
      perStepMax: input.config.current.concurrency.perStepMax
    }, resolve(input.workspaceRoot, input.config.current.artifacts.directory), artifacts, (definition) =>
      definition.adapterId === 'core.terminal-command-run'
        ? input.config.current.worker.outputLimitBytes
        : definition.outputLimitBytes, input.logs, contentStore)
    const agentRuntime = new AgentRuntime(
      store,
      input.config,
      registry,
      directCalls,
      input.events,
      input.workspaceRoot,
      createModelGateway(),
      undefined,
      input.agentOps,
      input.logs
    )
    const maintenance = new MaintenanceController({
      store,
      artifactCoordinator: artifacts,
      workspaceRoot: input.workspaceRoot,
      artifactDirectory: input.config.current.artifacts.directory,
      historyRetention: () => input.config.current.historyRetention,
      events: input.events
    })
    registerCoreCapabilities(registry, {
      store,
      workspaceRoot: input.workspaceRoot,
      workerSettings: () => input.config.current.worker,
      capabilityInputSettings: () => ({
        searchResultMaxTokens: input.config.current.capabilityInput?.searchResultMaxTokens
          ?? 4000
      }),
      lspSettings: () => input.config.current.lspServers ?? {},
      createSubagent: (subagentInput) => agentRuntime.createSubagent(subagentInput),
      policyForCapability: (agentId, capabilityId) => {
        const agent = runtimeStore.agentDetail(agentId).agent as Readonly<Record<string, unknown>>
        const presetName = typeof agent.policy_preset === 'string' ? agent.policy_preset : null
        return presetName === null
          ? undefined
          : input.config.current.policyPresets[presetName]?.capabilities[capabilityId]
      },
      compactContext: async (agentId) => {
        const detail = runtimeStore.agentDetail(agentId) as Readonly<Record<string, unknown>>
        const session = detail.session as Readonly<Record<string, unknown>>
        const contextRevision = typeof session.context_revision === 'number' ? session.context_revision : 0
        return agentRuntime.compact(agentId, contextRevision)
      },
      logs: input.logs,
      lspPool
    })
    await registerMcpCapabilities(registry, input.config.current, input.logs)
    input.config.registerSemanticValidator((current) => registry.configReferenceIssues(current))
    assertAdapterManifestSet([
      ...coreRuntimeAdapterManifests(input.config.current),
      ...registry.adapterManifests()
    ], input.adapterTarget)
    recoveryStarted = true
    await store.recoverRuntime()
    recoveryCompleted = true
    await input.events.updateMetadata({
      configDigest: input.config.activeDigest,
      pairDigest: input.pair.pairDigest,
      runtimeContractDigest: activeRuntimeContractDigest(input.config.current, registry, input.adapterTarget)
    })
    return {
      ok: true,
      components: { maintenance, store, registry, directCalls, agentRuntime, lspPool }
    }
  } catch (error) {
    if (store === undefined) database.close()
    else store.close()
    if (recoveryStarted && !recoveryCompleted) {
      return { ok: false, blocker: { code: 'RECOVERY_INCOMPLETE', message: 'Runtime recovery did not complete.' } }
    }
    if (isLensError(error) && (
      error.code === 'ADAPTER_INCOMPATIBLE'
      || error.code === 'CONFIG_INVALID'
    )) {
      return { ok: false, blocker: { code: error.code, message: error.safeMessage } }
    }
    return { ok: false, blocker: { code: 'INTERNAL_ERROR', message: 'The runtime components could not be initialized.' } }
  }
}

function requireComponent<Key extends keyof BuiltComponents>(
  slots: { readonly components: BuiltComponents | null },
  key: Key
): BuiltComponents[Key] {
  const components = slots.components
  if (components === null) throw new Error('Runtime components are not initialized.')
  return components[key]
}

function runtimeContractDigest(registryDigest: string, adapterManifestDigest: string): string {
  return digestJson({
    version: 'runtime-contract-v1',
    access_contract: CORE_ACCESS_CONTRACT,
    port_contract_versions: PORT_CONTRACT_VERSIONS,
    registry_digest: registryDigest,
    adapter_manifest_digest: adapterManifestDigest
  })
}

function activeRuntimeContractDigest(
  config: Readonly<ConfigRuntime['current']>,
  registry: CapabilityRegistry,
  target: AdapterRuntimeTarget
): string {
  const manifests: readonly AdapterManifest[] = [
    ...coreRuntimeAdapterManifests(config),
    ...registry.adapterManifests()
  ]
  assertAdapterManifestSet(manifests, target)
  return runtimeContractDigest(registry.digest, adapterManifestSetDigest(manifests))
}

function hostPlatform(): AdapterPlatform {
  if (process.arch === 'x64' && process.platform === 'win32') return 'windows-x64'
  if (process.arch === 'x64' && process.platform === 'linux') return 'linux-x64'
  if (process.platform === 'darwin') {
    if (process.arch === 'x64') return 'darwin-x64'
    if (process.arch === 'arm64') return 'darwin-arm64'
  }
  throw lensError('ADAPTER_INCOMPATIBLE', 'The host platform is not supported by v1 Adapter manifests.', 503)
}

async function loadTls(
  tls: { readonly enabled: boolean; readonly certFile: string | null; readonly keyFile: string | null },
  workspaceRoot: string
): Promise<ServerOptions | undefined> {
  if (!tls.enabled) return undefined
  if (tls.certFile === null || tls.keyFile === null) throw new Error('TLS files are required.')
  return {
    cert: await readFile(resolve(workspaceRoot, tls.certFile)),
    key: await readFile(resolve(workspaceRoot, tls.keyFile))
  }
}
