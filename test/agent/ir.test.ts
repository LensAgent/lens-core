import { describe, expect, it } from 'vitest'
import { compileAgentIr, type AgentIrInputUnit } from '../../apps/server/src/modules/agent/ir.js'

const source: readonly AgentIrInputUnit[] = [{
  unit_id: 'context:1:item',
  context_item_id: 'context:1',
  kind: 'message',
  role: 'user',
  text: 'Implement the requested change.',
  fact_digest: 'sha256:source-1',
  source_version: 4,
  source_item_ids: ['context:1']
}, {
  unit_id: 'context:2:item',
  context_item_id: 'context:2',
  kind: 'result',
  role: 'tool',
  text: 'The command completed.',
  fact_digest: 'sha256:source-2',
  source_version: 1,
  call_id: 'call:1',
  outcome: 'success'
}]

describe('Agent IR compiler', () => {
  it('produces deterministic Golden IR with source identity, version, and digest', () => {
    const first = compileAgentIr(source)
    const second = compileAgentIr(structuredClone(source))

    expect(first).toEqual(second)
    expect(first.digest).toBe(second.digest)
    expect(first.units).toMatchObject([{
      ordinal: 1,
      kind: 'UserIntent',
      source: { id: 'context:1:item', ids: ['context:1'], version: '4', digest: 'sha256:source-1' }
    }, {
      ordinal: 2,
      kind: 'ToolReceipt',
      source: { id: 'context:2:item', ids: ['context:2'], version: '1', digest: 'sha256:source-2' }
    }])
    expect(Object.isFrozen(first)).toBe(true)
    expect(Object.isFrozen(first.units[0])).toBe(true)
  })

  it('changes the IR digest when source content changes without changing the source map', () => {
    const first = compileAgentIr(source)
    const firstSource = source[0]
    const secondSource = source[1]
    if (firstSource === undefined || secondSource === undefined) throw new Error('Missing Agent IR test source.')
    const changed = compileAgentIr([{ ...firstSource, text: 'Implement a different change.' }, secondSource])

    expect(changed.digest).not.toBe(first.digest)
    expect(changed.sourceMap).toEqual(first.sourceMap)
  })

  it('accepts an explicit producer classification for every Agent IR semantic kind', () => {
    const kinds = [
      'UserIntent',
      'TaskConstraint',
      'Decision',
      'Observation',
      'ArtifactReference',
      'ToolInvocation',
      'ToolReceipt',
      'Mutation',
      'Verification',
      'Checkpoint',
      'Failure',
      'AgentSpawn',
      'AgentMessage',
      'AgentResult'
    ] as const
    const ir = compileAgentIr(kinds.map((semanticKind, index) => ({
      unit_id: `source:${index}`,
      context_item_id: `context:${index}`,
      kind: 'message' as const,
      role: 'assistant' as const,
      semantic_kind: semanticKind,
      text: semanticKind,
      fact_digest: `sha256:source-${index}`,
      source_version: 1
    })))

    expect(ir.units.map((unit) => unit.kind)).toEqual(kinds)
  })
})
