import { describe, expect, it } from 'vitest'
import { Type } from '@sinclair/typebox'
import type {
  CapabilityAdapter,
  CapabilityCatalogEntry,
  CapabilityDefinition
} from '../../packages/contracts/src/index.js'
import {
  CapabilityRegistry,
  budgetCapabilityEntries,
  buildCapabilityCatalogView
} from '../../apps/server/src/modules/capability/registry.js'
import { analyzeCapabilityEffect } from '../../apps/server/src/modules/capability/effects.js'
import { createCapabilityAdapterManifest } from '../../apps/server/src/modules/adapters/manifests.js'

const eager: CapabilityCatalogEntry = {
  capability_id: 'eager_tool',
  kind: 'tool',
  name: 'Eager Tool',
  short_description: 'Always visible.',
  search_hints: ['eager'],
  load_mode: 'eager',
  model_surfaces: ['callable_schema'],
  definition_version: '1',
  definition_digest: 'sha256:eager'
}

const deferred: CapabilityCatalogEntry = {
  capability_id: 'deferred_command',
  kind: 'command',
  name: 'Deferred Command',
  short_description: 'Load on demand.',
  search_hints: ['deferred'],
  load_mode: 'deferred',
  model_surfaces: ['callable_schema'],
  definition_version: '1',
  definition_digest: 'sha256:deferred'
}

describe('Capability Catalog budget views', () => {
  it('orders eager entries before deferred entries without exposing Loaded state', () => {
    const view = buildCapabilityCatalogView([deferred, eager], 1000)
    const entries = view.entries as readonly CapabilityCatalogEntry[]

    expect(entries.map((entry) => entry.capability_id)).toEqual(['eager_tool', 'deferred_command'])
    expect(entries.every((entry) => !('loaded' in entry))).toBe(true)
    expect(view.continuation).toBeNull()
  })

  it('omits complete entries by kind and emits a machine-readable continuation hint', () => {
    const budgeted = budgetCapabilityEntries([eager, deferred], 1)
    const view = buildCapabilityCatalogView([eager, deferred], 1)

    expect(budgeted.entries).toEqual([])
    expect(budgeted.omittedByKind).toMatchObject({ tool: 1, command: 1 })
    expect(view).toMatchObject({
      entries: [],
      continuation: { capability_id: 'capability_search' },
      budget: { configured_tokens: 1, max_utf8_bytes: 4, budget_verified: false }
    })
  })

  it('keeps capability_search read-only unless it explicitly loads a match', () => {
    const searchDefinition = {
      id: 'capability_search', version: '1', name: 'Search', kind: 'tool',
      shortDescription: 'Search.', searchHints: [], loadMode: 'eager',
      modelSurfaces: ['callable_schema'], adapterId: 'core.capability-search',
      effectAnalyzerId: 'core.capability-search', timeoutMs: 1000, outputLimitBytes: 1024
    } as const

    expect(analyzeCapabilityEffect(searchDefinition, { query: 'file' })).toBe('read_only')
    expect(analyzeCapabilityEffect(searchDefinition, { query: 'file', load: ['workspace_file_read'] }))
      .toBe('workspace_write')
  })

  it('combines all-new assignments with configured Role selections and rejects other modes', () => {
    const registry = new CapabilityRegistry()
    const adapter: CapabilityAdapter = {
      execute: () => Promise.resolve({ structured: { ok: true } })
    }
    const definition = (id: string, defaultAssignment: 'all_new_agents' | 'configured' | 'none'):
    CapabilityDefinition => ({
      id,
      version: '1',
      name: id,
      kind: 'tool',
      shortDescription: id,
      searchHints: [],
      loadMode: 'eager',
      modelSurfaces: ['callable_schema'],
      inputSchema: Type.Object({}, { additionalProperties: false }),
      adapterId: `test.${id}`,
      staticEffectScope: 'read_only',
      defaultAssignment,
      timeoutMs: 1000,
      outputLimitBytes: 1024
    })
    for (const item of [
      definition('always', 'all_new_agents'),
      definition('selected', 'configured'),
      definition('manual', 'none')
    ]) {
      registry.register(item, adapter, createCapabilityAdapterManifest(item))
    }

    expect(registry.snapshotsForNewAgent(['selected']).map((item) => item.definition.id))
      .toEqual(['always', 'selected'])
    expect(() => registry.snapshotsForNewAgent(['manual']))
      .toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }))
    expect(() => registry.snapshotsForNewAgent(['missing'], 'subagent'))
      .toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }))
  })
})
