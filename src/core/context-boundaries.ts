import { fail, type Json, type ModelMessage } from './domain.js'
import type { Document } from '../store/store.js'

export interface ContextBoundaries {
  readonly legalCuts: readonly number[]
  readonly protectedRanges: readonly { start: number; end: number; complete: boolean }[]
  readonly violations: readonly { index: number; reason: string }[]
}

/** Cuts are positions between messages. IDs are scoped to a batch, not the session. */
export function contextBoundaries(messages: readonly ModelMessage[], unsettledItemIds: readonly string[] = []): ContextBoundaries {
  const unsettled = new Set(unsettledItemIds)
  const legalCuts = [0]
  const protectedRanges: { start: number; end: number; complete: boolean }[] = []
  const violations: { index: number; reason: string }[] = []
  const pending = new Map<string, string>()
  let start = -1
  let executionPending = false
  for (const [index, message] of messages.entries()) {
    if (message.contextItemId !== undefined && unsettled.has(message.contextItemId)) executionPending = true
    if (message.toolCalls !== undefined) {
      if (message.role !== 'assistant' || message.toolCalls.length === 0 || pending.size > 0) {
        violations.push({ index, reason: 'Invalid or overlapping tool call batch.' })
      }
      if (start < 0) start = index
      for (const call of message.toolCalls) {
        if (pending.has(call.id)) violations.push({ index, reason: `Duplicate tool call ${call.id}.` })
        pending.set(call.id, call.name)
      }
    } else if (message.role === 'tool') {
      const name = pending.get(message.toolCallId ?? '')
      if (name === undefined || name !== message.toolName) {
        violations.push({ index, reason: 'Orphan, duplicate, or mismatched tool result.' })
      } else pending.delete(message.toolCallId as string)
    } else if (pending.size > 0) {
      violations.push({ index, reason: 'A non-result message interrupts a tool batch.' })
    }
    if (pending.size === 0 && !executionPending) {
      if (start >= 0) protectedRanges.push({ start, end: index + 1, complete: true })
      start = -1
      legalCuts.push(index + 1)
    }
  }
  if (start >= 0 || executionPending) protectedRanges.push({ start: start < 0 ? (legalCuts.at(-1) ?? 0) : start, end: messages.length, complete: false })
  return { legalCuts, protectedRanges, violations }
}

export function assertContextBoundaries(messages: readonly ModelMessage[], options: { allowOpenTail?: boolean; unsettledItemIds?: readonly string[] } = {}): ContextBoundaries {
  const boundaries = contextBoundaries(messages, options.unsettledItemIds)
  if (boundaries.violations.length > 0 || (options.allowOpenTail !== true && boundaries.legalCuts.at(-1) !== messages.length)) {
    fail('CONTEXT_BOUNDARY_INVALID', 409, 'Context contains an invalid or unfinished protocol group.', {
      legal_cuts: boundaries.legalCuts,
      violations: boundaries.violations,
      protected_ranges: boundaries.protectedRanges
    })
  }
  return boundaries
}

/** Preserve source membership, even if two different batches reuse the same wire IDs. */
export function assertContextTransition(before: readonly ModelMessage[], after: readonly ModelMessage[], unsettledItemIds: readonly string[]): void {
  const boundaries = assertContextBoundaries(before, { allowOpenTail: true, unsettledItemIds })
  const positions = new Map<string, number>()
  for (const [index, message] of after.entries()) {
    if (message.contextItemId !== undefined) positions.set(message.contextItemId, index)
  }
  for (const range of boundaries.protectedRanges) {
    const memberIds: string[] = []
    for (const message of before.slice(range.start, range.end)) {
      if (message.contextItemId === undefined) {
        fail('CONTEXT_BOUNDARY_INVALID', 409, 'Protected protocol group items must have stable context item identities.')
      }
      memberIds.push(message.contextItemId)
    }
    const retained = memberIds.map((id) => positions.get(id))
    if (range.complete && retained.every((position) => position === undefined)) continue
    const start = retained[0]
    if (start === undefined || retained.some((position, index) => position !== start + index)) {
      fail('CONTEXT_BOUNDARY_INVALID', 409, 'Context operation must preserve or remove the whole protocol group in source order.', {
        member_ids: memberIds, complete: range.complete
      })
    }
  }
}

export function contextToolCalls(content: string): NonNullable<ModelMessage['toolCalls']> {
  let value: unknown
  try { value = JSON.parse(content) } catch { fail('CONTEXT_BOUNDARY_INVALID', 409, 'Invalid tool batch JSON.') }
  if (!Array.isArray(value) || value.length === 0) fail('CONTEXT_BOUNDARY_INVALID', 409, 'A tool batch must contain calls.')
  return value.map((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null || !('id' in entry) || typeof entry.id !== 'string' || entry.id.length === 0 || !('name' in entry) || typeof entry.name !== 'string' || entry.name.length === 0 || !('arguments' in entry)) {
      fail('CONTEXT_BOUNDARY_INVALID', 409, 'Invalid tool call identity or arguments.')
    }
    return { id: entry.id, name: entry.name, arguments: entry.arguments as Json }
  })
}

/** Included results without native tool identity are evidence, not protocol responses. */
export function boundaryMessages(items: readonly Document[]): readonly ModelMessage[] {
  return items.map((item) => {
    if (typeof item.id !== 'string' || typeof item.content !== 'string') fail('CONTEXT_BOUNDARY_INVALID', 409, 'Invalid Context item identity or content.')
    const base = { contextItemId: item.id, content: item.content }
    if (item.kind === 'tool_calls') return { ...base, role: 'assistant', toolCalls: contextToolCalls(base.content) }
    if (item.kind === 'result' && typeof item.tool_call_id === 'string' && typeof item.tool_name === 'string') {
      return { ...base, role: 'tool', toolCallId: item.tool_call_id, toolName: item.tool_name }
    }
    return { ...base, role: item.role === 'assistant' || item.role === 'system' ? item.role : 'user' }
  })
}
