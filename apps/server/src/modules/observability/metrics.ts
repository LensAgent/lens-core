const HTTP_DURATION_BUCKETS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000] as const
const STORE_DURATION_BUCKETS_MS = [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000] as const

interface Histogram {
  count: number
  sum: number
  readonly buckets: number[]
}

export interface RuntimeMetricGauges {
  readonly activeModelAttempts: number
  readonly activeCalls: number
  readonly logSinkDroppedWrites: number
  readonly traceDroppedRecords: number
}

export class MetricsRegistry {
  readonly #startedAtMs = Date.now()
  readonly #httpRequests = new Map<string, number>()
  readonly #httpDurations = new Map<string, Histogram>()
  readonly #storeTransactions = new Map<string, number>()
  readonly #storeDuration = histogram(STORE_DURATION_BUCKETS_MS.length)
  readonly #modelAttemptTransitions = new Map<string, number>()
  readonly #callTransitions = new Map<string, number>()
  #storeQueueDepth = 0

  recordHttp(method: string, route: string, status: number, durationMs: number): void {
    const labels = key([method, route, statusClass(status)])
    increment(this.#httpRequests, labels)
    observe(mapHistogram(this.#httpDurations, labels, HTTP_DURATION_BUCKETS_MS.length), HTTP_DURATION_BUCKETS_MS, durationMs)
  }

  storeWriteQueued(): void {
    this.#storeQueueDepth += 1
  }

  storeWriteFinished(): void {
    this.#storeQueueDepth = Math.max(0, this.#storeQueueDepth - 1)
  }

  recordStoreTransaction(outcome: 'committed' | 'empty' | 'failed', durationMs: number): void {
    increment(this.#storeTransactions, outcome)
    observe(this.#storeDuration, STORE_DURATION_BUCKETS_MS, durationMs)
  }

  recordModelAttemptTransition(state: string, outcome: string | null): void {
    increment(this.#modelAttemptTransitions, key([state, outcome ?? 'none']))
  }

  recordCallTransition(state: string, outcome: string | null): void {
    increment(this.#callTransitions, key([state, outcome ?? 'none']))
  }

  render(gauges: RuntimeMetricGauges): string {
    const lines: string[] = []
    help(lines, 'lens_process_uptime_seconds', 'Seconds since the Lens metrics registry was created.', 'gauge')
    lines.push(`lens_process_uptime_seconds ${formatNumber((Date.now() - this.#startedAtMs) / 1000)}`)
    gauge(lines, 'lens_runtime_active_model_attempts', 'Current non-terminal ModelAttempt count.', gauges.activeModelAttempts)
    gauge(lines, 'lens_runtime_active_calls', 'Current non-terminal Call count.', gauges.activeCalls)
    gauge(lines, 'lens_store_queue_depth', 'Current Store writes waiting or executing.', this.#storeQueueDepth)
    counter(lines, 'lens_log_sink_dropped_writes_total', 'Structured log sink writes that failed.', gauges.logSinkDroppedWrites)
    counter(lines, 'lens_trace_dropped_records_total', 'HTTP trace records evicted by the bounded recorder.', gauges.traceDroppedRecords)

    help(lines, 'lens_http_requests_total', 'Completed HTTP requests.', 'counter')
    for (const [labels, value] of sorted(this.#httpRequests)) {
      const [method, route, status] = splitKey3(labels)
      lines.push(`lens_http_requests_total${labelsText({ method, route, status_class: status })} ${value}`)
    }
    help(lines, 'lens_http_request_duration_ms', 'HTTP request duration in milliseconds.', 'histogram')
    for (const [labels, value] of sorted(this.#httpDurations)) {
      const [method, route, status] = splitKey3(labels)
      appendHistogram(lines, 'lens_http_request_duration_ms', value, HTTP_DURATION_BUCKETS_MS, {
        method, route, status_class: status
      })
    }

    help(lines, 'lens_store_transactions_total', 'Store transaction attempts by outcome.', 'counter')
    for (const [outcome, value] of sorted(this.#storeTransactions)) {
      lines.push(`lens_store_transactions_total${labelsText({ outcome })} ${value}`)
    }
    help(lines, 'lens_store_transaction_duration_ms', 'Store transaction duration in milliseconds.', 'histogram')
    appendHistogram(lines, 'lens_store_transaction_duration_ms', this.#storeDuration, STORE_DURATION_BUCKETS_MS, {})

    help(lines, 'lens_model_attempt_transitions_total', 'Committed ModelAttempt transitions.', 'counter')
    for (const [labels, value] of sorted(this.#modelAttemptTransitions)) {
      const [state, outcome] = splitKey2(labels)
      lines.push(`lens_model_attempt_transitions_total${labelsText({ state, outcome })} ${value}`)
    }
    help(lines, 'lens_call_transitions_total', 'Committed Call transitions.', 'counter')
    for (const [labels, value] of sorted(this.#callTransitions)) {
      const [state, outcome] = splitKey2(labels)
      lines.push(`lens_call_transitions_total${labelsText({ state, outcome })} ${value}`)
    }
    return `${lines.join('\n')}\n`
  }
}

function histogram(bucketCount: number): Histogram {
  return { count: 0, sum: 0, buckets: Array.from({ length: bucketCount }, () => 0) }
}

function mapHistogram(map: Map<string, Histogram>, mapKey: string, bucketCount: number): Histogram {
  const existing = map.get(mapKey)
  if (existing !== undefined) return existing
  const created = histogram(bucketCount)
  map.set(mapKey, created)
  return created
}

function observe(target: Histogram, boundaries: readonly number[], rawValue: number): void {
  const value = Number.isFinite(rawValue) ? Math.max(0, rawValue) : 0
  target.count += 1
  target.sum += value
  for (const [index, boundary] of boundaries.entries()) {
    if (value <= boundary) target.buckets[index] = (target.buckets[index] ?? 0) + 1
  }
}

function appendHistogram(
  lines: string[],
  name: string,
  value: Histogram,
  boundaries: readonly number[],
  labels: Readonly<Record<string, string>>
): void {
  for (const [index, boundary] of boundaries.entries()) {
    lines.push(`${name}_bucket${labelsText({ ...labels, le: String(boundary) })} ${value.buckets[index] ?? 0}`)
  }
  lines.push(`${name}_bucket${labelsText({ ...labels, le: '+Inf' })} ${value.count}`)
  lines.push(`${name}_sum${labelsText(labels)} ${formatNumber(value.sum)}`)
  lines.push(`${name}_count${labelsText(labels)} ${value.count}`)
}

function help(lines: string[], name: string, description: string, type: 'counter' | 'gauge' | 'histogram'): void {
  lines.push(`# HELP ${name} ${description}`, `# TYPE ${name} ${type}`)
}

function gauge(lines: string[], name: string, description: string, value: number): void {
  help(lines, name, description, 'gauge')
  lines.push(`${name} ${formatNumber(value)}`)
}

function counter(lines: string[], name: string, description: string, value: number): void {
  help(lines, name, description, 'counter')
  lines.push(`${name} ${formatNumber(value)}`)
}

function increment(map: Map<string, number>, mapKey: string): void {
  map.set(mapKey, (map.get(mapKey) ?? 0) + 1)
}

function statusClass(status: number): string {
  return `${Math.max(0, Math.min(9, Math.floor(status / 100)))}xx`
}

function labelsText(labels: Readonly<Record<string, string>>): string {
  const entries = Object.entries(labels)
  if (entries.length === 0) return ''
  return `{${entries.map(([name, value]) => `${name}="${escapeLabel(value)}"`).join(',')}}`
}

function escapeLabel(value: string): string {
  return value.replace(/\\/gu, '\\\\').replace(/\n/gu, '\\n').replace(/"/gu, '\\"')
}

function formatNumber(value: number): string {
  return Number.isFinite(value) ? String(value) : '0'
}

function sorted<T>(map: ReadonlyMap<string, T>): readonly [string, T][] {
  return [...map.entries()].sort(([left], [right]) => left.localeCompare(right))
}

function key(parts: readonly string[]): string {
  return parts.join('\u0000')
}

function splitKey2(value: string): readonly [string, string] {
  const parts = value.split('\u0000')
  return [parts[0] ?? '', parts[1] ?? '']
}

function splitKey3(value: string): readonly [string, string, string] {
  const parts = value.split('\u0000')
  return [parts[0] ?? '', parts[1] ?? '', parts[2] ?? '']
}
