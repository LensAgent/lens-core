import { digest } from '../core/codec.js'
import type { Json, ModelMessage } from '../core/domain.js'
import type { HarnessConfig } from '../config/schema.js'
import type { Document } from '../store/store.js'
import { systemBlockOrders, type ContextSource, type PreparedContext } from './context.js'
import type { ResolvedProfile } from './profile.js'

type UnitKind = 'UserIntent' | 'TaskConstraint' | 'Observation' | 'ToolInvocation' | 'ToolReceipt' | 'Failure' | 'Checkpoint'

export interface PreparationDiagnostics {
  readonly agentIr: Json
  readonly executive: Json
}

export function derivePromptSources(prepared: PreparedContext, profile: ResolvedProfile,
  historyIds: readonly string[], roles: readonly string[]): { readonly version: number; readonly entries: Record<string, Json>[] } {
  const entries: Record<string, Json>[] = []
  const add = (category: string, layer: string, content: string, ordinal: number, extra: Readonly<Record<string, Json>> = {}): void => {
    entries.push({ category, layer, content_digest: digest(content), included_in_request: true,
      request_ordinal: ordinal, request_role: roles[ordinal] ?? null, ...extra })
  }
  for (const [ordinal, block] of prepared.prefixBlocks.entries()) {
    const source = { block_id: block.id, order: systemBlockOrders[block.id] }
    const content = block.message.content
    switch (block.id) {
      case 'profile.system':
        add('profile', profile.id === 'generic-v1' ? 'built_in_profile' : 'model_harness_profile', content, ordinal,
          { ...source, profile_id: profile.id, source_version: profile.value.systemPrompt.sourceVersion })
        break
      case 'user.system':
        add('user_system_prompt', 'user_config', content, ordinal, { ...source, source_version: block.message.metadata?.prompt_version ?? null })
        break
      case 'workspace.instructions':
        add('workspace', 'project', content, ordinal, source)
        break
      case 'agent.instructions':
        add('override', 'agent', content, ordinal, { ...source, target_kind: 'agent' })
        break
    }
  }
  const items = new Map((prepared.source.workingItems ?? prepared.source.items).map(item => [item.id, item]))
  const historyOrdinal = new Map<string, number>()
  for (let i = 0; i < historyIds.length; i++) {
    const historyId = historyIds[i]
    if (historyId !== undefined && !historyOrdinal.has(historyId)) historyOrdinal.set(historyId, i)
  }
  const overrideByKey = new Map<string, Document>()
  for (const entry of prepared.source.overrides) {
    const key = `${string(entry.target_kind)}\0${string(entry.target_id)}`
    if (!overrideByKey.has(key)) overrideByKey.set(key, entry)
  }
  for (const message of prepared.messages) {
    if (message.contextItemId === undefined) continue
    const ordinal = historyOrdinal.get(message.contextItemId)
    if (ordinal === undefined) continue
    const item = items.get(message.contextItemId)
    const metadata = message.metadata
    if (metadata?.purpose === 'runtime_context') {
      add('runtime_context', 'environment', message.content, ordinal, { context_item_id: message.contextItemId, blocks: metadata.blocks ?? [] })
    } else if (metadata?.purpose === 'skill') {
      add('skill', 'agent_context', message.content, ordinal, {
        context_item_id: message.contextItemId,
        capability_id: typeof metadata.capability_id === 'string' ? metadata.capability_id : null
      })
    } else if (metadata?.purpose === 'initial_prompt') {
      add('initial_prompt', metadata.prompt_source === 'config' ? 'user_config' : 'agent_context', message.content, ordinal,
        { context_item_id: message.contextItemId, source_version: metadata.prompt_version ?? null })
    } else if (message.role === 'system') {
      add('context_instruction', 'agent_context', message.content, ordinal, { context_item_id: message.contextItemId })
    }
    const override = item === undefined ? undefined : overrideByKey.get(`${string(item.kind)}\0${string(item.source_id)}`)
    if (override !== undefined && typeof override.instructions === 'string') {
      add('override', 'context_item', override.instructions, ordinal, { context_item_id: message.contextItemId, target_kind: string(override.target_kind) })
    }
  }
  return { version: 1, entries }
}

export function deriveCompactionPromptSources(prepared: PreparedContext, profile: ResolvedProfile,
  messages: readonly ModelMessage[], historyIds: readonly string[], roles: readonly string[], reusePrefix: boolean,
  userInstruction?: { readonly version: number; readonly content: string }): Json {
  const entries = reusePrefix
    ? derivePromptSources({ ...prepared, messages: messages.slice(0, -1) }, profile, historyIds, roles).entries
    : [{ category: 'profile', layer: profile.id === 'generic-v1' ? 'built_in_profile' : 'model_harness_profile',
      content_digest: digest(messages[0]?.content ?? ''), included_in_request: true, request_ordinal: 0,
      request_role: roles[0] ?? null, profile_id: profile.id, source_version: profile.value.systemPrompt.sourceVersion }]
  const userSystem = messages[1]
  if (!reusePrefix && userSystem?.metadata?.purpose === 'user_system_prompt') {
    entries.push({ category: 'user_system_prompt', layer: 'user_config', content_digest: digest(userSystem.content), included_in_request: true,
      request_ordinal: 1, request_role: roles[1] ?? null, source_version: userSystem.metadata.prompt_version ?? null })
  }
  const instructionIndex = reusePrefix ? messages.length - 1 : messages.length - 2
  const ordinal = reusePrefix ? historyIds.length - 1 : instructionIndex
  entries.push({ category: 'compaction_instruction', layer: userInstruction === undefined ? 'built_in' : 'composed', content_digest: digest(messages[instructionIndex]?.content ?? ''),
    included_in_request: true, request_ordinal: ordinal, request_role: roles[ordinal] ?? null })
  if (userInstruction !== undefined) entries.push({ category: 'compaction_instruction', layer: 'user_config', content_digest: digest(userInstruction.content),
    included_in_request: true, request_ordinal: ordinal, request_role: roles[ordinal] ?? null, source_version: userInstruction.version })
  return { version: 1, entries }
}

export function derivePreparationDiagnostics(source: ContextSource, config: HarnessConfig): PreparationDiagnostics {
  const units = source.items.map((item, index) => unit(item, index + 1))
  const agentIrDigest = digest({ version: 'agent-ir-v1', units })
  const intents = units.filter((entry) => entry.kind === 'UserIntent')
  const evidence = units.filter((entry) => entry.kind === 'ToolReceipt' || entry.kind === 'Failure')
  const checkpoint = units.findLast((entry) => entry.kind === 'Checkpoint')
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
        : typeof item.metadata === 'object' && item.metadata !== null && 'purpose' in item.metadata && item.metadata.purpose === 'runtime_context' ? 'Observation'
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
