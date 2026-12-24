import type { Json } from '../core/domain.js'
import type { RunAuthority } from '../contracts/authorization.js'

export type Row = Readonly<Record<string, unknown>>
export type Document = Readonly<Record<string, Json>>

/** A checked cleanup target, scoped to the Workspace bindings observed before network I/O. */
export interface ScopedCleanupIdentity {
  readonly stateId: string
  readonly workspaceBindings: Readonly<Record<string, string>>
}
export type CleanupIdentity = string | ScopedCleanupIdentity

export interface StorageMaintenanceOptions {
  readonly idleMs?: number
  /** Set to zero to drive maintenance explicitly, for deterministic tests. */
  readonly intervalMs?: number
  readonly batchRows?: number
  readonly now?: () => number
  readonly compress?: (bytes: Uint8Array) => Promise<Buffer>
}

export interface StorageCursor {
  field: number
  rowid: number
}

export interface StorageActivity {
  readonly time: number
  readonly generation: number
}

export interface PageOptions {
  readonly cursor?: string
  readonly limit: number
}

export interface AgentCreate {
  readonly taskId: string
  readonly sessionId: string
  readonly parentAgentId?: string
  readonly name: string
  readonly model: string
  readonly modelReasoningEffort: string
  readonly policyPreset: string
  readonly capabilities: Readonly<Record<string, string>>
  readonly loadedCapabilities: readonly string[]
}

export interface MessageIds {
  readonly messageId: string
  readonly pendingId: string
  readonly runId: string
  readonly contextId: string
  readonly turnGroupId: string
}

export interface IngressCommand {
  readonly clientId: string
  readonly key: string
  readonly operation: string
  readonly digest: string
  readonly authorization?: RunAuthority
}

export interface IdleCompactionCandidate {
  readonly projectId: string
  readonly agentId: string
  readonly settingsRevision: number
  readonly authorization: RunAuthority
}

export type AgentDelivery = {
  readonly agent_id: string
  readonly session_id: string
  readonly project_id: string
  readonly message_id: string
  readonly run_id: string
  readonly wake_requested: boolean
}
