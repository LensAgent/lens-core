import { digest } from '../core/codec.js'
import type { Json } from '../core/domain.js'
import type { HarnessConfig } from '../config/schema.js'
import type { Document } from '../store/store.js'
import type { ContextSource } from './context.js'

type UnitKind = 'UserIntent' | 'TaskConstraint' | 'Observation' | 'ToolInvocation' | 'ToolReceipt' | 'Failure' | 'Checkpoint'

export interface PreparationDiagnostics {
  readonly agentIr: Json
  readonly executive: Json
}

export function derivePreparationDiagnostics(source: ContextSource, config: HarnessConfig): PreparationDiagnostics {
  const units = source.items.map((item, index) => unit(item, index + 1))
  const agentIrDigest = digest({ version: 'agent-ir-v1', units })
  const intents = units.filter((entry) => entry.kind === 'UserIntent')
  const evidence = units.filter((entry) => entry.kind === 'ToolReceipt' || entry.kind === 'Failure')
  const checkpoint = [...units].reverse().find((entry) => entry.kind === 'Checkpoint')
  const verification = config.executive.verification.map((entry) => ({
    id: entry.id,
    description: entry.description,
    source_digest: digest({ version: 'executive-verification-v1', id: entry.id, description: entry.description })
  }))
  const evidenceDigest = digest({
    version: 'executive-evidence-v1',
    evidence: evidence.map((entry) => typeof entry.digest === 'string' ? entry.digest : '')
  })
  const executive = {
    version: 'executive-snapshot-v1',
    intent_count: intents.length,
    verification,
    evidence_count: evidence.length,
    evidence_set_digest: evidenceDigest,
    checkpoint_digest: checkpoint?.digest ?? null,
    completion_gate_status: verification.length === 0 ? 'not_configured' : 'pending_explicit_verification'
  } as const
  return {
    agentIr: {
      compiler_id: 'core.agent-ir',
      compiler_version: '1',
      unit_count: units.length,
      digest: agentIrDigest
    },
    executive: { ...executive, digest: digest(executive as unknown as Json) }
  }
}

function unit(item: Document, ordinal: number): Readonly<Record<string, Json>> {
  const role = string(item.role)
  const itemKind = string(item.kind)
  const kind: UnitKind = itemKind === 'compaction' ? 'Checkpoint'
    : itemKind === 'tool_calls' ? 'ToolInvocation'
      : itemKind === 'result' ? resultKind(item)
        : role === 'user' ? 'UserIntent'
          : role === 'system' ? 'TaskConstraint'
            : 'Observation'
  const source = {
    id: string(item.source_id),
    version: number(item.revision),
    digest: digest({
      source_id: string(item.source_id),
      revision: number(item.revision),
      content: string(item.content)
    })
  }
  const base = { ordinal, kind, role, source }
  return { ...base, digest: digest(base as unknown as Json) }
}

function resultKind(item: Document): UnitKind {
  try {
    const value = JSON.parse(string(item.content)) as Readonly<Record<string, unknown>>
    return value.error_code === null || value.error_code === undefined ? 'ToolReceipt' : 'Failure'
  } catch {
    return 'ToolReceipt'
  }
}

function string(value: Json | undefined): string {
  return typeof value === 'string' ? value : ''
}

function number(value: Json | undefined): number {
  return typeof value === 'number' ? value : 0
}
