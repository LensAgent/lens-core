import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { ServerOptions } from 'node:https'
import type { FastifyInstance } from 'fastify'
import {
  createHealthOnlyServer,
  createReadinessState,
  createServer,
  type ReadinessBlocker
} from '../../server/src/http/server.js'
import { PairStore } from '../../server/src/modules/access/pair-store.js'
import { AgentRuntime } from '../../server/src/modules/agent/runtime.js'
import { registerCoreCapabilities } from '../../server/src/modules/capability/core.js'
import { CapabilityRegistry } from '../../server/src/modules/capability/registry.js'
import { ConfigRuntime } from '../../server/src/modules/config/runtime.js'
import { EventBus } from '../../server/src/modules/events/event-bus.js'
import { DirectCallRuntime } from '../../server/src/modules/execution/direct-call-runtime.js'
import { ArtifactCoordinator } from '../../server/src/modules/execution/artifact-coordinator.js'
import { PluginRuntime } from '../../server/src/modules/plugins/runtime.js'
import { MaintenanceController } from '../../server/src/modules/maintenance/controller.js'
import { openDatabase } from '../../server/src/modules/store/database.js'
import { LensStore } from '../../server/src/modules/store/store.js'

export interface LaunchOptions {
  readonly workspaceRoot?: string
  readonly configPath?: string
  readonly pairPath?: string
}

export async function launch(options: LaunchOptions = {}): Promise<{ close(): Promise<void>; url: string }> {
  const workspaceRoot = resolve(options.workspaceRoot ?? process.cwd())
  const config = new ConfigRuntime(resolve(workspaceRoot, options.configPath ?? 'config/lens.jsonc'))
  await config.loadInitial()
  const tls = await loadTls(config.current.tls, workspaceRoot)
  const readiness = createReadinessState()
  const pair = new PairStore(resolve(workspaceRoot, options.pairPath ?? 'config/pair.json'))
  const events = new EventBus({
    configDigest: config.activeDigest,
    pairDigest: pair.pairDigest,
    runtimeContractDigest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000'
  }, config.current.sse)
  const built = await buildComponents({
    workspaceRoot,
    config,
    pair,
    pluginsDirectory: resolve(workspaceRoot, config.current.plugins?.directory ?? 'plugins'),
    events
  })
  const components = built.ok ? built.components : null
  readiness.blocker = built.ok ? null : built.blocker
  let server: FastifyInstance
  if (components !== null) {
    const pluginAccessPort = components.plugins.accessPort()
    server = createServer({
      workspaceRoot,
      config,
      pair,
      store: components.store,
      registry: components.registry,
      events,
      directCalls: components.directCalls,
      agentRuntime: components.agentRuntime,
      plugins: components.plugins.snapshots,
      accessContract: components.plugins.accessContract(),
      readiness,
      ...(pluginAccessPort === undefined ? {} : { accessPort: pluginAccessPort }),
      ...(tls === undefined ? {} : { tls })
    })
  } else {
    server = createHealthOnlyServer({ events, readiness, ...(tls === undefined ? {} : { tls }) })
  }
  events.start()
  await server.listen({ host: config.current.listen.host, port: config.current.listen.port })
  let stopConfigWatcher: (() => void) | undefined
  let stopPairWatcher: (() => void) | undefined
  let stopPluginWatcher: (() => void) | undefined
  let unsubscribeConfig: (() => void) | undefined
  let unsubscribePair: (() => void) | undefined
  if (components !== null) {
    try {
      await components.store.recoverRuntime()
    } catch {
      readiness.blocker = { code: 'RECOVERY_INCOMPLETE', message: 'Runtime recovery did not complete.' }
    }
  }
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
      events.updateMetadata({
        configDigest: config.activeDigest,
        pairDigest: change.pairDigest,
        runtimeContractDigest: components.registry.digest
      })
      for (const clientId of change.revokedClientIds) events.closeClient(clientId)
    })
    stopConfigWatcher = config.startWatching(() => {
      events.updateMetadata({
        configDigest: config.activeDigest,
        pairDigest: pair.pairDigest,
        runtimeContractDigest: components.registry.digest
      })
    }, (error) => {
      events.publish({ kind: 'runtime.notice', code: 'config_reload_failed', occurred_at: new Date().toISOString() })
      void error
    })
    stopPairWatcher = pair.startWatching((error) => {
      events.publish({ kind: 'runtime.notice', code: 'pair_reload_failed', occurred_at: new Date().toISOString() })
      void error
    })
    stopPluginWatcher = components.plugins.startWatching(() => {
      events.updateMetadata({
        configDigest: config.activeDigest,
        pairDigest: pair.pairDigest,
        runtimeContractDigest: components.registry.digest
      })
    }, (error) => {
      events.publish({ kind: 'runtime.notice', code: 'plugin_reload_failed', occurred_at: new Date().toISOString() })
      void error
    })
    for (const agentId of components.store.readyAgentIds()) components.agentRuntime.kick(agentId)
    for (const call of components.store.callsPage(undefined, 'QUEUED').items) {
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
      stopPluginWatcher?.()
      unsubscribeConfig?.()
      unsubscribePair?.()
      components?.maintenance.stop()
      const serverClosing = server.close()
      events.stop()
      if (components !== null) {
        await Promise.all([
          components.agentRuntime.shutdown(),
          components.directCalls.shutdown()
        ])
        await components.store.finalizeShutdown({
          unconfirmedAttemptIds: components.agentRuntime.unconfirmedAttemptIds(),
          unconfirmedCallIds: components.directCalls.unconfirmedCallIds()
        })
      }
      await serverClosing
      if (components !== null) components.store.close()
    }
  }
}

interface BuiltComponents {
  readonly plugins: PluginRuntime
  readonly maintenance: MaintenanceController
  readonly store: LensStore
  readonly registry: CapabilityRegistry
  readonly directCalls: DirectCallRuntime
  readonly agentRuntime: AgentRuntime
}

type BuildResult =
  | { readonly ok: true; readonly components: BuiltComponents }
  | { readonly ok: false; readonly blocker: ReadinessBlocker }

async function buildComponents(input: {
  readonly workspaceRoot: string
  readonly config: ConfigRuntime
  readonly pair: PairStore
  readonly pluginsDirectory: string
  readonly events: EventBus
}): Promise<BuildResult> {
  let blocker: ReadinessBlocker | null = null
  try {
    await input.pair.loadInitial()
  } catch {
    blocker = { code: 'PAIR_FILE_INVALID', message: 'The pair file is invalid.' }
  }
  if (blocker !== null) return { ok: false, blocker }
  const plugins = new PluginRuntime(input.pluginsDirectory)
  try {
    await plugins.discover()
  } catch {
    return { ok: false, blocker: { code: 'PLUGIN_LOAD_FAILED', message: 'Plugin discovery failed.' } }
  }
  let database: ReturnType<typeof openDatabase>
  try {
    database = openDatabase(input.workspaceRoot, input.config.current.database.path)
  } catch {
    return { ok: false, blocker: { code: 'STORE_UNAVAILABLE', message: 'The SQLite Store could not be opened.' } }
  }
  try {
    plugins.applyMigrations(database)
  } catch {
    database.close()
    return { ok: false, blocker: { code: 'MIGRATION_FAILED', message: 'The Store migration did not complete.' } }
  }
  let store: LensStore | undefined
  try {
    const registry = new CapabilityRegistry()
    const artifacts = new ArtifactCoordinator()
    store = new LensStore(database, input.events, artifacts)
    const directCalls = new DirectCallRuntime(store, registry, input.workspaceRoot, {
      instanceMax: input.config.current.concurrency.instanceMax,
      perAdapterMax: input.config.current.concurrency.perAdapterMax,
      perStepMax: input.config.current.concurrency.perStepMax
    }, resolve(input.workspaceRoot, input.config.current.artifacts.directory), artifacts)
    const agentRuntime = new AgentRuntime(store, input.config, registry, directCalls, input.events, input.workspaceRoot)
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
      createSubagent: (subagentInput) => agentRuntime.createSubagent(subagentInput)
    })
    await plugins.activate(registry)
    input.events.updateMetadata({
      configDigest: input.config.activeDigest,
      pairDigest: input.pair.pairDigest,
      runtimeContractDigest: registry.digest
    })
    return {
      ok: true,
      components: { plugins, maintenance, store, registry, directCalls, agentRuntime }
    }
  } catch {
    store?.close()
    return { ok: false, blocker: { code: 'PLUGIN_LOAD_FAILED', message: 'The plugin activation failed.' } }
  }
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
