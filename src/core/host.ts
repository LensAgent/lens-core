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
import { ModelAuditLog } from '../runtime/model-audit.js'
import { TaskAuditReader } from '../runtime/task-audit.js'
import { AutoReviewer } from '../runtime/review.js'
import { ProjectRuntimes } from '../runtime/projects.js'
import { IdleCompactionScheduler } from '../runtime/idle-compaction.js'
import { Observability } from '../runtime/observability.js'
import { adapterTarget, assertManifestSet, coreManifests } from '../runtime/manifests.js'
import { status as GrpcStatus } from '@grpc/grpc-js'
import { ExecutorCallError, ExecutorClient } from '../adapters/executor.js'
import { ExecutorRouter } from '../adapters/executor-router.js'
import { McpPool } from '../adapters/mcp.js'
import { LspPool, lspCapabilities } from '../adapters/lsp.js'
import { revertCapabilities } from '../adapters/revert.js'
import { applyPurge, commitPurge } from '../runtime/cleanup.js'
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
  const rollback: (() => void | Promise<void>)[] = []
  try {
  const releaseRuntimeLock = acquireRuntimeLock(root, config.current.config.database.path)
  let databaseClosed = true
  rollback.push(() => { if (databaseClosed) releaseRuntimeLock() })
  const blockers = new Set<string>()
  const observability = new Observability(root, config.current.config.observability)
  rollback.push(() => observability.close())
  const events = new EventBus(id('instance'), config.current.config.sse, () => config.current.metadataRevision + pair.metadataRevision)
  rollback.push(() => events.close())
  const revokeHooks = new Set<(clientId: string) => void>()
  const revocations = new Map<string, Readonly<Record<string, { readonly state: string; readonly epoch: number }>>>()
  const pair = new PairStore(root, config.current.config.pairPath ?? 'config/pair.json', (clientId) => {
    events.revoke(clientId)
    for (const revoke of revokeHooks) revoke(clientId)
  })
  rollback.push(() => pair.close(), () => config.close())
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
  databaseClosed = false
  rollback.push(() => { if (database.open) database.close(); databaseClosed = !database.open })
  const store = new Store(database, events, eventLog, observability)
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
  if (localConfig && !/^(localhost|127\.0\.0\.1|\[::1\]):\d+$/u.test(localConfig.address)) throw new Error('localExecutor must use a loopback address.')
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
    revocations.set(clientId, state)
    for (const [endpointId, client] of executorEndpoints) void client.revokeScope(clientId, epoch).then(() => {
      if (revocations.get(clientId) === state) state[endpointId] = { state: 'acknowledged', epoch }
    }, () => {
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
    { directory: resolve(root, 'audit'), accepts: name => name.endsWith('.zlog'), rewrite: (path, publish, _warm, current) => compactCompressedLog(path, publish, current) }
  ]
  const logPaths = [eventLog?.path, config.current.config.observability?.logs?.enabled === true ? resolve(root, config.current.config.observability.logs.path) : undefined]
  for (const path of logPaths) if (path !== undefined) coolingTargets.push({ directory: dirname(path), accepts: name => name === basename(path) || /^\d+$/u.test(name.slice(basename(path).length + 1)) && name.startsWith(`${basename(path)}.`), rewrite: (file, publish, _warm, current) => compactCompressedLog(file, publish, current) })
  const fileMaintenance = new FileStorageMaintenance(coolingTargets)
  rollback.push(() => fileMaintenance.close())
  const modelAudit = new ModelAuditLog(resolve(root, 'audit', `${id('model-audit')}.p${process.pid}.active.zlog`))
  rollback.push(() => modelAudit.close())
  const models = new AiModelGateway(config, target, artifacts, modelAudit)
  const reviewer = new AutoReviewer(models, config)
  if (config.current.config.executor.sharedFilesystem === true) {
    let cursor: string | undefined
    do {
      const page = store.listProjects({ ...(cursor === undefined ? {} : { cursor }), limit: 500 }, 'all')
      for (const project of page.items) {
        try { await executor.verifySharedPaths(store.listWorkspaces(string(project.id)).filter(workspace => workspace.executor_id === 'remote').flatMap(workspace => Array.isArray(workspace.paths) ? workspace.paths.filter((path): path is string => typeof path === 'string') : [])) }
        catch { observability.record('executor', 'shared_workspace', 'failed', 0, { error_code: 'SHARED_WORKSPACE_REQUIRED' }) }
      }
      cursor = page.nextCursor ?? undefined
    } while (cursor !== undefined)
  }
  const lsp = new LspPool(config.current.config.lspServers ?? {}, async (paths, binding, signal) => {
    if (!binding) throw new Error('Local LSP requires a Workspace binding.')
    const client = executorRouter.workspace(binding.projectId, binding.workspaceId)
    if (client.endpoint.sharedFilesystem !== true) throw new Error('Local LSP requires a shared filesystem on the Workspace Executor.')
    await client.verifySharedPaths(paths, signal)
  })
  rollback.push(() => lsp.close())
  const sharedCapabilities = [
    ...executorRouter.capabilities(),
    ...lspCapabilities(config.current.config.lspServers ?? {}, lsp),
    ...revertCapabilities(store, executorRouter)
  ]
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
  if (localExecutor) {
    let cursor: string | undefined
    do {
      const page = store.listProjects({ ...(cursor === undefined ? {} : { cursor }), limit: 500 }, 'all')
      for (const project of page.items) {
        const paths = store.listWorkspaces(string(project.id)).filter(workspace => workspace.executor_id === 'local').flatMap(workspace => Array.isArray(workspace.paths) ? workspace.paths.filter((path): path is string => typeof path === 'string') : [])
        try { await localExecutor.verifySharedPaths(paths) }
        catch { observability.record('executor', 'local_shared_workspace', 'failed', 0, { error_code: 'SHARED_WORKSPACE_REQUIRED' }) }
      }
      cursor = page.nextCursor ?? undefined
    } while (cursor !== undefined)
  }
  for (const [executorId, client] of additionalExecutors) {
    if (client.endpoint.sharedFilesystem !== true) continue
    let cursor: string | undefined
    do {
      const page = store.listProjects({ ...(cursor === undefined ? {} : { cursor }), limit: 500 }, 'all')
      for (const project of page.items) {
        const paths = store.listWorkspaces(string(project.id)).filter(workspace => workspace.executor_id === executorId).flatMap(workspace => Array.isArray(workspace.paths) ? workspace.paths.filter((path): path is string => typeof path === 'string') : [])
        try { await client.verifySharedPaths(paths) }
        catch { observability.record('executor', 'shared_workspace', 'failed', 0, { error_code: 'SHARED_WORKSPACE_REQUIRED', executor_id: executorId }) }
      }
      cursor = page.nextCursor ?? undefined
    } while (cursor !== undefined)
  }
  const runtimes = new ProjectRuntimes(store, config, scheduler, artifacts, models, reviewer, sharedCapabilities, target, events, defaultProjectId, (path, executorId) => executorRouter.endpoint(executorId ?? 'remote').sharedWorkspace(path), {
    authorize: pair.validateAuthority.bind(pair),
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
    taskAudit: new TaskAuditReader(resolve(root, 'audit')),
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
    events.emit(defaultProjectId, store.stateRevision(), 'config.changed', { component: 'pair', error: error.message })
  }, () => { blockers.delete('pair') })
  config.start((snapshot) => {
    observability.record('config', 'reload', snapshot.error === null ? 'success' : 'failed', 0, { error_code: snapshot.error === null ? null : 'CONFIG_INVALID' })
    scheduler.updateLimits(snapshot.config.concurrency)
    if (snapshot.config.compaction?.idle?.enabled !== true) runtimes.cancelIdleCompactions()
    events.updateLimits(snapshot.config.sse)
    events.emit(defaultProjectId, store.stateRevision(), 'config.changed', {
      config_digest: snapshot.digest,
      file_digest: snapshot.fileDigest,
      pending_restart: snapshot.pendingRestart,
      error: snapshot.error
    })
  })
  const idleCompaction = new IdleCompactionScheduler(store, config, runtimes, observability)
  idleCompaction.start()
  rollback.push(() => idleCompaction.close())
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
    void runRetention(store, artifacts, executorRouter, config).catch((error: unknown) => {
      observability.record('maintenance', 'retention', 'failed', 0, { error_code: errorCode(error) })
    })
  }, 60 * 60 * 1000)
  maintenanceTimer.unref()
  rollback.push(() => clearInterval(maintenanceTimer))
  let closing: Promise<void> | undefined
  return {
    url: `${config.current.config.tls.enabled ? 'https' : 'http'}://${config.current.config.listen.host}:${config.current.config.listen.port}`,
    shutdownRequested,
    close: () => {
      if (closing !== undefined) return closing
      const serverClosing = server.close()
      void serverClosing.catch(() => undefined)
      closing = closeResources([
        () => idleCompaction.close(),
        () => { clearInterval(maintenanceTimer); config.close(); pair.close() },
        () => runtimes.close(),
        () => scheduler.close(),
        () => mcp.close(),
        () => events.close(),
        () => lsp.close(),
        () => executor.close(),
        () => localExecutor?.close(),
        ...[...additionalExecutors.values()].map(client => () => client.close()),
        () => serverClosing,
        () => fileMaintenance.close(),
        () => modelAudit.close(),
        () => store.close(),
        () => observability.close(),
        () => { if (!database.open) releaseRuntimeLock() }
      ], config.current.config.shutdown?.graceMs ?? 30_000).catch((error: unknown) => {
        server.server.closeAllConnections()
        throw error
      })
      return closing
    }
  }
  } catch (error) {
    try { await closeResources(rollback.reverse(), config.current.config.shutdown?.graceMs ?? 30_000) }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Core startup failed and cleanup was incomplete.', { cause: error }) }
    throw error
  }
}

async function closeResources(actions: readonly (() => void | Promise<void>)[], graceMs: number): Promise<void> {
  const deadline = Date.now() + graceMs
  const failures: unknown[] = []
  for (const action of actions) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.resolve().then(action),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Core shutdown grace period expired.')), Math.max(0, deadline - Date.now()))
        })
      ])
    } catch (error) { failures.push(error) }
    finally { if (timer !== undefined) clearTimeout(timer) }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'Core cleanup failed or timed out.')
}

async function runRetention(store: Store, artifacts: ArtifactStore, executor: Pick<ExecutorClient, 'health' | 'deleteCallHistory'>, config: ConfigRuntime): Promise<void> {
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
    await commitPurge(executor, stateId => store.purgeArchived(projectId, before, stateId))
    await applyPurge(projectId, store, artifacts, executor)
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
