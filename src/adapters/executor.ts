import { executeTerminal } from './terminal.js'
import { executorOutputs } from '../runtime/tool-outputs.js'
import { structuredOutput } from '../runtime/tool-schema.js'
import { executorInputs } from '../runtime/tool-inputs.js'
import type { ToolInvocation } from '../runtime/tool-schema.js'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as grpc from '@grpc/grpc-js'
import * as protoLoader from '@grpc/proto-loader'
import { fail, type CapabilityAdapter, type CapabilityDefinition, type CapabilityInvocation, type CapabilityOutput, type Json } from '../core/domain.js'
import type { ConfigRuntime } from '../config/runtime.js'
import type { HarnessConfig } from '../config/schema.js'
import type { RegisteredCapability, ResourceClaim } from '../runtime/capabilities.js'
import { capabilityManifest } from '../runtime/manifests.js'
import { authorityAllows, type AccessPermission, type AuthorityValidator, type RunAuthority } from '../contracts/authorization.js'

/**
 * Carries the Executor's gRPC status alongside the message. Without it every failure looked the
 * same to callers, so a path the Executor deliberately rejected was reported as the Executor
 * being unavailable -- a 503 marked retryable for a request that can never succeed.
 */
export class ExecutorCallError extends Error {
  constructor(message: string, readonly grpcCode: grpc.status) {
    super(message)
    this.name = 'ExecutorCallError'
  }

  /** True when the Executor answered and refused, rather than failing to answer. */
  get refused(): boolean {
    return [grpc.status.INVALID_ARGUMENT, grpc.status.NOT_FOUND, grpc.status.ALREADY_EXISTS,
      grpc.status.PERMISSION_DENIED, grpc.status.FAILED_PRECONDITION, grpc.status.OUT_OF_RANGE].includes(this.grpcCode)
  }
}

type ObjectValue = Readonly<Record<string, unknown>>
export const executorShellKinds: readonly string[] = ['powershell', 'windows-powershell', 'bash', 'sh', 'custom']
type Unary = (request: ObjectValue, metadata: grpc.Metadata, options: grpc.CallOptions, callback: (error: grpc.ServiceError | null, response: ObjectValue) => void) => grpc.ClientUnaryCall
type DynamicClient = grpc.Client & Readonly<Record<string, Unary>>

interface ExecutorIdentity {
  readonly mac: string
  readonly hardwareId: string
}

// core carries its own copy of executor.proto (core/proto/executor.proto) since core and
// executor are independent, non-shared projects that only communicate over the gRPC port. If
// the RPC schema changes, mirror the change in executor/proto/executor.proto.
const executorProtoPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../proto/executor.proto')

// Set explicitly instead of inheriting @grpc/grpc-js's 4 MiB receive default. Keep in step with the
// same constant in lens-remote-executor's src/main.ts: the Executor's server-side receive limit is
// what actually bounds a file-edit request, so both sides have to agree.
const maxMessageBytes = 16 * 1024 * 1024
// Rejected in Core with a usable message rather than letting the transport fail with
// RESOURCE_EXHAUSTED. Below maxMessageBytes so the rest of the request always fits.
const contentLimitBytes = 8 * 1024 * 1024
const coreBootId = randomUUID()
const executorAuthority = new AsyncLocalStorage<{ readonly authority?: RunAuthority; readonly invocation?: CapabilityInvocation; readonly projectId?: string; readonly service?: boolean }>()
const rpcPermissions: Readonly<Record<string, AccessPermission>> = {
  readFile: 'file.read', viewImage: 'file.read', glob: 'file.read', grep: 'file.read',
  editFile: 'file.write', patchFile: 'file.write', describeCallHistory: 'file.read', runCommand: 'process.execute', listTerminals: 'process.execute', listShells: 'process.execute',
  deleteCallHistory: 'runtime.manage', listAllowedParent: 'project.write', validateWorkspacePaths: 'project.write', openInFileManager: 'project.read', chooseWorkspaceFolder: 'project.write'
}
interface GrantLease {
  readonly id: string
  readonly scope: string
  readonly epoch: number
  readonly authority?: RunAuthority
  readonly permission: AccessPermission
  readonly projectId: string
  expiresAt: number
  readonly activeCalls: Set<AbortController>
  timer: ReturnType<typeof setInterval> | undefined
  renewing: boolean
}

const TERMINAL_CAPABILITIES = new Set(['list_terminals', 'terminal_command_run', 'terminal_interact', 'terminal_read'])

export class ExecutorClient implements CapabilityAdapter {
  readonly id = 'executor'
  readonly #client: DynamicClient
  readonly #metadata = new grpc.Metadata()
  readonly #sharedPaths = new Set<string>()
  #credentialPath = ''
  #pairRequest: string | undefined
  #paired = false
  #connect: Promise<void> | undefined
  readonly #lifetime = new AbortController()
  #executorBootId = ''
  #protectedPaths: readonly string[] = []
  #protectedDirectories: readonly string[] = []
  #protectedDigest = ''
  #validator: AuthorityValidator | undefined
  readonly #leases = new Map<string, GrantLease>()
  readonly #scopes = new Map<string, number>()

  static withAuthority<T>(authority: RunAuthority, operation: () => T, projectId?: string): T {
    return executorAuthority.run({ authority, ...(projectId === undefined ? {} : { projectId }) }, operation)
  }
  setAuthorityValidator(validator: AuthorityValidator): void { this.#validator = validator }

  private constructor(client: DynamicClient, readonly config: ConfigRuntime, readonly endpoint: HarnessConfig['executor'], identity?: ExecutorIdentity) {
    this.#client = client
    this.#metadata.set('x-lens-core-boot-id', coreBootId)
    if (identity !== undefined) {
      this.#metadata.set('x-lens-client-kind', 'native')
      this.#metadata.set('x-lens-client-mac', identity.mac)
      this.#metadata.set('x-lens-hardware-id', identity.hardwareId)
    }
  }

  static async create(root: string, runtime: ConfigRuntime, endpoint: HarnessConfig['executor'] = runtime.current.config.executor): Promise<ExecutorClient> {
    const config = endpoint
    const packageDefinition = protoLoader.loadSync(executorProtoPath, { keepCase: true, longs: Number, defaults: true, oneofs: true })
    const loaded = grpc.loadPackageDefinition(packageDefinition) as unknown as {
      lens: { executor: { v1: { Executor: grpc.ServiceClientConstructor } } }
    }
    const credentials = await channelCredentials(root, config)
    if (config.tls?.enabled !== true && !/^(localhost|127\.0\.0\.1|\[::1\]):\d+$/u.test(config.address)) throw new Error('Core Executor service credentials require TLS outside loopback.')
    const identityPath = executorIdentityPath(root, config)
    const clientIdentity = await loadIdentity(identityPath)
    const options = { 'grpc.max_receive_message_length': maxMessageBytes, 'grpc.max_send_message_length': maxMessageBytes }
    const adapter = new ExecutorClient(new loaded.lens.executor.v1.Executor(config.address, credentials, options) as DynamicClient, runtime, config, clientIdentity)
    adapter.#credentialPath = config.credentialPath === undefined ? `${identityPath}.credential` : resolve(root, config.credentialPath)
    if (config.sharedFilesystem === true) {
      const settings = runtime.current.config
      const pairPath = resolve(root, settings.pairPath ?? 'config/pair.json')
      const database = resolve(root, settings.database.path)
      const files = new Set([runtime.path, pairPath, resolve(process.env.LENS_AUDIT_CONFIG ?? resolve(root, 'config/audit.json'))])
      const directories = new Set([resolve(root, 'audit'), resolve(root, settings.artifacts.directory), `${pairPath}.staging`, `${runtime.path}.staging`])
      for (const sqlite of [database, `${database}.runtime-lock`, `${pairPath}.lock.sqlite`]) {
        for (const suffix of ['', '-wal', '-shm', '-journal']) files.add(sqlite + suffix)
      }
      for (const path of [settings.tls.keyFile, settings.tls.certFile]) if (path) files.add(resolve(root, path))
      for (const endpoint of [config, settings.executor, settings.localExecutor, ...Object.values(settings.executors ?? {})]) {
        if (!endpoint) continue
        const identity = executorIdentityPath(root, endpoint)
        const credential = resolve(root, endpoint.credentialPath ?? `${identity}.credential`)
        files.add(identity)
        files.add(credential)
        directories.add(`${credential}.staging`)
        if ('tls' in endpoint) {
          for (const path of [endpoint.tls.keyFile, endpoint.tls.certFile, endpoint.tls.caFile]) if (path) files.add(resolve(root, path))
        }
      }
      adapter.#protectedPaths = [...files]
      adapter.#protectedDirectories = [...directories]
      adapter.#protectedDigest = createHash('sha256').update(JSON.stringify([adapter.#protectedPaths, adapter.#protectedDirectories])).digest('hex')
    }
    await adapter.#loadCredential()
    return adapter
  }

  close(): void {
    this.#lifetime.abort()
    this.#clearLeases()
    this.#client.close()
  }

  #clearLeases(scope?: string): void {
    for (const [key, lease] of this.#leases) {
      if (scope !== undefined && lease.scope !== scope) continue
      if (lease.timer !== undefined) clearInterval(lease.timer)
      lease.timer = undefined
      this.#leases.delete(key)
    }
  }

  async revokeScope(clientId: string, epoch: number): Promise<Json> {
    this.#clearLeases(clientId)
    await this.#ensurePair()
    const response = await this.#rawCall('revokeScope', { scope_id: clientId, scope_epoch: epoch }, 5000)
    this.#scopes.set(clientId, Math.max(this.#scopes.get(clientId) ?? 0, epoch))
    return response
  }

  health(signal?: AbortSignal): Promise<Json> {
    return this.call('health', {}, 5000, signal)
  }

  browse(path: string, signal?: AbortSignal): Promise<Json> {
    return this.call('listAllowedParent', { path }, 30000, signal)
  }

  chooseFolder(_initialPath?: string, signal?: AbortSignal): Promise<Json> {
    return this.call('chooseWorkspaceFolder', {}, 605000, signal)
  }

  open(workspacePaths: readonly string[], path: string, signal?: AbortSignal): Promise<Json> {
    return this.call('openInFileManager', { workspace_paths: workspacePaths, path, full_access: false }, 30000, signal)
  }

  async listShells(projectId: string, workspaceId: string, workspacePaths: readonly string[], signal?: AbortSignal): Promise<{ shells: { kind: string; executable: string }[]; truncated: boolean }> {
    const value = await this.call('listShells', { project_id: projectId, workspace_id: workspaceId, workspace_paths: workspacePaths }, 30000, signal)
    if (typeof value !== 'object' || value === null || Array.isArray(value)) fail('EXECUTOR_RESPONSE_INVALID', 502, 'Executor returned an invalid Shell catalog.')
    const response = value as Readonly<Record<string, unknown>>
    if (!Array.isArray(response.shells) || response.shells.length > 32 || typeof response.truncated !== 'boolean') fail('EXECUTOR_RESPONSE_INVALID', 502, 'Executor returned an invalid Shell catalog.')
    const shells = (response.shells as readonly unknown[]).map(item => {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) fail('EXECUTOR_RESPONSE_INVALID', 502, 'Executor returned an invalid Shell preset.')
      const entry = item as Readonly<Record<string, unknown>>
      if (typeof entry.kind !== 'string' || !executorShellKinds.includes(entry.kind)
        || typeof entry.executable !== 'string' || entry.executable.length === 0
        || entry.executable.length > 4096 || entry.executable.includes('\0')) fail('EXECUTOR_RESPONSE_INVALID', 502, 'Executor returned an invalid Shell preset.')
      return { kind: entry.kind, executable: entry.executable }
    })
    return { shells, truncated: response.truncated }
  }

  async validatePaths(paths: readonly string[], signal?: AbortSignal, createIfMissing = false): Promise<Json> {
    const operation = (): Promise<Json> => this.call('validateWorkspacePaths', { workspace_paths: paths, create_if_missing: createIfMissing }, 30000, signal)
    const response = await (executorAuthority.getStore() ? operation() : executorAuthority.run({ service: true }, operation))
    const resolved = object(response).resolved_paths
    if (Array.isArray(resolved)) await this.verifySharedPaths(resolved.filter((path): path is string => typeof path === 'string'), signal)
    return response
  }

  sharedWorkspace(path: string): boolean { return this.#sharedPaths.has(path) }

  async verifySharedPaths(paths: readonly string[], signal?: AbortSignal): Promise<void> {
    if (this.endpoint.sharedFilesystem !== true) return
    for (const root of paths) {
      this.#sharedPaths.delete(root)
      await verifySharedWorkspace(root, async (path, expected) => {
        const response = object(await executorAuthority.run({ service: true }, () => this.call('readFile', { workspace_paths: [root], path, full_access: false, max_bytes: 1024, max_lines: 2 }, 5000, signal)))
        return response.content === expected
      })
      this.#sharedPaths.add(root)
    }
  }

  // Drops the Executor's file history for Calls that Core has physically deleted, so recorded
  // state does not outlive the Call it belongs to. Called after the purge transaction commits --
  // never from inside a Store transaction.
  deleteCallHistory(workspaceId: string, callIds: readonly string[], signal?: AbortSignal): Promise<Json> {
    return executorAuthority.run({ service: true }, () => this.call('deleteCallHistory', { workspace_id: workspaceId, call_ids: callIds }, 120000, signal))
  }

  describeCallHistory(workspaceId: string, callIds: readonly string[], workspacePaths: readonly string[], fullAccess: boolean, previewPath?: string, signal?: AbortSignal): Promise<Json> {
    return this.call('describeCallHistory', { workspace_paths: workspacePaths, workspace_id: workspaceId, call_ids: callIds, full_access: fullAccess,
      ...(previewPath === undefined ? {} : { preview_path: previewPath }) }, 30000, signal)
  }

  async execute(invocation: CapabilityInvocation): Promise<CapabilityOutput> {
    if (invocation.authorization === undefined) fail('AUTHORIZATION_REQUIRED', 403, 'Executor calls require a run authority.')
    return executorAuthority.run({ authority: invocation.authorization, invocation }, () => this.#execute(invocation))
  }

  async #execute(invocation: CapabilityInvocation): Promise<CapabilityOutput> {
    const { capabilityId, arguments: input } = invocation as ToolInvocation<typeof executorInputs>
    const audit = invocationMetadata(invocation)
    const call = (method: string, request: ObjectValue, timeout: number, signal: AbortSignal): Promise<Json> => this.call(method, request, timeout, signal, audit)
    const common = { workspace_paths: invocation.workspacePaths, full_access: invocation.fullAccess === true }
    const worker = this.config.current.config.worker
    // Bind file history records to the original Workspace and Call.
    const change = { workspace_id: invocation.workspaceId, call_id: invocation.callId }
    if (capabilityId === 'read_file') {
      const batch = input.files !== undefined
      const targets = (input.files ?? [input]).map(entry => readTarget(invocation.workspaceId, entry))
      const request = batch ? { files: targets.map(target => target.request) } : targets[0]?.request
      const response = object(await call('readFile', { ...common, ...request, max_bytes: input.max_bytes ?? 65536 }, 30000, invocation.signal))
      const pages = batch ? response.files : [response]
      if (!Array.isArray(pages) || !pages.length || pages.length > targets.length) fail('EXECUTOR_PROTOCOL_ERROR', 503, 'Invalid batch read response.')
      const output = pages.map((raw: Json, index: number) => {
        const page = object(raw)
        const target = targets[index]
        if (!target) fail('EXECUTOR_PROTOCOL_ERROR', 503, 'Unexpected read page.')
        const { next_offset, directory_digest, ...fields } = page
        Reflect.deleteProperty(fields, 'files')
        const cursor = page.truncated && typeof next_offset === 'number'
          ? Buffer.from(JSON.stringify([target.scope, next_offset, target.request.directory_nul_delimited === true, directory_digest || null])).toString('base64url')
          : undefined
        return { ...fields, ...(batch ? { path: target.request.path } : {}), ...(cursor ? { cursor } : {}) }
      })
      return result(jsonValue(batch ? { files: output, truncated: response.truncated } : output[0]))
    }
    if (capabilityId === 'view_image') {
      const image = object(await call('viewImage', { ...common, path: string(input.path) }, 30000, invocation.signal))
      const bytes = Buffer.from(string(image.data), 'base64')
      return { contentFormat: 'structured', capture: 'complete', content: { structured_content: { path: string(input.path), media_type: string(image.media_type), size_bytes: bytes.length } },
        artifacts: [{ name: string(input.path).split(/[\\/]/).pop() || 'image', mediaType: string(image.media_type), bytes }] }
    }
    if (capabilityId === 'edit_file') {
      const edits = input.edits === undefined ? [] : editEntries(input.edits)
      const content = input.content === undefined ? undefined : bounded(text(input.content), 'content')
      const size = edits.reduce((bytes, edit) => bytes + Buffer.byteLength(edit.old_string) + Buffer.byteLength(edit.new_string), 0)
      if (size > contentLimitBytes) fail('FILE_TOO_LARGE', 413, 'Total edit input exceeds 8 MiB.')
      return this.#fileChange('editFile', { ...common, ...change, path: string(input.path), operation: string(input.operation),
        ...(content === undefined ? {} : { content }), edits }, invocation.signal, audit)
    }
    if (capabilityId === 'patch_file') return this.#fileChange('patchFile', {
      ...common, ...change, patch: bounded(string(input.patch), 'patch')
    }, invocation.signal, audit)
    if (capabilityId === 'glob') return result(await call('glob', {
      ...common, ...input, ...(typeof input.pattern === 'string' ? {} : { pattern: '', patterns: input.pattern })
    }, 30000, invocation.signal))
    if (capabilityId === 'grep') {
      const { case_sensitive, glob, ...options } = input
      const response = object(await call('grep', {
        ...common, ...options, case_insensitive: case_sensitive === false,
        include: [...(input.include ?? []), ...(typeof glob === 'string' ? [glob] : glob ?? [])]
      }, 30000, invocation.signal))
      if (!Array.isArray(response.matches)) fail('EXECUTOR_PROTOCOL_ERROR', 503, 'Invalid grep matches response.')
      const matches = (response.matches as Json[]).map(entry => {
        const { path, line, text, context, column, count } = object(entry)
        if (response.output_mode === 'files') return { path }
        if (response.output_mode === 'count') return { path, count }
        return { path, line, text, ...(context ? { context: true } : {}), ...(column ? { column } : {}) }
      })
      return result(jsonValue({ ...response, matches }))
    }
    const context = executorAuthority.getStore()
    if (context && TERMINAL_CAPABILITIES.has(capabilityId)) {
      return executeTerminal(invocation, worker, (method, request, signal) => executorAuthority.run(context, () =>
        call(method, { ...common, ...request }, 35000, signal)))
    }
    fail('CAPABILITY_NOT_FOUND', 404, 'The Executor Capability does not exist.')
  }

  async #fileChange(method: string, request: ObjectValue, signal: AbortSignal, audit: grpc.Metadata): Promise<CapabilityOutput> {
    try { return { contentFormat: 'structured', content: { structured_content: await this.call(method, request, 30000, signal, audit) }, capture: 'complete' } }
    catch (error) {
      if (!(error instanceof ExecutorCallError)) throw error
      let details: unknown
      try { details = JSON.parse(error.message) as unknown } catch { throw error }
      if (typeof details !== 'object' || details === null || !('code' in details) || typeof details.code !== 'string'
        || !/^(?:FILE|EDIT|PATCH)_[A-Z_]+$/u.test(details.code)) throw error
      return { outcome: 'failed', errorCode: details.code, capture: 'complete', content: { error: jsonValue(details) } }
    }
  }

  async call(method: string, request: ObjectValue, timeoutMs: number, signal?: AbortSignal, audit?: grpc.Metadata, authorizationRetry = false): Promise<Json> {
    signal?.throwIfAborted()
    await this.#ensurePair(signal)
    signal?.throwIfAborted()
    if (method === 'health') return this.#rawCall(method, request, timeoutMs, signal, audit)
    const permission = rpcPermissions[method]
    if (!permission) fail('EXECUTOR_PROTOCOL_ERROR', 503, 'Unknown Executor action.')
    const context = executorAuthority.getStore()
    if (!context?.authority && context?.service !== true) fail('AUTHORIZATION_REQUIRED', 403, 'Executor operations require an authenticated authority.')
    const invocation = context.invocation
    const projectId = invocation?.projectId ?? (typeof request.project_id === 'string' ? request.project_id : context.projectId ?? metadataValue(audit, 'x-lens-project-id'))
    const checkAuthority = (authority: RunAuthority): RunAuthority => this.#checkAuthority(authority, permission, projectId)
    const current = context.authority === undefined ? undefined : checkAuthority(context.authority)
    const scope = current?.clientId ?? `core-service:${coreBootId}`, epoch = current?.policyRevision ?? 0
    const fullAccess = request.full_access === true
    if (fullAccess && current && !authorityAllows(current, 'host.full_access', projectId || undefined)) fail('PERMISSION_DENIED', 403, 'Host-wide access is not authorized.')
    const protectedFamilies = this.endpoint.sharedFilesystem === true
      ? [this.config.current.config.persistence?.eventLog?.path, this.config.current.config.observability?.logs?.path]
        .filter((path): path is string => typeof path === 'string').map(path => resolve(this.config.root, path))
      : []
    const workspacePaths = invocation?.workspacePaths ?? (Array.isArray(request.workspace_paths) ? request.workspace_paths : [])
    const runId = invocation?.runId ?? `direct:${scope}`
    const taskId = invocation?.taskId ?? (typeof request.task_id === 'string' ? request.task_id : metadataValue(audit, 'x-lens-task-id'))
    const agentId = invocation?.agentId ?? metadataValue(audit, 'x-lens-agent-id')
    const workspaceId = invocation?.workspaceId ?? (typeof request.workspace_id === 'string' ? request.workspace_id : metadataValue(audit, 'x-lens-workspace-id'))
    const allowedAction = method.charAt(0).toUpperCase() + method.slice(1)
    const grantRequest = {
      scope_id: scope, scope_epoch: epoch, run_id: runId, project_id: projectId,
      task_id: taskId, agent_id: agentId, workspace_id: workspaceId,
      workspace_paths: workspacePaths, allowed_actions: [allowedAction], full_access: fullAccess, core_boot_id: coreBootId,
      protected_paths: this.#protectedPaths, protected_directories: this.#protectedDirectories,
      protected_file_families: protectedFamilies
    }
    const key = JSON.stringify([scope, epoch, runId, projectId, taskId, agentId, workspaceId, workspacePaths, allowedAction, fullAccess, this.#protectedDigest, protectedFamilies])
    let lease = this.#leases.get(key)
    if (!lease || lease.expiresAt <= performance.now() + 5000) {
      for (const [cachedKey, cached] of this.#leases) {
        if (cached.expiresAt <= performance.now() && cached.activeCalls.size === 0) {
          if (cached.timer !== undefined) clearInterval(cached.timer)
          this.#leases.delete(cachedKey)
        }
      }
      if (this.#scopes.get(scope) !== epoch) {
        await this.#rawCall('revokeScope', { scope_id: scope, scope_epoch: epoch }, 5000, signal)
        this.#scopes.set(scope, Math.max(this.#scopes.get(scope) ?? 0, epoch))
      }
      let installed: Readonly<Record<string, unknown>>
      let sentAt = performance.now()
      try { installed = object(await this.#rawCall('installGrant', { ...grantRequest, executor_boot_id: this.#executorBootId, ttl_ms: 25000 }, 5000, signal)) }
      catch (error) {
        if (!(error instanceof ExecutorCallError) || !/EXECUTOR_BOOT_CHANGED|SCOPE_NOT_SYNCHRONIZED/u.test(error.message)) throw error
        this.#scopes.clear(); this.#clearLeases()
        const identity = object(await this.#rawCall('identity', {}, 5000, signal))
        this.#executorBootId = string(identity.executor_boot_id)
        if (current) checkAuthority(current)
        await this.#rawCall('revokeScope', { scope_id: scope, scope_epoch: epoch }, 5000, signal)
        this.#scopes.set(scope, Math.max(this.#scopes.get(scope) ?? 0, epoch))
        sentAt = performance.now()
        installed = object(await this.#rawCall('installGrant', { ...grantRequest, executor_boot_id: this.#executorBootId, ttl_ms: 25000 }, 5000, signal))
      }
      if (lease?.timer !== undefined && lease.activeCalls.size === 0) {
        clearInterval(lease.timer)
        lease.timer = undefined
      }
      lease = {
        id: string(installed.grant_id), scope, epoch, ...(current === undefined ? {} : { authority: current }),
        permission, projectId, expiresAt: grantDeadline(sentAt, installed.ttl_ms),
        activeCalls: new Set(), timer: undefined, renewing: false
      }
      this.#leases.set(key, lease)
    }
    const metadata = audit?.clone() ?? new grpc.Metadata()
    metadata.set('x-lens-grant-id', lease.id)
    const controller = new AbortController(), combined = signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal])
    const activeLease = lease
    activeLease.activeCalls.add(controller)
    if (activeLease.timer === undefined) {
      activeLease.timer = setInterval(() => {
        if (activeLease.renewing || activeLease.activeCalls.size === 0) return
        activeLease.renewing = true
        void (async () => {
          if (activeLease.authority && checkAuthority(activeLease.authority).policyRevision !== epoch) {
            fail('AUTHORIZATION_CHANGED', 403, 'Execution authority changed.')
          }
          const sentAt = performance.now()
          const renewed = object(await this.#rawCall('renewGrant', { grant_id: activeLease.id, scope_epoch: epoch, ttl_ms: 25000 }, 5000, this.#lifetime.signal))
          activeLease.expiresAt = grantDeadline(sentAt, renewed.ttl_ms)
        })().catch((error: unknown) => {
          const fatal = !(error instanceof ExecutorCallError)
            || error.grpcCode === grpc.status.PERMISSION_DENIED
            || error.grpcCode === grpc.status.UNAUTHENTICATED
            || performance.now() >= activeLease.expiresAt - 1000
          if (fatal) {
            for (const active of activeLease.activeCalls) active.abort(error)
          }
        }).finally(() => { activeLease.renewing = false })
      }, 10000)
      activeLease.timer.unref()
    }
    const releaseCall = (): void => {
      activeLease.activeCalls.delete(controller)
      if (activeLease.activeCalls.size === 0 && activeLease.timer !== undefined) {
        clearInterval(activeLease.timer)
        activeLease.timer = undefined
      }
      controller.abort()
    }
    try {
      const response = await this.#rawCall(method, request, timeoutMs, combined, metadata)
      if (current) checkAuthority(current)
      return response
    } catch (error) {
      if (error instanceof ExecutorCallError && ['GRANT_INVALID', 'GRANT_EXPIRED', 'SCOPE_NOT_SYNCHRONIZED'].some(code => error.message === `EXECUTOR_PRE_DISPATCH:${code}`)) {
        this.#executorBootId = ''; this.#paired = false; this.#scopes.clear(); this.#clearLeases()
        if (!authorizationRetry) {
          releaseCall()
          return await this.call(method, request, timeoutMs, signal, audit, true)
        }
      }
      throw error
    } finally { releaseCall() }
  }

  #checkAuthority(authority: RunAuthority, permission: AccessPermission, projectId: string): RunAuthority {
    if (!this.#validator) fail('AUTHORIZATION_UNAVAILABLE', 503, 'Executor authority validation is not configured.')
    return this.#validator(authority, permission, projectId || undefined)
  }

  async #loadCredential(): Promise<void> {
    let source: string
    try { source = (await readFile(this.#credentialPath, 'utf8')).trim() }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
    const value: unknown = source.startsWith('{') ? JSON.parse(source) : { credential: source }
    if (!value || typeof value !== 'object' || !('credential' in value) || typeof value.credential !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(value.credential)) throw new Error('Invalid Core Executor credential file.')
    this.#metadata.set('x-lens-core-credential', value.credential)
    if ('request_id' in value && typeof value.request_id === 'string') this.#pairRequest = value.request_id
  }

  async #ensurePair(caller?: AbortSignal): Promise<void> {
    caller?.throwIfAborted()
    if (this.#paired) return
    this.#connect ??= this.#pair(this.#lifetime.signal).finally(() => { this.#connect = undefined })
    if (!caller) return this.#connect
    const operation = this.#connect
    return new Promise<void>((resolve, reject) => {
      const abort = (): void => reject(caller.reason instanceof Error ? caller.reason : new Error('Executor pairing wait cancelled.'))
      caller.addEventListener('abort', abort, { once: true })
      void operation.then(resolve, reject).finally(() => caller.removeEventListener('abort', abort))
    })
  }

  async #pair(signal: AbortSignal): Promise<void> {
    const identity = object(await this.#rawCall('identity', {}, 5000, signal))
    this.#executorBootId = string(identity.executor_boot_id)
    let status = object(await this.#rawCall('pairStatus', {}, 5000, signal))
    if (status.status === 'active') { this.#paired = true; return }
    if (status.status === 'reset') {
      this.#pairRequest = undefined
      this.#metadata.remove('x-lens-core-credential')
      status = { ...status, status: 'unknown' }
    }
    if (status.status === 'revoked') fail('EXECUTOR_PAIR_REVOKED', 403, 'Executor pairing was revoked. Recover it in local pairing management.')
    if (status.status === 'recovery_required') fail('EXECUTOR_PAIR_RECOVERY_REQUIRED', 403, 'Executor pairing requires local credential recovery.')
    if (status.status === 'unknown') {
      // A lost confirmation response is safe: an existing pending record is checked before starting again.
      if (this.#pairRequest) {
        try { status = object(await this.#rawCall('pairConfirm', { request_id: this.#pairRequest }, 5000, signal)) }
        catch (error) { if (!(error instanceof ExecutorCallError) || error.grpcCode !== grpc.status.UNAUTHENTICATED) throw error; this.#pairRequest = undefined }
      }
      if (status.status === 'unknown' && !this.#pairRequest) {
        const started = object(await this.#rawCall('pairStart', {}, 5000, signal))
        const credential = string(started.credential), requestId = string(started.request_id)
        if (!/^[A-Za-z0-9_-]{43}$/u.test(credential)) fail('EXECUTOR_PROTOCOL_ERROR', 503, 'Executor returned an invalid pairing credential.')
        await mkdir(dirname(this.#credentialPath), { recursive: true })
        const staging = `${this.#credentialPath}.staging`
        await mkdir(staging, { recursive: true, mode: 0o700 })
        const temporary = join(staging, `${randomUUID()}.tmp`)
        try { await writeFile(temporary, JSON.stringify({ request_id: requestId, credential }), { mode: 0o600 }); await rename(temporary, this.#credentialPath) }
        finally { await rm(temporary, { force: true }) }
        this.#metadata.set('x-lens-core-credential', credential); this.#pairRequest = requestId
        status = object(await this.#rawCall('pairConfirm', { request_id: requestId }, 5000, signal))
      }
    }
    if (status.status === 'active') { this.#paired = true; return }
    fail('EXECUTOR_PAIR_PENDING', 503, 'Executor pairing is awaiting Launcher approval.')
  }

  #rawCall(method: string, request: ObjectValue, timeoutMs: number, signal?: AbortSignal, audit?: grpc.Metadata): Promise<Json> {
    const metadata = this.#metadata.clone()
    if (audit !== undefined) metadata.merge(audit)
    const invoke = this.#client[method]
    if (invoke === undefined) fail('EXECUTOR_PROTOCOL_ERROR', 503, `Executor RPC ${method} is unavailable.`)
    return new Promise((resolveResult, reject) => {
      signal?.throwIfAborted()
      let call: grpc.ClientUnaryCall | undefined
      const abort = (): void => { call?.cancel() }
      signal?.addEventListener('abort', abort, { once: true })
      try {
        call = invoke.call(this.#client, request, metadata, { deadline: Date.now() + timeoutMs }, (error, response) => {
          signal?.removeEventListener('abort', abort)
          if (error !== null) {
            if (error.code === grpc.status.UNAUTHENTICATED) { this.#paired = false; this.#clearLeases(); this.#scopes.clear() }
            reject(new ExecutorCallError(error.details || error.message, error.code))
          }
          else resolveResult(jsonValue(response))
        })
        if (signal?.aborted === true) call.cancel()
      } catch (error) {
        signal?.removeEventListener('abort', abort)
        throw error
      }
    })
  }
}

export function executorCapabilities(adapter: ExecutorClient): readonly RegisteredCapability[] {
  return definitions.map((definition) => ({
    definition,
    adapter,
    manifest: capabilityManifest(definition),
    claims: () => claims(definition.id)
  }))
}

function invocationMetadata(invocation: CapabilityInvocation): grpc.Metadata {
  const audit = new grpc.Metadata()
  audit.set('x-lens-call-id', invocation.callId)
  audit.set('x-lens-project-id', invocation.projectId)
  audit.set('x-lens-workspace-id', invocation.workspaceId)
  if (invocation.agentId !== null) audit.set('x-lens-agent-id', invocation.agentId)
  if (invocation.taskId !== undefined) audit.set('x-lens-task-id', invocation.taskId)
  return audit
}

function grantDeadline(sentAt: number, ttl: unknown): number {
  if (typeof ttl !== 'number' || !Number.isSafeInteger(ttl) || ttl <= 0 || ttl > 30000) {
    fail('EXECUTOR_PROTOCOL_ERROR', 503, 'Executor returned an invalid grant lifetime.')
  }
  return sentAt + ttl
}

function executorIdentityPath(root: string, config: { address: string; identityPath?: string }): string {
  return resolve(root, config.identityPath ?? `config/executor-${createHash('sha256').update(config.address).digest('hex').slice(0, 16)}.identity.json`)
}

const outputLimits: Readonly<Record<string, number>> = { edit_file: 262144, patch_file: 262144, grep: 2097152 }
const defaultAssignments: Readonly<Record<string, CapabilityDefinition['defaultAssignment']>> = {
  read_file: 'all_new_agents', view_image: 'all_new_agents', edit_file: 'all_new_agents', patch_file: 'all_new_agents', glob: 'all_new_agents', grep: 'all_new_agents'
}

// Both editing formats are available at the first model step.
const eagerCapabilities: ReadonlySet<string> = new Set(['read_file', 'view_image', 'edit_file', 'patch_file', 'glob', 'grep', 'list_terminals', 'terminal_command_run', 'terminal_interact', 'terminal_read'])
const definitions: readonly CapabilityDefinition[] = [
  definition('read_file', 'Read files or directories', 'Use path or files:[{path,...}] in one Workspace. UTF-8 files preserve line endings. Directories list sorted names including hidden entries and append / to subdirectories. Use start_line (1-based) or offset (UTF-8 byte). Continue a partial page with path and its cursor. Directory changes invalidate cursors. Default 2000 lines per target, 64 KiB shared. Batch files returns an ordered prefix. Resubmit omitted targets. Invalid reads fail the batch.', 'read_only'),
  definition('view_image', 'View image', 'View a Workspace PNG, JPEG, GIF or WebP up to 5 MiB. Direct calls display the image. In PTC, use image((await tools.view_image({path})).artifact_ids[0]) to display it.', 'read_only'),
  definition('edit_file', 'Edit file', 'Create a UTF-8 file, rewrite an existing file, or apply ordered literal replacements. create requires a missing target; edit/rewrite require an existing regular UTF-8 file. For create/rewrite provide content and omit edits; for edit provide edits and omit content. Empty content is allowed. Each old_string must match exactly once unless replace_all is true. Supply different replacement text. Preserve indentation. LF and CRLF match interchangeably and inserted lines inherit local endings. All edits are validated before one atomic commit. At most 128 edits and 8 MiB of input/file content. Changes are recorded in file history.', 'workspace_write'),
  definition('patch_file', 'Patch files', 'Apply one or more file sections enclosed by *** Begin Patch and *** End Patch. Use *** Add File: path with + lines, *** Delete File: path, or *** Update File: path optionally followed by *** Move to: destination. For updates use @@ or @@ anchor, then prefix each line with space (context), - (remove) or + (insert). Preserve indentation after the prefix. Use *** End of File to match the end. Returns per-file changes. Example:\n*** Begin Patch\n*** Update File: app.ts\n@@\n-const n = 1\n+const n = 2\n*** End Patch', 'workspace_write'),
  definition('glob', 'Glob files', 'Find Workspace files by one or more patterns with *, **, ?, [a-z] and {a,b}. Excludes win. truncation_reasons identifies result or byte limits. Recursive searches honor .gitignore files inside a Workspace root that is itself a Git repository, unless include_ignored is true. Explicit files bypass ignore rules. gitignore_status describes visited roots; gitignore_path_ignored indicates a requested directory was excluded. External Git excludes and configuration are not read.', 'read_only'),
  definition('grep', 'Search files', 'Find text or regular expression matches inside Workspace files. Recursive searches honor .gitignore files inside a Workspace root that is itself a Git repository, unless include_ignored is true. Explicit files bypass ignore rules. gitignore_status describes visited roots; gitignore_path_ignored indicates a requested directory was excluded. External Git excludes and configuration are not read. Default content gives matching lines and optional context rows, with 1-based line and optional UTF-16 column. files gives paths, count gives per-path matching line counts. glob and include select files by any pattern, exclude wins. multiline matches across lines, invert_match selects untouched lines. before_context and after_context override context. max_results counts hits or files. See truncation_reasons for result, byte or scan limits.', 'read_only'),
  definition('list_terminals', 'List terminals', 'List this Agent’s terminals in the Workspace, with command, Shell, cwd, start time, limits, unread bytes and state.', 'read_only'),
  definition('terminal_command_run', 'Run command', 'Run a script with a Workspace Shell. Use tty for a REPL, persistent Shell or TUI. Returns on exit, input, ready or interactive idle. Background receipts include terminal_id. Use terminal_interact to continue.', 'full'),
  definition('terminal_interact', 'Interact with terminal', 'Send one input, paste, keys (Enter, ArrowDown, Ctrl+C), mouse or control action. Wait for the next interactive state or exit. Idle only indicates silence.', 'full'),
  definition('terminal_read', 'Read terminal', 'Read live or archived terminal output. Follow next_offset for more bytes, or request a complete screen or screenshot. Reading never sends input.', 'read_only'),
]

function claims(capabilityId: string): readonly ResourceClaim[] {
  // Core cannot canonicalize a remote filesystem. Cover all aliases and command
  // side effects in this scheduler's execution domain; concurrent reads remain safe.
  return [{ resource: '*', mode: ['edit_file', 'patch_file', 'terminal_command_run', 'terminal_interact'].includes(capabilityId) ? 'write' : 'read' }]
}

export async function verifySharedWorkspace(root: string, read: (path: string, expected: string) => Promise<boolean>): Promise<void> {
  let directory: string | undefined
  try {
    const expected = randomBytes(32).toString('hex')
    let path: string
    try {
      directory = await mkdtemp(join(root, '.lens-shared-'))
      path = join(directory, 'probe')
      await writeFile(path, expected, { mode: 0o600 })
    } catch {
      fail('SHARED_WORKSPACE_REQUIRED', 409, 'Core could not create a shared Workspace probe.')
    }
    if (!await read(path, expected)) fail('SHARED_WORKSPACE_REQUIRED', 409, 'Core and Executor do not share this Workspace.')
  } finally {
    if (directory !== undefined) await rm(directory, { recursive: true, force: true })
  }
}

async function channelCredentials(root: string, config: HarnessConfig['executor']): Promise<grpc.ChannelCredentials> {
  if (config.tls?.enabled !== true) return grpc.credentials.createInsecure()
  const ca = config.tls.caFile === undefined ? undefined : await readFile(resolve(root, config.tls.caFile))
  const cert = config.tls.certFile === undefined ? undefined : await readFile(resolve(root, config.tls.certFile))
  const key = config.tls.keyFile === undefined ? undefined : await readFile(resolve(root, config.tls.keyFile))
  return grpc.credentials.createSsl(ca, key, cert)
}

async function loadIdentity(path: string): Promise<ExecutorIdentity> {
  try {
    const document = JSON.parse(await readFile(path, 'utf8')) as Readonly<Record<string, unknown>>
    if (typeof document.mac === 'string' && typeof document.hardwareId === 'string') return { mac: document.mac, hardwareId: document.hardwareId }
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code !== 'ENOENT') throw error
  }
  const value = {
    mac: [...randomBytes(6)].map((byte) => byte.toString(16).padStart(2, '0')).join(':'),
    hardwareId: randomBytes(16).toString('hex')
  }
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flush: true })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
  return value
}

function definition(id: keyof typeof executorInputs, title: string, description: string, effect: CapabilityDefinition['effect']): CapabilityDefinition {
  return { id, title, description, effect, adapterId: 'executor', loadMode: eagerCapabilities.has(id) ? 'eager' : 'deferred', outputLimitBytes: outputLimits[id] ?? 1048576, defaultAssignment: defaultAssignments[id] ?? 'configured', inputSchema: executorInputs[id], outputSchema: executorOutputs[id] }
}

function editEntries(value: unknown): readonly { readonly old_string: string; readonly new_string: string; readonly replace_all: boolean }[] {
  if (!Array.isArray(value)) fail('INVALID_INPUT', 400, 'edits must be an array.')
  return value.map((entry: unknown) => {
    const edit = object(jsonValue(entry))
    return { old_string: string(edit.old_string), new_string: text(edit.new_string), replace_all: edit.replace_all === true }
  })
}

function readTarget(workspaceId: string, input: { path?: string; start_line?: number; max_lines?: number; offset?: number; directory_nul_delimited?: boolean; cursor?: string }) {
  const path = string(input.path)
  const scope = createHash('sha256').update(JSON.stringify([workspaceId, path])).digest('base64url')
  let offset = input.offset ?? 0
  let nul = input.directory_nul_delimited === true
  let digest: string | null = null
  if (input.cursor !== undefined) {
    let cursor: unknown
    try { cursor = JSON.parse(Buffer.from(input.cursor, 'base64url').toString()) } catch { /* invalid */ }
    if (!Array.isArray(cursor) || cursor.length !== 4 || cursor[0] !== scope || !Number.isSafeInteger(cursor[1]) || cursor[1] < 0 ||
      typeof cursor[2] !== 'boolean' || (cursor[3] !== null && (typeof cursor[3] !== 'string' || !/^[0-9a-f]{64}$/u.test(cursor[3])))) {
      fail('CALL_ARGUMENTS_INVALID', 400, 'Invalid read cursor for this Workspace and path.')
    }
    offset = cursor[1] as number
    nul = cursor[2]
    digest = cursor[3] as string | null
  }
  return { scope, request: { path, start_line: input.start_line ?? 1, max_lines: input.max_lines ?? 2000, offset,
    ...(nul ? { directory_nul_delimited: true } : {}), ...(digest ? { directory_digest: digest } : {}) } }
}

function result(content: Json): CapabilityOutput {
  const value = object(content)
  return structuredOutput(content, { capture: value.truncated === true ? 'partial' : value.truncated === false ? 'complete' : 'unknown' })
}

function bounded(value: string, field: string): string {
  const bytes = Buffer.byteLength(value, 'utf8')
  if (bytes > contentLimitBytes) fail('CALL_ARGUMENTS_INVALID', 422, `${field} is ${bytes} bytes, above the ${contentLimitBytes} byte limit for a single Call.`)
  return value
}

function object(value: Json): Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail('INVALID_INPUT', 400, 'Executor input must be an object.')
  return value as Readonly<Record<string, unknown>>
}

function string(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) fail('INVALID_INPUT', 400, 'A required string is missing.')
  return value
}

function text(value: unknown): string {
  if (typeof value !== 'string') fail('INVALID_INPUT', 400, 'A required text value is missing.')
  return value
}

function metadataValue(metadata: grpc.Metadata | undefined, name: string): string {
  const value = metadata?.get(name)[0]
  return typeof value === 'string' ? value : ''
}


function jsonValue(value: unknown): Json {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') return value
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64')
  if (Array.isArray(value)) return value.map(jsonValue)
  if (typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, jsonValue(entry)]))
  fail('EXECUTOR_PROTOCOL_ERROR', 503, 'Executor returned a non-JSON value.')
}
