import { Value } from '@sinclair/typebox/value'
import {
  PORT_CONTRACT_VERSIONS,
  assertAdapterManifestCompatible,
  lensError,
  type AdapterManifest,
  type CapabilityAdapter,
  type CapabilityCatalogEntry,
  type CapabilityDefinition,
  type CapabilityKind,
  type ExecutionRegistryPort
} from '../../../../../packages/contracts/src/index.js'
import { canonicalJson, digestJson } from '../../shared/codec.js'
import type { SchemaIssue } from '../config/runtime.js'
import type { HarnessConfig } from '../config/schema.js'
import type { DefinitionSnapshot } from '../store/store.js'
import { assertJsonSchemaValue } from '../../shared/json-schema.js'
import { capabilityManifestEffectScopes } from './effects.js'

interface RegisteredCapability extends DefinitionSnapshot {
  readonly adapter: CapabilityAdapter
  readonly manifest: AdapterManifest
}

export class CapabilityRegistry implements ExecutionRegistryPort {
  readonly #definitions = new Map<string, RegisteredCapability>()

  register(
    definition: CapabilityDefinition,
    adapter: CapabilityAdapter,
    manifest: AdapterManifest
  ): void {
    validateDefinition(definition)
    for (const effectScope of capabilityManifestEffectScopes(definition)) {
      assertAdapterManifestCompatible(manifest, {
        adapterId: definition.adapterId,
        requiredPortVersions: { capability_adapter: PORT_CONTRACT_VERSIONS.capability_adapter },
        capabilityId: definition.id,
        effectScope
      })
    }
    if (this.#definitions.has(definition.id)) {
      throw lensError('CAPABILITY_CONFLICT', `Duplicate Capability ID: ${definition.id}`, 503)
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
      adapter,
      manifest: structuredClone(manifest)
    })
  }

  registerDefinition(
    definition: CapabilityDefinition,
    adapter: CapabilityAdapter,
    manifest: AdapterManifest
  ): void {
    this.register(definition, adapter, manifest)
  }

  replaceDefinition(
    definition: CapabilityDefinition,
    adapter: CapabilityAdapter,
    manifest: AdapterManifest
  ): DefinitionSnapshot {
    const replacement = this.#prepareDefinitionReplacement(definition, adapter, manifest)
    this.#definitions.set(definition.id, replacement)
    return snapshotOnly(replacement)
  }

  previewDefinitionReplacement(
    definition: CapabilityDefinition,
    adapter: CapabilityAdapter,
    manifest: AdapterManifest
  ): DefinitionSnapshot {
    return snapshotOnly(this.#prepareDefinitionReplacement(definition, adapter, manifest))
  }

  #prepareDefinitionReplacement(
    definition: CapabilityDefinition,
    adapter: CapabilityAdapter,
    manifest: AdapterManifest
  ): RegisteredCapability {
    const existing = this.#definitions.get(definition.id)
    if (existing === undefined || existing.definition.kind !== definition.kind) {
      throw lensError('CAPABILITY_CONFLICT', 'Only an existing Capability of the same kind can be refreshed.', 409)
    }
    validateDefinition(definition)
    for (const effectScope of capabilityManifestEffectScopes(definition)) {
      assertAdapterManifestCompatible(manifest, {
        adapterId: definition.adapterId,
        requiredPortVersions: { capability_adapter: PORT_CONTRACT_VERSIONS.capability_adapter },
        capabilityId: definition.id,
        effectScope
      })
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
    return {
      definition,
      definitionJson,
      definitionDigest,
      catalogEntry,
      adapter,
      manifest: structuredClone(manifest)
    }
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
    if (definition.inputSchema !== undefined) {
      if (definition.inputSchemaDialect === 'json_schema') {
        assertJsonSchemaValue(definition.inputSchema, input)
      } else if (!Value.Check(definition.inputSchema, input)) {
        throw lensError('CALL_ARGUMENTS_INVALID', 'Call arguments do not match the Capability schema.', 422)
      }
    }
    return input as Readonly<Record<string, unknown>>
  }

  snapshotsForNewAgent(
    configuredCapabilityIds: readonly string[] = [],
    roleName: 'agent' | 'subagent' = 'agent'
  ): readonly DefinitionSnapshot[] {
    const issues = this.#roleSelectionIssues(roleName, configuredCapabilityIds)
    if (issues.length > 0) {
      throw lensError('CONFIG_INVALID', 'The Runtime Role Capability selection is invalid.', 422, {
        details: { issue_count: issues.length }
      })
    }
    const configured = new Set(configuredCapabilityIds)
    return this.sorted()
      .filter((item) => item.definition.defaultAssignment === 'all_new_agents'
        || (item.definition.defaultAssignment === 'configured' && configured.has(item.definition.id)))
      .map(snapshotOnly)
  }

  configReferenceIssues(config: Readonly<HarnessConfig>): readonly SchemaIssue[] {
    const issues = [
      ...this.#roleSelectionIssues('agent', config.roles.agent.capabilities),
      ...this.#roleSelectionIssues('subagent', config.roles.subagent.capabilities)
    ]
    for (const [profileId, profile] of Object.entries(config.agentProfiles ?? {})) {
      issues.push(...this.#roleSelectionIssues(profile.role, profile.capabilities).map((issue) => ({
        ...issue,
        path: issue.path.replace(
          `/roles/${profile.role}/capabilities`,
          `/agentProfiles/${profileId}/capabilities`
        )
      })))
    }
    for (const [presetName, preset] of Object.entries(config.policyPresets)) {
      for (const capabilityId of Object.keys(preset.capabilities)) {
        if (!this.#definitions.has(capabilityId)) {
          issues.push({
            path: `/policyPresets/${presetName}/capabilities/${capabilityId}`,
            code: 'policy_capability_not_found',
            message: `Unknown Capability ID: ${capabilityId}`
          })
        }
      }
    }
    return issues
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

  detail(capabilityId: string): Readonly<Record<string, unknown>> {
    const registered = this.resolve(capabilityId)
    const { definition, manifest } = registered
    return {
      capability_id: definition.id,
      kind: definition.kind,
      name: definition.name,
      short_description: definition.shortDescription,
      search_hints: [...definition.searchHints],
      load_mode: definition.loadMode,
      model_surfaces: [...definition.modelSurfaces],
      definition_version: definition.version,
      definition_digest: registered.definitionDigest,
      input_schema: definition.inputSchema ?? null,
      output_schema: definition.outputSchema ?? null,
      static_effect_scope: definition.staticEffectScope ?? null,
      timeout_ms: definition.timeoutMs,
      output_limit_bytes: definition.outputLimitBytes,
      adapter: {
        adapter_id: manifest.id,
        adapter_version: manifest.version,
        platforms: [...manifest.platforms],
        runtimes: [...manifest.runtimes],
        effect_scopes: [...manifest.effectScopes],
        contract_versions: {
          concurrency: manifest.concurrencyContractVersion,
          error: manifest.errorContractVersion,
          cancellation: manifest.cancellationContractVersion,
          timeout: manifest.timeoutContractVersion,
          recovery: manifest.recoveryContractVersion,
          conformance: manifest.conformanceTestVersion
        }
      }
    }
  }

  get digest(): string {
    return digestJson(this.sorted().map((item) => ({
      catalog_entry: item.catalogEntry,
      adapter_manifest: item.manifest
    })))
  }

  adapterManifests(): readonly AdapterManifest[] {
    return this.sorted().map((item) => structuredClone(item.manifest))
  }

  private sorted(): readonly RegisteredCapability[] {
    return [...this.#definitions.values()].sort((left, right) =>
      compareCodePoint(
        `${left.definition.kind}\u0000${left.definition.id}\u0000${left.definition.version}`,
        `${right.definition.kind}\u0000${right.definition.id}\u0000${right.definition.version}`
      )
    )
  }

  #roleSelectionIssues(roleName: 'agent' | 'subagent', capabilityIds: readonly string[]): SchemaIssue[] {
    const issues: SchemaIssue[] = []
    for (const capabilityId of capabilityIds) {
      const registered = this.#definitions.get(capabilityId)
      if (registered === undefined) {
        issues.push({
          path: `/roles/${roleName}/capabilities`,
          code: 'role_capability_not_found',
          message: `Unknown Capability ID: ${capabilityId}`
        })
      } else if (registered.definition.defaultAssignment !== 'configured') {
        issues.push({
          path: `/roles/${roleName}/capabilities`,
          code: 'role_capability_assignment_mode',
          message: `Capability ${capabilityId} is not configurable through a Runtime Role.`
        })
      }
    }
    return issues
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

export interface BudgetedCapabilityEntries {
  readonly entries: readonly CapabilityCatalogEntry[]
  readonly omittedByKind: Readonly<Record<CapabilityKind, number>>
  readonly configuredTokenBudget: number
  readonly maxUtf8Bytes: number
  readonly budgetVerified: false
}

export function budgetCapabilityEntries(
  entries: readonly CapabilityCatalogEntry[],
  configuredTokenBudget: number
): BudgetedCapabilityEntries {
  if (!Number.isSafeInteger(configuredTokenBudget) || configuredTokenBudget <= 0) {
    throw lensError('CONFIG_INVALID', 'The Capability input budget is invalid.', 422)
  }
  const maxUtf8Bytes = Math.min(
    configuredTokenBudget,
    Math.floor(Number.MAX_SAFE_INTEGER / 4)
  ) * 4
  const included: CapabilityCatalogEntry[] = []
  const omittedByKind: Record<CapabilityKind, number> = {
    command: 0,
    function: 0,
    tool: 0,
    mcp: 0,
    skill: 0,
    lsp: 0
  }
  let used = Buffer.byteLength(canonicalJson({ version: 'capability-entry-budget-v1', entries: [] }), 'utf8')
  let exhausted = false
  for (const entry of entries) {
    const bytes = Buffer.byteLength(canonicalJson(entry), 'utf8') + 1
    if (!exhausted && used + bytes <= maxUtf8Bytes) {
      included.push(structuredClone(entry))
      used += bytes
    } else {
      exhausted = true
      omittedByKind[entry.kind] += 1
    }
  }
  return Object.freeze({
    entries: Object.freeze(included),
    omittedByKind: Object.freeze(omittedByKind),
    configuredTokenBudget,
    maxUtf8Bytes,
    budgetVerified: false as const
  })
}

export function buildCapabilityCatalogView(
  entries: readonly CapabilityCatalogEntry[],
  configuredTokenBudget: number
): Readonly<Record<string, unknown>> {
  const ordered = [...entries].sort((left, right) =>
    loadOrder(left.load_mode) - loadOrder(right.load_mode)
    || compareCodePoint(left.kind, right.kind)
    || compareCodePoint(left.capability_id, right.capability_id)
    || compareCodePoint(left.definition_version, right.definition_version)
  )
  const budgeted = budgetCapabilityEntries(ordered, configuredTokenBudget)
  const omittedCount = Object.values(budgeted.omittedByKind).reduce((sum, count) => sum + count, 0)
  return Object.freeze({
    version: 'capability-catalog-view-v1',
    entries: budgeted.entries,
    omitted_by_kind: budgeted.omittedByKind,
    continuation: omittedCount === 0 ? null : Object.freeze({
      capability_id: 'capability_search',
      instruction: 'Search the complete assigned Capability Catalog.'
    }),
    budget: Object.freeze({
      configured_tokens: budgeted.configuredTokenBudget,
      max_utf8_bytes: budgeted.maxUtf8Bytes,
      budget_verified: budgeted.budgetVerified
    })
  })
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
    throw lensError('CAPABILITY_DEFINITION_INVALID', 'A Capability ID is invalid.', 503)
  }
  if (definition.modelSurfaces.length === 0 || new Set(definition.modelSurfaces).size !== definition.modelSurfaces.length) {
    throw lensError('CAPABILITY_DEFINITION_INVALID', 'Capability model surfaces are invalid.', 503)
  }
  if (definition.modelSurfaces.includes('callable_schema') && definition.inputSchema === undefined) {
    throw lensError('CAPABILITY_DEFINITION_INVALID', 'A callable Capability requires an input schema.', 503)
  }
  if (definition.modelSurfaces.includes('prompt_instruction') && definition.promptText === undefined) {
    throw lensError('CAPABILITY_DEFINITION_INVALID', 'An instructional Capability requires prompt text.', 503)
  }
}

function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (character) => character.toLowerCase())
}

function compareCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function loadOrder(value: CapabilityCatalogEntry['load_mode']): number {
  return value === 'eager' ? 0 : 1
}
