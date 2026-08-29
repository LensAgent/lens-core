export type RunState =
  | 'READY'
  | 'RUNNING'
  | 'WAITING'
  | 'TERMINAL'

export type RunOutcome = 'success' | 'failed' | 'cancelled' | 'interrupted' | null

export type StepState =
  | 'RUNNING'
  | 'WAITING'
  | 'TERMINAL'

export type StepOutcome = RunOutcome

export type ModelAttemptState =
  | 'PREPARED'
  | 'RUNNING'
  | 'TERMINAL'

export type ModelAttemptOutcome = RunOutcome

export type CallState =
  | 'WAITING'
  | 'QUEUED'
  | 'RUNNING'
  | 'TERMINAL'

export type CallWaitReason = 'user_input' | 'policy_review' | null
export type CallOutcome = RunOutcome

/** @deprecated Use RunState. The alias remains for adapter/source compatibility. */
export type RunStatus = RunState
/** @deprecated Use StepState. The alias remains for adapter/source compatibility. */
export type StepStatus = StepState
/** @deprecated Use ModelAttemptState. The alias remains for adapter/source compatibility. */
export type ModelAttemptStatus = ModelAttemptState
export type PolicyValue = 'read_only' | 'workspace_write' | 'external' | 'ask' | 'auto_approve' | 'full_access'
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
    | 'project'
    | 'workspace'
    | 'task'
    | 'agent'
    | 'session'
    | 'turn_group'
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
  readonly project_id?: string
  readonly task_id?: string
  readonly session_id?: string
  readonly agent_id?: string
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
