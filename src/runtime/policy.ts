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

/**
 * Refuses to start on a Policy preset that names a Capability but grants it less than its effect needs.
 *
 * Such an entry does not restrict the Capability, it deletes it. `decidePolicy` answers `POLICY_DENIED` with
 * no `WAITING` state, so there is no prompt and nothing for the user to approve -- the Capability is simply
 * gone, and stays gone until someone edits the config. Worse, it is discovered at the moment an Agent first
 * reaches for it: the failure arrives as a dead Run partway through real work, reading
 * `Policy workspace_write does not allow effect full`, which names neither the preset nor the Capability.
 *
 * Note the asymmetry this guards. A Capability the preset does not mention at all defaults to `ask`, so
 * *forgetting* one leaves it usable behind a prompt, while naming one conservatively kills it. Nobody writing
 * `git_run: workspace_write` means "remove git"; they mean "keep it gated". Denial is still the honest
 * behaviour at call time -- a config may legitimately want a hard block -- so the fix is to say so at startup
 * rather than to quietly widen it into a prompt.
 */
export function assertPolicyPresets(
  presets: Readonly<Record<string, { readonly capabilities: Readonly<Record<string, Policy>> }>>,
  effects: ReadonlyMap<string, EffectScope>
): void {
  const problems: string[] = []
  for (const [presetName, preset] of Object.entries(presets)) {
    for (const [capabilityId, policy] of Object.entries(preset.capabilities)) {
      // These three are decided before any effect comparison, so they are always satisfiable.
      if (policy === 'ask' || policy === 'auto_approve' || policy === 'full_access') continue
      const effect = effects.get(capabilityId)
      // An unknown id is not this check's business: it may be an MCP or Skill Capability that appears later.
      if (effect === undefined) continue
      if (rank(effect) > rank(policyEffect(policy))) {
        problems.push(`${presetName}.${capabilityId}: policy ${policy} can never allow effect ${effect}`)
      }
    }
  }
  if (problems.length > 0) {
    fail('CONFIG_INVALID', 503, `Policy presets grant less than the Capability requires, which removes it entirely: ${problems.join('; ')}. Use ask, auto_approve or full_access to keep it available.`)
  }
}
