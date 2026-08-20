export const WORKER_PROTOCOL_VERSION = '1.0.0'
export const WORKER_PROTOCOL_MAX_FRAME_BYTES = 64 * 1024 * 1024
export const WORKER_PROTOCOL_MAX_ARTIFACTS = 128

export interface WorkerProtocolRequest {
  readonly protocolVersion: typeof WORKER_PROTOCOL_VERSION
  readonly callId: string
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly artifactPaths: readonly string[]
  readonly stdoutLimitBytes: number
  readonly stderrLimitBytes: number
  readonly outputLimitBytes: number
}

export interface WorkerProtocolArtifact {
  readonly name: string
  readonly mediaType: string
  readonly byteLength: number
  readonly path: string
}

export interface WorkerProtocolResponse {
  readonly protocolVersion: typeof WORKER_PROTOCOL_VERSION
  readonly callId: string
  readonly ok: boolean
  readonly exitCode: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: string
  readonly stderr: string
  readonly durationMs: number
  readonly artifacts: readonly WorkerProtocolArtifact[]
  readonly stdoutTruncated: boolean
  readonly stderrTruncated: boolean
  readonly totalTruncated: boolean
  readonly error?: {
    readonly code: 'WORKER_START_FAILED' | 'WORKER_PROTOCOL_INVALID'
    readonly message: string
  }
}

export function encodeWorkerFrame(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  if (body.byteLength > WORKER_PROTOCOL_MAX_FRAME_BYTES) throw new RangeError('The Worker protocol frame is too large.')
  const frame = Buffer.allocUnsafe(body.byteLength + 4)
  frame.writeUInt32BE(body.byteLength, 0)
  body.copy(frame, 4)
  return frame
}

export class WorkerFrameDecoder {
  #buffer = Buffer.alloc(0)

  push(chunk: Uint8Array): readonly unknown[] {
    this.#buffer = Buffer.concat([this.#buffer, Buffer.from(chunk)])
    const values: unknown[] = []
    while (this.#buffer.byteLength >= 4) {
      const length = this.#buffer.readUInt32BE(0)
      if (length > WORKER_PROTOCOL_MAX_FRAME_BYTES) throw new RangeError('The Worker protocol frame is too large.')
      if (this.#buffer.byteLength < length + 4) break
      const body = this.#buffer.subarray(4, length + 4)
      this.#buffer = this.#buffer.subarray(length + 4)
      values.push(JSON.parse(body.toString('utf8')) as unknown)
    }
    return values
  }

  finish(): void {
    if (this.#buffer.byteLength !== 0) throw new SyntaxError('The Worker protocol frame is incomplete.')
  }
}

export function parseWorkerResponse(value: unknown, callId: string): WorkerProtocolResponse {
  if (!isRecord(value) || value.protocolVersion !== WORKER_PROTOCOL_VERSION || value.callId !== callId
    || typeof value.ok !== 'boolean' || !isNullableInteger(value.exitCode)
    || (value.signal !== null && typeof value.signal !== 'string')
    || typeof value.stdout !== 'string' || typeof value.stderr !== 'string'
    || typeof value.durationMs !== 'number' || value.durationMs < 0
    || !Array.isArray(value.artifacts) || value.artifacts.length > WORKER_PROTOCOL_MAX_ARTIFACTS
    || !value.artifacts.every(isArtifact)
    || typeof value.stdoutTruncated !== 'boolean' || typeof value.stderrTruncated !== 'boolean'
    || typeof value.totalTruncated !== 'boolean') {
    throw new TypeError('The Worker response does not match the protocol.')
  }
  return value as unknown as WorkerProtocolResponse
}

function isArtifact(value: unknown): value is WorkerProtocolArtifact {
  if (!isRecord(value)) return false
  return typeof value.name === 'string' && value.name.length > 0
    && typeof value.mediaType === 'string' && value.mediaType.length > 0
    && Number.isSafeInteger(value.byteLength) && Number(value.byteLength) >= 0
    && typeof value.path === 'string' && value.path.length > 0
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNullableInteger(value: unknown): boolean {
  return value === null || (Number.isSafeInteger(value) && Number(value) >= 0)
}
