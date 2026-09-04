import { randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as grpc from '@grpc/grpc-js'
import * as protoLoader from '@grpc/proto-loader'
import { fail, type CapabilityAdapter, type CapabilityDefinition, type CapabilityInvocation, type CapabilityOutput, type FileSnapshotOutput, type Json } from '../core/domain.js'
import type { ConfigRuntime } from '../config/runtime.js'
import type { HarnessConfig } from '../config/schema.js'
import type { RegisteredCapability, ResourceClaim } from '../runtime/capabilities.js'
import { capabilityManifest } from '../runtime/manifests.js'
import { createReversePatch } from '../runtime/textdiff.js'

type ObjectValue = Readonly<Record<string, unknown>>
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

export class ExecutorClient implements CapabilityAdapter {
  readonly id = 'executor'
  readonly #client: DynamicClient
  readonly #metadata = new grpc.Metadata()

  private constructor(client: DynamicClient, readonly config: ConfigRuntime, identity?: ExecutorIdentity) {
    this.#client = client
    if (identity !== undefined) {
      this.#metadata.set('x-lens-client-kind', 'native')
      this.#metadata.set('x-lens-client-mac', identity.mac)
      this.#metadata.set('x-lens-hardware-id', identity.hardwareId)
    }
  }

  static async create(root: string, runtime: ConfigRuntime): Promise<ExecutorClient> {
    const config = runtime.current.config.executor
    const packageDefinition = protoLoader.loadSync(executorProtoPath, { keepCase: true, longs: Number, defaults: true, oneofs: true })
    const loaded = grpc.loadPackageDefinition(packageDefinition) as unknown as {
      lens: { executor: { v1: { Executor: grpc.ServiceClientConstructor } } }
    }
    const credentials = await channelCredentials(root, config)
    const clientIdentity = config.identityPath === undefined ? undefined : await loadIdentity(resolve(root, config.identityPath))
    return new ExecutorClient(new loaded.lens.executor.v1.Executor(config.address, credentials) as DynamicClient, runtime, clientIdentity)
  }

  close(): void {
    this.#client.close()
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

  validatePaths(paths: readonly string[], signal?: AbortSignal, createIfMissing = false): Promise<Json> {
    return this.call('validateWorkspacePaths', { workspace_paths: paths, create_if_missing: createIfMissing }, 30000, signal)
  }

  async execute(invocation: CapabilityInvocation): Promise<CapabilityOutput> {
    const input = object(invocation.arguments)
    const common = { workspace_paths: invocation.workspacePaths, full_access: invocation.fullAccess === true }
    const worker = this.config.current.config.worker
    if (invocation.capabilityId === 'read_file') return result(await this.call('readFile', { ...common, path: string(input.path) }, 30000, invocation.signal))
    if (invocation.capabilityId === 'write_file') {
      const newContent = text(input.content)
      return writeResult(await this.call('writeFile', { ...common, path: string(input.path), content: newContent }, 30000, invocation.signal), newContent)
    }
    if (invocation.capabilityId === 'edit_file') {
      const oldString = string(input.old_string)
      const newString = text(input.new_string)
      const replaceAll = input.replace_all === true
      return editResult(await this.call('editFile', { ...common, path: string(input.path), old_string: oldString, new_string: newString, replace_all: replaceAll }, 30000, invocation.signal), oldString, newString, replaceAll)
    }
    if (invocation.capabilityId === 'glob') return result(await this.call('glob', { ...common, pattern: string(input.pattern), path: optionalString(input.path) ?? '.', include_hidden: input.include_hidden === true, max_results: optionalNumber(input.max_results) ?? 1000 }, 30000, invocation.signal))
    if (invocation.capabilityId === 'grep') return result(await this.call('grep', {
      ...common,
      pattern: string(input.pattern),
      path: optionalString(input.path) ?? '.',
      glob: optionalString(input.glob) ?? '',
      include_hidden: input.include_hidden === true,
      literal: input.literal === true,
      case_insensitive: input.case_sensitive === false,
      max_results: optionalNumber(input.max_results) ?? 1000,
      max_bytes_per_file: optionalNumber(input.max_bytes_per_file) ?? 1048576
    }, 30000, invocation.signal))
    if (invocation.capabilityId === 'terminal_command_run') {
      const timeout = optionalNumber(input.timeout_ms) ?? worker.timeoutMs
      return processResult(await this.call('runCommand', { ...common, command: string(input.command), args: strings(input.args), cwd: optionalString(input.cwd) ?? '.', env: stringRecord(input.env), timeout_ms: timeout, output_limit_bytes: optionalNumber(input.output_limit_bytes) ?? worker.outputLimitBytes }, timeout + 5000, invocation.signal))
    }
    if (invocation.capabilityId === 'git_run') {
      const timeout = optionalNumber(input.timeout_ms) ?? worker.timeoutMs
      return processResult(await this.call('gitRun', { ...common, args: strings(input.args), cwd: optionalString(input.cwd) ?? '.', timeout_ms: timeout, output_limit_bytes: optionalNumber(input.output_limit_bytes) ?? worker.outputLimitBytes }, timeout + 5000, invocation.signal))
    }
    if (invocation.capabilityId === 'internet_search') return result(await this.call('internetSearch', { query: string(input.query), max_results: optionalNumber(input.max_results) ?? 5 }, 30000, invocation.signal))
    if (invocation.capabilityId === 'open_in_file_manager') return result(await this.call('openInFileManager', { ...common, path: optionalString(input.path) ?? '.' }, 30000, invocation.signal))
    fail('CAPABILITY_NOT_FOUND', 404, 'The Executor Capability does not exist.')
  }

  call(method: string, request: ObjectValue, timeoutMs: number, signal?: AbortSignal): Promise<Json> {
    const invoke = this.#client[method]
    if (invoke === undefined) fail('EXECUTOR_PROTOCOL_ERROR', 503, `Executor RPC ${method} is unavailable.`)
    return new Promise((resolveResult, reject) => {
      const call = invoke.call(this.#client, request, this.#metadata, { deadline: Date.now() + timeoutMs }, (error, response) => {
        if (error !== null) reject(new Error(error.details || error.message))
        else resolveResult(jsonValue(response))
      })
      signal?.addEventListener('abort', () => call.cancel(), { once: true })
    })
  }
}

export function executorCapabilities(adapter: ExecutorClient): readonly RegisteredCapability[] {
  return definitions.map((definition) => ({
    definition,
    adapter,
    manifest: capabilityManifest(definition),
    claims: (input, paths) => claims(definition.id, object(input), paths)
  }))
}

const stringSchema = { type: 'string', minLength: 1 } as const
const stringArray = { type: 'array', items: { type: 'string' } } as const
const environmentSchema = { type: 'object', additionalProperties: { type: 'string' } } as const
const positive = { type: 'integer', minimum: 1 } as const
const outputLimits: Readonly<Record<string, number>> = { edit_file: 262144, internet_search: 262144, grep: 2097152, open_in_file_manager: 4096 }
const defaultAssignments: Readonly<Record<string, CapabilityDefinition['defaultAssignment']>> = {
  read_file: 'all_new_agents', write_file: 'all_new_agents', edit_file: 'all_new_agents', glob: 'all_new_agents', grep: 'all_new_agents', open_in_file_manager: 'none'
}
const definitions: readonly CapabilityDefinition[] = [
  definition('read_file', 'Read file', 'Read UTF-8 file content inside the Workspace.', 'read_only', { path: stringSchema }, ['path']),
  definition('write_file', 'Write file', 'Write UTF-8 file content inside the Workspace.', 'workspace_write', { path: stringSchema, content: { type: 'string' } }, ['path', 'content']),
  definition('edit_file', 'Edit file', 'Replace exact text inside a Workspace file.', 'workspace_write', { path: stringSchema, old_string: stringSchema, new_string: { type: 'string' }, replace_all: { type: 'boolean' } }, ['path', 'old_string', 'new_string']),
  definition('glob', 'Glob files', 'Find Workspace files by wildcard pattern.', 'read_only', { pattern: stringSchema, path: stringSchema, include_hidden: { type: 'boolean' }, max_results: { ...positive, maximum: 10000 } }, ['pattern']),
  definition('grep', 'Search files', 'Find text or regular expression matches inside Workspace files.', 'read_only', { pattern: stringSchema, path: stringSchema, glob: stringSchema, literal: { type: 'boolean' }, case_sensitive: { type: 'boolean' }, include_hidden: { type: 'boolean' }, max_results: { ...positive, maximum: 10000 }, max_bytes_per_file: { ...positive, maximum: 10485760 } }, ['pattern']),
  definition('terminal_command_run', 'Run command', 'Run a command without a shell inside the Workspace.', 'full', { command: stringSchema, args: stringArray, cwd: stringSchema, env: environmentSchema, timeout_ms: positive, output_limit_bytes: positive }, ['command']),
  definition('git_run', 'Run Git', 'Run Git arguments inside the Workspace.', 'full', { args: stringArray, cwd: stringSchema, timeout_ms: positive, output_limit_bytes: positive }, ['args']),
  definition('internet_search', 'Search internet', 'Search public web pages.', 'external', { query: stringSchema, max_results: { ...positive, maximum: 20 } }, ['query']),
  definition('open_in_file_manager', 'Open in file manager', 'Open a Workspace path in the operating system file manager.', 'external', { path: stringSchema }, [])
]

function claims(capabilityId: string, input: Readonly<Record<string, unknown>>, paths: readonly string[]): readonly ResourceClaim[] {
  if (capabilityId === 'internet_search') return [{ resource: 'network', mode: 'read' }]
  const root = paths[0] ?? '*'
  const path = optionalString(input.path) ?? optionalString(input.cwd) ?? '.'
  const resource = isAbsolute(path) ? resolve(path) : resolve(root, path)
  return [{ resource, mode: ['write_file', 'edit_file', 'terminal_command_run', 'git_run'].includes(capabilityId) ? 'write' : 'read' }]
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
  } catch {
    // The identity file is created below when absent or invalid.
  }
  const value = {
    mac: [...randomBytes(6)].map((byte) => byte.toString(16).padStart(2, '0')).join(':'),
    hardwareId: randomBytes(16).toString('hex')
  }
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  return value
}

function definition(id: string, title: string, description: string, effect: CapabilityDefinition['effect'], properties: Readonly<Record<string, Json>>, required: readonly string[]): CapabilityDefinition {
  return { id, title, description, effect, adapterId: 'executor', loadMode: 'deferred', outputLimitBytes: outputLimits[id] ?? 1048576, defaultAssignment: defaultAssignments[id] ?? 'configured', inputSchema: { type: 'object', additionalProperties: false, properties, required } }
}

function result(content: Json): CapabilityOutput {
  return { content }
}

// write_file/edit_file/terminal_command_run/git_run carry pre-Call file state (for a future
// revert) on the gRPC response, alongside the normal model-visible fields. That file state is
// stripped out of `content` here and returned as `fileSnapshots` instead: it must never reach the
// model transcript and must never be subject to the Capability's outputLimitBytes.

function writeResult(content: Json, newContent: string): CapabilityOutput {
  const value = object(content)
  const relativePath = string(value.relative_path)
  const snapshot: FileSnapshotOutput = value.previous_existed === true
    ? { relativePath, existedBefore: true, patch: createReversePatch(newContent, text(value.previous_content)) }
    : { relativePath, existedBefore: false }
  return { content: omit(value, 'previous_existed', 'previous_content') as Json, fileSnapshots: [snapshot] }
}

function editResult(content: Json, oldString: string, newString: string, replaceAll: boolean): CapabilityOutput {
  const value = object(content)
  const relativePath = string(value.relative_path)
  const previousContent = text(value.previous_content)
  // Core already knows old_string/new_string/replace_all, so it can recompute the post-edit
  // ("after") content itself instead of requiring the Executor to send it back too.
  const afterContent = replaceAll ? previousContent.replaceAll(oldString, newString) : previousContent.replace(oldString, newString)
  const snapshot: FileSnapshotOutput = { relativePath, existedBefore: true, patch: createReversePatch(afterContent, previousContent) }
  return { content: omit(value, 'previous_content') as Json, fileSnapshots: [snapshot] }
}

function processResult(content: Json): CapabilityOutput {
  const value = object(content)
  const signal = optionalString(value.signal)
  const exitCode = typeof value.exit_code === 'number' ? value.exit_code : -1
  const failed = exitCode !== 0 || signal !== undefined
  // changed_files_truncated (the Workspace tree snapshot hit EXECUTOR_SNAPSHOT_MAX_FILES/
  // EXECUTOR_SNAPSHOT_MAX_FILE_BYTES) is intentionally dropped here: revert_call has no way to
  // report incompleteness to its caller yet. Wire it through if that becomes necessary.
  const snapshots = fileChanges(value.changed_files)
  return {
    content: omit(value, 'changed_files', 'changed_files_truncated') as Json,
    ...(failed ? { outcome: 'failed', errorCode: signal === 'TIMEOUT' ? 'WORKER_TIMEOUT' : signal === 'CANCELLED' ? 'WORKER_CANCELLED' : 'WORKER_EXIT_NONZERO' } : {}),
    ...(snapshots.length > 0 ? { fileSnapshots: snapshots } : {})
  }
}

function omit(value: Readonly<Record<string, unknown>>, ...keys: readonly string[]): Readonly<Record<string, unknown>> {
  return Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)))
}

function fileChanges(value: unknown): readonly FileSnapshotOutput[] {
  if (!Array.isArray(value)) return []
  return value.map((entry) => {
    const record = object(entry as Json)
    const relativePath = string(record.relative_path)
    return record.existed_before === true
      ? { relativePath, existedBefore: true, patch: createReversePatch(text(record.content_after), text(record.content_before)) }
      : { relativePath, existedBefore: false }
  })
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

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function strings(value: unknown): readonly string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) fail('INVALID_INPUT', 400, 'args must be a string array.')
  return value as readonly string[]
}

function stringRecord(value: unknown): Readonly<Record<string, string>> {
  if (value === undefined) return {}
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.values(value).some((entry) => typeof entry !== 'string')) fail('INVALID_INPUT', 400, 'env must be a string map.')
  return value as Readonly<Record<string, string>>
}

function jsonValue(value: unknown): Json {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') return value
  if (Array.isArray(value)) return value.map(jsonValue)
  if (typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, jsonValue(entry)]))
  fail('EXECUTOR_PROTOCOL_ERROR', 503, 'Executor returned a non-JSON value.')
}
