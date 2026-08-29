// gRPC server for the Executor service. Implements every RPC declared in
// proto/executor.proto by delegating to project-fs.ts / commands.ts /
// search.ts, and authenticates every call using lens-core's existing
// pairing/device-allowlist model (PairStore + identifyClient), reused
// as-is (imported directly, no modification) from apps/server.
//
// This keeps the Executor's auth story identical to the HTTP API's: a
// caller (a lens-core instance, or in the future another machine) presents
// identity via the same x-lens-client-* header names (here, as gRPC
// metadata instead of HTTP headers), and must already be a verified entry
// in the Executor's own config/pair.json before any RPC will run.
//
// Multi-project: every filesystem/terminal/git RPC now carries explicit
// Workspace paths instead of relying on one process-wide constant. Every
// requested path is validated (via resolveWorkspacePaths()) to resolve under
// EXECUTOR_ALLOWED_PARENT_DIR before use — this is the actual security
// boundary; without it, "multiple projects" would mean "arbitrary
// filesystem access to this machine" from any lens-core instance that can
// reach this Executor.

import { existsSync } from 'node:fs'
import { mkdir, readdir, realpath, rm, stat, lstat, readFile } from 'node:fs/promises'
import * as grpc from '@grpc/grpc-js'
import * as protoLoader from '@grpc/proto-loader'
import { fileURLToPath } from 'node:url'
import { dirname, relative, resolve, sep } from 'node:path'
import { PairStore } from '../../server/src/modules/access/pair-store.js'
import { identifyClient, type ClientIdentity } from '../../server/src/modules/access/client-identity.js'
import {
  browseWorkspace,
  createSearchRegExp,
  editProjectFile,
  globMatcher,
  positiveLimit,
  readWorkspaceFile,
  testSearchRegExp,
  workspaceFiles,
  writeProjectFile,
  ExecutorError
} from './project-fs.js'
import { chooseWorkspaceFolder, openInFileManager, runCommand, runGit } from './commands.js'
import { search, SearchNotConfiguredError } from './search.js'

// Works whether running compiled (dist/apps/executor/src/server.js, 4 levels
// under the project root) or via `tsx` directly against the .ts source (3
// levels under the root) — searches upward instead of hardcoding a depth.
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

// Every Workspace path a caller sends must resolve under this directory,
// with one exception: EMBEDDED_DEFAULT_ROOT (see below) is always trusted
// regardless of this setting. Falls back to the Executor's own cwd if unset,
// so existing single-project deployments keep working with zero config.
const ALLOWED_PARENT_DIR = resolve(process.env.EXECUTOR_ALLOWED_PARENT_DIR ?? process.cwd())
// `project:default` (see ProjectRegistry.seedDefaultIfEmpty) points at
// lens-core's own install directory — which, in this image, IS the
// Executor's own /project (both containers are built from the same
// Dockerfile/COPY layer). That's a different directory than wherever a
// broader host folder gets bind-mounted for *new* projects
// (EXECUTOR_ALLOWED_PARENT_DIR), so it needs its own always-trusted
// allowance rather than being folded into that single parent-dir check.
const EMBEDDED_DEFAULT_ROOT = resolve(process.env.EXECUTOR_EMBEDDED_DEFAULT_ROOT ?? process.cwd())
const LISTEN_HOST = process.env.EXECUTOR_HOST ?? '127.0.0.1'
const LISTEN_PORT = Number(process.env.EXECUTOR_PORT ?? '50051')
const PAIR_PATH = resolve(process.env.EXECUTOR_PAIR_PATH ?? 'config/pair.json')
const TLS_ENABLED = process.env.EXECUTOR_TLS_ENABLED === 'true'
const TLS_CERT_PATH = process.env.EXECUTOR_TLS_CERT_FILE
const TLS_KEY_PATH = process.env.EXECUTOR_TLS_KEY_FILE
const TLS_CA_PATH = process.env.EXECUTOR_TLS_CA_FILE
// Opt-in only: intended for controlled deployments (e.g. this docker-compose
// stack) where the only expected caller is this project's own lens-core
// instance. Leave unset (or 'false') to require manual approval of new
// callers in the Executor's config/pair.json, same as native/browser clients
// on the HTTP API.
const AUTO_VERIFY = process.env.EXECUTOR_AUTO_VERIFY === 'true'

function isWithin(root: string, target: string): boolean {
  const relation = relative(root, target)
  return relation === '' || (relation !== '..' && !relation.startsWith(`..${sep}`))
}

function comparePath(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

// Validates that caller-supplied Workspace paths resolve under
// ALLOWED_PARENT_DIR. Does NOT require the path to already exist (project
// creation calls ValidateRoot separately, with create_if_missing) — but every
// other RPC's target root must already exist since it operates on it.
async function resolveWorkspacePaths(requestedPaths: readonly string[]): Promise<readonly string[]> {
  if (requestedPaths.length === 0) {
    throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'The Workspace has no paths.')
  }
  const allowedParent = await realpath(ALLOWED_PARENT_DIR)
  const embeddedDefault = await realpath(EMBEDDED_DEFAULT_ROOT)
  return Promise.all(requestedPaths.map(async (requestedPath) => {
    const candidate = resolve(ALLOWED_PARENT_DIR, requestedPath)
    if (!isWithin(EMBEDDED_DEFAULT_ROOT, candidate) && !isWithin(ALLOWED_PARENT_DIR, candidate)) {
      throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'A Workspace path is outside the allowed parent directory.')
    }
    let resolved: string
    try {
      resolved = await realpath(candidate)
    } catch {
      throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'A Workspace path does not exist.')
    }
    if (!isWithin(embeddedDefault, resolved) && !isWithin(allowedParent, resolved)) {
      throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'A Workspace path resolves outside the allowed parent directory.')
    }
    if (!(await stat(resolved)).isDirectory()) {
      throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'A Workspace path must be a directory.')
    }
    return resolved
  }))
}

// Shared by ListAllowedParent and OpenInFileManager's no-Workspace-yet mode
// (empty `workspace_paths`, e.g. the "Create Project" folder browser).
async function resolveAgainstAllowedParent(path: string): Promise<string> {
  const target = resolve(ALLOWED_PARENT_DIR, path === '' ? '.' : path)
  const allowedParent = await realpath(ALLOWED_PARENT_DIR)
  const existing = await existingAncestor(target)
  const resolvedExisting = await realpath(existing)
  if (!isWithin(allowedParent, resolvedExisting)) {
    throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'The path is outside the allowed parent directory.')
  }
  const resolved = await realpath(target).catch(() => {
    throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'The path does not exist under the allowed parent directory.')
  })
  if (!isWithin(allowedParent, resolved)) {
    throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'The path is outside the allowed parent directory.')
  }
  return resolved
}

async function existingAncestor(path: string): Promise<string> {
  let current = resolve(path)
  for (;;) {
    try {
      await lstat(current)
      return current
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const parent = resolve(current, '..')
      if (parent === current) throw error
      current = parent
    }
  }
}

async function validateWorkspaceTarget(
  target: string,
  allowedParent: string,
  embeddedDefault: string,
  createIfMissing: boolean
): Promise<{ readonly target: string; readonly missing: boolean }> {
  if (!isWithin(ALLOWED_PARENT_DIR, target) && !isWithin(EMBEDDED_DEFAULT_ROOT, target)) {
    throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'A Workspace path is outside the allowed parent directory.')
  }
  let targetInfo: Awaited<ReturnType<typeof lstat>> | undefined
  try {
    targetInfo = await lstat(target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (targetInfo !== undefined) {
    if (!targetInfo.isDirectory()) {
      throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'A Workspace path must be a directory.')
    }
    const resolved = await realpath(target)
    if (!isWithin(allowedParent, resolved) && !isWithin(embeddedDefault, resolved)) {
      throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'A Workspace path resolves outside the allowed parent directory.')
    }
    return { target: resolved, missing: false }
  }
  const ancestor = await existingAncestor(target)
  const resolvedAncestor = await realpath(ancestor)
  if (!isWithin(allowedParent, resolvedAncestor) && !isWithin(embeddedDefault, resolvedAncestor)) {
    throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'A Workspace path resolves outside the allowed parent directory.')
  }
  if (!createIfMissing) {
    throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'A Workspace path does not exist.')
  }
  return { target, missing: true }
}

function headersFromMetadata(metadata: grpc.Metadata): Record<string, string | string[] | undefined> {
  const result: Record<string, string | string[] | undefined> = {}
  for (const key of ['x-lens-client-kind', 'x-lens-client-mac', 'x-lens-hardware-id', 'x-lens-browser-fingerprint']) {
    const values = metadata.get(key).map((value) => typeof value === 'string' ? value : value.toString('utf8'))
    if (values.length === 0) continue
    result[key] = values.length === 1 ? values[0] : values
  }
  return result
}

function grpcErrorFromUnknown(error: unknown): grpc.ServiceError {
  if (error instanceof ExecutorError) {
    return Object.assign(new Error(error.message), { code: grpc.status.INVALID_ARGUMENT, details: error.message }) as grpc.ServiceError
  }
  if (error instanceof SearchNotConfiguredError) {
    return Object.assign(new Error(error.message), { code: grpc.status.FAILED_PRECONDITION, details: error.message }) as grpc.ServiceError
  }
  if (typeof error === 'object' && error !== null && 'code' in error && typeof (error as { code: unknown }).code === 'string') {
    const lensError = error as { readonly code: string; readonly message?: string; readonly statusCode?: number }
    const grpcStatus = lensError.code === 'CLIENT_UNVERIFIED' || lensError.code === 'CLIENT_ID_REQUIRED'
      ? grpc.status.UNAUTHENTICATED
      : grpc.status.INTERNAL
    return Object.assign(new Error(lensError.message ?? lensError.code), { code: grpcStatus, details: lensError.message ?? lensError.code }) as grpc.ServiceError
  }
  const message = error instanceof Error ? error.message : String(error)
  return Object.assign(new Error(message), { code: grpc.status.INTERNAL, details: message }) as grpc.ServiceError
}

type UnaryHandler<Req, Res> = (call: grpc.ServerUnaryCall<Req, Res>) => Promise<Res>

function authenticated<Req, Res>(
  pairStore: PairStore,
  handler: UnaryHandler<Req, Res>
): (call: grpc.ServerUnaryCall<Req, Res>, callback: grpc.sendUnaryData<Res>) => void {
  return (call, callback) => {
    void (async () => {
      let identity: ClientIdentity
      try {
        identity = identifyClient(headersFromMetadata(call.metadata))
        try {
          await pairStore.authorize(identity)
        } catch (error) {
          if (AUTO_VERIFY && typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'CLIENT_UNVERIFIED') {
            await pairStore.approve(identity.clientId)
            await pairStore.authorize(identity)
          } else {
            throw error
          }
        }
      } catch (error) {
        callback(grpcErrorFromUnknown(error), null)
        return
      }
      try {
        const response = await handler(call)
        callback(null, response)
      } catch (error) {
        callback(grpcErrorFromUnknown(error), null)
      }
    })()
  }
}

async function main(): Promise<void> {
  if (!isLoopbackHost(LISTEN_HOST) && !TLS_ENABLED) {
    throw new Error('EXECUTOR_TLS_ENABLED=true is required when the Executor listens on a non-loopback host.')
  }
  const credentials = await loadServerCredentials()
  await mkdir(ALLOWED_PARENT_DIR, { recursive: true })
  const pairStore = new PairStore(PAIR_PATH)
  await pairStore.loadInitial()
  pairStore.startWatching((error) => {
    console.error('[executor] pair file reload failed:', error)
  })

  const packageDefinition = protoLoader.loadSync(PROTO_PATH, {
    keepCase: false,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true
  })
  const proto = grpc.loadPackageDefinition(packageDefinition) as unknown as {
    readonly lens: { readonly executor: { readonly v1: { readonly Executor: { readonly service: grpc.ServiceDefinition } } } }
  }
  const serviceDefinition = proto.lens.executor.v1.Executor.service

  const server = new grpc.Server()
  server.addService(serviceDefinition, {
    health: authenticated(pairStore, () => Promise.resolve({
      status: 'ok',
      allowedParentDir: ALLOWED_PARENT_DIR
    })),

    readFile: authenticated(pairStore, async (call: grpc.ServerUnaryCall<{
      workspacePaths: readonly string[]; path: string; fullAccess: boolean
    }, unknown>) => {
      const controller = new AbortController()
      call.on('cancelled', () => controller.abort())
      const result = await readWorkspaceFile(
        await resolveWorkspacePaths(call.request.workspacePaths),
        call.request.path,
        1048576,
        controller.signal,
        call.request.fullAccess
      )
      return { content: result.content, truncated: result.truncated }
    }),

    writeFile: authenticated(pairStore, async (
      call: grpc.ServerUnaryCall<{
        workspacePaths: readonly string[]; path: string; content: string; fullAccess: boolean
      }, unknown>
    ) => {
      const controller = new AbortController()
      call.on('cancelled', () => controller.abort())
      const result = await writeProjectFile(
        await resolveWorkspacePaths(call.request.workspacePaths),
        call.request.path,
        call.request.content,
        controller.signal,
        call.request.fullAccess
      )
      return { relativePath: result.relativePath, bytes: result.bytes }
    }),

    editFile: authenticated(pairStore, async (
      call: grpc.ServerUnaryCall<{
        workspacePaths: readonly string[]; path: string; oldString: string; newString: string
        replaceAll: boolean; fullAccess: boolean
      }, unknown>
    ) => {
      const controller = new AbortController()
      call.on('cancelled', () => controller.abort())
      const result = await editProjectFile(
        await resolveWorkspacePaths(call.request.workspacePaths),
        call.request.path,
        call.request.oldString,
        call.request.newString,
        call.request.replaceAll,
        controller.signal,
        call.request.fullAccess
      )
      return { relativePath: result.relativePath, replacements: result.replacements, bytes: result.bytes }
    }),

    glob: authenticated(pairStore, async (
      call: grpc.ServerUnaryCall<{
        workspacePaths: readonly string[]; pattern: string; path: string; includeHidden: boolean
        maxResults: number; fullAccess: boolean
      }, unknown>
    ) => {
      const controller = new AbortController()
      call.on('cancelled', () => controller.abort())
      const matcher = globMatcher(call.request.pattern)
      const files = workspaceFiles(
        await resolveWorkspacePaths(call.request.workspacePaths),
        call.request.path === '' ? '.' : call.request.path,
        call.request.includeHidden,
        controller.signal,
        call.request.fullAccess
      )
      const maximum = positiveLimit(call.request.maxResults, 1000)
      const matches: Array<{ readonly absolutePath: string; readonly searchPath: string }> = []
      let truncated = false
      for await (const file of files) {
        if (!matcher.test(file.searchPath)) continue
        if (matches.length >= maximum) {
          truncated = true
          break
        }
        matches.push({ absolutePath: file.absolutePath, searchPath: file.searchPath })
      }
      matches.sort((left, right) => comparePath(left.absolutePath, right.absolutePath))
      return { matches: matches.map((file) => file.absolutePath), count: matches.length, truncated }
    }),

    grep: authenticated(pairStore, async (
      call: grpc.ServerUnaryCall<{
        workspacePaths: readonly string[]; pattern: string; path: string; glob: string; includeHidden: boolean
        literal: boolean; caseInsensitive: boolean; maxResults: number; maxBytesPerFile: number; fullAccess: boolean
      }, unknown>
    ) => {
      const controller = new AbortController()
      call.on('cancelled', () => controller.abort())
      const paths = await resolveWorkspacePaths(call.request.workspacePaths)
      const pattern = createSearchRegExp(call.request.pattern, call.request.literal, call.request.caseInsensitive)
      const fileMatcher = call.request.glob !== '' ? globMatcher(call.request.glob) : null
      const files = workspaceFiles(
        paths,
        call.request.path === '' ? '.' : call.request.path,
        call.request.includeHidden,
        controller.signal,
        call.request.fullAccess
      )
      const maximum = positiveLimit(call.request.maxResults, 1000)
      const maxBytes = positiveLimit(call.request.maxBytesPerFile, 1048576)
      const matches: Array<{ readonly path: string; readonly line: number; readonly text: string }> = []
      let truncated = false
      for await (const file of files) {
        if (fileMatcher !== null && !fileMatcher.test(file.searchPath)) continue
        const fileResult = await readWorkspaceFile(
          paths,
          file.absolutePath,
          maxBytes,
          controller.signal,
          call.request.fullAccess
        )
        if (fileResult.truncated) truncated = true
        if (fileResult.content.includes('\0')) continue
        const lines = fileResult.content.split(/\r?\n/u)
        for (let index = 0; index < lines.length; index += 1) {
          const line = lines[index] ?? ''
          if (!testSearchRegExp(pattern, line, controller.signal, call.request.literal)) continue
          if (matches.length >= maximum) {
            truncated = true
            break
          }
          matches.push({ path: file.absolutePath, line: index + 1, text: line })
        }
        if (truncated) break
      }
      return { matches, count: matches.length, truncated }
    }),

    browseProject: authenticated(pairStore, async (
      call: grpc.ServerUnaryCall<{
        workspacePaths: readonly string[]; path: string; fullAccess: boolean
      }, unknown>
    ) => {
      const result = await browseWorkspace(
        await resolveWorkspacePaths(call.request.workspacePaths), call.request.path, call.request.fullAccess
      )
      return {
        relativePath: result.relativePath,
        entries: result.entries.map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory }))
      }
    }),

    runCommand: authenticated(pairStore, async (
      call: grpc.ServerUnaryCall<{
        workspacePaths: readonly string[]; command: string; args: readonly string[]; cwd: string
        env: Readonly<Record<string, string>>; timeoutMs: number; outputLimitBytes: number; fullAccess: boolean
      }, unknown>
    ) => {
      const controller = new AbortController()
      call.on('cancelled', () => controller.abort())
      const result = await runCommand({
        workspacePaths: await resolveWorkspacePaths(call.request.workspacePaths),
        command: call.request.command,
        args: call.request.args,
        cwd: call.request.cwd,
        env: call.request.env,
        timeoutMs: positiveLimit(call.request.timeoutMs, 120000),
        outputLimitBytes: positiveLimit(call.request.outputLimitBytes, 1048576),
        signal: controller.signal,
        fullAccess: call.request.fullAccess
      })
      return {
        exitCode: result.exitCode,
        signal: result.signal ?? '',
        stdout: result.stdout,
        stderr: result.stderr,
        durationMs: result.durationMs,
        stdoutTruncated: result.stdoutTruncated,
        stderrTruncated: result.stderrTruncated
      }
    }),

    gitRun: authenticated(pairStore, async (
      call: grpc.ServerUnaryCall<{
        workspacePaths: readonly string[]; args: readonly string[]; cwd: string; timeoutMs: number
        outputLimitBytes: number; fullAccess: boolean
      }, unknown>
    ) => {
      const controller = new AbortController()
      call.on('cancelled', () => controller.abort())
      const result = await runGit({
        workspacePaths: await resolveWorkspacePaths(call.request.workspacePaths),
        args: call.request.args,
        cwd: call.request.cwd,
        timeoutMs: positiveLimit(call.request.timeoutMs, 120000),
        signal: controller.signal,
        outputLimitBytes: positiveLimit(call.request.outputLimitBytes, 1048576),
        fullAccess: call.request.fullAccess
      })
      return {
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        durationMs: result.durationMs,
        stdoutTruncated: result.stdoutTruncated,
        stderrTruncated: result.stderrTruncated
      }
    }),

    internetSearch: authenticated(pairStore, async (call: grpc.ServerUnaryCall<{ query: string; maxResults: number }, unknown>) => {
      const result = await search(call.request.query, positiveLimit(call.request.maxResults, 5))
      return { results: result.results, provider: result.provider }
    }),

    listAllowedParent: authenticated(pairStore, async (call: grpc.ServerUnaryCall<{ path: string }, unknown>) => {
      const target = await resolveAgainstAllowedParent(call.request.path)
      const entries = await readdir(target, { withFileTypes: true })
      const listed = entries
        .filter((entry) => !entry.name.startsWith('.') && entry.isDirectory())
        .map((entry) => ({ name: entry.name, isDirectory: true }))
        .sort((left, right) => left.name < right.name ? -1 : 1)
      return {
        allowedParentDir: ALLOWED_PARENT_DIR,
        relativePath: relative(ALLOWED_PARENT_DIR, target).replaceAll(sep, '/'),
        entries: listed
      }
    }),

    validateWorkspacePaths: authenticated(pairStore, async (
      call: grpc.ServerUnaryCall<{ workspacePaths: readonly string[]; createIfMissing: boolean }, unknown>
    ) => {
      if (call.request.workspacePaths.length === 0) {
        throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'The Workspace has no paths.')
      }
      const paths = call.request.workspacePaths.map((path) => resolve(ALLOWED_PARENT_DIR, path))
      paths.forEach((target) => {
        if (!isWithin(ALLOWED_PARENT_DIR, target) && !isWithin(EMBEDDED_DEFAULT_ROOT, target)) {
          throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'A Workspace path is outside the allowed parent directory.')
        }
      })
      const allowedParent = await realpath(ALLOWED_PARENT_DIR)
      const embeddedDefault = await realpath(EMBEDDED_DEFAULT_ROOT)
      const preflight = await Promise.all(paths.map((target) => validateWorkspaceTarget(
        target, allowedParent, embeddedDefault, call.request.createIfMissing
      )))
      let created = false
      for (const item of preflight) {
        if (!item.missing) continue
        await mkdir(item.target, { recursive: true })
        created = true
      }
      const resolvedPaths: string[] = []
      for (const item of preflight) {
        const resolved = await realpath(item.target)
        if (!isWithin(allowedParent, resolved) && !isWithin(embeddedDefault, resolved)) {
          if (item.missing && isWithin(allowedParent, resolve(item.target))) {
            await rm(item.target, { recursive: true, force: true }).catch(() => undefined)
          }
          throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'A Workspace path resolves outside the allowed parent directory.')
        }
        if (!(await stat(resolved)).isDirectory()) {
          throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'A Workspace path must be a directory.')
        }
        resolvedPaths.push(resolved)
      }
      const normalized = new Set(resolvedPaths.map((path) => process.platform === 'win32' ? path.toLowerCase() : path))
      if (normalized.size !== resolvedPaths.length) {
        throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'Workspace paths must resolve to unique directories.')
      }
      return { resolvedPaths, created }
    }),

    openInFileManager: authenticated(pairStore, async (
      call: grpc.ServerUnaryCall<{
        workspacePaths: readonly string[]; path: string; fullAccess: boolean
      }, unknown>
    ) => {
      const controller = new AbortController()
      call.on('cancelled', () => controller.abort())
      let target: string
      if (call.request.workspacePaths.length === 0) {
        target = await resolveAgainstAllowedParent(call.request.path)
        if (!(await stat(target)).isDirectory()) {
          throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'The path is not a directory.')
        }
      } else {
        // browseWorkspace already validates existence and that it is a directory.
        target = (await browseWorkspace(
          await resolveWorkspacePaths(call.request.workspacePaths), call.request.path, call.request.fullAccess
        )).relativePath
      }
       const result = await openInFileManager(target, controller.signal)
      return { openedPath: target, platform: result.platform }
    }),

    chooseWorkspaceFolder: authenticated(pairStore, async () => {
      const picked = await chooseWorkspaceFolder(ALLOWED_PARENT_DIR)
      if (picked.cancelled || picked.path === null) {
        return { cancelled: true, chosenPath: '', platform: process.platform }
      }
      const resolved = resolve(picked.path)
      if (!isWithin(ALLOWED_PARENT_DIR, resolved)) {
        throw new ExecutorError('CALL_ARGUMENTS_INVALID', `The chosen folder must be under ${ALLOWED_PARENT_DIR}.`)
      }
      if (!existsSync(resolved) || !(await stat(resolved)).isDirectory()) {
        throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'The chosen path is not a directory.')
      }
      return { cancelled: false, chosenPath: resolved, platform: process.platform }
    })
  })

  await new Promise<void>((resolvePromise, reject) => {
    server.bindAsync(`${LISTEN_HOST}:${LISTEN_PORT}`, credentials, (error, port) => {
      if (error) {
        reject(error)
        return
      }
      console.log(`executor listening at ${LISTEN_HOST}:${port}, tls=${TLS_ENABLED}, allowedParentDir=${ALLOWED_PARENT_DIR}`)
      resolvePromise()
    })
  })
}

async function loadServerCredentials(): Promise<grpc.ServerCredentials> {
  if (!TLS_ENABLED) return grpc.ServerCredentials.createInsecure()
  if (TLS_CERT_PATH === undefined || TLS_KEY_PATH === undefined) {
    throw new Error('EXECUTOR_TLS_CERT_FILE and EXECUTOR_TLS_KEY_FILE are required when TLS is enabled.')
  }
  const [certificate, privateKey, ca] = await Promise.all([
    readFile(resolve(process.cwd(), TLS_CERT_PATH)),
    readFile(resolve(process.cwd(), TLS_KEY_PATH)),
    TLS_CA_PATH === undefined ? Promise.resolve(null) : readFile(resolve(process.cwd(), TLS_CA_PATH))
  ])
  return grpc.ServerCredentials.createSsl(
    ca,
    [{ private_key: privateKey, cert_chain: certificate }],
    ca !== null
  )
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/gu, '')
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1'
}

main().catch((error: unknown) => {
  console.error('[executor] fatal startup error:', error)
  process.exitCode = 1
})
