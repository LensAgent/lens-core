import type { CapabilityDefinition } from '../../../../../packages/contracts/src/index.js'
import { canonicalJson, digestJson } from '../../shared/codec.js'
import type { ModelToolDefinition } from '../../../../../packages/contracts/src/index.js'
import type { AgentIr } from '../agent/ir.js'
import {
  freezeProviderRequest,
  type FrozenProviderRequest,
  type ModelHarnessProfile,
  type ProviderRequestValue
} from './model-profile.js'

export const MODEL_COMPILER_ID = 'lens-provider-request-compiler'
export const MODEL_COMPILER_VERSION = 1

export interface CompiledAgentModelRequest {
  readonly frozen: FrozenProviderRequest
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
  readonly settings: { readonly [key: string]: ProviderRequestValue }
  readonly catalogView?: Readonly<Record<string, unknown>>
}): CompiledAgentModelRequest {
  const instructionText = buildCapabilityInstructionText(input.definitions)
  const prompt = buildAgentPrompt(
    input.agentIr.units.map((unit) => ({ role: unit.role, text: unit.content })),
    input.definitions,
    input.catalogView
  )
  const tools = buildToolDescriptors(input.definitions)
  return Object.freeze({
    frozen: freezeProviderRequest({
      system: input.profile.systemPrompt.content,
      prompt,
      tools,
      profile: input.profile,
      reference: input.reference,
      settings: input.settings
    }),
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
    if (!definition.modelSurfaces.includes('callable_schema') || definition.inputSchema === undefined) return []
    return [{
      name: definition.id,
      description: definition.shortDescription,
      input_schema: structuredClone(definition.inputSchema) as unknown as ProviderRequestValue
    }]
  })
}
