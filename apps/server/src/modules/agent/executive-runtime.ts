import { digestJson } from '../../shared/codec.js'
import type { AgentIr, AgentIrSource, AgentIrUnit } from './ir.js'

export interface ExplicitVerificationContract {
  readonly id: string
  readonly description: string
  readonly source: AgentIrSource
}

export interface ExplicitVerificationDefinition {
  readonly id: string
  readonly description: string
}

export type SupplementalEvidenceKind = 'ModelAttempt' | 'WorkspaceReceipt'

export interface SupplementalEvidenceInput {
  readonly id: string
  readonly kind: SupplementalEvidenceKind
  readonly source: AgentIrSource
  readonly outcomeUnknown: boolean
  readonly digest: string
}

export interface SubagentBarrierMemberInput {
  readonly agentId: string
  readonly activeRunIds: readonly string[]
  readonly source: AgentIrSource
  readonly digest: string
}

export interface ExecutiveDerivationSources {
  readonly supplementalEvidence: readonly SupplementalEvidenceInput[]
  readonly subagents: readonly SubagentBarrierMemberInput[]
  readonly previousProgress: {
    readonly evidenceSetDigest: string
    readonly zeroGainStreak: number
  } | null
}

type EvidenceReceiptKind = AgentIrUnit['kind'] | SupplementalEvidenceKind

export interface ExecutiveSnapshot {
  readonly userIntentLedger: readonly {
    readonly id: string
    readonly source: AgentIrSource
    readonly digest: string
  }[]
  readonly verificationContract: readonly ExplicitVerificationContract[]
  readonly evidenceReceipts: readonly {
    readonly id: string
    readonly kind: EvidenceReceiptKind
    readonly source: AgentIrSource
    readonly outcomeUnknown: boolean
    readonly digest: string
  }[]
  readonly workingCheckpoint: {
    readonly source: AgentIrSource
    readonly digest: string
  } | null
  readonly checkpoint: {
    readonly source: AgentIrSource
    readonly digest: string
  } | null
  readonly progressGuard: {
    readonly evidenceGain: number
    readonly evidenceSetDigest: string
    readonly zeroGainStreak: number
  }
  readonly subagentBarrier: {
    readonly status: 'clear' | 'waiting'
    readonly blocking: false
    readonly members: readonly {
      readonly agentId: string
      readonly activeRunIds: readonly string[]
      readonly source: AgentIrSource
      readonly digest: string
    }[]
    readonly digest: string
  }
  readonly completionGate: {
    readonly status: 'not_configured' | 'pending_explicit_verification'
    readonly blocking: false
  }
  readonly digest: string
}

export function deriveExecutiveSnapshot(
  ir: AgentIr,
  explicitVerification: readonly ExplicitVerificationContract[] = [],
  sources: ExecutiveDerivationSources = EMPTY_DERIVATION_SOURCES
): ExecutiveSnapshot {
  const userIntentLedger = ir.units
    .filter((unit) => unit.kind === 'UserIntent')
    .map((unit) => ({ id: `intent:${unit.digest}`, source: unit.source, digest: unit.digest }))
  const irEvidence = ir.units
    .filter(isEvidence)
    .map((unit) => ({
      id: `evidence:${unit.digest}`,
      kind: unit.kind,
      source: unit.source,
      outcomeUnknown: unit.outcomeUnknown,
      digest: unit.digest
    }))
  const evidenceReceipts = dedupeEvidence([
    ...irEvidence,
    ...sources.supplementalEvidence.map((receipt) => structuredClone(receipt))
  ])
  const evidenceSetDigest = digestJson({
    version: 'executive-evidence-set-v1',
    receipts: evidenceReceipts.map((receipt) => ({
      id: receipt.id,
      kind: receipt.kind,
      source_digest: receipt.source.digest,
      outcome_unknown: receipt.outcomeUnknown,
      digest: receipt.digest
    }))
  })
  const evidenceGain = sources.previousProgress === null
    ? evidenceReceipts.length
    : sources.previousProgress.evidenceSetDigest === evidenceSetDigest ? 0 : 1
  const zeroGainStreak = evidenceGain === 0
    ? (sources.previousProgress?.zeroGainStreak ?? 0) + 1
    : 0
  const workingCheckpoint = makeWorkingCheckpoint(evidenceReceipts)
  const checkpointUnit = [...ir.units].reverse().find((unit) => unit.kind === 'Checkpoint')
  const checkpoint = checkpointUnit === undefined
    ? null
    : { source: checkpointUnit.source, digest: checkpointUnit.digest }
  const subagentMembers = [...sources.subagents]
    .sort((left, right) => compareCodePoint(left.agentId, right.agentId))
    .map((member) => structuredClone(member))
  const subagentBarrier = {
    status: subagentMembers.some((member) => member.activeRunIds.length > 0)
      ? 'waiting' as const
      : 'clear' as const,
    blocking: false as const,
    members: subagentMembers,
    digest: digestJson({ version: 'subagent-barrier-v1', members: subagentMembers })
  }
  const base = {
    userIntentLedger,
    verificationContract: explicitVerification.map((contract) => structuredClone(contract)),
    evidenceReceipts,
    workingCheckpoint,
    checkpoint,
    progressGuard: {
      evidenceGain,
      evidenceSetDigest,
      zeroGainStreak
    },
    subagentBarrier,
    completionGate: {
      status: explicitVerification.length === 0
        ? 'not_configured' as const
        : 'pending_explicit_verification' as const,
      blocking: false as const
    }
  }
  return freezeDeep({ ...base, digest: digestJson({ version: 'executive-snapshot-v2', ...base }) })
}

export function verificationContractsFromConfig(
  definitions: readonly ExplicitVerificationDefinition[]
): readonly ExplicitVerificationContract[] {
  return Object.freeze(definitions.map((definition) => {
    const sourceId = `config:executive.verification:${definition.id}`
    return freezeDeep({
      id: definition.id,
      description: definition.description,
      source: {
        id: sourceId,
        ids: [sourceId],
        version: '1',
        digest: digestJson({ version: 'explicit-verification-config-v1', ...definition })
      }
    })
  }))
}

export function executiveDiagnostics(snapshot: ExecutiveSnapshot): Readonly<Record<string, unknown>> {
  return Object.freeze({
    snapshot_digest: snapshot.digest,
    intent_count: snapshot.userIntentLedger.length,
    verification_count: snapshot.verificationContract.length,
    evidence_count: snapshot.evidenceReceipts.length,
    evidence_gain: snapshot.progressGuard.evidenceGain,
    evidence_set_digest: snapshot.progressGuard.evidenceSetDigest,
    zero_gain_streak: snapshot.progressGuard.zeroGainStreak,
    working_checkpoint_digest: snapshot.workingCheckpoint?.digest ?? null,
    checkpoint_digest: snapshot.checkpoint?.digest ?? null,
    subagent_barrier_status: snapshot.subagentBarrier.status,
    subagent_barrier_blocking: snapshot.subagentBarrier.blocking,
    subagent_barrier_digest: snapshot.subagentBarrier.digest,
    subagent_active_count: snapshot.subagentBarrier.members.filter(
      (member) => member.activeRunIds.length > 0
    ).length,
    completion_gate_status: snapshot.completionGate.status,
    completion_gate_blocking: false
  })
}

const EMPTY_DERIVATION_SOURCES: ExecutiveDerivationSources = Object.freeze({
  supplementalEvidence: Object.freeze([]),
  subagents: Object.freeze([]),
  previousProgress: null
})

function dedupeEvidence(
  receipts: readonly ExecutiveSnapshot['evidenceReceipts'][number][]
): readonly ExecutiveSnapshot['evidenceReceipts'][number][] {
  const byId = new Map<string, ExecutiveSnapshot['evidenceReceipts'][number]>()
  for (const receipt of receipts) byId.set(receipt.id, receipt)
  return [...byId.values()].sort((left, right) =>
    compareCodePoint(`${left.kind}\u0000${left.id}`, `${right.kind}\u0000${right.id}`)
  )
}

function makeWorkingCheckpoint(
  receipts: readonly ExecutiveSnapshot['evidenceReceipts'][number][]
): ExecutiveSnapshot['workingCheckpoint'] {
  if (receipts.length === 0) return null
  const ids = [...new Set(receipts.flatMap((receipt) => receipt.source.ids))].sort(compareCodePoint)
  const sourceDigest = digestJson({
    version: 'working-checkpoint-source-v1',
    receipts: receipts.map((receipt) => ({ id: receipt.id, digest: receipt.digest }))
  })
  const source: AgentIrSource = {
    id: 'executive:working-checkpoint',
    ids,
    version: '1',
    digest: sourceDigest
  }
  return {
    source,
    digest: digestJson({ version: 'working-checkpoint-v1', source })
  }
}

function compareCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function isEvidence(unit: AgentIrUnit): boolean {
  return unit.kind === 'ToolReceipt'
    || unit.kind === 'ArtifactReference'
    || unit.kind === 'AgentResult'
    || unit.kind === 'Verification'
    || unit.kind === 'Failure'
}

function freezeDeep<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value !== 'object' || value === null || seen.has(value)) return value
  seen.add(value)
  for (const child of Object.values(value as Readonly<Record<string, unknown>>)) freezeDeep(child, seen)
  return Object.freeze(value)
}
