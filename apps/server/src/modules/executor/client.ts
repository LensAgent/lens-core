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

export interface ExecutorReadFileResult { readonly content: string }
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
  health(request: object, metadata: grpc.Metadata, callback: (error: grpc.ServiceError | null, response: unknown) => void): void
  readFile(request: object, metadata: grpc.Metadata, callback: (error: grpc.ServiceError | null, response: unknown) => void): void
  writeFile(request: object, metadata: grpc.Metadata, callback: (error: grpc.ServiceError | null, response: unknown) => void): void
  editFile(request: object, metadata: grpc.Metadata, callback: (error: grpc.ServiceError | null, response: unknown) => void): void
  glob(request: object, metadata: grpc.Metadata, callback: (error: grpc.ServiceError | null, response: unknown) => void): void
  grep(request: object, metadata: grpc.Metadata, callback: (error: grpc.ServiceError | null, response: unknown) => void): void
  browseProject(request: object, metadata: grpc.Metadata, callback: (error: grpc.ServiceError | null, response: unknown) => void): void
  runCommand(request: object, metadata: grpc.Metadata, callback: (error: grpc.ServiceError | null, response: unknown) => void): void
  gitRun(request: object, metadata: grpc.Metadata, callback: (error: grpc.ServiceError | null, response: unknown) => void): void
  internetSearch(request: object, metadata: grpc.Metadata, callback: (error: grpc.ServiceError | null, response: unknown) => void): void
  listAllowedParent(request: object, metadata: grpc.Metadata, callback: (error: grpc.ServiceError | null, response: unknown) => void): void
  validateWorkspacePaths(request: object, metadata: grpc.Metadata, callback: (error: grpc.ServiceError | null, response: unknown) => void): void
  openInFileManager(request: object, metadata: grpc.Metadata, callback: (error: grpc.ServiceError | null, response: unknown) => void): void
  chooseWorkspaceFolder(request: object, metadata: grpc.Metadata, callback: (error: grpc.ServiceError | null, response: unknown) => void): void
}

export class ExecutorClient {
  readonly #client: RawExecutorClient
  readonly #identity: ExecutorClientIdentity

  constructor(address: string, identity: ExecutorClientIdentity) {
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
    this.#client = new proto.lens.executor.v1.Executor(address, grpc.credentials.createInsecure())
  }

  #metadata(): grpc.Metadata {
    const metadata = new grpc.Metadata()
    metadata.set('x-lens-client-kind', 'native')
    metadata.set('x-lens-client-mac', this.#identity.mac)
    metadata.set('x-lens-hardware-id', this.#identity.hardwareId)
    return metadata
  }

  #call<Res>(method: keyof RawExecutorClient, request: object): Promise<Res> {
    return new Promise((resolvePromise, reject) => {
      const invoke = this.#client[method] as (
        request: object, metadata: grpc.Metadata, callback: (error: grpc.ServiceError | null, response: unknown) => void
      ) => void
      invoke.call(this.#client, request, this.#metadata(), (error, response) => {
        if (error) {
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

  readFile(workspacePaths: readonly string[], path: string): Promise<ExecutorReadFileResult> {
    return this.#call('readFile', { workspacePaths, path })
  }

  writeFile(workspacePaths: readonly string[], path: string, content: string): Promise<ExecutorWriteFileResult> {
    return this.#call('writeFile', { workspacePaths, path, content })
  }

  editFile(
    workspacePaths: readonly string[], path: string, oldString: string, newString: string, replaceAll: boolean
  ): Promise<ExecutorEditFileResult> {
    return this.#call('editFile', { workspacePaths, path, oldString, newString, replaceAll })
  }

  glob(workspacePaths: readonly string[], pattern: string, path: string, includeHidden: boolean, maxResults: number): Promise<ExecutorGlobResult> {
    return this.#call('glob', { workspacePaths, pattern, path, includeHidden, maxResults })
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
  }): Promise<ExecutorGrepResult> {
    return this.#call('grep', input)
  }

  browseProject(workspacePaths: readonly string[], path: string): Promise<ExecutorBrowseResult> {
    return this.#call('browseProject', { workspacePaths, path })
  }

  runCommand(input: {
    readonly workspacePaths: readonly string[]
    readonly command: string
    readonly args: readonly string[]
    readonly cwd: string
    readonly env: Readonly<Record<string, string>>
    readonly timeoutMs: number
    readonly outputLimitBytes: number
  }): Promise<ExecutorCommandResult> {
    return this.#call('runCommand', input)
  }

  gitRun(input: {
    readonly workspacePaths: readonly string[]; readonly args: readonly string[]; readonly cwd: string; readonly timeoutMs: number
  }): Promise<ExecutorGitResult> {
    return this.#call('gitRun', input)
  }

  internetSearch(query: string, maxResults: number): Promise<ExecutorSearchResult> {
    return this.#call('internetSearch', { query, maxResults })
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
  openInFileManager(workspacePaths: readonly string[], path: string): Promise<ExecutorOpenInFileManagerResult> {
    return this.#call('openInFileManager', { workspacePaths, path })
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
