import { digestJson } from '../../shared/codec.js'

export interface LogFields {
  readonly timestamp: string
  readonly level: 'debug' | 'info' | 'warn' | 'error'
  readonly class: 'operation' | 'audit' | 'diagnostic'
  readonly event: string
  readonly component: string
  readonly method?: string
  readonly route?: string
  readonly httpStatus?: number
  readonly correlationId?: string
  readonly clientId?: string
  readonly projectId?: string
  readonly taskId?: string
  readonly agentId?: string
  readonly runId?: string
  readonly stepId?: string
  readonly attemptId?: string
  readonly attemptKind?: 'agent' | 'compaction'
  readonly attemptOrdinal?: number
  readonly attemptReason?: 'initial' | 'provider_retry' | 'fallback' | 'reactive_compaction'
  readonly callId?: string
  readonly parentCallId?: string
  readonly providerCallId?: string
  readonly callOrdinal?: number
  readonly capabilityId?: string
  readonly adapterId?: string
  readonly modelReference?: `${string}/${string}`
  readonly state?: string
  readonly outcome?: string
  readonly waitReason?: string
  readonly outcomeUnknown?: boolean
  readonly yielded?: boolean
  readonly autoReviewPassed?: boolean
  readonly durationMs?: number
  readonly errorCode?: string
  readonly stateRevision?: string
  readonly configDigest?: string
  readonly contextRevision?: number
  readonly contextHighWater?: number
  readonly workContextRevision?: number
  readonly workContextDigest?: string
  readonly requestContextFrameDigest?: string
  readonly contextWindowTokens?: number
  readonly outputReserveTokens?: number
  readonly safetyMarginTokens?: number
  readonly contextBudgetDecision?: 'reuse' | 'local_project' | 'proceed' | 'project' | 'compact' | 'reject'
  readonly capabilityCatalogDigest?: string
  readonly schemaManifestDigest?: string
  readonly schemaCount?: number
  readonly modelHarnessProfileId?: string
  readonly modelHarnessProfileVersion?: number
  readonly modelHarnessProfileDigest?: string
  readonly sourceDigest?: string
  readonly contextProjectionDigest?: string
  readonly providerRequestDigest?: string
  readonly preparationDigest?: string
  readonly contextStrategyId?: string
  readonly contextStrategyVersion?: string
  readonly toolOrderDigest?: string
  readonly promptPrefixDigest?: string
  readonly requestFingerprint?: string
  readonly providerVisibleFingerprint?: string
  readonly cacheFirstDivergentOrdinal?: number
  readonly cacheDivergenceReason?: 'segment_added' | 'segment_removed' | 'segment_identity_changed' | 'content_changed' | 'cache_eligibility_changed'
  readonly cacheStableSegmentCount?: number
  readonly cacheDynamicSegmentCount?: number
  readonly cacheUnknownSegmentCount?: number
  readonly cachePrefixBarrierOrdinal?: number
  readonly promptSegmentTokenCounts?: string
  readonly providerCacheStatus?: 'disabled' | 'unsupported' | 'miss' | 'write' | 'hit' | 'unknown'
  readonly providerCacheReadTokens?: number
  readonly providerCacheWriteTokens?: number
  readonly inputBytes?: number
  readonly outputBytes?: number
  readonly changeCount?: number
  readonly purgedTaskCount?: number
  readonly deletedArtifactFileCount?: number
  readonly providerInputTokens?: number
  readonly providerOutputTokens?: number
  readonly providerContextWindowTokens?: number
  readonly projectedInputTokens?: number
  readonly preflightTokenEstimate?: number | null
  readonly preflightTokenEstimateConfidence?: 'verified' | 'estimated' | 'unknown'
  readonly projectionStagesApplied?: string
  readonly projectionTokensRemoved?: number
  readonly compactionTrigger?: 'manual' | 'automatic' | 'reactive' | 'fork'
  readonly preservedItemCount?: number
  readonly reactiveCompactionAttempted?: boolean
}

export interface StructuredLogRecord extends LogFields {
  readonly sequence: number
  readonly digest: string
}

export type StructuredLogSink = (record: StructuredLogRecord) => void | Promise<void>
export type LogInput = Omit<LogFields, 'timestamp'> & { readonly timestamp?: string }

export class StructuredLogRecorder {
  readonly #records: StructuredLogRecord[] = []
  readonly #sinks = new Set<StructuredLogSink>()
  #sequence = 0
  #droppedSinkWrites = 0

  constructor(private readonly capacity = 4096) {
    if (!Number.isSafeInteger(capacity) || capacity <= 0) throw new RangeError('Log capacity must be positive.')
  }

  write(input: LogInput): StructuredLogRecord {
    if (input.event.length === 0 || input.component.length === 0) {
      throw new TypeError('Log event and component must not be empty.')
    }
    const safeInput = Object.fromEntries(LOG_INPUT_KEYS.flatMap((key) => {
      const value = input[key]
      return value === undefined ? [] : [[key, value]]
    })) as unknown as Omit<LogFields, 'timestamp'>
    const fields: LogFields = { ...safeInput, timestamp: input.timestamp ?? new Date().toISOString() }
    const base = { ...fields, sequence: ++this.#sequence }
    const record = freezeDeep({ ...base, digest: digestJson({ version: 'structured-log-v1', ...base }) })
    this.#records.push(record)
    if (this.#records.length > this.capacity) this.#records.splice(0, this.#records.length - this.capacity)
    for (const sink of this.#sinks) {
      queueMicrotask(() => {
        void Promise.resolve().then(() => sink(record)).catch(() => { this.#droppedSinkWrites += 1 })
      })
    }
    return record
  }

  records(): readonly StructuredLogRecord[] {
    return Object.freeze([...this.#records])
  }

  subscribe(sink: StructuredLogSink): () => void {
    this.#sinks.add(sink)
    return () => this.#sinks.delete(sink)
  }

  get droppedSinkWrites(): number {
    return this.#droppedSinkWrites
  }
}

export function tryWriteLog(recorder: StructuredLogRecorder | undefined, input: LogInput): void {
  try {
    recorder?.write(input)
  } catch {
    // Logging is best-effort and cannot change business state.
  }
}

const LOG_INPUT_KEYS = [
  'level', 'class', 'event', 'component', 'method', 'route', 'httpStatus',
  'correlationId', 'clientId', 'projectId', 'taskId', 'agentId', 'runId', 'stepId',
  'attemptId', 'attemptKind', 'attemptOrdinal', 'attemptReason', 'callId',
  'parentCallId', 'providerCallId', 'callOrdinal', 'capabilityId', 'adapterId',
  'modelReference', 'state', 'outcome', 'waitReason', 'outcomeUnknown',
  'yielded', 'autoReviewPassed',
  'durationMs', 'errorCode', 'stateRevision', 'configDigest', 'contextRevision',
  'contextHighWater', 'contextWindowTokens', 'outputReserveTokens',
  'safetyMarginTokens', 'contextBudgetDecision', 'capabilityCatalogDigest',
  'workContextRevision', 'workContextDigest', 'requestContextFrameDigest',
  'schemaManifestDigest', 'schemaCount', 'modelHarnessProfileId',
  'modelHarnessProfileVersion', 'modelHarnessProfileDigest', 'sourceDigest',
  'contextProjectionDigest', 'providerRequestDigest', 'preparationDigest',
  'contextStrategyId', 'contextStrategyVersion', 'toolOrderDigest',
  'promptPrefixDigest', 'requestFingerprint', 'providerVisibleFingerprint',
  'cacheFirstDivergentOrdinal', 'cacheDivergenceReason',
  'cacheStableSegmentCount', 'cacheDynamicSegmentCount', 'cacheUnknownSegmentCount',
  'cachePrefixBarrierOrdinal', 'promptSegmentTokenCounts', 'providerCacheStatus',
  'providerCacheReadTokens', 'providerCacheWriteTokens', 'inputBytes',
  'outputBytes', 'changeCount', 'purgedTaskCount', 'deletedArtifactFileCount',
  'providerInputTokens', 'providerOutputTokens',
  'providerContextWindowTokens', 'projectedInputTokens', 'preflightTokenEstimate',
  'preflightTokenEstimateConfidence', 'projectionStagesApplied',
  'projectionTokensRemoved', 'compactionTrigger', 'preservedItemCount',
  'reactiveCompactionAttempted'
] as const satisfies readonly (keyof Omit<LogFields, 'timestamp'>)[]

function freezeDeep<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value !== 'object' || value === null || seen.has(value)) return value
  seen.add(value)
  for (const child of Object.values(value as Readonly<Record<string, unknown>>)) freezeDeep(child, seen)
  return Object.freeze(value)
}
