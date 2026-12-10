import { ownEntry } from '../config/lookup.js'
import { digest } from '../core/codec.js'
import { fail, type Json } from '../core/domain.js'
import type { HarnessConfig, ModelHarnessProfile } from '../config/schema.js'

export const googleReasoningLevels = ['provider-default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const
export type GoogleReasoningLevel = typeof googleReasoningLevels[number]

export function isGoogleReasoningLevel(value: string): value is GoogleReasoningLevel {
  return (googleReasoningLevels as readonly string[]).includes(value)
}

const genericProfile: ModelHarnessProfile = {
  version: 1,
  systemPrompt: {
    sourceVersion: 'lens-agent-v1',
    content: 'You are a Lens Agent. Complete the user goal and use only the supplied capabilities.',
    container: 'system'
  },
  context: {
    segmentOrder: ['system', 'context', 'tools'],
    preserveProviderVisibleOrder: true,
    allowExternalTransforms: false
  },
  semantics: {
    reasoningStateRoundTrip: 'optional',
    thinkingContinuation: 'optional',
    toolResultOrder: 'call_ordinal',
    structuredOutput: 'supported',
    toolDescriptionStyle: 'plain',
    recoveryConstraints: { partialResponseResume: 'forbidden', preserveReasoningState: false }
  },
  cache: {
    enabledByDefault: false,
    minimumEligiblePrefixTokens: 1024,
    maximumBreakpoints: 4,
    segmentStability: { system: 'stable', context: 'dynamic', tools: 'stable' }
  }
}

export interface ResolvedProfile {
  readonly id: string
  readonly digest: string
  readonly value: ModelHarnessProfile
}

export function resolveProfile(config: HarnessConfig, id = 'generic-v1'): ResolvedProfile {
  const value = id === 'generic-v1' ? genericProfile : ownEntry(config.modelHarnessProfiles, id)
  if (value === undefined) fail('MODEL_PROFILE_NOT_FOUND', 503, `Model Harness Profile ${id} is not configured.`)
  return { id, digest: digest(value as unknown as Json), value }
}

export function modelReasoningEfforts(config: HarnessConfig, reference: string): readonly string[] {
  const slash = reference.indexOf('/')
  const provider = ownEntry(config.providers, reference.slice(0, slash))
  const model = ownEntry(provider?.models, reference.slice(slash + 1))
  if (provider === undefined || model === undefined) fail('MODEL_NOT_FOUND', 404, `Model ${reference} is not configured.`)
  return model.reasoningEfforts ?? provider.reasoningEfforts ?? []
}

export function resolveReasoningEffort(config: HarnessConfig, reference: string, configured: string | null): string {
  if (configured === null || !modelReasoningEfforts(config, reference).includes(configured)) {
    fail('MODEL_EFFORT_UNSUPPORTED', 400, `Reasoning effort ${configured ?? '(not selected)'} is not in the configured reasoningEfforts for ${reference}.`)
  }
  return configured
}
