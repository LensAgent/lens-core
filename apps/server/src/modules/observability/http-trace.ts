import { randomBytes } from 'node:crypto'
import type { ErrorCode } from '../../../../../packages/contracts/src/index.js'

export interface HttpTraceStart {
  readonly traceId: string
  readonly spanId: string
  readonly method: string
  readonly startedAt: string
  readonly startedAtMs: number
}

export interface HttpTraceRecord {
  readonly sequence: number
  readonly trace_id: string
  readonly span_id: string
  readonly component: 'http'
  readonly method: string
  readonly route: string
  readonly status: number
  readonly started_at: string
  readonly ended_at: string
  readonly duration_ms: number
  readonly error_code: ErrorCode | null
}

export class HttpTraceRecorder {
  readonly #records: HttpTraceRecord[] = []
  #sequence = 0
  #droppedRecords = 0

  constructor(private readonly capacity = 4096) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new RangeError('Trace capacity must be a positive safe integer.')
    }
  }

  start(method: string): HttpTraceStart {
    const startedAtMs = Date.now()
    return {
      traceId: randomBytes(16).toString('hex'),
      spanId: randomBytes(8).toString('hex'),
      method,
      startedAt: new Date(startedAtMs).toISOString(),
      startedAtMs
    }
  }

  finish(
    start: HttpTraceStart,
    route: string,
    status: number,
    errorCode: ErrorCode | null
  ): HttpTraceRecord {
    const endedAtMs = Date.now()
    const record: HttpTraceRecord = Object.freeze({
      sequence: ++this.#sequence,
      trace_id: start.traceId,
      span_id: start.spanId,
      component: 'http',
      method: start.method,
      route,
      status,
      started_at: start.startedAt,
      ended_at: new Date(endedAtMs).toISOString(),
      duration_ms: Math.max(0, endedAtMs - start.startedAtMs),
      error_code: errorCode
    })
    this.#records.push(record)
    if (this.#records.length > this.capacity) {
      const dropped = this.#records.length - this.capacity
      this.#records.splice(0, dropped)
      this.#droppedRecords += dropped
    }
    return record
  }

  records(): readonly HttpTraceRecord[] {
    return Object.freeze([...this.#records])
  }

  get droppedRecords(): number {
    return this.#droppedRecords
  }
}
