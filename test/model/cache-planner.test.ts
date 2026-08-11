import { describe, expect, it } from 'vitest'
import {
  findFirstPrefixDivergence,
  planProviderPromptCache,
  PROVIDER_VISIBLE_FINGERPRINT_VERSION,
  type CachePlannerPolicy,
  type ProviderVisibleSegment
} from '../../apps/server/src/modules/model/cache-planner.js'

const supported: CachePlannerPolicy = {
  enabled: true,
  cacheSupported: true,
  minimumEligiblePrefixTokens: 10,
  maximumBreakpoints: 2
}

function segment(
  segmentType: string,
  content: ProviderVisibleSegment['content'],
  tokenCount: number | null,
  overrides: Partial<ProviderVisibleSegment> = {}
): ProviderVisibleSegment {
  return {
    container: 'messages',
    segmentType,
    sourceVersion: `${segmentType}-v1`,
    content,
    tokenCount,
    cacheEligible: true,
    stability: 'stable',
    ...overrides
  }
}

describe('Provider Prompt Cache planner', () => {
  it('creates a metadata-only manifest and keeps the latest eligible breakpoints', () => {
    const plan = planProviderPromptCache([
      segment('system', 'secret system body', 10, { container: 'system' }),
      segment('capability_instructions', 'capability body', 8),
      segment('tool_schemas', { name: 'read_file', schema: { type: 'object' } }, 12, { container: 'tools' })
    ], supported)

    expect(plan.status).toBe('planned')
    expect(plan.breakpointOrdinals).toEqual([2, 3])
    expect(plan.prefixManifest.map((entry) => entry.cache_breakpoint)).toEqual([false, true, true])
    expect(plan.prefixManifest[2]?.prefix_digest).toBe(plan.providerVisibleFingerprint)
    expect(JSON.stringify(plan.prefixManifest)).not.toContain('secret system body')
    expect(plan.prefixManifest[0]).toMatchObject({
      fingerprint_version: PROVIDER_VISIBLE_FINGERPRINT_VERSION,
      segment_ordinal: 1,
      segment_type: 'system',
      source_version: 'system-v1',
      token_count: 10,
      cache_eligible: true,
      segment_stability: 'stable',
      prefix_barrier: false
    })
    expect(plan.fingerprintVersion).toBe(PROVIDER_VISIBLE_FINGERPRINT_VERSION)
  })

  it('keeps the provider-visible fingerprint independent of cache support and policy', () => {
    const segments = [segment('system', 'stable', 12, { container: 'system' })]
    const planned = planProviderPromptCache(segments, supported)
    const unsupported = planProviderPromptCache(segments, {
      enabled: true,
      cacheSupported: false,
      minimumEligiblePrefixTokens: 1000,
      maximumBreakpoints: 0
    })

    expect(unsupported.status).toBe('unsupported')
    expect(unsupported.breakpointOrdinals).toEqual([])
    expect(unsupported.providerVisibleFingerprint).toBe(planned.providerVisibleFingerprint)
    expect(unsupported.prefixManifest[0]?.digest).toBe(planned.prefixManifest[0]?.digest)
  })

  it('reports an explicit disable before Provider support', () => {
    const plan = planProviderPromptCache([
      segment('system', 'stable', 12, { container: 'system' })
    ], {
      enabled: false,
      cacheSupported: false,
      minimumEligiblePrefixTokens: 10,
      maximumBreakpoints: 4
    })

    expect(plan.status).toBe('disabled')
    expect(plan.breakpointOrdinals).toEqual([])
  })

  it('uses explicit Segment stability and never scans content to infer it', () => {
    const plan = planProviderPromptCache([
      segment('system', { timestamp: '2026-08-08T10:00:00Z' }, 10, { container: 'system' }),
      segment('runtime_environment', { timestamp: '2026-08-08T10:00:00Z' }, 5, {
        stability: 'dynamic'
      }),
      segment('effective_context', 'later context', 20)
    ], supported)

    expect(plan.status).toBe('planned')
    expect(plan.breakpointOrdinals).toEqual([1])
    expect(plan.prefixBarrier).toEqual({ segmentOrdinal: 2, stability: 'dynamic' })
    expect(plan.prefixReachable).toBe(true)
    expect(plan.prefixManifest[0]).toMatchObject({ cache_eligible: true, segment_stability: 'stable' })
    expect(plan.prefixManifest[1]).toMatchObject({
      cache_eligible: false, segment_stability: 'dynamic', prefix_barrier: true
    })
    expect(JSON.stringify(plan)).not.toContain('volatil')
  })

  it('reports indeterminate when a required stable prefix token count is unavailable', () => {
    const plan = planProviderPromptCache([
      segment('system', 'stable core', null, { container: 'system' })
    ], supported)

    expect(plan.status).toBe('indeterminate')
    expect(plan.breakpointOrdinals).toEqual([])
    expect(plan.diagnostics).toContainEqual(expect.objectContaining({ code: 'token_count_unavailable' }))
  })

  it('changes the provider-visible fingerprint when content or order changes', () => {
    const first = segment('system', 'one', 10, { container: 'system' })
    const second = segment('effective_context', 'two', 10)
    const original = planProviderPromptCache([first, second], supported)
    const reordered = planProviderPromptCache([second, first], supported)
    const changed = planProviderPromptCache([first, { ...second, content: 'three' }], supported)

    expect(reordered.providerVisibleFingerprint).not.toBe(original.providerVisibleFingerprint)
    expect(changed.providerVisibleFingerprint).not.toBe(original.providerVisibleFingerprint)
    expect(findFirstPrefixDivergence(original.prefixManifest, changed.prefixManifest)).toMatchObject({
      segmentOrdinal: 2,
      reason: 'content_changed',
      previousDigest: original.prefixManifest[1]?.digest,
      currentDigest: changed.prefixManifest[1]?.digest
    })
    expect(findFirstPrefixDivergence(original.prefixManifest, original.prefixManifest)).toBeNull()
  })
})
