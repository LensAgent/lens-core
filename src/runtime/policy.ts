import { fail, type EffectScope, type Json, type Policy } from '../core/domain.js'

export interface PolicyDecision {
  readonly state: 'WAITING' | 'QUEUED'
  readonly waitReason?: 'user_input' | 'policy_review'
  readonly autoReview: boolean
}

export function decidePolicy(policy: Policy, effect: EffectScope): PolicyDecision {
  if (policy === 'ask') return { state: 'WAITING', waitReason: 'user_input', autoReview: false }
  if (policy === 'auto_approve') return { state: 'WAITING', waitReason: 'policy_review', autoReview: true }
  if (policy === 'full_access') return { state: 'QUEUED', autoReview: false }
  if (rank(effect) <= rank(policyEffect(policy))) return { state: 'QUEUED', autoReview: false }
  fail('POLICY_DENIED', 403, `Policy ${policy} does not allow effect ${effect}.`)
}

export function policyPrompt(capabilityId: string, reviewReason?: string): Json {
  return {
    kind: 'policy_approval',
    question: `Approve the Capability call ${capabilityId}?${reviewReason === undefined ? '' : `\nAuto review: ${reviewReason}`}`,
    options: [{ label: 'Approve', value: 'approve' }, { label: 'Reject', value: 'reject' }],
    allow_freeform: false,
    multi_select: false
  }
}

function policyEffect(policy: Exclude<Policy, 'ask' | 'auto_approve' | 'full_access'>): EffectScope {
  if (policy === 'read_only') return 'read_only'
  if (policy === 'workspace_write') return 'workspace_write'
  return 'external'
}

function rank(effect: EffectScope): number {
  return ['read_only', 'workspace_write', 'external', 'full'].indexOf(effect)
}
