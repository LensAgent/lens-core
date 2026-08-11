import { describe, expect, it } from 'vitest'
import { AgentOpsRecorder } from '../../apps/server/src/modules/observability/agent-ops.js'

describe('AgentOps recorder', () => {
  it('records bounded immutable diagnostics and redacts credentials', () => {
    const recorder = new AgentOpsRecorder(2)
    recorder.record('attempt.prepared', {
      model: 'openai/model',
      api_key: 'secret-value',
      nested: { authorization: 'Bearer secret', count: 1 }
    }, '2026-08-11T00:00:00.000Z')
    recorder.record('attempt.completed', { count: 2 }, '2026-08-11T00:00:01.000Z')
    recorder.record('attempt.completed', { count: 3 }, '2026-08-11T00:00:02.000Z')

    const records = recorder.records()
    expect(records).toHaveLength(2)
    expect(records[0]?.sequence).toBe(2)
    const separate = new AgentOpsRecorder()
    const redacted = separate.record('redaction', {
      api_key: 'secret-value', nested: { authorization: 'Bearer secret' }
    })
    expect(redacted.attributes).toEqual({
      api_key: '[REDACTED]', nested: { authorization: '[REDACTED]' }
    })
    expect(Object.isFrozen(redacted)).toBe(true)
    expect(Object.isFrozen(redacted.attributes)).toBe(true)
  })
})
