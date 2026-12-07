import { assertContextBoundaries } from '../core/context-boundaries.js'
import { fail, type ModelMessage } from '../core/domain.js'
import type { HarnessConfig } from '../config/schema.js'
import type { PreparedContext } from './context.js'
import { estimateModelMessages } from './model.js'

export function compactionThreshold(config: HarnessConfig, reference: string, window: number): number {
  const slash = reference.indexOf('/')
  const provider = config.providers[reference.slice(0, slash)]
  const model = provider?.models[reference.slice(slash + 1)]
  return model?.compactionThresholdTokens ?? provider?.compactionThresholdTokens ?? Math.max(window - 25000, Math.ceil(window * 0.95))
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
  let cut = boundaries.legalCuts.findLast((position) => position <= naiveCut) ?? 0
  const legal = new Set(boundaries.legalCuts)
  // Prefer a nearby real turn boundary. Spend at most one additional tail budget;
  // an arbitrarily long business turn must never become a hard atomic group.
  let extraTokens = 0
  for (let candidate = cut; candidate > 0; candidate -= 1) {
    const next = history[candidate]
    const previous = history[candidate - 1]
    if (next === undefined || previous === undefined) break
    const nextItem = source.get(next.contextItemId ?? '')
    const previousItem = source.get(previous.contextItemId ?? '')
    if (legal.has(candidate) && nextItem?.kind === 'message' && next.role === 'user' && next.metadata?.purpose !== 'runtime_context' &&
      (nextItem.turn_group_id === undefined || nextItem.turn_group_id !== previousItem?.turn_group_id)) {
      cut = candidate
      break
    }
    extraTokens += estimateModelMessages([previous], prepared.budgetRoute).expected
    if (extraTokens > 5000) break
  }
  const covered = history.slice(0, cut)
  if (covered.length === 0) fail('COMPACTION_NOT_NEEDED', 409, 'No complete history block remains before the retained 5000-token tail.')
  const coveredIds = new Set(covered.map((message) => message.contextItemId))
  return {
    ids: covered.map((message) => message.contextItemId as string),
    messages: prepared.messages.filter((message) => message.metadata?.purpose !== 'runtime_context' && (message.contextItemId === undefined || coveredIds.has(message.contextItemId)
      || (source.get(message.contextItemId)?.kind === 'message' && message.role === 'system')))
  }
}
