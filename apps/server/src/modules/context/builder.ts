import { digestJson } from '../../shared/codec.js'
import { configuredModelForReference, type HarnessConfig } from '../config/schema.js'
import {
  buildContextBudgetPlan,
  projectContext,
  type AppliedOverride,
  type ContextBudgetPlan,
  type ContextUnit,
  type ProjectionLimits,
  type ProjectionResult,
  type ProjectionStage,
  type TokenizerPort
} from './projection.js'
import { universalTelTokenizer } from './universal-tel-tokenizer.js'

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
  readonly inputThresholdTokens: number | null
  readonly providerFixedInputTokens: number
  readonly outputReserveTokens: number
  readonly safetyMarginTokens: number
  readonly estimatorId: string
  readonly estimatorVersion: string
}

export interface TokenEstimate {
  readonly value: number | null
  readonly expectedValue: number | null
  readonly safeValue: number | null
  readonly confidence: 'verified' | 'estimated' | 'unknown'
  readonly estimatorId: string
  readonly estimatorVersion: string
  readonly inputDigest: string
  readonly inputThresholdTokens: number | null
}

export interface TokenEstimateDocument {
  readonly value: number | null
  readonly expected_value: number | null
  readonly safe_value: number | null
  readonly confidence: 'verified' | 'estimated' | 'unknown'
  readonly estimator_id: string
  readonly estimator_version: string
  readonly input_digest: string
}

export function toTokenEstimateDocument(value: unknown): TokenEstimateDocument | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const record = value as Readonly<Record<string, unknown>>
  const confidence = record.confidence === 'verified'
    || record.confidence === 'estimated'
    || record.confidence === 'unknown'
    ? record.confidence
    : 'unknown'
  return {
    value: nullableEstimateNumber(record.value),
    expected_value: nullableEstimateNumber(record.expectedValue ?? record.expected),
    safe_value: nullableEstimateNumber(record.safeValue ?? record.safe),
    confidence,
    estimator_id: typeof record.estimatorId === 'string'
      ? record.estimatorId
      : typeof record.estimator_id === 'string' ? record.estimator_id : 'unknown',
    estimator_version: typeof record.estimatorVersion === 'string'
      ? record.estimatorVersion
      : typeof record.estimator_version === 'string' ? record.estimator_version : 'unknown',
    input_digest: typeof record.inputDigest === 'string'
      ? record.inputDigest
      : typeof record.input_digest === 'string' ? record.input_digest : 'unknown'
  }
}

export interface WorkContextSnapshot {
  readonly fullContextRevision: number
  readonly fullContextHighWater: number
  readonly compactionBoundary: string | null
  readonly workContextRevision: number
  readonly workContextDigest: string
  readonly workContextSourceDigest: string
  readonly requestContextFrameDigest: string
  readonly localTransformDigest: string
  readonly sourceMap: readonly ContextSourceMapEntry[]
  readonly preflightTokenEstimate: TokenEstimate
  readonly postProjectionTokenEstimate: TokenEstimate | null
}

export interface WorkContextPreparation {
  readonly snapshot: WorkContextSnapshot
  readonly segments: readonly ProviderNeutralSegment[]
  readonly projection: ProjectionResult
  readonly budgetPlan: Readonly<Record<string, unknown>>
}

export interface ProjectedProviderNeutralSegment extends ProviderNeutralSegment {
  readonly projection: Readonly<Record<string, unknown>>
  readonly projection_decision: ProjectionResult['decisions'][number] | null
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
    inputThresholdTokens: null,
    providerFixedInputTokens: 0,
    outputReserveTokens: 16000,
    safetyMarginTokens: 4096,
    estimatorId: 'universal-tel',
    estimatorVersion: '1'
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
  safetyMarginTokens: number,
  estimator?: Readonly<{ readonly mode?: string; readonly version?: number }>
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
    inputThresholdTokens: contextWindowTokens === null
      ? null
      : Math.max(0, contextWindowTokens - positive(outputReserveTokens, 16000) - positive(safetyMarginTokens, 4096)),
    providerFixedInputTokens: 0,
    outputReserveTokens: positive(outputReserveTokens, 16000),
    safetyMarginTokens: positive(safetyMarginTokens, 4096),
    estimatorId: estimator?.mode === 'universal_tel'
      || estimator?.mode === 'unavailable'
      || estimator?.mode === undefined
      ? 'universal-tel'
      : `configured:${estimator.mode}`,
    estimatorVersion: Number.isSafeInteger(estimator?.version) && Number(estimator?.version) > 0
      ? String(estimator?.version)
      : '1'
  }
}

export function contextBuildSettingsFromConfig(
  config: Readonly<HarnessConfig>,
  reference = config.roles.agent.model
): ContextBuildSettings {
  const contextWindowTokens = configuredModelForReference(config, reference)?.contextWindowTokens ?? null
  return resolveContextBuildSettings(
    config.contextProjection,
    config.compaction,
    contextWindowTokens,
    config.contextBudget?.outputReserveTokens ?? 16000,
    config.contextBudget?.safetyMarginTokens ?? 4096,
    config.tokenizer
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

export function deriveWorkContextSourceDigest(input: {
  readonly fullContextSourceDigest: string
  readonly fullContextRevision: number
  readonly fullContextHighWater: number
  readonly compactionBoundary: string | null
  readonly segments: readonly ProviderNeutralSegment[]
}): string {
  return digestJson({
    version: 'work-context-source-v1',
    full_context_source_digest: input.fullContextSourceDigest,
    full_context_revision: input.fullContextRevision,
    full_context_high_water: input.fullContextHighWater,
    compaction_boundary: input.compactionBoundary,
    segments: input.segments
  })
}

export function prepareWorkContext(input: {
  readonly fullContextRevision: number
  readonly fullContextHighWater: number
  readonly compactionBoundary: string | null
  readonly fullContextSourceDigest: string
  readonly workContextSourceDigest?: string
  readonly segments: readonly ProviderNeutralSegment[]
  readonly settings: ContextBuildSettings
  readonly configDigest: string
  readonly requestContextFrameDigest?: string
  readonly tokenizer?: TokenizerPort
  readonly overridesById?: ReadonlyMap<string, OverrideInput>
  /** Pending input is counted for the request budget but is not part of Work Context until BeginStep commits it. */
  readonly pendingSegments?: readonly ProviderNeutralSegment[]
  /** A matching in-process projection can be reused after the new preflight estimate is calculated. */
  readonly existingProjection?: ProjectionResult
}): WorkContextPreparation {
  const tokenizer = input.tokenizer ?? universalTelTokenizer
  const { units: baseUnits, overridesByUnit } = unitsToContextUnits(
    input.segments,
    input.overridesById ?? new Map()
  )
  const pendingUnits = unitsToContextUnits(input.pendingSegments ?? [], new Map()).units
  const requestUnits = [...baseUnits, ...pendingUnits]
  const workContextSourceDigest = input.workContextSourceDigest ?? deriveWorkContextSourceDigest({
    fullContextSourceDigest: input.fullContextSourceDigest,
    fullContextRevision: input.fullContextRevision,
    fullContextHighWater: input.fullContextHighWater,
    compactionBoundary: input.compactionBoundary,
    segments: input.segments
  })
  const requestContextFrameDigest = input.requestContextFrameDigest ?? digestJson({
    version: 'request-context-frame-v1',
    work_context_source_digest: workContextSourceDigest,
    segments: input.segments,
    pending_segments: input.pendingSegments ?? [],
    provider_fixed_input_tokens: input.settings.providerFixedInputTokens,
    output_reserve_tokens: input.settings.outputReserveTokens,
    safety_margin_tokens: input.settings.safetyMarginTokens
  })
  const preflightTokenEstimate = estimateUnits(
    requestUnits,
    tokenizer,
    input.settings,
    requestContextFrameDigest,
    'preflight'
  )
  const threshold = input.settings.inputThresholdTokens
  const exceedsThreshold = threshold !== null
    && preflightTokenEstimate.value !== null
    && preflightTokenEstimate.value > threshold
  const identityProjection: ProjectionResult = {
    units: baseUnits.map((unit) => ({ unit, text: unit.text, metadata: {}, decision: null })),
    decisions: [],
    diagnostics: []
  }
  const rawProjection = exceedsThreshold
    ? input.existingProjection ?? projectContext({
      units: baseUnits,
      overridesByUnit,
      tokenizer,
      limits: input.settings.limits,
      configDigest: input.configDigest,
      stageVersion: input.settings.stageVersion
    })
    : identityProjection
  const projection = exceedsThreshold
    ? enrichProjectionDecisions(
        rawProjection,
        { ...input, estimatorVersion: input.settings.estimatorVersion },
        workContextSourceDigest,
        requestContextFrameDigest,
        tokenizer
      )
    : rawProjection
  const projectedUnits = projection.units.map((entry) => ({
    ...entry.unit,
    text: entry.text
  }))
  const postProjectionTokenEstimate = exceedsThreshold
    ? estimateUnits(
        [...projectedUnits, ...pendingUnits],
        tokenizer,
        input.settings,
        requestContextFrameDigest,
        'post_projection'
      )
    : null
  const stillExceedsThreshold = threshold !== null
    && (postProjectionTokenEstimate === null
      || postProjectionTokenEstimate.value === null
      || postProjectionTokenEstimate.value > threshold)
  const decision = threshold === null
    ? 'reuse'
    : preflightTokenEstimate.value === null
      ? 'reject'
      : !exceedsThreshold
        ? 'reuse'
        : stillExceedsThreshold ? 'compact' : 'local_project'
  const projected = projectedSegments(input.segments, projection)
  const localTransformDigest = digestJson({
    version: 'work-context-local-transform-v1',
    decision,
    projection_decisions: projection.decisions,
    diagnostics: projection.diagnostics
  })
  const workContextRevision = input.fullContextRevision + (decision === 'reuse' ? 0 : 1)
  const workContextDigest = digestJson({
    version: 'work-context-v1',
    full_context_revision: input.fullContextRevision,
    full_context_high_water: input.fullContextHighWater,
    work_context_revision: workContextRevision,
    work_context_source_digest: workContextSourceDigest,
    request_context_frame_digest: requestContextFrameDigest,
    local_transform_digest: localTransformDigest,
    segments: projected
  })
  const sourceMap = projected.map((segment) => ({
    output_context_item_id: segment.context_item_id,
    source_item_ids: segment.source_item_ids
  }))
  const budgetPlan = {
    budget_verified: preflightTokenEstimate.confidence === 'verified'
      && (postProjectionTokenEstimate === null || postProjectionTokenEstimate.confidence === 'verified'),
    decision,
    context_window_tokens: input.settings.contextWindowTokens,
    output_reserve_tokens: input.settings.outputReserveTokens,
    safety_margin_tokens: input.settings.safetyMarginTokens,
    provider_fixed_input_tokens: input.settings.providerFixedInputTokens,
    input_threshold_tokens: threshold,
    preflight_token_estimate: preflightTokenEstimate,
    post_projection_token_estimate: postProjectionTokenEstimate,
    pending_input_segment_count: pendingUnits.length,
    work_context_source_digest: workContextSourceDigest,
    request_context_frame_digest: requestContextFrameDigest,
    stage_summary: projectionStageSummary(projection),
    diagnostic: decision === 'reuse'
      ? 'within_input_threshold'
      : decision === 'local_project'
        ? 'local_work_context_projection_applied'
        : decision === 'compact' ? 'requires_llm_compaction' : 'input_estimate_unavailable'
  } as const
  const snapshot = freezeDeep({
    fullContextRevision: input.fullContextRevision,
    fullContextHighWater: input.fullContextHighWater,
    compactionBoundary: input.compactionBoundary,
    workContextRevision,
    workContextDigest,
    workContextSourceDigest,
    requestContextFrameDigest,
    localTransformDigest,
    sourceMap,
    preflightTokenEstimate,
    postProjectionTokenEstimate
  })
  return {
    snapshot,
    segments: projected,
    projection,
    budgetPlan
  }
}

export function assembleContextProjection(
  segments: readonly ProviderNeutralSegment[],
  overridesById: ReadonlyMap<string, OverrideInput>,
  settings: ContextBuildSettings,
  configDigest: string,
  tokenizer: TokenizerPort = universalTelTokenizer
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
        const tokens = tokenizer.countTokens(unit.text, 'safe')
        return tokens === null ? null : total + tokens
      }, 0)
    : null
  const budgetPlan = buildContextBudgetPlan({
    contextWindowTokens: settings.contextWindowTokens,
    outputReserveTokens: settings.outputReserveTokens,
    safetyMarginTokens: settings.safetyMarginTokens,
    effectiveContextTokens,
    estimateConfidence: effectiveContextTokens === null
      ? 'unknown'
      : tokenizer.reliable === false ? 'estimated' : 'verified',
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
): readonly ProjectedProviderNeutralSegment[] {
  const bySource = new Map(segments.map((segment) => [segment.unit_id, segment]))
  return projection.units.map((projected) => {
    const segment = bySource.get(projected.unit.unitId)
    return {
      unit_id: projected.unit.unitId,
      context_item_id: segment?.context_item_id
        ?? projected.unit.sourceItemIds[0]
        ?? projected.unit.unitId,
      turn_group_id: projected.unit.turnGroupId,
      kind: projected.unit.kind,
      role: projected.unit.role,
      text: projected.text,
      part_id: projected.unit.partId,
      call_id: projected.unit.callId,
      capability_id: projected.unit.capabilityId,
      artifact_ids: projected.unit.artifactIds,
      outcome: projected.unit.outcome,
      error_code: projected.unit.errorCode,
      outcome_unknown: projected.unit.outcomeUnknown,
      source_item_ids: projected.unit.sourceItemIds,
      applied_override_ids: segment?.applied_override_ids ?? [],
      fact_digest: segment?.fact_digest ?? digestJson({
        version: 'projected-unit-fact-v1',
        unit: projected.unit
      }),
      source_version: segment?.source_version ?? 0,
      projection: projected.metadata,
      projection_decision: projected.decision
    }
  })
}

function estimateUnits(
  units: readonly ContextUnit[],
  tokenizer: TokenizerPort,
  settings: ContextBuildSettings,
  frameDigest: string,
  phase: 'preflight' | 'post_projection'
): TokenEstimate {
  let expectedValue = 0
  let safeValue = 0
  for (const unit of units) {
    const estimate = tokenizer.estimateTokens(unit.text)
    if (estimate === null) {
      return {
        value: null,
        expectedValue: null,
        safeValue: null,
        confidence: 'unknown',
        estimatorId: settings.estimatorId,
        estimatorVersion: settings.estimatorVersion,
        inputDigest: digestJson({ version: 'token-estimate-v1', phase, frameDigest, units }),
        inputThresholdTokens: settings.inputThresholdTokens
      }
    }
    expectedValue += estimate.expected
    safeValue += estimate.safe
  }
  return {
    value: safeValue,
    expectedValue,
    safeValue,
    confidence: tokenizer.reliable === false ? 'estimated' : 'verified',
    estimatorId: settings.estimatorId,
    estimatorVersion: settings.estimatorVersion,
    inputDigest: digestJson({ version: 'token-estimate-v1', phase, frameDigest, units }),
    inputThresholdTokens: settings.inputThresholdTokens
  }
}

function enrichProjectionDecisions(
  projection: ProjectionResult,
  input: {
    readonly fullContextRevision: number
    readonly fullContextHighWater: number
    readonly configDigest: string
    readonly estimatorVersion: string
  },
  workContextSourceDigest: string,
  requestContextFrameDigest: string,
  tokenizer: TokenizerPort
): ProjectionResult {
  const decisions = projection.decisions.map((decision) => ({
    ...decision,
    full_context_revision: input.fullContextRevision,
    full_context_high_water: input.fullContextHighWater,
    work_context_source_digest: workContextSourceDigest,
    request_context_frame_digest: requestContextFrameDigest,
    estimator_id: tokenizer.id,
    estimator_version: input.estimatorVersion
  }))
  const byDecisionKey = new Map(decisions.map((decision) => [
    `${decision.anchor_context_item_id}\u0000${decision.stage}\u0000${decision.decision_key}`,
    decision
  ]))
  return {
    ...projection,
    units: projection.units.map((entry) => entry.decision === null
      ? entry
      : {
          ...entry,
          decision: byDecisionKey.get(
            `${entry.decision.anchor_context_item_id}\u0000${entry.decision.stage}\u0000${entry.decision.decision_key}`
          ) ?? entry.decision
        }),
    decisions
  }
}

function projectionStageSummary(
  projection: ProjectionResult
): Readonly<Record<ProjectionStage, 'not_run' | 'applied' | 'skipped' | 'failed'>> {
  const stages: readonly ProjectionStage[] = [
    'tool_result_budget', 'snip', 'microcompact', 'context_collapse'
  ]
  return Object.fromEntries(stages.map((stage) => [
    stage,
    projection.decisions.some((decision) => decision.stage === stage) ? 'applied' : 'skipped'
  ])) as Readonly<Record<ProjectionStage, 'not_run' | 'applied' | 'skipped' | 'failed'>>
}

function nullableEstimateNumber(value: unknown): number | null {
  return value === null || value === undefined
    ? null
    : typeof value === 'number' && Number.isFinite(value) ? value : null
}

function freezeDeep<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value !== 'object' || value === null || seen.has(value)) return value
  seen.add(value)
  for (const child of Object.values(value as Readonly<Record<string, unknown>>)) freezeDeep(child, seen)
  return Object.freeze(value)
}
