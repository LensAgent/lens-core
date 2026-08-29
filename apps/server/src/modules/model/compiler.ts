import { isModelReference, type CapabilityDefinition, type ModelReference } from '../../../../../packages/contracts/src/index.js'
import { canonicalJson, digestJson } from '../../shared/codec.js'
import type { ModelToolDefinition } from '../../../../../packages/contracts/src/index.js'
import type { AgentIr } from '../agent/ir.js'
import {
  freezeModelInvocation,
  type FrozenModelInvocation,
  type ModelHarnessProfile,
  type ProviderRequestValue
} from './model-profile.js'
import { createPromptFrame, materializePromptFrame, type PromptFrame, type PromptSegment } from './prompt-frame.js'

export const MODEL_COMPILER_ID = 'lens-provider-request-compiler'
export const MODEL_COMPILER_VERSION = 1

export interface CompiledAgentModelRequest {
  readonly frozen: FrozenModelInvocation
  readonly promptFrame: PromptFrame
  readonly prompt: string
  readonly tools: readonly ModelToolDefinition[]
  readonly instructionText: string | null
  readonly schemaManifestDigest: string
  readonly toolOrderDigest: string
  readonly agentIrDigest: string
  readonly catalogViewDigest: string | null
}

export function compileAgentModelRequest(input: {
  readonly agentIr: AgentIr
  readonly definitions: readonly CapabilityDefinition[]
  readonly profile: ModelHarnessProfile
  readonly reference: string
  readonly configDigest: string
  readonly settings: { readonly [key: string]: ProviderRequestValue }
  readonly programmaticToolCallingSupported?: boolean
  readonly catalogView?: Readonly<Record<string, unknown>>
}): CompiledAgentModelRequest {
  if (!isModelReference(input.reference)) throw new TypeError(`Invalid model reference: ${input.reference}`)
  const instructionText = buildCapabilityInstructionText(input.definitions)
  const promptFrame = buildAgentPromptFrame({
    agentIr: input.agentIr,
    definitions: input.definitions,
    profile: input.profile,
    reference: input.reference,
    ...(input.programmaticToolCallingSupported === undefined
      ? {} : { programmaticToolCallingSupported: input.programmaticToolCallingSupported }),
    ...(input.catalogView === undefined ? {} : { catalogView: input.catalogView })
  })
  const materialized = materializePromptFrame(promptFrame)
  const prompt = materialized.prompt
  const tools = materialized.tools
  return Object.freeze({
    frozen: freezeModelInvocation({
      promptFrame,
      profile: input.profile,
      configDigest: input.configDigest,
      settings: input.settings,
      ...(input.programmaticToolCallingSupported === undefined
        ? {} : { programmaticToolCallingSupported: input.programmaticToolCallingSupported })
    }),
    promptFrame,
    prompt,
    tools,
    instructionText,
    schemaManifestDigest: digestJson(input.definitions.map((definition) => ({
      capability_id: definition.id,
      definition_version: definition.version,
      definition_digest: digestJson(definition)
    }))),
    toolOrderDigest: digestJson(input.definitions.map((definition) => definition.id)),
    agentIrDigest: input.agentIr.digest,
    catalogViewDigest: input.catalogView === undefined ? null : digestJson(input.catalogView)
  })
}

export function buildAgentPromptFrame(input: {
  readonly agentIr: AgentIr
  readonly definitions: readonly CapabilityDefinition[]
  readonly profile: ModelHarnessProfile
  readonly reference: ModelReference
  readonly programmaticToolCallingSupported?: boolean
  readonly catalogView?: Readonly<Record<string, unknown>>
}): PromptFrame {
  const segments: PromptSegment[] = [{
    type: 'stable_core',
    container: 'system',
    content: input.profile.systemPrompt.content,
    sourceDigest: digestJson({
      source_version: input.profile.systemPrompt.sourceVersion,
      content: input.profile.systemPrompt.content
    }),
    stability: profileSegmentStability(input.profile, 'stable_core')
  }]
  if (input.catalogView !== undefined) {
    segments.push({
      type: 'capability_catalog',
      container: 'messages',
      content: `SYSTEM: [Capability Catalog]\n${canonicalJson(input.catalogView)}`,
      sourceDigest: digestJson(input.catalogView),
      stability: profileSegmentStability(input.profile, 'capability_catalog')
    })
  }
  const instructions = buildCapabilityInstructionText(input.definitions)
  if (instructions !== null) {
    segments.push({
      type: 'capability_instructions',
      container: 'messages',
      content: `SYSTEM: [Capability Instructions]\n${instructions}`,
      sourceDigest: digestJson({ version: 'capability-instructions-v1', instructions }),
      stability: profileSegmentStability(input.profile, 'capability_instructions')
    })
  }
  const hasProgrammaticToolRun = input.definitions.some(
    (definition) => definition.id === 'programmatic_tool_run'
  )
  const tools = [
    ...buildToolDescriptors(input.definitions),
    ...(hasProgrammaticToolRun
      && input.programmaticToolCallingSupported === true
      && input.profile.ptc.enabledByDefault
      ? [buildProgrammaticToolRunDescriptor(input.profile)]
      : [])
  ]
  if (tools.length > 0) {
    segments.push({
      type: 'tool_schemas',
      container: 'tools',
      content: tools,
      sourceDigest: digestJson({
        version: 'attempt-schema-manifest-v1',
        tools
      }),
      stability: profileSegmentStability(input.profile, 'tool_schemas')
    })
  }
  input.agentIr.units.forEach((unit, index) => {
    const isPendingInput = index === input.agentIr.units.length - 1
    segments.push({
      type: isPendingInput ? 'pending_input' : 'effective_context',
      container: 'messages',
      content: `${unit.role.toUpperCase()}: ${unit.content}`,
      sourceDigest: digestJson({
        agent_ir_unit_digest: unit.digest,
        context_source_output_digest: input.agentIr.digest
      }),
      stability: profileSegmentStability(input.profile, isPendingInput ? 'pending_input' : 'effective_context')
    })
  })
  return createPromptFrame({
    modelReference: input.reference,
    profileDigest: digestJson(input.profile),
    segmentOrder: input.profile.context.segmentOrder,
    segments
  })
}

export function buildAgentPrompt(
  messages: readonly { readonly role: string; readonly text: string }[],
  definitions: readonly CapabilityDefinition[] = [],
  catalogView?: Readonly<Record<string, unknown>>
): string {
  const segments: string[] = []
  if (catalogView !== undefined) {
    segments.push('SYSTEM: [Capability Catalog]')
    segments.push(canonicalJson(catalogView))
  }
  const instructions = buildCapabilityInstructionText(definitions)
  if (instructions !== null) {
    segments.push('SYSTEM: [Capability Instructions]')
    segments.push(instructions)
  }
  segments.push(...messages.map((message) => `${message.role.toUpperCase()}: ${message.text}`))
  return segments.join('\n\n')
}

function profileSegmentStability(profile: ModelHarnessProfile, segmentType: string): 'stable' | 'dynamic' | 'unknown' {
  return profile.cache.segmentStability[segmentType] ?? 'unknown'
}

export function buildCapabilityInstructionText(definitions: readonly CapabilityDefinition[]): string | null {
  const instructions = definitions
    .filter((definition) => definition.modelSurfaces.includes('prompt_instruction')
      && definition.promptText !== undefined)
    .map((definition) => `${definition.name} (${definition.id}):\n${definition.promptText}`)
  return instructions.length === 0 ? null : instructions.join('\n\n')
}

export function buildToolDescriptors(
  definitions: readonly CapabilityDefinition[]
): readonly ModelToolDefinition[] {
  return definitions.flatMap((definition) => {
    if (definition.id === 'programmatic_tool_run'
      || !definition.modelSurfaces.includes('callable_schema')
      || definition.inputSchema === undefined) return []
    return [{
      name: definition.id,
      description: definition.shortDescription,
      input_schema: structuredClone(definition.inputSchema) as unknown as ProviderRequestValue,
      ...(definition.outputSchema === undefined ? {} : {
        output_schema: structuredClone(definition.outputSchema) as unknown as ProviderRequestValue
      })
    }]
  })
}

function buildProgrammaticToolRunDescriptor(
  profile: ModelHarnessProfile
): ModelToolDefinition {
  return {
    name: 'programmatic_tool_run',
    description: profile.ptc.instruction,
    input_schema: {
      type: 'object',
      properties: {
        program: {
          type: 'string',
          minLength: 1,
          description: 'Provider-hosted program using the frozen capability bridge.'
        },
        capabilityIds: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          uniqueItems: true,
          maxItems: profile.ptc.maxToolCalls,
          description: 'Capability IDs available to this program.'
        }
      },
      required: ['program', 'capabilityIds'],
      additionalProperties: false
    }
  }
}
