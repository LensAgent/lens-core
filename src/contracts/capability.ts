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
  readonly fullAccess?: boolean
  readonly signal: AbortSignal
}

export interface CapabilityOutput {
  readonly content: Json
  readonly artifacts?: readonly ArtifactOutput[]
  readonly outcome?: 'success' | 'failed'
  readonly errorCode?: string
  // Pre-Call file state for revert. Not Result content: never visible to the model and not
  // subject to outputLimitBytes. Populated by write_file and edit_file only -- see
  // docs/architecture/harness-level3/09-file-snapshot-storage-decision.md section 1.
  readonly fileSnapshots?: readonly FileSnapshotOutput[]
}

export interface ArtifactOutput {
  readonly name: string
  readonly mediaType: string
  readonly bytes: Uint8Array
}

export interface FileSnapshotOutput {
  readonly relativePath: string
  readonly existedBefore: boolean
  // Opaque patch (see runtime/textdiff.ts) that reconstructs the pre-Call content when applied to
  // the file's current (post-Call) content. Present only when existedBefore is true.
  readonly patch?: string
}

export interface CapabilityAdapter {
  readonly id: string
  execute(invocation: CapabilityInvocation): Promise<CapabilityOutput>
}
