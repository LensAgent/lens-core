import { ownEntry } from '../config/lookup.js'
import { digest } from '../core/codec.js'
import { ADAPTER_CONTRACT_VERSIONS, PORT_CONTRACT_VERSIONS, fail, type AdapterManifest, type AdapterPlatform, type AdapterRuntime, type CapabilityDefinition, type EffectScope, type Json } from '../core/domain.js'
import { ConfigSchema, type HarnessConfig } from '../config/schema.js'

export interface AdapterTarget {
  readonly platform: AdapterPlatform
  readonly runtime: AdapterRuntime
}

const platforms = Object.freeze(['windows-x64', 'linux-x64', 'darwin-x64', 'darwin-arm64'] as const)
const runtimes = Object.freeze(['node'] as const)

export function adapterTarget(runtime: AdapterRuntime): AdapterTarget {
  if (process.platform === 'win32' && process.arch === 'x64') return { platform: 'windows-x64', runtime }
  if (process.platform === 'linux' && process.arch === 'x64') return { platform: 'linux-x64', runtime }
  if (process.platform === 'darwin' && process.arch === 'x64') return { platform: 'darwin-x64', runtime }
  if (process.platform === 'darwin' && process.arch === 'arm64') return { platform: 'darwin-arm64', runtime }
  fail('ADAPTER_INCOMPATIBLE', 503, 'The current platform is not supported by Lens v1.')
}

export function capabilityManifest(definition: CapabilityDefinition, effectScopes: readonly EffectScope[] = [definition.effect]): AdapterManifest {
  return createManifest({
    id: `${definition.adapterId}:${definition.id}`,
    portVersions: { capability: PORT_CONTRACT_VERSIONS.capability },
    capabilities: [definition.id],
    effectScopes,
    configSchema: { input: definition.inputSchema, output: definition.outputSchema ?? null }
  })
}

export function providerManifest(config: HarnessConfig, providerId: string): AdapterManifest {
  const provider = ownEntry(config.providers, providerId)
  if (provider === undefined) fail('ADAPTER_INCOMPATIBLE', 503, `Provider ${providerId} is not configured.`)
  return createManifest({
    id: `provider:${providerId}`,
    portVersions: { model: PORT_CONTRACT_VERSIONS.model },
    modelReferences: Object.keys(provider.models).sort().map((modelId) => `${providerId}/${modelId}`),
    effectScopes: ['external'],
    configSchema: ConfigSchema.properties.providers
  })
}

export function coreManifests(config: HarnessConfig): readonly AdapterManifest[] {
  return [
    coreManifest('core.access', 'access', 'external', { listen: ConfigSchema.properties.listen, tls: ConfigSchema.properties.tls }),
    coreManifest('core.config', 'config', 'workspace_write', ConfigSchema),
    coreManifest('core.store', 'store', 'workspace_write', ConfigSchema.properties.database),
    coreManifest('core.events', 'event', 'read_only', ConfigSchema.properties.sse),
    coreManifest('core.execution', 'execution', 'full', ConfigSchema.properties.worker),
    coreManifest('core.result', 'result', 'workspace_write', { version: 1 }),
    coreManifest('core.tokenizer', 'tokenizer', 'read_only', ConfigSchema.properties.tokenizer),
    coreManifest('core.observability', 'observability', 'read_only', ConfigSchema.properties.observability),
    ...Object.keys(config.providers).sort().map((providerId) => providerManifest(config, providerId))
  ]
}

export function assertCapabilityManifest(manifest: AdapterManifest, definition: CapabilityDefinition, target: AdapterTarget): void {
  assertManifest(manifest, target)
  if (!manifest.capabilities.includes(definition.id) || !manifest.effectScopes.includes(definition.effect)) {
    fail('ADAPTER_INCOMPATIBLE', 503, `Adapter manifest ${manifest.id} does not cover Capability ${definition.id}.`)
  }
}

export function assertProviderManifest(manifest: AdapterManifest, reference: string, target: AdapterTarget): void {
  assertManifest(manifest, target)
  if (!manifest.modelReferences.includes(reference) || !manifest.effectScopes.includes('external')) {
    fail('ADAPTER_INCOMPATIBLE', 503, `Adapter manifest ${manifest.id} does not cover Model ${reference}.`)
  }
}

export function assertManifestSet(manifests: readonly AdapterManifest[], target: AdapterTarget): void {
  const ids = new Set<string>()
  for (const manifest of manifests) {
    assertManifest(manifest, target)
    if (ids.has(manifest.id)) fail('ADAPTER_INCOMPATIBLE', 503, `Adapter manifest ${manifest.id} is duplicated.`)
    ids.add(manifest.id)
  }
}

export function manifestSetDigest(manifests: readonly AdapterManifest[], target: AdapterTarget): string {
  assertManifestSet(manifests, target)
  return digest([...manifests].sort((left, right) => left.id.localeCompare(right.id)) as unknown as Json)
}

function coreManifest(id: string, port: keyof typeof PORT_CONTRACT_VERSIONS, effect: EffectScope, configSchema: unknown): AdapterManifest {
  return createManifest({ id, portVersions: { [port]: PORT_CONTRACT_VERSIONS[port] }, effectScopes: [effect], configSchema })
}

function createManifest(input: {
  readonly id: string
  readonly portVersions: Readonly<Record<string, string>>
  readonly capabilities?: readonly string[]
  readonly modelReferences?: readonly string[]
  readonly effectScopes: readonly EffectScope[]
  readonly configSchema: unknown
}): AdapterManifest {
  return Object.freeze({
    id: input.id,
    version: '1.0.0',
    portVersions: Object.freeze({ ...input.portVersions }),
    capabilities: Object.freeze([...(input.capabilities ?? [])]),
    modelReferences: Object.freeze([...(input.modelReferences ?? [])]),
    platforms,
    runtimes,
    effectScopes: Object.freeze([...input.effectScopes]),
    concurrencyContractVersion: ADAPTER_CONTRACT_VERSIONS.concurrency,
    errorContractVersion: ADAPTER_CONTRACT_VERSIONS.error,
    cancellationContractVersion: ADAPTER_CONTRACT_VERSIONS.cancellation,
    timeoutContractVersion: ADAPTER_CONTRACT_VERSIONS.timeout,
    recoveryContractVersion: ADAPTER_CONTRACT_VERSIONS.recovery,
    configSchemaDigest: `sha256:${digest(JSON.parse(JSON.stringify(input.configSchema)) as Json)}`,
    conformanceTestVersion: ADAPTER_CONTRACT_VERSIONS.conformance
  })
}

function assertManifest(manifest: AdapterManifest, target: AdapterTarget): void {
  const validContracts = manifest.concurrencyContractVersion === ADAPTER_CONTRACT_VERSIONS.concurrency
    && manifest.errorContractVersion === ADAPTER_CONTRACT_VERSIONS.error
    && manifest.cancellationContractVersion === ADAPTER_CONTRACT_VERSIONS.cancellation
    && manifest.timeoutContractVersion === ADAPTER_CONTRACT_VERSIONS.timeout
    && manifest.recoveryContractVersion === ADAPTER_CONTRACT_VERSIONS.recovery
    && manifest.conformanceTestVersion === ADAPTER_CONTRACT_VERSIONS.conformance
  const validPorts = Object.entries(manifest.portVersions).length > 0
    && Object.entries(manifest.portVersions).every(([port, version]) => ownEntry(PORT_CONTRACT_VERSIONS, port) === version)
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(manifest.id)
    || manifest.version.length === 0
    || !validPorts
    || !validContracts
    || !manifest.platforms.includes(target.platform)
    || !manifest.runtimes.includes(target.runtime)
    || manifest.effectScopes.length === 0
    || !/^sha256:[0-9a-f]{64}$/.test(manifest.configSchemaDigest)) {
    fail('ADAPTER_INCOMPATIBLE', 503, `Adapter manifest ${manifest.id || '<unknown>'} is incompatible.`)
  }
}
