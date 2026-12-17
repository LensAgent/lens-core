import { isAbsolute, resolve, sep } from 'node:path'
import { Ajv, type ValidateFunction } from 'ajv'
import { jsonRecord } from '../core/codec.js'
import { fail, type AdapterManifest, type CapabilityAdapter, type CapabilityDefinition, type CapabilityInvocation, type CapabilityOutput, type EffectScope, type Json } from '../core/domain.js'
import { assertCapabilityManifest, type AdapterTarget } from './manifests.js'
import { failToolSchema } from './tool-schema-errors.js'

export interface ResourceClaim {
  readonly resource: string
  readonly mode: 'read' | 'write'
}

// Everything a Capability needs to name the resources it will touch. Deliberately synchronous and
// Core-local: claim computation feeds Claim admission, which AGENTS.md requires to sit in the same
// critical section as the QUEUED -> EXECUTING CAS, so it must not do I/O. revert_call needs
// projectId/workspaceId to resolve its target Calls out of the Store, which is why this is a context
// object rather than a pair of positional arguments.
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
}

export class CapabilityRegistry {
  readonly #entries = new Map<string, Entry>()
  readonly #ajv = new Ajv({ allErrors: true, strict: false })

  constructor(readonly target: AdapterTarget, readonly disabledSkill: (capabilityId: string) => boolean = () => false) {}

  register(capability: RegisteredCapability): void {
    if (this.#entries.has(capability.definition.id)) fail('CAPABILITY_DUPLICATE', 503, `Capability ${capability.definition.id} is already registered.`)
    this.#entries.set(capability.definition.id, this.#compile(capability))
  }

  #compile(capability: RegisteredCapability): Entry {
    assertCapabilityManifest(capability.manifest, capability.definition, this.target)
    return {
      ...capability,
      validate: this.#ajv.compile(capability.definition.inputSchema),
      ...(capability.definition.outputSchema === undefined ? {} : { validateOutput: this.#ajv.compile(capability.definition.outputSchema) })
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
    }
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

  /**
   * `CAP-01` `CapabilityCatalogEntry`: the documented, safe projection of the Registry.
   *
   * The Route used to return the internal `CapabilityDefinition` instead, which both used
   * camelCase names the contract does not define -- so a client reading `capability_id`,
   * `short_description` or `load_mode` got nothing -- and published the adapter id, the input JSON
   * Schema and the output limit, none of which the catalog entry contains. Ordering follows 02A:
   * `kind`, then `capability_id`, then `definition_version`.
   */
  catalog(): readonly Readonly<Record<string, Json>>[] {
    return [...this.#entries.values()]
      .filter(entry => !this.disabledSkill(entry.definition.id) && entry.available?.() !== false)
      .map((entry) => ({
        capability_id: entry.definition.id,
        kind: entry.definition.kind ?? 'tool',
        name: entry.definition.title,
        short_description: entry.definition.description,
        // The definition carries no hint list; an empty array states that rather than inventing
        // tokens that would then rank search results.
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
    for (const [capabilityId, entry] of this.#entries) {
      if (entry.definition.kind === kind) this.#entries.delete(capabilityId)
    }
  }

  /**
   * The manifests that make up the runtime contract.
   *
   * Workspace Skills are excluded deliberately. They are Project-local file content, so including
   * them made `runtime_contract_digest` -- which `/health/ready` publishes with no Project scope --
   * depend on which Project was asked. Two Projects with different Skills then reported different
   * values for the same global field, and the handshake check comparing readiness against
   * `subscription.ready` could never pass for a Project whose Skills differed from the default
   * one's: a permanent resync loop rather than a transient mismatch. A changed Skill is still
   * visible through `project_capabilities_digest` and Project-scoped Snapshot invalidation.
   */
  contractManifests(): readonly AdapterManifest[] {
    const contract = new Set(this.list().filter((definition) => definition.kind !== 'skill').map((definition) => definition.id))
    return this.manifests().filter((manifest) => manifest.capabilities.every((capability) => contract.has(capability)))
  }


  get(capabilityId: string): CapabilityDefinition {
    return this.#entry(capabilityId).definition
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

  // Any failure to work out the resources falls back to a global write claim: AGENTS.md requires the
  // conservative answer when concurrency safety cannot be determined.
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

// Two resources overlap when a Call touching one can affect the other. '*' covers everything.
//
// Filesystem resources overlap when either contains the other: a Call claiming a directory --
// terminal_command_run's cwd, or glob/grep over a Workspace root -- must conflict with one claiming a
// file inside it, even though the strings differ. Exact string equality missed that entirely, so a
// command running in a directory could execute in parallel with a write to a file under it.
//
// Non-path resources (`network`, `mcp:<id>`, `agent:<id>`) only ever match exactly; prefix logic there
// would make `mcp:a` collide with `mcp:ab`.
//
// This is the "父子目录重叠" rule from 05 调用、执行和 Result. It can only add conflicts, never hide
// one, which is the direction AGENTS.md requires when concurrency safety is uncertain -- at the cost
// of serializing a Workspace-wide grep against any write in that Workspace.
function resourcesOverlap(left: string, right: string): boolean {
  if (left === '*' || right === '*') return true
  const first = fileKey(left)
  const second = fileKey(right)
  if (first === undefined || second === undefined) return left === right
  return first === second || contains(first, second) || contains(second, first)
}

// Case folded wherever the platform's filesystem is case-insensitive, so /ws/A.ts and /ws/a.ts are one
// resource on Windows and macOS but two on Linux. Folding can only add conflicts, so a case-sensitive
// volume on macOS loses parallelism rather than safety.
function fileKey(resource: string): string | undefined {
  if (!isAbsolute(resource)) return undefined
  const normalized = resolve(resource)
  return process.platform === 'linux' ? normalized : normalized.toLowerCase()
}

function contains(parent: string, child: string): boolean {
  return child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`)
}
