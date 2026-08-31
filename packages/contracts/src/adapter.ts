import type { EffectScope } from './domain.js'

export type AdapterPlatform = 'windows-x64' | 'linux-x64' | 'darwin-x64' | 'darwin-arm64'
export type AdapterRuntime = 'node' | 'bun'

export const ADAPTER_CONTRACT_VERSIONS = Object.freeze({
  concurrency: '1.0.0',
  error: '1.0.0',
  cancellation: '1.0.0',
  timeout: '1.0.0',
  recovery: '1.0.0',
  conformance: '1.0.0'
})

export interface AdapterManifest {
  readonly id: string
  readonly version: string
  readonly portVersions: Readonly<Record<string, string>>
  readonly capabilities: readonly string[]
  readonly modelReferences: readonly string[]
  readonly platforms: readonly AdapterPlatform[]
  readonly runtimes: readonly AdapterRuntime[]
  readonly effectScopes: readonly EffectScope[]
  readonly concurrencyContractVersion: string
  readonly errorContractVersion: string
  readonly cancellationContractVersion: string
  readonly timeoutContractVersion: string
  readonly recoveryContractVersion: string
  readonly configSchemaDigest: string
  readonly conformanceTestVersion: string
}
