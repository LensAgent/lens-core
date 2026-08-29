import { digestJson } from '../../shared/codec.js'

export type ProjectionStage =
  | 'tool_result_budget'
  | 'snip'
  | 'microcompact'
  | 'context_collapse'

export type TokenizerMode = 'expected' | 'safe'

export interface TokenizerEstimate {
  readonly expected: number
  readonly safe: number
  readonly characters: number
  readonly expectedTokensPerChar: number
  readonly safeTokensPerChar: number
}

export interface TokenizerPort {
  readonly id: string
  readonly version: string
  readonly available: boolean
  readonly reliable?: boolean
  estimateTokens(text: string): TokenizerEstimate | null
  countTokens(text: string, mode?: TokenizerMode): number | null
  slice(text: string, maxTokens: number, mode?: TokenizerMode): { readonly text: string; readonly tokenCount: number } | null
  sliceTail(text: string, maxTokens: number, mode?: TokenizerMode): { readonly text: string; readonly tokenCount: number } | null
}

export const unavailableTokenizer: TokenizerPort = Object.freeze({
  id: 'v1-unavailable',
  version: '0',
  available: false,
  estimateTokens: () => null,
  countTokens: () => null,
  slice: () => null,
  sliceTail: () => null
})

export interface ProjectionLimits {
  readonly toolResultMaxTokens: number
  readonly snipTriggerTokens: number
  readonly snipRetainedTokens: number
  readonly microcompactTriggerTokens: number
  readonly microcompactProjectedTokens: number
  readonly contextCollapseTriggerTokens: number
  readonly contextCollapseProjectedTokens: number
  readonly preservedSegmentTokens: number
  readonly minimumEligiblePrefixTokens: number
}

export interface ContextUnit {
  readonly unitId: string
  readonly turnGroupId: string
  readonly kind: 'message' | 'result' | 'artifact' | 'compaction'
  readonly role: 'system' | 'user' | 'assistant' | 'tool'
  readonly text: string
  readonly sourceItemIds: readonly string[]
  readonly partId: string | null
  readonly callId: string | null
  readonly capabilityId: string | null
  readonly artifactIds: readonly string[]
  readonly outcome: string | null
  readonly errorCode: string | null
  readonly outcomeUnknown: boolean
}

export interface AppliedOverride {
  readonly id: string
  readonly mode: 'replace' | 'append_note'
  readonly body: string
}

export interface ProjectionDecision {
  readonly anchor_context_item_id: string
  readonly stage: ProjectionStage
  readonly decision_key: string
  readonly source_set_digest: string
  readonly override_set_digest: string
  readonly tokenizer_id: string
  readonly stage_version: string
  readonly config_digest: string
  readonly full_context_revision?: number
  readonly full_context_high_water?: number
  readonly work_context_source_digest?: string
  readonly request_context_frame_digest?: string
  readonly estimator_id?: string
  readonly estimator_version?: string
  readonly decision_json: Readonly<Record<string, unknown>>
}

export interface ProjectedUnit {
  readonly unit: ContextUnit
  readonly text: string
  readonly metadata: Readonly<Record<string, unknown>>
  readonly decision: ProjectionDecision | null
}

export interface ProjectionDiagnostic {
  readonly code: string
  readonly message: string
}

export interface ProjectionResult {
  readonly units: readonly ProjectedUnit[]
  readonly decisions: readonly ProjectionDecision[]
  readonly diagnostics: readonly ProjectionDiagnostic[]
}

export interface ContextBudgetPlan {
  readonly budget_verified: boolean
  readonly decision: 'proceed' | 'project' | 'compact' | 'reject'
  readonly context_window_tokens: number | null
  readonly output_reserve_tokens: number
  readonly safety_margin_tokens: number
  readonly available_input_tokens: number | null
  readonly effective_context_tokens: number | null
  readonly stage_summary: Readonly<Record<ProjectionStage, number>>
  readonly diagnostic: string
}

type EstimateConfidence = 'verified' | 'estimated' | 'unknown'

interface LayerResult {
  readonly units: readonly ProjectedUnit[]
  readonly decisions: readonly ProjectionDecision[]
  readonly diagnostics: readonly ProjectionDiagnostic[]
}

export function buildContextBudgetPlan(input: {
  readonly contextWindowTokens: number | null
  readonly outputReserveTokens: number
  readonly safetyMarginTokens: number
  readonly effectiveContextTokens: number | null
  readonly estimateConfidence: EstimateConfidence
  readonly stageCounts: Readonly<Record<ProjectionStage, number>>
}): ContextBudgetPlan {
  const contextWindow = input.contextWindowTokens
  if (contextWindow === null || input.effectiveContextTokens === null) {
    return {
      budget_verified: false,
      decision: 'proceed',
      context_window_tokens: null,
      output_reserve_tokens: input.outputReserveTokens,
      safety_margin_tokens: input.safetyMarginTokens,
      available_input_tokens: null,
      effective_context_tokens: null,
      stage_summary: input.stageCounts,
      diagnostic: contextWindow === null
        ? 'context_window_unavailable'
        : input.estimateConfidence === 'unknown'
          ? 'token_estimate_unavailable'
          : 'token_estimate_not_available'
    }
  }
  const available = Math.max(0, contextWindow - input.outputReserveTokens - input.safetyMarginTokens)
  const decision = input.effectiveContextTokens <= available ? 'proceed' : 'compact'
  const budgetVerified = input.estimateConfidence === 'verified'
  return {
    budget_verified: budgetVerified,
    decision,
    context_window_tokens: contextWindow,
    output_reserve_tokens: input.outputReserveTokens,
    safety_margin_tokens: input.safetyMarginTokens,
    available_input_tokens: available,
    effective_context_tokens: input.effectiveContextTokens,
    stage_summary: input.stageCounts,
    diagnostic: decision === 'proceed'
      ? budgetVerified ? 'within_budget' : 'within_budget_estimated'
      : 'requires_compaction'
  }
}

export function projectContext(input: {
  readonly units: readonly ContextUnit[]
  readonly overridesByUnit: ReadonlyMap<string, readonly AppliedOverride[]>
  readonly tokenizer: TokenizerPort
  readonly limits: ProjectionLimits
  readonly configDigest: string
  readonly stageVersion: string
}): ProjectionResult {
  if (!input.tokenizer.available) {
    return {
      units: input.units.map((unit) => ({
        unit,
        text: unit.text,
        metadata: {},
        decision: null
      })),
      decisions: [],
      diagnostics: [{
        code: 'tokenizer_unavailable',
        message: 'The v1 tokenizer is unavailable; token-threshold Projection layers are skipped.'
      }]
    }
  }
  let current: readonly ProjectedUnit[] = input.units.map((unit) => ({
    unit,
    text: unit.text,
    metadata: {},
    decision: null
  }))
  const decisions: ProjectionDecision[] = []
  const diagnostics: ProjectionDiagnostic[] = []
  const stageCounts: Record<ProjectionStage, number> = {
    tool_result_budget: 0,
    snip: 0,
    microcompact: 0,
    context_collapse: 0
  }
  const layers: readonly {
    readonly stage: ProjectionStage
    readonly apply: (units: readonly ProjectedUnit[]) => LayerResult
  }[] = [
    {
      stage: 'tool_result_budget',
      apply: (units) => applyToolResultBudget(units, input, stageCounts)
    },
    {
      stage: 'snip',
      apply: (units) => applySnip(units, input, stageCounts)
    },
    {
      stage: 'microcompact',
      apply: (units) => applyMicrocompact(units, input, stageCounts, decisions, diagnostics)
    },
    {
      stage: 'context_collapse',
      apply: (units) => applyContextCollapse(units, input, stageCounts, decisions, diagnostics)
    }
  ]
  for (const layer of layers) {
    const result = layer.apply(current)
    current = result.units
    decisions.push(...result.decisions)
    diagnostics.push(...result.diagnostics)
  }
  return {
    units: current,
    decisions: dedupeDecisions(decisions),
    diagnostics: dedupeDiagnostics(diagnostics)
  }
}

function applyToolResultBudget(
  units: readonly ProjectedUnit[],
  input: {
    readonly tokenizer: TokenizerPort
    readonly limits: ProjectionLimits
    readonly configDigest: string
    readonly stageVersion: string
    readonly overridesByUnit: ReadonlyMap<string, readonly AppliedOverride[]>
  },
  stageCounts: Record<ProjectionStage, number>
): LayerResult {
  const decisions: ProjectionDecision[] = []
  const projected = units.map((entry) => {
    if (entry.unit.kind !== 'result') return entry
    const tokens = input.tokenizer.countTokens(entry.text, 'safe')
    if (tokens === null || tokens <= input.limits.toolResultMaxTokens) return entry
    const projectedText = projectHeadTail(
      entry.text,
      input.limits.toolResultMaxTokens,
      input.tokenizer,
      `[Tool Result Budget: ${entry.unit.sourceItemIds.join(',')} omitted tokens]`
    )
    if (projectedText === null) return entry
    stageCounts.tool_result_budget += 1
    const metadata = {
      stage: 'tool_result_budget' as const,
      source_object_ids: entry.unit.sourceItemIds,
      artifact_ids: entry.unit.artifactIds,
      reason: 'result_exceeds_tool_result_budget',
      omitted_tokens: tokens - input.limits.toolResultMaxTokens,
      read_route: entry.unit.sourceItemIds.map((id) => `/api/v1/context/${id}`)
    }
    return {
      ...entry,
      text: projectedText,
      metadata,
      decision: makeDecision(
        entry,
        'tool_result_budget',
        input,
        metadata,
        entry.unit.sourceItemIds[0] ?? entry.unit.unitId
      )
    }
  })
  for (const entry of projected) {
    if (entry.decision !== null) decisions.push(entry.decision)
  }
  return { units: projected, decisions, diagnostics: [] }
}

function applySnip(
  units: readonly ProjectedUnit[],
  input: {
    readonly tokenizer: TokenizerPort
    readonly limits: ProjectionLimits
    readonly configDigest: string
    readonly stageVersion: string
    readonly overridesByUnit: ReadonlyMap<string, readonly AppliedOverride[]>
  },
  stageCounts: Record<ProjectionStage, number>
): LayerResult {
  const decisions: ProjectionDecision[] = []
  const projected = units.map((entry) => {
    if (entry.unit.kind !== 'message') return entry
    const tokens = input.tokenizer.countTokens(entry.text, 'safe')
    if (tokens === null || tokens <= input.limits.snipTriggerTokens) return entry
    const projectedText = projectHeadTail(
      entry.text,
      input.limits.snipRetainedTokens,
      input.tokenizer,
      `[snip: ${entry.unit.sourceItemIds.join(',')} omitted tokens]`
    )
    if (projectedText === null) return entry
    stageCounts.snip += 1
    const metadata = {
      stage: 'snip' as const,
      source_object_ids: entry.unit.sourceItemIds,
      part_id: entry.unit.partId,
      reason: 'text_part_exceeds_snip_trigger',
      omitted_tokens: tokens - input.limits.snipRetainedTokens
    }
    return {
      ...entry,
      text: projectedText,
      metadata,
      decision: makeDecision(
        entry,
        'snip',
        input,
        metadata,
        entry.unit.sourceItemIds[0] ?? entry.unit.unitId
      )
    }
  })
  for (const entry of projected) {
    if (entry.decision !== null) decisions.push(entry.decision)
  }
  return { units: projected, decisions, diagnostics: [] }
}

function applyMicrocompact(
  units: readonly ProjectedUnit[],
  input: {
    readonly tokenizer: TokenizerPort
    readonly limits: ProjectionLimits
    readonly configDigest: string
    readonly stageVersion: string
    readonly overridesByUnit: ReadonlyMap<string, readonly AppliedOverride[]>
  },
  stageCounts: Record<ProjectionStage, number>,
  decisions: ProjectionDecision[],
  diagnostics: ProjectionDiagnostic[]
): LayerResult {
  const recent = selectRecentGroups(units, input.tokenizer, input.limits.preservedSegmentTokens)
  const prefixTokens = olderPrefixTokens(units, recent, input.tokenizer)
  if (prefixTokens !== null && prefixTokens < input.limits.minimumEligiblePrefixTokens) {
    diagnostics.push({
      code: 'projection_skipped_prefix_too_small',
      message: 'The microcompact prefix is below the minimum eligible size.'
    })
    return { units, decisions: [], diagnostics: [] }
  }
  const byGroup = new Map<string, ProjectedUnit[]>()
  for (const entry of units) {
    const group = byGroup.get(entry.unit.turnGroupId) ?? []
    group.push(entry)
    byGroup.set(entry.unit.turnGroupId, group)
  }
  const projected: ProjectedUnit[] = []
  for (const entry of units) {
    const groupId = entry.unit.turnGroupId
    if (recent.has(groupId)) {
      projected.push(entry)
      continue
    }
    if (projected.some((item) => item.unit.turnGroupId === groupId)) continue
    const group = byGroup.get(groupId) ?? []
    const toolUnits = group.filter((item) => item.unit.callId !== null || item.unit.kind === 'result')
    if (toolUnits.length === 0) {
      projected.push(...group)
      continue
    }
    const groupTokens = input.tokenizer.countTokens(
      group.map((item) => item.text).join('\n'),
      'safe'
    )
    if (groupTokens === null || groupTokens <= input.limits.microcompactTriggerTokens) {
      projected.push(...group)
      continue
    }
    const call = group.find((item) => item.unit.callId !== null)?.unit
    const result = group.find((item) => item.unit.kind === 'result')?.unit
    const summary = [
      '[microcompact] Tool turn',
      `call_id=${call?.callId ?? 'unknown'}`,
      `capability=${call?.capabilityId ?? 'unknown'}`,
      `outcome=${result?.outcome ?? 'unknown'}`,
      `outcome_unknown=${result?.outcomeUnknown ?? false}`,
      result?.errorCode === null ? '' : `error=${result?.errorCode ?? ''}`,
      `artifact_ids=${result?.artifactIds.join(',') ?? ''}`,
      `omitted_tokens=${groupTokens - input.limits.microcompactProjectedTokens}`
    ].filter((line) => line.length > 0).join('\n')
    stageCounts.microcompact += 1
    const sourceIds = group.flatMap((item) => item.unit.sourceItemIds)
    const metadata = {
      stage: 'microcompact' as const,
      source_object_ids: sourceIds,
      call_id: call?.callId ?? null,
      capability_id: call?.capabilityId ?? null,
      outcome: result?.outcome ?? null,
      outcome_unknown: result?.outcomeUnknown ?? false,
      error_code: result?.errorCode ?? null,
      artifact_ids: result?.artifactIds ?? [],
      reason: 'tool_turn_exceeds_microcompact_trigger',
      omitted_tokens: groupTokens - input.limits.microcompactProjectedTokens
    }
    const collapsedUnit: ContextUnit = {
      ...group[0]?.unit ?? entry.unit,
      unitId: `microcompact:${groupId}`,
      kind: 'message',
      role: 'tool',
      text: summary,
      sourceItemIds: sourceIds,
      partId: null,
      callId: call?.callId ?? null,
      capabilityId: call?.capabilityId ?? null,
      artifactIds: result?.artifactIds ?? []
    }
    projected.push({
      unit: collapsedUnit,
      text: summary,
      metadata,
      decision: makeDecision(
        { unit: collapsedUnit, text: summary, metadata, decision: null },
        'microcompact',
        input,
        metadata,
        sourceIds[0] ?? collapsedUnit.unitId,
        group.flatMap((item) => input.overridesByUnit.get(item.unit.unitId) ?? []),
        group.map((item) => ({ unit: item.unit, text: item.text }))
      )
    })
  }
  for (const entry of projected) {
    if (entry.decision !== null) decisions.push(entry.decision)
  }
  return { units: projected, decisions: [], diagnostics: [] }
}

function applyContextCollapse(
  units: readonly ProjectedUnit[],
  input: {
    readonly tokenizer: TokenizerPort
    readonly limits: ProjectionLimits
    readonly configDigest: string
    readonly stageVersion: string
    readonly overridesByUnit: ReadonlyMap<string, readonly AppliedOverride[]>
  },
  stageCounts: Record<ProjectionStage, number>,
  decisions: ProjectionDecision[],
  diagnostics: ProjectionDiagnostic[]
): LayerResult {
  const recent = selectRecentGroups(units, input.tokenizer, input.limits.preservedSegmentTokens)
  const prefixTokens = olderPrefixTokens(units, recent, input.tokenizer)
  if (prefixTokens !== null && prefixTokens < input.limits.minimumEligiblePrefixTokens) {
    diagnostics.push({
      code: 'projection_skipped_prefix_too_small',
      message: 'The Context Collapse prefix is below the minimum eligible size.'
    })
    return { units, decisions: [], diagnostics: [] }
  }
  const projected: ProjectedUnit[] = []
  let fragment: ProjectedUnit[] = []
  const flush = (): void => {
    if (fragment.length === 0) return
    const firstEntry = fragment[0]
    if (firstEntry === undefined) return
    const eligible = fragment.every((item) =>
      item.unit.kind === 'message' && item.unit.role === 'assistant' && item.unit.callId === null
    )
    const text = fragment.map((item) => item.text).join('\n')
    const tokens = input.tokenizer.countTokens(text, 'safe')
    if (eligible && tokens !== null && tokens > input.limits.contextCollapseTriggerTokens) {
      const sourceIds = fragment.flatMap((item) => item.unit.sourceItemIds)
      const headTail = projectHeadTail(
        text,
        input.limits.contextCollapseProjectedTokens,
        input.tokenizer,
        `[Context Collapse: ${sourceIds.join(',')} omitted tokens]`
      ) ?? text
      stageCounts.context_collapse += 1
      const metadata = {
        stage: 'context_collapse' as const,
        source_object_ids: sourceIds,
        roles: fragment.map((item) => item.unit.role),
        reason: 'assistant_text_fragment_exceeds_collapse_trigger',
        omitted_tokens: tokens - input.limits.contextCollapseProjectedTokens
      }
      const collapsedUnit: ContextUnit = {
        ...firstEntry.unit,
        unitId: `context_collapse:${sourceIds[0] ?? 'fragment'}`,
        text: headTail,
        sourceItemIds: sourceIds
      }
      projected.push({
        unit: collapsedUnit,
        text: headTail,
        metadata,
        decision: makeDecision(
          { unit: collapsedUnit, text: headTail, metadata, decision: null },
          'context_collapse',
          input,
          metadata,
          sourceIds[0] ?? collapsedUnit.unitId,
          fragment.flatMap((item) => input.overridesByUnit.get(item.unit.unitId) ?? []),
          fragment.map((item) => ({ unit: item.unit, text: item.text }))
        )
      })
    } else {
      projected.push(...fragment)
    }
    fragment = []
  }
  for (const entry of units) {
    if (recent.has(entry.unit.turnGroupId) || entry.unit.kind !== 'message') {
      flush()
      projected.push(entry)
      continue
    }
    fragment.push(entry)
  }
  flush()
  for (const entry of projected) {
    if (entry.decision !== null) decisions.push(entry.decision)
  }
  return { units: projected, decisions: [], diagnostics: [] }
}

function projectHeadTail(
  text: string,
  budget: number,
  tokenizer: TokenizerPort,
  prefix: string
): string | null {
  const prefixTokens = tokenizer.countTokens(prefix, 'safe')
  if (prefixTokens === null) return null
  const remaining = Math.max(1, budget - prefixTokens)
  const headBudget = Math.ceil(remaining / 2)
  const tailBudget = Math.floor(remaining / 2)
  const head = tokenizer.slice(text, headBudget, 'safe')
  const tail = tokenizer.sliceTail(text, tailBudget, 'safe')
  if (head === null || tail === null || head.text.length + tail.text.length >= text.length) return null
  return `${prefix}\n${head.text}\n...[omitted]...\n${tail.text}`
}

function selectRecentGroups(
  units: readonly ProjectedUnit[],
  tokenizer: TokenizerPort,
  preservedSegmentTokens: number
): ReadonlySet<string> {
  const recent = new Set<string>()
  let tokens = 0
  const ordered: string[] = []
  for (const entry of units) {
    if (!ordered.includes(entry.unit.turnGroupId)) ordered.push(entry.unit.turnGroupId)
  }
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const groupId = ordered[index]
    if (groupId === undefined) continue
    const group = units.filter((entry) => entry.unit.turnGroupId === groupId)
    const groupTokens = tokenizer.countTokens(group.map((item) => item.text).join('\n'), 'safe')
    if (groupTokens === null) continue
    if (tokens > 0 && tokens + groupTokens > preservedSegmentTokens) break
    recent.add(groupId)
    tokens += groupTokens
  }
  return recent
}

function olderPrefixTokens(
  units: readonly ProjectedUnit[],
  recent: ReadonlySet<string>,
  tokenizer: TokenizerPort
): number | null {
  const older = units
    .filter((entry) => !recent.has(entry.unit.turnGroupId))
    .map((entry) => entry.text)
    .join('\n')
  return older.length === 0 ? 0 : tokenizer.countTokens(older, 'safe')
}

function makeDecision(
  entry: ProjectedUnit,
  stage: ProjectionStage,
  input: {
    readonly tokenizer: TokenizerPort
    readonly configDigest: string
    readonly stageVersion: string
    readonly overridesByUnit: ReadonlyMap<string, readonly AppliedOverride[]>
  },
  metadata: Readonly<Record<string, unknown>>,
  anchorItemId: string,
  overrides?: readonly AppliedOverride[],
  sourceUnits?: readonly { readonly unit: ContextUnit; readonly text: string }[]
): ProjectionDecision {
  const source = (sourceUnits ?? [{ unit: entry.unit, text: entry.text }]).map(({ unit, text }) => ({
    unit_id: unit.unitId,
    turn_group_id: unit.turnGroupId,
    kind: unit.kind,
    role: unit.role,
    text,
    source_item_ids: unit.sourceItemIds,
    part_id: unit.partId,
    call_id: unit.callId,
    capability_id: unit.capabilityId,
    artifact_ids: unit.artifactIds,
    outcome: unit.outcome,
    error_code: unit.errorCode,
    outcome_unknown: unit.outcomeUnknown
  }))
  const applied = overrides ?? input.overridesByUnit.get(entry.unit.unitId) ?? []
  return {
    anchor_context_item_id: anchorItemId,
    stage,
    decision_key: `${stage}:${entry.unit.unitId}`,
    source_set_digest: digestJson(source),
    override_set_digest: digestJson(applied.map((item) => ({
      id: item.id,
      mode: item.mode,
      body: item.body
    }))),
    tokenizer_id: input.tokenizer.id,
    stage_version: input.stageVersion,
    config_digest: input.configDigest,
    decision_json: {
      ...metadata,
      projected_text_digest: digestJson(entry.text)
    }
  }
}

function dedupeDecisions(
  decisions: readonly ProjectionDecision[]
): readonly ProjectionDecision[] {
  const seen = new Set<string>()
  const unique: ProjectionDecision[] = []
  for (const decision of decisions) {
    const key = `${decision.anchor_context_item_id}\u0000${decision.stage}\u0000${decision.decision_key}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(decision)
  }
  return unique
}

function dedupeDiagnostics(
  diagnostics: readonly ProjectionDiagnostic[]
): readonly ProjectionDiagnostic[] {
  const seen = new Set<string>()
  const unique: ProjectionDiagnostic[] = []
  for (const diagnostic of diagnostics) {
    if (seen.has(diagnostic.code)) continue
    seen.add(diagnostic.code)
    unique.push(diagnostic)
  }
  return unique
}
