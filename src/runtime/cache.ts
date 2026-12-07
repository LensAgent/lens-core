import { assertContextBoundaries } from '../core/context-boundaries.js'
import { fail, type Json, type ModelMessage } from '../core/domain.js'
import type { ModelMessage as AiMessage } from 'ai'

export type CacheTtl = '5m' | '1h' | '30m' | '12h'

export interface PrefixEntry {
  readonly ordinal: number
  readonly prefixDigest: string
  readonly prefixTokens: number
  readonly blocks: number
}
export interface CacheCandidate {
  readonly ordinal: number
  readonly kind: 'tools' | 'system_start' | 'system' | 'summary' | 'user' | 'tool_group' | 'tail' | 'user_mark' | 'previous_prefix' | 'lookback_anchor'
  readonly status: 'applied' | 'rejected'
  readonly reason: string | null
}

/** Anthropic counts consecutive client tool-use/result runs as one lookback position.
 * Match the SDK's user/tool and assistant grouping, including tool-use reordering
 * within each thinking-delimited assistant segment. Tool definitions are external.
 */
export function anthropicCachePositions(messages: readonly AiMessage[]): readonly number[] {
  let count = 0
  let group: 'system' | 'user' | 'assistant' | undefined
  let assistantTools = false
  let resultRun = false
  return messages.map((message) => {
    const nextGroup = message.role === 'tool' ? 'user' : message.role
    if (nextGroup !== group) {
      assistantTools = false
      resultRun = false
      group = nextGroup
    }
    if (message.role === 'system') {
      const changes = message.providerOptions?.anthropic?.toolChanges
      if (changes !== undefined && !Array.isArray(changes)) fail('MODEL_CACHE_POSITION_UNSUPPORTED', 400, 'Anthropic system tool changes must be an array.')
      count += (message.content !== '' || !changes?.length ? 1 : 0) + (changes?.length ?? 0)
    } else if (typeof message.content === 'string') {
      count += 1
      resultRun = false
    } else {
      for (const part of message.content) {
        if (part.type === 'tool-approval-request' || part.type === 'tool-approval-response') continue
        if (part.type === 'text') {
          if (part.text === '' && (message.role === 'user' || part.providerOptions === undefined)) continue
          count += 1
          resultRun = false
        } else if (part.type === 'image' || (part.type === 'file' && message.role === 'user')) {
          count += 1
          resultRun = false
        } else if (part.type === 'reasoning') {
          const metadata = part.providerOptions?.anthropic
          if (typeof metadata?.signature === 'string' || typeof metadata?.redactedData === 'string') {
            count += 1
            assistantTools = false
          }
        } else if (part.type === 'tool-call' && part.providerExecuted !== true) {
          if (!assistantTools) count += 1
          assistantTools = true
        } else if ((part.type === 'tool-call' && part.providerExecuted === true || part.type === 'tool-result' && message.role === 'assistant') &&
          (part.toolName === 'web_search' || part.toolName === 'native_web_search')) {
          count += 1
          resultRun = false
        } else if (part.type === 'tool-result' && message.role === 'tool') {
          if (!resultRun) count += 1
          resultRun = true
        } else {
          fail('MODEL_CACHE_POSITION_UNSUPPORTED', 400, `Cannot determine Anthropic cache positions for ${message.role} ${part.type}.`)
        }
      }
    }
    return count
  })
}

/** Select semantic cuts, never an interior of a tool protocol group. */
export function selectCacheBreakpoints(messages: readonly ModelMessage[], entries: readonly PrefixEntry[], options: {
  readonly mode: string; readonly maximum: number; readonly minimum: number
  readonly positions: readonly string[]; readonly supported: readonly boolean[]; readonly toolsTokens: number; readonly hasTools: boolean; readonly ttl: CacheTtl
  readonly previous?: Json | undefined
}) {
  const legal = new Set(assertContextBoundaries(messages).legalCuts)
  const candidates: { ordinal: number; kind: CacheCandidate['kind']; priority: number }[] = []
  const add = (ordinal: number, kind: CacheCandidate['kind'], priority: number): void => { if (ordinal >= 0) candidates.push({ ordinal, kind, priority }) }
  if (options.hasTools) candidates.push({ ordinal: -1, kind: 'tools', priority: 80 })
  const firstSystem = messages.findIndex((m) => m.role === 'system')
  const lastSystem = messages.findLastIndex((m) => m.role === 'system')
  if (firstSystem !== lastSystem) add(firstSystem, 'system_start', 90)
  add(lastSystem, 'system', 85)
  add(messages.findLastIndex((m) => m.metadata?.purpose === 'compaction'), 'summary', 60)
  add(messages.findLastIndex((m) => m.role === 'user' && m.metadata?.purpose !== 'todo_reminder' && m.metadata?.purpose !== 'runtime_context'), 'user', 65)
  add(messages.findLastIndex((m, i) => m.role === 'tool' && legal.has(i + 1)), 'tool_group', 70)
  add(messages.length - 1, 'tail', 100)
  for (const [ordinal, message] of messages.entries()) {
    if (userCacheMark(message)) add(ordinal, 'user_mark', 120)
  }
  const previous = record(options.previous)
  const oldEntries = previous?.entries
  const oldPoints = previous?.breakpoints
  const last = entries.at(-1)
  if (Array.isArray(oldEntries) && Array.isArray(oldPoints) && last !== undefined) {
    let previousPrefix = -1
    for (const value of oldPoints as readonly Json[]) {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) continue
      const old = record((oldEntries as readonly Json[])[value])
      const current = entries[value]
      if (current === undefined || old?.prefixDigest !== current.prefixDigest) continue
      // OpenAI needs an explicit lookup boundary; Anthropic needs an anchor beyond its lookback window.
      if (options.mode === 'openai-explicit' || (options.mode === 'anthropic' && last.blocks - current.blocks >= 20)) {
        previousPrefix = Math.max(previousPrefix, value)
      }
    }
    // One matching boundary leaves room to write the growing tail instead of retaining every old point.
    add(previousPrefix, options.mode === 'anthropic' ? 'lookback_anchor' : 'previous_prefix', 110)
  }
  const selected = new Set<number>()
  const reports: CacheCandidate[] = []
  for (const candidate of candidates.sort((a, b) => b.priority - a.priority || b.ordinal - a.ordinal)) {
    const message = messages[candidate.ordinal]
    const entry = entries[candidate.ordinal]
    const explicit = options.mode === 'anthropic' || options.mode === 'openai-explicit'
    const mark = message === undefined ? undefined : cacheMark(message, options.mode)
    let reason = !explicit ? 'cache_mode' : mark !== undefined && mark.error !== null ? mark.error : !legal.has(candidate.ordinal + 1) ? 'inside_tool_group'
      : candidate.ordinal === -1 ? (options.mode !== 'anthropic' || !options.positions.includes('tool') ? 'unsupported_position' : options.toolsTokens < options.minimum ? 'below_minimum' : selected.size >= options.maximum ? 'breakpoint_budget' : null)
      : !options.supported[candidate.ordinal] ? 'unsupported_block'
      : !options.positions.includes(message?.role === 'system' ? 'system' : 'message') ? 'unsupported_position'
      : (entry?.prefixTokens ?? 0) < options.minimum ? 'below_minimum'
      : selected.has(candidate.ordinal) ? 'duplicate_position'
      : selected.size >= options.maximum ? 'breakpoint_budget' : null
    if (reason === null && options.mode === 'anthropic') {
      const marked = [...selected, candidate.ordinal].sort((a, b) => a - b).flatMap((ordinal) => {
        const item = messages[ordinal]
        const ttl = item === undefined ? undefined : cacheMark(item, options.mode).ttl
        return ttl === undefined ? [] : [ttl]
      })
      const short = marked.indexOf('5m')
      if (short >= 0 && marked.slice(short + 1).includes('1h')) reason = 'ttl_order'
    }
    reports.push({ ordinal: candidate.ordinal, kind: candidate.kind, status: reason === null ? 'applied' : 'rejected', reason })
    if (reason === null) selected.add(candidate.ordinal)
  }
  const breakpoints = [...selected].sort((a, b) => a - b)
  const ttls: Record<string, CacheTtl> = {}
  for (const ordinal of breakpoints) {
    const explicitTtl = (index: number) => messages[index] === undefined ? undefined : cacheMark(messages[index], options.mode).ttl
    ttls[ordinal] = options.mode === 'openai-explicit' ? explicitTtl(ordinal) ?? options.ttl
      : breakpoints.some((index) => index <= ordinal && explicitTtl(index) === '5m') ? '5m'
      : breakpoints.some((index) => index >= ordinal && explicitTtl(index) === '1h') ? '1h' : options.ttl
  }
  return { breakpoints, candidates: reports, ttls }
}

export function userCacheMark(message: ModelMessage): boolean {
  const options = record(message.metadata?.providerOptions)
  const anthropic = record(options?.anthropic)
  const openai = record(options?.openai)
  return message.metadata?.cache_prefix === true || anthropic?.cacheControl !== undefined || anthropic?.cache_control !== undefined || openai?.promptCacheBreakpoint !== undefined
}

export function cacheMark(message: ModelMessage, mode: string): { error: string | null; ttl?: CacheTtl } {
  const options = record(message.metadata?.providerOptions)
  const anthropic = record(options?.anthropic)
  const openai = record(options?.openai)
  const control = anthropic?.cacheControl ?? anthropic?.cache_control
  const point = openai?.promptCacheBreakpoint
  if (control !== undefined) {
    if (mode !== 'anthropic') return { error: 'user_mark_provider_mismatch' }
    const value = record(control)
    if (value?.type !== 'ephemeral' || (value.ttl !== undefined && value.ttl !== '5m' && value.ttl !== '1h')) return { error: 'invalid_user_mark' }
    return { error: null, ...(value.ttl === undefined ? {} : { ttl: value.ttl }) }
  }
  if (point !== undefined) {
    const value = record(point)
    if (mode !== 'openai-explicit' || value?.mode !== 'explicit' || (value.ttl !== undefined && value.ttl !== '30m' && value.ttl !== '12h')) return { error: 'invalid_user_mark' }
    return { error: null, ...(value.ttl === undefined ? {} : { ttl: value.ttl }) }
  }
  return { error: null }
}

/** Local reusable-prefix estimates are not server hit counts. */
export function compareCachePrefix(previous: Json | undefined, current: {
  readonly entries: readonly { readonly prefixDigest: string; readonly prefixTokens: number }[]
  readonly model?: string; readonly systemDigest?: string; readonly toolsDigest?: string; readonly routeDigest?: string
  readonly toolsTokens?: number; readonly historyKinds?: readonly string[]; readonly snippedIds?: readonly string[]
  readonly historyIds?: readonly string[]; readonly requestOptionsDigest?: string
}) {
  const plan = record(record(previous)?.cache_plan)
  const entries = plan?.entries
  if (!Array.isArray(entries)) return { comparison: 'unavailable', unchangedPrefixMessages: 0, unchangedPrefixTokens: 0, reasons: ['no_previous_request'] }
  let count = 0
  while (count < current.entries.length && count < entries.length && record((entries as readonly Json[])[count])?.prefixDigest === current.entries[count]?.prefixDigest) count += 1
  const reasons: string[] = []
  for (const [field, reason] of [['model', 'model_switch'], ['routeDigest', 'route_change'], ['systemDigest', 'system_change'], ['toolsDigest', 'tool_schema_change'], ['requestOptionsDigest', 'request_options_change']] as const) {
    if (current[field] !== undefined && plan?.[field] !== current[field]) reasons.push(reason)
  }
  const oldSnips = Array.isArray(plan?.snippedIds) ? plan.snippedIds : []
  if (current.snippedIds?.some((id) => !oldSnips.includes(id))) reasons.push('snip')
  const oldIds = Array.isArray(plan?.historyIds) ? plan.historyIds : []
  if (current.historyKinds?.some((kind, i) => kind === 'compaction' && !oldIds.includes(current.historyIds?.[i] ?? ''))) reasons.push('compact')
  if (current.historyKinds?.some((kind, i) => kind === 'todo_reminder' && !oldIds.includes(current.historyIds?.[i] ?? ''))) reasons.push('todo_reminder')
  if (reasons.length === 0) reasons.push(count === entries.length && count === current.entries.length ? 'unchanged' : count === entries.length ? 'append' : 'history_edit')
  return { comparison: 'available', unchangedPrefixMessages: count,
    unchangedPrefixTokens: current.entries[count - 1]?.prefixTokens ?? (plan?.model === current.model && plan?.routeDigest === current.routeDigest && plan?.toolsDigest === current.toolsDigest ? current.toolsTokens ?? 0 : 0),
    firstChangedMessage: count < Math.max(entries.length, current.entries.length) ? count : null, reasons }
}

export function record(value: Json | undefined): Readonly<Record<string, Json>> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Readonly<Record<string, Json>> : undefined
}
