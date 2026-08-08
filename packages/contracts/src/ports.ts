import type { CapabilityAdapter, CapabilityDefinition } from './capability.js'
import type { ChangedEntityRef, TrustedIngress } from './domain.js'
import type { RuntimeEventPublication } from './events.js'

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

export interface ExecutionRegistryPort {
  registerDefinition(definition: CapabilityDefinition, adapter: CapabilityAdapter): void
}

export interface BusinessRequest<T> {
  readonly ingress: TrustedIngress
  readonly input: T
}
