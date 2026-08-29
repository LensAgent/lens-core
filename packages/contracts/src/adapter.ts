import type { EffectScope } from './domain.js'
import { lensError } from './errors.js'

export type ModelReference = `${string}/${string}`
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
  readonly modelReferences: readonly ModelReference[]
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

export interface AdapterManifestRequirements {
  readonly adapterId?: string
  readonly requiredPortVersions?: Readonly<Record<string, string>>
  readonly supportedPortVersions?: Readonly<Record<string, string>>
  readonly platform?: AdapterPlatform
  readonly runtime?: AdapterRuntime
  readonly capabilityId?: string
  readonly modelReference?: ModelReference
  readonly effectScope?: EffectScope
}

export function assertAdapterManifestCompatible(
  value: unknown,
  requirements: AdapterManifestRequirements = {}
): asserts value is AdapterManifest {
  const issues = adapterManifestIssues(value, requirements)
  if (issues.length === 0) return
  const adapterId = isRecord(value) && typeof value.id === 'string' ? value.id : null
  throw lensError('ADAPTER_INCOMPATIBLE', 'An Adapter manifest is missing or incompatible.', 503, {
    details: { adapter_id: adapterId, issue_count: issues.length }
  })
}

export function adapterManifestIssues(
  value: unknown,
  requirements: AdapterManifestRequirements = {}
): readonly string[] {
  if (!isRecord(value)) return ['manifest_not_object']
  const issues: string[] = []
  const id = stringField(value, 'id', issues)
  if (id !== null && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id)) issues.push('id_invalid')
  stringField(value, 'version', issues)
  const portVersions = recordOfStrings(value.portVersions, 'port_versions', issues)
  if (portVersions !== null && Object.keys(portVersions).length === 0) issues.push('port_versions_empty')
  const capabilities = stringArray(value.capabilities, 'capabilities', issues)
  const modelReferences = stringArray(value.modelReferences, 'model_references', issues)
  const platforms = enumArray(value.platforms, 'platforms', ['windows-x64', 'linux-x64', 'darwin-x64', 'darwin-arm64'], issues)
  const runtimes = enumArray(value.runtimes, 'runtimes', ['node', 'bun'], issues)
  const effectScopes = enumArray(
    value.effectScopes,
    'effect_scopes',
    ['read_only', 'workspace_write', 'external', 'full'],
    issues
  )
  if (capabilities !== null && capabilities.some((item) => item.length === 0)) issues.push('capability_invalid')
  if (modelReferences !== null && modelReferences.some((item) => !isModelReference(item))) {
    issues.push('model_reference_invalid')
  }
  if (platforms !== null && platforms.length === 0) issues.push('platforms_empty')
  if (runtimes !== null && runtimes.length === 0) issues.push('runtimes_empty')
  if (effectScopes !== null && effectScopes.length === 0) issues.push('effect_scopes_empty')

  exactContractVersion(value, 'concurrencyContractVersion', ADAPTER_CONTRACT_VERSIONS.concurrency, issues)
  exactContractVersion(value, 'errorContractVersion', ADAPTER_CONTRACT_VERSIONS.error, issues)
  exactContractVersion(value, 'cancellationContractVersion', ADAPTER_CONTRACT_VERSIONS.cancellation, issues)
  exactContractVersion(value, 'timeoutContractVersion', ADAPTER_CONTRACT_VERSIONS.timeout, issues)
  exactContractVersion(value, 'recoveryContractVersion', ADAPTER_CONTRACT_VERSIONS.recovery, issues)
  exactContractVersion(value, 'conformanceTestVersion', ADAPTER_CONTRACT_VERSIONS.conformance, issues)
  const configSchemaDigest = stringField(value, 'configSchemaDigest', issues)
  if (configSchemaDigest !== null && !/^sha256:[0-9a-f]{64}$/.test(configSchemaDigest)) {
    issues.push('config_schema_digest_invalid')
  }

  if (requirements.adapterId !== undefined && id !== requirements.adapterId) issues.push('adapter_id_mismatch')
  for (const [port, requiredVersion] of Object.entries(requirements.requiredPortVersions ?? {})) {
    if (portVersions?.[port] !== requiredVersion) issues.push(`port_version_mismatch:${port}`)
  }
  for (const [port, declaredVersion] of Object.entries(portVersions ?? {})) {
    if (requirements.supportedPortVersions !== undefined
      && requirements.supportedPortVersions[port] !== declaredVersion) {
      issues.push(`port_version_unsupported:${port}`)
    }
  }
  if (requirements.platform !== undefined && !platforms?.includes(requirements.platform)) {
    issues.push('platform_incompatible')
  }
  if (requirements.runtime !== undefined && !runtimes?.includes(requirements.runtime)) {
    issues.push('runtime_incompatible')
  }
  if (requirements.capabilityId !== undefined && !capabilities?.includes(requirements.capabilityId)) {
    issues.push('capability_missing')
  }
  if (requirements.modelReference !== undefined && !modelReferences?.includes(requirements.modelReference)) {
    issues.push('model_reference_missing')
  }
  if (requirements.effectScope !== undefined && !effectScopes?.includes(requirements.effectScope)) {
    issues.push('effect_scope_incompatible')
  }
  return issues
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringField(
  value: Readonly<Record<string, unknown>>,
  key: string,
  issues: string[]
): string | null {
  const field = value[key]
  if (typeof field !== 'string' || field.length === 0) {
    issues.push(`${camelToSnake(key)}_invalid`)
    return null
  }
  return field
}

function recordOfStrings(value: unknown, name: string, issues: string[]): Readonly<Record<string, string>> | null {
  if (!isRecord(value) || Object.values(value).some((item) => typeof item !== 'string' || item.length === 0)) {
    issues.push(`${name}_invalid`)
    return null
  }
  return value as Readonly<Record<string, string>>
}

function stringArray(value: unknown, name: string, issues: string[]): readonly string[] | null {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')
    || new Set(value).size !== value.length) {
    issues.push(`${name}_invalid`)
    return null
  }
  return value as readonly string[]
}

function enumArray<const Value extends string>(
  value: unknown,
  name: string,
  allowed: readonly Value[],
  issues: string[]
): readonly Value[] | null {
  const values = stringArray(value, name, issues)
  if (values === null) return null
  if (values.some((item) => !allowed.includes(item as Value))) {
    issues.push(`${name}_unsupported`)
    return null
  }
  return values as readonly Value[]
}

function exactContractVersion(
  value: Readonly<Record<string, unknown>>,
  key: string,
  expected: string,
  issues: string[]
): void {
  if (value[key] !== expected) issues.push(`${camelToSnake(key)}_incompatible`)
}

export function isModelReference(value: string): value is ModelReference {
  if (new TextEncoder().encode(value).byteLength > 512) return false
  const separator = value.indexOf('/')
  if (separator < 1 || !/^[a-z0-9][a-z0-9._-]{0,127}$/u.test(value.slice(0, separator))) return false
  const model = value.slice(separator + 1)
  if (model.length === 0) return false
  for (let index = 0; index < model.length; index += 1) {
    const code = model.charCodeAt(index)
    if (code <= 0x20 || code === 0x7f) return false
  }
  return true
}

function camelToSnake(value: string): string {
  return value.replace(/[A-Z]/g, (character) => `_${character.toLowerCase()}`)
}
