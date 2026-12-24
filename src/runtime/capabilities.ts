import { isAbsolute, resolve, sep } from 'node:path'
import { Ajv, type ValidateFunction } from 'ajv'
import { digest, jsonRecord } from '../core/codec.js'
import { fail, type AdapterManifest, type CapabilityAdapter, type CapabilityDefinition, type CapabilityInvocation, type CapabilityOutput, type EffectScope, type Json } from '../core/domain.js'
import { assertCapabilityManifest, type AdapterTarget } from './manifests.js'
import { failToolSchema } from './tool-schema-errors.js'

export interface ResourceClaim {
  readonly resource: string
  readonly mode: 'read' | 'write'
}

export interface ClaimContext {
  readonly projectId: string
  readonly workspaceId: string
  readonly workspacePaths: readonly string[]
  readonly arguments: Json
}

export interface RegisteredCapability {
  readonly definition: CapabilityDefinition
  readonly adapter: CapabilityAdapter
  readonly manifest: AdapterManifest
  available?(): boolean
  effect?(argumentsValue: Json): EffectScope
  claims(context: ClaimContext): readonly ResourceClaim[]
}

interface Entry extends RegisteredCapability {
  readonly validate: ValidateFunction
  readonly validateOutput?: ValidateFunction
  readonly inputSchemaDigest: string
}

export class CapabilityRegistry {
  readonly #entries = new Map<string, Entry>()
  readonly #ajv = new Ajv({ allErrors: true, strict: false })
  #version = 0

  constructor(readonly target: AdapterTarget, readonly disabledSkill: (capabilityId: string) => boolean = () => false) {}

  get version(): number { return this.#version }

  register(capability: RegisteredCapability): void {
    if (this.#entries.has(capability.definition.id)) fail('CAPABILITY_DUPLICATE', 503, `Capability ${capability.definition.id} is already registered.`)
    this.#entries.set(capability.definition.id, this.#compile(capability))
    this.#version++
  }

  #compile(capability: RegisteredCapability): Entry {
    assertCapabilityManifest(capability.manifest, capability.definition, this.target)
    // Isolate untrusted MCP schemas in a dedicated Ajv instance so colliding $id values
    // cannot poison built-in or other adapters' schema registries.
    const compiler = capability.definition.adapterId.startsWith('mcp:')
      ? new Ajv({ allErrors: true, strict: false })
      : this.#ajv
    return {
      ...capability,
      validate: compiler.compile(capability.definition.inputSchema),
      ...(capability.definition.outputSchema === undefined ? {} : { validateOutput: compiler.compile(capability.definition.outputSchema) }),
      inputSchemaDigest: digest(capability.definition.inputSchema)
    }
  }

  prepareAdapterReplacement(adapterId: string, capabilities: readonly RegisteredCapability[]): () => void {
    const next = new Map([...this.#entries].filter(([, entry]) => entry.definition.adapterId !== adapterId))
    for (const capability of capabilities) {
      if (capability.definition.adapterId !== adapterId) fail('ADAPTER_INCOMPATIBLE', 503, 'A replacement Capability belongs to a different adapter.')
      if (next.has(capability.definition.id)) fail('CAPABILITY_DUPLICATE', 503, `Capability ${capability.definition.id} is already registered.`)
      next.set(capability.definition.id, this.#compile(capability))
    }
    return () => {
      this.#entries.clear()
      for (const [id, entry] of next) this.#entries.set(id, entry)
      this.#version++
    }
  }

  replaceKind(kind: NonNullable<CapabilityDefinition['kind']>, capabilities: readonly RegisteredCapability[]): void {
    const next = new Map([...this.#entries].filter(([, entry]) => entry.definition.kind !== kind))
    for (const capability of capabilities) {
      if (capability.definition.kind !== kind) fail('ADAPTER_INCOMPATIBLE', 503, 'Replacement Capability kind mismatch.')
      if (next.has(capability.definition.id)) fail('CAPABILITY_DUPLICATE', 503, `Capability ${capability.definition.id} is already registered.`)
      next.set(capability.definition.id, this.#compile(capability))
    }
    this.#entries.clear()
    for (const [id, entry] of next) this.#entries.set(id, entry)
    this.#version++
  }

  list(): readonly CapabilityDefinition[] {
    return [...this.#entries.values()].filter(entry => !this.disabledSkill(entry.definition.id) && entry.available?.() !== false)
      .map((entry) => entry.definition).sort((left, right) => left.id.localeCompare(right.id))
  }

  discoveredSkills(): readonly CapabilityDefinition[] {
    return [...this.#entries.values()].filter(entry => entry.definition.kind === 'skill').map(entry => entry.definition)
      .sort((left, right) => left.id.localeCompare(right.id))
  }

  available(capabilityId: string): boolean {
    return !this.disabledSkill(capabilityId) && this.#entries.get(capabilityId)?.available?.() !== false
  }

  catalog(): readonly Readonly<Record<string, Json>>[] {
    return [...this.#entries.values()]
      .filter(entry => !this.disabledSkill(entry.definition.id) && entry.available?.() !== false)
      .map((entry) => ({
        capability_id: entry.definition.id,
        kind: entry.definition.kind ?? 'tool',
        name: entry.definition.title,
        short_description: entry.definition.description,
        search_hints: [] as readonly string[],
        load_mode: entry.definition.loadMode,
        model_surfaces: entry.definition.promptText === undefined
          ? ['callable_schema']
          : ['callable_schema', 'prompt_instruction'],
        definition_version: entry.manifest.version,
        definition_digest: entry.manifest.configSchemaDigest
      }))
      .sort((left, right) => left.kind.localeCompare(right.kind)
        || left.capability_id.localeCompare(right.capability_id)
        || left.definition_version.localeCompare(right.definition_version))
  }

  manifests(): readonly AdapterManifest[] {
    return [...this.#entries.values()].map((entry) => entry.manifest).sort((left, right) => left.id.localeCompare(right.id))
  }

  removeKind(kind: NonNullable<CapabilityDefinition['kind']>): void {
    let removed = false
    for (const [capabilityId, entry] of this.#entries) {
      if (entry.definition.kind === kind) {
        this.#entries.delete(capabilityId)
        removed = true
      }
    }
    if (removed) this.#version++
  }

  contractManifests(): readonly AdapterManifest[] {
    const contract = new Set(this.list().filter((definition) => definition.kind !== 'skill').map((definition) => definition.id))
    return this.manifests().filter((manifest) => manifest.capabilities.every((capability) => contract.has(capability)))
  }

  get(capabilityId: string): CapabilityDefinition {
    return this.#entry(capabilityId).definition
  }

  inputSchemaDigest(capabilityId: string): string {
    return this.#entry(capabilityId).inputSchemaDigest
  }

  find(capabilityId: string): CapabilityDefinition | undefined {
    return this.#entries.get(capabilityId)?.definition
  }

  search(query: string): readonly CapabilityDefinition[] {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean)
    return this.list()
      .map((entry) => ({ entry, score: words.reduce((score, word) => score + `${entry.id} ${entry.title} ${entry.description}`.toLowerCase().split(word).length - 1, 0) }))
      .filter(({ score }) => score > 0)
      .sort((left, right) => right.score - left.score || left.entry.id.localeCompare(right.entry.id))
      .map(({ entry }) => entry)
  }

  claims(capabilityId: string, context: ClaimContext): readonly ResourceClaim[] {
    const entry = this.#validated(capabilityId, context.arguments)
    try {
      return entry.claims(context)
    } catch {
      return [{ resource: '*', mode: 'write' }]
    }
  }

  effect(capabilityId: string, argumentsValue: Json): EffectScope {
    const entry = this.#validated(capabilityId, argumentsValue)
    if (capabilityId === 'programmatic_tool_run') {
      const program = jsonRecord(argumentsValue)?.program
      const levels: EffectScope[] = ['read_only', 'workspace_write', 'external', 'full']
      let highest: EffectScope = 'read_only'
      // Preflight literal accesses only. Computed calls still require independent admission.
      if (typeof program === 'string') {
        for (const match of program.matchAll(/\btools\s*(?:\.\s*(\w+)|\[\s*['"]([^'"]+)['"]\s*\])/gu)) {
          const scope = this.find(match[1] ?? match[2] ?? '')?.effect
          if (scope && levels.indexOf(scope) > levels.indexOf(highest)) highest = scope
        }
      }
      return highest
    }
    const effect = entry.effect?.(argumentsValue) ?? entry.definition.effect
    if (!entry.manifest.effectScopes.includes(effect)) fail('ADAPTER_INCOMPATIBLE', 503, `Adapter manifest ${entry.manifest.id} does not cover effect ${effect}.`)
    return effect
  }

  async execute(invocation: CapabilityInvocation, validationArguments: Json = invocation.arguments): Promise<CapabilityOutput> {
    const entry = this.#validated(invocation.capabilityId, validationArguments)
    const output = await entry.adapter.execute(invocation)
    const { contentFormat, ...result } = output
    const structured = jsonRecord(output.content)?.structured_content
    const validateOutput = output.outcome === 'failed' ? undefined : entry.validateOutput
    if (contentFormat === 'structured' || validateOutput !== undefined) {
      if (structured === undefined) fail('RESULT_NORMALIZATION_FAILED', 422, 'Structured tool output requires content.structured_content.', {
        capability_id: invocation.capabilityId, phase: 'output',
        issues: [{ path: '/content/structured_content', keyword: 'required', message: 'Missing structured_content.', params: { missingProperty: 'structured_content' } }]
      })
      if (validateOutput !== undefined && !validateOutput(structured)) failToolSchema(invocation.capabilityId, 'output', validateOutput.errors ?? [])
      if (contentFormat === 'structured') return { ...result, content: structured }
    }
    return result
  }

  #validated(capabilityId: string, argumentsValue: Json): Entry {
    const entry = this.#entry(capabilityId)
    if (entry.available?.() === false) fail('CAPABILITY_DISABLED', 403, `Capability ${capabilityId} is disabled by the current configuration.`)
    if (!entry.validate(argumentsValue)) {
      failToolSchema(capabilityId, 'input', entry.validate.errors ?? [])
    }
    return entry
  }

  #entry(capabilityId: string): Entry {
    if (this.disabledSkill(capabilityId)) fail('SKILL_DISABLED', 403, `Skill ${capabilityId} is disabled for this Project.`)
    const entry = this.#entries.get(capabilityId)
    if (entry === undefined) fail('CAPABILITY_NOT_FOUND', 404, `Capability ${capabilityId} is not registered.`)
    return entry
  }
}

export function claimsConflict(left: readonly ResourceClaim[], right: readonly ResourceClaim[]): boolean {
  for (const first of left) {
    for (const second of right) {
      if (!resourcesOverlap(first.resource, second.resource)) continue
      if (first.mode === 'write' || second.mode === 'write') return true
    }
  }
  return false
}

function resourcesOverlap(left: string, right: string): boolean {
  if (left === '*' || right === '*') return true
  const first = fileKey(left)
  const second = fileKey(right)
  if (first === undefined || second === undefined) return left === right
  return first === second || contains(first, second) || contains(second, first)
}

function fileKey(resource: string): string | undefined {
  if (!isAbsolute(resource)) return undefined
  const normalized = resolve(resource)
  return process.platform === 'linux' ? normalized : normalized.toLowerCase()
}

function contains(parent: string, child: string): boolean {
  return child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`)
}
