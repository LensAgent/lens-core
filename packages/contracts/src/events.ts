import type { ChangedEntityRef } from './domain.js'

export type RuntimeEventPublication =
  | {
      readonly kind: 'stream.delta'
      readonly workspace_id: string
      readonly task_id: string
      readonly session_id: string
      readonly agent_id: string
      readonly run_id: string
      readonly step_id: string
      readonly attempt_id: string
      readonly stream_sequence: number
      readonly delta_type: 'text' | 'thinking' | 'tool' | 'progress'
      readonly text?: string
      readonly provider_call_id?: string
      readonly occurred_at: string
    }
  | {
      readonly kind: 'entity.changed'
      readonly state_revision: string
      readonly changes: readonly ChangedEntityRef[]
      readonly occurred_at: string
    }
  | {
      readonly kind: 'attention.required'
      readonly code: string
      readonly entity_type: string
      readonly entity_id: string
      readonly workspace_id?: string
      readonly task_id?: string
      readonly session_id?: string
      readonly agent_id?: string
      readonly run_id?: string
      readonly step_id?: string
      readonly attempt_id?: string
      readonly occurred_at: string
    }
  | {
      readonly kind: 'runtime.notice'
      readonly code: string
      readonly config_digest?: string
      readonly pair_digest?: string
      readonly runtime_contract_digest?: string
      readonly details?: Readonly<Record<string, string | number | boolean | null>>
      readonly occurred_at: string
    }

export interface RuntimeEventEnvelope {
  readonly instance_epoch: string
  readonly subscription_id: string
  readonly sequence: number
  readonly state_revision: string
  readonly metadata_revision: string
}

export type RuntimeEvent = RuntimeEventPublication & RuntimeEventEnvelope
