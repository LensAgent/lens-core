import type { EffectScope, Json } from './domain.js'

export interface CapabilityDefinition {
  readonly id: string
  readonly title: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, Json>>
  readonly outputSchema?: Readonly<Record<string, Json>>
  readonly effect: EffectScope
  readonly adapterId: string
  readonly loadMode: 'eager' | 'deferred'
  readonly outputLimitBytes: number
  readonly defaultAssignment?: 'all_new_agents' | 'configured' | 'none'
  readonly kind?: 'tool' | 'command' | 'skill'
  readonly promptText?: string
}

export interface CapabilityInvocation {
  readonly callId: string
  readonly projectId: string
  readonly agentId: string | null
  readonly capabilityId: string
  readonly arguments: Json
  readonly workspacePaths: readonly string[]
  // Identifies the Workspace to the Executor, which keys its file history on
  // (workspace_id, call_id). Paths alone are not enough: they are mutable and multi-root.
  readonly workspaceId: string
  readonly fullAccess?: boolean
  readonly signal: AbortSignal
}

export interface CapabilityOutput {
  readonly content: Json
  readonly artifacts?: readonly ArtifactOutput[]
  readonly outcome?: 'success' | 'failed'
  readonly errorCode?: string
}

export interface ArtifactOutput {
  readonly name: string
  readonly mediaType: string
  readonly bytes: Uint8Array
}

export interface CapabilityAdapter {
  readonly id: string
  execute(invocation: CapabilityInvocation): Promise<CapabilityOutput>
}
