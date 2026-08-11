import { spawn } from 'node:child_process'

const PROTOCOL_VERSION = '1.0.0'
const MAX_FRAME_BYTES = 64 * 1024 * 1024

let input = Buffer.alloc(0)
process.stdin.on('data', (chunk: Buffer) => {
  input = Buffer.concat([input, chunk])
  if (input.byteLength > MAX_FRAME_BYTES + 4) process.exitCode = 2
})
process.stdin.on('end', () => {
  void handleFrame(input).then(writeFrame, (error: unknown) => {
    writeFrame({
      protocolVersion: PROTOCOL_VERSION,
      callId: 'unknown',
      ok: false,
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: '',
      durationMs: 0,
      artifacts: [],
      stdoutTruncated: false,
      stderrTruncated: false,
      totalTruncated: false,
      error: { code: 'WORKER_PROTOCOL_INVALID', message: safeMessage(error) }
    })
  })
})

async function handleFrame(frame: Buffer): Promise<Record<string, unknown>> {
  if (frame.byteLength < 4) throw new TypeError('The request frame is incomplete.')
  const length = frame.readUInt32BE(0)
  if (length > MAX_FRAME_BYTES || frame.byteLength !== length + 4) throw new TypeError('The request frame length is invalid.')
  const request = JSON.parse(frame.subarray(4).toString('utf8')) as unknown
  if (!isRequest(request)) throw new TypeError('The Worker request is invalid.')
  return execute(request)
}

function execute(request: WorkerRequest): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const started = performance.now()
    let stdout = Buffer.alloc(0)
    let stderr = Buffer.alloc(0)
    let stdoutTruncated = false
    let stderrTruncated = false
    let totalTruncated = false
    let settled = false
    const child = spawn(request.command, [...request.args], {
      cwd: request.cwd,
      env: request.env,
      windowsHide: true,
      shell: false,
      detached: false
    })
    const collect = (stream: 'stdout' | 'stderr', chunk: Buffer): void => {
      const current = stream === 'stdout' ? stdout : stderr
      const streamLimit = stream === 'stdout' ? request.stdoutLimitBytes : request.stderrLimitBytes
      const streamRemaining = Math.max(0, streamLimit - current.byteLength)
      const totalRemaining = Math.max(0, request.outputLimitBytes - stdout.byteLength - stderr.byteLength)
      const accepted = Math.min(chunk.byteLength, streamRemaining, totalRemaining)
      if (stream === 'stdout') {
        stdout = Buffer.concat([stdout, chunk.subarray(0, accepted)])
        stdoutTruncated ||= accepted < chunk.byteLength
      } else {
        stderr = Buffer.concat([stderr, chunk.subarray(0, accepted)])
        stderrTruncated ||= accepted < chunk.byteLength
      }
      totalTruncated ||= accepted < chunk.byteLength && totalRemaining <= Math.min(chunk.byteLength, streamRemaining)
    }
    child.stdout.on('data', (chunk: Buffer) => collect('stdout', chunk))
    child.stderr.on('data', (chunk: Buffer) => collect('stderr', chunk))
    child.once('error', (error) => {
      if (settled) return
      settled = true
      resolve(response(request.callId, started, {
        ok: false,
        exitCode: null,
        signal: null,
        stdout,
        stderr,
        stdoutTruncated,
        stderrTruncated,
        totalTruncated,
        error: { code: 'WORKER_START_FAILED', message: safeMessage(error) }
      }))
    })
    child.once('close', (exitCode, signal) => {
      if (settled) return
      settled = true
      resolve(response(request.callId, started, {
        ok: true,
        exitCode,
        signal,
        stdout,
        stderr,
        stdoutTruncated,
        stderrTruncated,
        totalTruncated
      }))
    })
  })
}

function response(
  callId: string,
  started: number,
  result: {
    readonly ok: boolean
    readonly exitCode: number | null
    readonly signal: NodeJS.Signals | null
    readonly stdout: Buffer
    readonly stderr: Buffer
    readonly stdoutTruncated: boolean
    readonly stderrTruncated: boolean
    readonly totalTruncated: boolean
    readonly error?: Readonly<Record<string, string>>
  }
): Record<string, unknown> {
  return {
    protocolVersion: PROTOCOL_VERSION,
    callId,
    ok: result.ok,
    exitCode: result.exitCode,
    signal: result.signal,
    stdout: result.stdout.toString('utf8'),
    stderr: result.stderr.toString('utf8'),
    durationMs: performance.now() - started,
    artifacts: [],
    stdoutTruncated: result.stdoutTruncated,
    stderrTruncated: result.stderrTruncated,
    totalTruncated: result.totalTruncated,
    ...(result.error === undefined ? {} : { error: result.error })
  }
}

function writeFrame(value: unknown): void {
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  const frame = Buffer.allocUnsafe(body.byteLength + 4)
  frame.writeUInt32BE(body.byteLength, 0)
  body.copy(frame, 4)
  process.stdout.write(frame)
}

interface WorkerRequest {
  readonly protocolVersion: typeof PROTOCOL_VERSION
  readonly callId: string
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly stdoutLimitBytes: number
  readonly stderrLimitBytes: number
  readonly outputLimitBytes: number
}

function isRequest(value: unknown): value is WorkerRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const request = value as Readonly<Record<string, unknown>>
  return request.protocolVersion === PROTOCOL_VERSION
    && typeof request.callId === 'string' && request.callId.length > 0
    && typeof request.command === 'string' && request.command.length > 0
    && Array.isArray(request.args) && request.args.every((item) => typeof item === 'string')
    && typeof request.cwd === 'string' && request.cwd.length > 0
    && typeof request.env === 'object' && request.env !== null && !Array.isArray(request.env)
    && positiveInteger(request.stdoutLimitBytes) && positiveInteger(request.stderrLimitBytes)
    && positiveInteger(request.outputLimitBytes)
}

function positiveInteger(value: unknown): boolean {
  return Number.isSafeInteger(value) && Number(value) > 0
}

function safeMessage(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 1024) : 'The Worker request failed.'
}
