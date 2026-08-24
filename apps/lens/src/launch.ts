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
  isLensError,
  lensError,
  type AdapterPlatform,
  type AdapterRuntime
} from '../../../packages/contracts/src/index.js'
import { PairStore } from '../../server/src/modules/access/pair-store.js'
import {
  assertAdapterManifestSet,
  coreRuntimeAdapterManifests,
  type AdapterRuntimeTarget
} from '../../server/src/modules/adapters/manifests.js'
import { ConfigRuntime } from '../../server/src/modules/config/runtime.js'
import { EventBus } from '../../server/src/modules/events/event-bus.js'
import { AgentOpsRecorder } from '../../server/src/modules/observability/agent-ops.js'
import { HttpTraceRecorder } from '../../server/src/modules/observability/http-trace.js'
import { MetricsRegistry } from '../../server/src/modules/observability/metrics.js'
import { ExecutorClient } from '../../server/src/modules/executor/client.js'
import { loadOrCreateExecutorClientIdentity } from '../../server/src/modules/executor/identity.js'
import {
  DEFAULT_ROTATING_JSONL_SETTINGS,
  RotatingJsonlSink
} from '../../server/src/modules/observability/rotating-jsonl-sink.js'
import { StructuredLogRecorder } from '../../server/src/modules/observability/structured-log.js'
import { WorkspaceRegistry } from '../../server/src/modules/workspace/registry.js'
import {
  WorkspaceRuntimeManager,
  runtimeContractDigestFor,
  type WorkspaceRuntimeSharedDeps
} from '../../server/src/modules/workspace/runtime-manager.js'
import type { BuiltComponents } from '../../server/src/modules/workspace/types.js'

export interface LaunchOptions {
  readonly workspaceRoot?: string
  readonly configPath?: string
  readonly pairPath?: string
  readonly runtime?: AdapterRuntime
  readonly logs?: StructuredLogRecorder
}

export async function launch(options: LaunchOptions = {}): Promise<{ close(): Promise<void>; url: string }> {
  // "installRoot" is where lens-core itself runs from (config/, migrations/,
  // the process's own package.json) — distinct from any individual
  // Workspace's `root`, which is an arbitrary directory a user picks/creates
  // to point a Workspace's file/terminal/git operations at. Every Workspace
  // still gets its own database + artifacts directory (workspace/registry.ts),
  // but migrations/TLS/config/pair files always resolve from installRoot.
  const installRoot = resolve(options.workspaceRoot ?? process.cwd())
  const config = new ConfigRuntime(resolve(installRoot, options.configPath ?? 'config/lens.jsonc'))
  await config.loadInitial()
  const adapterTarget: AdapterRuntimeTarget = {
    platform: hostPlatform(),
    runtime: options.runtime ?? 'node'
  }
  assertAdapterManifestSet(coreRuntimeAdapterManifests(config.current), adapterTarget)
  const tls = await loadTls(config.current.tls, installRoot)
  const readiness = createReadinessState()
  const logs = options.logs ?? new StructuredLogRecorder()
  const agentOps = new AgentOpsRecorder()
  const metrics = new MetricsRegistry()
  const traces = new HttpTraceRecorder(config.current.observability?.traces?.capacity ?? 4096)
  const logSettings = config.current.observability?.logs
  const rotatingLogSink = logSettings?.enabled === false
    ? null
    : new RotatingJsonlSink(installRoot, {
        path: logSettings?.path ?? DEFAULT_ROTATING_JSONL_SETTINGS.path,
        maxFileBytes: logSettings?.maxFileBytes ?? DEFAULT_ROTATING_JSONL_SETTINGS.maxFileBytes,
        maxFiles: logSettings?.maxFiles ?? DEFAULT_ROTATING_JSONL_SETTINGS.maxFiles,
        retentionDays: logSettings?.retentionDays ?? DEFAULT_ROTATING_JSONL_SETTINGS.retentionDays
      })
  const unsubscribeLogSink = rotatingLogSink === null ? undefined : logs.subscribe(rotatingLogSink.write)
  const pair = new PairStore(resolve(installRoot, options.pairPath ?? 'config/pair.json'))
  const events = new EventBus({
    configDigest: config.activeDigest,
    pairDigest: pair.pairDigest,
    runtimeContractDigest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000'
  }, config.current.sse)
  const executorIdentity = await loadOrCreateExecutorClientIdentity(
    resolve(installRoot, config.current.executor.identityPath ?? 'config/executor-identity.json')
  )
  const executor = new ExecutorClient(config.current.executor.address, executorIdentity)
  const workspaceRegistry = new WorkspaceRegistry(resolve(installRoot, 'config/workspaces.json'))
  let readinessBlocker: ReadinessBlocker | null = null
  try {
    await pair.loadInitial()
  } catch {
    readinessBlocker = { code: 'PAIR_FILE_INVALID', message: 'The pair file is invalid.' }
  }
  if (readinessBlocker === null) {
    try {
      await workspaceRegistry.loadInitial()
      await workspaceRegistry.seedDefaultIfEmpty({
        root: installRoot,
        dbPath: resolve(installRoot, config.current.database.path),
        artifactsDir: resolve(installRoot, config.current.artifacts.directory)
      })
    } catch {
      readinessBlocker = { code: 'WORKSPACE_REGISTRY_INVALID', message: 'The workspace registry is invalid.' }
    }
  }
  const sharedDeps: WorkspaceRuntimeSharedDeps = {
    config, pair, events, executor, adapterTarget, agentOps, logs, metrics, installRoot
  }
  const workspaceRuntimeManager = new WorkspaceRuntimeManager(workspaceRegistry, sharedDeps)
  const server: FastifyInstance = createServer({
    installRoot,
    workspaceStorageRoot: resolve(installRoot, 'data/workspaces'),
    config,
    pair,
    events,
    workspaceRegistry,
    workspaceRuntimeManager,
    readiness,
    agentOps,
    logs,
    metrics,
    traces,
    ...(tls === undefined ? {} : { tls })
  })
  events.start()
  await server.listen({ host: config.current.listen.host, port: config.current.listen.port })
  let defaultComponents: BuiltComponents | null = null
  if (readinessBlocker === null) {
    try {
      defaultComponents = await workspaceRuntimeManager.buildEagerly('workspace:default')
    } catch (error) {
      readinessBlocker = isLensError(error)
        ? { code: error.code, message: error.safeMessage }
        : { code: 'INTERNAL_ERROR', message: 'The default Workspace could not be initialized.' }
    }
  }
  readiness.blocker = readinessBlocker
  let stopConfigWatcher: (() => void) | undefined
  let stopPairWatcher: (() => void) | undefined
  let unsubscribeConfig: (() => void) | undefined
  let unsubscribePair: (() => void) | undefined
  if (defaultComponents !== null && readiness.blocker === null) {
    const components = defaultComponents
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
        runtimeContractDigest: runtimeContractDigestFor(config.current, components.registry, adapterTarget)
      })
      for (const clientId of change.revokedClientIds) events.closeClient(clientId)
    })
    stopConfigWatcher = config.startWatching(() => {
      void events.updateMetadata({
        configDigest: config.activeDigest,
        pairDigest: pair.pairDigest,
        runtimeContractDigest: runtimeContractDigestFor(config.current, components.registry, adapterTarget)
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
    workspaceRuntimeManager.startIdleEviction()
    await events.updateMetadata({
      configDigest: config.activeDigest,
      pairDigest: pair.pairDigest,
      runtimeContractDigest: runtimeContractDigestFor(config.current, components.registry, adapterTarget)
    })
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
      const serverClosing = server.close()
      events.stop()
      await workspaceRuntimeManager.closeAll()
      await serverClosing
      executor.close()
      unsubscribeLogSink?.()
      await rotatingLogSink?.close()
    }
  }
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
  installRoot: string
): Promise<ServerOptions | undefined> {
  if (!tls.enabled) return undefined
  if (tls.certFile === null || tls.keyFile === null) throw new Error('TLS files are required.')
  return {
    cert: await readFile(resolve(installRoot, tls.certFile)),
    key: await readFile(resolve(installRoot, tls.keyFile))
  }
}
