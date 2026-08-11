import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { Type } from '@sinclair/typebox'
import { describe, expect, it } from 'vitest'
import {
  PORT_CONTRACT_VERSIONS,
  adapterManifestIssues,
  assertAdapterManifestCompatible,
  type CapabilityDefinition
} from '../../packages/contracts/src/index.js'
import {
  assertAdapterManifestSet,
  createCapabilityAdapterManifest,
  createProviderAdapterManifest
} from '../../apps/server/src/modules/adapters/manifests.js'
import { CapabilityRegistry } from '../../apps/server/src/modules/capability/registry.js'
import { ConfigRuntime } from '../../apps/server/src/modules/config/runtime.js'

const definition: CapabilityDefinition = {
  id: 'manifest_test',
  version: '1.0.0',
  name: 'Manifest test',
  kind: 'function',
  shortDescription: 'Verify Adapter manifest admission.',
  searchHints: [],
  loadMode: 'eager',
  modelSurfaces: ['callable_schema'],
  inputSchema: Type.Object({}, { additionalProperties: false }),
  adapterId: 'test.manifest',
  staticEffectScope: 'read_only',
  defaultAssignment: 'none',
  timeoutMs: 1000,
  outputLimitBytes: 1024
}

describe('AdapterManifest', () => {
  it('admits a compatible Capability Adapter and includes its manifest in the Registry digest', () => {
    const registry = new CapabilityRegistry()
    const manifest = createCapabilityAdapterManifest(definition)
    registry.register(definition, { execute: () => Promise.resolve({ text: 'ok' }) }, manifest)

    expect(registry.resolve(definition.id).manifest).toEqual(manifest)
    expect(registry.digest).toMatch(/^sha256:[0-9a-f]{64}$/)
  })

  it('rejects missing capabilities and incompatible Port versions', () => {
    const manifest = createCapabilityAdapterManifest(definition)
    expect(() => assertAdapterManifestCompatible({ ...manifest, capabilities: [] }, {
      capabilityId: definition.id
    })).toThrow(expect.objectContaining({ code: 'ADAPTER_INCOMPATIBLE' }))
    expect(adapterManifestIssues({
      ...manifest,
      portVersions: { capability_adapter: '2.0.0' }
    }, { supportedPortVersions: PORT_CONTRACT_VERSIONS })).toContain(
      'port_version_unsupported:capability_adapter'
    )
  })

  it('fails closed for an undeclared platform or runtime', () => {
    const manifest = createCapabilityAdapterManifest(definition)
    expect(() => assertAdapterManifestSet([{ ...manifest, platforms: ['linux-x64'] }], {
      platform: 'windows-x64', runtime: 'node'
    })).toThrow(expect.objectContaining({ code: 'ADAPTER_INCOMPATIBLE' }))
    expect(() => assertAdapterManifestSet([{ ...manifest, runtimes: ['node'] }], {
      platform: 'linux-x64', runtime: 'bun'
    })).toThrow(expect.objectContaining({ code: 'ADAPTER_INCOMPATIBLE' }))
  })

  it('binds each Provider Adapter manifest to its configured Model References', async () => {
    const content = await readFile(resolve('config/lens.jsonc'), 'utf8')
    const runtime = new ConfigRuntime('unused.jsonc')
    const validated = runtime.validate(content)
    if (validated.config === null) throw new Error('Expected a valid config fixture.')
    const manifest = createProviderAdapterManifest(validated.config, 'openai')

    expect(manifest.modelReferences).toEqual(['openai/gpt-5'])
    expect(() => assertAdapterManifestCompatible(manifest, {
      modelReference: 'openai/missing'
    })).toThrow(expect.objectContaining({ code: 'ADAPTER_INCOMPATIBLE' }))
    expect(adapterManifestIssues({
      ...manifest,
      modelReferences: [`openai/${'\u6a21'.repeat(200)}`]
    })).toContain('model_reference_invalid')
  })
})
