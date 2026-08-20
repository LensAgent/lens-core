import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { isLensError, lensError } from '../../../../../packages/contracts/src/index.js'
import { tryWriteLog, type StructuredLogRecorder } from '../observability/structured-log.js'
import { restrictedProcessEnvironment } from './process-environment.js'
import {
  encodeWorkerFrame,
  parseWorkerResponse,
  WorkerFrameDecoder,
  WORKER_PROTOCOL_MAX_ARTIFACTS,
  WORKER_PROTOCOL_VERSION,
  type WorkerProtocolArtifact,
  type WorkerProtocolResponse
} from './worker-protocol.js'

export interface WorkerRequest {
  readonly callId: string
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly artifactPaths: readonly string[]
  readonly timeoutMs: number
  readonly stdoutLimitBytes?: number
  readonly stderrLimitBytes?: number
  readonly outputLimitBytes: number
}

export interface WorkerResponse {
  readonly exitCode: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: string
  readonly stderr: string
  readonly durationMs: number
  readonly artifacts: readonly WorkerProtocolArtifact[]
  readonly stdoutTruncated: boolean
  readonly stderrTruncated: boolean
  readonly truncated: boolean
}

export async function runWorker(
  request: WorkerRequest,
  signal: AbortSignal,
  logs?: StructuredLogRecorder
): Promise<WorkerResponse> {
  if (signal.aborted) {
    throw lensError('WORKER_CANCELLED', 'The Worker was cancelled before it started.', 409)
  }
  const stdoutLimitBytes = request.stdoutLimitBytes ?? request.outputLimitBytes
  const stderrLimitBytes = request.stderrLimitBytes ?? request.outputLimitBytes
  for (const [name, value] of Object.entries({
    timeoutMs: request.timeoutMs,
    stdoutLimitBytes,
    stderrLimitBytes,
    outputLimitBytes: request.outputLimitBytes
  })) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw lensError('WORKER_START_FAILED', `The Worker ${name} value is invalid.`, 503)
    }
  }
  if (request.artifactPaths.length > WORKER_PROTOCOL_MAX_ARTIFACTS
    || request.artifactPaths.some((path) => path.length === 0)) {
    throw lensError('WORKER_START_FAILED', 'The Worker artifact request is invalid.', 503)
  }
  const startedAt = Date.now()
  tryWriteLog(logs, {
    level: 'info',
    class: 'operation',
    event: 'worker.execution.started',
    component: 'worker',
    callId: request.callId
  })
  try {
    const result = await new Promise<WorkerResponse>((resolve, reject) => {
    let settled = false
    let timedOut = false
    let termination: Promise<void> | null = null
    let protocolError: unknown
    let response: WorkerProtocolResponse | null = null
    const decoder = new WorkerFrameDecoder()
    const child = spawn(process.execPath, [workerRunnerPath()], {
      cwd: request.cwd,
      env: restrictedProcessEnvironment(),
      windowsHide: true,
      shell: false,
      detached: process.platform !== 'win32'
    })
    const processClosed = new Promise<void>((resolveClosed) => {
      child.once('close', () => resolveClosed())
      child.once('error', () => {
        if (child.pid === undefined) resolveClosed()
      })
    })
    const finishTermination = (): void => {
      termination ??= terminateProcessTree(child, processClosed)
      void termination.then(() => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        signal.removeEventListener('abort', abort)
        if (protocolError !== undefined && !timedOut && !signal.aborted) {
          reject(lensError('WORKER_START_FAILED', 'The Worker protocol failed.', 503, {
            cause: protocolError,
            details: { runner_stderr: runnerStderr.toString('utf8').slice(0, 1024) }
          }))
          return
        }
        reject(lensError(
          timedOut ? 'WORKER_TIMEOUT' : 'WORKER_CANCELLED',
          timedOut ? 'The Worker timed out.' : 'The Worker was cancelled.',
          timedOut ? 504 : 409
        ))
      }).catch(reject)
    }
    const timeout = setTimeout(() => {
      timedOut = true
      finishTermination()
    }, request.timeoutMs)
    const abort = (): void => {
      finishTermination()
    }
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    child.stdout.on('data', (chunk: Buffer) => {
      if (protocolError !== undefined) return
      try {
        for (const value of decoder.push(chunk)) {
          if (response !== null) throw new TypeError('The Worker returned more than one response.')
          response = parseWorkerResponse(value, request.callId)
        }
      } catch (error) {
        protocolError = error
        finishTermination()
      }
    })
    let runnerStderr = Buffer.alloc(0)
    child.stderr.on('data', (chunk: Buffer) => {
      const remaining = Math.max(0, 65536 - runnerStderr.byteLength)
      runnerStderr = Buffer.concat([runnerStderr, chunk.subarray(0, remaining)])
    })
    child.once('error', (cause) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      signal.removeEventListener('abort', abort)
      reject(lensError('WORKER_START_FAILED', 'The Worker could not start.', 503, { cause }))
    })
    child.once('close', (exitCode, closeSignal) => {
      void (async () => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      signal.removeEventListener('abort', abort)
      if (termination !== null) await termination
      if (signal.aborted) {
        reject(lensError('WORKER_CANCELLED', 'The Worker was cancelled.', 409))
        return
      }
      if (timedOut) {
        reject(lensError('WORKER_TIMEOUT', 'The Worker timed out.', 504))
        return
      }
      try {
        decoder.finish()
      } catch (error) {
        protocolError = error
      }
      if (protocolError !== undefined || response === null) {
        reject(lensError('WORKER_START_FAILED', 'The Worker protocol failed.', 503, {
          cause: protocolError,
          details: { runner_stderr: runnerStderr.toString('utf8').slice(0, 1024) }
        }))
        return
      }
      if (!response.ok) {
        reject(lensError('WORKER_START_FAILED', response.error?.message ?? 'The Worker could not start.', 503))
        return
      }
      resolve({
        exitCode: response.exitCode ?? exitCode,
        signal: response.signal ?? closeSignal,
        stdout: response.stdout,
        stderr: response.stderr,
        durationMs: response.durationMs,
        artifacts: response.artifacts,
        stdoutTruncated: response.stdoutTruncated,
        stderrTruncated: response.stderrTruncated,
        truncated: response.stdoutTruncated || response.stderrTruncated || response.totalTruncated
      })
      })().catch(reject)
    })
    child.stdin.on('error', () => undefined)
    child.stdin.end(encodeWorkerFrame({
      protocolVersion: WORKER_PROTOCOL_VERSION,
      callId: request.callId,
      command: request.command,
      args: request.args,
      cwd: request.cwd,
      env: request.env,
      artifactPaths: request.artifactPaths,
      stdoutLimitBytes,
      stderrLimitBytes,
      outputLimitBytes: request.outputLimitBytes
    }))
    })
    tryWriteLog(logs, {
      level: 'info',
      class: 'operation',
      event: 'worker.execution.completed',
      component: 'worker',
      callId: request.callId,
      outcome: result.exitCode === 0 && result.signal === null ? 'success' : 'failed',
      durationMs: Date.now() - startedAt,
      outputBytes: Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr)
    })
    return result
  } catch (error) {
    tryWriteLog(logs, {
      level: 'error',
      class: 'operation',
      event: 'worker.execution.failed',
      component: 'worker',
      callId: request.callId,
      durationMs: Date.now() - startedAt,
      ...(isLensError(error) ? { errorCode: error.code } : {})
    })
    throw error
  }
}

function workerRunnerPath(): string {
  const source = fileURLToPath(new URL('../../../../worker-runner/src/main.ts', import.meta.url))
  if (existsSync(source)) return source
  return fileURLToPath(new URL('../../../../worker-runner/src/main.js', import.meta.url))
}

async function terminateProcessTree(child: ChildProcess, processClosed: Promise<void>): Promise<void> {
  if (child.pid === undefined) {
    await processClosed
    return
  }
  if (process.platform === 'win32') {
    // `taskkill /T` snapshots the tree, so a descendant spawned in the same
    // instant can escape. Retry while the direct child is still alive, then
    // fall back to a direct kill so the call is best-effort bounded.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await killWindowsTree(child)
      if (await waitForProcessClose(processClosed, 75)) return
    }
    child.kill()
    await processClosed
    return
  }
  try {
    process.kill(-child.pid, 'SIGTERM')
  } catch {
    child.kill('SIGTERM')
  }
  await new Promise((resolveWait) => setTimeout(resolveWait, 250))
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    // The process group already exited.
  }
  await processClosed
}

async function waitForProcessClose(processClosed: Promise<void>, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      processClosed.then(() => true),
      new Promise<false>((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout(false), timeoutMs)
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function killWindowsTree(child: ChildProcess): Promise<void> {
  return new Promise<void>((resolveTermination) => {
    if (child.pid === undefined) {
      resolveTermination()
      return
    }
    const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], {
      env: restrictedProcessEnvironment(),
      windowsHide: true,
      shell: false,
      stdio: 'ignore'
    })
    killer.once('error', () => {
      child.kill()
      resolveTermination()
    })
    killer.once('close', () => resolveTermination())
  })
}
