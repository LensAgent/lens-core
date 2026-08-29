import type { EffectScope, PolicyValue } from '../../../../../packages/contracts/src/index.js'

const SCOPE_ORDER: Readonly<Record<EffectScope, number>> = {
  read_only: 0,
  workspace_write: 1,
  external: 2,
  full: 3
}

export function decidePolicy(
  policy: PolicyValue | undefined,
  scope: EffectScope
): 'QUEUED' | 'WAITING_USER' | 'WAITING_REVIEW' {
  if (policy === undefined || policy === 'ask') return 'WAITING_USER'
  if (policy === 'full_access') return 'QUEUED'
  if (policy === 'auto_approve') return 'WAITING_REVIEW'
  return SCOPE_ORDER[scope] <= SCOPE_ORDER[policy] ? 'QUEUED' : 'WAITING_USER'
}
