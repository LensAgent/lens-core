// gRPC client for the Executor service. Every lens-core adapter that used to
// touch the filesystem/terminal/git directly now delegates here instead —
// see executor-adapters.ts. Authenticates every call using this instance's
// persisted native client identity (identity.ts) via the same x-lens-client-*
// metadata headers the HTTP API reads from real client requests.

import { existsSync } from 'node:fs'
import * as grpc from '@grpc/grpc-js'
import * as protoLoader from '@grpc/proto-loader'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { lensError } from '../../../../../packages/contracts/src/index.js'
import type { ExecutorClientIdentity } from './identity.js'

// Works whether running compiled (dist/apps/server/src/modules/executor/client.js,
// 6 levels under the project root) or via `tsx` directly against the .ts
// source (5 levels under the root) — searches upward instead of hardcoding a depth.
function findProtoPath(startDir: string): string {
  let dir = startDir
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = resolve(dir, 'proto/executor.proto')
    if (existsSync(candidate)) return candidate
    const parent = resolve(dir, '..')
    if (parent === dir) break
    dir = parent
  }
  throw new Error(`Could not locate proto/executor.proto by searching upward from ${startDir}`)
}

const here = dirname(fileURLToPath(import.meta.url))
const PROTO_PATH = findProtoPath(here)

export interface ExecutorReadFileResult { readonly content: string; readonly truncated: boolean }
export interface ExecutorWriteFileResult { readonly relativePath: string; readonly bytes: number }
export interface ExecutorEditFileResult { readonly relativePath: string; readonly replacements: number; readonly bytes: number }
export interface ExecutorGlobResult { readonly matches: readonly string[]; readonly count: number; readonly truncated: boolean }
export interface ExecutorGrepMatch { readonly path: string; readonly line: number; readonly text: string }
export interface ExecutorGrepResult { readonly matches: readonly ExecutorGrepMatch[]; readonly count: number; readonly truncated: boolean }
export interface ExecutorBrowseEntry { readonly name: string; readonly isDirectory: boolean }
export interface ExecutorBrowseResult { readonly relativePath: string; readonly entries: readonly ExecutorBrowseEntry[] }
export interface ExecutorCommandResult {
  readonly exitCode: number
  readonly signal: string
  readonly stdout: string
  readonly stderr: string
  readonly durationMs: number
  readonly stdoutTruncated: boolean
  readonly stderrTruncated: boolean
}
export interface ExecutorGitResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly durationMs: number
  readonly stdoutTruncated: boolean
  readonly stderrTruncated: boolean
}
export interface ExecutorSearchResult {
  readonly results: readonly { readonly title: string; readonly url: string; readonly snippet: string }[]
  readonly provider: string
}
export interface ExecutorListAllowedParentResult {
  readonly allowedParentDir: string
  readonly relativePath: string
  readonly entries: readonly ExecutorBrowseEntry[]
}
export interface ExecutorValidateWorkspacePathsResult {
  readonly resolvedPaths: readonly string[]
  readonly created: boolean
}
export interface ExecutorOpenInFileManagerResult {
  readonly openedPath: string
  readonly platform: string
}
export interface ExecutorChooseWorkspaceFolderResult {
  readonly cancelled: boolean
  readonly chosenPath: string
  readonly platform: string
}

interface RawExecutorClient extends grpc.Client {
  health(request: object, metadata: grpc.Metadata, options: grpc.CallOptions, callback: (error: grpc.ServiceError | null, response: unknown) => void): grpc.ClientUnaryCall
  readFile(request: object, metadata: grpc.Metadata, options: grpc.CallOptions, callback: (error: grpc.ServiceError | null, response: unknown) => void): grpc.ClientUnaryCall
  writeFile(request: object, metadata: grpc.Metadata, options: grpc.CallOptions, callback: (error: grpc.ServiceError | null, response: unknown) => void): grpc.ClientUnaryCall
  editFile(request: object, metadata: grpc.Metadata, options: grpc.CallOptions, callback: (error: grpc.ServiceError | null, response: unknown) => void): grpc.ClientUnaryCall
  glob(request: object, metadata: grpc.Metadata, options: grpc.CallOptions, callback: (error: grpc.ServiceError | null, response: unknown) => void): grpc.ClientUnaryCall
  grep(request: object, metadata: grpc.Metadata, options: grpc.CallOptions, callback: (error: grpc.ServiceError | null, response: unknown) => void): grpc.ClientUnaryCall
  browseProject(request: object, metadata: grpc.Metadata, options: grpc.CallOptions, callback: (error: grpc.ServiceError | null, response: unknown) => void): grpc.ClientUnaryCall
  runCommand(request: object, metadata: grpc.Metadata, options: grpc.CallOptions, callback: (error: grpc.ServiceError | null, response: unknown) => void): grpc.ClientUnaryCall
  gitRun(request: object, metadata: grpc.Metadata, options: grpc.CallOptions, callback: (error: grpc.ServiceError | null, response: unknown) => void): grpc.ClientUnaryCall
  internetSearch(request: object, metadata: grpc.Metadata, options: grpc.CallOptions, callback: (error: grpc.ServiceError | null, response: unknown) => void): grpc.ClientUnaryCall
  listAllowedParent(request: object, metadata: grpc.Metadata, options: grpc.CallOptions, callback: (error: grpc.ServiceError | null, response: unknown) => void): grpc.ClientUnaryCall
  validateWorkspacePaths(request: object, metadata: grpc.Metadata, options: grpc.CallOptions, callback: (error: grpc.ServiceError | null, response: unknown) => void): grpc.ClientUnaryCall
  openInFileManager(request: object, metadata: grpc.Metadata, options: grpc.CallOptions, callback: (error: grpc.ServiceError | null, response: unknown) => void): grpc.ClientUnaryCall
  chooseWorkspaceFolder(request: object, metadata: grpc.Metadata, options: grpc.CallOptions, callback: (error: grpc.ServiceError | null, response: unknown) => void): grpc.ClientUnaryCall
}

export interface ExecutorCallOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

export interface ExecutorTlsOptions {
  readonly enabled: boolean
  readonly ca?: Uint8Array | null
  readonly cert?: Uint8Array | null
  readonly key?: Uint8Array | null
}

export class ExecutorClient {
  readonly #client: RawExecutorClient
  readonly #identity: ExecutorClientIdentity

  constructor(address: string, identity: ExecutorClientIdentity, options: { readonly tls?: ExecutorTlsOptions } = {}) {
    this.#identity = identity
    const packageDefinition = protoLoader.loadSync(PROTO_PATH, {
      keepCase: false,
      longs: String,
      enums: String,
      defaults: true,
      oneofs: true
    })
    const proto = grpc.loadPackageDefinition(packageDefinition) as unknown as {
      readonly lens: { readonly executor: { readonly v1: {
        readonly Executor: new (address: string, credentials: grpc.ChannelCredentials) => RawExecutorClient
      } } }
    }
    const tls = options.tls
    if (tls?.enabled === true && ((tls.cert === undefined) !== (tls.key === undefined))) {
      throw new Error('Executor client TLS cert and key must be configured together.')
    }
    const credentials = tls?.enabled === true
      ? grpc.credentials.createSsl(
          tls.ca === undefined || tls.ca === null ? null : Buffer.from(tls.ca),
          tls.key === undefined || tls.key === null ? null : Buffer.from(tls.key),
          tls.cert === undefined || tls.cert === null ? null : Buffer.from(tls.cert)
        )
      : grpc.credentials.createInsecure()
    this.#client = new proto.lens.executor.v1.Executor(address, credentials)
  }

  #metadata(): grpc.Metadata {
    const metadata = new grpc.Metadata()
    metadata.set('x-lens-client-kind', 'native')
    metadata.set('x-lens-client-mac', this.#identity.mac)
    metadata.set('x-lens-hardware-id', this.#identity.hardwareId)
    return metadata
  }

  #call<Res>(method: keyof RawExecutorClient, request: object, options: ExecutorCallOptions = {}): Promise<Res> {
    return new Promise((resolvePromise, reject) => {
      const signal = options.signal
      const abortedAfterListener = signal?.aborted ?? false
      if (abortedAfterListener) {
        reject(lensError('WORKER_CANCELLED', 'The Executor call was cancelled before it started.', 409))
        return
      }
      let settled = false
      const rpcHolder: { value: grpc.ClientUnaryCall | undefined } = { value: undefined }
      const onAbort = (): void => {
        if (settled) return
        rpcHolder.value?.cancel()
        settled = true
        reject(lensError('WORKER_CANCELLED', 'The Executor call was cancelled.', 409))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      const invoke = this.#client[method] as (
        request: object,
        metadata: grpc.Metadata,
        callOptions: grpc.CallOptions,
        callback: (error: grpc.ServiceError | null, response: unknown) => void
      ) => grpc.ClientUnaryCall
      const callOptions: grpc.CallOptions = options.timeoutMs === undefined
        ? {}
        : { deadline: new Date(Date.now() + Math.max(1, options.timeoutMs)) }
      const abortedBeforeInvoke = signal?.aborted ?? false
      if (abortedBeforeInvoke) {
        onAbort()
        return
      }
      rpcHolder.value = invoke.call(this.#client, request, this.#metadata(), callOptions, (error, response) => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', onAbort)
        if (error) {
          if (error.code === grpc.status.CANCELLED && signal?.aborted === true) {
            reject(lensError('WORKER_CANCELLED', 'The Executor call was cancelled.', 409))
            return
          }
          if (error.code === grpc.status.DEADLINE_EXCEEDED) {
            reject(lensError('CALL_TIMEOUT', 'The Executor call timed out.', 504, { retryable: true }))
            return
          }
          reject(lensError(
            error.code === grpc.status.UNAUTHENTICATED ? 'EXECUTOR_UNVERIFIED' : 'EXECUTOR_UNAVAILABLE',
            error.details || error.message || 'The Executor service call failed.',
            error.code === grpc.status.UNAUTHENTICATED ? 403 : 502,
            { retryable: error.code !== grpc.status.INVALID_ARGUMENT }
          ))
          return
        }
        resolvePromise(response as Res)
      })
    })
  }

  health(): Promise<{ readonly status: string; readonly allowedParentDir: string }> {
    return this.#call('health', {})
  }

  readFile(workspacePaths: readonly string[], path: string, options: ExecutorCallOptions = {}, fullAccess = false): Promise<ExecutorReadFileResult> {
    return this.#call('readFile', { workspacePaths, path, fullAccess }, options)
  }

  writeFile(workspacePaths: readonly string[], path: string, content: string, options: ExecutorCallOptions = {}, fullAccess = false): Promise<ExecutorWriteFileResult> {
    return this.#call('writeFile', { workspacePaths, path, content, fullAccess }, options)
  }

  editFile(
    workspacePaths: readonly string[], path: string, oldString: string, newString: string, replaceAll: boolean,
    options: ExecutorCallOptions = {}, fullAccess = false
  ): Promise<ExecutorEditFileResult> {
    return this.#call('editFile', { workspacePaths, path, oldString, newString, replaceAll, fullAccess }, options)
  }

  glob(workspacePaths: readonly string[], pattern: string, path: string, includeHidden: boolean, maxResults: number, options: ExecutorCallOptions = {}, fullAccess = false): Promise<ExecutorGlobResult> {
    return this.#call('glob', { workspacePaths, pattern, path, includeHidden, maxResults, fullAccess }, options)
  }

  grep(input: {
    readonly workspacePaths: readonly string[]
    readonly pattern: string
    readonly path: string
    readonly glob: string
    readonly includeHidden: boolean
    readonly literal: boolean
    readonly caseInsensitive: boolean
    readonly maxResults: number
    readonly maxBytesPerFile: number
    readonly fullAccess?: boolean
    readonly signal?: AbortSignal
    readonly timeoutMs?: number
  }): Promise<ExecutorGrepResult> {
    const { signal, timeoutMs, ...request } = input
    return this.#call('grep', request, executorCallOptions(signal, timeoutMs))
  }

  browseProject(workspacePaths: readonly string[], path: string, options: ExecutorCallOptions = {}, fullAccess = false): Promise<ExecutorBrowseResult> {
    return this.#call('browseProject', { workspacePaths, path, fullAccess }, options)
  }

  runCommand(input: {
    readonly workspacePaths: readonly string[]
    readonly command: string
    readonly args: readonly string[]
    readonly cwd: string
    readonly env: Readonly<Record<string, string>>
    readonly timeoutMs: number
    readonly outputLimitBytes: number
    readonly fullAccess?: boolean
    readonly signal?: AbortSignal
  }): Promise<ExecutorCommandResult> {
    const { signal, ...request } = input
    return this.#call('runCommand', request, executorCallOptions(signal, input.timeoutMs))
  }

  gitRun(input: {
    readonly workspacePaths: readonly string[]; readonly args: readonly string[]; readonly cwd: string; readonly timeoutMs: number
    readonly outputLimitBytes?: number; readonly fullAccess?: boolean; readonly signal?: AbortSignal
  }): Promise<ExecutorGitResult> {
    const { signal, ...request } = input
    return this.#call('gitRun', request, executorCallOptions(signal, input.timeoutMs))
  }

  internetSearch(query: string, maxResults: number, options: ExecutorCallOptions = {}): Promise<ExecutorSearchResult> {
    return this.#call('internetSearch', { query, maxResults }, options)
  }

  // Not project-scoped — used by the project-creation flow before any
  // Project exists, to browse/validate paths under the Executor's
  // configured allowed parent directory.
  listAllowedParent(path: string): Promise<ExecutorListAllowedParentResult> {
    return this.#call('listAllowedParent', { path })
  }

  validateWorkspacePaths(paths: readonly string[], createIfMissing: boolean): Promise<ExecutorValidateWorkspacePathsResult> {
    return this.#call('validateWorkspacePaths', { workspacePaths: paths, createIfMissing })
  }

  // Empty `workspacePaths` resolves `path` under the Executor's allowed
  // parent directory (pre-Project browsing, same rule as listAllowedParent);
  // non-empty resolves it like browseProject.
  openInFileManager(
    workspacePaths: readonly string[], path: string, options: ExecutorCallOptions = {}, fullAccess = false
  ): Promise<ExecutorOpenInFileManagerResult> {
    return this.#call('openInFileManager', { workspacePaths, path, fullAccess }, options)
  }

  // Blocks until the user picks a folder or cancels/times out (~10 minutes,
  // enforced Executor-side) — no gRPC deadline is set here deliberately, so
  // this call can legitimately take that long without being aborted early.
  chooseWorkspaceFolder(): Promise<ExecutorChooseWorkspaceFolderResult> {
    return this.#call('chooseWorkspaceFolder', {})
  }

  close(): void {
    this.#client.close()
  }
}

function executorCallOptions(signal: AbortSignal | undefined, timeoutMs: number | undefined): ExecutorCallOptions {
  return {
    ...(signal === undefined ? {} : { signal }),
    ...(timeoutMs === undefined ? {} : { timeoutMs })
  }
}
