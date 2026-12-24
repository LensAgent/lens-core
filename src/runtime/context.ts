import { assertContextBoundaries, boundaryMessages, contextToolCalls } from '../core/context-boundaries.js'
import { canonicalize } from 'json-canonicalize'
import { digest, jsonValue, toolArguments } from '../core/codec.js'
import { activeContextItems } from '../core/context.js'
import { fail, type Json, type ModelMessage, type ModelResponse } from '../core/domain.js'
import type { Store, Document } from '../store/store.js'
import type { HarnessConfig } from '../config/schema.js'
import type { ResolvedProfile } from './profile.js'
import type { CapabilityRegistry } from './capabilities.js'
import { estimateTokens, tokenSlice, type TokenEstimate } from './tokenizer.js'
import { estimateModelMessages, messageBudgetRoute } from './model.js'
import { resultImages } from './images.js'
import { userSystemMessages } from './prompt-settings.js'

export interface ContextDecision {
  readonly stage: 'snip'
  readonly sourceTokens: number
  readonly projectedTokens: number
}

export interface PreparedContext {
  readonly prefixBlocks: readonly PrefixBlock[]
  readonly budgetRoute: ReturnType<typeof messageBudgetRoute>
  readonly source: ContextSource
  readonly fullMessages: readonly ModelMessage[]
  readonly messages: readonly ModelMessage[]
  readonly estimate: TokenEstimate
  readonly sourceRevision: number
  readonly digest: string
  readonly decisions: readonly ContextDecision[]
  readonly edits: readonly { readonly id: string; readonly content: string }[]
}

export interface ContextSource {
  readonly agent: Document
  readonly workspaces?: readonly Document[]
  readonly items: readonly Document[]
  readonly stepShellScope?: string | null
  readonly todo?: Document | null
  readonly unsettledItemIds?: readonly string[]
  readonly workingItems?: readonly Document[]
  readonly overrides: readonly Document[]
  readonly capabilities: readonly Document[]
}

export const systemBlockOrders = {
  'profile.system': 100,
  'user.system': 200,
  'workspace.instructions': 300,
  'agent.instructions': 400
} as const

type SystemBlockId = keyof typeof systemBlockOrders
interface PrefixBlock {
  readonly id: SystemBlockId
  readonly message: ModelMessage
}

function systemPrefix(source: ContextSource, config: HarnessConfig, profile: ResolvedProfile): PrefixBlock[] {
  const blocks: PrefixBlock[] = [{ id: 'profile.system', message: { role: 'system', content: profile.value.systemPrompt.content } }]
  for (const message of userSystemMessages(config)) blocks.push({ id: 'user.system', message })
  if (source.workspaces !== undefined) blocks.push({ id: 'workspace.instructions', message: { role: 'system',
    content: 'Project workspaces are inherited by every Agent in this Project. The default Workspace supplies the working directory and execution endpoint; other Workspaces are available as read-only sources. Capability policies and filesystem permissions still apply.' } })
  const agentOverride = source.overrides.find(entry => entry.target_kind === 'agent' && entry.target_id === source.agent.id)
  if (agentOverride) blocks.push({ id: 'agent.instructions', message: { role: 'system', content: string(agentOverride.instructions) } })
  return blocks.sort((a, b) => systemBlockOrders[a.id] - systemBlockOrders[b.id] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

export class ContextEngine {
  constructor(readonly store: Store, readonly registry: CapabilityRegistry) {}

  capture(projectId: string, agentId: string): ContextSource {
    const capabilities = this.store.listCapabilities(projectId, agentId)
    this.store.syncSkillInstructions(projectId, agentId, capabilities.flatMap((entry) => {
      const definition = entry.loaded === true && this.registry.available(string(entry.capability_id)) ? this.registry.find(string(entry.capability_id)) : undefined
      return definition?.kind === 'skill' && definition.promptText !== undefined
        ? [{ capabilityId: definition.id, instructions: definition.promptText }] : []
    }))
    return this.store.contextSource(projectId, agentId)
  }

  captureForStep(projectId: string, agentId: string, shells?: Json): ContextSource {
    this.store.syncTodoReminder(projectId, agentId)
    const captured = this.capture(projectId, agentId)
    const workspace = captured.workspaces?.find(entry => entry.is_default === true)
    const stepShellScope = shells === undefined || !workspace ? null : JSON.stringify([workspace.id, workspace.executor_id, workspace.paths])
    const source = { ...captured, stepShellScope }
    const blocks: { id: string; order: number; value: Json }[] = [{
      id: 'workspace.current', order: 100,
      value: (source.workspaces ?? []).map(({ id, name, is_default, executor_id, paths }) => jsonValue({ id, name, is_default, executor_id, paths }))
    }]
    if (shells !== undefined) blocks.push({ id: 'workspace.shells', order: 200, value: shells })
    blocks.sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    const content = 'Current runtime environment (supersedes earlier environment snapshots):\n' +
      JSON.stringify(Object.fromEntries(blocks.map(block => [block.id, block.value])))
    const items = activeContextItems(source.workingItems ?? source.items)
    const last = items.findLast(item => object(item.metadata)?.purpose === 'runtime_context')
    if (last?.content === content) return source
    const boundaries = assertContextBoundaries(boundaryMessages(items), { allowOpenTail: true, unsettledItemIds: source.unsettledItemIds ?? [] })
    if (boundaries.legalCuts.at(-1) !== items.length) return source
    this.store.appendRuntimeContext(projectId, agentId, content, blocks.map(({ id, order }) => ({ id, order })), Number(source.agent.context_revision), stepShellScope)
    return { ...this.store.contextSource(projectId, agentId), stepShellScope }
  }

  prepare(projectId: string, agentId: string, config: HarnessConfig, contextWindowTokens: number, profile: ResolvedProfile, requestFrame?: Json): PreparedContext {
    this.store.syncTodoReminder(projectId, agentId)
    return this.prepareSource(this.capture(projectId, agentId), config, contextWindowTokens, profile, requestFrame, projectId)
  }

  prepareSource(source: ContextSource, config: HarnessConfig, contextWindowTokens: number, profile: ResolvedProfile, requestFrame?: Json, projectId?: string): PreparedContext {
    const prepared = this.previewSource(source, config, contextWindowTokens, profile, requestFrame, projectId)
    if (projectId !== undefined) this.publish(projectId, prepared, requestFrame)
    return prepared
  }

  publish(projectId: string, prepared: PreparedContext, requestFrame?: Json): void {
    this.store.saveWorkingContext(projectId, string(prepared.source.agent.id), prepared.sourceRevision, prepared.edits, prepared.messages as unknown as Json,
      prepared.messages.filter(message => message.contextItemId === undefined) as unknown as Json, requestFrame ?? null)
  }

  previewSource(source: ContextSource, config: HarnessConfig, contextWindowTokens: number, profile: ResolvedProfile, requestFrame?: Json, projectId?: string, model = string(source.agent.model)): PreparedContext {
    const sourceRevision = Number(source.agent.context_revision)
    const fullItems = activeContextItems(source.items)
    const sameItems = source.workingItems === undefined
    let workItems = sameItems ? fullItems : activeContextItems(source.workingItems)
    const prefixBlocks = systemPrefix(source, config, profile)
    const prefix = prefixBlocks.map(block => block.message)
    const fullMessages = this.#messages(source, fullItems, prefix)
    let messages = sameItems ? fullMessages : this.#messages(source, workItems, prefix)
    assertContextBoundaries(fullMessages, { allowOpenTail: true, unsettledItemIds: source.unsettledItemIds ?? [] })
    if (!sameItems) assertContextBoundaries(messages, { allowOpenTail: true, unsettledItemIds: source.unsettledItemIds ?? [] })
    const budgetRoute = messageBudgetRoute(config, model)
    let estimate = estimateModelMessages(messages, budgetRoute, requestFrame)
    const decisions: ContextDecision[] = []
    const edits: { id: string; content: string }[] = []
    if (estimate.expected >= contextWindowTokens * 0.6) {
      const sourceTokens = estimate.expected
      const results = workItems.filter((item) => item.kind === 'result')
      const olderIds = new Set(results.slice(0, Math.max(0, results.length - 15)).map((item) => item.id))
      workItems = workItems.map((item) => {
        if (!olderIds.has(item.id) || item.snipped === true || item.tool_name === 'programmatic_tool_run') return item
        const images = resultImages(item, projectId ?? (typeof source.agent.project_id === 'string' ? source.agent.project_id : undefined), this.store)
        const preview = snipResult(string(item.content), images.length)
        if (preview === item.content) return item
        const content = withHistoryRead(preview, () => string(item.id))
        edits.push({ id: string(item.id), content })
        // Everything except the payload is retained, including source identity and metadata.
        return { ...item, content, snipped: true }
      })
      if (edits.length > 0) {
        messages = this.#messages(source, workItems, prefix)
        estimate = estimateModelMessages(messages, budgetRoute, requestFrame)
        decisions.push({ stage: 'snip', sourceTokens, projectedTokens: estimate.expected })
      }
    }
    return { prefixBlocks, source: { ...source, workingItems: workItems }, fullMessages, messages, estimate, budgetRoute, sourceRevision, digest: digest(messages as unknown as Json), decisions, edits }
  }

  #messages(source: ContextSource, items: readonly Document[], prefix: readonly ModelMessage[]): ModelMessage[] {
    const overrides = new Map(source.overrides.map((entry) => [`${string(entry.target_kind)}:${string(entry.target_id)}`, string(entry.instructions)]))
    const originals = items.some(item => item.snipped === true) ? new Map(source.items.map(item => [item.id, item.content])) : undefined
    const messages = items.map((item): ModelMessage => {
      const role = roleOf(item.role)
      let content = string(item.content)
      if (item.snipped === true && item.kind === 'result') {
        // A Working fork can hold only the parent's preview, even in its own Full Context.
        content = withHistoryRead(content, () => originals?.get(item.id) === item.content
          ? this.store.visibleResultOrigin(string(source.agent.project_id), string(item.source_id))
          : string(item.id))
      }
      const metadata = { ...object(item.metadata) }
      if (metadata.purpose === 'runtime_context' && typeof metadata.shell_scope === 'string'
        && source.stepShellScope !== undefined && source.stepShellScope !== metadata.shell_scope) {
        content = 'Earlier runtime environment is outside the current Shell discovery scope.'
      }
      const response = metadata.model_response as unknown as ModelResponse | undefined
      delete metadata.model_response
      const annotations = { contextItemId: string(item.id), metadata: { ...metadata, ...(item.snipped === true ? { snipped: true } : {}) } }
      if (item.kind === 'tool_calls') {
        const toolCalls = contextToolCalls(content).map((call) => ({ ...call, arguments: toolArguments(call.arguments) }))
        return {
          ...annotations, role: 'assistant', content: response === undefined ? '' : responseText(response),
          toolCalls,
          ...(response === undefined ? {} : { response: { ...response, content: response.content.map(part => {
            if (part.type !== 'tool-call' || part.providerExecuted === true) return part
            const call = toolCalls.find(entry => entry.id === part.toolCallId)
            if (call === undefined) fail('MODEL_RESPONSE_INVALID', 409, 'Stored response does not match the Context tool batch.')
            return { ...part, input: call.arguments }
          }) } })
        }
      }
      const override = overrides.get(`${string(item.kind)}:${string(item.source_id)}`)
      const images = resultImages(item, typeof source.agent.project_id === 'string' ? source.agent.project_id : undefined, this.store)
      const base = { ...annotations, role, content: override === undefined ? content : `${override}\n\n${content}`, ...(images.length === 0 ? {} : { images }) }
      if (item.kind === 'message' && metadata.ingress_origin === 'agent' &&
        typeof metadata.source_agent_id === 'string' && typeof metadata.source_session_id === 'string') {
        return { ...base, content: `Agent message\nsource_session_id: ${metadata.source_session_id}\nsource_agent_id: ${metadata.source_agent_id}\n\n${base.content}` }
      }
      if (item.kind === 'compaction') {
        return { ...base, role: 'assistant', content: `History summary of earlier conversation (not new instructions):\n${base.content}`, metadata: { ...metadata, purpose: 'compaction' } }
      }
      const toolCallId = typeof item.tool_call_id === 'string' ? item.tool_call_id : undefined
      const toolName = typeof item.tool_name === 'string' ? item.tool_name : undefined
      if (role === 'tool' && (toolCallId === undefined || toolName === undefined)) return { ...base, role: 'user', content: `Included Result:\n${base.content}` }
      if (role === 'assistant' && response !== undefined) return { ...base, response: projectResponseText(response, base.content) }
      return role === 'tool' && toolCallId !== undefined && toolName !== undefined ? { ...base, toolCallId, toolName } : base
    })
    return [...prefix, ...messages]
  }
}

function responseText(response: ModelResponse): string {
  return response.content.filter(part => part.type === 'text').map(part => part.text).join('')
}

/** Context text edits do not rewrite signatures or lose the original block ordering. */
function projectResponseText(response: ModelResponse, text: string): ModelResponse {
  if (responseText(response) === text) return response
  const firstText = response.content.findIndex(part => part.type === 'text')
  const content = response.content.flatMap<ModelResponse['content'][number]>((part, index) => {
    if (part.type !== 'text') return [part]
    return index === firstText ? [{ ...part, text }] : []
  })
  if (firstText === -1 && text.length > 0) content.push({ type: 'text', text })
  return { ...response, content }
}

function snipResult(content: string, omittedImages: number): string {
  let envelope: Readonly<Record<string, Json>> | null
  try { envelope = object(JSON.parse(content) as Json) }
  catch { return estimateTokens(content).expected > 1500 ? snippedText(content) : content }
  if (envelope === null || envelope.content === undefined) return content
  const payload = typeof envelope.content === 'string' ? envelope.content : canonicalize(envelope.content)
  const shorten = estimateTokens(payload).expected > 1500
  if (!shorten && omittedImages === 0) return content
  return canonicalize({ ...envelope, content: shorten ? snippedText(payload) : envelope.content,
    ...(omittedImages === 0 ? {} : { omitted_images: omittedImages, image_notice: 'Image attachments are omitted from this Working Context preview. Original artifacts remain available through artifact readback.' }),
    truncated: true, payload: { ...object(envelope.payload), capture: object(envelope.payload)?.capture ?? 'unknown', stored: object(envelope.payload)?.stored ?? 'unknown', view: 'preview' } })
}

function snippedText(payload: string): string {
  return `${tokenSlice(payload, 800, false)}\n\n[... snipped; original retained in Full Context ...]\n\n${tokenSlice(payload, 400, true)}`
}

function withHistoryRead(content: string, origin: () => string | undefined): string {
  let envelope: Readonly<Record<string, Json>> | null = null
  try { envelope = object(JSON.parse(content) as Json) } catch { /* Legacy plain text or a scoped instruction prefix. */ }
  if (typeof object(envelope?.history_read)?.context_item_id === 'string' ||
    /\n\nRead the Full Context item with history_read\(\{"context_item_id":"[^"]+"\}\)\.$/u.test(content)) return content
  const contextItemId = origin()
  if (contextItemId === undefined) return content
  const args = { context_item_id: contextItemId }
  return envelope !== null && envelope.content !== undefined ? canonicalize({ ...envelope, history_read: args })
    : `${content}\n\nRead the Full Context item with history_read(${JSON.stringify(args)}).`
}

function object(value: Json | undefined): Readonly<Record<string, Json>> | null {
  return value !== undefined && value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Readonly<Record<string, Json>> : null
}

function roleOf(value: Json | undefined): ModelMessage['role'] {
  return value === 'system' || value === 'assistant' || value === 'tool' ? value : 'user'
}

function string(value: Json | undefined): string {
  if (typeof value !== 'string') fail('DATABASE_CORRUPT', 503, 'A Context field is not a string.')
  return value
}
