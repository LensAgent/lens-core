import { canonicalJson, digestJson, utf8Length } from '../../shared/codec.js'
import type { TokenizerPort } from '../context/projection.js'
import { universalTelTokenizer } from '../context/universal-tel-tokenizer.js'
import { providerVisibleRequestDocument, type FrozenModelInvocation } from './model-profile.js'
import type { PromptSegment } from './prompt-frame.js'

export type PromptBudgetDecision = 'within_budget' | 'exceeds_budget' | 'unknown' | 'unbounded'

export interface PromptBudgetSegment {
  readonly segment_ordinal: number
  readonly type: string
  readonly container: PromptSegment['container']
  readonly expected_tokens: number | null
  readonly safe_tokens: number | null
  readonly byte_length: number
  readonly input_digest: string
}

export interface PromptFrameBudget {
  readonly version: 'prompt-frame-budget-v2'
  readonly frame_digest: string
  readonly invocation_digest: string
  readonly request_fingerprint: string
  readonly estimator_id: string
  readonly estimator_version: string
  readonly confidence: 'estimated' | 'verified' | 'unknown'
  readonly expected_input_tokens: number | null
  readonly safe_input_tokens: number | null
  readonly context_window_tokens: number | null
  readonly output_reserve_tokens: number
  readonly safety_margin_tokens: number
  readonly available_input_tokens: number | null
  readonly decision: PromptBudgetDecision
  readonly diagnostic: string
  readonly segments: readonly PromptBudgetSegment[]
  readonly input_digest: string
}

export function estimatePromptFrameBudget(input: {
  readonly invocation: FrozenModelInvocation
  readonly contextWindowTokens: number | null
  readonly outputReserveTokens: number
  readonly safetyMarginTokens: number
  readonly tokenizer?: TokenizerPort
}): PromptFrameBudget {
  const tokenizer = input.tokenizer ?? universalTelTokenizer
  const frame = input.invocation.promptFrame
  const segments: PromptBudgetSegment[] = []

  for (const [index, segment] of frame.segments.entries()) {
    const text = segmentText(segment)
    const estimate = tokenizer.estimateTokens(text)
    segments.push({
      segment_ordinal: index + 1,
      type: segment.type,
      container: segment.container,
      expected_tokens: estimate?.expected ?? null,
      safe_tokens: estimate?.safe ?? null,
      byte_length: utf8Length(text),
      input_digest: digestJson({
        segment_ordinal: index + 1,
        type: segment.type,
        container: segment.container,
        source_digest: segment.sourceDigest,
        text
      })
    })
  }

  const requestText = canonicalJson(providerVisibleRequestDocument(input.invocation))
  const requestEstimate = tokenizer.estimateTokens(requestText)
  const estimateAvailable = requestEstimate !== null
  const expectedInputTokens = requestEstimate?.expected ?? 0
  const safeInputTokens = requestEstimate?.safe ?? 0

  const expected = estimateAvailable ? expectedInputTokens : null
  const safe = estimateAvailable ? safeInputTokens : null
  const availableInputTokens = input.contextWindowTokens === null
    ? null
    : Math.max(0, input.contextWindowTokens - input.outputReserveTokens - input.safetyMarginTokens)
  const decision: PromptBudgetDecision = availableInputTokens === null
    ? estimateAvailable ? 'unbounded' : 'unknown'
    : !estimateAvailable
      ? 'unknown'
      : safeInputTokens <= availableInputTokens ? 'within_budget' : 'exceeds_budget'
  const confidence = !estimateAvailable
    ? 'unknown'
    : tokenizer.reliable === false ? 'estimated' : 'verified'
  const diagnostic = decision === 'within_budget'
    ? confidence === 'estimated' ? 'within_budget_estimated' : 'within_budget'
    : decision === 'exceeds_budget'
      ? 'requires_compaction'
      : decision === 'unbounded'
        ? 'context_window_unavailable'
        : 'token_estimate_unavailable'
  const inputDigest = digestJson({
    version: 'prompt-frame-budget-input-v2',
    frame_digest: frame.digest,
    invocation_digest: input.invocation.digest,
    request_fingerprint: input.invocation.requestFingerprint,
    context_window_tokens: input.contextWindowTokens,
    output_reserve_tokens: input.outputReserveTokens,
    safety_margin_tokens: input.safetyMarginTokens,
    estimator_id: tokenizer.id,
    estimator_version: tokenizer.version,
    request_text_digest: digestJson(requestText),
    request_byte_length: utf8Length(requestText),
    segments
  })
  return Object.freeze({
    version: 'prompt-frame-budget-v2' as const,
    frame_digest: frame.digest,
    invocation_digest: input.invocation.digest,
    request_fingerprint: input.invocation.requestFingerprint,
    estimator_id: tokenizer.id,
    estimator_version: tokenizer.version,
    confidence,
    expected_input_tokens: expected,
    safe_input_tokens: safe,
    context_window_tokens: input.contextWindowTokens,
    output_reserve_tokens: input.outputReserveTokens,
    safety_margin_tokens: input.safetyMarginTokens,
    available_input_tokens: availableInputTokens,
    decision,
    diagnostic,
    segments: Object.freeze(segments),
    input_digest: inputDigest
  })
}

function segmentText(segment: PromptSegment): string {
  return typeof segment.content === 'string'
    ? segment.content
    : canonicalJson(segment.content)
}
