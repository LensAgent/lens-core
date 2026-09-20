import { fail, type ModelMessage } from '../core/domain.js'
import type { HarnessConfig } from '../config/schema.js'
import type { PreparedContext } from './context.js'
import { estimateRequest } from './tokenizer.js'

export function compactionThreshold(config: HarnessConfig, reference: string, window: number): number {
  const slash = reference.indexOf('/')
  const provider = config.providers[reference.slice(0, slash)]
  const model = provider?.models[reference.slice(slash + 1)]
  return model?.compactionThresholdTokens ?? provider?.compactionThresholdTokens ?? Math.max(window - 25000, Math.ceil(window * 0.95))
}

/** Keep at least 5000 estimated tokens, rounded outward to whole messages/tool exchanges. */
export function compactionRange(prepared: PreparedContext): { readonly ids: readonly string[]; readonly messages: readonly ModelMessage[] } {
  const source = new Map(prepared.source.items.map((item) => [item.id, item]))
  const history = prepared.fullMessages.filter((message) => {
    const item = source.get(message.contextItemId ?? '')
    return item !== undefined && !(item.kind === 'message' && item.role === 'system')
  })
  const blocks: ModelMessage[][] = []
  const pending = new Set<string>()
  for (const message of history) {
    if (pending.size === 0) blocks.push([])
    blocks.at(-1)?.push(message)
    for (const call of message.toolCalls ?? []) pending.add(call.id)
    if (message.toolCallId !== undefined) pending.delete(message.toolCallId)
  }
  let retained = 0
  let boundary = blocks.length
  while (boundary > 0 && retained < 5000) {
    boundary -= 1
    retained += estimateRequest(blocks[boundary]).expected
  }
  const covered = blocks.slice(0, boundary).flat()
  if (covered.length === 0) fail('COMPACTION_NOT_NEEDED', 409, 'No complete history block remains before the retained 5000-token tail.')
  return {
    ids: covered.map((message) => message.contextItemId as string),
    messages: [...prepared.fullMessages.filter((message) => message.contextItemId === undefined || (source.get(message.contextItemId)?.kind === 'message' && message.role === 'system')), ...covered]
  }
}
