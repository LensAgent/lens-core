import { digestJson } from '../../shared/codec.js'

export const AGENT_IR_COMPILER_ID = 'core.agent-ir'
export const AGENT_IR_COMPILER_VERSION = '1'

export type AgentIrKind =
  | 'UserIntent'
  | 'TaskConstraint'
  | 'Decision'
  | 'Observation'
  | 'ArtifactReference'
  | 'ToolInvocation'
  | 'ToolReceipt'
  | 'Mutation'
  | 'Verification'
  | 'Checkpoint'
  | 'Failure'
  | 'AgentSpawn'
  | 'AgentMessage'
  | 'AgentResult'

export interface AgentIrInputUnit {
  readonly unit_id: string
  readonly context_item_id: string
  readonly kind: 'message' | 'result' | 'artifact' | 'compaction'
  readonly role: 'system' | 'user' | 'assistant' | 'tool'
  readonly semantic_kind?: AgentIrKind
  readonly text: string
  readonly fact_digest: string
  readonly source_version: number
  readonly source_item_ids?: readonly string[]
  readonly part_id?: string | null
  readonly call_id?: string | null
  readonly capability_id?: string | null
  readonly artifact_ids?: readonly string[]
  readonly outcome?: string | null
  readonly error_code?: string | null
  readonly outcome_unknown?: boolean
}

export interface AgentIrSource {
  readonly id: string
  readonly ids: readonly string[]
  readonly version: string
  readonly digest: string
}

export interface AgentIrUnit {
  readonly ordinal: number
  readonly kind: AgentIrKind
  readonly role: AgentIrInputUnit['role']
  readonly content: string
  readonly source: AgentIrSource
  readonly contextItemId: string
  readonly partId: string | null
  readonly callId: string | null
  readonly capabilityId: string | null
  readonly artifactIds: readonly string[]
  readonly outcome: string | null
  readonly errorCode: string | null
  readonly outcomeUnknown: boolean
  readonly digest: string
}

export interface AgentIr {
  readonly compiler: {
    readonly id: typeof AGENT_IR_COMPILER_ID
    readonly version: typeof AGENT_IR_COMPILER_VERSION
  }
  readonly units: readonly AgentIrUnit[]
  readonly sourceMap: readonly {
    readonly ordinal: number
    readonly source: AgentIrSource
  }[]
  readonly digest: string
}

export function compileAgentIr(input: readonly AgentIrInputUnit[]): AgentIr {
  const units = input.map((candidate, index) => compileUnit(candidate, index + 1))
  const sourceMap = units.map((unit) => ({ ordinal: unit.ordinal, source: unit.source }))
  return freezeDeep({
    compiler: { id: AGENT_IR_COMPILER_ID, version: AGENT_IR_COMPILER_VERSION },
    units,
    sourceMap,
    digest: digestJson({
      version: 'agent-ir-v1',
      compiler: { id: AGENT_IR_COMPILER_ID, version: AGENT_IR_COMPILER_VERSION },
      units
    })
  })
}

function compileUnit(input: AgentIrInputUnit, ordinal: number): AgentIrUnit {
  if (input.unit_id.length === 0 || input.context_item_id.length === 0 || input.fact_digest.length === 0) {
    throw new TypeError(`Agent IR input ${ordinal} is missing source identity.`)
  }
  if (!Number.isSafeInteger(input.source_version) || input.source_version < 0) {
    throw new TypeError(`Agent IR input ${ordinal} has an invalid source version.`)
  }
  const sourceIds = [...new Set(input.source_item_ids ?? [input.context_item_id])]
  const source: AgentIrSource = {
    id: input.unit_id,
    ids: sourceIds,
    version: String(input.source_version),
    digest: input.fact_digest
  }
  const base = {
    ordinal,
    kind: classify(input),
    role: input.role,
    content: input.text,
    source,
    contextItemId: input.context_item_id,
    partId: input.part_id ?? null,
    callId: input.call_id ?? null,
    capabilityId: input.capability_id ?? null,
    artifactIds: [...(input.artifact_ids ?? [])],
    outcome: input.outcome ?? null,
    errorCode: input.error_code ?? null,
    outcomeUnknown: input.outcome_unknown ?? false
  }
  return {
    ...base,
    digest: digestJson({ version: 'agent-ir-unit-v1', ...base })
  }
}

function classify(input: AgentIrInputUnit): AgentIrKind {
  if (input.semantic_kind !== undefined) return input.semantic_kind
  if (input.kind === 'artifact') return 'ArtifactReference'
  if (input.kind === 'result' || input.role === 'tool') {
    return input.error_code === null || input.error_code === undefined ? 'ToolReceipt' : 'Failure'
  }
  if (input.kind === 'compaction') return 'Checkpoint'
  if (input.call_id !== null && input.call_id !== undefined) return 'ToolInvocation'
  if (input.role === 'user') return 'UserIntent'
  if (input.role === 'system') return 'TaskConstraint'
  return 'Observation'
}

function freezeDeep<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value !== 'object' || value === null || seen.has(value)) return value
  seen.add(value)
  for (const child of Object.values(value as Readonly<Record<string, unknown>>)) freezeDeep(child, seen)
  return Object.freeze(value)
}
