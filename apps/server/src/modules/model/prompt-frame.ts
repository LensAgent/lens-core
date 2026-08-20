import { isModelReference, type ModelReference, type ModelToolDefinition, type ProviderRequestValue } from '../../../../../packages/contracts/src/index.js'
import { canonicalJson, digestJson } from '../../shared/codec.js'

export type PromptSegmentContainer = 'system' | 'messages' | 'tools'
export type PromptSegmentStability = 'stable' | 'dynamic' | 'unknown'

export interface PromptSegment {
  readonly type: string
  readonly container: PromptSegmentContainer
  readonly content: ProviderRequestValue
  readonly sourceDigest: string
  readonly stability: PromptSegmentStability
}

export interface PromptFrame {
  readonly modelReference: ModelReference
  readonly profileDigest: string
  readonly segments: readonly PromptSegment[]
  readonly digest: string
}

export interface MaterializedPromptFrame {
  readonly system: string
  readonly prompt: string
  readonly tools: readonly ModelToolDefinition[]
}

export function createPromptFrame(input: {
  readonly modelReference: string
  readonly profileDigest: string
  readonly segmentOrder: readonly string[]
  readonly segments: readonly PromptSegment[]
}): PromptFrame {
  if (!isModelReference(input.modelReference)) {
    throw new TypeError(`Invalid model reference: ${input.modelReference}`)
  }
  if (input.profileDigest.length === 0) throw new TypeError('PromptFrame requires a profile digest.')
  const order = new Map(input.segmentOrder.map((type, index) => [type, index]))
  const segments = input.segments.map((segment, index) => {
    validateSegment(segment, index)
    return { segment, index }
  }).sort((left, right) => {
    const leftOrder = order.get(left.segment.type) ?? Number.MAX_SAFE_INTEGER
    const rightOrder = order.get(right.segment.type) ?? Number.MAX_SAFE_INTEGER
    return leftOrder - rightOrder || left.index - right.index
  }).map((entry) => entry.segment)
  const digest = digestJson({
    version: 'prompt-frame-v1',
    model_reference: input.modelReference,
    profile_digest: input.profileDigest,
    segments
  })
  return freezeDeep({
    modelReference: input.modelReference,
    profileDigest: input.profileDigest,
    segments,
    digest
  })
}

export function materializePromptFrame(frame: PromptFrame): MaterializedPromptFrame {
  const system = frame.segments
    .filter((segment) => segment.container === 'system')
    .map((segment) => promptText(segment.content))
    .join('\n\n')
  const prompt = frame.segments
    .filter((segment) => segment.container === 'messages')
    .map((segment) => promptText(segment.content))
    .join('\n\n')
  const tools = frame.segments
    .filter((segment) => segment.container === 'tools')
    .flatMap((segment) => materializeTools(segment.content, segment.type))
  return Object.freeze({
    system,
    prompt,
    tools: Object.freeze(tools)
  })
}

function materializeTools(content: ProviderRequestValue, segmentType: string): readonly ModelToolDefinition[] {
  if (!Array.isArray(content)) throw new TypeError(`Prompt segment ${segmentType} must contain a tool list.`)
  return content.map((value, index) => {
    if (!isRecord(value)
      || typeof value.name !== 'string'
      || typeof value.description !== 'string'
      || value.input_schema === undefined) {
      throw new TypeError(`Prompt segment ${segmentType} contains an invalid tool at index ${index}.`)
    }
    return structuredClone(value) as unknown as ModelToolDefinition
  })
}

function promptText(content: ProviderRequestValue): string {
  return typeof content === 'string' ? content : canonicalJson(content)
}

function validateSegment(segment: PromptSegment, index: number): void {
  if (segment.type.length === 0 || segment.sourceDigest.length === 0) {
    throw new TypeError(`Prompt segment ${index + 1} requires a type and source digest.`)
  }
  const container: string = segment.container
  if (container !== 'system' && container !== 'messages' && container !== 'tools') {
    throw new TypeError(`Prompt segment ${index + 1} has an invalid container.`)
  }
  const stability: string = segment.stability
  if (stability !== 'stable' && stability !== 'dynamic' && stability !== 'unknown') {
    throw new TypeError(`Prompt segment ${index + 1} has invalid stability.`)
  }
}

function isRecord(value: unknown): value is Readonly<Record<string, ProviderRequestValue>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function freezeDeep<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value !== 'object' || value === null || seen.has(value)) return value
  seen.add(value)
  for (const child of Object.values(value as Readonly<Record<string, unknown>>)) freezeDeep(child, seen)
  return Object.freeze(value)
}
