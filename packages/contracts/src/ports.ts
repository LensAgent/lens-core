import type { AdapterManifest } from './adapter.js'
import type { CapabilityAdapter, CapabilityDefinition } from './capability.js'
import type { ChangedEntityRef, TrustedIngress } from './domain.js'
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
