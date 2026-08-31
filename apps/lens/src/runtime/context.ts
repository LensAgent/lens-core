import { digest } from '../core/codec.js'
import { fail, type Json, type ModelMessage } from '../core/domain.js'
import type { Store } from '../store/store.js'
import type { HarnessConfig } from '../config/schema.js'
import type { Document } from '../store/store.js'
import type { ResolvedProfile } from './profile.js'
import type { CapabilityRegistry } from './capabilities.js'
import { estimateRequest, estimateTokens, type TokenEstimate } from './tokenizer.js'

export interface ContextDecision {
  readonly stage: 'tool_result_budget' | 'snip' | 'microcompact' | 'context_collapse'
  readonly sourceTokens: number
  readonly projectedTokens: number
}

export interface PreparedContext {
  readonly source: ContextSource
  readonly messages: readonly ModelMessage[]
  readonly estimate: TokenEstimate
  readonly sourceRevision: number
  readonly digest: string
  readonly decisions: readonly ContextDecision[]
}

export interface ContextSource {
  readonly agent: Document
  readonly items: readonly Document[]
  readonly overrides: readonly Document[]
  readonly capabilities: readonly Document[]
}

export class ContextEngine {
  constructor(readonly store: Store, readonly registry: CapabilityRegistry) {}

  capture(projectId: string, agentId: string): ContextSource {
    return this.store.contextSource(projectId, agentId)
  }

  prepare(projectId: string, agentId: string, config: HarnessConfig, contextWindowTokens: number, profile: ResolvedProfile, requestFrame?: Json): PreparedContext {
    return this.prepareSource(this.capture(projectId, agentId), config, contextWindowTokens, profile, requestFrame)
  }

  prepareSource(source: ContextSource, config: HarnessConfig, contextWindowTokens: number, profile: ResolvedProfile, requestFrame?: Json): PreparedContext {
    const agentId = string(source.agent.id, 'agent_id')
    const sourceRevision = number(source.agent.context_revision, 'context_revision')
    const overrides = new Map(source.overrides.map((entry) => [`${string(entry.target_kind)}:${string(entry.target_id)}`, string(entry.instructions)]))
    const visibleItems = source.items.filter((item) => item.visible === true)
    const latestCompaction = visibleItems.findLast((item) => item.kind === 'compaction')
    const workItems = latestCompaction === undefined
      ? visibleItems
      : [latestCompaction, ...visibleItems.filter((item) => item.id !== latestCompaction.id && item.locked !== true)]
    let messages = workItems.map((item): ModelMessage => {
      const role = roleOf(item.role)
      const content = string(item.content)
      if (item.kind === 'tool_calls') {
        const calls = JSON.parse(content) as unknown
        if (!Array.isArray(calls)) fail('DATABASE_CORRUPT', 503, 'A persisted Tool Call block is invalid.')
        return {
          role: 'assistant',
          content: '',
          toolCalls: calls.map((entry) => {
            if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) fail('DATABASE_CORRUPT', 503, 'A persisted Tool Call is invalid.')
            const value = entry as Readonly<Record<string, unknown>>
            return { id: stringValue(value.id), name: stringValue(value.name), arguments: jsonValue(value.arguments) }
          })
        }
      }
      const override = overrides.get(`${string(item.kind)}:${string(item.source_id)}`)
      const base = { role, content: override === undefined ? content : `${override}\n\n${content}` }
      const toolCallId = optionalString(item.tool_call_id)
      const toolName = optionalString(item.tool_name)
      if (role === 'tool' && (toolCallId === undefined || toolName === undefined)) {
        return { role: 'user', content: `Included Result:\n${base.content}` }
      }
      return role === 'tool'
        ? { ...base, ...(toolCallId === undefined ? {} : { toolCallId }), ...(toolName === undefined ? {} : { toolName }) }
        : base
    })
    const agentOverride = overrides.get(`agent:${agentId}`)
    if (agentOverride !== undefined) messages = [{ role: 'system', content: agentOverride }, ...messages]
    const skillPrompts = source.capabilities
      .filter((entry) => entry.loaded === true)
      .flatMap((entry) => {
        const capabilityId = string(entry.capability_id)
        const definition = this.registry.find(capabilityId)
        if (definition === undefined) return []
        return definition.kind === 'skill' && definition.promptText !== undefined ? [definition.promptText] : []
      })
    if (skillPrompts.length > 0) messages = [{ role: 'system', content: skillPrompts.join('\n\n') }, ...messages]
    messages = [{ role: 'system', content: profile.value.systemPrompt.content }, ...messages]

    const reserve = config.contextBudget?.outputReserveTokens ?? 4096
    const margin = config.contextBudget?.safetyMarginTokens ?? 1024
    const maximum = contextWindowTokens - reserve - margin
    if (maximum < 1) fail('CONTEXT_BUDGET_INVALID', 503, 'The configured context budget leaves no model input capacity.')
    const decisions: ContextDecision[] = []
    let estimate = estimateMessages(messages, requestFrame)
    const projection = config.contextProjection
    if (estimate.safe > maximum && projection?.toolResultMaxTokens !== undefined) {
      const sourceTokens = estimate.safe
      messages = toolResultBudget(messages, projection.toolResultMaxTokens)
      estimate = estimateMessages(messages, requestFrame)
      decisions.push({ stage: 'tool_result_budget', sourceTokens, projectedTokens: estimate.safe })
    }
    if (estimate.safe > maximum && projection?.snip !== undefined && estimate.safe > projection.snip.triggerTokens && messages.length > 4) {
      const sourceTokens = estimate.safe
      const retainedBytes = Math.max(1, Math.floor(projection.snip.retainedTokens * 3 / Math.max(1, messages.length - 3)))
      messages = messages.map((entry, index) => index > 0 && index < messages.length - 2 ? { ...entry, content: snip(entry.content, retainedBytes) } : entry)
      estimate = estimateMessages(messages, requestFrame)
      decisions.push({ stage: 'snip', sourceTokens, projectedTokens: estimate.safe })
    }
    if (estimate.safe > maximum && projection?.microcompact !== undefined && estimate.safe > projection.microcompact.triggerTokens && messages.length > 6) {
      const sourceTokens = estimate.safe
      const head = first(messages)
      const tail = messages.slice(-4)
      messages = [head, { role: 'system', content: snip(localSummary(messages.slice(1, -4)), projection.microcompact.projectedTokens * 3) }, ...tail]
      estimate = estimateMessages(messages, requestFrame)
      decisions.push({ stage: 'microcompact', sourceTokens, projectedTokens: estimate.safe })
    }
    if (estimate.safe > maximum && projection?.contextCollapse !== undefined && estimate.safe > projection.contextCollapse.triggerTokens && messages.length > 2) {
      const sourceTokens = estimate.safe
      const target = Math.min(maximum, projection.contextCollapse.projectedTokens)
      while (messages.length > 2 && estimate.safe > target) {
        messages = [first(messages), ...messages.slice(2)]
        estimate = estimateMessages(messages, requestFrame)
      }
      decisions.push({ stage: 'context_collapse', sourceTokens, projectedTokens: estimate.safe })
    }
    return {
      source,
      messages,
      estimate,
      sourceRevision,
      digest: digest(messages as unknown as Json),
      decisions
    }
  }
}

function estimateMessages(messages: readonly ModelMessage[], requestFrame: Json | undefined): TokenEstimate {
  return requestFrame === undefined
    ? estimateTokens(messages.map((entry) => `${entry.role}\n${entry.content}`).join('\n'))
    : estimateRequest({ messages, ...requestFrame as Readonly<Record<string, Json>> })
}

function toolResultBudget(messages: readonly ModelMessage[], maximumTokens: number): ModelMessage[] {
  const maximumBytes = maximumTokens * 3
  return messages.map((entry) => entry.role === 'tool' && Buffer.byteLength(entry.content) > maximumBytes
    ? { ...entry, content: `${Buffer.from(entry.content).subarray(0, maximumBytes).toString()}\n[tool result truncated]` }
    : entry)
}

function snip(value: string, maximumBytes: number): string {
  if (Buffer.byteLength(value) <= maximumBytes) return value
  const half = Math.floor(maximumBytes / 2)
  const bytes = Buffer.from(value)
  return `${bytes.subarray(0, half).toString()}\n[snip]\n${bytes.subarray(bytes.length - half).toString()}`
}

function localSummary(messages: readonly ModelMessage[]): string {
  return `Earlier context (${messages.length} messages):\n${messages.map((entry) => `- ${entry.role}: ${snip(entry.content.replaceAll('\n', ' '), 256)}`).join('\n')}`
}

function roleOf(value: Json | undefined): ModelMessage['role'] {
  if (value === 'system' || value === 'user' || value === 'assistant' || value === 'tool') return value
  return 'user'
}

function string(value: Json | undefined, field = 'value'): string {
  if (typeof value !== 'string') fail('DATABASE_CORRUPT', 503, `${field} is not a string.`)
  return value
}

function number(value: Json | undefined, field: string): number {
  if (typeof value !== 'number') fail('DATABASE_CORRUPT', 503, `${field} is not a number.`)
  return value
}

function optionalString(value: Json | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function first(messages: readonly ModelMessage[]): ModelMessage {
  const message = messages[0]
  if (message === undefined) fail('CONTEXT_EMPTY', 503, 'Prepared Context is empty.')
  return message
}

function stringValue(value: unknown): string {
  if (typeof value !== 'string') fail('DATABASE_CORRUPT', 503, 'A persisted Tool Call field is invalid.')
  return value
}

function jsonValue(value: unknown): Json {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') return value
  if (Array.isArray(value)) return value.map(jsonValue)
  if (typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, jsonValue(entry)]))
  fail('DATABASE_CORRUPT', 503, 'A persisted Tool Call argument is invalid.')
}
