import { createAnthropic } from '@ai-sdk/anthropic'
import { createOpenAI } from '@ai-sdk/openai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { jsonSchema, stepCountIs, streamText, tool, type LanguageModel, type ModelMessage as AiMessage, type Tool, type ToolSet } from 'ai'
import { jsonValue, toolArguments } from '../core/codec.js'
import { fail, type ModelGateway, type ModelMessage, type ModelRequest, type ModelStreamEvent, type ModelTool } from '../core/domain.js'
import { resolveSecret, type ConfigRuntime } from '../config/runtime.js'
import type { HarnessConfig } from '../config/schema.js'
import { resolveProfile, type ResolvedProfile } from './profile.js'
import { assertProviderManifest, providerManifest, type AdapterTarget } from './manifests.js'

export interface ResolvedModel {
  readonly reference: string
  readonly contextWindowTokens: number
  readonly profile: ResolvedProfile
  readonly usageReliable: boolean
  readonly cacheSupported: boolean
  readonly programmaticToolCallingSupported: boolean
}

export class AiModelGateway implements ModelGateway {
  constructor(readonly config: ConfigRuntime, readonly target: AdapterTarget) {}

  resolve(reference: string, config: HarnessConfig = this.config.current.config): ResolvedModel {
    const { providerId, modelId } = splitReference(reference)
    const provider = config.providers[providerId]
    const model = provider?.models[modelId]
    if (provider === undefined || model === undefined) fail('MODEL_NOT_FOUND', 404, `Model ${reference} is not configured.`)
    assertProviderManifest(providerManifest(config, providerId), reference, this.target)
    return {
      reference,
      contextWindowTokens: model.contextWindowTokens,
      profile: resolveProfile(config, model.harnessProfile),
      usageReliable: model.usageReliable ?? false,
      cacheSupported: model.cacheSupported ?? false,
      programmaticToolCallingSupported: model.programmaticToolCallingSupported ?? false
    }
  }

  async *stream(request: ModelRequest, config: HarnessConfig = this.config.current.config): AsyncIterable<ModelStreamEvent> {
    const { providerId, modelId } = splitReference(request.model)
    const providerConfig = config.providers[providerId]
    const modelConfig = providerConfig?.models[modelId]
    if (providerConfig === undefined || modelConfig === undefined) fail('MODEL_NOT_FOUND', 404, `Model ${request.model} is not configured.`)
    assertProviderManifest(providerManifest(config, providerId), request.model, this.target)
    const resolved = createModel(providerId, modelConfig.wireModel ?? modelId, providerConfig)
    const programmatic = request.programmaticToolCalling
    if (programmatic !== undefined && resolved.programmaticTool === undefined) {
      fail('ADAPTER_INCOMPATIBLE', 503, 'The configured Provider Adapter does not support hosted Programmatic Tool Calling.')
    }
    const callers = new Map<string, string>()
    const ordinals = new Map<string, number>()
    const toolSet = tools(request.tools, programmatic, resolved.programmaticTool, callers, ordinals)
    const instructions = request.messages.filter((message) => message.role === 'system').map((message) => message.content).join('\n\n')
    const conversation = request.messages.filter((message) => message.role !== 'system')
    const result = streamText({
      model: resolved.model,
      ...(instructions.length === 0 ? {} : { instructions }),
      ...(conversation.length === 0 ? { prompt: '' } : { messages: conversation.map(aiMessage) }),
      tools: toolSet,
      ...(programmatic === undefined ? {} : {
        experimental_toolCallers: Object.fromEntries(programmatic.capabilityIds
          .filter((capabilityId) => capabilityId !== 'programmatic_tool_run' && capabilityId !== 'capability_search')
          .map((capabilityId) => [capabilityId, ['programmatic_tool_run', 'AI_SDK_DIRECT_TOOL_CALL'] as const])) as never,
        stopWhen: stepCountIs(programmatic.maxToolCalls + 1),
        onToolExecutionStart: (event) => {
          const caller = providerCaller(event.toolCall.providerMetadata)
          if (caller.parentProviderCallId !== null) callers.set(event.toolCall.toolCallId, caller.parentProviderCallId)
        }
      }),
      maxRetries: 0,
      ...(request.maxOutputTokens === undefined ? {} : { maxOutputTokens: request.maxOutputTokens }),
      abortSignal: request.signal,
      ...(request.reasoningEffort === null ? {} : { providerOptions: reasoningOptions(providerId, providerConfig.adapter, request.reasoningEffort) })
    })
    let ordinal = 0
    for await (const part of result.stream) {
      if (part.type === 'text-delta') yield { type: 'text', text: part.text }
      else if (part.type === 'reasoning-delta') yield { type: 'thinking', text: part.text }
      else if (part.type === 'tool-input-start') {
        const toolOrdinal = ordinal++
        ordinals.set(part.id, toolOrdinal)
        yield { type: 'toolStart', ordinal: toolOrdinal, id: part.id, name: part.toolName }
      } else if (part.type === 'tool-call') {
        const toolOrdinal = ordinals.get(part.toolCallId) ?? ordinal++
        ordinals.set(part.toolCallId, toolOrdinal)
        const caller = providerCaller(part.providerMetadata)
        yield {
          type: 'tool',
          ordinal: toolOrdinal,
          id: part.toolCallId,
          name: part.toolName,
          // Not `jsonValue`: a Provider hands back a raw JSON string when the model calls a tool that was
          // not in the request's manifest, and storing that string poisons the Context permanently.
          arguments: toolArguments(part.input),
          ...(caller.parentProviderCallId === null ? {} : { parentProviderCallId: caller.parentProviderCallId }),
          ...(part.providerExecuted === true ? { providerExecuted: true } : {}),
          ...(caller.programmatic ? { programmaticCaller: true } : {})
        }
      } else if (part.type === 'tool-result') {
        const toolOrdinal = ordinals.get(part.toolCallId) ?? ordinal++
        ordinals.set(part.toolCallId, toolOrdinal)
        yield {
          type: 'toolResult',
          ordinal: toolOrdinal,
          id: part.toolCallId,
          name: part.toolName,
          output: jsonValue(part.output),
          ...(part.providerExecuted === true ? { providerExecuted: true } : {})
        }
      } else if (part.type === 'finish') {
        yield {
          type: 'usage',
          inputTokens: part.totalUsage.inputTokens ?? 0,
          outputTokens: part.totalUsage.outputTokens ?? 0
        }
        yield { type: 'end', reason: part.finishReason }
      } else if (part.type === 'error') {
        throw part.error
      } else if (part.type === 'abort') {
        throw new Error(part.reason ?? 'Model request aborted.')
      }
    }
  }
}

function reasoningOptions(providerId: string, adapter: ConfigRuntime['current']['config']['providers'][string]['adapter'], effort: string): Record<string, Record<string, string>> {
  if (adapter === '@ai-sdk/openai') return { openai: { reasoningEffort: effort } }
  if (adapter === '@ai-sdk/anthropic') return { anthropic: { effort } }
  return { [providerId]: { reasoningEffort: effort } }
}

interface ProviderModel {
  readonly model: LanguageModel
  readonly programmaticTool?: Tool
}

function createModel(providerId: string, modelId: string, config: ConfigRuntime['current']['config']['providers'][string]): ProviderModel {
  const apiKey = resolveSecret(config.options.apiKey)
  if (config.adapter === '@ai-sdk/openai') {
    const provider = createOpenAI({ ...(apiKey === undefined ? {} : { apiKey }), ...(config.options.baseURL === undefined ? {} : { baseURL: config.options.baseURL }), ...(config.options.headers === undefined ? {} : { headers: config.options.headers }) })
    return { model: provider(modelId), programmaticTool: provider.tools.programmaticToolCalling() }
  }
  if (config.adapter === '@ai-sdk/anthropic') {
    return { model: createAnthropic({ ...(apiKey === undefined ? {} : { apiKey }), ...(config.options.baseURL === undefined ? {} : { baseURL: config.options.baseURL }), ...(config.options.headers === undefined ? {} : { headers: config.options.headers }) })(modelId) }
  }
  if (config.options.baseURL === undefined) fail('CONFIG_INVALID', 503, `Provider ${providerId} requires options.baseURL.`)
  return { model: createOpenAICompatible({ name: providerId, baseURL: config.options.baseURL, ...(apiKey === undefined ? {} : { apiKey }), ...(config.options.headers === undefined ? {} : { headers: config.options.headers }) })(modelId) }
}

function tools(
  definitions: readonly ModelTool[],
  programmatic: ModelRequest['programmaticToolCalling'],
  providerTool: Tool | undefined,
  callers: ReadonlyMap<string, string>,
  ordinals: ReadonlyMap<string, number>
): ToolSet {
  const result: ToolSet = {}
  for (const definition of definitions) {
    if (definition.id === 'programmatic_tool_run') continue
    const eligible = programmatic?.capabilityIds.includes(definition.id) === true
    const descriptor = {
      description: definition.description,
      inputSchema: jsonSchema(definition.inputSchema as never),
      outputSchema: jsonSchema((definition.outputSchema ?? { type: 'object', additionalProperties: true }) as never)
    }
    if (eligible) {
      result[definition.id] = tool({
        ...descriptor,
        providerOptions: { openai: { outputSchema: definition.outputSchema ?? { type: 'object', additionalProperties: true } } },
        execute: (input: unknown, options: { readonly toolCallId: string; readonly abortSignal?: AbortSignal }) => {
          const parentProviderCallId = callers.get(options.toolCallId)
          return programmatic.execute({
            capabilityId: definition.id,
            arguments: jsonValue(input),
            providerCallId: options.toolCallId,
            ordinal: ordinals.get(options.toolCallId) ?? 0,
            ...(parentProviderCallId === undefined ? {} : { parentProviderCallId })
          }, options.abortSignal)
        }
      } as never)
    } else {
      result[definition.id] = tool(descriptor)
    }
  }
  if (programmatic !== undefined && providerTool !== undefined) result.programmatic_tool_run = providerTool
  return result
}

function providerCaller(value: unknown): { readonly programmatic: boolean; readonly parentProviderCallId: string | null } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { programmatic: false, parentProviderCallId: null }
  const candidates = [value as Readonly<Record<string, unknown>>, ...Object.values(value).filter(isObject)]
  for (const candidate of candidates) {
    const caller = candidate.caller
    if (!isObject(caller) || caller.type !== 'program') continue
    const id = caller.callerId ?? caller.caller_id ?? caller.toolId ?? caller.tool_id
    return { programmatic: true, parentProviderCallId: typeof id === 'string' && id.length > 0 ? id : null }
  }
  return { programmatic: false, parentProviderCallId: null }
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function aiMessage(message: ModelMessage): AiMessage {
  if (message.role === 'assistant' && message.toolCalls !== undefined) {
    return {
      role: 'assistant',
      content: [
        ...(message.content.length === 0 ? [] : [{ type: 'text' as const, text: message.content }]),
        ...message.toolCalls.map((call) => ({
          type: 'tool-call' as const,
          toolCallId: call.id,
          toolName: call.name,
          input: call.arguments
        }))
      ]
    }
  }
  if (message.role === 'tool') {
    return {
      role: 'tool',
      content: [{
        type: 'tool-result',
        toolCallId: message.toolCallId ?? 'unknown',
        toolName: message.toolName ?? 'unknown',
        output: toolOutput(message.content)
      }]
    }
  }
  return { role: message.role, content: message.content }
}

type AiToolPart = Extract<Extract<AiMessage, { readonly role: 'tool' }>['content'][number], { readonly type: 'tool-result' }>
type AiToolOutput = AiToolPart['output']
type AiJsonOutput = Extract<AiToolOutput, { readonly type: 'json' }>

function toolOutput(content: string): AiToolOutput {
  try {
    const parsed: unknown = JSON.parse(content)
    return { type: 'json', value: jsonValue(parsed) as unknown as AiJsonOutput['value'] }
  } catch {
    return { type: 'text', value: content }
  }
}

function splitReference(reference: string): { readonly providerId: string; readonly modelId: string } {
  const slash = reference.indexOf('/')
  if (slash < 1 || slash === reference.length - 1) fail('MODEL_REFERENCE_INVALID', 400, 'Model Reference must use provider/model.')
  return { providerId: reference.slice(0, slash), modelId: reference.slice(slash + 1) }
}
