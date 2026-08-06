import { describe, expect, it } from 'vitest'
import { decidePolicy } from '../../apps/server/src/modules/policy/policy.js'

describe('policy decisions', () => {
  const scopes = ['read_only', 'workspace_write', 'external', 'full'] as const

  it.each([
    ['read_only', ['QUEUED', 'WAITING_USER', 'WAITING_USER', 'WAITING_USER']],
    ['workspace_write', ['QUEUED', 'QUEUED', 'WAITING_USER', 'WAITING_USER']],
    ['external', ['QUEUED', 'QUEUED', 'QUEUED', 'WAITING_USER']],
    ['ask', ['WAITING_USER', 'WAITING_USER', 'WAITING_USER', 'WAITING_USER']],
    ['auto_approve', ['WAITING_REVIEW', 'WAITING_REVIEW', 'WAITING_REVIEW', 'WAITING_REVIEW']]
  ] as const)('applies %s as one mutually exclusive value', (policy, expected) => {
    expect(scopes.map((scope) => decidePolicy(policy, scope))).toEqual(expected)
  })
})
