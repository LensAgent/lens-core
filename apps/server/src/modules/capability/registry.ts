import { Value } from '@sinclair/typebox/value'
import {
  lensError,
  type CapabilityAdapter,
  type CapabilityCatalogEntry,
  type CapabilityDefinition,
  type CapabilityKind,
  type ExecutionRegistryPort
} from '../../../../../packages/contracts/src/index.js'
import { canonicalJson, digestJson } from '../../shared/codec.js'
import type { DefinitionSnapshot } from '../store/store.js'

interface RegisteredCapability extends DefinitionSnapshot {
  readonly adapter: CapabilityAdapter
}

export class CapabilityRegistry implements ExecutionRegistryPort {
  readonly #definitions = new Map<string, RegisteredCapability>()

  register(definition: CapabilityDefinition, adapter: CapabilityAdapter): void {
    validateDefinition(definition)
    if (this.#definitions.has(definition.id)) {
      throw lensError('PLUGIN_LOAD_FAILED', `Duplicate Capability ID: ${definition.id}`, 503)
    }
    const definitionJson = canonicalJson(definition)
    const definitionDigest = digestJson(definition)
    const catalogEntry: CapabilityCatalogEntry = {
      capability_id: definition.id,
      kind: definition.kind,
      name: definition.name,
      short_description: definition.shortDescription,
      search_hints: definition.searchHints,
      load_mode: definition.loadMode,
      model_surfaces: definition.modelSurfaces,
      definition_version: definition.version,
      definition_digest: definitionDigest
    }
    this.#definitions.set(definition.id, {
      definition,
      definitionJson,
      definitionDigest,
      catalogEntry,
      adapter
    })
  }

  registerDefinition(definition: CapabilityDefinition, adapter: CapabilityAdapter): void {
    this.register(definition, adapter)
  }

  resolve(capabilityId: string): RegisteredCapability {
    const item = this.#definitions.get(capabilityId)
    if (item === undefined) {
      throw lensError('CAPABILITY_UNAVAILABLE', 'The Capability is unavailable.', 422)
    }
    return item
  }

  validateArguments(capabilityId: string, input: unknown): Readonly<Record<string, unknown>> {
    const definition = this.resolve(capabilityId).definition
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      throw lensError('CALL_ARGUMENTS_INVALID', 'Call arguments must be an object.', 422)
    }
    if (definition.inputSchema !== undefined && !Value.Check(definition.inputSchema, input)) {
      throw lensError('CALL_ARGUMENTS_INVALID', 'Call arguments do not match the Capability schema.', 422)
    }
    return input as Readonly<Record<string, unknown>>
  }

  snapshotsForNewAgent(): readonly DefinitionSnapshot[] {
    return this.sorted()
      .filter((item) => item.definition.defaultAssignment === 'all_new_agents')
      .map(snapshotOnly)
  }

  allSnapshots(): readonly DefinitionSnapshot[] {
    return this.sorted().map(snapshotOnly)
  }

  catalog(kind?: CapabilityKind, query?: string): readonly CapabilityCatalogEntry[] {
    const candidates = this.sorted()
      .map((item) => item.catalogEntry)
      .filter((item) => kind === undefined || item.kind === kind)
    if (query === undefined) return candidates
    return searchCatalog(candidates, query).map((result) => result.entry)
  }

  get digest(): string {
    return digestJson(this.sorted().map((item) => item.catalogEntry))
  }

  private sorted(): readonly RegisteredCapability[] {
    return [...this.#definitions.values()].sort((left, right) =>
      compareCodePoint(
        `${left.definition.kind}\u0000${left.definition.id}\u0000${left.definition.version}`,
        `${right.definition.kind}\u0000${right.definition.id}\u0000${right.definition.version}`
      )
    )
  }
}

export function searchCatalog(
  entries: readonly CapabilityCatalogEntry[],
  query: string
): readonly { readonly rank: number; readonly entry: CapabilityCatalogEntry }[] {
  const foldedQuery = asciiLower(query)
  const tokens = foldedQuery.split(/[\t\n\f\r ]+/).filter(Boolean)
  if (tokens.length === 0) throw lensError('CALL_ARGUMENTS_INVALID', 'Search query is empty.', 422)
  const ranked = entries.flatMap((entry) => {
    const id = asciiLower(entry.capability_id)
    const name = asciiLower(entry.name)
    const primary = [id, name]
    const all = [
      ...primary,
      asciiLower(entry.kind),
      asciiLower(entry.short_description),
      ...entry.search_hints.map(asciiLower)
    ]
    if (!tokens.every((token) => all.some((candidate) => candidate.includes(token)))) return []
    const rank = primary.includes(foldedQuery) ? 0
      : primary.some((candidate) => candidate.startsWith(foldedQuery)) ? 1
        : tokens.every((token) => primary.some((candidate) => candidate.includes(token))) ? 2 : 3
    return [{ rank, entry }]
  })
  return ranked.sort((left, right) =>
    left.rank - right.rank
    || compareCodePoint(left.entry.kind, right.entry.kind)
    || compareCodePoint(left.entry.capability_id, right.entry.capability_id)
    || compareCodePoint(left.entry.definition_version, right.entry.definition_version)
  )
}

function snapshotOnly(item: RegisteredCapability): DefinitionSnapshot {
  return {
    definition: item.definition,
    definitionJson: item.definitionJson,
    definitionDigest: item.definitionDigest,
    catalogEntry: item.catalogEntry
  }
}

function validateDefinition(definition: CapabilityDefinition): void {
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(definition.id)) {
    throw lensError('PLUGIN_LOAD_FAILED', 'A Capability ID is invalid.', 503)
  }
  if (definition.modelSurfaces.length === 0 || new Set(definition.modelSurfaces).size !== definition.modelSurfaces.length) {
    throw lensError('PLUGIN_LOAD_FAILED', 'Capability model surfaces are invalid.', 503)
  }
  if (definition.modelSurfaces.includes('callable_schema') && definition.inputSchema === undefined) {
    throw lensError('PLUGIN_LOAD_FAILED', 'A callable Capability requires an input schema.', 503)
  }
  if (definition.modelSurfaces.includes('prompt_instruction') && definition.promptText === undefined) {
    throw lensError('PLUGIN_LOAD_FAILED', 'An instructional Capability requires prompt text.', 503)
  }
}

function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (character) => character.toLowerCase())
}

function compareCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
