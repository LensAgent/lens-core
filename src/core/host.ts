import { mkdir, readFile } from 'node:fs/promises'
import { resolve, dirname, basename } from 'node:path'
import { FileStorageMaintenance, type CoolingTarget } from '../store/file-activity.js'
import { compactCompressedLog } from '../store/compressed-log.js'
import { rewriteStoredObject } from '../store/stored-object.js'
import { id } from './codec.js'
import { PairStore } from './access.js'
import { ConfigRuntime } from '../config/runtime.js'
import { openDatabase } from '../store/database.js'
import { acquireRuntimeLock } from './runtime-lock.js'
import { Store } from '../store/store.js'
import { EventLog } from '../store/event-log.js'
import { EventBus } from '../runtime/events.js'
import { Scheduler } from '../runtime/scheduler.js'
import { ArtifactStore } from '../runtime/artifacts.js'
import { AiModelGateway } from '../runtime/model.js'
import { openAudit } from './audit.js'
import { AutoReviewer } from '../runtime/review.js'
import { ProjectRuntimes } from '../runtime/projects.js'
import { IdleCompactionScheduler } from '../runtime/idle-compaction.js'
import { Observability } from '../runtime/observability.js'
import { adapterTarget, assertManifestSet, coreManifests } from '../runtime/manifests.js'
import { status as GrpcStatus } from '@grpc/grpc-js'
import { ExecutorCallError, ExecutorClient } from '../adapters/executor.js'
import { ExecutorRouter } from '../adapters/executor-router.js'
import { McpPool } from '../adapters/mcp.js'
import { applyPurge, commitPurge } from '../runtime/cleanup.js'
import { createServer } from '../http/server.js'

export interface LaunchOptions {
  readonly installRoot?: string
  readonly configPath?: string
  readonly runtime?: 'node'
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
  const rollback: (() => void | Promise<void>)[] = []
  try {
  const releaseRuntimeLock = acquireRuntimeLock(root, config.current.config.database.path)
  const databaseState: { database?: { readonly open: boolean } } = {}
  rollback.push(() => { if (databaseState.database === undefined || !databaseState.database.open) releaseRuntimeLock() })
  const blockers = new Set<string>()
  const observability = new Observability(root, config.current.config.observability)
  rollback.push(() => observability.close())
  const events = new EventBus(id('instance'), config.current.config.sse, () => config.current.metadataRevision + pair.metadataRevision)
  rollback.push(() => events.close())
  const revokeHooks = new Set<(clientId: string) => void>()
  const revocations = new Map<string, Readonly<Record<string, { readonly state: string; readonly epoch: number }>>>()
  const audit = await openAudit(process.env.LENS_AUDIT_CONFIG ?? resolve(root, 'config/audit.json'), resolve(root, 'audit'))
  rollback.push(audit.close)
  const pair = new PairStore(root, config.current.config.pairPath ?? 'config/pair.json', (clientId) => {
    audit.record('security', 'client_revoked', { clientId })
    events.revoke(clientId)
    for (const revoke of revokeHooks) revoke(clientId)
  })
  try {
    await pair.load()
  } catch (error) {
    blockers.add('pair')
    observability.record('access', 'pair_load', 'failed', 0, { error_code: errorCode(error) })
  }
  const eventLogConfig = config.current.config.persistence?.eventLog
  const eventLog = eventLogConfig?.enabled === true ? new EventLog(root, eventLogConfig.path, eventLogConfig.fsync) : undefined
  if (eventLog !== undefined) rollback.push(() => eventLog.close())
  await eventLog?.load()
  const database = openDatabase(root, config.current.config.database.path)
  databaseState.database = database
  rollback.push(() => { if (database.open) database.close() })
  const store = new Store(database, events, eventLog, observability)
  rollback.push(() => store.close(), () => pair.close(), () => config.close())
  const interrupted = store.recover()
  if (interrupted.length > 0) observability.record('store', 'recovery', 'success', 0, { interrupted: interrupted.length })
  // Not `root`. The app root is where config/lens.jsonc holds the Provider API keys and where
  // config/pair.json holds the client allowlist, so making it the default Workspace put both inside
  // the one directory an Agent's file Capabilities are allowed to reach: `read_file` would reach the
  // credentials, and `edit_file` on the pair file would let an Agent mark its own client verified.
  // A dedicated subdirectory keeps a working default without making the containment boundary and the
  // secret store the same path.
  const defaultWorkspace = resolve(root, 'workspace')
  await mkdir(defaultWorkspace, { recursive: true })
  const defaultProject = store.defaultProject() ?? store.createProject('Project', [defaultWorkspace])
  const defaultProjectId = string(defaultProject.id)

  const executor = await ExecutorClient.create(root, config)
  rollback.push(() => executor.close())
  const localConfig = config.current.config.localExecutor
  const localExecutor = localConfig ? await ExecutorClient.create(root, config, { ...localConfig, sharedFilesystem: true }) : undefined
  if (localExecutor) rollback.push(() => localExecutor.close())
  const additionalExecutors = new Map<string, ExecutorClient>()
  for (const [id, endpoint] of Object.entries(config.current.config.executors ?? {})) {
    const client = await ExecutorClient.create(root, config, endpoint)
    rollback.push(() => client.close())
    additionalExecutors.set(id, client)
  }
  const executorRouter = new ExecutorRouter(store, executor, localExecutor, additionalExecutors)
  // Executor availability belongs to the Workspace operation that needs it. A failed
  // startup probe must not latch Core into health-only mode after the endpoint recovers.
  const executorEndpoints = new Map([['remote', executor], ...additionalExecutors])
  if (localExecutor) executorEndpoints.set('local', localExecutor)
  for (const client of executorEndpoints.values()) client.setAuthorityValidator(pair.validateAuthority.bind(pair))
  revokeHooks.add(clientId => {
    const epoch = pair.policyRevision(clientId)
    const state = Object.fromEntries([...executorEndpoints.keys()].map(endpointId => [endpointId, { state: 'pending', epoch }]))
    if (revocations.size >= 4096 && !revocations.has(clientId)) {
      const oldest = revocations.keys().next().value
      if (oldest !== undefined) revocations.delete(oldest)
    }
    revocations.set(clientId, state)
    for (const [endpointId, client] of executorEndpoints) void client.revokeScope(clientId, epoch).then(() => {
      if (revocations.get(clientId) === state) state[endpointId] = { state: 'acknowledged', epoch }
    }, (error: unknown) => {
      observability.record('executor', 'revoke_scope', 'failed', 0, { executor_id: endpointId, error_code: errorCode(error) })
      if (revocations.get(clientId) === state) state[endpointId] = { state: 'unconfirmed', epoch }
    })
  })
  await Promise.all([...executorEndpoints].map(async ([executorId, client]) => {
    const started = performance.now()
    await client.health().then(
      () => observability.record('executor', 'health', 'success', performance.now() - started, { executor_id: executorId }),
      (error: unknown) => observability.record('executor', 'health', 'failed', performance.now() - started, { executor_id: executorId, error_code: errorCode(error) })
    )
  }))
  const scheduler = new Scheduler(config.current.config.concurrency)
  rollback.push(() => scheduler.close())
  const artifacts = new ArtifactStore(root, config.current.config.artifacts.directory, store, config.current.config.persistence?.contentStore?.mode ?? 'filesystem')
  const coolingTargets: CoolingTarget[] = [
    { directory: artifacts.root, accepts: name => name.endsWith('.blob'), rewrite: (path, publish, warm, current) => rewriteStoredObject(path, 64 * 1024 * 1024, publish, warm, current) },
  ]
  const logPaths = [eventLog?.path, config.current.config.observability?.logs?.enabled === true ? resolve(root, config.current.config.observability.logs.path) : undefined]
  for (const path of logPaths) if (path !== undefined) coolingTargets.push({ directory: dirname(path), accepts: name => name === basename(path) || /^\d+$/u.test(name.slice(basename(path).length + 1)) && name.startsWith(`${basename(path)}.`), rewrite: (file, publish, _warm, current) => compactCompressedLog(file, publish, current) })
  const fileMaintenance = new FileStorageMaintenance(coolingTargets)
  rollback.push(() => fileMaintenance.close())
  const models = new AiModelGateway(config, target, artifacts, audit)
  const reviewer = new AutoReviewer(models, config)
  // Launcher can approve a new Executor pairing after Core's startup probes.
  const pendingSharedProbes = new Map<string, Set<string>>()
  async function verifyProjectPaths(projectId: string, executorId: string, client: ExecutorClient): Promise<void> {
    const paths = () => store.listWorkspaces(projectId)
      .filter(workspace => workspace.executor_id === executorId)
      .flatMap(workspace => Array.isArray(workspace.paths) ? workspace.paths.filter((path): path is string => typeof path === 'string') : [])
    // Only the default remote probe tolerates a failure reading the workspace list.
    const requiredPaths = executorId === 'remote' ? undefined : paths()
    try { await client.verifySharedPaths(requiredPaths ?? paths()) }
    catch (error) {
      if (errorCode(error) === 'EXECUTOR_PAIR_PENDING') {
        const pending = pendingSharedProbes.get(projectId) ?? new Set<string>()
        pending.add(executorId)
        pendingSharedProbes.set(projectId, pending)
        return
      }
      observability.record('executor', executorId === 'local' ? 'local_shared_workspace' : 'shared_workspace', 'failed', 0, {
        error_code: 'SHARED_WORKSPACE_REQUIRED',
        ...(additionalExecutors.has(executorId) ? { executor_id: executorId } : {})
      })
    }
    const pending = pendingSharedProbes.get(projectId)
    if (pending?.delete(executorId) && pending.size === 0) pendingSharedProbes.delete(projectId)
  }
  async function verifySharedPaths(executorId: string, client: ExecutorClient): Promise<void> {
    let cursor: string | undefined
    do {
      const page = store.listProjects({ ...(cursor === undefined ? {} : { cursor }), limit: 500 }, 'all')
      for (const project of page.items) await verifyProjectPaths(string(project.id), executorId, client)
      cursor = page.nextCursor ?? undefined
    } while (cursor !== undefined)
  }
  if (config.current.config.executor.sharedFilesystem === true) await verifySharedPaths('remote', executor)
  const sharedCapabilities = [...executorRouter.capabilities()]
  // An MCP server that cannot be reached loses its own tools and nothing else. It used to add a
  // startup blocker, which put the whole runtime into health_only: one unreachable optional
  // integration returned 503 from readiness and no client could sync. 02A also fixes the readiness
  // blocker codes at PAIR_FILE_INVALID, MIGRATION_FAILED, RECOVERY_INCOMPLETE and STORE_UNAVAILABLE,
  // so `mcp:<id>` was never a documented reason to be unready.
  const degradedMcpServers: string[] = []
  const mcp = new McpPool(root)
  rollback.push(() => mcp.close())
  const mcpDiscovery: Record<string, { state: 'succeeded' | 'failed'; tool_count: number | null; error_code?: string }> = {}
  for (const [serverId, serverConfig] of Object.entries(config.current.config.mcpServers ?? {})) {
    try {
      const discovered = await mcp.capabilities(serverId, serverConfig)
      sharedCapabilities.push(...discovered)
      mcpDiscovery[serverId] = { state: 'succeeded', tool_count: discovered.length }
    } catch (error) {
      degradedMcpServers.push(serverId)
      mcpDiscovery[serverId] = { state: 'failed', tool_count: null, error_code: errorCode(error) }
      observability.record('mcp', 'discover', 'failed', 0, { server_id: serverId, error_code: errorCode(error) })
    }
  }
  if (localExecutor) await verifySharedPaths('local', localExecutor)
  for (const [executorId, client] of additionalExecutors) {
    if (client.endpoint.sharedFilesystem === true) await verifySharedPaths(executorId, client)
  }
  const runtimes = new ProjectRuntimes(store, config, scheduler, artifacts, models, reviewer, sharedCapabilities, target, events, defaultProjectId, (path, executorId) => executorRouter.endpoint(executorId ?? 'remote').sharedWorkspace(path), {
    authorize: pair.validateAuthority.bind(pair),
    async retrySharedProbes(projectId) {
      const pending = pendingSharedProbes.get(projectId)
      if (!pending) return
      for (const executorId of pending) await verifyProjectPaths(projectId, executorId, executorRouter.endpoint(executorId))
    },
    async discoverShells(projectId, workspace, authority, signal) {
      const workspaceId = string(workspace.id)
      const paths = Array.isArray(workspace.paths) ? workspace.paths.filter((path): path is string => typeof path === 'string') : []
      try {
        const catalog = await ExecutorClient.withAuthority(authority, () => executorRouter.workspace(projectId, workspaceId).listShells(projectId, workspaceId, paths, signal))
        return { status: 'available', ...catalog }
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof ExecutorCallError && (error.grpcCode === GrpcStatus.UNAVAILABLE || error.grpcCode === GrpcStatus.DEADLINE_EXCEEDED)) return { status: 'unavailable' }
        throw error
      }
    }
  })
  mcp.onUpdate((serverId, capabilities) => {
    runtimes.replaceSharedAdapter(`mcp:${serverId}`, capabilities)
    mcpDiscovery[serverId] = { state: 'succeeded', tool_count: capabilities.length }
    events.emit(defaultProjectId, store.stateRevision(), 'runtime.notice', { code: 'mcp_discovery_changed', server_id: serverId })
  }, (serverId, error) => {
    mcpDiscovery[serverId] = { state: 'failed', tool_count: null, error_code: errorCode(error) }
    observability.record('mcp', 'discover', 'failed', 0, { server_id: serverId, error_code: errorCode(error) })
    events.emit(defaultProjectId, store.stateRevision(), 'runtime.notice', { code: 'mcp_discovery_changed', server_id: serverId })
  })
  revokeHooks.add(clientId => runtimes.revokeClient(clientId))
  rollback.push(() => runtimes.close())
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
    audit,
    artifacts,
    observability,
    executor,
    executorRouter,
    ...(localExecutor ? { localExecutor } : {}),
    defaultProjectId,
    authorizationStatus: () => ({ applied_revision: pair.metadataRevision, revocations: Object.fromEntries(revocations) }),
    mcpDiscovery,
    refreshMcp: serverId => mcp.refresh(serverId),
    ready: () => {
      const current = [...blockers, ...(eventLog?.failed === true ? ['event_log'] : [])]
      return { mode: current.length === 0 ? 'full' : 'health_only', blockers: current }
    },
    requestShutdown: () => { signalShutdown() }
  })
  rollback.push(() => server.close())
  await server.listen({ ...config.current.config.listen })
  for (const serverId of degradedMcpServers) {
    events.emit(defaultProjectId, store.stateRevision(), 'runtime.notice', {
      code: 'mcp_server_unavailable',
      server_id: serverId
    })
  }
  pair.start((error) => {
    blockers.add('pair')
    observability.record('access', 'pair_reload', 'failed', 0, { error_code: errorCode(error) })
    events.emitConfigChange(store.stateRevision(), { component: 'pair', error: error.message })
  }, () => { blockers.delete('pair') })
  config.start((snapshot) => {
    observability.record('config', 'reload', snapshot.error === null ? 'success' : 'failed', 0, { error_code: snapshot.error === null ? null : 'CONFIG_INVALID' })
    scheduler.updateLimits(snapshot.config.concurrency)
    if (snapshot.config.compaction?.idle?.enabled !== true) runtimes.cancelIdleCompactions()
    events.updateLimits(snapshot.config.sse)
    events.emitConfigChange(store.stateRevision(), {
      config_digest: snapshot.digest,
      file_digest: snapshot.fileDigest,
      pending_restart: snapshot.pendingRestart,
      error: snapshot.error
    })
  })
  const idleCompaction = new IdleCompactionScheduler(store, config, runtimes, observability)
  idleCompaction.start()
  rollback.push(() => idleCompaction.close())
  let retentionJob: Promise<void> | undefined
  const retentionStop = new AbortController()
  const maintenanceTimer = setInterval(() => {
    try {
      const days = config.current.config.historyRetention.idempotencyResponseDays ?? 30
      const before = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()
      store.pruneIngressResponses(before, 256)
    } catch (error: unknown) {
      observability.record('maintenance', 'ingress_retention', 'failed', 0, { error_code: errorCode(error) })
    }
    try {
      const retention = config.current.config.historyRetention
      const before = new Date(Date.now() - (retention.attemptRequestDays ?? 30) * 24 * 60 * 60 * 1000).toISOString()
      store.pruneAttemptRequests(before, retention.attemptRequestMinPerAgent ?? 100)
    } catch (error: unknown) {
      observability.record('maintenance', 'attempt_request_retention', 'failed', 0, { error_code: errorCode(error) })
    }
    retentionJob ??= runRetention(store, artifacts, executorRouter, config, retentionStop.signal).catch((error: unknown) => {
      observability.record('maintenance', 'retention', 'failed', 0, { error_code: errorCode(error) })
    }).finally(() => { retentionJob = undefined })
  }, 60 * 60 * 1000)
  maintenanceTimer.unref()
  rollback.push(() => clearInterval(maintenanceTimer))
  let closing: Promise<void> | undefined
  return {
    url: `${config.current.config.tls.enabled ? 'https' : 'http'}://${config.current.config.listen.host}:${config.current.config.listen.port}`,
    shutdownRequested,
    close: () => {
      if (closing !== undefined) return closing
      const graceMs = config.current.config.shutdown?.graceMs ?? 30_000
      const deadline = performance.now() + graceMs
      const serverClosing = server.close()
      void serverClosing.catch(() => undefined)
      const forceDisconnect = setTimeout(() => server.server.closeAllConnections(), graceMs)
      forceDisconnect.unref()
      clearInterval(maintenanceTimer)
      retentionStop.abort()
      events.close()
      closing = (async () => {
        const failures: unknown[] = []
        const collect = (error: unknown): void => {
          if (error instanceof AggregateError) failures.push(...(error.errors as readonly unknown[]))
          else failures.push(error)
        }
        try {
          await closeResources([
            () => config.close(),
            () => pair.close(),
            () => retentionJob,
            () => closeParallel([
              () => idleCompaction.close(),
              () => runtimes.close(),
              () => scheduler.close(),
              () => mcp.close()
            ], deadline)
          ], deadline)
        } catch (error) {
          collect(error)
        }
        if (performance.now() >= deadline) server.server.closeAllConnections()
        try {
          await closeResources([
            () => executor.close(),
            () => localExecutor?.close(),
            ...[...additionalExecutors.values()].map(client => () => client.close())
          ])
        } catch (error) {
          collect(error)
        }
        const serverDeadline = performance.now() + Math.max(Math.max(0, deadline - performance.now()), Math.min(graceMs, 2_000))
        try {
          await closeResources([() => serverClosing], serverDeadline)
        } catch (error) {
          server.server.closeAllConnections()
          collect(error)
        }
        try {
          await closeResources([
            () => fileMaintenance.close(),
            audit.close,
            () => store.close(),
            () => observability.close(),
            () => { if (!database.open) releaseRuntimeLock() }
          ])
        } catch (error) {
          collect(error)
        }
        if (failures.length > 0) throw new AggregateError(failures, 'Core cleanup failed or timed out.')
      })().finally(() => clearTimeout(forceDisconnect))
      return closing
    }
  }
  } catch (error) {
    try { await closeResources(rollback.reverse()) }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Core startup failed and cleanup was incomplete.', { cause: error }) }
    throw error
  }
}

async function closeResources(actions: readonly (() => void | Promise<void>)[], deadline?: number): Promise<void> {
  const failures: unknown[] = []
  for (const action of actions) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      if (deadline === undefined) { await action(); continue }
      const remaining = Math.max(0, deadline - performance.now())
      await Promise.race([
        Promise.resolve().then(action),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Core shutdown grace period expired.')), remaining)
          timer.unref()
        })
      ])
    } catch (error) { failures.push(error) }
    finally { if (timer !== undefined) clearTimeout(timer) }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'Core cleanup failed or timed out.')
}

async function closeParallel(actions: readonly (() => void | Promise<void>)[], deadline: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const remaining = Math.max(0, deadline - performance.now())
    const results = await Promise.race([
      Promise.allSettled(actions.map(action => Promise.resolve().then(action))),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Core shutdown grace period expired.')), remaining)
        timer.unref()
      })
    ])
    const failures: unknown[] = []
    for (const result of results) {
      if (result.status === 'rejected') failures.push(result.reason)
    }
    if (failures.length > 0) throw new AggregateError(failures, 'Core cleanup failed.')
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function runRetention(store: Store, artifacts: ArtifactStore, executor: Pick<ExecutorClient, 'health' | 'deleteCallHistory'>, config: ConfigRuntime, signal: AbortSignal): Promise<void> {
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
    if (signal.aborted) return
    await commitPurge(executor, stateId => store.purgeArchived(projectId, before, stateId))
    await applyPurge(projectId, store, artifacts, executor, undefined, signal)
  }
}

async function httpsOptions(root: string, config: ConfigRuntime): Promise<{ readonly key: Buffer; readonly cert: Buffer; readonly minVersion: 'TLSv1.2' } | undefined> {
  const tls = config.current.config.tls
  if (!tls.enabled) return undefined
  if (tls.keyFile === null || tls.certFile === null) throw new Error('TLS keyFile and certFile are required when TLS is enabled.')
  return { key: await readFile(resolve(root, tls.keyFile)), cert: await readFile(resolve(root, tls.certFile)), minVersion: 'TLSv1.2' }
}

function string(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Expected a string value.')
  return value
}

function errorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') return error.code
  return error instanceof Error ? error.name : 'UNKNOWN_ERROR'
}
