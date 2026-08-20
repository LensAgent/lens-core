import type { AdapterManifest, ModelReference } from './adapter.js'
import type { CapabilityAdapter, CapabilityDefinition } from './capability.js'
import type { ChangedEntityRef, TrustedIngress } from './domain.js'
import type { ErrorCode } from './errors.js'
import type { RuntimeEventPublication } from './events.js'
import type { McpClientPort } from './mcp.js'

export const PORT_CONTRACT_VERSIONS = Object.freeze({
  access: '1.0.0',
  config: '1.0.0',
  store: '1.0.0',
  event: '1.0.0',
  capability_registry: '1.0.0',
  capability_adapter: '1.0.0',
  execution: '1.0.0',
  result: '1.0.0',
  model_gateway: '1.0.0',
  tokenizer: '1.0.0',
  cache_planner: '1.0.0',
  observability: '1.0.0',
  mcp_client: '1.0.0'
})

export const CORE_ACCESS_CONTRACT = Object.freeze({
  provider: 'core' as const,
  mode: 'device_allowlist' as const,
  compatibility_deviations: Object.freeze([] as readonly string[])
})

export interface AccessPort {
  identifyClient(headers: Readonly<Record<string, string | string[] | undefined>>):
    Promise<{ readonly clientId: string; readonly clientKind: 'native' | 'browser' }>
    | { readonly clientId: string; readonly clientKind: 'native' | 'browser' }
  authorizeRequest(clientId: string): Promise<void> | void
}

export interface ConfigPort<T> {
  getCurrent(): Readonly<T>
  validate(content: string): { readonly valid: boolean; readonly errors: readonly unknown[] }
  subscribe(listener: (config: Readonly<T>) => void): () => void
}

export interface StoreCommandResult<T> {
  readonly value: T
  readonly stateRevision: bigint | null
  readonly changes: readonly ChangedEntityRef[]
}

export interface StorePort {
  executeCommand<T>(name: string, command: () => StoreCommandResult<T>): Promise<StoreCommandResult<T>>
  readSnapshot<T>(read: () => T): T
}

export interface EventPort {
  publish(event: RuntimeEventPublication): void
}

export type ProviderRequestValue =
  | null
  | boolean
  | number
  | string
  | readonly ProviderRequestValue[]
  | { readonly [key: string]: ProviderRequestValue }

export interface FrozenProgrammaticToolCallingContract {
  readonly enabled: boolean
  readonly capabilityIds: readonly string[]
  readonly schemaVersion: string
  readonly maxToolCalls: number
  readonly allowNested: false
  readonly allowCapabilitySearch: false
  readonly instruction: string
  readonly digest: string
}

export interface FrozenProviderRequestContract {
  readonly system: string
  readonly prompt: ProviderRequestValue
  readonly tools: readonly { readonly [key: string]: ProviderRequestValue }[]
  readonly profile: unknown
  readonly reference: ModelReference
  readonly settings?: { readonly [key: string]: ProviderRequestValue }
  readonly maxOutputTokens?: number | null
  readonly structuredOutput?: StructuredModelOutput | null
  readonly ptc?: FrozenProgrammaticToolCallingContract
  readonly requestFingerprint: string
}

export interface ModelProviderConfig {
  readonly adapter: string
  readonly options: Readonly<Record<string, unknown>>
  readonly models: Readonly<Record<string, Readonly<{
    readonly contextWindowTokens?: number
    readonly usageReliable?: boolean
    readonly cacheSupported?: boolean
    readonly programmaticToolCallingSupported?: boolean
  }>>>
}

export interface ModelGatewayConfig {
  readonly providers: Readonly<Record<string, ModelProviderConfig>>
}

export interface ModelDescriptor {
  readonly reference: ModelReference
  readonly providerId: string
  readonly modelId: string
  readonly adapter: string
  readonly contextWindowTokens: number | null
  readonly usageReliable: boolean
  readonly cacheSupported: boolean
  readonly programmaticToolCallingSupported: boolean
}

export interface ModelToolDefinition {
  readonly [key: string]: ProviderRequestValue
  readonly name: string
  readonly description: string
  readonly input_schema: ProviderRequestValue
  readonly output_schema?: ProviderRequestValue
}

export interface StructuredModelOutput {
  readonly name: string
  readonly description: string
  readonly schema: ProviderRequestValue
}

export interface ProviderReasoningOptions {
  readonly [provider: string]: Readonly<Record<string, string>>
}

export interface ModelGatewayRequest {
  readonly config: ModelGatewayConfig
  readonly model: ModelReference
  readonly frozen: FrozenProviderRequestContract
  readonly abortSignal?: AbortSignal
  readonly ptcBridge?: ModelToolBridge
}

export interface ModelToolBridge {
  execute(input: {
    readonly capabilityId: string
    readonly arguments: unknown
    readonly providerCallId: string
    readonly toolOrdinal: number
    readonly parentProviderCallId?: string
  }, signal: AbortSignal | undefined): Promise<ModelToolBridgeResult>
}

export interface ModelToolBridgeResult {
  readonly callId: string
  readonly output: ProviderRequestValue
}

export interface ProviderUsage {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly contextWindowTokens: number | null
  readonly cacheReadInputTokens?: number
  readonly cacheWriteInputTokens?: number
}

export interface ModelStreamError {
  readonly code: ErrorCode
  readonly safeMessage: string
  readonly retryable: boolean
}

export type ModelStreamPayload =
  | { readonly kind: 'text_delta'; readonly text: string }
  | { readonly kind: 'thinking_delta'; readonly text: string }
  | {
      readonly kind: 'tool_start'
      readonly providerCallId: string
      readonly toolOrdinal: number
      readonly parentProviderCallId?: string
      readonly providerExecuted?: boolean
    }
  | {
      readonly kind: 'tool_delta'
      readonly providerCallId: string
      readonly toolOrdinal: number
      readonly bytes: string
    }
  | {
      readonly kind: 'tool_end'
      readonly providerCallId: string
      readonly toolOrdinal: number
    }
  | {
      readonly kind: 'tool_call'
      readonly providerCallId: string
      readonly toolOrdinal: number
      readonly toolName: string
      readonly input: unknown
      readonly parentProviderCallId?: string
      readonly providerExecuted?: boolean
      readonly programmaticCaller?: boolean
    }
  | {
      readonly kind: 'tool_result'
      readonly providerCallId: string
      readonly toolOrdinal: number
      readonly toolName: string
      readonly output: unknown
      readonly providerExecuted?: boolean
      readonly programmaticCaller?: boolean
    }
  | { readonly kind: 'stream_end'; readonly usage?: ProviderUsage }
  | { readonly kind: 'stream_error'; readonly error: ModelStreamError }

export interface ModelStreamResult {
  readonly stream: AsyncIterable<ModelStreamPayload>
  readonly usage: Promise<ProviderUsage | null>
  readonly output: Promise<Readonly<Record<string, unknown>> | null>
}

export interface ModelGatewayPort {
  resolve(config: ModelGatewayConfig, reference: ModelReference): ModelDescriptor
  reasoningOptions(model: ModelDescriptor, reasoningEffort: string): ProviderReasoningOptions
  stream(request: ModelGatewayRequest): ModelStreamResult
}

export type { McpClientPort }

export interface ExecutionRegistryPort {
  registerDefinition(
    definition: CapabilityDefinition,
    adapter: CapabilityAdapter,
    manifest: AdapterManifest
  ): void
}

export interface BusinessRequest<T> {
  readonly ingress: TrustedIngress
  readonly input: T
}
