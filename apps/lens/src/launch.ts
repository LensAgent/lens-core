import { readFile } from 'node:fs/promises'
import { isIP } from 'node:net'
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
import { ProjectRegistry } from '../../server/src/modules/project/registry.js'
import {
  ProjectRuntimeManager,
  runtimeContractDigestFor,
  type ProjectRuntimeSharedDeps
} from '../../server/src/modules/project/runtime-manager.js'
import type { BuiltComponents } from '../../server/src/modules/project/types.js'

export interface LaunchOptions {
  readonly installRoot?: string
  /** Compatibility alias. New callers use installRoot. */
  readonly projectRoot?: string
  readonly configPath?: string
  readonly pairPath?: string
  readonly runtime?: AdapterRuntime
  readonly logs?: StructuredLogRecorder
}

export async function launch(options: LaunchOptions = {}): Promise<{ close(): Promise<void>; url: string }> {
  // "installRoot" is where lens-core itself runs from (config/, migrations/,
  // the process's own package.json) — distinct from any individual
  // Project Workspace, whose paths are arbitrary directories a user picks or
  // creates for file/terminal/git operations. Every Project
  // still gets its own database + artifacts directory (project/registry.ts),
  // but migrations/TLS/config/pair files always resolve from installRoot.
  const installRoot = resolve(options.installRoot ?? options.projectRoot ?? process.cwd())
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
  const executorTls = await loadExecutorTls(config.current.executor.tls, installRoot)
  assertExecutorTransport(config.current.executor.address, executorTls?.enabled === true)
  const executor = new ExecutorClient(config.current.executor.address, executorIdentity, {
    ...(executorTls === undefined ? {} : { tls: executorTls })
  })
  const projectRegistry = new ProjectRegistry(resolve(installRoot, 'config/projects.json'))
  let readinessBlocker: ReadinessBlocker | null = null
  try {
    await pair.loadInitial()
  } catch {
    readinessBlocker = { code: 'PAIR_FILE_INVALID', message: 'The pair file is invalid.' }
  }
  if (readinessBlocker === null) {
    try {
      await projectRegistry.loadInitial()
      await projectRegistry.seedDefaultIfEmpty({
        initialWorkspacePaths: [installRoot],
        dbPath: resolve(installRoot, config.current.database.path),
        artifactsDir: resolve(installRoot, config.current.artifacts.directory)
      })
    } catch {
      readinessBlocker = { code: 'PROJECT_REGISTRY_INVALID', message: 'The project registry is invalid.' }
    }
  }
  const sharedDeps: ProjectRuntimeSharedDeps = {
    config, pair, events, executor, adapterTarget, agentOps, logs, metrics, installRoot
  }
  const projectRuntimeManager = new ProjectRuntimeManager(projectRegistry, sharedDeps)
  let stopProjectWatcher: (() => void) | undefined = projectRegistry.startWatching((error) => {
    events.publish({ kind: 'runtime.notice', code: 'project_registry_reload_failed', occurred_at: new Date().toISOString() })
    void error
  })
  const server: FastifyInstance = createServer({
    installRoot,
    projectStorageRoot: resolve(installRoot, 'data/projects'),
    config,
    pair,
    events,
    projectRegistry,
    projectRuntimeManager,
    readiness,
    agentOps,
    logs,
    metrics,
    traces,
    executor,
    ...(tls === undefined ? {} : { tls })
  })
  events.start()
  await server.listen({ host: config.current.listen.host, port: config.current.listen.port })
  let defaultComponents: BuiltComponents | null = null
  if (readinessBlocker === null) {
    try {
      defaultComponents = await projectRuntimeManager.buildEagerly('project:default')
    } catch (error) {
      readinessBlocker = isLensError(error)
        ? { code: error.code, message: error.safeMessage }
        : { code: 'INTERNAL_ERROR', message: 'The default Project could not be initialized.' }
    }
  }
  readiness.blocker = readinessBlocker
  let stopConfigWatcher: (() => void) | undefined
  let stopPairWatcher: (() => void) | undefined
  let unsubscribePair: (() => void) | undefined
  if (defaultComponents !== null && readiness.blocker === null) {
    const components = defaultComponents
    unsubscribePair = pair.subscribe((change) => {
      void projectRuntimeManager.refreshMetadata()
      for (const clientId of change.revokedClientIds) events.closeClient(clientId)
    })
    stopConfigWatcher = config.startWatching(() => {
      void projectRuntimeManager.refreshMetadata()
    }, (error) => {
      events.publish({ kind: 'runtime.notice', code: 'config_reload_failed', occurred_at: new Date().toISOString() })
      void error
    })
    stopPairWatcher = pair.startWatching((error) => {
      events.publish({ kind: 'runtime.notice', code: 'pair_reload_failed', occurred_at: new Date().toISOString() })
      void error
    })
    projectRuntimeManager.startBackground()
    projectRuntimeManager.startIdleEviction()
    await events.updateMetadata({
      configDigest: config.activeDigest,
      pairDigest: pair.pairDigest,
      runtimeContractDigest: runtimeContractDigestFor(config.current, components.registry, adapterTarget)
    }, components.projectId)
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
      stopProjectWatcher?.()
      stopProjectWatcher = undefined
      unsubscribePair?.()
      const serverClosing = server.close()
      events.stop()
      await projectRuntimeManager.closeAll()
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

async function loadExecutorTls(
  tls: {
    readonly enabled: boolean
    readonly caFile?: string | null
    readonly certFile?: string | null
    readonly keyFile?: string | null
  } | undefined,
  installRoot: string
): Promise<{
  readonly enabled: boolean
  readonly ca?: Uint8Array | null
  readonly cert?: Uint8Array | null
  readonly key?: Uint8Array | null
} | undefined> {
  if (tls === undefined || !tls.enabled) return undefined
  if (tls.caFile === undefined || tls.caFile === null) {
    throw new Error('Executor TLS requires caFile.')
  }
  if ((tls.certFile === undefined) !== (tls.keyFile === undefined)
    || tls.certFile === null && tls.keyFile !== null
    || tls.keyFile === null && tls.certFile !== null) {
    throw new Error('Executor TLS certFile and keyFile must be configured together.')
  }
  const ca = await readFile(resolve(installRoot, tls.caFile))
  if (tls.certFile === undefined || tls.certFile === null
    || tls.keyFile === undefined || tls.keyFile === null) {
    return { enabled: true, ca }
  }
  const [cert, key] = await Promise.all([
    readFile(resolve(installRoot, tls.certFile)),
    readFile(resolve(installRoot, tls.keyFile))
  ])
  return { enabled: true, ca, cert, key }
}

function assertExecutorTransport(address: string, tlsEnabled: boolean): void {
  const authority = address.trim().replace(/^dns:\/\//u, '').replace(/^\/\//u, '')
  const host = authority.startsWith('[')
    ? authority.slice(1, authority.indexOf(']'))
    : authority.slice(0, authority.lastIndexOf(':'))
  const loopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || isIP(host) === 6 && host === '0:0:0:0:0:0:0:1'
  if (!loopback && !tlsEnabled) {
    throw new Error('Executor TLS must be enabled for a non-loopback address.')
  }
}
