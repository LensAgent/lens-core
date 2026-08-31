import { Ajv, type ValidateFunction } from 'ajv'
import { digest } from '../core/codec.js'
import { fail, type AdapterManifest, type CapabilityAdapter, type CapabilityDefinition, type CapabilityInvocation, type CapabilityOutput, type EffectScope, type Json } from '../core/domain.js'
import { assertCapabilityManifest, type AdapterTarget } from './manifests.js'

export interface ResourceClaim {
  readonly resource: string
  readonly mode: 'read' | 'write'
}

export interface RegisteredCapability {
  readonly definition: CapabilityDefinition
  readonly adapter: CapabilityAdapter
  readonly manifest: AdapterManifest
  effect?(argumentsValue: Json): EffectScope
  claims(argumentsValue: Json, workspacePaths: readonly string[]): readonly ResourceClaim[]
}

interface Entry extends RegisteredCapability {
  readonly validate: ValidateFunction
  readonly validateOutput?: ValidateFunction
}

export class CapabilityRegistry {
  readonly #entries = new Map<string, Entry>()
  readonly #ajv = new Ajv({ allErrors: true, strict: false })

  constructor(readonly target: AdapterTarget) {}

  register(capability: RegisteredCapability): void {
    if (this.#entries.has(capability.definition.id)) fail('CAPABILITY_DUPLICATE', 503, `Capability ${capability.definition.id} is already registered.`)
    assertCapabilityManifest(capability.manifest, capability.definition, this.target)
    this.#entries.set(capability.definition.id, {
      ...capability,
      validate: this.#ajv.compile(capability.definition.inputSchema),
      ...(capability.definition.outputSchema === undefined ? {} : { validateOutput: this.#ajv.compile(capability.definition.outputSchema) })
    })
  }

  removeByAdapter(adapterId: string): void {
    for (const [capabilityId, entry] of this.#entries) {
      if (entry.definition.adapterId === adapterId) this.#entries.delete(capabilityId)
    }
  }

  list(): readonly CapabilityDefinition[] {
    return [...this.#entries.values()].map((entry) => entry.definition).sort((left, right) => left.id.localeCompare(right.id))
  }

  manifests(): readonly AdapterManifest[] {
    return [...this.#entries.values()].map((entry) => entry.manifest).sort((left, right) => left.id.localeCompare(right.id))
  }

  removeKind(kind: NonNullable<CapabilityDefinition['kind']>): void {
    for (const [capabilityId, entry] of this.#entries) {
      if (entry.definition.kind === kind) this.#entries.delete(capabilityId)
    }
  }

  contractDigest(): string {
    return digest({ version: 'capability-registry-v1', definitions: this.list() as unknown as Json, manifests: this.manifests() as unknown as Json })
  }

  get(capabilityId: string): CapabilityDefinition {
    return this.#entry(capabilityId).definition
  }

  find(capabilityId: string): CapabilityDefinition | undefined {
    return this.#entries.get(capabilityId)?.definition
  }

  search(query: string, limit: number): readonly CapabilityDefinition[] {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean)
    return this.list()
      .map((entry) => ({ entry, score: words.reduce((score, word) => score + `${entry.id} ${entry.title} ${entry.description}`.toLowerCase().split(word).length - 1, 0) }))
      .filter(({ score }) => score > 0)
      .sort((left, right) => right.score - left.score || left.entry.id.localeCompare(right.entry.id))
      .slice(0, limit)
      .map(({ entry }) => entry)
  }

  claims(capabilityId: string, argumentsValue: Json, workspacePaths: readonly string[]): readonly ResourceClaim[] {
    const entry = this.#validated(capabilityId, argumentsValue)
    try {
      return entry.claims(argumentsValue, workspacePaths)
    } catch {
      return [{ resource: '*', mode: 'write' }]
    }
  }

  effect(capabilityId: string, argumentsValue: Json): EffectScope {
    const entry = this.#validated(capabilityId, argumentsValue)
    const effect = entry.effect?.(argumentsValue) ?? entry.definition.effect
    if (!entry.manifest.effectScopes.includes(effect)) fail('ADAPTER_INCOMPATIBLE', 503, `Adapter manifest ${entry.manifest.id} does not cover effect ${effect}.`)
    return effect
  }

  async execute(invocation: CapabilityInvocation, validationArguments: Json = invocation.arguments): Promise<CapabilityOutput> {
    const entry = this.#validated(invocation.capabilityId, validationArguments)
    const output = await entry.adapter.execute(invocation)
    if (entry.validateOutput !== undefined) {
      const content = jsonObject(output.content)
      const structured = content?.structured_content
      if (structured !== undefined && !entry.validateOutput(structured)) {
        fail('RESULT_NORMALIZATION_FAILED', 422, 'Capability output does not match the declared Schema.')
      }
    }
    return output
  }

  #validated(capabilityId: string, argumentsValue: Json): Entry {
    const entry = this.#entry(capabilityId)
    if (!entry.validate(argumentsValue)) {
      fail('CAPABILITY_ARGUMENT_INVALID', 400, 'Capability arguments do not match the declared Schema.', {
        capability_id: capabilityId,
        issues: (entry.validate.errors ?? []).map((error) => ({ path: error.instancePath, message: error.message ?? 'invalid' }))
      })
    }
    return entry
  }

  #entry(capabilityId: string): Entry {
    const entry = this.#entries.get(capabilityId)
    if (entry === undefined) fail('CAPABILITY_NOT_FOUND', 404, `Capability ${capabilityId} is not registered.`)
    return entry
  }
}

function jsonObject(value: Json): Readonly<Record<string, Json>> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  return value as Readonly<Record<string, Json>>
}

export function claimsConflict(left: readonly ResourceClaim[], right: readonly ResourceClaim[]): boolean {
  for (const first of left) {
    for (const second of right) {
      if (first.resource !== '*' && second.resource !== '*' && first.resource !== second.resource) continue
      if (first.mode === 'write' || second.mode === 'write') return true
    }
  }
  return false
}
