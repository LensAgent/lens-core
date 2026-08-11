import { describe, expect, it } from 'vitest'
import { compileAgentIr } from '../../apps/server/src/modules/agent/ir.js'
import { compileAgentModelRequest } from '../../apps/server/src/modules/model/compiler.js'
import { GENERIC_MODEL_HARNESS_PROFILE } from '../../apps/server/src/modules/model/model-profile.js'

describe('Model Compiler', () => {
  it('produces a stable Golden Request and preserves Agent IR across Profiles', () => {
    const ir = compileAgentIr([{
      unit_id: 'context:1:item', context_item_id: 'context:1', kind: 'message', role: 'user',
      text: 'Hello.', fact_digest: 'sha256:fact', source_version: 1
    }])
    const input = {
      agentIr: ir,
      definitions: [],
      profile: GENERIC_MODEL_HARNESS_PROFILE,
      reference: 'openai/model',
      settings: { max_retries: 0 }
    } as const
    const first = compileAgentModelRequest(input)
    const second = compileAgentModelRequest(input)
    const alternate = compileAgentModelRequest({
      ...input,
      profile: {
        ...GENERIC_MODEL_HARNESS_PROFILE,
        id: 'alternate',
        version: 2,
        systemPrompt: { ...GENERIC_MODEL_HARNESS_PROFILE.systemPrompt, content: 'Alternate system prompt.' }
      }
    })

    expect(first).toEqual(second)
    expect(first.frozen.requestFingerprint).toBe(second.frozen.requestFingerprint)
    expect(first.prompt).toBe('USER: Hello.')
    expect(first.agentIrDigest).toBe(ir.digest)
    expect(alternate.agentIrDigest).toBe(ir.digest)
    expect(alternate.frozen.requestFingerprint).not.toBe(first.frozen.requestFingerprint)
  })

  it('places the assigned Capability Catalog in the frozen Provider Request', () => {
    const ir = compileAgentIr([{
      unit_id: 'context:1:item', context_item_id: 'context:1', kind: 'message', role: 'user',
      text: 'Find a tool.', fact_digest: 'sha256:fact', source_version: 1
    }])
    const catalogView = {
      version: 'capability-catalog-view-v1',
      entries: [{ capability_id: 'capability_search', load_mode: 'eager' }]
    }
    const compiled = compileAgentModelRequest({
      agentIr: ir,
      definitions: [],
      profile: GENERIC_MODEL_HARNESS_PROFILE,
      reference: 'openai/model',
      settings: { max_retries: 0 },
      catalogView
    })

    expect(compiled.prompt).toContain('SYSTEM: [Capability Catalog]')
    expect(compiled.prompt).toContain('"capability_id":"capability_search"')
    expect(compiled.catalogViewDigest).toMatch(/^sha256:[0-9a-f]{64}$/)
  })
})
