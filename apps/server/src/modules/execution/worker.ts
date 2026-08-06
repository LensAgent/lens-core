import { spawn, type ChildProcess } from 'node:child_process'
import { lensError } from '../../../../../packages/contracts/src/index.js'

export interface WorkerRequest {
  readonly callId: string
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly timeoutMs: number
  readonly outputLimitBytes: number
}

export interface WorkerResponse {
  readonly exitCode: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: string
  readonly stderr: string
  readonly durationMs: number
  readonly truncated: boolean
}

export async function runWorker(request: WorkerRequest, signal: AbortSignal): Promise<WorkerResponse> {
  if (signal.aborted) {
    throw lensError('WORKER_CANCELLED', 'The Worker was cancelled before it started.', 409)
  }
  return new Promise<WorkerResponse>((resolve, reject) => {
    const started = performance.now()
    let stdout: Buffer = Buffer.alloc(0)
    let stderr: Buffer = Buffer.alloc(0)
    let truncated = false
    let settled = false
    let timedOut = false
    let termination: Promise<void> | null = null
    const child = spawn(request.command, [...request.args], {
      cwd: request.cwd,
      env: request.env,
      windowsHide: true,
      shell: false,
      detached: process.platform !== 'win32'
    })
    const finishTermination = (): void => {
      termination ??= terminateProcessTree(child)
      void termination.then(() => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        signal.removeEventListener('abort', abort)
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
    const collect = (current: Buffer, chunk: Buffer): Buffer => {
      const remaining = request.outputLimitBytes - stdout.byteLength - stderr.byteLength
      if (remaining <= 0) { truncated = true; return current }
      if (chunk.byteLength > remaining) truncated = true
      return Buffer.concat([current, chunk.subarray(0, Math.max(0, remaining))])
    }
    child.stdout.on('data', (chunk: Buffer) => { stdout = collect(stdout, chunk) })
    child.stderr.on('data', (chunk: Buffer) => { stderr = collect(stderr, chunk) })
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
      const durationMs = performance.now() - started
      if (timedOut) {
        reject(lensError('WORKER_TIMEOUT', 'The Worker timed out.', 504))
        return
      }
      resolve({
        exitCode,
        signal: closeSignal,
        stdout: stdout.toString('utf8'),
        stderr: stderr.toString('utf8'),
        durationMs,
        truncated
      })
      })().catch(reject)
    })
  })
}

async function terminateProcessTree(child: ChildProcess): Promise<void> {
  if (child.pid === undefined) return
  if (process.platform === 'win32') {
    // `taskkill /T` snapshots the tree, so a descendant spawned in the same
    // instant can escape. Retry while the direct child is still alive, then
    // fall back to a direct kill so the call is best-effort bounded.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await killWindowsTree(child)
      if (child.exitCode !== null) return
      await new Promise((resolveWait) => setTimeout(resolveWait, 75))
    }
    child.kill()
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
}

async function killWindowsTree(child: ChildProcess): Promise<void> {
  return new Promise<void>((resolveTermination) => {
    if (child.pid === undefined) {
      resolveTermination()
      return
    }
    const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], {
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
