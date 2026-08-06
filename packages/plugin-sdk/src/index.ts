import type {
  AccessPort,
  CapabilityAdapter,
  CapabilityDefinition,
  ExecutionRegistryPort
} from '../../contracts/src/index.js'

export type { AccessPort } from '../../contracts/src/index.js'

export interface LensPluginManifest {
  readonly id: string
  readonly version: string
  readonly engines: {
    readonly node: string
    readonly bun?: string
  }
  readonly entry: string
  readonly capabilities?: readonly CapabilityDefinition[]
  readonly migrations?: readonly PluginMigrationDescriptor[]
}

export interface PluginMigrationDescriptor {
  readonly version: number
  readonly name: string
  readonly sql: string
}

/**
 * Contract declaration for a plugin that replaces the core AccessPort.
 *
 * `compatible=true` means the replacement preserves the core Access invariants
 * (device allowlist semantics, no cross-origin access, TrustedIngress shape).
 * `compatible=false` requires at least one human-readable `deviations` entry;
 * the Runtime then marks the plugin `incompatible` and Snapshot and Health
 * expose the deviations per Level 2 §5.3 and Level 3 `02-http-access-contracts.md`.
 */
export interface AccessPortReplacementDeclaration {
  readonly compatible: boolean
  readonly mode: string
  readonly deviations?: readonly string[]
}

export interface LensPluginContext {
  readonly registry: ExecutionRegistryPort
  registerCapability(definition: CapabilityDefinition, adapter: CapabilityAdapter): void
  /**
   * Hands the plugin the AccessPort implementation that the HTTP Server must
   * use for client identification and authorization. At most one plugin may
   * replace the AccessPort.
   */
  replaceAccessPort(port: AccessPort, declaration: AccessPortReplacementDeclaration): void
}

export interface LensPlugin {
  activate(context: LensPluginContext): Promise<void> | void
}
