import { digestJson } from '../../shared/codec.js'
import type { HarnessConfig } from '../config/schema.js'
import {
  buildContextBudgetPlan,
  projectContext,
  unavailableTokenizer,
  type AppliedOverride,
  type ContextBudgetPlan,
  type ContextUnit,
  type ProjectionLimits,
  type ProjectionResult,
  type TokenizerPort
} from './projection.js'

export interface MessagePartSource {
  readonly part_id: string
  readonly type: string
  readonly text?: string
  readonly call_id?: string
  readonly capability_id?: string
  readonly provider_call_id?: string
}

export interface ContextItemSource {
  readonly context_item_id: string
  readonly turn_group_id: string
  readonly kind: 'message' | 'result' | 'artifact' | 'compaction'
  readonly role: 'system' | 'user' | 'assistant' | 'tool'
  readonly text: string
  readonly parts?: readonly MessagePartSource[]
  readonly call_id?: string | null
  readonly capability_id?: string | null
  readonly artifact_ids?: readonly string[]
  readonly outcome?: string | null
  readonly error_code?: string | null
  readonly outcome_unknown?: boolean
  readonly fact_digest: string
  readonly source_version: number
  readonly source_item_ids?: readonly string[]
}

export interface ContextSourceMapEntry {
  readonly output_context_item_id: string
  readonly source_item_ids: readonly string[]
}

export interface ContextSourceResult {
  readonly segments: readonly ContextItemSource[]
  readonly source_map: readonly ContextSourceMapEntry[]
  readonly source_id: 'core.context-source'
  readonly source_version: '1'
  readonly input_digest: string
  readonly output_digest: string
}

export interface OverrideInput {
  readonly id: string
  readonly turn_group_id: string
  readonly target_kind: 'turn_group' | 'context_item' | 'message_part' | 'call'
  readonly target_key: string
  readonly mode: 'replace' | 'append_note'
  readonly body_text: string
}

export interface ProviderNeutralSegment {
  readonly unit_id: string
  readonly context_item_id: string
  readonly turn_group_id: string
  readonly kind: ContextUnit['kind']
  readonly role: ContextUnit['role']
  readonly text: string
  readonly part_id: string | null
  readonly call_id: string | null
  readonly capability_id: string | null
  readonly artifact_ids: readonly string[]
  readonly outcome: string | null
  readonly error_code: string | null
  readonly outcome_unknown: boolean
  readonly source_item_ids: readonly string[]
  readonly applied_override_ids: readonly string[]
  readonly fact_digest: string
  readonly source_version: number
}

export interface ContextBuildSettings {
  readonly limits: ProjectionLimits
  readonly stageVersion: string
  readonly contextWindowTokens: number | null
  readonly outputReserveTokens: number
  readonly safetyMarginTokens: number
}

export const DEFAULT_PROJECTION_LIMITS: ProjectionLimits = Object.freeze({
  toolResultMaxTokens: 12000,
  snipTriggerTokens: 16000,
  snipRetainedTokens: 8000,
  microcompactTriggerTokens: 8000,
  microcompactProjectedTokens: 2000,
  contextCollapseTriggerTokens: 12000,
  contextCollapseProjectedTokens: 2000,
  preservedSegmentTokens: 32000,
  minimumEligiblePrefixTokens: 1024
})

export function defaultContextBuildSettings(): ContextBuildSettings {
  return {
    limits: DEFAULT_PROJECTION_LIMITS,
    stageVersion: 'projection-v1',
    contextWindowTokens: null,
    outputReserveTokens: 16000,
    safetyMarginTokens: 4096
  }
}

export function compactionProjectionDigest(segments: unknown): string {
  return digestJson({
    version: 'compaction-context-projection-v1',
    segments
  })
}

export function resolveContextBuildSettings(
  overrides: Readonly<HarnessConfig['contextProjection']> | undefined,
  compaction: Readonly<HarnessConfig['compaction']> | undefined,
  contextWindowTokens: number | null,
  outputReserveTokens: number,
  safetyMarginTokens: number
): ContextBuildSettings {
  const positive = (value: unknown, fallback: number): number => {
    return Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : fallback
  }
  return {
    limits: {
      toolResultMaxTokens: positive(overrides?.toolResultMaxTokens, DEFAULT_PROJECTION_LIMITS.toolResultMaxTokens),
      snipTriggerTokens: positive(overrides?.snip?.triggerTokens, DEFAULT_PROJECTION_LIMITS.snipTriggerTokens),
      snipRetainedTokens: positive(overrides?.snip?.retainedTokens, DEFAULT_PROJECTION_LIMITS.snipRetainedTokens),
      microcompactTriggerTokens: positive(overrides?.microcompact?.triggerTokens, DEFAULT_PROJECTION_LIMITS.microcompactTriggerTokens),
      microcompactProjectedTokens: positive(overrides?.microcompact?.projectedTokens, DEFAULT_PROJECTION_LIMITS.microcompactProjectedTokens),
      contextCollapseTriggerTokens: positive(overrides?.contextCollapse?.triggerTokens, DEFAULT_PROJECTION_LIMITS.contextCollapseTriggerTokens),
      contextCollapseProjectedTokens: positive(overrides?.contextCollapse?.projectedTokens, DEFAULT_PROJECTION_LIMITS.contextCollapseProjectedTokens),
      preservedSegmentTokens: positive(compaction?.preservedSegmentTokens, DEFAULT_PROJECTION_LIMITS.preservedSegmentTokens),
      minimumEligiblePrefixTokens: DEFAULT_PROJECTION_LIMITS.minimumEligiblePrefixTokens
    },
    stageVersion: typeof overrides?.stageVersion === 'string' && overrides.stageVersion.length > 0
      ? overrides.stageVersion
      : 'projection-v1',
    contextWindowTokens,
    outputReserveTokens: positive(outputReserveTokens, 16000),
    safetyMarginTokens: positive(safetyMarginTokens, 4096)
  }
}

export function contextBuildSettingsFromConfig(
  config: Readonly<HarnessConfig>,
  reference = config.roles.agent.model
): ContextBuildSettings {
  const contextWindowTokens = Object.values(config.providers)
    .map((provider) => provider.models[reference])
    .find((model) => model !== undefined)
    ?.contextWindowTokens ?? null
  return resolveContextBuildSettings(
    config.contextProjection,
    config.compaction,
    contextWindowTokens,
    config.contextBudget?.outputReserveTokens ?? 16000,
    config.contextBudget?.safetyMarginTokens ?? 4096
  )
}

export function buildContextSource(
  sources: readonly ContextItemSource[],
  configDigest: string,
  registryDigest: string
): ContextSourceResult {
  const input = { version: 'context-source-input-v1', sources, config_digest: configDigest, registry_digest: registryDigest }
  const inputDigest = digestJson(input)
  const segments = structuredClone(sources)
  const sourceMap = segments.map((segment) => ({
    output_context_item_id: segment.context_item_id,
    source_item_ids: segment.source_item_ids ?? [segment.context_item_id]
  }))
  return freezeDeep({
    segments,
    source_map: sourceMap,
    source_id: 'core.context-source' as const,
    source_version: '1' as const,
    input_digest: inputDigest,
    output_digest: digestJson({ version: 'context-source-output-v1', segments, source_map: sourceMap })
  })
}

interface WorkingUnit {
  readonly unitId: string
  readonly contextItemId: string
  readonly turnGroupId: string
  readonly kind: ContextUnit['kind']
  readonly role: ContextUnit['role']
  readonly partId: string | null
  readonly callId: string | null
  readonly capabilityId: string | null
  readonly artifactIds: readonly string[]
  readonly outcome: string | null
  readonly errorCode: string | null
  readonly outcomeUnknown: boolean
  readonly sourceItemIds: readonly string[]
  readonly factDigest: string
  readonly sourceVersion: number
  text: string
  appliedOverrideIds: readonly string[]
}

export function buildProviderNeutralUnits(
  sources: readonly ContextItemSource[],
  overrides: readonly OverrideInput[]
): readonly ProviderNeutralSegment[] {
  let units: WorkingUnit[] = []
  for (const source of sources) {
    if (source.parts !== undefined && source.parts.length > 0) {
      for (const part of source.parts) {
        units.push(makePartUnit(source, part))
      }
    } else {
      units.push(makeItemUnit(source))
    }
  }
  const groups = new Map<string, WorkingUnit[]>()
  for (const unit of units) {
    const group = groups.get(unit.turnGroupId) ?? []
    group.push(unit)
    groups.set(unit.turnGroupId, group)
  }
  for (const override of overrides) {
    const groupUnits = groups.get(override.turn_group_id)
    if (groupUnits === undefined) continue
    const matched = groupUnits.filter((unit) => matchesOverride(unit, override))
    if (matched.length === 0) continue
    if (override.mode === 'append_note' || override.target_kind === 'message_part') {
      for (const unit of matched) {
        unit.text = override.mode === 'replace'
          ? override.body_text
          : `${unit.text}\n\n[Context note]\n${override.body_text}`
        unit.appliedOverrideIds = [...unit.appliedOverrideIds, override.id]
      }
      continue
    }
    const collapsed = collapseRegion(matched, override)
    const remaining = groupUnits.filter((unit) => !matched.includes(unit))
    const insertionIndex = Math.min(...matched.map((unit) => groupUnits.indexOf(unit)))
    remaining.splice(insertionIndex, 0, collapsed)
    groups.set(override.turn_group_id, remaining)
    units = [...groups.values()].flat()
  }
  return units.map((unit) => ({
    unit_id: unit.unitId,
    context_item_id: unit.contextItemId,
    turn_group_id: unit.turnGroupId,
    kind: unit.kind,
    role: unit.role,
    text: unit.text,
    part_id: unit.partId,
    call_id: unit.callId,
    capability_id: unit.capabilityId,
    artifact_ids: unit.artifactIds,
    outcome: unit.outcome,
    error_code: unit.errorCode,
    outcome_unknown: unit.outcomeUnknown,
    source_item_ids: unit.sourceItemIds,
    applied_override_ids: unit.appliedOverrideIds,
    fact_digest: unit.factDigest,
    source_version: unit.sourceVersion
  }))
}

function makePartUnit(source: ContextItemSource, part: MessagePartSource): WorkingUnit {
  const text = part.type === 'thinking'
    ? `[thinking]\n${part.text ?? ''}\n[/thinking]`
    : part.type === 'tool_use'
      ? `[Tool Use call_id=${part.call_id ?? 'unknown'} capability_id=${part.capability_id ?? 'unknown'}]`
      : part.text ?? ''
  const factDigest = digestJson({
    context_item_id: source.context_item_id,
    kind: source.kind,
    role: source.role,
    part_id: part.part_id,
    type: part.type,
    text: part.text ?? '',
    call_id: part.call_id ?? null,
    capability_id: part.capability_id ?? null,
    provider_call_id: part.provider_call_id ?? null
  })
  return {
    unitId: `${source.context_item_id}:part:${part.part_id}`,
    contextItemId: source.context_item_id,
    turnGroupId: source.turn_group_id,
    kind: source.kind,
    role: source.role,
    partId: part.part_id,
    callId: part.call_id ?? null,
    capabilityId: part.capability_id ?? source.capability_id ?? null,
    artifactIds: [],
    outcome: null,
    errorCode: null,
    outcomeUnknown: false,
    sourceItemIds: source.source_item_ids ?? [source.context_item_id],
    factDigest,
    sourceVersion: source.source_version,
    text,
    appliedOverrideIds: []
  }
}

function makeItemUnit(source: ContextItemSource): WorkingUnit {
  return {
    unitId: `${source.context_item_id}:item`,
    contextItemId: source.context_item_id,
    turnGroupId: source.turn_group_id,
    kind: source.kind,
    role: source.role,
    partId: null,
    callId: source.call_id ?? null,
    capabilityId: source.capability_id ?? null,
    artifactIds: source.artifact_ids ?? [],
    outcome: source.outcome ?? null,
    errorCode: source.error_code ?? null,
    outcomeUnknown: source.outcome_unknown ?? false,
    sourceItemIds: source.source_item_ids ?? [source.context_item_id],
    factDigest: source.fact_digest,
    sourceVersion: source.source_version,
    text: source.text,
    appliedOverrideIds: []
  }
}

function matchesOverride(unit: WorkingUnit, override: OverrideInput): boolean {
  if (unit.turnGroupId !== override.turn_group_id) return false
  switch (override.target_kind) {
    case 'turn_group':
      return true
    case 'context_item':
      return unit.contextItemId === override.target_key
    case 'message_part':
      return unit.partId === override.target_key
    case 'call':
      return unit.callId === override.target_key
  }
}

function collapseRegion(matched: readonly WorkingUnit[], override: OverrideInput): WorkingUnit {
  const first = matched[0]
  const sourceItemIds = [...new Set(matched.flatMap((unit) => unit.sourceItemIds))]
  const artifactIds = [...new Set(matched.flatMap((unit) => unit.artifactIds))]
  const applied = [...new Set(matched.flatMap((unit) => unit.appliedOverrideIds)), override.id]
  const factDigest = digestJson({
    source: matched.map((unit) => ({
      unit_id: unit.unitId,
      context_item_id: unit.contextItemId,
      fact_digest: unit.factDigest,
      text: unit.text
    })),
    mode: override.mode,
    body_text: override.body_text
  })
  return {
    unitId: `${override.target_kind}:${override.target_key}`,
    contextItemId: first?.contextItemId ?? override.target_key,
    turnGroupId: override.turn_group_id,
    kind: first?.kind ?? 'message',
    role: first?.role ?? 'assistant',
    partId: null,
    callId: override.target_kind === 'call' ? override.target_key : null,
    capabilityId: first?.capabilityId ?? null,
    artifactIds,
    outcome: first?.outcome ?? null,
    errorCode: first?.errorCode ?? null,
    outcomeUnknown: first?.outcomeUnknown ?? false,
    sourceItemIds,
    factDigest,
    sourceVersion: first?.sourceVersion ?? 0,
    text: override.body_text,
    appliedOverrideIds: applied
  }
}

export function unitsToContextUnits(
  segments: readonly ProviderNeutralSegment[],
  overridesById: ReadonlyMap<string, OverrideInput>
): { readonly units: readonly ContextUnit[]; readonly overridesByUnit: ReadonlyMap<string, readonly AppliedOverride[]> } {
  const units = segments.map((segment) => ({
    unitId: segment.unit_id,
    turnGroupId: segment.turn_group_id,
    kind: segment.kind,
    role: segment.role,
    text: segment.text,
    sourceItemIds: segment.source_item_ids,
    partId: segment.part_id,
    callId: segment.call_id,
    capabilityId: segment.capability_id,
    artifactIds: segment.artifact_ids,
    outcome: segment.outcome,
    errorCode: segment.error_code,
    outcomeUnknown: segment.outcome_unknown
  } satisfies ContextUnit))
  const overridesByUnit = new Map<string, readonly AppliedOverride[]>()
  for (const segment of segments) {
    const applied = segment.applied_override_ids
      .map((id) => overridesById.get(id))
      .filter((override): override is OverrideInput => override !== undefined)
      .map((override) => ({
        id: override.id,
        mode: override.mode,
        body: override.body_text
      } satisfies AppliedOverride))
    overridesByUnit.set(segment.unit_id, applied)
  }
  return { units, overridesByUnit }
}

export interface PreviewAssembly {
  readonly budget_plan: ContextBudgetPlan
  readonly projection: ProjectionResult
}

export function assembleContextProjection(
  segments: readonly ProviderNeutralSegment[],
  overridesById: ReadonlyMap<string, OverrideInput>,
  settings: ContextBuildSettings,
  configDigest: string,
  tokenizer: TokenizerPort = unavailableTokenizer
): PreviewAssembly {
  const { units, overridesByUnit } = unitsToContextUnits(segments, overridesById)
  const projection = projectContext({
    units,
    overridesByUnit,
    tokenizer,
    limits: settings.limits,
    configDigest,
    stageVersion: settings.stageVersion
  })
  const stageCounts = projection.decisions.reduce<Record<string, number>>((counts, decision) => {
    counts[decision.stage] = (counts[decision.stage] ?? 0) + 1
    return counts
  }, {})
  const effectiveContextTokens = tokenizer.available
    ? projection.units.reduce<number | null>((total, unit) => {
        if (total === null) return null
        const tokens = tokenizer.countTokens(unit.text)
        return tokens === null ? null : total + tokens
      }, 0)
    : null
  const budgetPlan = buildContextBudgetPlan({
    contextWindowTokens: settings.contextWindowTokens,
    outputReserveTokens: settings.outputReserveTokens,
    safetyMarginTokens: settings.safetyMarginTokens,
    effectiveContextTokens,
    stageCounts: {
      tool_result_budget: stageCounts.tool_result_budget ?? 0,
      snip: stageCounts.snip ?? 0,
      microcompact: stageCounts.microcompact ?? 0,
      context_collapse: stageCounts.context_collapse ?? 0
    }
  })
  return { budget_plan: budgetPlan, projection }
}

export function projectedSegments(
  segments: readonly ProviderNeutralSegment[],
  projection: ProjectionResult
): readonly Readonly<Record<string, unknown>>[] {
  const byUnit = new Map(projection.units.map((unit) => [unit.unit.unitId, unit]))
  return segments.map((segment) => {
    const projected = byUnit.get(segment.unit_id)
    return {
      ...segment,
      text: projected?.text ?? segment.text,
      projection: projected?.metadata ?? null,
      projection_decision: projected?.decision ?? null
    }
  })
}

function freezeDeep<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value !== 'object' || value === null || seen.has(value)) return value
  seen.add(value)
  for (const child of Object.values(value as Readonly<Record<string, unknown>>)) freezeDeep(child, seen)
  return Object.freeze(value)
}
