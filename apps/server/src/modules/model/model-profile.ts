import {
  isModelReference,
  type FrozenProviderRequestContract,
  type ModelReference,
  type ProviderRequestValue
} from '../../../../../packages/contracts/src/index.js'
import { digestJson } from '../../shared/codec.js'
import { configuredModelForReference, type HarnessConfig } from '../config/schema.js'

export type { ProviderRequestValue } from '../../../../../packages/contracts/src/index.js'

export interface SystemPromptPolicy {
  readonly sourceVersion: string
  readonly content: string
  readonly container: 'system'
}

export interface ModelContextPolicy {
  readonly segmentOrder: readonly string[]
  readonly preserveProviderVisibleOrder: true
  readonly allowExternalTransforms: false
}

export interface ModelSemanticPolicy {
  readonly reasoningStateRoundTrip: 'required' | 'optional' | 'forbidden'
  readonly thinkingContinuation: 'required' | 'optional' | 'forbidden'
  readonly toolResultOrder: 'call_ordinal'
  readonly structuredOutput: 'supported' | 'unsupported'
  readonly toolDescriptionStyle: string
  readonly recoveryConstraints: {
    readonly partialResponseResume: 'forbidden'
    readonly preserveReasoningState: boolean
  }
}

export interface ModelEffortPolicy {
  readonly allowed: readonly string[]
  readonly default: string
}

export interface ModelCachePolicy {
  readonly enabledByDefault: boolean
  readonly minimumEligiblePrefixTokens: number
  readonly maximumBreakpoints: number
  readonly segmentStability: Readonly<Record<string, 'stable' | 'dynamic' | 'unknown'>>
}

export interface ModelHarnessProfile {
  readonly id: string
  readonly version: number
  readonly systemPrompt: SystemPromptPolicy
  readonly context: ModelContextPolicy
  readonly semantics: ModelSemanticPolicy
  readonly effort: ModelEffortPolicy
  readonly cache: ModelCachePolicy
}

export interface ModelHarnessProfileRule {
  readonly modelReference: string
  readonly profile: ModelHarnessProfile
}

export interface FreezeProviderRequestInput {
  readonly system: string
  readonly prompt: ProviderRequestValue
  readonly tools: readonly { readonly [key: string]: ProviderRequestValue }[]
  readonly profile: ModelHarnessProfile
  readonly reference: string
  readonly settings?: { readonly [key: string]: ProviderRequestValue }
}

export interface FrozenProviderRequest extends Omit<FrozenProviderRequestContract, 'profile'> {
  readonly profile: ModelHarnessProfile
}

export const GENERIC_MODEL_HARNESS_PROFILE: ModelHarnessProfile = freezeDeep({
  id: 'generic',
  version: 1,
  systemPrompt: {
    sourceVersion: 'generic-system-prompt-v1',
    content: 'You are an agent running in the Lens Harness. Follow the supplied instructions and use only the capabilities exposed in this request.',
    container: 'system'
  },
  context: {
    segmentOrder: [
      'stable_core',
      'stable_instructions',
      'capability_catalog',
      'capability_instructions',
      'tool_schemas',
      'runtime_environment',
      'effective_context',
      'pending_input'
    ],
    preserveProviderVisibleOrder: true,
    allowExternalTransforms: false
  },
  semantics: {
    reasoningStateRoundTrip: 'optional',
    thinkingContinuation: 'optional',
    toolResultOrder: 'call_ordinal',
    structuredOutput: 'supported',
    toolDescriptionStyle: 'concise',
    recoveryConstraints: {
      partialResponseResume: 'forbidden',
      preserveReasoningState: false
    }
  },
  effort: {
    allowed: ['low', 'medium', 'high'],
    default: 'medium'
  },
  cache: {
    enabledByDefault: true,
    minimumEligiblePrefixTokens: 1024,
    maximumBreakpoints: 4,
    segmentStability: {
      stable_core: 'stable',
      stable_instructions: 'stable',
      capability_catalog: 'dynamic',
      capability_instructions: 'dynamic',
      tool_schemas: 'dynamic',
      runtime_environment: 'dynamic',
      effective_context: 'dynamic',
      pending_input: 'dynamic'
    }
  }
})

const GENERIC_RULE: ModelHarnessProfileRule = freezeDeep({
  modelReference: '*',
  profile: GENERIC_MODEL_HARNESS_PROFILE
})

export function resolveModelHarnessProfile(
  reference: string,
  rules: readonly ModelHarnessProfileRule[] = []
): ModelHarnessProfile {
  assertModelReference(reference)
  for (const rule of rules) assertModelReferencePattern(rule.modelReference)
  const matchingRules = rules
    .filter((rule) => modelReferenceMatches(rule.modelReference, reference))
  const matching = (matchingRules.length > 0 ? matchingRules : [GENERIC_RULE])
    .map((rule) => ({
      rule,
      specificity: modelReferenceSpecificity(rule.modelReference, reference),
      digest: digestJson(rule.profile)
    }))
    .sort((left, right) => right.specificity - left.specificity
      || compareCodePoint(left.rule.profile.id, right.rule.profile.id)
      || right.rule.profile.version - left.rule.profile.version
      || compareCodePoint(left.digest, right.digest))

  const resolved = matching[0]?.rule.profile ?? GENERIC_MODEL_HARNESS_PROFILE
  return freezeDeep(structuredClone(resolved))
}

export function resolveConfiguredModelHarnessProfile(
  config: Readonly<HarnessConfig>,
  reference: string
): ModelHarnessProfile {
  assertModelReference(reference)
  const modelConfig = configuredModelForReference(config, reference)
  if (modelConfig === undefined) throw new TypeError(`Unknown Model Reference: ${reference}`)
  const profileId = modelConfig.harnessProfile
  if (profileId === undefined) return resolveModelHarnessProfile(reference)
  const configured = config.modelHarnessProfiles?.[profileId]
  if (configured === undefined) throw new TypeError(`Unknown Model Harness Profile: ${profileId}`)
  return freezeDeep<ModelHarnessProfile>({
    id: profileId,
    version: configured.version,
    systemPrompt: {
      sourceVersion: configured.systemPrompt.sourceVersion,
      content: configured.systemPrompt.content,
      container: 'system'
    },
    context: {
      segmentOrder: [...configured.context.segmentOrder],
      preserveProviderVisibleOrder: true,
      allowExternalTransforms: false
    },
    semantics: {
      reasoningStateRoundTrip: configured.semantics.reasoningStateRoundTrip,
      thinkingContinuation: configured.semantics.thinkingContinuation,
      toolResultOrder: 'call_ordinal',
      structuredOutput: configured.semantics.structuredOutput,
      toolDescriptionStyle: configured.semantics.toolDescriptionStyle,
      recoveryConstraints: {
        partialResponseResume: 'forbidden',
        preserveReasoningState: configured.semantics.recoveryConstraints.preserveReasoningState
      }
    },
    effort: {
      allowed: [...configured.effort.allowed],
      default: configured.effort.default
    },
    cache: {
      enabledByDefault: configured.cache.enabledByDefault,
      minimumEligiblePrefixTokens: configured.cache.minimumEligiblePrefixTokens,
      maximumBreakpoints: configured.cache.maximumBreakpoints,
      segmentStability: { ...configured.cache.segmentStability }
    }
  })
}

export function freezeProviderRequest(input: FreezeProviderRequestInput): FrozenProviderRequest {
  assertModelReference(input.reference)
  const request = structuredClone({
    system: input.system,
    prompt: input.prompt,
    tools: input.tools,
    profile: input.profile,
    reference: input.reference,
    ...(input.settings === undefined ? {} : { settings: input.settings })
  })
  const requestFingerprint = digestJson(request)
  return freezeDeep({ ...request, requestFingerprint }) as FrozenProviderRequest
}

function assertModelReference(reference: string): void {
  if (!isModelReference(reference)) {
    throw new TypeError(`Invalid model reference: ${reference}`)
  }
}

function assertModelReferencePattern(pattern: string): void {
  if (pattern === '*') return
  if (/^[a-z0-9][a-z0-9._-]{0,127}\/\*$/u.test(pattern)) return
  assertModelReference(pattern)
}

function modelReferenceMatches(pattern: string, reference: string): boolean {
  if (pattern === '*') return true
  if (pattern.endsWith('/*')) return reference.startsWith(pattern.slice(0, -1))
  return pattern === reference
}

function modelReferenceSpecificity(pattern: string, reference: string): number {
  if (pattern === reference) return 2
  if (pattern.endsWith('/*')) return 1
  return 0
}

function compareCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function freezeDeep<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value !== 'object' || value === null || seen.has(value)) return value
  seen.add(value)
  for (const key of Reflect.ownKeys(value)) {
    freezeDeep((value as Record<PropertyKey, unknown>)[key], seen)
  }
  return Object.freeze(value)
}
