import type { TSchema } from '@sinclair/typebox'
import type { EffectScope } from './domain.js'
import type { ErrorCode } from './errors.js'

export type CapabilityKind = 'command' | 'function' | 'tool' | 'mcp' | 'skill' | 'lsp'
export type ModelSurface = 'callable_schema' | 'prompt_instruction'

export interface CapabilityDefinition {
  readonly id: string
  readonly version: string
  readonly name: string
  readonly kind: CapabilityKind
  readonly shortDescription: string
  readonly searchHints: readonly string[]
  readonly loadMode: 'eager' | 'deferred'
  readonly modelSurfaces: readonly ModelSurface[]
  readonly inputSchema?: TSchema
  readonly outputSchema?: TSchema
  readonly inputSchemaDialect?: 'typebox' | 'json_schema'
  readonly promptText?: string
  readonly adapterId: string
  readonly staticEffectScope?: EffectScope
  readonly effectAnalyzerId?: string
  readonly concurrencyAnalyzerId?: string
  readonly resultNormalizerId?: string
  readonly defaultAssignment?: 'all_new_agents' | 'configured' | 'none'
  readonly timeoutMs: number
  readonly outputLimitBytes: number
}

export interface CapabilityCatalogEntry {
  readonly capability_id: string
  readonly kind: CapabilityKind
  readonly name: string
  readonly short_description: string
  readonly search_hints: readonly string[]
  readonly load_mode: 'eager' | 'deferred'
  readonly model_surfaces: readonly ModelSurface[]
  readonly definition_version: string
  readonly definition_digest: string
}

export interface AdapterInput {
  readonly callId: string
  readonly capability: CapabilityDefinition
  readonly arguments: Readonly<Record<string, unknown>>
  readonly agentId: string | null
  /** Ordered physical folders owned by the Agent's Workspace. */
  readonly workspacePaths: readonly string[]
  /** True only when the persisted Policy explicitly grants full filesystem access. */
  readonly fullAccess?: boolean
  readonly continuation?: Readonly<Record<string, unknown>>
}

export interface ArtifactCandidate {
  readonly name: string
  readonly mediaType: string
  readonly bytes: Uint8Array
}

export interface AdapterOutput {
  readonly outcome?: 'success' | 'failed'
  readonly errorCode?: ErrorCode
  readonly text?: string
  readonly structured?: unknown
  readonly artifacts?: readonly ArtifactCandidate[]
  readonly truncated?: boolean
  readonly waitForUser?: {
    readonly prompt: Readonly<Record<string, unknown>>
    readonly continuation?: Readonly<Record<string, unknown>>
  }
}

export interface CapabilityAdapter {
  execute(input: AdapterInput, signal: AbortSignal): Promise<AdapterOutput>
}
