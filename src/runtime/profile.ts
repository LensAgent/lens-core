import { digest } from '../core/codec.js'
import { fail, type Json } from '../core/domain.js'
import type { HarnessConfig, ModelHarnessProfile } from '../config/schema.js'
import { AGENT_SYSTEM_PROMPT } from './agent-prompt.js'

const genericProfile: ModelHarnessProfile = {
  version: 1,
  systemPrompt: {
    // Bumped with the content, because `sourceVersion` is how a recorded ModelAttempt says which prompt
    // produced it. The digest would change anyway; the name is what a reader can interpret.
    sourceVersion: 'lens-agent-v2',
    content: AGENT_SYSTEM_PROMPT,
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
  /**
   * The prompt text, resolved once.
   *
   * `systemPrompt.content` is optional in the schema because a profile may name a file instead, and the
   * config layer inlines that on load. Every caller wants the text and none of them should have to prove it
   * exists, so the guarantee is made here rather than at each of the three call sites.
   */
  readonly systemPrompt: string
}

export function resolveProfile(config: HarnessConfig, id = 'generic-v1'): ResolvedProfile {
  const value = id === 'generic-v1' ? genericProfile : config.modelHarnessProfiles?.[id]
  if (value === undefined) fail('MODEL_PROFILE_NOT_FOUND', 503, `Model Harness Profile ${id} is not configured.`)
  // Absent means the config layer accepted a `path` and failed to inline it, which is a bug rather than a
  // configuration mistake -- but an Agent running with no instructions at all is worth refusing over.
  if (value.systemPrompt.content === undefined || value.systemPrompt.content.length === 0) {
    fail('MODEL_PROFILE_INVALID', 503, `Model Harness Profile ${id} has no system prompt content.`)
  }
  return { id, digest: digest(value as unknown as Json), value, systemPrompt: value.systemPrompt.content }
}

export function modelReasoningEfforts(config: HarnessConfig, reference: string): readonly string[] {
  const slash = reference.indexOf('/')
  const provider = config.providers[reference.slice(0, slash)]
  const model = provider?.models[reference.slice(slash + 1)]
  if (provider === undefined || model === undefined) fail('MODEL_NOT_FOUND', 404, `Model ${reference} is not configured.`)
  return model.reasoningEfforts ?? provider.reasoningEfforts ?? []
}

export function resolveReasoningEffort(config: HarnessConfig, reference: string, configured: string | null): string {
  if (configured === null || !modelReasoningEfforts(config, reference).includes(configured)) {
    fail('MODEL_EFFORT_UNSUPPORTED', 400, `Reasoning effort ${configured ?? '(not selected)'} is not in the configured reasoningEfforts for ${reference}.`)
  }
  return configured
}
