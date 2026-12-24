import { assertContextBoundaries } from '../core/context-boundaries.js'
import { fail, type ModelMessage } from '../core/domain.js'
import { ownEntry } from '../config/lookup.js'
import type { HarnessConfig } from '../config/schema.js'
import type { PreparedContext } from './context.js'
import { estimateModelMessages } from './model.js'

export function compactionThreshold(config: HarnessConfig, reference: string, window: number): number {
  const slash = reference.indexOf('/')
  const provider = slash > 0 ? ownEntry(config.providers, reference.slice(0, slash)) : undefined
  const model = slash > 0 ? ownEntry(provider?.models, reference.slice(slash + 1)) : undefined
  const fallback = window > 12000 ? Math.min(window - 12000, Math.ceil(window * 0.95)) : Math.max(1, Math.ceil(window * 0.75))
  return model?.compactionThresholdTokens ?? provider?.compactionThresholdTokens ?? fallback
}

/** Keep at least 5000 estimated tokens, rounded outward to whole messages/tool exchanges. */
export function compactionRange(prepared: PreparedContext): { readonly ids: readonly string[]; readonly messages: readonly ModelMessage[] } {
  const source = new Map(prepared.source.items.map((item) => [item.id, item]))
  const history = prepared.messages.filter((message) => {
    const item = source.get(message.contextItemId ?? '')
    return item !== undefined && !(item.kind === 'message' && item.role === 'system')
  })
  const boundaries = assertContextBoundaries(history, { allowOpenTail: true, unsettledItemIds: prepared.source.unsettledItemIds ?? [] })
  let retained = 0
  let naiveCut = history.length
  while (naiveCut > 0 && retained < 5000) {
    naiveCut -= 1
    retained += estimateModelMessages(history.slice(naiveCut, naiveCut + 1), prepared.budgetRoute).expected
  }
  const cut = boundaries.legalCuts.findLast((position) => position <= naiveCut) ?? 0
  const covered = history.slice(0, cut)
  if (covered.length === 0) fail('COMPACTION_NOT_NEEDED', 409, 'No complete history block remains before the retained 5000-token tail.')
  const coveredIds = new Set(covered.map((message) => message.contextItemId))
  return {
    ids: covered.map((message) => message.contextItemId as string),
    messages: prepared.messages.filter((message) => message.metadata?.purpose !== 'runtime_context' && (message.contextItemId === undefined || coveredIds.has(message.contextItemId)
      || (source.get(message.contextItemId)?.kind === 'message' && message.role === 'system')))
  }
}
