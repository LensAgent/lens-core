import { digest } from '../core/codec.js'
import { fail, type Json } from '../core/domain.js'
import type { HarnessConfig, ModelHarnessProfile } from '../config/schema.js'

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
  ptc: {
    enabledByDefault: false,
    maxToolCalls: 32,
    schemaVersion: 'programmatic-tool-run-v1',
    instruction: 'Run bounded tool-heavy work through the hosted programmatic tool runtime. Use only the capability IDs frozen in this request.'
  },
  effort: { allowed: ['none', 'minimal', 'low', 'medium', 'high'], default: 'medium' },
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
  const value = id === 'generic-v1' ? genericProfile : config.modelHarnessProfiles?.[id]
  if (value === undefined) fail('MODEL_PROFILE_NOT_FOUND', 503, `Model Harness Profile ${id} is not configured.`)
  if (!value.effort.allowed.includes(value.effort.default)) {
    fail('MODEL_PROFILE_INVALID', 503, `Model Harness Profile ${id} has an invalid default reasoning effort.`)
  }
  return { id, digest: digest(value as unknown as Json), value }
}

export function resolveReasoningEffort(profile: ResolvedProfile, configured: string | null): string {
  const effort = configured ?? profile.value.effort.default
  if (!profile.value.effort.allowed.includes(effort)) {
    fail('MODEL_EFFORT_UNSUPPORTED', 400, `Reasoning effort ${effort} is not supported by Model Harness Profile ${profile.id}.`)
  }
  return effort
}
