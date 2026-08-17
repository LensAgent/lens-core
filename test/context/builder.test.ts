import { describe, expect, it } from 'vitest'
import {
  assembleContextProjection,
  buildProviderNeutralUnits,
  contextBuildSettingsFromConfig,
  defaultContextBuildSettings,
  prepareWorkContext,
  type ContextItemSource,
  type OverrideInput
} from '../../apps/server/src/modules/context/builder.js'
import type { HarnessConfig } from '../../apps/server/src/modules/config/schema.js'
import type { TokenizerPort } from '../../apps/server/src/modules/context/projection.js'

const charTokenizer: TokenizerPort = {
  id: 'test-char-tokenizer',
  available: true,
  countTokens: (text) => text.length,
  slice: (text, maxTokens) => ({
    text: text.slice(0, maxTokens),
    tokenCount: Math.min(maxTokens, text.length)
  }),
  sliceTail: (text, maxTokens) => ({
    text: text.slice(Math.max(0, text.length - maxTokens)),
    tokenCount: Math.min(maxTokens, text.length)
  })
}

function source(overrides: Partial<ContextItemSource> & Pick<ContextItemSource, 'context_item_id' | 'turn_group_id' | 'kind' | 'role' | 'text'>): ContextItemSource {
  return {
    fact_digest: `sha256:${overrides.context_item_id}`,
    source_version: 1,
    ...overrides
  }
}

function override(overrides: Partial<OverrideInput> & Pick<OverrideInput, 'target_kind' | 'target_key'>): OverrideInput {
  return {
    id: `override:${overrides.target_kind}:${overrides.target_key}`,
    turn_group_id: 'group:1',
    mode: 'replace',
    body_text: 'replacement',
    ...overrides
  }
}

describe('Context Builder override application', () => {
  it('constructs one unit per Provider-neutral part of a structured Message', () => {
    const segments = buildProviderNeutralUnits([
      source({
        context_item_id: 'item:message',
        turn_group_id: 'group:1',
        kind: 'message',
        role: 'assistant',
        text: '',
        parts: [
          { part_id: 'part:text', type: 'text', text: 'hello' },
          { part_id: 'part:think', type: 'thinking', text: 'reasoning' },
          { part_id: 'part:tool', type: 'tool_use', call_id: 'call:1', capability_id: 'cap:a' }
        ]
      })
    ], [])
    expect(segments.map((segment) => segment.text)).toEqual([
      'hello',
      '[thinking]\nreasoning\n[/thinking]',
      '[Tool Use call_id=call:1 capability_id=cap:a]'
    ])
    expect(segments.map((segment) => segment.part_id)).toEqual(['part:text', 'part:think', 'part:tool'])
    expect(segments.every((segment) => segment.source_item_ids.length === 1)).toBe(true)
  })

  it('builds a Tool transcript from Result and Artifact items', () => {
    const segments = buildProviderNeutralUnits([
      source({
        context_item_id: 'item:result',
        turn_group_id: 'group:1',
        kind: 'result',
        role: 'tool',
        text: '[Tool Result call_id=call:1 outcome=failed error=WORKER_TIMEOUT outcome_unknown=true]\noutput\n[Artifact references: artifact:1]',
        call_id: 'call:1',
        capability_id: 'cap:a',
        artifact_ids: ['artifact:1'],
        outcome: 'failed',
        error_code: 'WORKER_TIMEOUT',
        outcome_unknown: true
      }),
      source({
        context_item_id: 'item:artifact',
        turn_group_id: 'group:1',
        kind: 'artifact',
        role: 'tool',
        text: '[Artifact artifact:1 text/plain 4 bytes]',
        call_id: 'call:1',
        artifact_ids: ['artifact:1']
      })
    ], [])
    expect(segments[0]?.text).toContain('[Tool Result call_id=call:1 outcome=failed error=WORKER_TIMEOUT outcome_unknown=true]')
    expect(segments[0]?.text).toContain('output')
    expect(segments[0]?.text).toContain('artifact:1')
    expect(segments[1]?.call_id).toBe('call:1')
  })

  it('applies turn_group replace once per region and append_note per unit', () => {
    const inputs = [
      source({
        context_item_id: 'item:1', turn_group_id: 'group:1', kind: 'message', role: 'user', text: 'a'
      }),
      source({
        context_item_id: 'item:2', turn_group_id: 'group:1', kind: 'message', role: 'assistant', text: 'b'
      })
    ]
    const replaced = buildProviderNeutralUnits(inputs, [
      override({ id: 'override:g', target_kind: 'turn_group', target_key: 'group:1' })
    ])
    expect(replaced).toHaveLength(1)
    expect(replaced[0]).toMatchObject({
      text: 'replacement',
      source_item_ids: ['item:1', 'item:2'],
      applied_override_ids: ['override:g']
    })
    const noted = buildProviderNeutralUnits(inputs, [
      override({
        id: 'override:note', target_kind: 'turn_group', target_key: 'group:1', mode: 'append_note',
        body_text: 'note'
      })
    ])
    expect(noted.map((segment) => segment.text)).toEqual(['a\n\n[Context note]\nnote', 'b\n\n[Context note]\nnote'])
  })

  it('applies context_item, message_part and call selectors to the exact region', () => {
    const inputs = [
      source({
        context_item_id: 'item:message',
        turn_group_id: 'group:1',
        kind: 'message',
        role: 'assistant',
        text: '',
        parts: [
          { part_id: 'part:text', type: 'text', text: 'long text' },
          { part_id: 'part:tool', type: 'tool_use', call_id: 'call:1', capability_id: 'cap:a' }
        ]
      }),
      source({
        context_item_id: 'item:result',
        turn_group_id: 'group:1',
        kind: 'result',
        role: 'tool',
        text: 'result body',
        call_id: 'call:1'
      })
    ]
    const byPart = buildProviderNeutralUnits(inputs, [
      override({ id: 'override:part', target_kind: 'message_part', target_key: 'part:text' })
    ])
    expect(byPart.map((segment) => segment.text)).toEqual(['replacement', '[Tool Use call_id=call:1 capability_id=cap:a]', 'result body'])

    const byCall = buildProviderNeutralUnits(inputs, [
      override({ id: 'override:call', target_kind: 'call', target_key: 'call:1' })
    ])
    expect(byCall).toHaveLength(2)
    expect(byCall[1]).toMatchObject({
      text: 'replacement',
      call_id: 'call:1',
      source_item_ids: ['item:message', 'item:result']
    })
    expect(byCall[0]?.text).toBe('long text')

    const byItem = buildProviderNeutralUnits(inputs, [
      override({ id: 'override:item', target_kind: 'context_item', target_key: 'item:message' })
    ])
    expect(byItem).toHaveLength(2)
    expect(byItem[0]).toMatchObject({ text: 'replacement', context_item_id: 'item:message' })
    expect(byItem[1]?.text).toBe('result body')
  })
})

describe('Context Projection layers', () => {
  const settings = defaultContextBuildSettings()

  it('resolves context window by the complete provider/model reference', () => {
    const config = {
      roles: { agent: { model: 'openai/gpt-5' } },
      providers: { openai: { models: { 'gpt-5': { contextWindowTokens: 123456 } } } },
      contextBudget: { outputReserveTokens: 100, safetyMarginTokens: 20 }
    } as unknown as HarnessConfig
    expect(contextBuildSettingsFromConfig(config).contextWindowTokens).toBe(123456)
  })

  it('skips token-threshold layers and reports an unverified budget when the tokenizer is unavailable', () => {
    const segments = buildProviderNeutralUnits([
      source({
        context_item_id: 'item:1', turn_group_id: 'group:1', kind: 'message', role: 'user', text: 'hello'
      })
    ], [])
    const { budget_plan, projection } = assembleContextProjection(
      segments,
      new Map(),
      settings,
      'sha256:config'
    )
    expect(budget_plan).toMatchObject({
      budget_verified: false,
      decision: 'proceed',
      context_window_tokens: null,
      effective_context_tokens: null
    })
    expect(projection.decisions).toEqual([])
    expect(projection.units.map((unit) => unit.text)).toEqual(['hello'])
    expect(projection.diagnostics.some((diagnostic) => diagnostic.code === 'tokenizer_unavailable')).toBe(true)
  })

  it('projects an oversized Result with Tool Result Budget and records a Decision', () => {
    const settingsWithLimits = {
      ...settings,
      contextWindowTokens: 1000,
      limits: { ...settings.limits, toolResultMaxTokens: 10 }
    }
    const segments = buildProviderNeutralUnits([
      source({
        context_item_id: 'item:result',
        turn_group_id: 'group:1',
        kind: 'result',
        role: 'tool',
        text: '0123456789abcdefghij'.repeat(10),
        call_id: 'call:1'
      })
    ], [])
    const { budget_plan, projection } = assembleContextProjection(
      segments,
      new Map(),
      settingsWithLimits,
      'sha256:config',
      charTokenizer
    )
    expect(projection.decisions).toHaveLength(1)
    expect(projection.decisions[0]).toMatchObject({
      stage: 'tool_result_budget',
      anchor_context_item_id: 'item:result',
      tokenizer_id: 'test-char-tokenizer',
      config_digest: 'sha256:config'
    })
    expect(projection.decisions[0]?.decision_json).toMatchObject({ reason: 'result_exceeds_tool_result_budget' })
    expect(projection.units[0]?.text.length).toBeLessThan(segments[0]?.text.length ?? Infinity)
    expect(projection.units[0]?.text).toContain('...[omitted]...')
    expect(budget_plan.budget_verified).toBe(true)
  })

  it('projects an oversized text part with snip', () => {
    const settingsWithLimits = {
      ...settings,
      limits: { ...settings.limits, snipTriggerTokens: 10, snipRetainedTokens: 6 }
    }
    const segments = buildProviderNeutralUnits([
      source({
        context_item_id: 'item:message',
        turn_group_id: 'group:1',
        kind: 'message',
        role: 'user',
        text: '',
        parts: [{ part_id: 'part:text', type: 'text', text: 'abcdefghijklmnopqrstuvwxyz' }]
      })
    ], [])
    const { projection } = assembleContextProjection(
      segments,
      new Map(),
      settingsWithLimits,
      'sha256:config',
      charTokenizer
    )
    expect(projection.decisions).toHaveLength(1)
    expect(projection.decisions[0]?.stage).toBe('snip')
    expect(projection.units[0]?.text).toContain('...[omitted]...')
  })

  it('microcompacts an old Tool turn while preserving outcome and artifact references', () => {
    const settingsWithLimits = {
      ...settings,
      limits: {
        ...settings.limits,
        microcompactTriggerTokens: 10,
        microcompactProjectedTokens: 6,
        preservedSegmentTokens: 4,
        minimumEligiblePrefixTokens: 1
      }
    }
    const segments = buildProviderNeutralUnits([
      source({
        context_item_id: 'item:tool',
        turn_group_id: 'group:old',
        kind: 'message',
        role: 'assistant',
        text: '',
        parts: [{ part_id: 'part:tool', type: 'tool_use', call_id: 'call:1', capability_id: 'cap:a' }]
      }),
      source({
        context_item_id: 'item:result',
        turn_group_id: 'group:old',
        kind: 'result',
        role: 'tool',
        text: 'abcdefghij',
        call_id: 'call:1',
        artifact_ids: ['artifact:1'],
        outcome: 'failed',
        error_code: 'WORKER_TIMEOUT',
        outcome_unknown: true
      }),
      source({
        context_item_id: 'item:recent',
        turn_group_id: 'group:new',
        kind: 'message',
        role: 'user',
        text: 'recent goal'
      })
    ], [])
    const { projection } = assembleContextProjection(
      segments,
      new Map(),
      settingsWithLimits,
      'sha256:config',
      charTokenizer
    )
    expect(projection.decisions).toHaveLength(1)
    expect(projection.decisions[0]?.stage).toBe('microcompact')
    expect(projection.decisions[0]?.decision_json).toMatchObject({
      call_id: 'call:1',
      outcome: 'failed',
      outcome_unknown: true,
      error_code: 'WORKER_TIMEOUT',
      artifact_ids: ['artifact:1']
    })
    expect(projection.units.map((unit) => unit.unit.unitId)).toEqual([
      'microcompact:group:old',
      'item:recent:item'
    ])
  })

  it('collapses consecutive old assistant text fragments with Context Collapse', () => {
    const settingsWithLimits = {
      ...settings,
      limits: {
        ...settings.limits,
        contextCollapseTriggerTokens: 8,
        contextCollapseProjectedTokens: 5,
        preservedSegmentTokens: 4,
        minimumEligiblePrefixTokens: 1
      }
    }
    const segments = buildProviderNeutralUnits([
      source({
        context_item_id: 'item:1', turn_group_id: 'group:1', kind: 'message', role: 'assistant',
        text: 'first paragraph'
      }),
      source({
        context_item_id: 'item:2', turn_group_id: 'group:2', kind: 'message', role: 'assistant',
        text: 'second paragraph'
      }),
      source({
        context_item_id: 'item:user', turn_group_id: 'group:new', kind: 'message', role: 'user',
        text: 'recent goal'
      })
    ], [])
    const { projection } = assembleContextProjection(
      segments,
      new Map(),
      settingsWithLimits,
      'sha256:config',
      charTokenizer
    )
    expect(projection.decisions).toHaveLength(1)
    expect(projection.decisions[0]?.stage).toBe('context_collapse')
    expect(projection.decisions[0]?.source_set_digest).toBeTruthy()
    expect(projection.units.map((unit) => unit.unit.unitId)).toEqual([
      'context_collapse:item:1',
      'item:user:item'
    ])
  })

  it('reports compact when the projected input exceeds the verified budget', () => {
    const segments = buildProviderNeutralUnits([
      source({
        context_item_id: 'item:1', turn_group_id: 'group:1', kind: 'message', role: 'user',
        text: 'very long context body'
      })
    ], [])
    const { budget_plan } = assembleContextProjection(
      segments,
      new Map(),
      { ...settings, contextWindowTokens: 10, outputReserveTokens: 2, safetyMarginTokens: 2 },
      'sha256:config',
      charTokenizer
    )
    expect(budget_plan).toMatchObject({
      budget_verified: true,
      decision: 'compact',
      available_input_tokens: 6,
      effective_context_tokens: 22
    })
  })
})

describe('Full Context and Work Context preparation', () => {
  const baseSettings = defaultContextBuildSettings()

  function prepare(text: string, settings: typeof baseSettings) {
    const segments = buildProviderNeutralUnits([
      source({
        context_item_id: 'item:work',
        turn_group_id: 'group:work',
        kind: 'message',
        role: 'user',
        text
      })
    ], [])
    return {
      segments,
      preparation: prepareWorkContext({
        fullContextRevision: 7,
        fullContextHighWater: 12,
        compactionBoundary: null,
        fullContextSourceDigest: 'sha256:full-context',
        segments,
        settings,
        configDigest: 'sha256:config',
        tokenizer: charTokenizer
      })
    }
  }

  it('reuses Work Context without running Projection when preflight is within threshold', () => {
    const original = 'short context'
    const { segments, preparation } = prepare(original, {
      ...baseSettings,
      contextWindowTokens: 100,
      inputThresholdTokens: 80
    })

    expect(preparation.budgetPlan).toMatchObject({ decision: 'reuse' })
    expect(preparation.projection.decisions).toHaveLength(0)
    expect(preparation.segments[0]?.text).toBe(original)
    expect(preparation.snapshot.fullContextRevision).toBe(7)
    expect(preparation.snapshot.workContextRevision).toBe(7)
    expect(segments[0]?.text).toBe(original)
  })

  it('applies snip only to Work Context and keeps Full Context revision unchanged', () => {
    const original = 'x'.repeat(100)
    const { segments, preparation } = prepare(original, {
      ...baseSettings,
      contextWindowTokens: 100,
      inputThresholdTokens: 70,
      limits: {
        ...baseSettings.limits,
        snipTriggerTokens: 10,
        snipRetainedTokens: 6
      }
    })

    expect(preparation.budgetPlan).toMatchObject({ decision: 'local_project' })
    expect(preparation.projection.decisions.map((decision) => decision.stage)).toContain('snip')
    expect(preparation.segments[0]?.text).not.toBe(original)
    expect(segments[0]?.text).toBe(original)
    expect(preparation.snapshot.fullContextRevision).toBe(7)
    expect(preparation.snapshot.workContextRevision).toBe(8)
    expect(preparation.snapshot.postProjectionTokenEstimate?.value).toBeLessThanOrEqual(70)
  })

  it('requests LLM Compaction after local Work Context Projection still exceeds threshold', () => {
    const { preparation } = prepare('x'.repeat(100), {
      ...baseSettings,
      contextWindowTokens: 100,
      inputThresholdTokens: 20,
      limits: {
        ...baseSettings.limits,
        snipTriggerTokens: 10,
        snipRetainedTokens: 80
      }
    })

    expect(preparation.budgetPlan).toMatchObject({ decision: 'compact' })
    expect(preparation.projection.decisions.map((decision) => decision.stage)).toContain('snip')
    expect(preparation.snapshot.fullContextRevision).toBe(7)
    expect(preparation.snapshot.postProjectionTokenEstimate?.value).toBeGreaterThan(20)
  })

  it('reuses a matching Work Context Projection without running local slicing again', () => {
    const original = 'x'.repeat(100)
    const settings = {
      ...baseSettings,
      contextWindowTokens: 100,
      inputThresholdTokens: 70,
      limits: {
        ...baseSettings.limits,
        snipTriggerTokens: 10,
        snipRetainedTokens: 6
      }
    }
    const first = prepare(original, settings).preparation
    const noSliceTokenizer: TokenizerPort = {
      ...charTokenizer,
      slice: () => { throw new Error('Projection was recomputed.') },
      sliceTail: () => { throw new Error('Projection was recomputed.') }
    }
    const segments = buildProviderNeutralUnits([source({
      context_item_id: 'item:work',
      turn_group_id: 'group:work',
      kind: 'message',
      role: 'user',
      text: original
    })], [])
    const reused = prepareWorkContext({
      fullContextRevision: 7,
      fullContextHighWater: 12,
      compactionBoundary: null,
      fullContextSourceDigest: 'sha256:full-context',
      segments,
      settings,
      configDigest: 'sha256:config',
      tokenizer: noSliceTokenizer,
      existingProjection: first.projection
    })

    expect(reused.segments[0]?.text).toBe(first.segments[0]?.text)
    expect(reused.budgetPlan.decision).toBe('local_project')
    expect(reused.projection.decisions[0]?.request_context_frame_digest)
      .toBe(reused.snapshot.requestContextFrameDigest)
  })
})
