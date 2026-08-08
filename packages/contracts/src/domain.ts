export type RunStatus =
  | 'READY'
  | 'RUNNING'
  | 'WAITING'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'
  | 'INTERRUPTED'

export type StepStatus =
  | 'MODEL_STREAMING'
  | 'WAITING_CALLS'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'
  | 'INTERRUPTED'

export type ModelAttemptStatus =
  | 'PREPARED'
  | 'STREAMING'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'
  | 'INTERRUPTED'

export type CallState =
  | 'WAITING_REVIEW'
  | 'WAITING_USER'
  | 'QUEUED'
  | 'EXECUTING'
  | 'COMPLETED'
  | 'YIELDED'

export type CallOutcome = 'success' | 'failed' | 'cancelled' | 'interrupted'
export type PolicyValue = 'read_only' | 'workspace_write' | 'external' | 'ask' | 'auto_approve'
export type EffectScope = 'read_only' | 'workspace_write' | 'external' | 'full'
export type ResourceAccess = 'read' | 'write' | 'exclusive'

export interface ResourceClaim {
  readonly key: string
  readonly access: ResourceAccess
}

export interface ConcurrencyAnalysis {
  readonly safe: boolean
  readonly claims: readonly ResourceClaim[]
  readonly reason: string
}

export interface TrustedIngress {
  readonly source: 'user'
  readonly clientId: string
  readonly clientKind: 'native' | 'browser'
  readonly correlationId: string
  readonly transport: 'http' | 'https'
  readonly remoteAddress: string
}

export interface ChangedEntityRef {
  readonly entity_type:
    | 'task'
    | 'agent'
    | 'session'
    | 'pending_message'
    | 'run'
    | 'step'
    | 'model_attempt'
    | 'partition'
    | 'call'
    | 'message'
    | 'context_item'
    | 'context_override'
    | 'result'
    | 'artifact'
    | 'capability_assignment'
    | 'loaded_capability'
  readonly entity_id: string
  readonly owner_id: string | null
  readonly read_route: string
  readonly revision: number | null
  readonly change: 'created' | 'updated' | 'deleted'
}

export interface ProviderNeutralPart {
  readonly part_id: string
  readonly type: 'text' | 'thinking' | 'tool_use'
  readonly text?: string
  readonly call_id?: string
  readonly provider_call_id?: string
  readonly capability_id?: string | null
  readonly arguments?: Readonly<Record<string, unknown>> | null
}

export interface Page<T> {
  readonly items: readonly T[]
  readonly next_cursor: string | null
  readonly collection_revision: string
}
