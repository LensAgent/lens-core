import type { Json } from './domain.js'

export interface ModelMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool'
  readonly content: string
  readonly contextItemId?: string
  // Source annotations (including cache-prefix flags) survive Working Context transformations.
  readonly metadata?: Readonly<Record<string, Json>>
  readonly toolCallId?: string
  readonly toolName?: string
  readonly toolCalls?: readonly {
    readonly id: string
    readonly name: string
    readonly arguments: Json
  }[]
}

export interface ModelTool {
  readonly id: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, Json>>
  readonly outputSchema?: Readonly<Record<string, Json>>
}

export interface ModelToolBridgeInput {
  readonly capabilityId: string
  readonly arguments: Json
  readonly providerCallId: string
  readonly ordinal: number
  readonly parentProviderCallId?: string
}

export interface ProgrammaticToolCalling {
  readonly capabilityIds: readonly string[]
  readonly maxToolCalls: number
  execute(input: ModelToolBridgeInput, signal: AbortSignal | undefined): Promise<Json>
}

export interface ModelRequest {
  readonly model: string
  readonly messages: readonly ModelMessage[]
  readonly tools: readonly ModelTool[]
  readonly reasoningEffort: string | null
  readonly maxOutputTokens?: number
  readonly programmaticToolCalling?: ProgrammaticToolCalling
  readonly signal: AbortSignal
}

export type ModelStreamEvent =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'thinking'; readonly text: string }
  | { readonly type: 'toolStart'; readonly ordinal: number; readonly id: string; readonly name: string }
  | {
      readonly type: 'tool'
      readonly ordinal: number
      readonly id: string
      readonly name: string
      readonly arguments: Json
      readonly parentProviderCallId?: string
      readonly providerExecuted?: boolean
      readonly programmaticCaller?: boolean
    }
  | {
      readonly type: 'toolResult'
      readonly ordinal: number
      readonly id: string
      readonly name: string
      readonly output: Json
      readonly providerExecuted?: boolean
    }
  | { readonly type: 'usage'; readonly inputTokens: number; readonly outputTokens: number }
  | { readonly type: 'end'; readonly reason: string }

export interface ModelGateway {
  stream(request: ModelRequest): AsyncIterable<ModelStreamEvent>
}
