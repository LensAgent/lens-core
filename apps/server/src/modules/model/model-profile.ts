import {
  isModelReference,
  type ModelReference,
  type ModelToolDefinition,
  type StructuredModelOutput,
  type FrozenProviderRequestContract,
  type ProviderRequestValue
} from '../../../../../packages/contracts/src/index.js'
import { digestJson } from '../../shared/codec.js'
import { configuredModelForReference, type HarnessConfig } from '../config/schema.js'
import { materializePromptFrame, type PromptFrame } from './prompt-frame.js'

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

export interface ProgrammaticToolCallingPolicy {
  readonly enabledByDefault: boolean
  readonly maxToolCalls: number
  readonly schemaVersion: string
  readonly instruction: string
  readonly allowNested: false
  readonly allowCapabilitySearch: false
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
  readonly ptc: ProgrammaticToolCallingPolicy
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
  readonly structuredOutput?: StructuredModelOutput | null
  readonly maxOutputTokens?: number | null
  readonly ptc?: FrozenProgrammaticToolCalling
}

export interface FrozenProviderRequest extends Omit<FrozenProviderRequestContract, 'profile'> {
  readonly profile: ModelHarnessProfile
}

export interface FrozenModelInvocation extends Omit<FrozenProviderRequest, 'tools'> {
  readonly tools: readonly ModelToolDefinition[]
  readonly modelReference: ModelReference
  readonly promptFrame: PromptFrame
  readonly ptc: FrozenProgrammaticToolCalling
  readonly structuredOutput: StructuredModelOutput | null
  readonly maxOutputTokens: number | null
  readonly configDigest: string
  readonly digest: string
}

export interface FrozenProgrammaticToolCalling {
  readonly enabled: boolean
  readonly capabilityIds: readonly string[]
  readonly schemaVersion: string
  readonly maxToolCalls: number
  readonly allowNested: false
  readonly allowCapabilitySearch: false
  readonly instruction: string
  readonly digest: string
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
  ptc: {
    enabledByDefault: false,
    maxToolCalls: 32,
    schemaVersion: 'programmatic-tool-run-v1',
    instruction: 'Run bounded tool-heavy work through the hosted programmatic tool runtime. Use only the capability IDs frozen in this request.',
    allowNested: false,
    allowCapabilitySearch: false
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
  const configuredPtc = configured.ptc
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
    ptc: {
      enabledByDefault: configuredPtc?.enabledByDefault ?? GENERIC_MODEL_HARNESS_PROFILE.ptc.enabledByDefault,
      maxToolCalls: configuredPtc?.maxToolCalls ?? GENERIC_MODEL_HARNESS_PROFILE.ptc.maxToolCalls,
      schemaVersion: configuredPtc?.schemaVersion ?? GENERIC_MODEL_HARNESS_PROFILE.ptc.schemaVersion,
      instruction: configuredPtc?.instruction ?? GENERIC_MODEL_HARNESS_PROFILE.ptc.instruction,
      allowNested: false,
      allowCapabilitySearch: false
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
    ...(input.settings === undefined ? {} : { settings: input.settings }),
    ...(input.structuredOutput === undefined ? {} : { structuredOutput: input.structuredOutput }),
    ...(input.maxOutputTokens === undefined ? {} : { maxOutputTokens: input.maxOutputTokens }),
    ...(input.ptc === undefined ? {} : { ptc: input.ptc })
  })
  const requestFingerprint = digestJson(providerVisibleRequestDocument(request))
  return freezeDeep({ ...request, requestFingerprint }) as FrozenProviderRequest
}

export function providerVisibleRequestDocument(input: {
  readonly reference: ModelReference
  readonly system: string
  readonly prompt: ProviderRequestValue
  readonly tools: readonly { readonly [key: string]: ProviderRequestValue }[]
  readonly settings?: { readonly [key: string]: ProviderRequestValue }
  readonly structuredOutput?: StructuredModelOutput | null
  readonly maxOutputTokens?: number | null
  readonly ptc?: FrozenProgrammaticToolCalling
}): ProviderRequestValue {
  const providerOptions = input.settings?.provider_options
  const ptc = input.ptc
  return {
    version: 'provider-visible-request-v1',
    model_reference: input.reference,
    system: input.system,
    prompt: input.prompt,
    tools: input.tools,
    max_retries: 0,
    ...(providerOptions === undefined ? {} : { provider_options: providerOptions }),
    ...(input.maxOutputTokens === undefined || input.maxOutputTokens === null
      ? {} : { max_output_tokens: input.maxOutputTokens }),
    ...(input.structuredOutput === undefined || input.structuredOutput === null
      ? {} : { structured_output: input.structuredOutput }),
    ...(ptc?.enabled !== true ? {} : {
      hosted_programmatic_tool_calling: {
        capability_ids: ptc.capabilityIds,
        schema_version: ptc.schemaVersion,
        max_tool_calls: ptc.maxToolCalls,
        instruction: ptc.instruction
      }
    })
  } as unknown as ProviderRequestValue
}

export function freezeModelInvocation(input: {
  readonly promptFrame: PromptFrame
  readonly profile: ModelHarnessProfile
  readonly configDigest: string
  readonly settings?: { readonly [key: string]: ProviderRequestValue }
  readonly structuredOutput?: StructuredModelOutput | null
  readonly maxOutputTokens?: number | null
  readonly programmaticToolCallingSupported?: boolean
}): FrozenModelInvocation {
  if (input.configDigest.length === 0) throw new TypeError('FrozenModelInvocation requires a config digest.')
  const maxOutputTokens = input.maxOutputTokens ?? null
  if (maxOutputTokens !== null && (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens <= 0)) {
    throw new RangeError('FrozenModelInvocation maxOutputTokens must be a positive integer or null.')
  }
  const materialized = materializePromptFrame(input.promptFrame)
  const profileDigest = digestJson(input.profile)
  if (profileDigest !== input.promptFrame.profileDigest) {
    throw new TypeError('PromptFrame profile digest does not match the FrozenModelInvocation profile.')
  }
  const structuredOutput = input.structuredOutput ?? null
  const ptcCapabilityIds = materialized.tools
    .map((toolDefinition) => toolDefinition.name)
    .filter((name) => name !== 'programmatic_tool_run' && name !== 'capability_search')
  const ptcEnabled = input.programmaticToolCallingSupported === true
    && input.profile.ptc.enabledByDefault
    && materialized.tools.some((toolDefinition) => toolDefinition.name === 'programmatic_tool_run')
  const ptc = {
    enabled: ptcEnabled,
    capabilityIds: ptcEnabled ? ptcCapabilityIds : [],
    schemaVersion: input.profile.ptc.schemaVersion,
    maxToolCalls: input.profile.ptc.maxToolCalls,
    allowNested: false as const,
    allowCapabilitySearch: false as const,
    instruction: input.profile.ptc.instruction,
    digest: digestJson({
      version: 'frozen-programmatic-tool-calling-v1',
      enabled: ptcEnabled,
      capability_ids: ptcEnabled ? ptcCapabilityIds : [],
      schema_version: input.profile.ptc.schemaVersion,
      max_tool_calls: input.profile.ptc.maxToolCalls,
      allow_nested: false,
      allow_capability_search: false,
      instruction: input.profile.ptc.instruction
    })
  } satisfies FrozenProgrammaticToolCalling
  const providerRequest = freezeProviderRequest({
    system: materialized.system,
    prompt: materialized.prompt,
    tools: materialized.tools,
    profile: input.profile,
    reference: input.promptFrame.modelReference,
    ...(input.settings === undefined ? {} : { settings: input.settings }),
    structuredOutput,
    maxOutputTokens,
    ptc
  })
  const digest = digestJson({
    version: 'frozen-model-invocation-v1',
    model_reference: input.promptFrame.modelReference,
    prompt_frame_digest: input.promptFrame.digest,
    provider_request_fingerprint: providerRequest.requestFingerprint,
    structured_output: structuredOutput,
    max_output_tokens: maxOutputTokens,
    ptc,
    config_digest: input.configDigest
  })
  return freezeDeep({
    ...providerRequest,
    tools: materialized.tools,
    modelReference: input.promptFrame.modelReference,
    promptFrame: input.promptFrame,
    ptc,
    structuredOutput,
    maxOutputTokens,
    configDigest: input.configDigest,
    digest
  })
}

function assertModelReference(reference: string): asserts reference is ModelReference {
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
