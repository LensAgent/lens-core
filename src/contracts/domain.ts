import type { RunAuthority } from './authorization.js'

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
  readonly strongTrust: boolean
  readonly source: 'user'
  readonly clientId: string
  readonly transport: 'http' | 'https'
  readonly correlationId: string
  readonly authorization?: RunAuthority
}

export interface EntityRef {
  readonly type: string
  readonly id: string
}

/**
 * 07 `ChangedEntityRef`, plus the internal `type`/`id` the publisher already used. A subscriber
 * needs `read_route` to know what to re-read and `owner_id` to refresh the owning view.
 */
export interface ChangedEntity extends EntityRef {
  readonly entity_type: string
  readonly entity_id: string
  readonly owner_id: string | null
  readonly read_route: string
  readonly revision: number | null
  readonly change: 'created' | 'updated' | 'deleted'
  /**
   * 07 §4.2 invalidation scope, derived from Canonical State: what a subscriber must re-read, as
   * opposed to which row changed. A Direct Call has no Agent, Task or Project, so these are omitted
   * rather than fabricated.
   */
  readonly project_id?: string
  readonly task_id?: string
  readonly session_id?: string
  readonly agent_id?: string
}

export interface ChangeSet {
  readonly projectId: string
  readonly stateRevision: number
  readonly changes: readonly ChangedEntity[]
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
