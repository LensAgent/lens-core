import type { Json } from './domain.js'
import type { AssistantModelMessage } from 'ai'

/** Completed, ordered SDK content; signatures and encrypted state remain opaque. */
export interface ModelResponse {
  readonly route: string
  readonly content: Exclude<AssistantModelMessage['content'], string>
  readonly sources?: readonly { readonly id: string; readonly url: string; readonly title: string }[]
}

export interface ModelMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool'
  readonly content: string
  readonly response?: ModelResponse
  readonly images?: readonly ModelImage[]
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

export interface ModelImage {
  readonly projectId: string
  readonly artifactId: string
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

export interface ModelRequest {
  readonly auditContext?: {
    readonly projectId: string
    readonly taskId?: string
    readonly agentId?: string
    readonly callId?: string
    readonly attemptId?: string
    readonly purpose: 'agent' | 'compaction' | 'auto-review'
  }
  readonly model: string
  readonly cacheIdentity?: string
  readonly toolChoice?: 'none'
  /** Explicit permission for provider-side search on this Agent request only. */
  readonly nativeWebSearch?: boolean
  readonly messages: readonly ModelMessage[]
  readonly tools: readonly ModelTool[]
  readonly reasoningEffort: string | null
  readonly maxOutputTokens?: number
  readonly signal: AbortSignal
}

export type ModelStreamEvent =
  | { readonly type: 'response'; readonly response: ModelResponse }
  | { readonly type: 'providerWarnings'; readonly warnings: Json }
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'thinking'; readonly text: string }
  | { readonly type: 'toolStart'; readonly ordinal: number; readonly id: string; readonly name: string; readonly providerExecuted?: boolean }
  | { readonly type: 'webSource'; readonly id: string; readonly url: string; readonly title: string }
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
      readonly failed?: boolean
    }
  | { readonly type: 'usage'; readonly inputTokens: number; readonly outputTokens: number; readonly cacheReadTokens?: number; readonly cacheWriteTokens?: number; readonly uncachedInputTokens?: number; readonly serviceTier?: string }
  | { readonly type: 'end'; readonly reason: string }

export interface ModelGateway {
  stream(request: ModelRequest): AsyncIterable<ModelStreamEvent>
}
