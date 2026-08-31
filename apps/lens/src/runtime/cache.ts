import { digest } from '../core/codec.js'
import type { Json, ModelMessage, ModelTool } from '../core/domain.js'
import { estimateTokens } from './tokenizer.js'

export interface CachePlanEntry {
  readonly ordinal: number
  readonly container: 'message' | 'tool'
  readonly stability: 'stable' | 'dynamic' | 'unknown'
  readonly tokens: number
  readonly digest: string
  readonly prefixDigest: string
  readonly prefixReachable: boolean
  readonly breakpoint: boolean
}

export interface CachePlan {
  readonly status: 'planned' | 'disabled'
  readonly fingerprintVersion: 1
  readonly providerVisibleFingerprint: string
  readonly barrierOrdinal: number | null
  readonly hintsApplied: false
  readonly entries: readonly CachePlanEntry[]
}

export function planCache(
  messages: readonly ModelMessage[],
  tools: readonly ModelTool[],
  enabled: boolean,
  minimumTokens: number,
  maximumBreakpoints: number,
  stability: Readonly<Record<string, 'stable' | 'dynamic' | 'unknown'>>
): CachePlan {
  const segments = [
    ...messages.map((message) => ({
      container: 'message' as const,
      stability: stability[message.role === 'system' ? 'system' : 'context'] ?? 'unknown',
      value: message as unknown as Json
    })),
    ...tools.map((tool) => ({ container: 'tool' as const, stability: stability.tools ?? 'unknown', value: tool as unknown as Json }))
  ]
  let prefix = ''
  let barrier: number | null = null
  let breakpoints = 0
  const entries = segments.map((segment, ordinal): CachePlanEntry => {
    const segmentDigest = digest(segment.value)
    prefix = digest([prefix, segmentDigest])
    if (barrier === null && segment.stability !== 'stable') barrier = ordinal
    const tokens = estimateTokens(JSON.stringify(segment.value)).expected
    const reachable = barrier === null
    const breakpoint = enabled && reachable && tokens >= minimumTokens && breakpoints < maximumBreakpoints
    if (breakpoint) breakpoints += 1
    return {
      ordinal,
      container: segment.container,
      stability: segment.stability,
      tokens,
      digest: segmentDigest,
      prefixDigest: prefix,
      prefixReachable: reachable,
      breakpoint
    }
  })
  return {
    status: enabled ? 'planned' : 'disabled',
    fingerprintVersion: 1,
    providerVisibleFingerprint: digest(segments.map((segment) => segment.value)),
    barrierOrdinal: barrier,
    hintsApplied: false,
    entries
  }
}
