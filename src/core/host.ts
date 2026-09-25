import { mkdir, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { id } from './codec.js'
import { PairStore } from './access.js'
import { ConfigRuntime } from '../config/runtime.js'
import { openDatabase } from '../store/database.js'
import { Store } from '../store/store.js'
import { EventLog } from '../store/event-log.js'
import { EventBus } from '../runtime/events.js'
import { Scheduler } from '../runtime/scheduler.js'
import { ArtifactStore } from '../runtime/artifacts.js'
import { AiModelGateway } from '../runtime/model.js'
import { AutoReviewer } from '../runtime/review.js'
import { ProjectRuntimes } from '../runtime/projects.js'
import { Observability } from '../runtime/observability.js'
import { adapterTarget, assertManifestSet, coreManifests } from '../runtime/manifests.js'
import { ExecutorClient, executorCapabilities } from '../adapters/executor.js'
import { mcpCapabilities } from '../adapters/mcp.js'
import { LspPool, lspCapabilities } from '../adapters/lsp.js'
import { revertCapabilities } from '../adapters/revert.js'
import { applyPurge } from '../runtime/cleanup.js'
import { createServer } from '../http/server.js'

export interface LaunchOptions {
  readonly installRoot?: string
  readonly configPath?: string
  readonly runtime?: 'node' | 'bun'
}

export interface LensRuntime {
  readonly url: string
  /**
   * Resolves when a graceful stop has been requested through the Server's shutdown control path.
   *
   * Deciding what to do about it belongs to the caller. The entry module closes the runtime and
   * exits the process; an embedding host is free to do something else. Exiting here would make
   * `launch()` unusable as a library, because a control request from outside would take down a
   * process that Core does not own.
   */
  readonly shutdownRequested: Promise<void>
  close(): Promise<void>
}

export async function launchCore(options: LaunchOptions = {}): Promise<LensRuntime> {
  const root = resolve(options.installRoot ?? process.cwd())
  const config = new ConfigRuntime(root, options.configPath)
  await config.load()
  const target = adapterTarget(options.runtime ?? 'node')
  assertManifestSet(coreManifests(config.current.config), target)
  const blockers = new Set<string>()
  const observability = new Observability(root, config.current.config.observability)
  const events = new EventBus(id('instance'), config.current.config.sse, () => config.current.metadataRevision + pair.metadataRevision)
  const pair = new PairStore(root, config.current.config.pairPath ?? 'config/pair.json', (clientId) => events.revoke(clientId))
  try {
    await pair.load()
  } catch (error) {
    blockers.add('pair')
    observability.record('access', 'pair_load', 'failed', 0, { error_code: errorCode(error) })
  }
  const eventLogConfig = config.current.config.persistence?.eventLog
  const eventLog = eventLogConfig?.enabled === true ? new EventLog(root, eventLogConfig.path, eventLogConfig.fsync) : undefined
  await eventLog?.load()
  const store = new Store(openDatabase(root, config.current.config.database.path), events, eventLog, observability)
  const interrupted = store.recover()
  if (interrupted.length > 0) observability.record('store', 'recovery', 'success', 0, { interrupted: interrupted.length })
  // Not `root`. The app root is where config/lens.jsonc holds the Provider API keys and where
  // config/pair.json holds the client allowlist, so making it the default Workspace put both inside
  // the one directory an Agent's file Capabilities are allowed to reach: `read_file` would reach the
  // credentials, and `write_file` on the pair file would let an Agent mark its own client verified.
  // A dedicated subdirectory keeps a working default without making the containment boundary and the
  // secret store the same path.
  const defaultWorkspace = resolve(root, 'workspace')
  await mkdir(defaultWorkspace, { recursive: true })
  const defaultProject = store.defaultProject() ?? store.createProject('Project', [defaultWorkspace])
  const defaultProjectId = string(defaultProject.id)

  const executor = await ExecutorClient.create(root, config)
  try {
    await executor.health()
  } catch (error) {
    blockers.add('executor')
    observability.record('executor', 'health', 'failed', 0, { error_code: errorCode(error) })
  }
  const scheduler = new Scheduler(config.current.config.concurrency)
  const artifacts = new ArtifactStore(root, config.current.config.artifacts.directory, store, config.current.config.persistence?.contentStore?.mode ?? 'filesystem')
  const models = new AiModelGateway(config, target, artifacts)
  const reviewer = new AutoReviewer(models, config)
  if (config.current.config.executor.sharedFilesystem === true) {
    let cursor: string | undefined
    do {
      const page = store.listProjects({ ...(cursor === undefined ? {} : { cursor }), limit: 500 }, 'all')
      for (const project of page.items) {
        try { await executor.verifySharedPaths(store.listWorkspaces(string(project.id)).flatMap(workspace => Array.isArray(workspace.paths) ? workspace.paths.filter((path): path is string => typeof path === 'string') : [])) }
        catch { observability.record('executor', 'shared_workspace', 'failed', 0, { error_code: 'SHARED_WORKSPACE_REQUIRED' }) }
      }
      cursor = page.nextCursor ?? undefined
    } while (cursor !== undefined)
  }
  const lsp = new LspPool(config.current.config.lspServers ?? {}, async paths => {
    if (config.current.config.executor.sharedFilesystem !== true) throw new Error('Local LSP requires executor.sharedFilesystem and a verified shared Workspace.')
    await executor.verifySharedPaths(paths)
  })
  const sharedCapabilities = [
    ...executorCapabilities(executor),
    ...lspCapabilities(config.current.config.lspServers ?? {}, lsp),
    ...revertCapabilities(store, executor)
  ]
  // An MCP server that cannot be reached loses its own tools and nothing else. It used to add a
  // startup blocker, which put the whole runtime into health_only: one unreachable optional
  // integration returned 503 from readiness and no client could sync. 02A also fixes the readiness
  // blocker codes at PAIR_FILE_INVALID, MIGRATION_FAILED, RECOVERY_INCOMPLETE and STORE_UNAVAILABLE,
  // so `mcp:<id>` was never a documented reason to be unready.
  const degradedMcpServers: string[] = []
  for (const [serverId, serverConfig] of Object.entries(config.current.config.mcpServers ?? {})) {
    try {
      sharedCapabilities.push(...await mcpCapabilities(serverId, serverConfig))
    } catch (error) {
      degradedMcpServers.push(serverId)
      observability.record('mcp', 'discover', 'failed', 0, { server_id: serverId, error_code: errorCode(error) })
    }
  }
  const runtimes = new ProjectRuntimes(store, config, scheduler, artifacts, models, reviewer, sharedCapabilities, target, events, defaultProjectId, path => executor.sharedWorkspace(path))
  runtimes.get(defaultProjectId)
  runtimes.startIdleEviction()
  // Graceful stop arrives as a request on the Server's control path, not as an OS signal, so the
  // runtime needs a way to hand that request outwards. The Promise is created before the Server so
  // the Route can never fire into an unset resolver.
  let signalShutdown: () => void = () => undefined
  const shutdownRequested = new Promise<void>((resolve) => { signalShutdown = resolve })
  const https = await httpsOptions(root, config)
  const server = createServer({
    ...(https === undefined ? {} : { https }),
    config,
    pair,
    store,
    events,
    runtime: (projectId) => runtimes.get(projectId),
    refreshProject: (projectId) => runtimes.refresh(projectId),
    models,
    artifacts,
    observability,
    executor,
    defaultProjectId,
    ready: () => {
      const current = [...blockers, ...(eventLog?.failed === true ? ['event_log'] : [])]
      return { mode: current.length === 0 ? 'full' : 'health_only', blockers: current }
    },
    requestShutdown: () => { signalShutdown() }
  })
  await server.listen({ ...config.current.config.listen })
  for (const serverId of degradedMcpServers) {
    events.emit(defaultProjectId, store.stateRevision(), 'runtime.notice', {
      code: 'mcp_server_unavailable',
      server_id: serverId
    })
  }
  pair.start((error) => {
    observability.record('access', 'pair_reload', 'failed', 0, { error_code: errorCode(error) })
    events.emit(defaultProjectId, store.stateRevision(), 'config.changed', { component: 'pair', error: error.message })
  })
  config.start((snapshot) => {
    observability.record('config', 'reload', snapshot.error === null ? 'success' : 'failed', 0, { error_code: snapshot.error === null ? null : 'CONFIG_INVALID' })
    scheduler.updateLimits(snapshot.config.concurrency)
    events.updateLimits(snapshot.config.sse)
    events.emit(defaultProjectId, store.stateRevision(), 'config.changed', {
      config_digest: snapshot.digest,
      file_digest: snapshot.fileDigest,
      pending_restart: snapshot.pendingRestart,
      error: snapshot.error
    })
  })
  const maintenanceTimer = setInterval(() => {
    void runRetention(store, artifacts, executor, config).catch((error: unknown) => {
      observability.record('maintenance', 'retention', 'failed', 0, { error_code: errorCode(error) })
    })
  }, 60 * 60 * 1000)
  maintenanceTimer.unref()
  let closing: Promise<void> | undefined
  return {
    url: `${config.current.config.tls.enabled ? 'https' : 'http'}://${config.current.config.listen.host}:${config.current.config.listen.port}`,
    shutdownRequested,
    close: () => {
      if (closing !== undefined) return closing
      closing = (async () => {
        const graceMs = config.current.config.shutdown?.graceMs ?? 30_000
        const ordered = (async () => {
          const serverClosing = server.close()
          clearInterval(maintenanceTimer)
          config.close()
          pair.close()
          await runtimes.close()
          scheduler.close()
          events.close()
          await lsp.close()
          executor.close()
          await serverClosing
          await observability.close()
          await store.close()
        })()
        // Bounded, because an unbounded wait here is worse than an imperfect stop. A stage that
        // never settles -- a Worker ignoring cancellation, an LSP child not exiting -- would strand
        // the process with no way out but a hard kill, and a hard kill discards this whole ordered
        // sequence. Section 10 already leaves unconfirmable objects to Recovery and SQLite/WAL is
        // crash-safe, so returning after the grace period loses no committed state.
        await withinGrace(ordered, graceMs, observability)
      })()
      return closing
    }
  }
}

/**
 * Waits for the ordered shutdown, but not forever.
 *
 * The diagnostic is recorded the moment the grace period expires rather than afterwards, because
 * `observability.close()` is itself one of the last stages: recording later could be writing to a
 * sink that the sequence has already closed.
 */
async function withinGrace(ordered: Promise<void>, graceMs: number, observability: Observability): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<'expired'>((resolve) => {
    timer = setTimeout(() => {
      try {
        observability.record('runtime', 'shutdown', 'failed', graceMs, { reason: 'grace_expired', grace_ms: graceMs })
      } catch {
        // A sink that is already gone must not turn a slow stop into a crash.
      }
      resolve('expired')
    }, graceMs)
    // Never the reason the process stays alive.
    timer.unref()
  })
  // Settled either way, so a stage that rejects after the grace period cannot surface as an
  // unhandled rejection once nothing is awaiting it any more.
  const settled = ordered.then(() => 'closed' as const, (error: unknown) => {
    try {
      observability.record('runtime', 'shutdown', 'failed', 0, { error_code: errorCode(error) })
    } catch {
      // As above.
    }
    return 'failed' as const
  })
  await Promise.race([settled, expired])
  if (timer !== undefined) clearTimeout(timer)
}

async function runRetention(store: Store, artifacts: ArtifactStore, executor: ExecutorClient, config: ConfigRuntime): Promise<void> {
  const retention = config.current.config.historyRetention
  if (retention.purgeMode !== 'after_days' || retention.purgeArchivedAfterDays === null) return
  const before = new Date(Date.now() - retention.purgeArchivedAfterDays * 24 * 60 * 60 * 1000).toISOString()
  const projectIds: string[] = []
  let cursor: string | undefined
  do {
    const page = store.listProjects({ ...(cursor === undefined ? {} : { cursor }), limit: 500 }, 'all')
    for (const project of page.items) {
      if (typeof project.id === 'string') projectIds.push(project.id)
    }
    cursor = page.nextCursor ?? undefined
  } while (cursor !== undefined)
  for (const projectId of projectIds) {
    await applyPurge(store.purgeArchived(projectId, before), artifacts, executor)
  }
}

async function httpsOptions(root: string, config: ConfigRuntime): Promise<{ readonly key: Buffer; readonly cert: Buffer } | undefined> {
  const tls = config.current.config.tls
  if (!tls.enabled) return undefined
  if (tls.keyFile === null || tls.certFile === null) throw new Error('TLS keyFile and certFile are required when TLS is enabled.')
  return { key: await readFile(resolve(root, tls.keyFile)), cert: await readFile(resolve(root, tls.certFile)) }
}

function string(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Expected a string value.')
  return value
}

function errorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') return error.code
  return error instanceof Error ? error.name : 'UNKNOWN_ERROR'
}
