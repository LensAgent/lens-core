import type { EffectScope, Json } from './domain.js'
import type { RunAuthority } from './authorization.js'

export interface CapabilityDefinition {
  readonly id: string
  readonly title: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, Json>>
  /** Validates successful content.structured_content before capture and projection. */
  readonly outputSchema?: Readonly<Record<string, Json>>
  readonly effect: EffectScope
  readonly adapterId: string
  readonly loadMode: 'eager' | 'deferred'
  /** Adapter metadata, not a universal byte cap; concrete adapters enforce their own limits. */
  readonly outputLimitBytes: number
  readonly defaultAssignment?: 'all_new_agents' | 'configured' | 'none'
  readonly kind?: 'tool' | 'slash_command' | 'skill'
  readonly promptText?: string
}

export interface CapabilityInvocation {
  readonly callId: string
  readonly agentInitiated?: boolean
  readonly terminalId?: string
  readonly archivedTerminal?: TerminalRecord
  readonly terminalObserver?: boolean
  readonly runId?: string
  readonly authorization?: RunAuthority
  readonly taskId?: string
  readonly projectId: string
  readonly agentId: string | null
  readonly capabilityId: string
  readonly arguments: Json
  readonly continuation?: { readonly prompt?: Json; readonly answer?: Json }
  readonly workspacePaths: readonly string[]
  // Identifies the Workspace to the Executor, which keys its file history on
  // (workspace_id, call_id). Paths alone are not enough: they are mutable and multi-root.
  readonly workspaceId: string
  readonly fullAccess?: boolean
  readonly signal: AbortSignal
}

export type CaptureStatus = 'complete' | 'partial' | 'unknown'

export interface CapabilityOutput {
  readonly terminalRecords?: readonly TerminalRecord[]
  readonly acknowledgeTerminal?: () => Promise<void>
  /** Adapter-owned framing, consumed by the Registry before persistence or presentation. */
  readonly contentFormat?: 'structured'
  readonly capture?: CaptureStatus
  readonly content: Json
  readonly artifacts?: readonly ArtifactOutput[]
  readonly artifactReferences?: readonly string[]
  readonly outcome?: 'success' | 'failed'
  readonly errorCode?: string
}

export interface TerminalEvent {
  readonly index: number
  readonly offset: number
  readonly source: 'stdout' | 'stderr' | 'pty' | 'resize'
  readonly data: Uint8Array
  readonly columns: number
  readonly rows: number
}

export interface TerminalPage {
  readonly terminal_id: string
  readonly launch_call_id: string
  readonly state: string
  readonly running: boolean
  readonly stdin_open: boolean
  readonly tty: boolean
  readonly exit_code: number
  readonly signal: string
  readonly duration_ms: number
  readonly columns: number
  readonly rows: number
  readonly total_bytes: number
  readonly unread_offset: number
  readonly read_ranges?: readonly { start: number; end: number }[]
  readonly over_limit: boolean
  readonly revision: number
  readonly offset: number
  readonly next_offset: number
  readonly next_event_index: number
  readonly has_more: boolean
  readonly events: readonly TerminalEvent[]
}

export interface TerminalRecord {
  readonly launchCallId: string
  readonly terminalId: string
  read(offset: number, index: number, signal: AbortSignal, revision?: number): Promise<TerminalPage>
  readonly acknowledge?: (offset: number, end: number) => Promise<void>
  release?(end: number, signal: AbortSignal): Promise<void>
}

export interface ArtifactOutput {
  readonly name: string
  readonly mediaType: string
  readonly bytes: Uint8Array
}

/** Non-PTC Result view shared by automatic Yield and manual Include. */
export type ResultEnvelope = {
  readonly result_id: string
  readonly call_id: string
  readonly outcome: string
  readonly outcome_unknown: boolean
  readonly error_code: string | null
  readonly error_message: string | null
  readonly content: Json
  readonly artifacts: readonly string[]
  // True means this view is shortened. Referenced Artifacts retain the body received by Core.
  readonly truncated: boolean
  readonly payload: { readonly capture: CaptureStatus; readonly stored: 'full' | 'unknown'; readonly view: 'full' | 'preview' }
}

export interface CapabilityAdapter {
  readonly id: string
  execute(invocation: CapabilityInvocation): Promise<CapabilityOutput>
}
