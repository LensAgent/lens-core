import {
  ADAPTER_CONTRACT_VERSIONS,
  PORT_CONTRACT_VERSIONS,
  assertAdapterManifestCompatible,
  lensError,
  type AdapterManifest,
  type AdapterPlatform,
  type AdapterRuntime,
  type CapabilityDefinition,
  type EffectScope
} from '../../../../../packages/contracts/src/index.js'
import { digestJson } from '../../shared/codec.js'
import {
  HarnessConfigSchema,
  modelReferenceForProviderModel,
  type HarnessConfig
} from '../config/schema.js'
import { capabilityManifestEffectScopes } from '../capability/effects.js'

export interface AdapterRuntimeTarget {
  readonly platform: AdapterPlatform
  readonly runtime: AdapterRuntime
}

const CORE_PLATFORMS = Object.freeze(['windows-x64', 'linux-x64', 'darwin-x64', 'darwin-arm64'] as const)
const CORE_RUNTIMES = Object.freeze(['node', 'bun'] as const)

export function createCapabilityAdapterManifest(
  definition: CapabilityDefinition,
  configSchema?: unknown,
  additionalPortVersions: Readonly<Record<string, string>> = {}
): AdapterManifest {
  return manifest({
    id: definition.adapterId,
    version: definition.version,
    portVersions: {
      capability_adapter: PORT_CONTRACT_VERSIONS.capability_adapter,
      ...additionalPortVersions
    },
    capabilities: [definition.id],
    effectScopes: capabilityManifestEffectScopes(definition),
    configSchemaDigest: digestJson({
      version: 'capability-adapter-config-schema-v1',
      config_schema: configSchema ?? null,
      input_schema: definition.inputSchema ?? null,
      output_schema: definition.outputSchema ?? null,
      timeout_ms: definition.timeoutMs,
      output_limit_bytes: definition.outputLimitBytes
    })
  })
}

export function createProviderAdapterManifest(
  config: Readonly<HarnessConfig>,
  providerId: string
): AdapterManifest {
  const provider = config.providers[providerId]
  if (provider === undefined) {
    throw lensError('ADAPTER_INCOMPATIBLE', 'A Provider Adapter configuration is missing.', 503)
  }
  return manifest({
    id: providerAdapterId(providerId),
    version: '1.0.0',
    portVersions: { model_gateway: PORT_CONTRACT_VERSIONS.model_gateway },
    modelReferences: Object.keys(provider.models)
      .map((modelId) => modelReferenceForProviderModel(providerId, modelId))
      .sort(compareCodePoint),
    effectScopes: ['external'],
    configSchemaDigest: digestJson({
      version: 'provider-adapter-config-schema-v1',
      adapter: provider.adapter,
      schema: HarnessConfigSchema.properties.providers
    })
  })
}

export function providerAdapterId(providerId: string): string {
  return `core.provider.${providerId}`
}

export function coreRuntimeAdapterManifests(config: Readonly<HarnessConfig>): readonly AdapterManifest[] {
  const properties = HarnessConfigSchema.properties
  return Object.freeze([
    manifest({
      id: 'core.access.fastify',
      portVersions: { access: PORT_CONTRACT_VERSIONS.access },
      effectScopes: ['external'],
      configSchemaDigest: digestJson({ listen: properties.listen, tls: properties.tls, pair: 'pair-file-v1' })
    }),
    manifest({
      id: 'core.config.jsonc',
      portVersions: { config: PORT_CONTRACT_VERSIONS.config },
      effectScopes: ['workspace_write'],
      configSchemaDigest: digestJson(HarnessConfigSchema)
    }),
    manifest({
      id: 'core.store.sqlite',
      portVersions: { store: PORT_CONTRACT_VERSIONS.store },
      effectScopes: ['workspace_write'],
      configSchemaDigest: digestJson(properties.database)
    }),
    manifest({
      id: 'core.event.memory',
      portVersions: { event: PORT_CONTRACT_VERSIONS.event },
      effectScopes: ['read_only'],
      configSchemaDigest: digestJson(properties.sse)
    }),
    manifest({
      id: 'core.execution.worker',
      portVersions: { execution: PORT_CONTRACT_VERSIONS.execution },
      effectScopes: ['full'],
      configSchemaDigest: digestJson(properties.worker)
    }),
    manifest({
      id: 'core.result.normalizer',
      portVersions: { result: PORT_CONTRACT_VERSIONS.result },
      effectScopes: ['workspace_write'],
      configSchemaDigest: digestJson({ version: 'result-normalizer-config-v1', inline_limit_bytes: 65536 })
    }),
    manifest({
      id: 'core.tokenizer.universal-tel',
      portVersions: { tokenizer: PORT_CONTRACT_VERSIONS.tokenizer },
      effectScopes: ['read_only'],
      configSchemaDigest: digestJson(properties.tokenizer)
    }),
    manifest({
      id: 'core.cache-planner',
      portVersions: { cache_planner: PORT_CONTRACT_VERSIONS.cache_planner },
      effectScopes: ['read_only'],
      configSchemaDigest: digestJson(properties.providerPromptCache)
    }),
    manifest({
      id: 'core.observability.agent-ops',
      portVersions: { observability: PORT_CONTRACT_VERSIONS.observability },
      effectScopes: ['read_only'],
      configSchemaDigest: digestJson({ version: 'agent-ops-config-v1', capacity: 'positive_integer' })
    }),
    ...Object.keys(config.providers).sort(compareCodePoint)
      .map((providerId) => createProviderAdapterManifest(config, providerId))
  ])
}

export function assertAdapterManifestSet(
  manifests: readonly AdapterManifest[],
  target: AdapterRuntimeTarget
): void {
  const ids = new Set<string>()
  for (const item of manifests) {
    assertAdapterManifestCompatible(item, {
      platform: target.platform,
      runtime: target.runtime,
      supportedPortVersions: PORT_CONTRACT_VERSIONS
    })
    if (ids.has(item.id)) {
      throw lensError('ADAPTER_INCOMPATIBLE', 'Adapter manifests contain a duplicate ID.', 503, {
        details: { adapter_id: item.id }
      })
    }
    ids.add(item.id)
  }
}

export function adapterManifestSetDigest(manifests: readonly AdapterManifest[]): string {
  return digestJson([...manifests].sort((left, right) => compareCodePoint(left.id, right.id)))
}

function manifest(input: {
  readonly id: string
  readonly version?: string
  readonly portVersions: Readonly<Record<string, string>>
  readonly capabilities?: readonly string[]
  readonly modelReferences?: readonly `${string}/${string}`[]
  readonly effectScopes: readonly EffectScope[]
  readonly configSchemaDigest: string
}): AdapterManifest {
  return Object.freeze({
    id: input.id,
    version: input.version ?? '1.0.0',
    portVersions: Object.freeze({ ...input.portVersions }),
    capabilities: Object.freeze([...(input.capabilities ?? [])]),
    modelReferences: Object.freeze([...(input.modelReferences ?? [])]),
    platforms: CORE_PLATFORMS,
    runtimes: CORE_RUNTIMES,
    effectScopes: Object.freeze([...input.effectScopes]),
    concurrencyContractVersion: ADAPTER_CONTRACT_VERSIONS.concurrency,
    errorContractVersion: ADAPTER_CONTRACT_VERSIONS.error,
    cancellationContractVersion: ADAPTER_CONTRACT_VERSIONS.cancellation,
    timeoutContractVersion: ADAPTER_CONTRACT_VERSIONS.timeout,
    recoveryContractVersion: ADAPTER_CONTRACT_VERSIONS.recovery,
    configSchemaDigest: input.configSchemaDigest,
    conformanceTestVersion: ADAPTER_CONTRACT_VERSIONS.conformance
  })
}

function compareCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
