import { canonicalJson, digestJson, utf8Length } from '../../shared/codec.js'
import type { ProviderRequestValue } from './model-profile.js'

export type ProviderVisibleContainer = 'system' | 'messages' | 'tools'
export type SegmentStability = 'stable' | 'dynamic' | 'unknown'
export type CachePlanStatus = 'unsupported' | 'disabled' | 'indeterminate' | 'ineligible' | 'planned'

export interface ProviderVisibleSegment {
  readonly container: ProviderVisibleContainer
  readonly segmentType: string
  readonly sourceVersion: string
  readonly content: ProviderRequestValue
  readonly tokenCount: number | null
  readonly cacheEligible: boolean
  readonly stability: SegmentStability
}

export interface CachePlannerPolicy {
  readonly enabled: boolean
  readonly cacheSupported: boolean
  readonly minimumEligiblePrefixTokens: number
  readonly maximumBreakpoints: number
}

export interface PromptPrefixManifestEntry extends Readonly<Record<string, unknown>> {
  readonly fingerprint_version: string
  readonly segment_ordinal: number
  readonly container: ProviderVisibleContainer
  readonly segment_type: string
  readonly source_version: string
  readonly byte_length: number
  readonly token_count: number | null
  readonly digest: string
  readonly prefix_digest: string
  readonly cache_eligible: boolean
  readonly cache_breakpoint: boolean
  readonly segment_stability: SegmentStability
  readonly prefix_barrier: boolean
}

export interface CacheDiagnostic {
  readonly code: 'cache_disabled'
    | 'cache_unsupported'
    | 'cache_planner_failed'
    | 'maximum_breakpoints_zero'
    | 'prefix_barrier'
    | 'token_count_unavailable'
    | 'minimum_prefix_not_met'
    | 'cache_breakpoints_planned'
  readonly message: string
  readonly segmentOrdinal?: number
}

export interface CachePlan {
  readonly status: CachePlanStatus
  readonly fingerprintVersion: string
  readonly prefixManifest: readonly PromptPrefixManifestEntry[]
  readonly providerVisibleFingerprint: string
  readonly breakpointOrdinals: readonly number[]
  readonly prefixBarrier: {
    readonly segmentOrdinal: number
    readonly stability: Exclude<SegmentStability, 'stable'>
  } | null
  readonly prefixReachable: boolean
  readonly hintsApplied: false
  readonly diagnostics: readonly CacheDiagnostic[]
}

export interface PrefixDivergence {
  readonly segmentOrdinal: number
  readonly reason: 'segment_added' | 'segment_removed' | 'segment_identity_changed'
    | 'content_changed' | 'cache_eligibility_changed'
  readonly previousDigest: string | null
  readonly currentDigest: string | null
}

export const PROVIDER_VISIBLE_FINGERPRINT_VERSION = 'provider-visible-fingerprint-v1'

export function planProviderPromptCache(
  segments: readonly ProviderVisibleSegment[],
  policy: CachePlannerPolicy
): CachePlan {
  validatePolicy(policy)
  segments.forEach(validateSegment)

  const visibleDescriptors: ProviderRequestValue[] = []
  const manifestBase = segments.map((segment, index) => {
    const segmentOrdinal = index + 1
    visibleDescriptors.push({
      container: segment.container,
      segment_type: segment.segmentType,
      content: segment.content
    })
    return {
      segment_ordinal: segmentOrdinal,
      container: segment.container,
      segment_type: segment.segmentType,
      source_version: segment.sourceVersion,
      byte_length: contentBytes(segment.content),
      token_count: segment.tokenCount,
      digest: digestJson({
        container: segment.container,
        segment_type: segment.segmentType,
        source_version: segment.sourceVersion,
        content: segment.content
      }),
      fingerprint_version: PROVIDER_VISIBLE_FINGERPRINT_VERSION,
      prefix_digest: digestJson({
        version: PROVIDER_VISIBLE_FINGERPRINT_VERSION,
        segments: visibleDescriptors
      }),
      cache_eligible: segment.cacheEligible && segment.stability === 'stable',
      segment_stability: segment.stability,
      prefix_barrier: segment.stability !== 'stable'
    }
  })
  const providerVisibleFingerprint = digestJson({
    version: PROVIDER_VISIBLE_FINGERPRINT_VERSION,
    segments: visibleDescriptors
  })
  const firstBarrier = manifestBase.find((entry) => entry.prefix_barrier)
  const prefixBarrier = firstBarrier === undefined ? null : {
    segmentOrdinal: firstBarrier.segment_ordinal,
    stability: firstBarrier.segment_stability as Exclude<SegmentStability, 'stable'>
  }
  const diagnostics: CacheDiagnostic[] = prefixBarrier === null ? [] : [{
    code: 'prefix_barrier',
    message: 'A dynamic or unknown Segment ends the cacheable prefix.',
    segmentOrdinal: prefixBarrier.segmentOrdinal
  }]

  const candidates: number[] = []
  let cumulativeTokens = 0
  let tokenCountUnavailable = false
  for (const entry of manifestBase) {
    if (!entry.cache_eligible) break
    if (entry.token_count === null) {
      tokenCountUnavailable = true
      break
    }
    cumulativeTokens += entry.token_count
    if (cumulativeTokens >= policy.minimumEligiblePrefixTokens) {
      candidates.push(entry.segment_ordinal)
    }
  }

  let status: CachePlanStatus
  let breakpointOrdinals: readonly number[] = []
  if (!policy.enabled) {
    status = 'disabled'
    diagnostics.push({ code: 'cache_disabled', message: 'The prompt cache planner is disabled.' })
  } else if (!policy.cacheSupported) {
    status = 'unsupported'
    diagnostics.push({ code: 'cache_unsupported', message: 'The Provider does not support prompt caching.' })
  } else if (policy.maximumBreakpoints === 0) {
    status = 'disabled'
    diagnostics.push({ code: 'maximum_breakpoints_zero', message: 'The breakpoint policy disables cache hints.' })
  } else if (candidates.length > 0) {
    status = 'planned'
    breakpointOrdinals = candidates.slice(-policy.maximumBreakpoints)
    diagnostics.push({
      code: 'cache_breakpoints_planned',
      message: `Planned ${breakpointOrdinals.length} cache breakpoint(s).`
    })
  } else if (tokenCountUnavailable) {
    status = 'indeterminate'
    diagnostics.push({
      code: 'token_count_unavailable',
      message: 'A cacheable prefix token count is unavailable.'
    })
  } else {
    status = 'ineligible'
    diagnostics.push({
      code: 'minimum_prefix_not_met',
      message: 'The stable prefix does not meet the minimum token requirement.'
    })
  }

  const breakpointSet = new Set(breakpointOrdinals)
  const prefixManifest = manifestBase.map((entry) => ({
    ...entry,
    cache_breakpoint: breakpointSet.has(entry.segment_ordinal)
  }))
  return {
    status,
    fingerprintVersion: PROVIDER_VISIBLE_FINGERPRINT_VERSION,
    prefixManifest,
    providerVisibleFingerprint,
    breakpointOrdinals,
    prefixBarrier,
    prefixReachable: prefixBarrier?.segmentOrdinal !== 1,
    hintsApplied: false,
    diagnostics
  }
}

export const planCache = planProviderPromptCache

export function findFirstPrefixDivergence(
  previous: readonly PromptPrefixManifestEntry[],
  current: readonly PromptPrefixManifestEntry[]
): PrefixDivergence | null {
  const length = Math.max(previous.length, current.length)
  for (let index = 0; index < length; index += 1) {
    const before = previous[index]
    const after = current[index]
    const segmentOrdinal = index + 1
    if (before === undefined && after !== undefined) {
      return { segmentOrdinal, reason: 'segment_added', previousDigest: null, currentDigest: after.digest }
    }
    if (before !== undefined && after === undefined) {
      return { segmentOrdinal, reason: 'segment_removed', previousDigest: before.digest, currentDigest: null }
    }
    if (before === undefined || after === undefined) continue
    if (before.container !== after.container || before.segment_type !== after.segment_type
      || before.source_version !== after.source_version) {
      return {
        segmentOrdinal,
        reason: 'segment_identity_changed',
        previousDigest: before.digest,
        currentDigest: after.digest
      }
    }
    if (before.digest !== after.digest) {
      return {
        segmentOrdinal,
        reason: 'content_changed',
        previousDigest: before.digest,
        currentDigest: after.digest
      }
    }
    if (before.cache_eligible !== after.cache_eligible) {
      return {
        segmentOrdinal,
        reason: 'cache_eligibility_changed',
        previousDigest: before.digest,
        currentDigest: after.digest
      }
    }
  }
  return null
}

function validatePolicy(policy: CachePlannerPolicy): void {
  if (typeof policy.enabled !== 'boolean' || typeof policy.cacheSupported !== 'boolean') {
    throw new TypeError('enabled and cacheSupported must be boolean values.')
  }
  if (!Number.isInteger(policy.minimumEligiblePrefixTokens) || policy.minimumEligiblePrefixTokens <= 0) {
    throw new RangeError('minimumEligiblePrefixTokens must be a positive integer.')
  }
  if (!Number.isInteger(policy.maximumBreakpoints) || policy.maximumBreakpoints < 0) {
    throw new RangeError('maximumBreakpoints must be a non-negative integer.')
  }
}

function validateSegment(segment: ProviderVisibleSegment, index: number): void {
  if (segment.segmentType.length === 0 || segment.sourceVersion.length === 0) {
    throw new TypeError(`Segment ${index + 1} requires a type and source version.`)
  }
  if (segment.tokenCount !== null && (!Number.isInteger(segment.tokenCount) || segment.tokenCount < 0)) {
    throw new RangeError(`Segment ${index + 1} tokenCount must be null or a non-negative integer.`)
  }
  const stability: unknown = segment.stability
  if (stability !== 'stable' && stability !== 'dynamic' && stability !== 'unknown') {
    throw new TypeError(`Segment ${index + 1} stability is invalid.`)
  }
}

function contentBytes(content: ProviderRequestValue): number {
  return utf8Length(typeof content === 'string' ? content : canonicalJson(content))
}
