export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json }

export type RunState = 'READY' | 'RUNNING' | 'WAITING' | 'TERMINAL'
export type StepState = 'RUNNING' | 'WAITING' | 'TERMINAL'
export type AttemptState = 'PREPARED' | 'RUNNING' | 'TERMINAL'
export type CallState = 'WAITING' | 'QUEUED' | 'RUNNING' | 'TERMINAL'
export type Outcome = 'success' | 'failed' | 'cancelled' | 'interrupted'
export type WaitReason = 'user_input' | 'policy_review'
export type Policy = 'read_only' | 'workspace_write' | 'external' | 'ask' | 'auto_approve' | 'full_access'
export type EffectScope = 'read_only' | 'workspace_write' | 'external' | 'full'

export interface TrustedIngress {
  readonly source: 'user'
  readonly clientId: string
  readonly transport: 'http' | 'https'
  readonly correlationId: string
}

export interface EntityRef {
  readonly type: string
  readonly id: string
}

export interface ChangeSet {
  readonly projectId: string
  readonly stateRevision: number
  readonly changes: readonly EntityRef[]
}

export interface Page<T> {
  readonly items: readonly T[]
  readonly nextCursor: string | null
  readonly collectionRevision: number
}

export interface RuntimeEvent {
  readonly id: string
  readonly projectId: string
  readonly stateRevision: number
  readonly metadataRevision: number
  readonly type: 'stream.delta' | 'entity.changed' | 'attention.required' | 'config.changed' | 'runtime.notice' | 'snapshot.required'
  readonly payload: Json
  readonly occurredAt: string
}
